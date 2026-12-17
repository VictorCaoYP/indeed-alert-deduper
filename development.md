# Indeed Alert Deduper — Development and Testing Summary

**Current version:** V4.1\
**Tools:** Google Apps Script, Gmail, Google Sheets, Claude and ChatGPT\
**Last updated:** December 16, 2026

## 1. Problem and Objective

I receive many Indeed job alerts every day. Because my job alerts overlap, I often receive the same jobs multiple times. Some listings are also outdated or for positions I have already applied to.

Reviewing these emails repeatedly wastes time. My goal was to automate this process while reducing the risk of missing useful job opportunities.

## 2. Main Features

- Automatically processes Indeed job alerts every four hours.

- Hides duplicate and previously applied job listings.

- Hides jobs posted more than a specified number of days ago.

- Hides jobs with no pay listed, or pay below a minimum if that setting is enabled.

- Combines remaining jobs into a single email digest.

- Flags uncertain duplicates for human review.

- Archives processed alerts and marks them as read.

- Records job information and filtering reasons in Google Sheets.

- Provides a preview function without modifying Gmail or Google Sheets.

- Allows users to customize settings.

The tool does not permanently delete emails.

## 3. AI Collaboration and Prompts

Claude wrote the code for every version except V5, which ChatGPT wrote. I decided what the tool should do, used it on my real inbox, reported the problems I found, and chose which changes to keep. Claude ran the detailed tests using copies of my real emails.

I have limited experience with Google Apps Script, so I delegated the coding to AI while remaining responsible for the requirements, testing and final decisions.

### Selected prompts

The following prompts are lightly edited for spelling.

**November 21**

> Can I stop Indeed from sending me the same jobs every time by coding? My alerts overlap, so I get the same jobs multiple times.

**November 22**

> It works, but it's giving me older jobs that I already applied to or that are expired.

**November 22**

> Can you also make it so that only jobs with shown pay are listed?

**December 16 — after a code review**

> Are those actual limitations? If so, help me fix them.

**December 16 — about ChatGPT's V5**

> How's this one?

My instructions became more specific as I discovered new problems through actual use and testing.

## 4. Development History

| Version | Major changes |
| - | - |
| V1 | Combined my alerts into one digest and removed jobs that appeared in more than one alert. |
| V2 | Hid jobs I had applied to and old postings. Added backfill. |
| V3 | Added the pay filter. |
| V4 | A code review found six possible problems. Added job-ID matching, a "Check before applying" section, retries for failed emails, and a review label. |
| V5 (ChatGPT) | Added preview and better parsing. Introduced new bugs and changed my settings. |
| V4.1 | Kept V5's improvements, left out its bugs, and restored my settings. |

## 5. AI Failures and Human Decisions

### Problems with V5

ChatGPT's V5 passed 28 synthetic tests. However, Claude's review using 13 real Indeed alerts identified problems that these tests missed.

- **Repeated sponsored jobs:** Indeed gives sponsored jobs different tracking links each time. V5 relied on matching these links, causing four repeated ads to appear again during testing.

- **Scheduling failure:** If the first execution failed when starting automation, the scheduled trigger could be removed without being replaced.

- **Previously applied jobs:** V5 stopped automatically hiding jobs that I had already applied to.

- **Email management:** V5 disabled automatic archiving and marking alerts as read. All 13 alerts remained in the inbox during the replay.

- **Pay filtering:** V5 disabled the filter for jobs without listed pay.

The synthetic tests passed because they did not fully represent the behavior of real Indeed emails.

### My Decisions

After reviewing the differences, I chose V4.1 instead of V5.

I decided to:

- Keep automatic filtering of previously applied jobs.

- Keep automatic archiving and marking alerts as read.

- Keep filtering jobs without listed pay.

- Preserve separate job openings with different Indeed job IDs.

- Show uncertain reposts for human review rather than automatically hiding them.

- Keep the preview function so users can check results before making changes.

- Keep the improvements to email parsing and error handling.

- Stop adding new features unless further testing reveals significant problems.

These decisions were based on my original needs and the results of testing, rather than automatically accepting the newest AI-generated version.

## 6. Testing Results

### Initial Test

| Metric | Result |
| - | -: |
| Total listings | 541 |
| Repeated listings identified | 282 |
| Duplicate percentage | 52.1% |

### Detailed Testing by Claude

Claude tested the tool using copies of 13 real Indeed alerts.

| Metric | Result |
| - | -: |
| Real alert emails | 13 |
| Job listings | 193 |
| Listings successfully read | 193 |
| Test cases passed | 84/84 |
| Deliberately introduced bugs detected | 11/11 |

The deliberately introduced bugs were used to check whether the tests could detect incorrect behavior.

Testing also revealed that V5 re-sent four repeated sponsored ads, left all 13 original alerts in the inbox, and could disable automatic scheduling.

### Live V4.1 Preview — December 16

| Metric | Result |
| - | -: |
| Indeed alert emails | 4 |
| Total listings extracted | 76 |
| Listings identified as duplicates | 45 |
| Listings hidden for missing pay | 1 |
| Listings kept | 30 |
| Listings flagged for human review | 6 |
| Reported parsing warnings | 0 |
| Reduction in listings to review | 60.5% |
| Execution time | Approximately 4 seconds |

The six listings flagged for review were included in the 30 listings kept.

### Cross-Account Testing

V4.1 has been installed on a second Gmail account. Both accounts are currently waiting for new Indeed alerts to arrive.

Full verification of digest delivery, automatic scheduling, email archiving and repeat execution is still pending.

Independent user feedback has not yet been collected.

The testing results are promising, but they do not guarantee complete accuracy in every situation.

## 7. Current Limitations

- Different sponsored jobs with identical information may be treated as duplicates.

- Separate job openings with identical titles, companies and locations may be incorrectly hidden if they match previous applications.

- Changes to Indeed's email format could affect parsing.

- The tool cannot directly verify whether a job posting has closed.

- The tool cannot distinguish employer-provided pay from Indeed's estimated pay.

- Some filtering decisions depend on the information available in the original emails.

- The tool processes standard Indeed job-alert emails, not Indeed recommendation emails.

- Independent user testing and full cross-account verification are not yet complete.

## 8. Installation Instructions

1. Visit script.google.com and create a new project.

2. Paste the V4.1 source code and save.

3. Review the configuration settings.

4. Run `setup` and approve the required Google permissions.

5. Run `preview` and review the execution log.

6. Optionally run `backfill` to record historical listings.

7. Run `start` to enable automatic processing.

8. Run `stop` whenever automatic processing needs to be disabled.

New users should preview the results before enabling automatic processing.

Backfill is optional because it records historical listings as already seen, meaning those listings may not appear in future digests.

For users who are concerned about their original emails, automatic archiving and marking emails as read can be disabled in the configuration settings.

## 9. Lessons Learned

- Passing automated tests does not guarantee that a tool works correctly with real data.

- AI can introduce new problems while fixing existing ones.

- AI-generated code should be checked against the original requirements.

- Different AI models can identify weaknesses in each other's solutions.

- Real-world testing can reveal problems that synthetic testing misses.

- Human judgment is necessary when deciding between competing solutions.

- Users should remain responsible for the behavior of the tools they create with AI.

- A useful tool should be reliable, understandable and usable by other people.

## 10. AI Fluency Framework

| Competency | How I applied it |
| - | - |
| Delegation | Assigned coding, debugging and detailed testing to AI while retaining responsibility for the project's requirements. |
| Description | Explained the problems I experienced, defined expected behavior and refined my instructions as new problems appeared. |
| Discernment | Compared different AI-generated versions, reviewed their behavior and rejected V5 after real-world testing revealed problems. |
| Diligence | Tested the tool on my real inbox, examined results, documented limitations and began testing on another account. |

This project taught me that successfully using AI is not simply about generating working code. It also requires understanding the problem, checking the results, identifying risks and making informed decisions about which solutions to accept.
