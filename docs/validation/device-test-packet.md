# Device and assistive technology test packet

For the tester the owner names. **Nothing in this packet has been run.** Browser emulation is recorded elsewhere and is
not device evidence: do not copy an emulated result into any sheet below.

## What you need

- The commit to test, and a preview of it with sample data. The owner arranges both. Never use a member's account or
  the public site signed in.
- For part 4: two sample accounts, A and B, each with its own sample wallet, watchlist, alert and saved report, and the
  Pro switches `pro_shell` and `pro_reports` on in the preview only.
- An iPhone with Safari, an Android phone with Chrome, and a computer. For screen readers: VoiceOver on the iPhone,
  TalkBack on the Android phone, and NVDA on Windows. Participants who use a screen reader every day should use their
  own device and settings.

## The runs, in order

| Part | Script | Time | Serves |
|---|---|---|---|
| 1 | Public research: [`accessibility-manual-pass.md`](../accessibility-manual-pass.md) | 60 minutes for each configuration | #140, #139 |
| 2 | Five everyday tasks: [`manual-runs.md`](manual-runs.md) | 45 minutes for each person | #742 (U093 to U095), #833 |
| 3 | Reports on a phone, with a screen reader and on paper: [`pro-reports-s35/protocols.md`](pro-reports-s35/protocols.md) | 90 minutes | #742, #833, #777, #778 |
| 4 | Accounts, interruptions and failures: below | 60 minutes for each phone | #742, #833, #757, #845, #850 |
| 5 | Pro screens: below | 60 minutes for each phone | #810, #811, #814, #815, #816, #829, #850 |

## Part 4. Accounts, interruptions and failures

Run once on each phone, then once more with its screen reader. "Old figure" means any amount, score, wallet or report
name you saw before the step.

| Step | Expected | A failure is |
|---|---|---|
| 1. Sign in as A. Open Portfolio, Watchlist, Alerts and Reports | A's sample data on each | |
| 2. Lock the phone for 20 minutes, then unlock it on Portfolio | Figures are read again, or marked with their time | An old figure without its time |
| 3. Turn on flight mode, reload each page | The page says the data could not be loaded and offers to try again | An empty list, "no wallets", "no alerts" or a zero |
| 4. Turn flight mode off, choose the retry control | The data returns and focus does not jump to the top of the page | |
| 5. Start a wallet connection and dismiss the wallet's own window | The page says it was cancelled. You can start again | A spinner that stays, or a wallet shown as connected |
| 6. If the phone has two wallet apps, start a connection | You choose which one is used | One is used without asking |
| 7. Edit an alert, then take a call or switch app for a minute, then return | Your edit is still there and not marked as saved | A lost edit, or "saved" |
| 8. The person who runs the preview ends A's session on the server. On the phone, open Reports | You are asked to sign in. After it you are back on Reports | A's data still shown as current |
| 9. Sign out. Press Back several times | No page shows A's data | Any old figure |
| 10. Sign in as B on the same phone. Open the same four pages | Only B's data, in lists, search fields and notices | Anything of A's |
| 11. Open a link to one of A's reports while signed in as B | The same answer as for a report that does not exist | A title, a date or "you have no access to A's report" |

With the screen reader, also write down the exact words you hear at steps 3, 5, 8 and 11.

## Part 5. Pro screens

One phone upright and sideways, then at the largest text size. Use the sample book. For each screen: every control works
at the first touch, a missing value is said to be missing, every figure can be read with its column name, and nothing but
a wide table inside its own box scrolls sideways.

| Screen | Do | Look for |
|---|---|---|
| Risk inbox `/dashboard/inbox/` | Open the item at the top, read why it is there, then go back | You land on the same item. Missing coverage is listed, not left out |
| Stress lab `/dashboard/stress-lab/` | With one hand, change the price fall and compare with today | Each loan has its own result. No overall health factor |
| Dossiers `/dashboard/dossiers/` | Open an asset, its class page and its exposure page | What could not be traced is stated, with its amount |
| Flows `/dashboard/flows/` | Find a payment that is not settled and say why | The reason is on the page and not only in color |
| Reports `/dashboard/reports/` | Turn on "Preview as recipient" in a sample report with a private note | The note is not shown or read out |

A screen that the preview does not have is "not performed", with that reason.

## Record

One row for each part, step and device. Name people by participant number and role only.

| Date | Commit | Part and step | Participant | Device, system, browser, assistive technology and versions | Setting | Result (pass, fail, not performed) | What was seen or heard | Issue |
|---|---|---|---|---|---|---|---|---|
| | | | | | | not performed | | |

A failure gets its own issue with the step, what was expected, what happened and how bad it is. Someone who did not make
the fix repeats the step. The reviewer role then records the result in [`ui-release-gate.json`](ui-release-gate.json). A
session may not.
