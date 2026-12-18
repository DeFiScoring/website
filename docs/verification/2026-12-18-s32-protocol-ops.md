# S32 verification: protocol security, events, portfolio risk, administration, capacity, offline compute (2026-12-18)

Session DFS-20261218-S32. Claim on #200: comment 7826887231. Base `main` @ `2e6340fa`. Draft heads were checked in throwaway worktrees and never pushed. All fixtures are synthetic. Nothing was deployed, routed, migrated, bought or switched on, and no production protocol or host was contacted.

The status words have the meanings below.
- **met (fixture)**: the acceptance item is asserted by a suite on the named commit.
- **open**: no code asserts the item yet.
- **owner**: the item waits on a decision or sign-off, not on code.

## Suites run

| Suite | `main` @ `2e6340fa` | Draft head |
|---|---|---|
| protocol-track (#505) | 54/54 | 77/77 on #670 @ `66af351c` |
| deployment-evidence (#506) | 70/70 | 93/93 on #670 |
| loss-events (#507) | 56/56 | 63/63 on #670 |
| control-events, control-events-d1 (#508) | 25/25, 22/22 | 25/25 on #670 |
| portfolio-measures (#522) | 20/20 | 44/44 on #896 @ `aae82cbe` |
| scenarios, stress-propagation (#231) | 122/122, 28/28 | — |
| identity-hygiene (#237) | 34/34 | 37/37 on this PR |
| flow (#237) | 18/18 | 21/21 on this PR |
| admin-sources-view (#241) | 26/26 | — |
| universe-change (#241, new) | — | 54/54 on this PR; 58/58 with #359's `permissions.js` in place |
| loadtest (#203) | 94/94 | — |
| compute-run (#529) | 47/47 | — |

Merge state against `origin/main` @ `a3d0bfdc`: #670 merges cleanly. #896 conflicts in one file only, `test/manifest.json`, which is a shared integration file.

## Per issue

### #505 Protocols as rated subjects
- **Met (fixture), on main:** the applicability matrix; every threshold unset; missing evidence gives `insufficient`, never neutral; `prt_`, `ast_` and position ids stay distinct.
- **Met (fixture), #670 only:** the 35 gate fixtures and the evaluator fixes.
- **Owner:** reviewer sign-offs, thresholds, adding the track to `CLASS_TRACKS` (#186), and source admission (#195).
- No protocol score is published, and this session publishes none.

### #506 Deployment control and audit evidence
- **Met (fixture), on main (1.0.0):**
  - `none` and `unknown` never merge.
  - Audit correspondence needs a basis.
  - An audit count is never an input.
- **Met (fixture), #670 only (1.1.0):**
  - `closes_prior`, through which #508 control events close and reopen facts.
  - Audit pages show as-of, scope and what was not reviewed.
- **Open:**
  - the migration slot (S03);
  - the security and independent reviews;
  - `SECURITY.md` routing for findings on live deployments (owner).

### #507 Loss events and exploit taxonomy
- **Met (fixture), on main:**
  - taxonomy v1;
  - as-of reads return only what was recorded by then;
  - a reviewer and a source are required;
  - no loss figure without a method and a confidence;
  - conflicting figures are kept, never averaged.
- **Met (fixture), #670 only (1.1.0):** the reviewed-dataset file. It stays empty until a cohort is published (#169).
- **Open:** the migration slot (S03, 0052 planned) and the first reviewed dataset (analysts, from primary evidence only).

### #508 Control-event collector
Met (fixture) on main for all seven items:
- one observation per event, duplicates dropped, reorged logs superseded;
- the `protocol_event` rule fires once; an unmonitored protocol reads `not-monitored`;
- a provider failure reads `source_unavailable`, never "no events";
- events are never labelled exploit, attack or incident;
- per-run delay is stored;
- the real-time wording check;
- the alert suites pass.

Open: the slot and schedule for the control-event tables (S03). Latency and precision targets come after a baseline measurement.

### #522 Portfolio measures beyond concentration
- **Met (fixture), on main:**
  - the spec;
  - the exit capacity reference values;
  - the no-depth leg is `not-assessed` and excluded from the assessed share;
  - contributions sum exactly;
  - marginal HHI is labelled non-additive.
- **Met (fixture), #896 only:**
  - gross/net exposure reconciles exactly, or the figure is withheld;
  - the exit ladder;
  - the `TAIL_MEASURES` decision table, all deferred.
- **Open:**
  - the `test/manifest.json` conflict on #896 (S10 or S03);
  - the `portfolio-measures` SUITES line (S03);
  - ladder sizes (#177, owner);
  - the spec review.

### #231 Stress lab
- **Met (fixture), on main:**
  - the three templates carry horizon, assumptions and `not_modelled`;
  - the peg path is counted once;
  - ranges, or "range not available";
  - the runs are deterministic;
  - the curated figures are captioned as illustrative (#900).
- **Open:**
  - the page, the handler and the quota;
  - `422 insufficient_inputs` over HTTP;
  - browser checks at 1280 and 390 px;
  - shock values (#113, owner).

### #237 Private owner identity and issue hygiene: gap fixed in this PR
- **Fixed:** `test/flow.mjs` set `ADMIN_BOOTSTRAP_ADDRESS` to the value deployed in `wrangler.jsonc` (S12 criterion 49, #237 comment 7767152846). The address now comes from throwaway fixture key 9, and the bootstrap step, previously a skipped stub, checks that it signs in as an admin while another address does not.
- **Regression:** `identity-hygiene` now fails when any file under `test/` holds a wallet address or e-mail that appears in the deployed configuration. It reports the file name only. Restoring the previous `flow.mjs` makes it fail.
- **Observation, routed privately:** the hygiene script flags two non-synthetic addresses in an existing fixture, `test/membership-store-d1.mjs:40` (from #973). They are not deployed values and are not derived from the suite's fill-byte test keys. Per `docs/identity-hygiene.md` their provenance is for the designated owner to review privately. This record does not print them, and this PR does not change them.
- **Owner:** the private record and its attestation, wiring the check into required CI, and the contributing text (#200).

### #241 Universe configuration, coverage gaps, licences and freshness: partly implemented in this PR
| Acceptance item | State |
|---|---|
| Mutations need the data-steward permission, a reason and step-up where the policy says so, with a durable before/after audit row | **Met (fixture) for the decision.** `universe-change.js` refuses each missing element. It returns before/after and the `buildAuditRow()` arguments, and its override goes through the real inclusion store. The durable write waits for the route (after #359). |
| A source without a recorded basis cannot be enabled, and the refusal names the missing field | **Met (fixture).** Eight refusal cases, each naming its field. |
| Analyst and auditor fixtures can read and cannot mutate | **Met (fixture) for mutation.** Both are `forbidden`. Both hold `universe.read` in the #239 matrix and can preview. |
| No text calls a licence review a guarantee of compliance | **Met (fixture)** for the gate's outputs and string literals |
| The four sections have API contracts and router tests; console totals equal snapshot totals; freshness comes from the alert evaluator; keyboard use and 390 px | **Open.** These need routes and pages (S03 or S07 and the #200 schedule). |

### #203 Load test and capacity/cost baseline
- **Met (fixture), on main:**
  - the production guard sends zero requests to production;
  - the five workloads dry-run offline;
  - cost reads `unpriced` until a dated price exists.
- **Open:** a live run in the isolated environment (#80), dated prices, and the monthly ceiling (owner).
- No load test was run here.

### #529 Offline computation manifests and verified import
Met (fixture) on main for all seven items:
- every field, state and rejection documented;
- an end-to-end offline rehearsal;
- each rejection writes nothing;
- a duplicate is a no-op;
- deterministic hashes;
- the import publishes nothing and names #185;
- run time and peak memory are recorded.

Owner: provider choice (#528). No outside compute was activated.

## Security findings

1. **Fixed here:** a test fixture held the deployed admin bootstrap address (#237).
2. **Routed privately:** two unexplained non-synthetic addresses in `test/membership-store-d1.mjs` (#237 owner and S07).
3. **Design note (#241):** both `universe.configure` and `licences.manage` exist in the #239 matrix. This gate uses only `universe.configure` to switch a source on for a use. Editing the licence entry that forms the basis stays under `licences.manage`. One steward can hold both, so the separation-of-duties constraints in #239 `CONSTRAINTS` should decide whether the same principal may record a basis and then enable on it. This needs a #239/#242 owner decision. It is not decided here.
