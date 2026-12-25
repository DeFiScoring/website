# S06 handoff: asset-class and protocol risk evidence

**Session:** `DFS-20261223-S06`.

**Date:** 2026-12-23.

**Audited base:** `main` at `266da9dd`.

**Not done:** nothing was merged, deployed, bought or approved. No production data, credentials or settings were touched. No source, threshold or model was approved. Every fixture is synthetic.

## Pull requests

Updated later the same day. The owner merged #1377, #1431, #1434 and #1436. The rest can merge in any order, except that **#1406 waits for its review**.

| PR | Issues | What it does |
|---|---|---|
| #1377 | #187–#192 | Class evidence fields |
| #1406 | #506, #507 | Migrations 0051 and 0052, their stores, and the loss-event review feed |
| #1429 | #513 | Migration 0068 and the attribution store |
| #1431 | #514 | Hidden disagreements read as `conflicting`; independent oracle |
| #1434 | #521 | Bridge total no longer depends on row order |
| #1436 | #814 | RWA export survives a blocked PDF library; announced status; tables scroll |
| #1458 | #187, #190, #192 | The three model decisions below |

**Whole suite on the first six branches together:** 437 of 439 suites pass. The two failures come from the container it ran in: `browser-env` finds Playwright 1.65.2 where the lockfile pins 1.66.0, and `risk-pro-prototype` fails when `node_modules` is a link to another folder (64/64 with a real one).

## Issues

| Issue | State | What is still needed, and from whom |
|---|---|---|
| #510 | Closed | Nothing. The decision package is `docs/decisions/deployment-code-analysis.md` |
| #113 | Open (epic) | Its child issues |
| #187–#192 | Models and fixtures on `main`; every subject withheld | Owner: sign-off (`docs/models/signoff-checklist.md`). Risk research: thresholds from measured baselines. #195 source licences, #146 budgets |
| #505 | Draft on `main` | Reviewer sign-off and thresholds |
| #506, #507 | Storage in #1406 | Security and independent review, before the merge (owner decision); the brief is `docs/validation/evidence-stores-review-brief.md` in that PR. Approved sources; an analyst to curate events. Signer independence and bug-bounty records have no table yet |
| #508 | Job and migration 0043 on `main` | A deployment catalogue and a log source. Owner: apply the patch in `docs/handoffs/2026-12-19/` |
| #513 | Storage in #1429 | Independent review. Owner: approve an attribution source |
| #514 | Corrected in #1431 | Card review and a licence decision per source |
| #521 | Corrected in #1434 | Card review by risk research |
| #747 | Engineering on `main` | Owner: a permitted source, then a retest |
| #813 | Built behind a flag | Design frames (#833); real devices, screen readers and print |
| #814 | Export corrected in #1436 | Same as #813 |
| #823 | On `main`; 12 indicators unverified | Qualified legal review |

## Owner decisions waiting

1. #189: how redemption terms, reserve composition and per-holder freezes map to severity.
2. #513, #747, #508: which sources may be used.

## Owner decisions made on 2026-12-23

Applied in #1458, except the last.

- #190: a valuation dated after the evaluation time is insufficient, and conflicting net asset values withhold the total.
- #187: a period both halted and degraded counts as halted only.
- #192: one holder with two counts is conflicting and gives no share.
- #1406: security and independent review before the merge.

## Production

Three migrations are added by these PRs: 0051, 0052 and 0068. Applying them is an owner step. `D1_SCHEMA_READY_THROUGH` must not be raised before they are applied.

## Requests to S03 (#200)

Runner lines for `evidence-stores-workerd`, `attribution`, `network-oracle` (needs `python3`) and a `tests.yml` step for `rwa-export-browser`. All four are `deferred` in the manifest and can be run by hand.

## Found outside this scope

`worker/lib/risk/diligence-annex.js` builds `core_digest` with a key filter that drops nested keys, so a change inside a nested value does not change the digest (#808). `worker/lib/risk/explanation-eval.js` has the same function. Neither was changed.

## Next tasks

1. Find a security and an independent reviewer for #1406, then apply what they ask for before it merges.
2. Answer reviews on the open PRs.
3. When an attribution source is approved, write its importer against `worker/lib/attributions-d1.js`.
4. Add tables for signer independence and bug-bounty records, once #506's reviewer agrees the fields.
