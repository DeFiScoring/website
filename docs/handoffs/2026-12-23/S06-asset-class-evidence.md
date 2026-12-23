# S06 handoff: asset-class and protocol risk evidence

**Session:** `DFS-20261223-S06`.

**Date:** 2026-12-23.

**Audited base:** `main` at `266da9dd`.

**Not done:** nothing was merged, deployed, bought or approved. No production data, credentials or settings were touched. No source, threshold or model was approved. Every fixture is synthetic.

## Pull requests

Merge #1362 first. It is another session's fix for a duplicate changelog id, and each PR below contains it. After that the order does not matter: all six were merged together locally without a conflict.

| PR or branch | Issues | What it does |
|---|---|---|
| #1377 | #187–#192 | Class evidence fields |
| #1406 | #506, #507 | Migrations 0051 and 0052, their stores, and the loss-event review feed |
| `claude/s06-513-attributions-1798039874` | #513 | Migration 0068 and the attribution store |
| `claude/s06-514-network-oracle-1798040209` | #514 | Hidden disagreements read as `conflicting`; independent oracle |
| `claude/s06-521-dependency-facts-1798040692` | #521 | Bridge total no longer depends on row order |
| `claude/s06-814-rwa-export-1798040465` | #814 | RWA export survives a blocked PDF library; announced status; tables scroll |

**Whole suite on the six branches together:** 437 of 439 suites pass. The two failures come from the container it ran in: `browser-env` finds Playwright 1.65.2 where the lockfile pins 1.66.0, and `risk-pro-prototype` fails when `node_modules` is a link to another folder (64/64 with a real one).

A branch is listed where GitHub's limit on new content had not yet let the PR be opened.

## Issues

| Issue | State | What is still needed, and from whom |
|---|---|---|
| #510 | Closed | Nothing. The decision package is `docs/decisions/deployment-code-analysis.md` |
| #113 | Open (epic) | Its child issues |
| #187–#192 | Models and fixtures on `main`; every subject withheld | Owner: sign-off (`docs/models/signoff-checklist.md`). Risk research: thresholds from measured baselines. #195 source licences, #146 budgets |
| #505 | Draft on `main` | Reviewer sign-off and thresholds |
| #506, #507 | Storage in #1406 | Security and independent review; approved sources; an analyst to curate events. Signer independence and bug-bounty records have no table yet |
| #508 | Job and migration 0043 on `main` | A deployment catalogue and a log source. Owner: apply the patch in `docs/handoffs/2026-12-19/` |
| #513 | Storage in the attribution branch | Independent review. Owner: approve an attribution source |
| #514 | Corrected in the network branch | Card review and a licence decision per source |
| #521 | Corrected in the dependency branch | Card review by risk research |
| #747 | Engineering on `main` | Owner: a permitted source, then a retest |
| #813 | Built behind a flag | Design frames (#833); real devices, screen readers and print |
| #814 | Export corrected in the export branch | Same as #813 |
| #823 | On `main`; 12 indicators unverified | Qualified legal review |

## Owner decisions waiting

1. #189: how redemption terms, reserve composition and per-holder freezes map to severity.
2. #190: what to do when a valuation is dated after the evaluation time, and when two net asset values conflict. The proposal is to withhold in both cases.
3. #192: how to treat one holder reported with two counts.
4. #187: how to count a period that is both a halt and a degradation.
5. #513, #747, #508: which sources may be used.

## Production

Three migrations are added by these PRs: 0051, 0052 and 0068. Applying them is an owner step. `D1_SCHEMA_READY_THROUGH` must not be raised before they are applied.

## Requests to S03 (#200)

Runner lines for `evidence-stores-workerd`, `attribution`, `network-oracle` (needs `python3`) and a `tests.yml` step for `rwa-export-browser`. All four are `deferred` in the manifest and can be run by hand.

## Found outside this scope

`worker/lib/risk/diligence-annex.js` builds `core_digest` with a key filter that drops nested keys, so a change inside a nested value does not change the digest (#808). `worker/lib/risk/explanation-eval.js` has the same function. Neither was changed.

## Next tasks

1. After #1362 merges, merge `main` into each branch and check `scripts/changelog.mjs --check`.
2. Answer reviews on the six PRs.
3. When an attribution source is approved, write its importer against `worker/lib/attributions-d1.js`.
4. Add tables for signer independence and bug-bounty records, once #506's reviewer agrees the fields.
