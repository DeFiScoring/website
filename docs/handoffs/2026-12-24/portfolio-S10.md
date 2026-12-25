# Session 10 handoff: multi-wallet portfolio intelligence (2026-12-24)

Session `DFS-20261224-S10P`. Base `main` @ `bb2d4cc4`. Synthetic data only. Nothing was merged, deployed, migrated or switched on. Session `DFS-20261223-S06N` built most of this track; its handoff is `docs/handoffs/2026-12-24/portfolio-quant-S06.md` in #1490. This session checked that work separately and fixed what it found on `main`.

## What the pull request with this file fixes

Each fix has checks that fail on `main` without it.

| Issue | Was wrong on `main` |
|---|---|
| #850 | Two loan rows with one claim id: the second was dropped, so a breached loan could disappear while coverage said `complete` |
| #849 | Split routes and refunds were quarantined; a transfer between the member's own wallets could read as a trade; third-party repayments counted what was sent, not what arrived |
| #848, #760 | A partial shared read ran private alert rules as if it were complete |
| #1024 | Simultaneous requests to watch a wallet passed the plan limit; a wallet kept after a downgrade could not join a second portfolio; a plan pause became permanent if the owner edited the member |
| #815 | A wrapper with no legs read as a complete zero; missing units or supply stopped the page |
| #812 | "No liquidations" could show a market with borrowing as a true zero; account types never read were called unchanged |

## One change needed in #1473

In `worker/handlers/portfolio-v1.js`, `written()` calls `syncBook(user, id)` without the plan hold and without `alerting`. Proven through the real routes:

1. An account over its plan that has not yet chosen wallets: any member edit starts observing all its wallets again.
2. The same call moves the portfolio's reads out of the alert lane.

Calling `applyPlanToPortfolios(c.db, c.user, { clock: c.clock })` there instead fixes both, with `portfolio-v1` 84/84, `portfolios-page` 23/23 and `portfolio-risk-v1` 62/62.

## One authority for wallet limits (#1024)

- Count: `WALLET_COUNT_SQL` in `worker/lib/wallet-capacity.js`. Limits: `TIERS` in `worker/lib/tiers.js`. The quota page and the membership store use both.
- Linking and watching a wallet repeat the count inside their own insert, because the count and the write must be one statement. They read the same tables and the same limits.
- Billing webhook, late payment, admin change, unlink and unwatch all reach the portfolios through `syncPlanMembership` in #1473. On `main` nothing calls it yet.
- No duplicate counter is left to remove.

## Issues

None can be closed yet.

| Issue | State | What is left | Who |
|---|---|---|---|
| #1024, #847 | Built in #1473 | The change above; merge; migrations 0056 and 0069 | S06N; owner |
| #844 | On `main`; routes in #1473 | Merge; migration 0056 | Owner |
| #845 | Built in #1486 | Merge; real iOS and Android wallet results; frames (#833) | Owner; design |
| #848 | Store, scheduler and watchdog on `main` | A read source (#767, #785), AI reservation (#858), alert handover | Data and billing sessions |
| #849 | Passes on fixtures | Merge; real chain records (#767) | Data sessions |
| #850, #851, #852, #812, #815 | Pass on fixtures | Merge; frames and device evidence (#833) | Design |
| #760 | On `main` | Serve model 2026.12; independent model review | Owner |
| #226 | On `main`, off. `DFS-20261224-S11` is adding "what changed" | Migration 0060, flag, quota values, legacy list import | Owner; S11 |
| #233 | On `main`; pinned portfolio views in #1493 | A list of stored runs; concentration and incident screens; migrations 0064 and 0066 | Next session; owner |
| #116, #224 | Epics | Their children | — |

## Owner decisions

1. Apply migrations 0056, 0060, 0064, 0066 and 0069, and choose when to turn the flags on.
2. #850: a loan at 0.99996 is a breach but shows `1.0000`. Recommended: round toward danger.
3. #760: name an independent reviewer for model 2026.12.

## Notes for other sessions

- **#1337 (`DFS-20261224-S12`):** `claim()` in `worker/lib/pro/portfolio-report.js` also keeps the first of two rows with one id. Use `uniqueClaims()` from `worker/lib/loan-health.js`. The overlap in `flow-reconcile.js` needs a decision: a netted route can involve several accounts, so name an account only when there is one.
- **#1438:** `offline-packet.js`, import lines only. Keep both imports; `scopeKey` and `uniqueClaims` come from `loan-health.js`.
- **#1418:** one table row (LH-08) in `docs/intel/financial-invariants.md`. Keep this branch's LH-08 and #1418's LH-09.
- **#851, open:** `jointShock()` skips a debt shock without saying so when a position does not name its debt asset. Left to #1474, which rewrites that file.

## Checks

- All 546 runner suites: 545 passed on this branch. The one failure was a duplicate changelog number, since fixed (`changelog` 129/129). The look-through and coverage changes came after that run.
- This branch on `main` with S06N's twelve pull requests: 545 of 546. `risk-pro-prototype` fails only in a linked checkout.
- `intel-financial-invariants` 212/212 (deferred lane, so hosted CI does not run it).
- Inbox and dossier screens in Chromium at 390, 320 and 1440 px: right wording, no overflow, no page errors. Not tested: real phones, screen readers.

## Next actions

1. Fix real CI failures on this pull request.
2. After #1473 merges, repeat the two probes above on `main`.
3. #233: list the stored runs of a portfolio, on top of #1493.
