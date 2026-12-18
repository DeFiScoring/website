# Residual verification: 20 tasks across #222, #234, #746, #750–#752, #797–#807 and #867–#873 (S03, 2026-12-16)

## Scope and method

- **Baseline:** `main` @ `580e24bb`, plus the open PRs named in the table.
- **Fixtures:** frozen only.
  - `assets/fixtures/research`
  - `validation/fixtures/history-selectors/case-0955.json`
  - the synthetic records in `test/residual-verification.mjs`
  - a local SQLite database built from all 37 shipped migrations
- **Isolation:** no network, D1 or provider calls. The suite runs under `DEFI_NET_GUARD=enforce`.
- **Permission boundaries:** each verified boundary has a refusal case, covering:
  - signed out
  - owner versus reviewer
  - out-of-scope reviewer
  - revoked session
  - final authority versus panel reviewer
  - another case's approval

**Result key:**
- **Verified:** holds on `main`, with a passing check.
- **Fixed + verified:** a gap found and fixed on #919, with a check that fails on `main`'s module.
- **Partial:** part holds; the rest is named.
- **Not met:** the behaviour does not exist or fails.

## Results

| # | Task | Result | Evidence | Remaining step, owner |
|---|---|---|---|---|
| 1 | #222 export refers to one immutable published snapshot | **Verified (fixtures); partial (live)** | All 44 fixture exports name exactly one snapshot and model, the one requested. No value is observed after its as-of. Re-export is byte-identical. A past as-of exports the snapshot current then, marked superseded. `risk_snapshots` and `risk_snapshot_items` refuse UPDATE and DELETE (migration 0021). The live route is only in draft #934 (`v1-evidence` 116/116 at `d0dec90a`). It verifies snapshot integrity and returns `content_hash` in the body. | The exported JSON and CSV files carry `snapshot_id` but not the snapshot `content_hash`, so a downloaded file cannot be matched to the immutable snapshot offline. Add it to the export snapshot block and CSV snapshot rows. Owner: #934 author (S11R). |
| 2 | JSON and CSV name the same snapshot and cutoff | **Verified** | For every fixture export, the CSV `snapshot_id` column holds one value equal to the JSON's, and the CSV `snapshot,as_of` row equals the JSON `snapshot.as_of`. #934 checks the same for endpoint, JSON and CSV. | None, beyond task 1's hash. |
| 3 | #234 hash changes when any included source changes | **Verified** | Changing any of the 26 leaves of a frozen record's snapshot and inputs changes `content_hash`, and so does a changed `source` on one row. Report id and owner are not content. `verifyRegeneration` names the changed path (`/holdings/rows/1/source`). | None. |
| 4 | Regenerated reports fail clearly on incomplete stored inputs | **Fixed + verified** | **On `main`:** `regenerateReport` checked only `snapshot_ids` retention. A stored record missing `registry_version` regenerated with 200, one with no `inputs` threw an uncaught `TypeError`, and a lookthrough's `price_snapshot_id` was never retention-checked. **Now:** `missingStoredInputs()` gives `409 inputs_incomplete` with `missing[]` before rendering. A non-retained `price_snapshot_id` gives `409 inputs_not_retained`. A renderer failure or empty result gives `422 regeneration_failed`, recorded in the history. Session and scope are checked first: owner and out-of-scope reviewer get 404, a revoked session gets 401, and none learns the missing inputs. | Route wiring is with #234's handler owner. |
| 5 | #746 separates observed from later-restated history | **Verified** | `as_operated` keeps 100 and `restated` shows 92 for the same 09:55 state. The histories are labelled and hashed apart. `history-selectors` passes 38/38. | None. |
| 6 | A correction preserves the original observation and provenance | **Verified** | Restating does not mutate any receipt. The restated row's `restates` resolves to the original, with value, digest, collector, manifest, rights reference, acquisition and admission intact. The correction is a separate receipt naming the original and a permitted reason. As-operated never shows the correction. | None. |
| 7 | #750 classifies without erasing blind judgments | **Verified** | Before both judgments are in, only commitments are visible, with no judgment and no challenger source. A sealed judgment cannot be overwritten. After disagreement and independent adjudication, the comparison carries both original judgments unchanged, and the commitments still match. | A panel invalidated by new evidence cannot take fresh assessments (`already_sealed`), so re-review needs a new panel. Note for S10/S14. |
| 8 | #750 approval bound to one publication version | **Fixed + verified** | **On `main`:** `buildNotice` took `version` as a free string and never checked an approval. **Now:** with the case's panel it requires `approved` or `adjudicated`, the same case, and `version_digest` equal to the approved artifact digest. A pending panel, a stale approval after an edit, another case's approval, or another version is refused. The notice records the approval, and a notice without a panel records `approval: null`. Only the final authority can issue it. | Callers must pass the panel. Owner: S10/S14 (#750). |
| 9 | #751 revoked links blocked after replay | **Not met** | Nothing on `main` implements consent revocation for queued jobs, replay disposition or restricted-profile exclusion. No PR exists; #940's verification also records #751 as not built. The SIWE link nonce is single-use, but that covers the link request, not job replay. | Build #751: a durable revocation record checked by every job and read. Owner: S10/S14. |
| 10 | #751 revoked links blocked after restore | **Not met (reproduced)** | `scripts/verification/revocation-restore-probe.mjs` applies all 37 migrations, links a wallet with a session, backs up, then unlinks. Unlink is a `DELETE` plus a session trigger. Restoring the backup brings back **both the link and the session**, and no revocation record exists outside the deleted rows. The probe exits 1, and exits 0 once the gap is closed. | Same as task 9. A revocation ledger outside the restorable rows, checked on read. |
| 11 | #752 challenger identity hidden during blind review | **Partial** | **Library:** commitments, comparison and adjudication never carry the case's challenger source (checked). **Intake:** `stewardQueue` leaves out reporter contact but shows `reporter_kind` (for example `self-declared-issuer`) and free-text `note` during review. **Missing:** no private challenge flow or blind-review UI exists on `main` (#940 also records #752 as blocked on #751). | Hide `reporter_kind` and `note` from assigned reviewers until the result is revealed, and build the #752 journey. Owner: S10/S14. |
| 12 | Corrected report links to the challenged version and decision | **Fixed + verified (library)** | **On `main`:** the `corrected` banner carried only kind, time and changelog URL. **Now:** it names `challenged_snapshot_id`, plus `replacement_snapshot_id`, `case_id` and `decision_ref` from the change entry. A correction made before the report was created does not mark it. Golden payloads are updated. | Whoever writes `changes[]` must fill the case and decision fields. Owner: #234 and #750 store owners. |
| 13 | #797 tenant scope on ratings, evidence, stress reads | **Not met** | No tenant or book concept in `worker/handlers/v1/*` or `api_keys`. No PR exists. | Build #797. Owner: S15. |
| 14 | #798 sandbox keys cannot reach production data | **Not met** | `api_keys` has no mode or scope column, and no sandbox environment or data exists. No PR exists. | Build #798. Owner: S15. |
| 15 | #799 batch bounds and per-item outcomes | **Not met** | No batch endpoint. No PR exists. | Build #799. Owner: S15. |
| 16 | #800 per-book consent and revocation on every MCP read | **Not met** | No MCP Worker. No PR exists. | Build #800. Owner: S15. |
| 17 | #806 citations resolve to evidence the user may see | **Not met** | No research assistant. No PR exists. | Build #806. Owner: S14. |
| 18 | #807 version identity across recovery and distribution | **Not met** | Depends on #797–#800. #940's restore fencing (#755) does not cover distribution channels. | Build #807 after #797–#800. Owner: S14. |
| 19 | #870 portable snapshot verifiable offline | **Not met** | No portable export. No PR exists. | Build #870. Owner: unassigned (proposed S15). |
| 20 | #871–#873 use the same frozen evidence and record unresolved launch gates | **Partial** | **#871:** draft #907 uses one frozen fixture, `test/fixtures/pro-acceptance/two-wallet.json`, whose digest is checked first (`pro-acceptance` passes at `pr907`), and records AC1–AC4 met and AC5 owner/design. **#872 and #873:** no evidence exists, so they cannot share #871's fixture. **Launch gates:** unresolved gates are recorded in #898 (`09-decision-packets.md`, owner item O12), but its #871 table predates #907 and still reads "not built". | Bind #872 and #873 rehearsals to the #907 fixture digest once #800/#870 exist. Refresh #898's §9.4 from #907. Owner signs O12. |

## Changes on #919

- `worker/lib/report-record.js` adds `missingStoredInputs`. Retention now covers `price_snapshot_id`, and the banner links the challenged version and decision.
- `worker/lib/reviewer-api.js`: `regenerateReport` refuses incomplete inputs and handles renderer failures.
- `worker/lib/correction-cases.js`: `buildNotice` binds an approval to one version digest.
- `test/residual-verification.mjs` is new, with 39 checks, and is registered in `test/run.mjs`, `test/manifest.json` and `docs/contract-index.json`.
- `scripts/verification/revocation-restore-probe.mjs` is new; it is the #751 restore probe.
- Updated for the new fields: `test/fixtures/reviewer-api/payloads.golden.json`, `docs/data-contracts/report-record.md` and `docs/data-contracts/correction-cases.md`.

On `main`'s modules, the new suite fails at task 4 (a 200 regeneration without `registry_version`), then crashes on a record with no inputs.
