# Runs by people: U093, U094 and U095 (#713, #742, #833)

**No run has happened. Every result is blank.** Automated browser checks exist ([emulation](../design/issue-713/qa/emulation.md)), but they cannot stand in for these three. Do not fill in a row for a run that did not take place, and do not copy an automated result into it.

For the full set of runs a tester needs, in order, start at [`device-test-packet.md`](device-test-packet.md).

| Check | Who | Needs |
|---|---|---|
| U093 Keyboard and zoom | Anyone who did not build the page, without a mouse | A computer with Chrome and one other browser |
| U094 Physical devices | The same person or another | An iPhone with Safari and an Android phone with Chrome |
| U095 Accessibility audit | People who use a screen reader every day, at least one on NVDA or JAWS and one on VoiceOver or TalkBack | Their own device and settings |

The owner finds and pays the participants for U095. Follow [consent and data handling](../discovery/consent-and-data-handling.md). Use a preview with sample data, never a member's account.

## The five tasks

Every run uses the same tasks, on the same commit.

1. Open `/research/`, find one asset and read why it has or has no rating.
2. Open `/dashboard/watchlist/`, add the sample address, then remove it.
3. Open `/dashboard/alerts/` and change one delivery setting.
4. Open `/dashboard/approvals/` with the sample wallet and say which approvals were not checked.
5. Open `/pricing/` and say which plan includes the export you want.

Tell the participant the goal, not the steps. Do not help. If they stop, write down where.

## What to record

**U093.** For each task, at 100%, 200% and 400% zoom:
- Every control can be reached and used, in an order that makes sense.
- You can always see where the focus is, and nothing covers it.
- Focus goes somewhere sensible after a dialog or menu closes.
- Nothing needs sideways scrolling, except a wide table inside its own box.

**U094.** For each task, on each phone, upright and sideways:
- Every control responds to the first tap.
- The on-screen keyboard does not hide the field you are typing in.
- Text set to the largest system size stays readable and complete.
- Going back, and returning after the phone was locked, does not show old figures as current.

**U095.** For each task:
- The participant can say what the page is for from its title and headings.
- A missing or out-of-date figure is announced as that, not skipped and not read as zero.
- A change after an action (saved, failed, loading) is announced.
- Finished alone, finished with difficulty, or not finished. In the participant's words, what got in the way.

## Record sheet

One row per task and setting. Name people by participant number and role only.

| Check | Date | Commit | Participant | Device, system, browser, assistive technology | Task | Setting | Result | What happened | Issue |
|---|---|---|---|---|---|---|---|---|---|
| | | | | | | | | | |

A run counts when all five tasks have a result, including the failed ones. The check passes when no task is "not finished" and every problem has an issue. The reviewer role then records it in [`ui-release-gate.json`](ui-release-gate.json); a session may not.
