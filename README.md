# Indeed Alert Deduper

A Google Apps Script that turns overlapping Indeed job-alert emails into one clean digest of jobs I haven't seen yet.

## The problem

I run a dozen Indeed job alerts ("data analyst", "business analyst", "data entry", "help desk", ...). They overlap heavily, so the same posting would show up in my inbox three or four times under different alerts, mixed in with jobs I'd already applied to and postings that were weeks old.

## Result

On the first run, the script read 541 job listings from two days of alerts. **282 of them (52%) were repeats.** Every listing after that is checked against everything I've already been sent.

<img width="804" height="708" alt="Example 1" src="https://github.com/user-attachments/assets/8c9d0d16-efd4-4d3d-afbf-0625f24474f1" />
<img width="1920" height="911" alt="Example 2" src="https://github.com/user-attachments/assets/2ee1ad3d-1436-4e3e-a553-4947d11692ca" />

## What it does

Every 4 hours, on Google's servers (my computer doesn't need to be on):

1. Finds new Indeed job-alert emails in Gmail.
2. Parses each email's plain-text body into individual jobs (title, company, location, pay, posting age, Indeed job ID).
3. Hides a job only when it's certainly not new:
   - it has the same Indeed job ID as a job I was already sent. Sponsored listings have no ID and get a new tracking link in every email, so those are matched on title + company + location;
   - I already applied to that title at that company in that location, read from Indeed Apply confirmation emails plus any rows I add by hand for jobs I applied to on other sites;
   - it was posted more than 14 days ago;
   - it lists no pay, or its top pay is under a floor I set (optional).
   A hidden job is checked again if it shows up later, so a job hidden for having no pay is sent once it lists pay.
4. Emails me a digest of what's left, grouped by alert. Possible repeats that aren't certain (same title, company and location but a different job ID, or the same title at a company I applied to in another location) go in a separate **Check before applying** section with the reason, instead of being hidden.
5. Archives the alert emails it read. If an email couldn't be verified as read completely, or its thread holds anything else (like my own reply), it stays in the inbox with the label `Indeed-Needs-Review`.
6. Logs every job to a Google Sheet with a status, so nothing is ever deleted, only hidden.

### Reliability

- **No job is lost if an email fails to send.** Jobs are saved as `pending` first and only marked `new` after the digest is sent. If sending fails, they're retried on the next run.
- **Large digests are split** into several emails, because Apps Script rejects email bodies over 200 KB on gmail.com accounts.
- **Partly read emails are caught.** Each alert says how many jobs it lists ("Jobs 1-18 of 18"). If the count doesn't match, or the line is missing, the email goes to `Indeed-Needs-Review` instead of being archived.
- **`backfill` and the scheduled runs never overlap.** They share a lock, and scheduled runs wait until a paused backfill finishes.
- **History is never silently lost.** If the Sheet can't be opened, the script stops with an error instead of starting a new, empty Sheet and resending everything.
- **Only real Indeed emails are read.** The sender address must match exactly, so a lookalike address can't feed it jobs.
- **Job titles can't run as Sheet formulas.** Text starting with `=` is stored as plain text.

## Setup

1. Go to [script.google.com](https://script.google.com) → **New project**, paste in `indeed_deduper.gs`, and save.
2. Run `setup` and approve the Gmail and Sheets permissions. Google warns that the app is unverified because you wrote it yourself. Click **Advanced → Go to project**. Setup creates the Sheet and labels, imports your past Indeed applications, and test-reads your recent alerts. Nothing is emailed or archived. The log shows how many jobs it read from each email.
3. **Optional:** run `preview` to see what the next digest would contain. It doesn't create or change anything.
4. **Optional:** run `backfill`. It records the last 30 days of alerts as already seen, without emailing or archiving anything. Skip it if you want your first digest to include recent jobs you haven't looked at yet. If the log says "Paused," run it again.
5. Run `start` to turn on automatic runs. `stop` turns them off.

Other tools: `checkParser` re-runs the read test at any time, and `cancelBackfill` abandons a paused backfill.

**Upgrading from an earlier version:** replace all the code and save. Nothing else to run, and don't run `stop` or `backfill` to upgrade. The Sheet adds any new columns on the next run.

## Settings

All settings are in `CONFIG` at the top of the file.

| Setting | Default | What it does |
|---|---|---|
| `RUN_EVERY_HOURS` | 4 | How often it checks (1, 2, 4, 6, 8 or 12) |
| `MAX_POSTED_DAYS` | 14 | Hide postings older than this (0 = off) |
| `REQUIRE_PAY` | true | Hide jobs with no pay line |
| `MIN_HOURLY_PAY` | 0 | Hide jobs whose top pay is below this $/hr (0 = off) |
| `BACKFILL_DAYS` | 30 | How far back `backfill` looks |
| `ARCHIVE_ORIGINALS` | true | Archive the alert emails after reading them |
| `MAX_EMAIL_BYTES` | 150000 | Split the digest into several emails above this size |

## The Sheet

**jobs** tab: one row per job, with a **Status**:

| Status | Meaning |
|---|---|
| `new` | Sent to me in a digest |
| `pending` | Saved, digest not sent yet (retried every run) |
| `applied` / `too old` / `no pay` / `low pay` | Hidden, for that reason |
| `backfill` | Recorded by `backfill`, never sent |

The **Note** column explains why a job went in the "Check before applying" section.

**applied** tab: every application the script knows about. Add a row with the Title, Company and Location of anything you applied to outside Indeed. If you leave Location blank, that title at that company is hidden everywhere.

## Limitations

- **Estimated pay:** When a posting has no salary, Indeed often shows its own estimate, and the emails don't mark which salaries are estimates. So `REQUIRE_PAY` only hides jobs with no pay line at all, which was 15 of 193 jobs in a sample of my alerts.
- **Closed jobs:** The script can't tell whether a job has closed. That would mean loading Indeed's job pages, which block scripts. Posting age is used as a stand-in.
- **Applications have no job ID:** Indeed Apply confirmation emails don't include the job ID, so applications are matched on title + company + location. Uncertain matches are shown with a note rather than hidden.
- **Only job-alert emails:** "Recommended for you" emails (match.indeed.com) use a different single-job format, so the script leaves them alone.
- **Format changes:** If Indeed changes its email format, parsing can break. Those emails stay in the inbox under `Indeed-Needs-Review`, so nothing is lost. This already happened once: in December 2026 Indeed changed its subject lines, and v4.2 now reads alert names from the email body instead.

## Privacy

Everything runs inside your own Google account. No data is sent to any outside server.

## How it was built

I built this with Claude (AI-assisted development). I defined what it needed to do, ran it on my own inbox, and drove each revision from what I saw in real use:

- **v1:** dedupe across alerts and send a single digest.
- **v2:** after the first digest surfaced jobs I'd already applied to and old postings, added `backfill`, applied-job matching and the posting-age filter.
- **v3:** added the pay filters.
- **v4:** a code review flagged six possible problems. I checked each one against my real emails and fixed the ones that held up. Duplicates are now matched on job ID first, with uncertain repeats shown instead of hidden (one real case in my alerts: the same title at the same company and city, posted under two different IDs). Other fixes: applications are matched on location, partly read emails are flagged for review, failed digests are retried, large digests are split, and the setup steps are safer.

- **v4.1:** tested an alternative revision (v5) against my real emails. Kept its improvements: `preview`, exact sender checks, stopping instead of starting a new Sheet, never archiving a thread that holds my own reply, more reliable posting-age reading, keeping the latest pay when a job repeats, re-checking hidden jobs, and storing text safely in the Sheet. Left out two of its changes after the replay showed problems: matching sponsored listings by link (their links change in every email, so the same ads kept coming back), and scheduling only after a successful first run (a failed run left no schedule at all).

- **v4.2:** Indeed changed its subject lines ("Business Analyst at WEVO and 17 more new jobs"), so the digest's group headings showed job titles instead of alert names. Alert names now come from the email body ("10 new data analyst jobs in Santa Clara, CA"). Also fixed titles that showed "&lt;" instead of "<".

Each version is tested before release with a simulated Gmail and Google Sheet. For v4.2 that was 14 real alert emails from 10 different alerts, in both subject formats (203 jobs, all read completely), the same emails replayed in the order they arrived, and 89 test cases. The test suite was also checked by deliberately breaking each protection and confirming a test fails.
