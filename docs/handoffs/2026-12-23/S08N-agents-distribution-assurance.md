# Session 08 handoff: agents, distribution and assurance (overnight)

Session `DFS-20261223-S08N`, 2026-12-23, from `main` at `89ee1cf5`, brought up to `aed0ebd7`. It continues [Session 16](S16-assurance-closure.md). Nothing was merged, deployed or switched on.

**Start here:** the [closure register](../../decisions/closure-register.md) lists what each of the 49 issues still needs. The [owner packets](../../decisions/owner-packets.md) list the open decisions.

## Pull requests

| Pull request | What it holds | Next step |
|---|---|---|
| DeFiScoring/website#1407 | Register, owner cards, launch matrix, the last fixes for #740 and #855 | Ready: #1367 is on `main`. Review, then merge |
| DeFiScoring/website#1438 | One OpenAPI document and one data-rights rule for the API and assistants (#1025) | Review, then merge |
| DeFiScoring/website#1464 | Agent plans, runs, claim checks, studio and held-out study (#860 to #866, #1021). Replaces #1318 | Merge after #1344, which it contains |
| DeFiScoring/website#1481 | An owner for every UI check, the seven-width sweep, two page fixes, sourced-only pricing notes (#833, #542) | Review, then merge |
| DeFiScoring/website#1455 | Design boards. The author is still working on them | Reconcile with the shipped dossier page, below |

**Order:** #1342, #1344, #1438, #1464. #1407 and #1481 can land at any point. #1464 contains #1481, so either of those two can go first.

**Expected conflict:** the four together conflict only in `docs/contract-index.json`; keep both sets of entries.

## Issues

- **Closed:** #738 and #1023. The evidence is in a comment on each.
- **Close after #1407 merges:** #740 and #855. Check each criterion on `main` first.
- **Everything else** is open, with its blocker, owner and next step in the register.

## Found while checking

| Finding | Where it stands |
|---|---|
| A production store with no rights policy still served ratings | Fixed on #1438: it answers 503 `rights_unavailable` |
| A weekly review canceled during a run could start its next model call | Fixed on #1464 |
| Turning hosted AI off during a run did not stop the next model call | Fixed on #1464, now that it contains #1344 |
| During a source outage a rating card kept its value for up to 24 hours, and an exported file called itself current, while the API withheld the value after 15 minutes | Fixed on #1438 (#742) |
| `/research/` scrolls sideways at 768 px | Fixed on #1387, #1412 and #1479; recorded as a failure on #1481 |
| The export check for invented figures no longer saw any figures after #814 | Fixed on #1438: it reads the summary too |
| `prototype/risk-pro/mandate.html` is older than its generator, so `risk-pro-prototype` fails on `main` | Reported to Session 04 on #200 |
| The dossier page answers "Covers the current version? Yes" when two version labels match. The boards for #730 say a matching label is not proof of audit coverage | For the #813 owner and the author of #1455 to settle |

## Requests to other sessions

- **Session 03:** `test/run.mjs` lines for `agent-security`, `analysis-studio`, `heldout-evidence-eval`, `portfolio-usage-residual`, `distribution-batch-events`, `mcp-portfolio`, `mcp-hosts`, `claims-register`, `news-evidence-probes` and `closure-register`. CI does not run them until then.
- **Session 07:** `portfolio-usage-residual` (T14) fails on `main` and passes on #1464. #860, #861 and #1021 are yours to verify and close after #1464.

## Not done

- No live model, assistant host, participant, physical device or screen reader was used. No such result is claimed.
- Nothing above is merged. A local tree with #1342, #1344, #1407, #1438, #1464 and #1481 on `main` at `aed0ebd7` passed 553 of 553 suites, three at a time, on Node 22. Other open pull requests were not in it.
- #806 still needs a product screen. The prototype shows every state with fixed text. The screen should follow the human ratings of #804.
- The parents #105, #546, #713, #715, #834 and #843 stay open.
