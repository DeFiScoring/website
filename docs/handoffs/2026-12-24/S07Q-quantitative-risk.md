# Handoff: Session 07, quantitative risk and financial mathematics (2026-12-24)

Claim: `DFS-20261224-S07Q` on #200. Base: `main` at `bb2d4cc4`. Continues `DFS-20261223-S06N`'s risk work without pushing to its branches.

None of the 18 issues can be closed yet. Each needs a merge, recorded data, or a decision or review by a person.

## Pull requests from this session

| Pull request | What it does | Status |
| --- | --- | --- |
| #1538 | Corrects Expected Shortfall, tail-risk inputs, stress-propagation steps and forced exits, and same-time prices. Two separate Python references. | Waiting for checks and review |
| #1540 | Treasury coverage and section access refuse inputs that cannot be read. | Waiting for checks and review |
| Branch `claude/trusting-hamilton-4qctsa-s07-section-routes` | Server route for the treasury and performance sections, off by default. Includes #1540. | Waiting for checks and review |

**Merge order:** #1540, then the section route. #1538 is independent. Leave `REPORT_SECTIONS_ENABLED` unset until #1477 is merged: before that, the allocator counts a claim pledged to two facilities twice and reads an unknown amount as zero.

## Issues

| Issue | State | What is left, and who |
| --- | --- | --- |
| #230, #231, #519 | In #1391, #1408, #1484 | Price snapshot and share rule, shock values (#110, #113), migration 0066. **Owner:** does a loan's debt stay constant under a price shock (#1484)? |
| #509 | On `main` | Licensed liquidation episodes and an independent review |
| #511 | On `main`, corrected in #1538 | Recorded prices (#245, #248, #249), horizons and minimum counts (#176) |
| #512 | On `main`, corrected in #1538 | **Owner:** the limit values, after a baseline measurement |
| #515 | Partly on `main`, rest in #1485 | Reserve evidence (#194), measured haircuts (#113) |
| #516 | On `main` | Independent review |
| #520 | On `main`, corrected in #1538 | Replay on recorded events (#245, #507), research and engineering review |
| #522 | Partly on `main`, rest in #1485 | Review of the specification, trade sizes (#177) |
| #749 | Review pack in #1490 | **Owner:** name two human reviewers |
| #771 | On `main` | An independent decision on the study |
| #783, #784 | On `main`; inputs in #1540; server route on the branch above | Screen-reader and paper review, design frames. Adding a section to a stored report needs #1482 |
| #825 | On `main` | **Owner:** confirm the DS-18 definitions |
| #826 | On `main` | Licensed timelines, an independent reviewer |
| #827 | On `main` | A store and routes for policies and exceptions, design frames, screen-reader review |
| #829 | Partly on `main`, rest in #1363 | A real rate and holiday source, routes, design frames |

## Next tasks

1. Fix whatever the checks find on the three branches.
2. #827: propose the table and routes for policies and exceptions on #200 and take a migration number there. 0078 was the next free one at 10:38 UTC.
3. After #1482 merges: let a stored report hold a section (#783, #784).
4. Repeat the two oracle checks whenever `tail-risk.mjs` or `stress-propagation.mjs` changes:

```bash
python3 -I scripts/oracle/tail_risk_oracle.py --check
```

```bash
python3 -I scripts/oracle/propagation_oracle.py --check
```
