# S06A handoff: asset-class and protocol risk evidence

**Session:** `DFS-20261224-S06A`. It continues `DFS-20261223-S06` (`docs/handoffs/2026-12-23/S06-asset-class-evidence.md`).

**Date:** 2026-12-24.

**Audited base:** `main` at `bb2d4cc4`.

**Not done:** nothing was merged, deployed, bought or approved. No production data, credentials or settings were touched. No threshold, source or model was approved. Every fixture is synthetic.

## Pull requests

| PR | Issues | What it does |
|---|---|---|
| #1527 | #187 to #192 | A missing or unreadable input never makes a class model look safer. A repeated check blanks every fixture input |
| #1535 | #505, #506, #507, #514, #747 | The same rule for protocol, network, loss-event and lending admission evidence |

They merge in either order. #1527 conflicts with #1483 in one table of `docs/models/oracles.md`: keep both changes. #1535 merges cleanly with the drafts #1406 and #1429. With #1406 merged in, that draft's four suites pass.

## What the audit found

All 35 suites for these issues pass on the audited base. They did not ask what happens when evidence is missing. Asking that found faults in all six class models and in five shared modules. Examples:

- a stablecoin with no recorded suspension history looked like one with none;
- a lending use stayed admitted when an upgrade's date or materiality was unknown;
- control observations that named no protocol counted for any protocol;
- a loss-event review with no expiry date never expired.

None of these modules publishes a value for a real subject, so no published figure was wrong.

## Issues

| Issue | State | What is still needed, and from whom |
|---|---|---|
| #113 | Open (epic) | Its child issues |
| #187, #188, #190, #191, #192 | Models, cards, fixtures and an independent calculation are on `main`; hardened in #1527. Every subject is withheld | Reviewers: sign-off (`docs/models/signoff-checklist.md`). Risk research: thresholds from measured baselines. Owner: source licences (#195) and freshness budgets (#146) |
| #189 | As above | Also the owner's answers on redemption terms, reserve composition and freeze powers (#1487) |
| #505 | Draft on `main`; corrected in #1535 | Reviewer sign-off and thresholds |
| #506, #507 | Contracts on `main`; storage in draft #1406 | Security and independent review before that merge (owner decision). Approved sources, and an analyst to curate events. Signer independence and bug-bounty records have no table |
| #508 | Collector and migration 0043 on `main` | Owner: a deployment catalogue, a log source, and the patch in `docs/handoffs/2026-12-19/` |
| #510 | Closed | Nothing |
| #513 | Library on `main`; storage in draft #1429 | Independent review. Owner: approve an attribution source |
| #514 | On `main`; corrected in #1535 | Card review and a licence decision per source |
| #521 | On `main`; no fault found | Card review by risk research |
| #747 | Engineering on `main`; corrected in #1535 | Owner: a permitted source, then a retest with real evidence |
| #813, #814 | Built behind a flag | Design frames (#833); real devices, screen readers and print |
| #823 | On `main`; 12 indicators unverified | Qualified legal review |

No issue was closed. Each one still open needs a person's decision, review or source.

## Read of the storage drafts

This session read the stores and migrations of #1406 (`1918ed6f`) and #1429 (`4fa36278`) and tried three suspected faults. None was new. The one real limit, that an entity recorded under two ids counts as two, is already an open question in #1429. **This is not the independent review the owner asked for.**

## Owner decisions waiting

1. #1406 and #1429: name a security reviewer and an independent reviewer.
2. #508, #513, #747: which sources may be used.
3. #189: the three questions in #1487.
4. #187 to #192, #505, #514, #521: name the reviewers who sign the cards.

## Next tasks

1. Answer reviews on #1527 and #1535, and bring them up to date after merges.
2. After #1406 merges, add tables for signer independence and bug-bounty records, once its reviewer agrees the fields. Ask on #200 for the migration number.
3. When a source is approved, write its importer against the existing stores.

A test note: `risk-pro-prototype` fails when `node_modules` is a link to another folder. It also fails for a real reason when code bundled into `mandate.html` changes. Use a real copy of `node_modules` to tell the two apart.
