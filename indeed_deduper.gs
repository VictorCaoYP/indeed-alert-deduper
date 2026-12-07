/**
 * Indeed Alert Deduper — Google Apps Script  (v2)
 *
 * Every few hours, automatically:
 *   1. Reads your new Indeed job-alert emails and pulls out every job.
 *   2. Hides a job if:
 *        - you've already been sent it (any alert, any time), or
 *        - you already applied to it (Indeed Apply confirmations, plus any
 *          rows you add yourself to the "applied" tab), or
 *        - it was posted more than MAX_POSTED_DAYS ago (likely stale/closed), or
 *        - it lists no pay (REQUIRE_PAY), or its top pay is under MIN_HOURLY_PAY.
 *          Note: Indeed fills in its own estimate when an employer lists no pay,
 *          and the emails don't mark which is which — so most jobs have a pay line.
 *   3. Emails you ONE digest with only what's left.
 *   4. Labels the original alerts "Indeed-Processed" and archives them.
 *   Everything is logged to the Google Sheet "Indeed Seen Jobs".
 *
 * First-time setup (on a computer):
 *   1. script.google.com → New project → paste this file → Save.
 *   2. Run `setup` once and approve the permissions.
 *   3. Run `backfill` once (see below).
 *
 * Upgrading from v1: replace all the code with this file, Save, then run
 * `backfill` once. No need to run setup again.
 *
 * backfill(): teaches the script about the last BACKFILL_DAYS of alerts and
 * every Indeed Apply confirmation, WITHOUT emailing or archiving anything.
 * If the log says "Paused", just run it again — it continues where it stopped.
 *
 * Applied somewhere other than Indeed Apply (company site, CalCareers, etc.)?
 * Add a row to the "applied" tab with the job Title and Company.
 */

const CONFIG = {
  ALERT_QUERY: 'from:(donotreply@jobalert.indeed.com OR donotreply@match.indeed.com)',
  APPLY_QUERY: 'from:indeedapply@indeed.com',
  NEW_WINDOW: 'newer_than:2d',
  LABEL: 'Indeed-Processed',
  ARCHIVE_ORIGINALS: true,
  MARK_READ: true,
  RUN_EVERY_HOURS: 4,        // must be 1, 2, 4, 6, 8 or 12
  MAX_THREADS_PER_RUN: 100,
  MAX_POSTED_DAYS: 14,       // hide jobs posted longer ago than this (0 = never hide by age)
  REQUIRE_PAY: true,         // hide jobs with no pay line at all
  MIN_HOURLY_PAY: 0,         // hide jobs whose TOP of range is under this $/hr (0 = off).
                             // Yearly pay is divided by 2080, monthly by 173.33.
  BACKFILL_DAYS: 30,         // how far back backfill() looks
  SHEET_NAME: 'Indeed Seen Jobs',
};

const HEADERS = ['First seen', 'Title', 'Company', 'Location', 'Salary', 'Posted',
                 'Alert', 'Indeed job key', 'Dedupe key', 'Link', 'Status'];
const APPLIED_HEADERS = ['Applied on', 'Title', 'Company', 'Source'];

/* ───────────────────────── entry points ───────────────────────── */

function setup() {
  const ss = getSpreadsheet_();
  getJobsSheet_(ss);
  getAppliedSheet_(ss);
  getOrCreateLabel_();
  removeTriggers_();
  ScriptApp.newTrigger('run').timeBased().everyHours(CONFIG.RUN_EVERY_HOURS).create();
  Logger.log('Installed. Now run backfill once. Log sheet: ' + ss.getUrl());
}

function uninstall() {
  removeTriggers_();
  Logger.log('Trigger removed. Your sheet and label were left in place.');
}

function run() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    const ss = getSpreadsheet_();
    const jobsSh = getJobsSheet_(ss);
    const appliedSh = getAppliedSheet_(ss);
    const label = getOrCreateLabel_();
    const seen = loadSeen_(jobsSh);
    const applied = loadApplied_(appliedSh);
    syncApplied_(appliedSh, applied, CONFIG.APPLY_QUERY + ' newer_than:7d', 100);

    const query = `${CONFIG.ALERT_QUERY} ${CONFIG.NEW_WINDOW} -label:${labelSearchName_()}`;
    const threads = GmailApp.search(query, 0, CONFIG.MAX_THREADS_PER_RUN).reverse(); // oldest first
    if (!threads.length) return;

    const { msgs, msgThread } = collectMessages_(threads);
    const res = processBatch_(msgs, seen, applied, {
      maxPostedDays: CONFIG.MAX_POSTED_DAYS,
      requirePay: CONFIG.REQUIRE_PAY,
      minHourly: CONFIG.MIN_HOURLY_PAY,
    });

    // Record first, then email: if anything fails after this point,
    // the next run sees these jobs as already-seen and won't resend them.
    if (res.record.length) appendSeen_(jobsSh, res.record);
    if (res.fresh.length) sendDigest_(res, ss.getUrl());

    const failed = new Set(res.failed.map(i => msgThread[i]));
    const ok = threads.filter((_, ti) => !failed.has(ti));
    chunk_(threads, 100).forEach(c => label.addToThreads(c));
    if (CONFIG.MARK_READ) chunk_(ok, 100).forEach(c => GmailApp.markThreadsRead(c));
    if (CONFIG.ARCHIVE_ORIGINALS) chunk_(ok, 100).forEach(c => GmailApp.moveThreadsToArchive(c));

    Logger.log(`Emails: ${msgs.length}, jobs parsed: ${res.parsedCount}, new: ${res.fresh.length}, ` +
               `repeats: ${res.dupes}, applied: ${res.appliedHidden}, too old: ${res.oldHidden}, ` +
               `no pay: ${res.noPayHidden}, low pay: ${res.lowPayHidden}, ` +
               `unparsed emails: ${failed.size}`);
  } finally {
    lock.releaseLock();
  }
}

function backfill() {
  const started = Date.now();
  const props = PropertiesService.getScriptProperties();
  const ss = getSpreadsheet_();
  const jobsSh = getJobsSheet_(ss);
  const appliedSh = getAppliedSheet_(ss);
  const seen = loadSeen_(jobsSh);

  // Fix the window on the first call so a paused backfill resumes on the same set of emails.
  let after = props.getProperty('BACKFILL_AFTER');
  if (!after) {
    const n = syncApplied_(appliedSh, loadApplied_(appliedSh), CONFIG.APPLY_QUERY, 500);
    Logger.log(`Recorded ${n} Indeed Apply applications.`);
    after = Utilities.formatDate(new Date(Date.now() - CONFIG.BACKFILL_DAYS * 86400000),
                                 Session.getScriptTimeZone(), 'yyyy/MM/dd');
    props.setProperty('BACKFILL_AFTER', after);
    props.setProperty('BACKFILL_DONE', '0');
  }

  const all = [];
  for (let start = 0; ; start += 500) {
    const page = GmailApp.search(`${CONFIG.ALERT_QUERY} after:${after}`, start, 500);
    all.push(...page);
    if (page.length < 500) break;
  }
  all.reverse(); // oldest first, so "First seen" is the earliest alert

  let done = Number(props.getProperty('BACKFILL_DONE') || 0);
  let added = 0;
  while (done < all.length) {
    const batch = all.slice(done, done + 100);
    const res = processBatch_(collectMessages_(batch).msgs, seen, null, {});
    res.record.forEach(j => {
      j.status = 'backfill';
      seen.keys.add(j.key);
      if (j.jk) seen.jks.add(j.jk);
    });
    if (res.record.length) appendSeen_(jobsSh, res.record);
    added += res.record.length;
    done += batch.length;
    props.setProperty('BACKFILL_DONE', String(done));
    if (done < all.length && Date.now() - started > 4.5 * 60 * 1000) {
      Logger.log(`Paused at ${done}/${all.length} emails (${added} jobs recorded this run). ` +
                 'Run backfill again to continue.');
      return;
    }
  }
  props.deleteProperty('BACKFILL_AFTER');
  props.deleteProperty('BACKFILL_DONE');
  Logger.log(`Backfill done: ${all.length} alert emails scanned, ${added} jobs recorded.`);
}

/* ───────────────────── parsing & dedupe (pure) ───────────────────── */

// Each job in an Indeed alert's plain-text body is a block like:
//   Title
//   Company - Location
//   $xx - $yy an hour          (optional)
//   ...snippet lines...
//   3 days ago
//   https://www.indeed.com/rc/clk/dl?jk=<id>&...     (or /pagead/clk/... for sponsored)
function parseJobs_(body) {
  const lines = String(body).replace(/\r/g, '').split('\n').map(s => s.trim());
  const jobs = [];
  let block = [];
  for (const line of lines) {
    if (line === '') { block = []; continue; }
    if (/^https?:\/\/(www\.)?indeed\.com\/(rc|pagead)\/clk/i.test(line)) {
      if (block.length >= 2) {
        const title = block[0];
        const compLoc = block[1];
        const cut = compLoc.lastIndexOf(' - ');
        const jkMatch = line.match(/[?&]jk=([0-9a-z]+)/i);
        const jk = jkMatch ? jkMatch[1].toLowerCase() : '';
        jobs.push({
          title,
          company: cut > -1 ? compLoc.slice(0, cut) : compLoc,
          location: cut > -1 ? compLoc.slice(cut + 3) : '',
          salary: block.slice(2).find(l => /^(from |up to |starting at )?\$[\d,.]+/i.test(l)) || '',
          posted: block.length > 2 ? block[block.length - 1] : '',
          jk,
          url: jk ? 'https://www.indeed.com/viewjob?jk=' + jk : line,
        });
      }
      block = [];
      continue;
    }
    block.push(line);
  }
  return jobs;
}

// Indeed Apply confirmation (HTML): "...Application submitted / <Title> / <Company> / ..."
function parseApplication_(html, subject) {
  const text = String(html)
    .replace(/<(style|head|script)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, '\n');
  const lines = decodeEntities_(text).split('\n')
    .map(s => s.replace(/[ ͏​-‏﻿]/g, ' ').trim())
    .filter(Boolean);
  const i = lines.findIndex(l => /^application submitted$/i.test(l));
  const fromSubject = String(subject || '').replace(/^Indeed Application:\s*/i, '').trim();
  const title = (i > -1 && lines[i + 1]) || fromSubject;
  const company = i > -1 ? (lines[i + 2] || '') : '';
  return title && company ? { title, company } : null;
}

// Posting age in days as of `now`, from Indeed's relative text ("3 days ago", "30+ days ago",
// "Just posted") measured from the alert email's date. Null if unknown.
function postedAgeDays_(posted, seenAt, now) {
  const p = String(posted || '').toLowerCase();
  let n = null;
  if (/just posted|today|hour|minute/.test(p)) n = 0;
  else {
    const m = p.match(/(\d+)\+?\s*days?\b/);
    if (m) n = Number(m[1]);
  }
  if (n === null) return null;
  const since = (new Date(now) - new Date(seenAt)) / 86400000;
  return n + Math.max(0, since);
}

// "$27.18 - $36.24 an hour", "$81,717 - $99,726 a year", "From $6,513 a month" -> top of range in $/hr.
function maxHourlyPay_(salary) {
  const s = String(salary || '').toLowerCase();
  const nums = (s.match(/\$[\d,]+(\.\d+)?/g) || []).map(x => Number(x.replace(/[$,]/g, '')));
  if (!nums.length) return null;
  const per = /year|annual/.test(s) ? 2080 : /month/.test(s) ? 2080 / 12
            : /week/.test(s) ? 40 : /day/.test(s) ? 8 : 1;
  return Math.max(...nums) / per;
}

function alertName_(subject, from) {
  if (/match\.indeed\.com/i.test(from || '')) return 'Recommended for you';
  // "ANALYST II at Dept. of Public Health. 28 more government jobs in Santa Clara, CA"
  const more = subject.match(/\d+ more (.+?) jobs? in (.+)$/i);
  if (more) return `${more[1]} in ${more[2]}`;
  // "data analyst in Santa Clara, CA: Business Analyst at BCD Travel"
  const i = subject.indexOf(': ');
  return i > -1 ? subject.slice(0, i) : subject;
}

function norm_(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Title + company + location. Catches sponsored listings (no job key) and reposts.
function dedupeKey_(j) {
  return [norm_(j.title), norm_(j.company), norm_(j.location)].join('|');
}

// Title + company only: an application counts for that role at that employer anywhere.
function appliedKey_(title, company) {
  return norm_(title) + '|' + norm_(company);
}

/**
 * msgs:    [{subject, from, body, date}] oldest first
 * seen:    {keys:Set, jks:Set} jobs already logged
 * applied: Set of appliedKey_ values, or null
 * Returns  record (every never-seen job, with .status new|applied|too old),
 *          fresh (status new only), and counts.
 */
function processBatch_(msgs, seen, applied, opts) {
  opts = opts || {};
  const maxAge = opts.maxPostedDays || 0;
  const now = opts.now || new Date();
  const batch = new Map();      // dedupeKey -> job
  const batchJk = new Map();    // jk -> dedupeKey
  const failed = [];
  let dupes = 0;
  let parsedCount = 0;

  msgs.forEach((m, idx) => {
    const alert = alertName_(m.subject, m.from);
    const jobs = parseJobs_(m.body);
    if (!jobs.length) failed.push(idx);

    jobs.forEach(j => {
      parsedCount++;
      const key = dedupeKey_(j);
      const existing = batch.has(key) ? key : (j.jk && batchJk.get(j.jk));
      if (existing) {
        const f = batch.get(existing);
        if (!f.alerts.includes(alert)) f.alerts.push(alert);
        dupes++;
        return;
      }
      if (seen.keys.has(key) || (j.jk && seen.jks.has(j.jk))) { dupes++; return; }

      j.key = key;
      j.alerts = [alert];
      j.seenAt = m.date || now;
      const age = postedAgeDays_(j.posted, j.seenAt, now);
      const hourly = maxHourlyPay_(j.salary);
      if (applied && applied.has(appliedKey_(j.title, j.company))) j.status = 'applied';
      else if (maxAge && age !== null && age > maxAge) j.status = 'too old';
      else if (opts.requirePay && !j.salary) j.status = 'no pay';
      else if (opts.minHourly && hourly !== null && hourly < opts.minHourly) j.status = 'low pay';
      else j.status = 'new';

      batch.set(key, j);
      if (j.jk) batchJk.set(j.jk, key);
    });
  });

  const record = Array.from(batch.values());
  return {
    record,
    fresh: record.filter(j => j.status === 'new'),
    appliedHidden: record.filter(j => j.status === 'applied').length,
    oldHidden: record.filter(j => j.status === 'too old').length,
    noPayHidden: record.filter(j => j.status === 'no pay').length,
    lowPayHidden: record.filter(j => j.status === 'low pay').length,
    dupes, parsedCount, failed,
  };
}

/* ───────────────────────── output ───────────────────────── */

function sendDigest_(res, sheetUrl) {
  const groups = {};
  res.fresh.forEach(j => (groups[j.alerts[0]] = groups[j.alerts[0]] || []).push(j));

  const hiddenParts = [];
  if (res.dupes) hiddenParts.push(`${res.dupes} repeats`);
  if (res.appliedHidden) hiddenParts.push(`${res.appliedHidden} already applied`);
  if (res.oldHidden) hiddenParts.push(`${res.oldHidden} older than ${CONFIG.MAX_POSTED_DAYS} days`);
  if (res.noPayHidden) hiddenParts.push(`${res.noPayHidden} with no pay listed`);
  if (res.lowPayHidden) hiddenParts.push(`${res.lowPayHidden} under $${CONFIG.MIN_HOURLY_PAY}/hr`);
  const hidden = res.dupes + res.appliedHidden + res.oldHidden + res.noPayHidden + res.lowPayHidden;

  let html = '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.4">';
  html += `<p><b>${res.fresh.length} new</b>` +
          (hiddenParts.length ? ` · hidden: ${hiddenParts.join(', ')}` : '') +
          ` · <a href="${esc_(sheetUrl)}">full log</a></p>`;
  Object.keys(groups).sort().forEach(alert => {
    html += `<h3 style="margin:18px 0 6px">${esc_(alert)} (${groups[alert].length})</h3>`;
    groups[alert].forEach(j => {
      const meta = [j.company, j.location, j.salary, j.posted].filter(Boolean).map(esc_).join(' · ');
      const also = j.alerts.length > 1
        ? `<br><span style="color:#888">also matched: ${esc_(j.alerts.slice(1).join(', '))}</span>` : '';
      html += `<p style="margin:0 0 12px"><a href="${esc_(j.url)}"><b>${esc_(j.title)}</b></a>` +
              `<br><span style="color:#555">${meta}</span>${also}</p>`;
    });
  });
  html += '</div>';

  const plain = res.fresh.map(j => `${j.title} — ${j.company}, ${j.location}\n${j.url}`).join('\n\n');
  const subject = `Indeed: ${res.fresh.length} new job${res.fresh.length === 1 ? '' : 's'}` +
                  (hidden ? ` (${hidden} hidden)` : '');
  GmailApp.sendEmail(Session.getEffectiveUser().getEmail(), subject, plain,
                     { htmlBody: html, name: 'Indeed Deduper' });
}

/* ───────────────────────── storage ───────────────────────── */

function getSpreadsheet_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('SHEET_ID');
  if (id) { try { return SpreadsheetApp.openById(id); } catch (e) { /* recreate below */ } }
  const ss = SpreadsheetApp.create(CONFIG.SHEET_NAME);
  ss.getSheets()[0].setName('jobs');
  props.setProperty('SHEET_ID', ss.getId());
  return ss;
}

function getJobsSheet_(ss) {
  const sh = ss.getSheetByName('jobs') || ss.getSheets()[0];
  if (sh.getRange(1, HEADERS.length).getValue() !== HEADERS[HEADERS.length - 1]) {
    // New sheet, or a v1 sheet missing the Status column: (re)write headers, keep data.
    sh.getRange(1, 1, sh.getMaxRows(), HEADERS.length).setNumberFormat('@'); // keep job keys as text
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function getAppliedSheet_(ss) {
  let sh = ss.getSheetByName('applied');
  if (!sh) {
    sh = ss.insertSheet('applied');
    sh.getRange(1, 1, sh.getMaxRows(), APPLIED_HEADERS.length).setNumberFormat('@');
    sh.getRange(1, 1, 1, APPLIED_HEADERS.length).setValues([APPLIED_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function loadSeen_(sh) {
  const keys = new Set();
  const jks = new Set();
  const n = sh.getLastRow() - 1;
  if (n > 0) {
    sh.getRange(2, 8, n, 2).getValues().forEach(([jk, key]) => {
      if (jk) jks.add(String(jk));
      if (key) keys.add(String(key));
    });
  }
  return { keys, jks };
}

// Reads Title + Company, so rows you type in by hand count too.
function loadApplied_(sh) {
  const set = new Set();
  const n = sh.getLastRow() - 1;
  if (n > 0) {
    sh.getRange(2, 2, n, 2).getValues().forEach(([title, company]) => {
      if (title && company) set.add(appliedKey_(title, company));
    });
  }
  return set;
}

function syncApplied_(sh, appliedSet, query, max) {
  const rows = [];
  const tz = Session.getScriptTimeZone();
  for (let start = 0; start < max; start += 100) {
    const threads = GmailApp.search(query, start, Math.min(100, max - start));
    if (!threads.length) break;
    GmailApp.getMessagesForThreads(threads).forEach(ms => ms.forEach(m => {
      const a = parseApplication_(m.getBody(), m.getSubject());
      if (!a) return;
      const k = appliedKey_(a.title, a.company);
      if (appliedSet.has(k)) return;
      appliedSet.add(k);
      rows.push([Utilities.formatDate(m.getDate(), tz, 'yyyy-MM-dd'), a.title, a.company, 'Indeed Apply']);
    }));
    if (threads.length < 100) break;
  }
  if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, APPLIED_HEADERS.length).setValues(rows);
  return rows.length;
}

function appendSeen_(sh, jobs) {
  const tz = Session.getScriptTimeZone();
  const rows = jobs.map(j => [
    Utilities.formatDate(new Date(j.seenAt), tz, 'yyyy-MM-dd HH:mm'),
    j.title, j.company, j.location, j.salary, j.posted,
    j.alerts.join(', '), j.jk, j.key, j.url, j.status || '',
  ]);
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, HEADERS.length).setValues(rows);
}

/* ───────────────────────── helpers ───────────────────────── */

function collectMessages_(threads) {
  const msgs = [];
  const msgThread = [];
  GmailApp.getMessagesForThreads(threads).forEach((ms, ti) => ms.forEach(m => {
    if (!/indeed\.com/i.test(m.getFrom())) return;
    msgs.push({ subject: m.getSubject(), from: m.getFrom(), body: m.getPlainBody() || '', date: m.getDate() });
    msgThread.push(ti);
  }));
  return { msgs, msgThread };
}

function getOrCreateLabel_() {
  return GmailApp.getUserLabelByName(CONFIG.LABEL) || GmailApp.createLabel(CONFIG.LABEL);
}

function labelSearchName_() {
  return CONFIG.LABEL.toLowerCase().replace(/[\s\/]+/g, '-');
}

function removeTriggers_() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'run')
    .forEach(t => ScriptApp.deleteTrigger(t));
}

function chunk_(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function decodeEntities_(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function esc_(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
                  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
