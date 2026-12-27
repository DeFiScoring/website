# Internal engineering intelligence: independent qualification, 2026-12-27

`main` at `79c4a56f6b032c8f9bb788e4f457481c422c83ed`. Issues: #1070 to #1074, #1076 to #1098 and #1166 (29).

**No issue can close on this record.** The functional criterion of every issue
holds locally on synthetic data. Each issue also asks for independent review,
and nobody but the authors' account has reviewed this code.

| | |
|---|---|
| Works, tried end to end | CI artifact, signed ingest, quarantine, processing, evidence, admission, signed release, client, revocation, fallback, backup and restore |
| #1166 | A merge and its split can be reversed, and replayed from the log alone |
| Nothing can run yet | No collector program, no deploy path for the ingest and release Workers, no backup job |
| Defects | 9 below, and 3 security findings reported privately |

## How independent this is

- A separate session that wrote none of the reviewed code. It read the issues
  and the code first, and earlier audit comments only after its own result.
- It is the **same model family and the same GitHub account** as the authors.
  It can share their blind spots.
- It is **not a review by a person**. By the comments on #1093, #1094, #1097,
  #1098 and #1166, reviews by an agent do not count for the open criterion.

## Environment and limits

- Linux container, 4 cores, Node 22.24.0, packages from `npm ci`, the
  repository's Wrangler and Miniflare.
- Offline and synthetic: no Cloudflare account, credential, secret, deployment
  or provisioning. `gh api` was used to read issues and pull requests.
- Not reachable, so not checked: the programme document (Google Docs) and the
  Master Register (Google Sheets), the GitHub environments, Cloudflare.
- The verdicts, defects F1 to F9 and results are about `main`. The fixes in
  #1819, #1830, #1839 and #1843 are in "Second round", at the end.

## Verdicts

| Verdict | Meaning |
|---|---|
| Met | Holds on `main`, checked here on synthetic data |
| Partly | A part holds. The last column says what is missing |

What is missing has a letter: **(a)** engineering, **(b)** review by a person,
**(c)** hosted qualification, **(d)** owner provisioning or decision.

Every issue has the criterion "PR includes exact test commands, results,
limitations and independent review". It is written once here: **Partly, for all
29.** The 23 merged pull requests that carry this code mostly give commands,
results and limits. GitHub shows no review by another account on any of them.
Missing: (b) for every issue. The table does not repeat it.

| Issue | Criterion | Verdict | Evidence | Missing |
|---|---|---|---|---|
| #1070 | Binding inventory and local smoke tests pass; no production ids; provisioning needs owner approval | Met | `intel-resources` 43/43. Dry run lists four bindings for the processor and two for ingest. As shipped, a smoke message leaves its marker and other work waits | (d) release bucket, staging. (c) first hosted smoke test |
| #1071 | Negative fixtures reject production ids, unexpected bindings, wrong account | Met | `intel-isolation` 183/183. Three rules broken on purpose, three caught | (c) preflight in the real environment |
| #1072 | Permission matrix and unauthorized access tests; no secret values in code or logs | Met | `intel-identities` 105/105; secret scan 335 files, 0 findings. Rotation tried: both keys work in the overlap, the old one ends, a revoked one stops at once, a 98-day window is refused | (d) keys, tokens, grants |
| #1073 | Dry run passes; production workflows unchanged; unauthorized deploy denied | Met | `intel-infra` 309/309. The gate refused five wrong requests; with all inputs right it still refuses, only for the hold | (a) F8. (d) narrower token, clearing the hold |
| #1074 | Quota and shutdown tests; documented recovery; no spending authorization | Met | `intel-limits` 118/118. Three rules broken, three caught | (a) F2, F3, F7. (d) budget, retention figures |
| #1076 | Passing and failing suites emit correct records; CI semantics unchanged | Met | `ci-intel-emit` 94/94. The real runner in a sandbox keeps exit 1 and writes a valid artifact | none beyond (b) |
| #1077 | Coverage totals reconcile; renamed tests and missing coverage explicit | Met | `ci-intel-coverage` 92/92. A 95-suite run gave 590 coverage records | none beyond (b) |
| #1078 | Cancellation, retry, skipped jobs, missing artifacts; no invented root causes | Met | `intel-failures` 117/117. `root_cause` other than null is refused | (a) F1: nothing calls `captureRun` |
| #1079 | Reject tampered, stale, oversized, traversal, mismatched; positive control | Met | `intel-collector` 204/204. 24 archives made with another zip library, 13 metadata and redirect cases | (a) F1, F9. (c) the real GitHub API |
| #1080 | Interrupted backfill resumes without duplicates; missing evidence recorded | Met | `intel-backfill` 129/129. The rule that a failure holds the cursor was broken and caught | (a) F1, and only an in-memory store. (c) the real API |
| #1081 | Auth matrix passes; no direct admission or production bindings | Met | `intel-ingest` 84/84. In workerd: 202, then 401 for a replay, a changed body and another key | (a) no deploy path. (d) route, collector key |
| #1082 | Malformed, oversized, unsupported fixtures fail closed | Met | `intel-validate` 111/111. Ten hostile batches, ten refused with the expected code | none beyond (b) |
| #1083 | Canaries never reach logs or releases; false-positive path documented | Met for the listed formats | `intel-redaction` 178/178. Twelve credential formats held, an e-mail address refused, none logged | (a) one format, reported privately. The limits in `docs/intel/redaction.md` hold as written |
| #1084 | Tampering and provenance mismatch rejected; local clients cannot read quarantine | Met | `intel-quarantine` 237/237, also on D1. A changed byte is `tampered` and recorded; sync, release and collector are refused | (a) F2 |
| #1085 | Duplicate delivery and interruption converge; poison isolated | Met | `intel-queue` 285/285, `intel-pipeline` 201/201. 180 batches with random faults, lost answers and duplicates: 136 staged, 44 dead letters, none doubled or lost | (c) real Queues, D1 and R2 under load |
| #1086 | Invalid signature, expired timestamp, replay, wrong audience rejected | Met | `intel-signature` 230/230. Each of the four tried here | (d) keys |
| #1087 | Migrations from empty and prior schema; foreign keys and uniqueness | Met | `intel-d1-schema` 159/159. Wrangler applies all six to a local D1 | (a) F2: five of its tables are never written. (d) apply the schema |
| #1088 | Duplicates deduplicate; corruption detected; no overwrite of admitted evidence | Met | `intel-r2-cas` 97/97. Writes are create-only for all evidence | (a) F2: damage to admitted evidence is never "critical" |
| #1089 | Fixture import reconciles counts and ids; no duplicates, no broad Drive credentials | Met | `intel-master-register` 135/135 | (d) a first real export. (a) chunked import of a large register |
| #1090 | Exact replay idempotent; ambiguous mappings stay pending | Met | `intel-crosswalk` 151/151; random histories below | (a) F5 |
| #1091 | Unapproved indexing, training, distribution blocked; revocation propagates | Met | `intel-rights` 129/129. In 250 random histories no merge permitted what was not permitted | (a) F4 |
| #1092 | Synthetic restore verifies counts, hashes, references; no production restore | Met | `intel-backup` 122/122, and the exercise below | (a) F6. (c) timed restore. (d) schedule, place for the pin |
| #1093 | Illegal transitions and self-approval rejected; full audit trail | Met | `intel-admission` 104/104, `intel-knowledge` 74/74, and decisions over HTTP | (a) a private finding, and F2 |
| #1094 | Role matrix and self-approval tests pass | Met | `intel-reviewer-authz` 77/77. A token without a grant and a wrong role are refused over HTTP | (d) at least two people |
| #1095 | Tampered manifests and unapproved records rejected; reproducible | Met | `intel-release-manifest` 67/67, `intel-channel-store` 153/153. A revoked item is left out of the next build | (a) no release command. (d) release bucket and key |
| #1096 | Interrupted sync keeps the prior generation; tampered or unauthorized content rejected | Met | `intel-sync` 143/143, `intel-release-worker` 54/54 (killed at every step) | (a) F3, F1, no deploy path. (d) tokens |
| #1097 | Revoked content leaves retrieval; stale clients fail closed | Met | `intel-revocation` 92/92. Tried: a record goes, a revoked generation falls back, the revoked record stays gone | (a) a private finding |
| #1098 | Mandatory negative tests pass; failure to local retrieval shown | Met | `intel-adversarial` 119/119, `intel-negative-suite` 33/33, `intel-release-e2e` 50/50, and the chain below | (a) a private finding |
| #1166 | Wrong merge can be split by a second reviewer, history kept | Met | Random histories below. The merging reviewer, a missing reason and missing evidence are refused | none beyond (b) |
| #1166 | No alias or right silently reassigned; what cannot be attributed is pending | Met | Names return to their side; a denial made while merged holds on both sides; an unclear name is `pending` | (a) F5 |

## Defects

None is reachable in production, because nothing is deployed. Security findings
are not described here: `SECURITY.md` asks for private reports. They were sent
to the session that asked for this review, which has to pass them to the owner.

| # | Weight | Defect | How to see it |
|---|---|---|---|
| F9 | High | **The real CI artifact is about to be too large.** A full `npm test` at this commit writes 16,519,176 bytes of records. The collector refuses more than 16,777,216. About 645 more checks fill the rest, and `main` gained 3,734 since 26 December. After that every full run is refused as `too-large`, and a backfill records a gap instead of evidence | Next section |
| F1 | Medium | **There is no collector program.** The example workflow only prints a text. `collectArtifact`, `signIngestRequest`, `runBackfill` and `captureRun` are called by nothing but each other and tests. Nothing submits a candidate for review either, and the sync client, release build and publication have no command | `grep -rn "captureRun(\|runBackfill(\|signIngestRequest(" tools scripts .github` |
| F2 | Medium | **Approval never reaches the tables that depend on it.** Decisions live in `ei_event_log`. `ei_evidence.state` stays `staged`, and `ei_candidates`, `ei_candidate_evidence`, `ei_admission_decisions`, `ei_releases` and `ei_release_members` stay empty. So the quarantined source of admitted evidence is deleted after 14 days, although the retention contract keeps it, and reconciliation never reports damaged admitted evidence as critical | Approve an item through `/review/decide`, then read `ei_evidence`; run `sweepBucket` 15 days later: `removed: 1` |
| F3 | Low | **The sync quota and the client do not fit.** The contract allows 120 requests an hour. The client fetches every object of every generation, one request each, so a release with more than about 118 records could not be synced | `limits.v1.json` against `syncLocked()`; the client allows 5,000 objects |
| F4 | Low | **Derived rights cannot be recorded.** A derived item is capped by its parents only after `recordDerivation()`, and neither the review commands nor the processor call it | `REQUESTS` in `tools/intel/lib/knowledge.mjs` |
| F5 | Low | **A name can be pending with no question to decide.** It fails safe, and `open` lists the unsupported merge; splitting that merge asks again. Eight steps, about one random history in 3,000 | Steps below |
| F6 | Low | **A backup cannot be restored into D1.** `restoreBackup` needs `node:sqlite` and throws on a D1 binding instead of returning a report. The runbook says the first part. No command takes a backup from real D1 and R2 either. After a restore the decisions are those of the backup, and the runbook has no step that compares them with a recorded log head | Pass a Miniflare D1 as `db` |
| F7 | Low | **The emergency stop has no command.** The pages say to set `INTEL_INGEST_STATE` on both Workers, but not how. The deploy path is no answer for `intel-ingest`, which it refuses | `docs/intel/owner-readiness.md`, section 4 |
| F8 | Low | **Out-of-date text.** Two comments in `intel-infrastructure.yml` say a deploy to the production account is refused; since 22 December the gate requires that account. `admission.md` says that nothing saves the log and no Worker calls it, and `queue.md` proposes other queue names | Read them beside `deployAccountVerified()` and `knowledge.mjs` |

F5, on an empty store. `a1/r4` is one agent's name, `u1`, `u2`, `u5` are sources:

1. Observe `a1/r4` at `u2`, then at `u1`. This asks question Q1.
2. Observe `a2/r3` at `u5` with the content of `u2`. This asks Q2.
3. Merge Q2 into `u5`, then merge Q1 into `u2`.
4. Split Q2. Pin `a1/r4` to `u2` in the new question.
5. Observe `a1/r4` at `u1` again. It is `pending` with no candidate, because Q1
   is still a decided merge.

## The parts together

One script, three bundled Workers in local workerd. Only the GitHub API was a
double. Submitting candidates and building releases ran as library calls,
because no program does it (F1):

1. The real test runner on one passing and one failing suite, zipped by Python.
2. Collector with a redirect: trusted, and the token goes to the API host only.
3. Signed batch to `intel-ingest`: 202. Replayed, changed or signed by another key: 401.
4. `intel-engine` stages one evidence row. The object is the artifact, byte for byte.
5. Review over HTTP: no token, no grant, wrong role and missing rights are
   refused; then approved.
6. Two signed generations in a local bucket, read through the release Worker by
   the sync client. A wrong token gets nothing.
7. One record revoked: gone from retrieval, and left out of the next build.
   Generation 3 revoked: the client falls back to 2, still without that record.
8. Backup of that D1 and R2, restored into an empty store: 30 tables, 51 rows,
   7 objects, 0 errors. The four logs replay to the same state.

24 of 24 checks passed.

## A real run through the pipeline

`npm test` at this commit, with records on: 646 suites, 47,408 checks, 41,322
records, 16.5 MB. Synthetic test batches are far smaller.

| Step | Result |
|---|---|
| Collector | 21 batches, 98.5% of its size limit |
| Ingest | 21 of 21 accepted, unchanged |
| Processor | One evidence row. The last batch joins the others and took 6.4 s here; the rest took 0.3 s each. It also passed with the JavaScript heap limited to 128 MB |
| The same artifact with 800 more checks | Refused by the collector: `too-large` |

The stored evidence differs from the artifact, because on-chain addresses in
check names are replaced by a marker. That is the documented behaviour. This
part ran in Node with the test database, not in workerd.

In that run 644 of 646 suites passed. `revoked-reads` (140/145) and
`risk-pro-prototype` (63/64) fail on this commit, also when run alone. They are
outside this scope.

## Reversal and replay (#1166)

- **800 random histories** (3,395 merges, 1,524 splits). After every step a new
  store was built from the JSON log alone and compared in full: no difference.
- In each history every live merge was then split. Each identity was itself
  again, and the log still replayed to the same store.
- **Edited logs are refused:** a split by the reviewer who merged, one without
  evidence, one that names another identity.
- **One gap.** A log from which only the question that follows a split was
  removed still replays. The hash chain of `ei_event_log` catches that; the
  library alone does not.

## Restore exercise, to repeat

```bash
node scripts/intel-backup-rehearsal.mjs --out /tmp/intel-bundle
```

Keep the `manifest_sha256` that it prints. Then, for the clean bundle and for
each change in a fresh copy:

```bash
node scripts/intel-backup-rehearsal.mjs --from /tmp/intel-bundle --pin <manifest_sha256>
```

| Bundle | Exit | Code |
|---|---|---|
| Unchanged | 0 | none |
| Another pin | 1 | `manifest_pin_mismatch` |
| One byte added to an object | 1 | `object_digest_mismatch`, `object_size_mismatch` |
| One `ei_evidence` row removed | 1 | `table_hash_mismatch`, `table_row_count_mismatch` |
| One object removed | 1 | `object_missing` |
| One file added | 1 | `object_unexpected` |
| Other SQL, all hashes recomputed, no pin | 1 | `ddl_not_allowed` |
| One row changed, all hashes recomputed, no pin | 0 | warning `manifest_not_pinned` |
| The same, with the pin | 1 | `manifest_pin_mismatch` |

The row before the last is by design. Without the pin a forged bundle passes,
so the pin has to be kept outside the bundle.

## Infrastructure definitions

| Subject | Result |
|---|---|
| Environment isolation | Holds. Staging has its own names, all unprovisioned. An unknown binding makes each Worker refuse |
| Bindings | Holds. Exact allow-list; ingest gets no database and no evidence |
| Secret names | Holds. One contract; each verifier is on the Worker that needs it |
| Least privilege | Holds in code. Not on the account: the existing deploy token reaches production (D7 of the owner list) |
| Key rotation | Holds, tried with two keys. No command prints which keys are due |
| Retention | Quarantine only, and see F2. The other seven classes are applied by nothing; `limits-and-shutdown.md` says so |
| Resource limits | Holds for ingest and review. See F3 for sync. Budget alerts are computed by a function that nothing calls |
| Emergency shutdown | Holds in code, on each Worker by itself. See F7 for the operator |
| Owner steps | `owner-readiness.md` section 2 tried with `--local` instead of `--remote`: six migrations are listed and applied, the phrase prints, the smoke marker appears. With the hold cleared in a scratch copy the gate allows, as intended. Nothing remote was tried |

## Broken on purpose

58 rules were removed or inverted one at a time in scratch copies, and the
suites for that issue were run. **57 were caught.** The other one was no gap:
without the signature refusal in the processor, the next two checks still
refuse. A processor that believes the receipt instead of the signature fails
`intel-pipeline` in 8 places.

## Commands and results

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/<suite>.mjs
```

At most four at once. All exit 0 except the last:

| Suite | Passed | Suite | Passed |
|---|---|---|---|
| `ci-intel-schema` | 115/115 | `intel-master-register` | 135/135 |
| `ci-intel-emit` | 94/94 | `intel-crosswalk` | 151/151 |
| `ci-intel-coverage` | 92/92 | `intel-rights` | 129/129 |
| `intel-architecture` | 29/29 | `intel-backup` | 122/122 |
| `intel-resources` | 43/43 | `intel-verification-020-024` | 45/45 |
| `intel-isolation` | 183/183 | `intel-admission` | 104/104 |
| `intel-identities` | 105/105 | `intel-reviewer-authz` | 77/77 |
| `intel-infra` | 309/309 | `intel-knowledge` | 74/74 |
| `intel-limits` | 118/118 | `intel-release-manifest` | 67/67 |
| `intel-failures` | 117/117 | `intel-channel-store` | 153/153 |
| `intel-failure-fingerprint` | 53/53 | `intel-release-e2e` | 50/50 |
| `intel-collector` | 204/204 | `intel-release-worker` | 54/54 |
| `intel-backfill` | 129/129 | `intel-sync` | 143/143 |
| `intel-ingest` | 84/84 | `intel-revocation` | 92/92 |
| `intel-validate` | 111/111 | `intel-adversarial` | 119/119 |
| `intel-redaction` | 178/178 | `intel-negative-suite` | 33/33 |
| `intel-quarantine` | 237/237 | `identity-hygiene` | 43/43 |
| `intel-queue` | 285/285 | `process-docs` | 15/15 |
| `intel-signature` | 230/230 | `test-manifest` | 54/54 |
| `intel-d1-schema` | 159/159 | `intel-pipeline` | 201/201 |
| `intel-r2-cas` | 97/97 | `wiring-report` | **28/29, exit 1** |

`wiring-report` is outside this scope and is not run by `npm test`. Two entries
of `test/fixtures/wiring/unwired.json` name modules that are reachable now:
`worker/lib/observations.js` and `worker/lib/risk/fx-treasury.js`.

Scripts, all as expected:

```bash
node scripts/intel-infra-check.mjs
node scripts/intel-isolation-check.mjs
node scripts/intel-secret-scan.mjs
npx --no-install wrangler deploy --dry-run --config tools/intel/infra/wrangler.jsonc
npx --no-install wrangler d1 migrations apply intel-metadata-db --local --config tools/intel/infra/wrangler.jsonc
```

## What this adds to the tests

`test/intel-random-histories.mjs` (11 checks, about 6 s). The other suites use
chosen examples; this one draws histories from fixed seeds for the crosswalk,
the rights ledger and the queue processor. It found F5. Of five rules removed on
purpose it noticed three; `intel-crosswalk` and `intel-pipeline` catch the other two. It is registered as
`deferred` and needs its runner line on #200. The other probes were one-off
scripts and are not in the repository.

## What would let these issues close

1. **(b)** A review by a person, or the owner's decision that a separate session
   counts (D1 in `owner-readiness.md`). This is the only thing all 29 share.
2. **(a)** The private findings and F2.
3. **(a)** F9 and F1, before anything real can be collected.
4. **(d)** Then the owner list, sections 1 to 3, and **(c)** a first hosted run
   with ingestion off.

## Second round: the fixes, 27 December

Tested: `dc87c777ab750b2903a868dcbf17a3915d5c97fd`, the head of
[#1843](https://github.com/DeFiScoring/website/pull/1843), which contains #1819,
#1830 and #1839. During the round it moved to
`b413c3c722288461c68d04c58eefeb0483c3c9b3`. That commit changes only
`revocation.mjs`, its page and its suite, so that part was run again on it.

Same reviewer, same limits: offline, synthetic, a separate session of the same
model family on the same account. **Not a review by a person.** Nothing was
approved and no issue was closed.

**Result.** The fixes for F2, F4 and F9 hold. F1 is fixed except for failure
capture, F8 only in `admission.md`. F7 now has written steps, which were not tried. F3, F5 and F6 stay open
as their pages say. No defect of high or medium weight was found. The nine below
are low. Security findings are again reported privately.

### What was tried

| Subject | Result |
|---|---|
| Evidence behind an approval | Refused: unknown, mixed, rejected, wrong kind, malformed, and evidence rejected between reading and saving. Passages also refuse a run of another commit or repository |
| Approval and `ei_evidence` | One transaction. With the write failing, the evidence update failing, or the answer lost, both changed or neither did |
| Retention after approval | Both batches of a split artifact stay after 15 days; without an approval both go. See S1 |
| Damage after approval | A missing object of admitted evidence is `critical` |
| Revocation floor | On `b413c3c7`, with the state deleted or rebuilt: an older notice is refused when the newest one's key is live, revoked, ended or gone from the keyring |
| Size of CI records | The real artifact of the first round, 16,519,176 bytes, becomes 16,220,894 by leaving out one suite's 730 passed checks. Down to a 2 MB budget everything that failed is kept. The `collect` command takes the result to staged evidence, 21 batches in 18 s |
| A new full run | `test/run.mjs` on `dc87c777` with records on: 644 of 646 suites, 47,467 of 47,473 checks; the same two suites fail as on `main`. It writes 40,643 records, 16,241,383 bytes, and says that 730 checks were left out. `collect` stages that artifact |
| Reused objects in the sync client | A held object that was changed, emptied, removed, swapped, or replaced by a link or a directory never reached the new generation. A revoked record is not in the next one |
| Tokens in reports | None, with malformed tokens, a URL holding a credential and an artifact entry named like a token |
| Stopped and run again | `collect` stopped after each of its 47 storage operations: the next run ends in one evidence row every time. 35 kills of `propose` and `register`: see S2 |
| Two runs at once | Three `collect` runs on one workspace, six times: one evidence row; the others end with exit 1 and pass when repeated |
| Log heads | Refused: a place in, above or linked into the workspace, a missing, changed or extra entry, and another workspace's heads. Removing the newest entries is not seen, as `log-heads.md` says |

### Defects

| # | Defect | How to see it |
|---|---|---|
| S1 | **A slow review loses the source.** Evidence that waits for approval over 14 days has already lost its quarantined source. The approval still succeeds. `admission.md` says the source then stays | Collect a run, `sweepBucket` 15 days later, then approve: 4 objects become 0, state `admitted` |
| S2 | **A first `propose` that is killed can block the workspace.** If it stops after its first event and before the heads are kept, every later one ends with `heads-missing`. Only `register.mjs link` takes `--first-heads`, and it needs an imported export | 3 of 21 kills; or save one observation without `keep()`, then run `propose` |
| S3 | **The matrix is more positive than the evidence** in four places, see below | |
| S4 | **"Left out" cannot be told from "never recorded".** `ci-instrumentation.md` says that counts without assertion records mean that they were left out. 64 of 646 suites print only totals and look the same. `compare.mjs` lists all of them as `not_compared`, also for two equal runs, and a suite that stops printing its checks is no removal | `compareRecords(run, run)` on a full run |
| S5 | **`release.mjs status` says `ok` and exits 0 when clients get nothing.** So it does with an expired notice, an expired release, or an object missing from the bucket. The first two are in the report's fields, the third is not | `status` three days after `publish`; or delete one `objects/` key |
| S6 | **A lost or older `--state` has no way back.** `publish` and `notice` are refused, also with `--repair`. That is safe, but the last notice ends after 48 hours at most and then clients serve nothing. No page says what to do | Publish twice, then use an empty state directory |
| S7 | **Reports can hold text from the artifact.** `collect` prints branch names, zip entry names and unknown field names. Credentials in them are removed. `local.md` says that reports have no record text | An artifact whose entry is named with a sentence |
| S8 | **`backup.mjs create` does not notice waiting receipts.** `collector.md` says to finish a run first, because the keys are not in the bundle. The command says nothing, and after a restore that artifact is dead for good | 9 of the 47 stop points above, then backup, restore, `collect` |
| S9 | **Any other file blocks the heads directory.** `log-heads.md` suggests a synchronised folder, and such folders get files of their own | Put a `.DS_Store` into it: `heads-broken` |

### The evidence matrix

`docs/intel/qualification-matrix.md` was compared with the table above. Its
split between review, hosted work and owner work agrees, except here:

| Row | It says | The evidence |
|---|---|---|
| #1078 | Engineering is done; a real failed run is missing | `captureRun` is still called by nothing but its test, so no failed run would be captured |
| #1081, #1095, #1096 | Only a route, bucket, keys or tokens are missing | There is also no deploy path for the ingest and release Workers |
| #1089 | A real export is missing | `master-register.md` also says that a very large register needs chunking, which is not implemented |
| #1090, #1166 | Nothing is missing except review | F5 is open. The page names it under "Known limits", not in the rows |

Its result "97 of 97 suites" was not repeated. Its sentence that the separate
session did not review the fixes is out of date with this section.

### Commands

The `intel-local-*` suites (backfill 30/30, backup 31/31, chain 12/12, collect
105/105, passages 79/79, register 66/66, release 52/52, sync 51/51) and these
passed on `dc87c777`: `ci-intel-emit` 102, `intel-admission` 112,
`intel-adversarial` 119, `intel-backfill` 129, `intel-backup` 122,
`intel-channel-store` 153, `intel-collector` 206, `intel-context` 169,
`intel-crosswalk` 151, `intel-d1-schema` 159, `intel-knowledge` 86,
`intel-pipeline` 201, `intel-quarantine` 237, `intel-r2-cas` 115,
`intel-redaction` 184, `intel-release-e2e` 50, `intel-release-manifest` 67,
`intel-release-worker` 54, `intel-reviewer-authz` 77, `intel-revocation` 98,
`intel-sync` 146, `process-docs` 15. On `b413c3c7`: `intel-revocation` 110,
`intel-sync` 146, `intel-release-e2e` 50, `intel-adversarial` 119,
`intel-local-sync` 51 and `intel-local-chain` 12. The probes were one-off scripts.
