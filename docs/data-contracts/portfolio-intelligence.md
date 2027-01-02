# Portfolio intelligence: deterministic core (#843)

Prepared by S15 on 2026-12-15, at main `fddc4699` merged into `claude/eloquent-lamport-b2r2wt`. Pure libraries with synthetic fixtures: no route, migration, binding, UI, network call, AI call or charge. Every `worker/lib` file listed here is new; no applied migration or shared file was changed.

| Issue | Module | Test (checks) | Contract delivered | Not delivered here (why) |
|---|---|---|---|---|
| #844 | `portfolio-membership.js` | `test/portfolio-membership.mjs` (30) | `eip155:<id>:<addr>` identity; alias and CSV reimport resolve one balance by `linked > watched > imported` precedence, keeping conflicting rows; append-only bitemporal events (join, remove, relink, correct); as-operated snapshots with hashes that never change; constant cohort; conditional update by version; tenant mismatch returns `not_found`; logs carry opaque refs and the resulting version; watching confers no authority; removing the primary login requires the recovery path | Persistence of the event log: needs an additive migration, slot requested on #200 when the routes land. Coordination with #255, #812 and #827 |
| #847 | `portfolio-cutoff.js` | `test/portfolio-cutoff.mjs` (18) | Required-source manifest; common cutoff (late or undated reads excluded); one branch per chain (a mismatch rejects the view); `absent` (known zero) kept distinct from `unread`; never promotes a partial view; corrections supersede, never overwrite; deterministic job id; browser and assistant projections, positive and negative | Private endpoints and auth: blocked by #255 (accounts) and #745 (purpose binding), both open. `worker/index.js` routing is S03's integration |
| #849 | `flow-reconcile.js` | `test/flow-reconcile.mjs` (17) | Internal, contribution, withdrawal and unresolved classes against membership; venue legs separate from the economic transaction (200 member input against 399.50 pool-leg inputs, never added together); exact P&L 17.40 and 15.20 on a replacement branch, both manifests kept; duplicate receipt, delegated repayment, fee-on-transfer, ambiguous route and missing trace are all quarantined with reasons | Normalisation from real chain traces: needs #767 (open) and admitted sources (#785) |
| #850 | `loan-health.js` | `test/loan-health.mjs` (21) | HF per collateral scope (A 1.2500, B 0.8000 with a 400.00 deficit); cross-scope HF suppressed (the pooled 1.16 is never produced); −15% on A gives 1.0625 with a 500.00 buffer; a missing B price is `unknown` while its known debt is kept and coverage is incomplete; shared vs isolated scopes, zero debt, exact threshold; wrapper claims counted once; mobile, API and export projections match an independent recomputation | Design frames and the #833 UI evidence (Claude Design); exact protocol bounds wait for #791 (open) |
| #851 | `model-compare.js` | `test/model-compare.mjs` (20) | Compatibility checked before computing; ranking reversals explained without a combined vote; linked return 0.9397%; invalid base, missing FX and short tail samples refused; joint shock that consumes finite depth once; zero inference usage; pinned comparison versions | UI frames (#833). **Assumption:** the 0.9397% example needs the book valued at 1,034.00 just before the external 500. The issue does not state this; the fixture says so explicitly. Confirm or correct it on #851 |
| #857 | `usage-pricebook.js` | `test/usage-ledger.mjs` | Integer nano-USD; synthetic book `synthetic-2026-12-15`; four calls = 0.0029025 USD; complete, truncated, canceled, timed-out, rejected, cached, retried and missing-usage receipts; an estimate never charges; a duplicate counts once; wholesale cost is a separate record; **every route `qualified: false`** | Dated model and terms review, live AI binding and pilot reconciliation: owner-approved pilot only (#857 acceptance 3–4) |
| #858 | `usage-ledger.js` (`PayerLedger`) | `test/usage-ledger.mjs` | Built to run in one Durable Object per payer: nested payer, member, book and invoice caps; idempotency key and fingerprint (a changed scope or tariff conflicts); stale policy or membership, expired quote, wrong period and unavailable authority all refuse; no dispatch before reserve; allocations ≤ the signed maximum; 2,000 × 50 seeded transitions with no breach | **True distributed concurrency is not exercised**: no workerd Durable Object harness yet. Serialized evidence only, stated in the test output. The DO binding and class wiring need a `wrangler.jsonc` change (S03) |
| #859 | `usage-ledger.js` | `test/usage-ledger.mjs` (45 total with #857/#858) | Journal of hold, usage, capture, release and reversal, each bound to job, payer, book, policy and rate revision; fivefold synthetic tariff: reserve 0.02295, settle 0.0145125, release 0.0084375; missing counters, over the cap, no accepted output or lost permission give no charge and keep the vendor cost; duplicate callback, refund applied once, unknown outcome blocks re-execution, reconciliation difference freezes the scope; rounding at the statement only | Delayed usage, backup restore and a price change mid-run are covered only by the state rules, not by dedicated scenario fixtures (follow-up) |
| #862 | `agent-plan.js`, `agent-quote.js` | `test/agent-plan.mjs`, `test/integration-pi-s36.mjs` | Three modes over one frozen portfolio, with unavailable evidence omitted from hosted tasks and exact plan and price revisions bound to quote acceptance | [Manifest and synthetic verification](analysis-plan.md) |

The movements that `flow-reconcile.js` reads come from chain records through `flow-movements.js`: [contract](flow-movements.md) (#849).

## Updates on 2026-12-17 (#849–#855)

- **#849** `flow-reconcile.js`: an incomplete movement record (missing chain, hash, event index, kind, asset, origin or destination, or an amount that is not a decimal string) is quarantined with its reasons by `movementProblems()`. Before this change, two records that both lacked an event index got the same key, so the second was dropped as a duplicate. Book membership is now matched case-insensitively, so a checksummed member address no longer makes an internal transfer look unresolved.
- **#851** `model-compare.js` `jointShock`: adds a debt shock (`debt_shock` per `debt_asset_id`), and the driver names it. A position that cannot be valued is listed in `exclusions` with its reason. Before, it threw. It draws nothing from the shared depth. While any shock is not zero, a debt that does not state its `debt_asset_id` (or a position without `asset_id`, for a price shock) is excluded too: the shock cannot be matched to it.
- **#852** Flow explorer at `/dashboard/flows/` (behind `pro_shell`). `scripts/flow-sample.mjs` freezes the reconcile and trace output for simulated movements into `assets/js/pro/flow-sample.js`, with addresses replaced by wallet refs, and `test/pro-flows.mjs` fails if the file is stale. The view model is in `assets/js/pro/flow-view.js`.
- **#853–#855** New pure modules: `assets/js/pro/news-sources.js` (per-use rights; licensed reporting goes through the licence register), `claim-groups.js` (origin roots, independent observations, no averaging across windows or families, as-known with no look-ahead, holdout scoring) and `news-impact.js` (time-bounded edges, each holding counted once, only admitted deterministic facts change HF, corrections). Synthetic samples are in `news-samples.js`. The view is the **News impact** tab of `/dashboard/dossiers/`. Tested by `test/pro-news.mjs`.

## Updates on 2026-12-23 (#849–#851)

`test/quant-oracles.mjs` checks the three modules against exact fractions, with
seeded generated cases.

- **#850** No change to the figures. A breach within 0.00005 of the threshold still displays `1.0000`, so read `state`, never the displayed number.
- **#849** `received_amount` applies to deposits and swap outputs too. A deposit records what arrived, with `sent` when it differs. A token's transfer fee keeps every digit.
- **#851** `linkedReturn`: a period in another currency carries `fx_start` and `fx_end`; one rate for a whole period is refused. `compareRankings`: each reversal lists its `pairs`; a subject with no value is in `unranked`. `jointShock`: unread depth gives a null shortfall with a `reason`; an impossible input is excluded.

## Hand-offs

- **S03:** register the eight suites in `test/run.mjs`: `portfolio-membership`, `portfolio-cutoff`, `flow-reconcile`, `loan-health`, `model-compare`, `usage-ledger`, `agent-plan`, and also `licence-register` from #874.

## Remaining limitations (all issues above)

No issue here is fully complete. Each still needs some of the following, as the table says:
- private routes (#255, #745);
- persistence (a migration slot);
- the Durable Object binding;
- Claude Design frames and #833 evidence for the UI-bearing issues (#850, #851);
- owner-approved live qualification (#857).

## Updates on 2026-12-26 (#230, #850, #871)

- **#850** `loan-health.js`: a row may name its `chain`. One account in one protocol on two chains is two scopes, so collateral on one never covers debt on the other; the scope key then ends in `|<chain>`. If some rows of an account and protocol name a chain and others do not, all of those scopes are `unknown` (`unidentified[].reason: "no_chain"`). One EVM address in two letter cases is one account.
- **#871** `pro/portfolio-report.js` counts loans with the same `uniqueClaims` rule. Rows that share a claim but disagree have no value (`conflicting_claim`), and the loan is withheld. A claim already counted as a loan or a direct holding is not counted again through a wrapper. A market on a named chain has the id `<protocol>:<market|account>@<chain>`. A negative amount has no value.
- **#230** `lookthrough.js`: a loan is not a duplicate of another loan on the same asset or of a plain holding of it ([lookthrough.md](lookthrough.md)).
