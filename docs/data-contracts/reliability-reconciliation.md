# Reliability: reconciling scheduled coverage with real service outcomes

Decision: Reliability cluster E1–E7 (#753–#759), delivery #715, experience #713.
Owner: data engineer, with worker/API review. Suites: `test/reliability-*.mjs`.
Modules: `worker/lib/reliability/*.js`. Contract version `1.0.0`.

This record is the single place that states how the platform answers "was the
service actually good?" when telemetry is incomplete. The governing rule for
the whole cluster:

> **Missing telemetry must never improve the reported service level.**

Every counter is derived from a versioned eligibility set plus observed
outcomes. A request that was never eligible contributes nothing; duplicated
instrumentation never inflates a total; an empty eligibility set yields no
data, never "100% of nothing".

## E1 · Coverage reconciliation (#753)

`worker/lib/reliability/coverage-reconcile.js`, `slo-budget.js`; suite
`test/reliability-coverage.mjs`.

- **Eligibility** is a set keyed by logical request id. Later rows for the same
  id are copies. They are counted in `duplicates`, never in `excluded`, so no
  request is on both sides. Copies that disagree on the outcome, or on whether
  the request was eligible, give an eligible request of unknown outcome,
  whichever came first. Synthetic checks, unsupported requests and deliberate skips are
  excluded with typed reasons (`EXCLUSION`).
- **Outcomes** are `good`, `bad`, `withheld` (valid withholding, e.g. an
  all-`real:false` row under #590) or `excluded`. A request whose outcome is
  unknown is bad by default for reporting.
- **Service level** is `good / eligible`, or `null` when there is no data.
- **Diagnostic sampling** at fractions 1, 0.1 and 0.01 scales only the
  diagnostic volume; business totals are byte-identical at every fraction.
  Synthetic marker strings (wallet, portfolio, private body, query markers)
  never appear in logs or exports.
- **Error-budget replay** (`replayBudget`) walks a synthetic 30-day window
  sequence — spikes, long burns, sparse demand, missing windows, recovery —
  and emits a transition only on a genuine state change. A window with
  incomplete measurement is `unknown` and its service claim is withheld. So is
  one with counts that cannot be right, or with any request of unknown outcome.
  `finalState` is the state of the last window only. `periodClaim` is the claim
  for the whole period, and it is null when any window was not measured.

The blind spot, stated plainly: when the entire Cloudflare path is
unavailable the evaluator cannot run at all, so no window is evaluated and no
service level is claimed. That absence is itself the signal; it is never
rendered as uptime.

Version 1.1.0 (2026-12-16) adds:

- **Monitoring uncertainty** (`monitoringState`). An evaluation is good only if it ran, succeeded, saw rows and its logs were not suppressed. When the newest good evaluation is two configured intervals old the state is `uncertain`, with reasons (`evaluation_failed`, `zero_rows`, `logs_suppressed`, `never_evaluated`), and no service level may be claimed. One good evaluation restores `measured`.
- **Blind spot** (`BLIND_SPOT`). When the whole Cloudflare path is down, no in-platform evaluation runs, so nothing in-platform can report uncertainty. Only the external heartbeat (#573; owner decision: external service) covers it.
- **Diagnostics.**
  - `diagnosticsFor(stream, fraction)` samples rows per request (FNV-1a of the logical id) but counts business totals from every request. The suite shows identical totals at 1, 0.1 and 0.01 over 10,000 requests.
  - `scrubDiagnostic` keeps only `DIAGNOSTIC_ALLOWLIST` attributes, and of those only values in the attribute's own shape: a prefixed or UUID request id, a UTC time, a known outcome, a lower-case code, a number. Everything else reads `[redacted]`. (Until 2026-12-27 it searched for forbidden patterns, which let through a wallet of another chain, a name or a nested value.) A code of ordinary lower-case words cannot be told from free text, so a caller must pass codes there. The suite plants body, query, wallet and portfolio markers and finds none in the export.
  - `retainDiagnostics` drops rows past retention after a clock advance.
- The 30-day budget suite now checks every transition (index, from, to) against an oracle that computes each window's state from cumulative totals, not with a copy of the state machine. It includes a recovery from `unknown` to `healthy`.

A slot whose observation time is unreadable or in the future is not covered (`slotCoverage`).

**What is connected (2 January 2027).**

| Module | Used by | What it does there |
|---|---|---|
| `coverage-reconcile.js`, `monitoringState` only | `job-lag.js`, read by `GET /api/admin/health` and by the log line of each run | Each row of `job_queues` has `monitoring`: `{ state, last_good_at, age_ms, reasons }`, or null for a job that is off |
| `slot-coverage.js` | tests only, on purpose | `slotLedger` in `job-lag.js` is the served slot view. `test/job-lag.mjs` holds it against this second calculation over 300 random 48-slot histories |
| `slo-budget.js`, and the request totals of `coverage-reconcile.js` | tests only | They need a stored outcome per request (good, bad, withheld or excluded). Nothing records that yet |

How `monitoring` reads a job:

- An evaluation is a recorded run that completed (`ok`, `partial` or `aborted`), or one that was skipped because there was nothing to do or the job is switched off (`COMPLETED_SKIPS` in `worker/lib/jobs.js`). A failed run, one that never finished, or one skipped for any other reason (a missing store, table, source or declaration) is no evidence. A run still inside its lease changes nothing.
- It is `uncertain` from exactly two intervals after the last completed run. The alarms `not_firing` and `stalled` keep their own threshold, three intervals (`missed_intervals`). So the uncertainty shows first, and it changes no alarm.
- The staff page does not show `healthy` or `idle` as good while it is uncertain: it reads NOT CONFIRMED, with the time of the last completed run. Health adds a warning.
- The public status (#820) is unchanged. It still gives the time of the last evidence and its maximum age, three intervals.
- The blind spot stays: when the Worker, its cron or D1 is down, this view cannot be read at all. Only the external check (#573) sees that.

**Still open for #753:** stored request outcomes, and the service level and error budget built on them. A durable count needs a table, and no migration may be added during the hold (#82).

Frames: [`docs/design/issue-713/operator-health/`](../design/issue-713/operator-health/README.md).

## E2 · Publication authority (#754)

`worker/lib/reliability/publication-authority.js`; suite
`test/reliability-authority.mjs`.

One decision function, `decide()`, is the single verdict point so the Worker
and Pages routing agree. A package is `current`, `superseded`, `withdrawn` or
`unknown`. Only a verified current package, or an explicit unavailability
(HTTP 200 unavailable, #591), may be served as current. After revocation or
expiry, no successful current numeric result and no `304` that endorses the
withdrawn package is returned; an unchanged *eligible* package may revalidate
under the documented cache policy. A control-read outage or unresolved
permission fails closed. A permitted historical view identifies supersession
or withdrawal, the original observation time and the successor where one
exists. A private report variant is never stored in a shared cache.

Version 1.1.0 (2026-12-16):

- `decide()` also denies current use for a selector from an older recovery generation (`restored_older_selector`) and for a historical view whose permission is not resolved (`historical_permission_unresolved`). A historical view now needs `historical_permitted: true`.
- `decide()` treats a package as withdrawn from its `expires_at` (inclusive) against the request clock.
- `decideCachedRead(authority, cached, req)`: the authority record picks the package, and cached bytes are served only when they are that package's bytes. A redelivered warmer for A after B's promotion (`cache_not_selected_package`) or a stale negative entry (`stale_negative_cache`) is discarded, so neither can replace or hide B.
- `withdrawalObservation` lists what later requests observe and the time an overlapping in-flight read was decided as of. It still never promises recall.
- `httpFor(verdict)` maps a verdict to HTTP. Anything that is not current or a labelled historical view is an explicit unavailability: HTTP 200 with `no-store` (#591).
- **Worker path.** `worker/lib/read-envelope.js` `respond()` takes an optional `authority` verdict.
  - When the verdict does not endorse the package, the response is never a 304 and is `no-store`.
  - A private variant is sent `private, max-age=0, must-revalidate` with `Vary: Authorization, Cookie`.
  - Callers that pass nothing behave exactly as before. No v1 handler passes it yet: the asset-rating and report handlers still need an authority record (#179, #198).
- `test/fixtures/publication-authority/verdicts.json` is the redacted table for P01–P10: route, method, conditional, HTTP status, cache header, body status, package and verdict. It is regenerated with `node test/reliability-authority.mjs --write`. P01–P10 are synthetic stand-ins for the F01–F10 serving fixtures, which wait on #179/#198.
- `test/fixtures/publication-authority/route-verdicts.json` holds ten cases (R01–R10) served by the real `/api/v1` dispatcher: current, revalidated, promoted, superseded, authority unreadable and withdrawn. It is regenerated with `node test/v1-evidence.mjs --write`. The original F01–F10 definitions are not in this repository, so the ids are not claimed to match.

Not covered: Pages routing (the site is static, and no Pages function serves these reads), the handlers passing an authority record, and the Design frames.

## E3 · Restore fencing (#755)

`worker/lib/recovery-fence.js`, described in [recovery-fence.md](recovery-fence.md);
suite `test/reliability-restore.mjs`. The separate model that was here is
removed, so there is one fence. Publication passes it too: the gate refuses
without a known, open control record.

## E4 · Mixed-version compatibility (#756)

`worker/lib/reliability/version-compat.js`; suite
`test/reliability-versions.mjs`.

Each message is applied exactly once, explicitly held, or quarantined with a
stable reason; no unsupported message reaches publication. Producer and
consumer versions inter-operate within one major version. Corrections
converge to the highest authorised sequence; an explicit later authorised
reversal restores an earlier value with separate lineage. Opaque ETags and
arrival timestamps alone cannot order incomparable revisions — both
candidates are preserved for review. A reused identity with changed bytes is
a conflict, never a silent overwrite. A retry after a lost acknowledgement
applies exactly once.

Version 1.1.0 (2026-12-16) adds the scope items that 1.0.0 left out:

- **Outbox envelope** (`makeEnvelope`, schema `outbox-envelope/1`). It carries:
  - the stable logical event id, job and writer version;
  - sequence, predecessor or source revision;
  - the transport attempt, expiry and recovery generation;
  - the reader range and a payload digest (FNV-1a 64 over canonical JSON).

  `envelopeProblem` refuses a bad shape (`malformed_record`) or a payload that no longer matches its digest (`payload_digest_mismatch`).
- **Attempt ids are per event.** 1.0.0 kept one set of attempt ids for all messages, so a different event reusing an attempt id was taken as a duplicate and dropped. `attemptKey` is now `<id>#<attempt>`.
- **Consumer** (`makeConsumer`). It applies or holds each envelope in this order:
  1. validation;
  2. writer/reader compatibility;
  3. expiry (`expired`);
  4. older recovery generation (`old_recovery_generation`);
  5. the redrive window, measured from first sight against `dedup_retention_ms` (`beyond_redrive_window`, with a redacted operator procedure: ids, digest and steps, no payload);
  6. exactly-once and the conflict rules.

  Quarantined envelopes go to a dead-letter list; `redrive(fix)` sends them back through the same path once. Only applied envelopes are published.
- **`convergeStream`** runs a stream through the consumer and converges from what was applied or held. The suite runs all six permutations of 1.00 / 1.25 / duplicate original, the duplicate on a fresh attempt id.
- **Deploy and rollback rules.**
  - `compatibilityTable(writers, readers)` lists every writer/reader cell.
  - `writerDeployAllowed` refuses a writer that any running reader cannot read.
  - `rollbackAllowed` refuses a rollback while work the old reader cannot read is outstanding.
  - `redriveWindowFits` checks retry + redrive + skew < dedup retention.

Not covered: wiring into `ingest-contract.js` and a real queue, and the Design frames.

## E5 · Durable claim in the alert scanner (#757)

Suite `test/reliability-alert-claim.mjs`, driving the real
`worker/lib/alert-delivery.js` claim → send → finish path.

A message whose rows cannot be claimed is not sent (`not_claimed`); an
unclaimed attempt produces zero sends and no successful cooldown. An
overlapping tick cannot re-claim a row already `sending`. If a send succeeds
but the completion write fails, the rows stay `sending`; `reconcile()` later
marks them `failed: outcome_unknown` and they are never re-sent automatically
— operator replay is the only way to send again (the at-most-once rule). A
known rejection at max attempts is a distinct state from a known success. A
1,099-rule burst is paged under an explicit synthetic D1 budget with
checkpoint and completion writes reserved, and is eventually covered across
ticks.

## E6 · Replay saturation and tenant contention (#758)

`worker/lib/reliability/contention.js`; suite
`test/reliability-contention.mjs`.

Live reads keep a frozen latency / error-rate / fact-age envelope while
replay is saturated; live reads are never shed. New replay admissions stop
within one scheduler cycle of the budget signal. Concurrent jobs across
tenants make fair progress with one job per idempotency key and no
cross-tenant output; a deferred job keeps a durable id, reason, age and next
eligible action, and cancelling or resuming cannot charge the quota twice.
Version 1.1.0 (2026-12-16) replaces the fixed flags of 1.0.0 with working parts:

- **Deferral ledger** (`makeDeferralLedger`). One record per job id, with history (deferred, permission_denied, resumed, cancelled).
  - Age comes from the clock. A second deferral keeps the first `deferred_at`, so age keeps growing.
  - `charge(job_id)` is idempotent: cancel, resume or finish never charge twice.
  - `meter(job, resource, value)` stores `null` for an unknown reading. `usage()` then reports `total: null`, never a sum that treats unknown as 0.
  - Frozen inputs are a deep-frozen copy taken at the first deferral. `resume` returns that copy and asks the permission callback on every resume; a denial blocks delivery.
  - Nothing in the ledger writes observation timestamps.
- **Delivery.** `deliver(job, output)` refuses output whose tenant is not the job's.
- **Resource comparison** (`compareResourceUse`). Each of D1 calls, statements, rows read, rows written, CPU ms, object operations and retries is compared on its own, and any one above the recorded tolerance (default 10%, exactly +10% passes) is flagged. A metric missing on either side is skipped with `metric_unmeasured`. A different successful-output count is `unsupported_comparison`.
- **Lanes and driver** (`LANES`, `DEFAULT_POLICY`, `applyPolicy`, `simulate`).
  - The four lanes are current_read, urgent_monitoring, pro_report and replay. Each has a maximum concurrency, a reserved completion capacity and a per-tenant cap. Live reads are never shed.
  - Replay is shed one cycle after the (possibly delayed) meter shows the budget spent, and stays shed for `cooldown_cycles` after it clears. Retries are capped per lane per cycle, so recovery never surges.
  - The driver runs normal, burst, partial_outage, exhausted_budget and delayed_meter scenarios.
  - It returns per-lane traces, the oldest wait per lane, the first limiting resource (the first measured limit reached) and `unmeasured_billing_components` (limits declared `null`).
  - `applyPolicy` returns the patched policy and a `revert()` that restores the original exactly.
  - The policy limits and costs are synthetic fixture numbers, not measurements.

Not covered: real Worker lanes and routes (`worker/index.js`), measured limits from the isolated environment (#80, #203), and the Design frames.

## E7 · Release gate on a seeded ranking journey (#759)

`worker/lib/reliability/release-gate.js`; suite
`test/reliability-release-gate.mjs`.

Freshness is inclusive: a fact at exactly the 3,600-second budget passes, one
at 3,601 fails, and re-publishing an old observation cannot renew its fact
age. A route returning HTTP 200 is not proof of health: each seeded anomaly —
duplicate or reordered ranks, a missing timestamp, a changed cohort
denominator, an unexpected policy revision, a mismatched snapshot hash —
yields its own hold reason. Valid empty and withheld responses, a failed API
returning HTML, a broken rendering with a healthy API, and an expired private
session are classified separately. Synthetic probes never inflate user
success statistics. The release-evidence gate fails on a missing applicable
result or an inconsistent revision identity, attaching route verdicts and the
seeded-clock configuration.

Each hold carries `expected_response`: `{ effect, action, owner_issue }`,
from `SEMANTIC_RESPONSE`. `effect` is `hold_publication` for a payload
failure: the last good payload stays up, marked by its age. It is
`hold_release` for missing evidence or a split revision identity: the
candidate does not ship. The failing route classes (an API returning HTML, a
broken rendering, an expired probe session) map to `investigate`: nothing is
held. Every hold reason and every failing route class has an entry, and
`test/operational-verification.mjs` checks this.

## Operator frames

The Health view has phone and desktop frames since 2 January 2027
([`operator-health`](../design/issue-713/operator-health/README.md)). Frames for the
publication-authority denial, the alert-claim recovery and the release-gate
hold are **not run**. They belong to the #713 / #716 design boards. This
record does not treat a missing frame as a passing keyboard, reflow or
recovery test. The working and denied paths that are tested are the offline
suites named above.

## Fixtures and scope

Every fixture is synthetic: invented request streams, a `Map`-backed object
store, a seeded clock, an in-memory alert ledger and a fake sender. No
production setting, secret, DNS, billing or provider access is touched;
nothing is deployed. Owner-only items (real activation, credential or
infrastructure decisions) remain blocked for the designated owner per #202.

## Verification addendum (2026-12-16)

These suites re-verify E1–E7 and #259/#531 on fixtures, and they cover the gaps listed below:
- `test/reliability-verify-e.mjs` (56 checks);
- `test/reliability-verify-259.mjs` (22);
- `test/restore-coordinated.mjs` (14).

Every change is additive, and the earlier suites still pass unchanged.

| Item | Finding | Change |
|---|---|---|
| E1: scheduled attempt vs completed coverage | No module separated an invoked run from a covered slot | New `slot-coverage.js`. A slot is `covered` only by a completed run with evidence for every asset or a recorded deliberate skip. An invoked run that never completed is `attempted_not_covered`. A dropped run stays `due`, and duplicate run records count once. Fact age comes from `observed_at`, never `written_at`. `disabled` and `stalled` are separate job states |
| E1: incomplete telemetry | Unknown outcomes were folded into `bad` with no separate count | `reconcile()` also returns `unknown`. With any unknown outcome, `reportedLevel()` returns `state: unknown` with a lower bound and no claim |
| E2: historical cutoff | `decide()` took no publication cutoff | With `historical` and `cutoff` set, a package published after the cutoff is `unavailable`. Otherwise the status is reported as of the cutoff, any later change is named separately, and nothing is endorsed |
| E2: restored selector | No generation check | A package whose `generation` differs from `current_generation` is denied (`restored_older_selector`) before any 304 or current serve |
| E3: fence | `admitWrite` admitted a newer, foreign generation, although its docstring said "equals" | A newer generation is refused with `fenced_unknown_generation` |
| E3: stale rows | No row-level publication gate | `publishGate()` requires the fence generation, an open manifest check, revalidated evidence for every cited key, and no post-restore supersession or withdrawal |
| E4: attempt ids | Attempt ids were global, so attempt 1 of event B was treated as already applied after attempt 1 of event A | Attempt ids are scoped per logical event |
| E6: idempotency keys | Keys were global across tenants, so tenant B's job could be dropped as a duplicate of tenant A's | Keys are per tenant |
| E6: missing signal | An exhausted budget with no recorded signal cycle never shed replay | It sheds at once. `maxReplayInFlight` bounds replay concurrency |
| E7: freshness in the gate | `gateRelease` did not apply fact freshness | With `freshness_budget_s` set, a stale fact holds the release (`stale_fact`). The seeded journey covers failure, a republish that does not recover the gate, containment, and recovery |
| E5: D1 claim | Claim-before-send was tested only on an in-memory ledger | It is now verified through `D1AlertStore` on the migrated schema: the row is `sending` in D1 at send time; an overlapping claim, a partly claimable message, and a reconciled `outcome_unknown` row all send nothing |

**Still not run:**
- the real scheduled entry point under workerd;
- phone and desktop frames;
- the remote restore drill;
- live traffic.
