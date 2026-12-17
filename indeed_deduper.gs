/**
 * Indeed Alert Deduper (v4.2) - Google Apps Script
 *
 * Every few hours, automatically:
 *   1. Reads your new Indeed job-alert emails and pulls out every job.
 *   2. Hides a job only when it's certainly not new to you:
 *        - it has the same Indeed job ID as a job you were already sent. Sponsored
 *          listings have no ID and get a new link in every email, so those match on
 *          title + company + location;
 *        - you applied to that title at that company in that location (Indeed Apply
 *          confirmations, plus rows you add yourself to the "applied" tab);
 *        - it was posted more than MAX_POSTED_DAYS ago, or it lists no pay
 *          (REQUIRE_PAY) or pay under MIN_HOURLY_PAY.
 *      A hidden job is checked again if it shows up later, so a job hidden for having
 *      no pay is sent once it lists pay.
 *   3. Emails you a digest of the rest. Possible repeats that aren't certain go in a
 *      separate "Check before applying" section with the reason, instead of being hidden.
 *   4. Archives the alerts it read (label "Indeed-Processed"). An alert it couldn't
 *      verify it read completely, or a thread with other messages in it (like your own
 *      reply), stays in your inbox with the label "Indeed-Needs-Review".
 *   Everything is logged to the Google Sheet "Indeed Seen Jobs".
 *
 * Setup (on a computer):
 *   1. script.google.com -> New project -> paste this file -> Save.
 *   2. Run `setup`. It creates the Sheet and labels, imports your Indeed Apply history,
 *      and test-reads your recent alerts. Nothing is emailed or archived. Check the log.
 *   3. Optional: run `preview` to see what the next digest would contain. It changes nothing.
 *   4. Optional: run `backfill` to mark the last BACKFILL_DAYS of alerts as already seen.
 *      Skip it if you want your first digest to include recent jobs you haven't looked at.
 *   5. Run `start` to turn on automatic runs. `stop` turns them off.
 *
 * Upgrading from an earlier version: replace all the code with this file and Save.
 * Nothing else to run: your schedule keeps going and the Sheet updates itself on the
 * next run. (Don't run `stop` or `backfill` to upgrade.)
 *
 * Status column in the Sheet:
 *   pending  = recorded, digest not sent yet (retried on every run until it sends)
 *   new      = sent to you in a digest
 *   applied / too old / no pay / low pay = hidden, for that reason
 *   backfill = recorded by backfill(), never sent
 */

const CONFIG = {
  // Job-alert emails. "Recommended for you" emails (match.indeed.com) use a different
  // single-job format this parser doesn't read, so they're left alone.
  ALERT_SENDER: 'donotreply@jobalert.indeed.com',
  APPLY_SENDER: 'indeedapply@indeed.com',  // Indeed Apply confirmations
  NEW_WINDOW: 'newer_than:7d',  // how far back each run looks for alerts it hasn't handled
  LABEL: 'Indeed-Processed',
  REVIEW_LABEL: 'Indeed-Needs-Review',
  ARCHIVE_ORIGINALS: true,
  MARK_READ: true,
  RUN_EVERY_HOURS: 4,        // must be 1, 2, 4, 6, 8 or 12
  MAX_THREADS_PER_RUN: 100,
  MAX_POSTED_DAYS: 14,       // hide jobs posted longer ago than this (0 = never hide by age)
  REQUIRE_PAY: true,         // hide jobs with no pay line at all
  MIN_HOURLY_PAY: 0,         // hide jobs whose TOP of range is under this $/hr (0 = off).
                             // Yearly pay is divided by 2080, monthly by 173.33.
  BACKFILL_DAYS: 30,         // how far back backfill() looks
  MAX_EMAIL_BYTES: 150000,   // Apps Script rejects email bodies over 200 KB on gmail.com
                             // accounts, so bigger digests are split into several emails
  SHEET_NAME: 'Indeed Seen Jobs',
};

const HEADERS = ['First seen', 'Title', 'Company', 'Location', 'Salary', 'Posted',
                 'Alert', 'Indeed job key', 'Dedupe key', 'Link', 'Status', 'Note'];
const COL = { FIRST: 0, TITLE: 1, COMPANY: 2, LOCATION: 3, SALARY: 4, POSTED: 5,
              ALERT: 6, JK: 7, KEY: 8, LINK: 9, STATUS: 10, NOTE: 11 };  // 0-based
const APPLIED_HEADERS = ['Applied on', 'Title', 'Company', 'Source', 'Location'];
const ALERT_SEP = '; ';  // alert names contain commas ("Santa Clara, CA")
const FILTERED = ['applied', 'too old', 'no pay', 'low pay'];  // statuses that hide a job
// The "posted" line: "Just posted", "Today", "3 days ago", "30+ days ago", "Active 2 days ago"
const POSTED_RE = /^(?:(?:active|posted)\s+)?(?:just posted|today|\d+\+?\s*(?:days?|hours?|minutes?)\s+ago)\b/i;
const JOB_LINK_RE = /^https?:\/\/((www|m)\.)?indeed\.com\/(?:rc\/clk|pagead\/clk|viewjob(?:[/?]|$))/i;

/* ───────────────────────── entry points ───────────────────────── */

function setup() {
  const ss = getSpreadsheet_();
  getJobsSheet_(ss);
  getAppliedSheet_(ss);  // creating it imports your Indeed Apply history
  getOrCreateLabel_(CONFIG.LABEL);
  getOrCreateLabel_(CONFIG.REVIEW_LABEL);
  Logger.log('Sheet: ' + ss.getUrl());
  checkParser();
  Logger.log('Next: optionally run preview and backfill, then run start to turn on automatic runs.');
}

function start() {
  // Schedule first, then run: if this first run fails, the schedule is still on and retries.
  removeTriggers_();
  ScriptApp.newTrigger('run').timeBased().everyHours(CONFIG.RUN_EVERY_HOURS).create();
  Logger.log(`Automatic runs are on (every ${CONFIG.RUN_EVERY_HOURS} hours). Running once now.`);
  run();
}

function stop() {
  removeTriggers_();
  Logger.log('Automatic runs are off. Your Sheet and labels were left in place.');
}

function uninstall() { stop(); }  // the v1-v3 name for stop()

// Dry run: reads your recent alerts and reports how many jobs it found in each.
// Changes nothing: no emails, labels, archiving or Sheet writes.
function checkParser() {
  const threads = GmailApp.search(`${alertQuery_()} newer_than:7d`, 0, 30);
  const { msgs } = collectMessages_(threads);
  let verified = 0;
  msgs.forEach(m => {
    const found = parseJobs_(m.body).length;
    const expected = expectedJobCount_(m.body);
    const ok = parsingVerified_(found, expected);
    if (ok) verified++;
    Logger.log(`${ok ? 'OK    ' : 'REVIEW'} ${found}/${expected === null ? '?' : expected} jobs | ` +
               m.subject.slice(0, 80));
  });
  Logger.log(msgs.length
    ? `${verified} of ${msgs.length} alert emails read completely.`
    : 'No alert emails from the last 7 days to test.');
}

// Read-only: shows what the next run would send. Creates and changes nothing
// (no Sheet writes, labels, emails, archiving or schedule changes).
function preview() {
  const id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  let seen = emptySeen_();
  let pending = [];
  let applied = null;
  if (id) {
    const ss = openSheet_(id);
    const jobs = ss.getSheetByName('jobs');
    const apps = ss.getSheetByName('applied');
    if (jobs) ({ seen, pending } = readJobs_(jobs));
    if (apps) applied = loadApplied_(apps);
  }
  const threads = GmailApp.search(unhandledQuery_(), 0, CONFIG.MAX_THREADS_PER_RUN).reverse();
  const { msgs } = collectMessages_(threads);
  const res = processBatch_(msgs, seen, applied, filterOptions_());
  Logger.log(`PREVIEW, nothing changed. ${msgs.length} alert emails not handled yet, ${res.parsedCount} jobs read. ` +
             `Would send ${res.deliver.length} (${res.checkCount} to check)` +
             (pending.length ? ` plus ${pending.length} from a digest that didn't send` : '') + '. ' +
             `Would hide ${res.dupes} repeats, ${res.appliedHidden} applied, ${res.oldHidden} too old, ` +
             `${res.noPayHidden} no pay, ${res.lowPayHidden} low pay. ` +
             `Emails to review: ${res.failed.length}.`);
  res.deliver.slice(0, 30).forEach(j => Logger.log(jobText_(j).replace(/\n/g, ' | ')));
  if (res.deliver.length > 30) Logger.log(`...and ${res.deliver.length - 30} more.`);
}

function run() {
  if (PropertiesService.getScriptProperties().getProperty('BACKFILL_AFTER')) {
    Logger.log('A backfill is still in progress, so this run is skipped. ' +
               'Run backfill again to finish it, or run cancelBackfill.');
    return;
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;  // another run or a backfill is going
  try {
    const ss = getSpreadsheet_();
    const jobsSh = getJobsSheet_(ss);
    const appliedSh = getAppliedSheet_(ss);
    const { seen, pending } = readJobs_(jobsSh);
    const applied = loadApplied_(appliedSh);
    syncApplied_(appliedSh, applied, applyQuery_() + ' newer_than:7d', 100);

    const threads = GmailApp.search(unhandledQuery_(), 0, CONFIG.MAX_THREADS_PER_RUN).reverse(); // oldest first
    if (!threads.length && !pending.length) return;

    let res = processBatch_([], seen, applied, {});
    if (threads.length) {
      const { msgs, msgThread, mixed } = collectMessages_(threads);
      res = processBatch_(msgs, seen, applied, filterOptions_());

      // 1. Record every job first. Jobs for the digest are saved as "pending".
      if (res.record.length) appendJobs_(jobsSh, res.record);

      // 2. The jobs are safe in the Sheet, so the alerts can be filed away. A thread stays
      //    in the inbox under the review label if one of its alerts wasn't verified as
      //    read completely, or if it holds other messages (like your own reply).
      const review = new Set(res.failed.map(i => msgThread[i]));
      mixed.forEach(ti => review.add(ti));
      const done = threads.filter((_, ti) => !review.has(ti));
      const flagged = threads.filter((_, ti) => review.has(ti));
      chunk_(done, 100).forEach(c => getOrCreateLabel_(CONFIG.LABEL).addToThreads(c));
      chunk_(flagged, 100).forEach(c => getOrCreateLabel_(CONFIG.REVIEW_LABEL).addToThreads(c));
      if (CONFIG.MARK_READ) chunk_(done, 100).forEach(c => GmailApp.markThreadsRead(c));
      if (CONFIG.ARCHIVE_ORIGINALS) chunk_(done, 100).forEach(c => GmailApp.moveThreadsToArchive(c));

      Logger.log(`Emails: ${msgs.length}, jobs read: ${res.parsedCount}, to send: ${res.deliver.length} ` +
                 `(${res.checkCount} to check), repeats: ${res.dupes}, applied: ${res.appliedHidden}, ` +
                 `too old: ${res.oldHidden}, no pay: ${res.noPayHidden}, low pay: ${res.lowPayHidden}, ` +
                 `needs review: ${flagged.length}`);
    }

    // 3. Email the digest. Each email's jobs switch from "pending" to "new" only after
    //    that email has been sent, so if sending fails they're retried on the next run.
    if (pending.length) Logger.log(`Retrying ${pending.length} job(s) from a digest that didn't send.`);
    const toSend = pending.concat(res.deliver);
    if (toSend.length) sendDigests_(jobsSh, toSend, res, ss.getUrl());
  } finally {
    lock.releaseLock();
  }
}

function backfill() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    Logger.log('An automatic run is in progress. Try backfill again in a minute.');
    return;
  }
  try {
    backfill_();
  } finally {
    lock.releaseLock();
  }
}

function cancelBackfill() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty('BACKFILL_AFTER');
  props.deleteProperty('BACKFILL_DONE');
  Logger.log('Backfill cancelled. Jobs it already recorded stay recorded; automatic runs resume.');
}

function backfill_() {
  const started = Date.now();
  const props = PropertiesService.getScriptProperties();
  const ss = getSpreadsheet_();
  const jobsSh = getJobsSheet_(ss);
  const appliedSh = getAppliedSheet_(ss);
  const { seen } = readJobs_(jobsSh);

  // Fix the date window on the first call, so a paused backfill resumes on the same emails.
  let after = props.getProperty('BACKFILL_AFTER');
  if (!after) {
    syncApplied_(appliedSh, loadApplied_(appliedSh), applyQuery_(), 500);
    after = fmtDate_(new Date(Date.now() - CONFIG.BACKFILL_DAYS * 86400000), 'yyyy/MM/dd');
    props.setProperty('BACKFILL_AFTER', after);
    props.setProperty('BACKFILL_DONE', '0');
  }

  const all = [];
  for (let start = 0; ; start += 500) {
    const page = GmailApp.search(`${alertQuery_()} after:${after}`, start, 500);
    all.push(...page);
    if (page.length < 500) break;
  }
  all.reverse();  // oldest first, so "First seen" is the earliest alert

  let done = Number(props.getProperty('BACKFILL_DONE') || 0);
  let added = 0;
  while (done < all.length) {
    const batch = all.slice(done, done + 100);
    const res = processBatch_(collectMessages_(batch).msgs, seen, null, { backfill: true });
    res.record.forEach(j => {
      j.status = 'backfill';
      j.note = '';
      rememberJob_(seen, j, fmtDate_(j.seenAt, 'yyyy-MM-dd'));
    });
    if (res.record.length) appendJobs_(jobsSh, res.record);
    added += res.record.length;
    done += batch.length;
    props.setProperty('BACKFILL_DONE', String(done));
    if (done < all.length && Date.now() - started > 4.5 * 60 * 1000) {
      Logger.log(`Paused at ${done}/${all.length} emails (${added} jobs recorded). Run backfill ` +
                 'again to continue. Automatic runs wait until it finishes.');
      return;
    }
  }
  props.deleteProperty('BACKFILL_AFTER');
  props.deleteProperty('BACKFILL_DONE');
  Logger.log(`Backfill done: ${all.length} alert emails scanned, ${added} jobs recorded. ` +
             'Run start to turn on automatic runs (skip this if they are already on).');
}

/* ───────────────────── parsing & dedupe (pure) ───────────────────── */

// Each job in an Indeed alert's plain-text body is a block like:
//   Title
//   Company - Location
//   $xx - $yy an hour          (optional)
//   ...snippet lines...
//   3 days ago                 (optional)
//   https://www.indeed.com/rc/clk/dl?jk=<id>&...  (/pagead/clk/... if sponsored, or /viewjob?jk=...)
function parseJobs_(body) {
  const lines = String(body).replace(/\r/g, '').split('\n').map(s => s.trim());
  const jobs = [];
  let block = [];
  let previous = [];
  for (const line of lines) {
    if (!line) {
      if (block.length) previous = block;
      block = [];
      continue;
    }
    if (JOB_LINK_RE.test(line)) {
      // A stray blank line between a job and its link: use the block before it, but only
      // if it looks like a job ("Company - Location" on its second line).
      const b = block.length >= 2 ? block
              : (!block.length && previous.length >= 2 && previous[1].includes(' - ') ? previous : []);
      if (b.length >= 2) jobs.push(jobFromBlock_(b, line));
      block = [];
      previous = [];
      continue;
    }
    block.push(line);
  }
  return jobs;
}

function jobFromBlock_(lines, link) {
  const b = lines.map(decodeEntities_);  // some alerts write "<" as "&lt;"
  const cut = b[1].lastIndexOf(' - ');
  const jkMatch = link.match(/[?&]jk=([0-9a-z]+)/i);
  const jk = jkMatch ? jkMatch[1].toLowerCase() : '';
  return {
    title: b[0],
    company: cut > -1 ? b[1].slice(0, cut) : b[1],
    location: cut > -1 ? b[1].slice(cut + 3) : '',
    salary: b.slice(2).find(l => /^(from |up to |starting at )?\$[\d,.]+/i.test(l)) || '',
    posted: b.slice(2).reverse().find(l => POSTED_RE.test(l)) || '',
    jk,
    url: jk ? 'https://www.indeed.com/viewjob?jk=' + jk : link,
  };
}

// Alerts say how many jobs they list ("Jobs 1-18 of 18 new jobs"). Null when that line is missing.
function expectedJobCount_(body) {
  const m = String(body).match(/Jobs\s+(\d+)\s*[-\u2013]\s*(\d+)\s+of\s+\d+/i);
  return m ? Number(m[2]) - Number(m[1]) + 1 : null;
}

// An email counts as fully read only if it states its job count and exactly that many were read.
function parsingVerified_(found, expected) {
  return found > 0 && expected !== null && found === expected;
}

// Indeed Apply confirmation (HTML): "Application submitted / <Title> / <Company> / - <Location>"
// It has no Indeed job ID, so applications are matched on title + company + location.
function parseApplication_(html, subject) {
  const text = String(html)
    .replace(/<(style|head|script)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, '\n');
  const lines = decodeEntities_(text).split('\n')
    .map(s => s.replace(/[\u00a0\u034f\u200b-\u200f\ufeff]/g, ' ').trim())
    .filter(Boolean);
  const i = lines.findIndex(l => /^application submitted$/i.test(l));
  const fromSubject = String(subject || '').replace(/^Indeed Application:\s*/i, '').trim();
  const title = (i > -1 && lines[i + 1]) || fromSubject;
  const company = i > -1 ? (lines[i + 2] || '') : '';
  const locLine = i > -1 ? (lines[i + 3] || '') : '';
  const location = /^-/.test(locLine)
    ? locLine.replace(/^-\s*/, '').replace(/^0{5}$/, '').trim()  // "- 00000" = no location
    : '';
  return title && company ? { title, company, location } : null;
}

// Posting age in days as of `now`, from Indeed's relative text ("3 days ago", "30+ days ago",
// "Just posted") measured from the date of the alert that said it. Null if unknown.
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

function alertName_(subject, from, body) {
  if (/match\.indeed\.com/i.test(from || '')) return 'Recommended for you';
  // Best source: the alert's own first lines, "10 new data analyst jobs in Santa Clara, CA".
  // (Since Dec 2026 many subject lines only say "<Job> at <Company> and 9 more new jobs".)
  const top = String(body || '').replace(/\r/g, '').split('\n').slice(0, 15);
  for (const line of top) {
    const h = line.trim().match(/^\d+ new (.+?) jobs?(?: in (.+))?$/i);
    if (h) return h[2] ? `${h[1]} in ${h[2]}` : h[1];
  }
  // Older subject lines:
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

// "Milpitas, CA", "Milpitas CA 95035" and "- Milpitas CA 95035" all become "milpitas ca".
function normLoc_(s) {
  return norm_(String(s || '')
    .replace(/^\s*-\s*/, '')
    .replace(/\b\d{5}(-\d{4})?\b/g, '')
    .replace(/^\s*(remote|hybrid( work| remote)?)\s+in\s+/i, ''));
}

// Title + company + location: identifies sponsored listings, which have no job ID.
function dedupeKey_(j) {
  return [norm_(j.title), norm_(j.company), norm_(j.location)].join('|');
}

function appliedKey_(title, company) {
  return norm_(title) + '|' + norm_(company);
}

// What makes two listings the same posting: the job ID, or for sponsored listings
// (no ID, and a new tracking link in every email) title + company + location.
function identity_(j) {
  return j.jk ? 'id:' + j.jk : 'key:' + j.key;
}

// seen.jks / seen.keys - jobs already sent or recorded (keys map to the date first seen)
// seen.filtered        - jobs hidden by a filter, by identity -> status, so they can be
//                        checked again if they show up later
function emptySeen_() {
  return { jks: new Set(), keys: new Map(), filtered: new Map() };
}

function rememberJob_(seen, j, date) {
  if (FILTERED.includes(j.status)) {
    seen.filtered.set(identity_(j), j.status);  // the latest row wins
    return;
  }
  if (j.jk) seen.jks.add(j.jk);
  if (j.key && !seen.keys.has(j.key)) seen.keys.set(j.key, date);
}

/**
 * msgs:    [{subject, from, body, date}], oldest first
 * seen:    from readJobs_()
 * applied: index from loadApplied_(), or null
 * opts:    filter settings (filterOptions_(), or {} for none); backfill: true from backfill()
 * Returns  record  - jobs to add to the Sheet, each with .status and .note
 *          deliver - the ones to email (status "pending"); those with a note go in
 *                    "Check before applying"
 *          failed  - indexes of messages not verified as read completely
 */
function processBatch_(msgs, seen, applied, opts) {
  opts = opts || {};
  const now = opts.now || new Date();
  const batch = [];          // each posting in this batch once, in the order first seen
  const byJk = new Map();    // job ID -> posting
  const byKey = new Map();   // title|company|location -> first posting with it
  const failed = [];
  let dupes = 0;
  let parsedCount = 0;

  // Pass 1: collect each posting once. A repeat within this batch is merged into the
  // first copy, keeping the latest pay and posting age (messages are in date order).
  msgs.forEach((m, idx) => {
    const alert = alertName_(m.subject, m.from, m.body);
    const jobs = parseJobs_(m.body);
    if (!parsingVerified_(jobs.length, expectedJobCount_(m.body))) failed.push(idx);

    jobs.forEach(j => {
      parsedCount++;
      j.key = dedupeKey_(j);
      // Sent or recorded in an earlier run? By job ID if there is one, otherwise by text.
      if (j.jk ? seen.jks.has(j.jk) : seen.keys.has(j.key)) { dupes++; return; }

      // Same posting earlier in this batch? Same ID, or same text when one copy has no ID.
      const sameText = byKey.get(j.key);
      let same = j.jk ? byJk.get(j.jk) : null;
      if (!same && sameText && (!j.jk || !sameText.jk)) same = sameText;
      if (same) {
        if (!same.alerts.includes(alert)) same.alerts.push(alert);
        if (!same.jk && j.jk) { same.jk = j.jk; same.url = j.url; byJk.set(j.jk, same); }
        if (j.salary) same.salary = j.salary;
        if (j.posted) { same.posted = j.posted; same.ageSeenAt = m.date || now; }
        dupes++;
        return;
      }

      j.alerts = [alert];
      j.seenAt = m.date || now;
      j.ageSeenAt = j.seenAt;
      j.note = '';
      j.sibling = sameText || null;  // same text but a different job ID, earlier in this batch
      batch.push(j);
      if (j.jk) byJk.set(j.jk, j);
      if (!sameText) byKey.set(j.key, j);
    });
  });

  // Pass 2: decide what happens to each posting.
  const record = [];
  batch.forEach(j => {
    const before = seen.filtered.get(identity_(j));  // hidden by a filter in an earlier run?
    if (opts.backfill && before) { dupes++; return; }
    classify_(j, seen, applied, opts, now);
    if (before && j.status === before) { dupes++; return; }  // still hidden for the same reason
    record.push(j);
  });

  const count = s => record.filter(j => j.status === s).length;
  const deliver = record.filter(j => j.status === 'pending');
  return {
    record, deliver, failed, dupes, parsedCount,
    checkCount: deliver.filter(j => j.note).length,
    appliedHidden: count('applied'), oldHidden: count('too old'),
    noPayHidden: count('no pay'), lowPayHidden: count('low pay'),
  };
}

// Sets j.status, and a j.note for jobs that might be repeats but aren't certain.
function classify_(j, seen, applied, opts, now) {
  const tc = appliedKey_(j.title, j.company);
  const age = postedAgeDays_(j.posted, j.ageSeenAt || j.seenAt, now);
  const hourly = maxHourlyPay_(j.salary);

  if (applied && (applied.exact.has(tc + '|' + normLoc_(j.location)) || applied.any.has(tc))) {
    j.status = 'applied';
  } else if (opts.maxPostedDays && age !== null && age > opts.maxPostedDays) {
    j.status = 'too old';
  } else if (opts.requirePay && !j.salary) {
    j.status = 'no pay';
  } else if (opts.minHourly && hourly !== null && hourly < opts.minHourly) {
    j.status = 'low pay';
  } else {
    j.status = 'pending';
  }
  if (j.status !== 'pending') return;

  const a = applied && applied.loose.get(tc);
  if (a) {
    j.note = `You applied to ${a.title} at ${a.company}` + (a.location ? ` (${a.location})` : '') +
             (a.date ? ` on ${a.date}` : '') + '. Check whether this is the same job.';
  } else if (j.jk && j.sibling && j.sibling.status === 'pending') {
    j.note = 'Same title, company and location as another job in this digest, but a different Indeed ID.';
  } else if (j.jk && seen.keys.has(j.key)) {
    j.note = `Same title, company and location as a job you were sent on ${seen.keys.get(j.key)}, ` +
             'but a different Indeed ID: a repost or a separate opening.';
  }
}

function filterOptions_() {
  return { maxPostedDays: CONFIG.MAX_POSTED_DAYS, requirePay: CONFIG.REQUIRE_PAY,
           minHourly: CONFIG.MIN_HOURLY_PAY };
}

/* ───────────────────────── output ───────────────────────── */

// Splits the digest so no email goes over MAX_EMAIL_BYTES, then sends each part and
// marks its jobs as sent.
function sendDigests_(sh, jobs, res, sheetUrl) {
  const byAlert = (a, b) => (a.alerts[0] < b.alerts[0] ? -1 : a.alerts[0] > b.alerts[0] ? 1 : 0);
  const ordered = jobs.filter(j => !j.note).sort(byAlert).concat(jobs.filter(j => j.note));
  const parts = [];
  let part = [];
  let size = 0;
  ordered.forEach(j => {
    const s = Utilities.newBlob(jobHtml_(j) + jobText_(j)).getBytes().length + 300;
    if (part.length && size + s > CONFIG.MAX_EMAIL_BYTES) { parts.push(part); part = []; size = 0; }
    part.push(j);
    size += s;
  });
  if (part.length) parts.push(part);
  parts.forEach((p, i) => {
    sendDigest_(p, i === 0 ? res : null, sheetUrl, i + 1, parts.length);
    markSent_(sh, p);
  });
}

function sendDigest_(jobs, res, sheetUrl, part, parts) {
  const main = jobs.filter(j => !j.note);
  const check = jobs.filter(j => j.note);
  const groups = Object.create(null);
  main.forEach(j => (groups[j.alerts[0]] = groups[j.alerts[0]] || []).push(j));

  const hiddenParts = [];
  let hidden = 0;
  if (res) {
    if (res.dupes) hiddenParts.push(`${res.dupes} repeats`);
    if (res.appliedHidden) hiddenParts.push(`${res.appliedHidden} already applied`);
    if (res.oldHidden) hiddenParts.push(`${res.oldHidden} older than ${CONFIG.MAX_POSTED_DAYS} days`);
    if (res.noPayHidden) hiddenParts.push(`${res.noPayHidden} with no pay listed`);
    if (res.lowPayHidden) hiddenParts.push(`${res.lowPayHidden} under $${CONFIG.MIN_HOURLY_PAY}/hr`);
    hidden = res.dupes + res.appliedHidden + res.oldHidden + res.noPayHidden + res.lowPayHidden;
  }

  let html = '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.4">';
  html += `<p><b>${main.length} new</b>` + (check.length ? ` · ${check.length} to check` : '') +
          (hiddenParts.length ? ` · hidden: ${hiddenParts.join(', ')}` : '') +
          (parts > 1 ? ` · part ${part} of ${parts}` : '') +
          ` · <a href="${esc_(sheetUrl)}">full log</a></p>`;
  Object.keys(groups).sort().forEach(alert => {
    html += `<h3 style="margin:18px 0 6px">${esc_(alert)} (${groups[alert].length})</h3>`;
    groups[alert].forEach(j => { html += jobHtml_(j); });
  });
  if (check.length) {
    html += `<h3 style="margin:24px 0 2px">Check before applying (${check.length})</h3>` +
            '<p style="margin:0 0 10px;color:#888">Possible repeats. They are shown, not hidden, ' +
            'because they might be different jobs.</p>';
    check.forEach(j => { html += jobHtml_(j); });
  }
  html += '</div>';

  const plain = jobs.map(jobText_).join('\n\n');
  let subject = main.length
    ? `Indeed: ${main.length} new job${main.length === 1 ? '' : 's'}` +
      (check.length ? ` + ${check.length} to check` : '')
    : `Indeed: ${check.length} job${check.length === 1 ? '' : 's'} to check`;
  if (hidden) subject += ` (${hidden} hidden)`;
  if (parts > 1) subject += ` [${part}/${parts}]`;
  GmailApp.sendEmail(Session.getEffectiveUser().getEmail(), subject, plain,
                     { htmlBody: html, name: 'Indeed Deduper' });
}

function jobHtml_(j) {
  const meta = [j.company, j.location, j.salary, j.posted].filter(Boolean).map(esc_).join(' · ');
  const also = j.alerts.length > 1
    ? `<br><span style="color:#888">also matched: ${esc_(j.alerts.slice(1).join(ALERT_SEP))}</span>` : '';
  const note = j.note ? `<br><span style="color:#b26b00">${esc_(j.note)}</span>` : '';
  return `<p style="margin:0 0 12px"><a href="${esc_(j.url)}"><b>${esc_(j.title)}</b></a>` +
         `<br><span style="color:#555">${meta}</span>${also}${note}</p>`;
}

function jobText_(j) {
  return `${j.title} - ${j.company}, ${j.location}` + (j.note ? `\n(${j.note})` : '') + `\n${j.url}`;
}

/* ───────────────────────── storage ───────────────────────── */

function getSpreadsheet_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('SHEET_ID');
  if (id) return openSheet_(id);
  const ss = SpreadsheetApp.create(CONFIG.SHEET_NAME);
  ss.getSheets()[0].setName('jobs');
  props.setProperty('SHEET_ID', ss.getId());
  return ss;
}

// If the Sheet can't be opened, stop with an error. Quietly starting a new, empty Sheet
// would lose your history and resend every job.
function openSheet_(id) {
  try {
    return SpreadsheetApp.openById(id);
  } catch (e) {
    throw new Error(`Couldn't open the "${CONFIG.SHEET_NAME}" Sheet (${e.message}). ` +
                    'If you deleted it on purpose, delete the SHEET_ID script property ' +
                    '(Project Settings > Script Properties) to start a new one.');
  }
}

function getJobsSheet_(ss) {
  const sh = ss.getSheetByName('jobs') || ss.getSheets()[0];
  if (sh.getRange(1, HEADERS.length).getValue() !== HEADERS[HEADERS.length - 1]) {
    // New sheet, or one from an older version without the newest columns:
    // (re)write the headers and keep the data.
    sh.getRange(1, 1, sh.getMaxRows(), HEADERS.length).setNumberFormat('@'); // keep job keys as text
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function getAppliedSheet_(ss) {
  const sh = ss.getSheetByName('applied') || ss.insertSheet('applied');
  if (sh.getRange(1, APPLIED_HEADERS.length).getValue() !== APPLIED_HEADERS[APPLIED_HEADERS.length - 1]) {
    // New tab, or a v2/v3 tab without locations: rebuild the Indeed Apply rows from Gmail.
    sh.getRange(1, 1, sh.getMaxRows(), APPLIED_HEADERS.length).setNumberFormat('@');
    sh.getRange(1, 1, 1, APPLIED_HEADERS.length).setValues([APPLIED_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
    rebuildApplied_(sh);
  }
  return sh;
}

// Keeps rows you typed yourself and re-imports every Indeed Apply confirmation.
function rebuildApplied_(sh) {
  const n = sh.getLastRow() - 1;
  let manual = [];
  if (n > 0) {
    const range = sh.getRange(2, 1, n, APPLIED_HEADERS.length);
    manual = range.getValues().filter(r => (r[1] || r[2]) && r[3] !== 'Indeed Apply');
    range.clearContent();
  }
  if (manual.length) appendRows_(sh, manual);
  syncApplied_(sh, loadApplied_(sh), applyQuery_(), 500);
}

// Index of the applied tab:
//   exact - title|company|location you applied to (hidden from the digest)
//   any   - title|company from rows you typed WITHOUT a location (hidden everywhere)
//   loose - title|company -> one application, for "you applied to..." notes
function loadApplied_(sh) {
  const idx = { exact: new Set(), any: new Set(), loose: new Map(), rows: new Set() };
  const n = sh.getLastRow() - 1;
  if (n > 0) {
    sh.getRange(2, 1, n, APPLIED_HEADERS.length).getValues().forEach(r => addApplied_(idx, {
      date: dateText_(r[0]), title: r[1], company: r[2], source: r[3], location: r[4],
    }));
  }
  return idx;
}

function addApplied_(idx, a) {
  if (!a.title || !a.company) return;
  const tc = appliedKey_(a.title, a.company);
  const loc = normLoc_(a.location);
  idx.rows.add(tc + '|' + loc);
  if (loc) idx.exact.add(tc + '|' + loc);
  else if (a.source !== 'Indeed Apply') idx.any.add(tc);
  if (!idx.loose.has(tc)) idx.loose.set(tc, a);
}

function syncApplied_(sh, idx, query, max) {
  const rows = [];
  for (let start = 0; start < max; start += 100) {
    const threads = GmailApp.search(query, start, Math.min(100, max - start));
    if (!threads.length) break;
    GmailApp.getMessagesForThreads(threads).forEach(ms => ms.forEach(m => {
      if (!isFrom_(m, CONFIG.APPLY_SENDER)) return;
      const a = parseApplication_(m.getBody(), m.getSubject());
      if (!a) return;
      if (idx.rows.has(appliedKey_(a.title, a.company) + '|' + normLoc_(a.location))) return;
      a.date = fmtDate_(m.getDate(), 'yyyy-MM-dd');
      a.source = 'Indeed Apply';
      addApplied_(idx, a);
      rows.push([a.date, a.title, a.company, a.source, a.location]);
    }));
    if (threads.length < 100) break;
  }
  if (rows.length) appendRows_(sh, rows);
  return rows.length;
}

// One read of the jobs tab: what you've been sent, what was hidden, and jobs whose
// digest never went out.
function readJobs_(sh) {
  const seen = emptySeen_();
  const pending = [];
  const n = sh.getLastRow() - 1;
  if (n < 1) return { seen, pending };
  sh.getRange(2, 1, n, HEADERS.length).getValues().forEach((r, i) => {
    const jk = String(r[COL.JK] || '');
    const key = String(r[COL.KEY] || '');
    const status = String(r[COL.STATUS] || '');
    rememberJob_(seen, { jk, key, status }, dateText_(r[COL.FIRST]));
    if (status === 'pending') {
      pending.push({
        row: i + 2, title: r[COL.TITLE], company: r[COL.COMPANY], location: r[COL.LOCATION],
        salary: r[COL.SALARY], posted: r[COL.POSTED], alerts: String(r[COL.ALERT]).split(ALERT_SEP),
        jk, key, url: r[COL.LINK], status, note: r[COL.NOTE] || '',
      });
    }
  });
  return { seen, pending };
}

function appendJobs_(sh, jobs) {
  const rows = jobs.map(j => [
    fmtDate_(j.seenAt, 'yyyy-MM-dd HH:mm'), j.title, j.company, j.location, j.salary, j.posted,
    j.alerts.join(ALERT_SEP), j.jk, j.key, j.url, j.status, j.note || '',
  ]);
  const start = appendRows_(sh, rows);
  jobs.forEach((j, i) => { j.row = start + i; });
}

function markSent_(sh, jobs) {
  const n = sh.getLastRow() - 1;
  if (n < 1) return;
  const range = sh.getRange(2, COL.STATUS + 1, n, 1);
  const vals = range.getValues();
  jobs.forEach(j => {
    const r = vals[j.row - 2];
    if (r && r[0] === 'pending') r[0] = 'new';
  });
  range.setValues(vals);
}

// Adds rows after the last one, growing the sheet first if needed. Writes plain text
// (so a job ID like "1234e567" isn't turned into a number), and puts an apostrophe in
// front of anything starting with "=" so a job title can never run as a formula.
function appendRows_(sh, rows) {
  const start = sh.getLastRow() + 1;
  const missing = start + rows.length - 1 - sh.getMaxRows();
  if (missing > 0) sh.insertRowsAfter(sh.getMaxRows(), missing);
  const safe = rows.map(r => r.map(v => (typeof v === 'string' && v.startsWith('=') ? "'" + v : v)));
  sh.getRange(start, 1, rows.length, rows[0].length).setNumberFormat('@').setValues(safe);
  return start;
}

/* ───────────────────────── helpers ───────────────────────── */

function alertQuery_() { return 'from:' + CONFIG.ALERT_SENDER; }
function applyQuery_() { return 'from:' + CONFIG.APPLY_SENDER; }

// Alerts the script hasn't filed yet.
function unhandledQuery_() {
  return `${alertQuery_()} ${CONFIG.NEW_WINDOW} -label:${labelSearchName_(CONFIG.LABEL)}` +
         ` -label:${labelSearchName_(CONFIG.REVIEW_LABEL)}`;
}

// The alert messages in these threads, oldest first. `mixed` holds the indexes of threads
// that also contain anything else (like your own reply); those are never archived.
function collectMessages_(threads) {
  const items = [];
  const mixed = new Set();
  GmailApp.getMessagesForThreads(threads).forEach((ms, ti) => {
    if (!ms.length) mixed.add(ti);
    ms.forEach(m => {
      if (!isFrom_(m, CONFIG.ALERT_SENDER)) { mixed.add(ti); return; }
      items.push({ ti, m: { subject: m.getSubject(), from: m.getFrom(),
                            body: m.getPlainBody() || '', date: m.getDate() } });
    });
  });
  items.sort((a, b) => a.m.date - b.m.date);
  return { msgs: items.map(x => x.m), msgThread: items.map(x => x.ti), mixed };
}

// Exact sender check, so a lookalike address can't pass for Indeed.
function isFrom_(m, address) {
  const from = String(m.getFrom() || '').trim();
  const angle = from.match(/<([^<>]+)>\s*$/);
  return (angle ? angle[1] : from).trim().toLowerCase() === address.toLowerCase();
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

function labelSearchName_(name) {
  return name.toLowerCase().replace(/[\s\/]+/g, '-');
}

function removeTriggers_() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'run')
    .forEach(t => ScriptApp.deleteTrigger(t));
}

function fmtDate_(d, pattern) {
  return Utilities.formatDate(new Date(d), Session.getScriptTimeZone(), pattern);
}

function dateText_(v) {
  return v instanceof Date ? fmtDate_(v, 'yyyy-MM-dd') : String(v || '').slice(0, 10);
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
