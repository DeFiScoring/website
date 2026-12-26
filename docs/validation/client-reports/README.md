# Client reports, shared links and repeat reviews: what was checked

26 December 2026. Synthetic people, books and figures, local only. Every switch is off in production.
Issues: #779, #781, #782.

```bash
SITE_OUT=_site node scripts/build-site.mjs
SHOTS=<dir> node test/client-reports.cjs
```

`test/client-reports.cjs` drives the three pages in Chromium against the real router and migrations: 93/93.

| Page | Phone | Desktop |
|---|---|---|
| Client reports (#779) | [review](frames/review-390.png), [changes since the last version](frames/changes-390.png) | [owner](frames/owner-1280.png), [first visit](frames/client-reports-1440.png) |
| Shared report (#781) | [recipient, file checked](frames/recipient-390.png) | [without a link](frames/shared-report-1440.png) |
| Compare and repeat (#782) | [comparison without a percentage](frames/compare-390.png), [schedule with a draft and missed periods](frames/schedule-390.png), [opened draft](frames/scheduled-draft-390.png), [no figures on this device](frames/scheduled-no-figures-320.png) | [first visit](frames/report-periods-1440.png) |

## Results

| | Result |
|---|---|
| Working path | Submit, review, approve, issue, share, open, check, correct; compare two periods; pause, resume, skip and cancel a schedule; open the prepared draft and build it on the device |
| Denied or incomplete | Edited file, old version, removed reviewer, stranger, stopped link, damaged file, missing key, incomplete period, ended permission; a prepared draft of another person, after a downgrade, after a withdrawn permission, or without figures on the device; a saved sample is not taken for figures; early figures are used only when chosen |
| Keyboard | Approval and the file check are done by keyboard; focus moves to the result |
| Reflow | No sideways scrolling at 320 and 390 px, or at 1440 px with 200% text |
| Keyboard, `/dashboard/report-periods/` | Tab, arrows and Enter only: compare, the reminder (set, pause, resume, remove, skip), the permission, and a schedule (add, pause, resume, skip, cancel). Each step checks where focus is, that it is visible, and what is announced |
| Recovery | No connection, then "Try again" |
| Recovery, `/dashboard/report-periods/` | One request fails: the reason is announced, the choices stay, focus is back on the same button, and the retry adds one schedule. No connection at all: "Try again" brings the section back with the same choices. A failed pause changes nothing. The schedule is stored but its answer is lost: one more Enter adds nothing, and the page says the schedule is already there |
| Recovery, opening a prepared draft | The server answers late, at 390 and 1440 px: an open report, its text, unsaved work and focus stay, and the draft waits behind a button |
| Who may do what | `test/client-book-matrix.mjs`: 19 routes for nine kinds of caller |
| Daily draft | Through the Worker's own cron entry, in the same suite and in `test/workerd-runtime.mjs` |

## Not run

A real phone, Safari, Firefox, a screen reader, a paper print, and a copy issued through the hosted queue, bucket and key.
The announcements were read from the page, not heard through a screen reader. A draft for a client was opened with a made-up
server answer, because the page adds personal schedules only.
Those need people, devices or an owner decision: see
[the approval register](../../decisions/pro-commercial-packet-2026-12-25.md) and
[the protocols](../pro-reports-s35/protocols.md).

A reviewer cannot yet step aside from one report or be named for it. Any reviewer of the client may decide, and nobody
may approve their own report.
