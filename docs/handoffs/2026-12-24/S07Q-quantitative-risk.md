# Handoff: Session 07, quantitative risk and financial mathematics (2026-12-24)

Claim: `DFS-20261224-S07Q` on #200. Base: `main` at `bb2d4cc4`. Continues `DFS-20261223-S06N`'s risk work without pushing to its branches.

None of the 18 issues can be closed yet. Each needs a merge, recorded data, or a decision or review by a person.

## Pull requests from this session

Updated 2026-12-25, `main` at `37b44f8d`.

| Pull request | What it does | Status |
| --- | --- | --- |
| #1538, #1540, #1589 | Risk method corrections; treasury and section access input checks; research journey repair | Merged |
| #1550 | Server route for the treasury and performance sections, off by default | Open |
| #1599 | Store for policies and exceptions (#827), migration 0085, no route | Open. Wait for the next production deploy before merging a migration |
| #1602 | Makes the `schema-readiness` suite about three times faster | Open |

`REPORT_SECTIONS_ENABLED` stays unset until the owner turns the section route on.

## Issues

| Issue | State | What is left, and who |
| --- | --- | --- |
| #230, #231, #519 | On `main` (#1408, #1484) | Price snapshot and share rule, shock values (#110, #113), migration 0066 confirmed as applied in production. **Owner:** does a loan's debt stay constant under a price shock (#1484)? |
| #509 | On `main` | Licensed liquidation episodes and an independent review |
| #511 | On `main`, with #1538 | Recorded prices (#245, #248, #249), horizons and minimum counts (#176) |
| #512 | On `main`, with #1538 | **Owner:** the limit values, after a baseline measurement |
| #515 | On `main` | Reserve evidence (#194), measured haircuts (#113) |
| #516 | On `main` | Independent review |
| #520 | On `main`, with #1538 | Replay on recorded events (#245, #507), research and engineering review |
| #522 | On `main` | Review of the specification, trade sizes (#177) |
| #749 | Review pack on `main` | **Owner:** name two human reviewers |
| #771 | On `main` | An independent decision on the study |
| #783, #784 | On `main`; server route in #1550 | Screen-reader and paper review, design frames, and adding a section to a stored report (possible after #1550) |
| #825 | On `main` | **Owner:** confirm the DS-18 definitions |
| #826 | On `main` | Licensed timelines, an independent reviewer |
| #827 | On `main`; store in #1599 | Routes (after #1478), design frames, screen-reader review. **Owner:** may a sole owner accept their own policy? The store refuses it |
| #829 | On `main` | A real rate and holiday source, routes, design frames |

## Next tasks

1. Fix whatever the checks find on #1550, #1599 and #1602.
2. After #1337 merges: merge `main` into #1472 and #1478 and rebuild the report samples.
3. After #1550 merges: let a stored report hold a section (#783, #784). After #1478 merges: the routes for #827.
4. Repeat the two oracle checks whenever `tail-risk.mjs` or `stress-propagation.mjs` changes:

```bash
python3 -I scripts/oracle/tail_risk_oracle.py --check
```

```bash
python3 -I scripts/oracle/propagation_oracle.py --check
```
