# Operational verification — session 03, 2026-12-16

Scope: #148, #201, #235, #241, #244, #531 and #753–#759, 20 tasks.
Everything below ran on frozen fixtures, the node:sqlite D1 shim or an
isolated git worktree. **Nothing here was rehearsed against production or
against any deployed database.** No production rehearsal is claimed.

The new suite is `test/operational-verification.mjs` (42 checks), registered
in `test/run.mjs`, `test/manifest.json` (runner lane, owner #200) and
`docs/contract-index.json` (PR 956). The support-view checks (task 19) are 6
new checks in `test/admin-audit.mjs`, because that suite already signs in a
fixture admin through the real worker.

## Code changed

| Change | Issue | File |
|---|---|---|
| A divergence row records the compared sources, each value with its observation time, and the gap between the two observations. A gap of more than one interval is flagged. | #201 | `worker/lib/source-monitor.js` |
| A source incident notice names its owner (`#201`) and a recovery action for its state. | #201 | `worker/lib/source-monitor.js` |
| A job status names its `owner_issue`. Every warning state has a `recovery_action` (`JOB_RECOVERY`). | #148 | `worker/lib/job-lag.js` |
| Each release-gate hold carries `expected_response` (`effect`, `action`, `owner_issue`). | #759 | `worker/lib/reliability/release-gate.js` |
| The restore drill reports verification time per data class (`by_class`) and names the classes it does not exercise (`unmeasured_classes`). | #531 | `scripts/restore-rehearsal.mjs` |
| The admin alert-deliveries list masks destinations, drops `payload_json` and cuts URLs in error text to their origin. | support views | `worker/handlers/admin/alerts.js` |

Docs: `docs/data-contracts/source-monitor.md`,
`docs/data-contracts/reliability-reconciliation.md` (E7) and
`docs/architecture/recovery.md`. Changelog:
`_changelog/148-alert-owner-and-recovery.md`.

## Results, task by task

"New" means a check in `test/operational-verification.mjs`. Other names are
existing checks on main, which were re-run for this report.

| # | Task | Result | Evidence |
|---|---|---|---|
| 1 | Queue-lag alerts distinguish delayed from failed work | **Verified** | New: "1: delayed work … and failed work … are different states" and "1: the two warnings do not share wording". Existing (`job-lag`): "lagging: firing and succeeding but the backlog is older than the budget" and "three consecutive failed runs → failing". |
| 2 | Provider monitoring separates reachability from schema validity | **Verified** | `source-monitor`: "200 + rate-limit envelope is rate_limited, not schema_drift", "200 + other error envelope is upstream_error, not schema_drift" and "a renamed field is schema-drift on the first probe". |
| 3 | Divergence records compared sources and observation times | **Gap fixed** | Before the fix, a row held only `divergence_bp`, with no source ids and no times. New: 6 checks ("3: …"). |
| 4 | #235 names evidence due for review and the rule | **Verified; wired in a follow-up (see the addendum)** | New: "4: the request names the rule (review-by date reached) and the date that triggered it" and "4: the same due rule raises one queue item". Nothing on main calls `evidenceDueRequests`, and no evidence store with `review_by` feeds it (see owner steps). |
| 5 | Expired overrides reach the review queue before affecting a new publication | **Verified; wired in a follow-up (see the addendum)** | New: ten days before expiry the override still applies **and** is already queued (`override_expiring`, due at the expiry). After expiry it no longer applies, and the same queue item reports it expired. A revoked override is not queued. As with task 4, no producer calls `overrideExpiryRequests` on main. |
| 6 | Correction requests keep requester, reason and resolution state | **Verified** | New: after a rejection the request still holds `reporter_kind` and the private contact, the requester's field, claimed value and note, and every state in order with actor and reason category. Existing (`corrections`): "reporter contact appears in no public response" and "rejection records the reason category". |
| 7 | #241 shows freshness age and its budget together | **Verified (library on main; view in #359)** | New: one `freshness()` row carries `age_ms`, both limits and approved/provisional. With no as-of, the age is null and the budget is still shown. #359 at `c0bdeeca` in an isolated worktree: `admin-universe-view` 47/47. A one-off render of a fixture row read "3 h \| 2 d / 14 d \| Provisional" in adjacent cells. The view is built but not mounted (#940). |
| 8 | #244 history separates proposed, approved, effective and rolled back | **Verified** | `model-change`: "a new version starts as draft", "draft → shadow without review is refused by the database", "promotion switches the active version atomically" and "after rollback … rollback attribution names the withdrawn version". `model-history`: "periods: v1 until the promotion, v2 until the rollback, v1 again (reinstated)". #359 at `c0bdeeca`: `admin-models-view` 38/38, including "promotion and rollback both appear, in that order" (review, transition, promotion and rollback are separate timeline kinds). |
| 9 | #531 restore drills measure recovery time by data class | **Gap fixed (local timings only)** | Before the fix: one `duration_ms` for the whole drill. Now there is `by_class` for classes 1, 2, 5, 7 and 9, with `load_ms` reported separately, and classes 3, 4, 6, 8 and 10 are named as unmeasured. New: 4 checks. The objectives in `docs/architecture/recovery.md` are still "to be set after baseline measurement". |
| 10 | Restored audit history stays attributable | **Verified** | New: 4 rows from two fixture admins are committed, dumped and restored into a separately migrated database. The chain verifies, and every row keeps its actor, wallet, action, target and reason. Changing one restored row's actor is detected. Existing (`restore-rehearsal`): "tampered immutable row → failed, immutable_hash_mismatch naming audit_log" and "an audit gap is reported". |
| 11 | #753 reports coverage uncertainty when telemetry is incomplete | **Verified** | `reliability-coverage` (24 checks): "unknown-outcome request does not improve the reported level", "missing window is unknown and its claim is withheld" and "incomplete measurement yields no service claim". |
| 12 | #754 historical access cannot bypass current publication authority | **Verified** | `reliability-authority`: "unknown authority denies current use", "a permitted historical view identifies supersession, observation time and successor" and "a private report variant is refused from a shared cache". |
| 13 | #755 rejects restored rows whose evidence hash does not match | **Verified** | `reliability-restore`: "divergent evidence withholds with a distinct reason" and "publication stays closed while any object is not reusable". `restore-rehearsal`: "tampered immutable row → failed". |
| 14 | #756 correction order with old and new Worker versions overlapping | **Verified** | `reliability-versions` (26 checks): all six delivery permutations converge to 1.25, "incomparable revisions are not ordered by ETag/arrival", "a delayed old-generation message is held with a stable reason" and "a later authorised reversal restores 1.00 with separate lineage". |
| 15 | #757 reconciles an uncertain delivery before retrying | **Verified** | `reliability-alert-claim`: "interruption after claim is reconciled to outcome_unknown", "a successful send with a failed completion write is recorded as uncertain, not retried", "the uncertain row stays in `sending` (no automatic retry)" and "reconciliation records actor, reason and original event link". `reliability-restore`: "an unknown write outcome is reconciled by reading bytes/metadata". |
| 16 | #758 sheds or delays work per the contention limits | **Verified** | `reliability-contention`: "live reads are never shed under replay saturation", "new replay admissions stop within one scheduler cycle of the budget signal", "a cycle returns at most its capacity and leaves the rest pending" and "a deferred job keeps a durable id, reason and next eligible action". |
| 17 | #759 identifies the expected response to a semantic failure | **Gap fixed** | Before the fix, each failure got a hold reason but no response. Now every hold reason and failing route class maps to `hold_publication`, `hold_release` or `investigate`, with a first action and owner. New: 5 checks. Existing E7/5 tabletop: "records responder fields within ten minutes". |
| 18 | Every operational alert names an owner and a recovery action | **Gap fixed for job lag and source incidents** | Before the fix, job warnings and source incident notices were bare text with no owner or action. New: 6 checks, including "every job state that raises a warning has a recovery action", read from the source so that a new state cannot skip one. Not covered: the free-text warnings in `worker/handlers/admin/health.js` (alert channels, sanctions feed, rescore) still have no owner or action field (see owner steps). |
| 19 | Support views expose no secrets or private tenant data | **Gap fixed in alert deliveries; PII left as an owner decision** | Before the fix, `GET /api/admin/alerts/deliveries` returned full webhook URLs (tokens in the path or query), the tenant's alert content (`payload_json`) and raw error text. Six new checks in `admin-audit`. Against the old handler, 4 of them fail. The users, subscriptions and leads views return no secrets (no session tokens, API keys or channel secrets) but do show email, wallets and Stripe ids to any admin. |
| 20 | Record the remaining runbook and owner steps | **Done** | See below. |

## Runbook and owner steps still open

None of these were done in this session, and none can be done from fixtures.

1. **Recovery-time objectives (#531).** Set the "loss / time" objective for
   each class in `docs/architecture/recovery.md` from a measurement on an
   isolated D1 copy. This needs the `isolated-environment` approval (#80,
   #202). The new `by_class` timings come from the local fixture and are not
   objectives. Classes 3, 4, 6, 8 and 10 are not exercised by the fixture at
   all.
2. **Review-queue producers (#235).** These are now wired (see the
   addendum). What remains for the owner: apply migration 0053 to the deployed
   database (the 0053 slot is on the #200 ledger, issuecomment-7788127142), and add the evidence-items
   (0049) and loss-event (0052) feeds once their tables land.
3. **Health warnings (#148).** The non-job warnings in `admin/health.js`
   (alert channel credentials, sanctions feed freshness, rescore silence) are
   still free text. Give each an owner and an action, as job lag now has.
4. **Recovery wording review.** The `JOB_RECOVERY`, `SOURCE_RECOVERY` and
   `SEMANTIC_RESPONSE` texts are first drafts written from the code paths.
   The owning issues (#148, #201, #759) should confirm them before they are
   shown to responders.
5. **Admin PII scope (#940 field permissions).** Decide whether every admin
   should see tenant email, wallets and Stripe ids in the users and
   subscriptions views, or only a narrower role.
6. **Universe and model views (#241, #244).** These are built and tested in
   #359 but not mounted (#940). The verification of tasks 7 and 8 against
   the view applies to #359's head `c0bdeeca` only.
7. **Divergence policy (#201).** `divergenceTolBp` (200) and the new skew flag
   (one monitor interval) are provisional, like the other monitor tolerances.
   Calibrate them from a baseline before they are approved.
8. **Production rehearsals.** Restore, mixed-version rollout, alert-claim
   recovery and the release-gate hold have only been exercised on fixtures.
   Each needs an owner-scheduled rehearsal on an isolated environment.
   Production restore stays an owner action and the drill refuses it.

## Addendum: review-queue producers wired (same day)

The `review-queue` job now runs on the daily cron (`17 3 * * *`), owned by
#235. It reads three feeds:

- `inclusion_decisions` past their `review_by`;
- `risk_overrides` in force whose evidence is past its `review_by`;
- recorded, unrevoked overrides that expire within 14 days.

It inserts the resulting items into the new tables in
`migrations/0053_review_queue.sql`. Each item and its `create` history entry
are written in one batch. A cause is raised once and never again, so an item
a reviewer resolved is not reopened. A run creates at most 200 items. Until
0053 is applied to the deployed database, the job records `skipped`
(`review_queue_tables_missing`) and writes nothing.

- Contract: `docs/data-contracts/review-queue-producers.md`.
- Tests: `test/review-queue-producers.mjs` (25 checks, including one run
  through the real `scheduled()` entry).
- Slot 0053 is recorded in `docs/contract-index.json`; the post on the #200
  ledger is still to be made.

## How to re-run

```bash
node test/operational-verification.mjs
```

```bash
node test/admin-audit.mjs
```

```bash
CONTRACT_INDEX_BASE=origin/main npm test
```
