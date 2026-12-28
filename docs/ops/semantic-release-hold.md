# Semantic release hold: containment runbook (#759)

Prepared by DFS-20261218-S34 on 2026-12-18. **Fixture rehearsal only.** Nothing here authorises a release, a deploy or a change to branch protection. This runbook was not rehearsed against a preview or production.

## Why this exists

A release can return HTTP 200 on every route and still publish a wrong ranking. Deployment stamps and status codes do not show whether the numbers are right. The seeded ranking journey reads the real `/api/v1` routes for one cohort and checks them against the release evidence and against each other:

- `worker/lib/reliability/ranking-journey.js`: `journeyPlan()` and `evaluateJourney()`
- `test/reliability-ranking-journey.mjs`: the journey run over `test/lib/v1-world.mjs`, with one injected fault per scenario
- `docs/rehearsals/2026-12-18-ranking-journey.json`: the scenario record (a local simulation)

The underlying kernel (`worker/lib/reliability/release-gate.js`, #886) still decides freshness, route classes and the release gate. The journey reader adds the cross-route and financial checks, and it reports every hold rather than stopping at the first.

## Publication invariants the journey enforces

These invariants hold for one release and one cohort. Each broken invariant produces its own hold reason.

| # | Invariant | Hold reason when broken | Effect |
|---|---|---|---|
| 1 | Every applicable route answers 200 with a JSON envelope | `missing_applicable_result` | hold release |
| 2 | The candidate reports the revision named in its release evidence | `inconsistent_revision_identity` | hold release |
| 3 | The ranking, snapshot list, coverage, detail and history all describe the snapshot and cohort in the release evidence, with the same members in the same order | `cohort_identity_mismatch` | hold release |
| 4 | Ranks are served as 1..n, with no repeats | `duplicate_rank`, `reordered_ranks` | hold publication |
| 5 | A higher rank is never worth less than the rank below it | `rank_value_inversion` | hold publication |
| 6 | Each served value equals price × supply of the observations it cites, recomputed exactly (`cap-math.js`) | `value_not_reproducible` | hold publication |
| 7 | Detail and history agree with the ranking on rank and value for the same snapshot | `cross_route_mismatch` | hold publication |
| 8 | The ranked count agrees in the rows, the header, the meta, the snapshot list and the coverage numerator | `changed_cohort_denominator` | hold publication |
| 9 | Policy versions equal the release evidence | `unexpected_policy_revision` | hold publication |
| 10 | The snapshot hash equals the release evidence on both the ranking and the snapshot list | `mismatched_snapshot_hash` | hold publication |
| 11 | The ranking and every observation it uses carry timestamps | `missing_timestamp` | hold publication |
| 12 | Fact age is measured from the observation's `observed_at` and is within the budget (inclusive). Publication time never makes a fact younger | `stale_fact` | hold publication |

Storage already refuses two of these faults, so they can reach a reader only on the response path. The unique index `(snapshot_id, rank)` refuses a duplicate rank, and a `CHECK` refuses universe counts that do not add up. The suite asserts the duplicate-rank refusal and injects duplicates in transit.

Invariant 6 is the only check that catches a value rewritten in storage under an unchanged header. In that scenario the order, counts, hash, policies and timestamps all still agree. The suite shows that `inspectRanking()` alone passes the same payload.

## When a hold fires

Every hold in the verdict carries `expected_response.effect`, `expected_response.action` and `owner_issue`.

1. **Do not ship or publish what is held.** `hold_release`: the candidate does not ship. `hold_publication`: the affected payload is not published, and the last good snapshot stays up with its age shown.
2. **Read `identities.expected` against `identities.observed`.** These tell you whether the fault is in the release evidence (wrong revision or snapshot named) or in what is served.
3. **Localise using the route in each hold:**
   - Holds on `/rankings/{cohort}` only: the ranking read path (alias, cache or the header row).
   - `cross_route_mismatch` on a detail or history route: a stale cache or a restored table on that read path.
   - `value_not_reproducible`: treat the snapshot rows as corrupt. Reconstruct the snapshot from its cited observations (`rank-snapshot.js` integrity check) before anything is served.
   - `stale_fact`: serve with the age shown, or withhold that member. Do not republish to "refresh" it.
4. **Containment allowed without the owner:** keep the last good snapshot, withhold a member, hold the candidate. **Not allowed without the owner:** rollback of a deploy, changes to retention, bindings or branch protection, or any production database restore.
5. **Next update:** post the verdict file's `hold_reasons`, the affected cohort and snapshot id, and the next check time on the release issue. Contact details stay out of the record.

## Tabletop prompts (E7/5)

The kernel's `tabletopRecord()` already holds the stale-ranking and missing-monitor scenarios (test/reliability-release-gate.mjs). With this journey, a responder can answer the five questions from the verdict alone:

| Question | Where in the verdict |
|---|---|
| Affected users | `identities.observed.cohort` and the subjects named in each hold |
| Accountable role | `expected_response.owner_issue` (#759), then the owner of the failing route |
| Allowed containment | `expected_response.effect` and step 4 above |
| Next update | step 5 above |
| Unresolved access | anything needing deploy, binding or restore rights: owner only |

A timed tabletop with people has **not** been run. Whether a responder can do this within ten minutes is not measured.

## Not covered

- **E7/6, the rendered page,** is checked by the browser suites, not by this journey. `test/research-index-a11y.cjs` covers the index at 320×568, 390×844, 1280×900 and 1440×900: keyboard, reflow, a withheld and an unranked row, and recovery after a failed load. `test/research-live-a11y.cjs` reads the real `/api/v1` handlers and covers denied, empty, stale and interrupted answers. Both use an emulated browser. A real phone and a screen reader have not been used.
- The journey runs locally on `node:sqlite` with the repository migrations. It has not run in workerd, a preview or against a deployment.
- No workflow runs the journey. `scripts/release-evidence.mjs report --ranking-journey <verdict.json>` reads a verdict, adds it to the report and exits 1 on a hold, an unusable file or another revision. Running the journey against an isolated candidate needs that environment (#80).
