# Decision: what the privacy policy says about alert destinations and codes

**Status: open, for the designated owner.** Nothing in `privacy.md` is changed. Engineering
can state the facts below; the wording and the retention periods are the owner's.

## Why now

#1690 lets a member confirm an alert channel. From then on the site stores a mailbox,
a Telegram chat or a web address, and sends a code and alerts to it. `privacy.md` says
neither. It should say so before #1690 is live.

## What the code does (#1690, #1703)

| Data | Where | Kept |
|---|---|---|
| Destination (mailbox, chat id or web address), its label, when it was confirmed | `alert_channels` | Until the member removes the channel or deletes the account. Also when a paid plan ends |
| Confirmation code | `alert_channels`, only as a keyed digest, never the code | Works for 30 minutes and 5 tries. The digest of an unused code stays until the next code, or until the channel is confirmed or removed |
| Counters that limit codes per destination and account | `auth_email_throttles` | Removed by the scheduled cleanup after they expire |
| Alert history: rule, channel, time, result, and the figures of the alert | `alert_deliveries` | **No limit today.** Removed with the account |
| Webhook signing secret | `alert_channels` | Until the channel is removed |

- Mail is sent through Google (Gmail), Telegram messages through Telegram. A webhook goes to the address the member gives.
- The message names the wallet and what happened.
- The account download holds the destinations and the history. It leaves out code digests and signing secrets.
- Neither codes nor destinations are logged.

## Decisions

1. **Does the policy get a paragraph on alerts?** Recommended: yes, before #1690 goes live.
2. **How long is the alert history kept?** No recommendation. Until it is decided it is kept until the account is deleted, and the policy has to say that.
3. **Are destinations kept when a paid plan ends?** Today yes, unused, so that alerts go on after a renewal.
4. **Are Google and Telegram named as providers?** Recommended: yes. Section 5 lists neither for sending messages.

## Draft wording, not approved

> **Alerts.** If you set up alerts, we store where to send them: an email address, a Telegram
> chat or a web address. We send a code there to confirm that it is yours, and store only a
> protected form of that code. The code works for 30 minutes. We send email through Google and
> chat messages through Telegram. We keep the destination until you remove it or delete your
> account, and the history of sent alerts until you delete your account.

## Merge note

#1671 and #1689 also change privacy pages. The paragraph above belongs in `privacy.md`,
sections 1, 5 and 6, together with a new effective date.
