# Indeed Alert Deduper

A Google Apps Script that turns overlapping Indeed job-alert emails into one clean digest of jobs I haven't seen yet.

## The problem

I run a dozen Indeed job alerts ("data analyst", "business analyst", "data entry", "help desk", ...). They overlap heavily, so the same posting would show up in my inbox three or four times under different alerts, mixed in with jobs I'd already applied to and postings that were weeks old.

## Result

On the first run, the script read 541 job listings from two days of alerts. **282 of them (52%) were repeats.** Every listing after that is checked against everything I've already been sent.

<img width="863" height="714" alt="Example 1" src="https://github.com/user-attachments/assets/dba29e1b-e335-45e3-818b-39d3d8d7b910" />
<img width="1920" height="911" alt="Example 2" src="https://github.com/user-attachments/assets/5ce4e9eb-17b6-476d-9b8e-51b594373abe" />

## What it does

Every 4 hours, on Google's servers (my computer doesn't need to be on):

1. Finds new Indeed alert emails in Gmail.
2. Parses each email's plain-text body into individual jobs (title, company, location, pay, posting age, Indeed job ID).
3. Hides a job if:
   - I've been sent it before, matched by Indeed job ID **or** by title + company + location, which also catches sponsored listings and reposts that get a new ID;
   - I've already applied to it, read from Indeed Apply confirmation emails plus any rows I add by hand for jobs I applied to on other sites;
   - it was posted more than 14 days ago;
   - it lists no pay, or its top pay is under a floor I set (optional).
4. Emails me one digest of what's left, grouped by alert, noting when several alerts matched the same job.
5. Labels and archives the original alert emails.
6. Logs every job to a Google Sheet with a status (`new`, `applied`, `too old`, `no pay`, `low pay`, `backfill`), so nothing is ever deleted, only hidden.

## Setup

1. Go to [script.google.com](https://script.google.com) → **New project**, paste in `indeed_deduper.gs`, and save.
2. Run `setup` once and approve the Gmail and Sheets permissions. Google warns that the app is unverified because you wrote it yourself. Click **Advanced → Go to project**.
3. Run `backfill` once. It records the last 30 days of alerts and your past Indeed applications without emailing or archiving anything. If the log says "Paused," run it again.

To stop it, run `uninstall`.

## Settings

All settings are in `CONFIG` at the top of the file.

| Setting | Default | What it does |
|---|---|---|
| `RUN_EVERY_HOURS` | 4 | How often it checks (1, 2, 4, 6, 8 or 12) |
| `MAX_POSTED_DAYS` | 14 | Hide postings older than this (0 = off) |
| `REQUIRE_PAY` | true | Hide jobs with no pay line |
| `MIN_HOURLY_PAY` | 0 | Hide jobs whose top pay is below this $/hr (0 = off) |
| `BACKFILL_DAYS` | 30 | How far back `backfill` looks |
| `ARCHIVE_ORIGINALS` | true | Archive the original alert emails |

## Limitations

- **Estimated pay:** When a posting has no salary, Indeed shows its own estimate, and the emails don't mark which salaries are estimates. So `REQUIRE_PAY` hides very little.
- **Closed jobs:** The script can't tell whether a job has closed. That would mean loading Indeed's job pages, which block scripts. Posting age is used as a stand-in.
- **Format changes:** If Indeed changes its email format, parsing can break. When an email can't be parsed, it stays in the inbox instead of being archived, so nothing is lost.

## Privacy

Everything runs inside your own Google account. No data is sent to any outside server.

## How it was built

I built this with Claude (AI-assisted development). I defined what it needed to do, ran it on my own inbox, and drove each revision from what I saw in real use:

- **v1:** dedupe across alerts and send a single digest.
- **v2:** after the first digest surfaced jobs I'd already applied to and old postings, added `backfill`, applied-job matching and the posting-age filter.
- **v3:** added the pay filters.

Before each version shipped, the parser was tested against excerpts from real alert emails.
