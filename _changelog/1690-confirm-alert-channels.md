## Unreleased — Alerts arrive: a code confirms each channel, and messages say what happened (#1690)

- **Confirming a channel.** Adding a mailbox, a Telegram chat or a webhook sends
  it an 8-digit code, which is typed on the Alerts page. Alerts go to confirmed
  channels only, and there was no way to confirm one. The address someone signs
  in with needs no code. New route: `POST /api/alerts/channels/{id}/code`.
- **Messages.** Alert mails and Telegram messages say what happened, for which
  wallet and when. They used to print raw JSON.
- **Held-back alerts.** An alert that was due before its channel was confirmed is
  sent after that, if it still applies. New token approvals found before that
  stay listed as not sent.
- **Paid plans.** Alerts pause when a paid plan ends and go on when there is one
  again. Rules and channels stay listed and can be removed.
- **Webhooks.** An endpoint has 5 seconds to answer, not 10, and a slow one no
  longer holds up the alerts of other accounts.
- **Rules.** The page says when a rule reaches nobody, and why. A threshold that
  can mean two things is refused at its field.
