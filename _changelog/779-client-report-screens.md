## Unreleased — Screens for client reports, shared links and repeat reviews (#779, #781, #782)

**Client reports:** an owner can add a client and people, give or withdraw
permissions, and share, correct or withdraw issued copies. An analyst sends a
report for review. The reviewer opens the author's file, sees what changed and
approves, returns or rejects that exact report. Figures never leave the device:
the page checks the file against the report's digest.

**Shared report:** a recipient sees whether their copy is current, its history,
and whether a file they have is the issued one. A link now holds its token after
`#`, so it reaches no server log.

**Compare and repeat reports:** two saved reports can be compared and exported
with the same exclusions as on screen. Reminders stay on the device. Server
schedules can be paused, resumed, skipped and cancelled.

The server routes stay off by default, and no link to client reports is shown
until `client_books` is on.
