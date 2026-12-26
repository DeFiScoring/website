## Unreleased — Every page: readable text, plain words, controls for a phone (#1747)

- **Every page.** No text under 12 px, fields with a visible edge, and 44 px
  buttons on a touch screen. Codes and raw errors became sentences.
- **Public pages.** One header with a menu that closes, a Help column in the
  footer, and a list of contents on long documents. The migration notes open at
  `/api/migration/` and the badge page at `/badge/`.
- **Dashboard.** One wallet menu. Signed out, each page says what it shows. A
  failed read is no longer described as "nothing found".
- **Account.** The page says who is signed in, when a payment did not go through
  and when a plan ends, and offers download and deletion.
- **Risk inbox (sample).** A price change is always a percentage. `-1` used to
  mean minus 100%.
- **Admin.** Account changes need a reason, and a refund on its way takes no
  second press.
