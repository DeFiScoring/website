## Unreleased — Portfolios respect the plan's wallet limits (#1024)

No route uses the membership store yet, so nothing changes for users today.

- The account's own linked and watched wallets are the count (owner decision,
  2026-12-22). A wallet counts once, however many portfolios hold it.
- A portfolio can hold a linked or watched wallet only if it is on the account.
  Anything else is refused before it is written, with the limit when the plan
  is full.
- A downgrade can be applied to all of an account's portfolios: the owner picks
  which linked wallets stay active, the rest stop being monitored and keep
  their history. An upgrade resumes them.
- `GET /api/quota` and the portfolios use one count.
