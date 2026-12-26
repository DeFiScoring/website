## Unreleased — Portfolios respect the plan's wallet limits (#1024)

No route uses the membership store yet, so portfolios do not change for users
today. The two watched-wallet fixes at the end are live once released.

- The account's own linked and watched wallets are the count (owner decision,
  2026-12-22). A wallet counts once, however many portfolios hold it.
- A portfolio can hold a linked or watched wallet only if it is on the account.
  Anything else is refused before it is written, with the limit when the plan
  is full.
- A downgrade can be applied to all of an account's portfolios: the owner picks
  which linked wallets stay active, the rest stop being monitored and keep
  their history. An upgrade resumes them.
- `GET /api/quota` and the portfolios use one count.
- Watched wallets: several requests to add one, sent at the same moment, could pass the
  plan's limit. The count and the insert are now one database statement.
- Adding a wallet that is already watched says so, also at the limit.
- Watched wallets: one with two scores written in the same millisecond was listed
  twice. It is listed once, with the later score.
- In portfolios (not yet reachable): after a downgrade, a wallet the owner kept
  can join another portfolio or chain. A wallet the plan paused resumes after
  an upgrade, even if the owner edited something else about it meanwhile.
- Fix: editing a portfolio member while the account is over its plan no longer
  resumes watching wallets that are on hold, and no longer drops the portfolio
  out of the alert lane.
