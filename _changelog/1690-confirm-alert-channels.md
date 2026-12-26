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
- **No alert is lost to a short failure.** When the mail provider or an endpoint
  only says "not now" and nobody has the alert, the next runs try again, for
  about an hour. An approval is no longer missed when the stored score could not
  be read, or when many other events came before it.
- **Checked at the moment of sending.** A rule that was switched off, an account
  that was suspended or a plan that ended stops a message also when a run had
  already begun.
- **Webhook addresses** that differ only after a `#`, or by a dot at the end of
  the host, count as one.
