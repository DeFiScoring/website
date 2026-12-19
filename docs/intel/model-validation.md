# Financial model validation and methodology versioning (INT-048)

Issue: DeFiScoring/website#1116. Internal engineering-intelligence pipeline only; never customer-facing.

This module records what a financial methodology version is, checks its evaluation data for leakage, measures drift, and builds a reproducible validation report. A qualification gate reads the report. It is the internal-intelligence side of validation. It does not replace the production registry, change control or the independent validation record, and it changes none of them.

| File | Role |
| --- | --- |
| `tools/intel/finance/methodology.js` | Content-addressed `MethodologyVersion` and `DatasetVersion` records, validation, diff, lineage and a create-only store |
| `tools/intel/finance/leakage.js` | Overlap between evaluation data and training, calibration or retrieval data, and evaluation answer keys found in corpora |
| `tools/intel/finance/drift.js` | Population and score drift (PSI and KS) between a reference window and a current window |
| `tools/intel/finance/validation-report.js` | `buildValidationReport`, `qualificationGate`, `promote` (a recommendation record only), the claim lint and the mirrored vocabularies |
| `tools/intel/contracts/model-validation.v1.json` | Schemas for the records, the report, the gate result, the recommendation and every enum |
| `test/intel-model-validation.mjs` | Unit, determinism, leakage, drift, gate, adversarial, mirror and end-to-end checks |
| `test/fixtures/intel-model-validation/` | Two **synthetic** candidates and their pinned hashes |

Run: `node --import ./test/lib/net-guard.mjs test/intel-model-validation.mjs` (offline; node built-ins plus the repository's existing `@noble/hashes` for the `worker/lib` cross-checks).

## Status: provisional interfaces

Three dependencies are not merged. Their outputs are accepted as injected, already-measured evidence records with a declared `kind`. Nothing in this module computes them:

| Evidence kind | Produced by | Provisional until |
| --- | --- | --- |
| `invariant_suite` | INT-046 financial invariants | DeFiScoring/website#1114 |
| `stress_benchmark` | INT-047 stress fixtures | DeFiScoring/website#1115 |
| `reference_comparison` | INT-043 financial math library | DeFiScoring/website#1111 |
| `release_signature` | signed releases and revocation | DeFiScoring/website#1086 |

No `tools/intel/lib/signature.js` exists on this base. The release signature is therefore defined here as an Ed25519 signature, verified with `node:crypto`, over the UTF-8 bytes `intel.validation-report-release/1\n<report_hash>`. The trusted keys and the revocation list are inputs. When #1086 lands, its key distribution and revocation feed should replace these inputs, and the record shape should be reconciled with it.

The gate policy is also an input. `PROVISIONAL_GATE_POLICY` requires the three finance kinds, reviewer independence `separate_person` or stronger, and a drift scan. It is a fixture default and not a decision. Who validates is still #527's decision (`worker/lib/model-validation.js` fails closed on that). With no policy, the gate refuses with `gate_policy_unset`.

## Interfaces

### Methodology versions (`methodology.js`)

- `createMethodologyVersion(input)` returns a deep-frozen record. Its `id` is `"sha256:" + SHA-256(canonicalJson(record without id))`. Datasets are sorted by name, so input order and key order do not change the id. Malformed input throws `MethodologyError("methodology_invalid")`.
- Fields: `schema`, `methodology_id` (slug), `semver`, `parent` (an id or null), `document_hash`, `parameters_hash`, `datasets[]`, `calibration`, `limitations[]` (required and non-empty), `created_at`, `author_role` (a role name, never a person).
- `DatasetVersion`: `name`, `content_hash`, `role` ∈ `train`, `calibration`, `validation`, `holdout`, `retrieval`; `as_of {start, end}`; `provenance {source, collected_by_role, collected_at}`; `rights {status ∈ cleared|pending|restricted|refused, ref}`. At least one `validation` or `holdout` dataset is required.
- `calibration`: `status` is `executed` (requires `measured`, `executed_at` and a declared calibration dataset), `proposed` (may not carry results) or `not_applicable` (requires a reason).
- `methodologyProblems(record)`, `verifyMethodology(record)`. The second recomputes the id; a record mutated after hashing gives `content_hash_mismatch`.
- `diffMethodology(a, b)` returns the semver bump, whether the parameters changed, field changes, datasets added/removed/changed, and limitations added/removed. For a direct child it also flags `semver_not_increased` and `parameters_changed_in_patch`.
- `lineage(store, id)` returns the parent chain. It flags `parent_missing`, `lineage_cycle`, `lineage_semver` and `lineage_family`.
- `memoryMethodologyStore()` is create-only. Re-putting identical content is a no-op. The same `methodology_id@semver` with different content is `immutable_conflict`. The same id with different content is `content_hash_mismatch`. A parent must already be stored. `put` never throws.
- `canonicalJson` mirrors `worker/lib/model-registry.js` `canonicalJson` by name and behaviour. `parameters_hash` is therefore `"sha256:" + paramsHash(parameters)`. The test checks both against the registry.

### Leakage (`leakage.js`)

`detectLeakage({ datasets, embargo_seconds, answer_keys, corpora, min_answer_chars })` compares each evaluation dataset (`validation`, `holdout`) with each source dataset (`train`, `calibration`, `retrieval`). `embargo_seconds` is required; no default is claimed.

| Code | Severity | Definition |
| --- | --- | --- |
| `dataset_duplicate` | critical | The evaluation and source datasets share a `content_hash` |
| `record_hash_overlap` | critical | The same record content hash appears in both |
| `record_key_overlap` | high | The same record key appears in both with different content |
| `window_overlap` | critical | The `as_of` windows intersect |
| `window_after_eval` | critical | The source window starts after the evaluation window ends |
| `window_embargo` | high | `source.end + embargo > eval.start`; the walk-forward rule in `scripts/validation/walk-forward.mjs` |
| `record_look_ahead` | high | A source record has `observed_at + embargo > eval.start` |
| `answer_key_in_corpus` | critical | An evaluation answer key, after normalisation, equals a corpus document or passage by SHA-256, or is contained in a document (answers of at least `min_answer_chars`, default 24) |
| `input_invalid` | critical | The input could not be checked. This is never a silent pass |

Normalisation applies Unicode NFKC and lower case, and turns every run of non-letter, non-digit characters into one space. Passages are split on blank lines and sentence ends. Findings are sorted by severity, code, evaluation and source. The scan carries a `leakage_hash`, and `verifyLeakage` recomputes it. **Any finding blocks the gate.**

### Drift (`drift.js`)

- `psi(reference, current, { bins = 10, edges, epsilon = 1e-4 })`. Interior cut points are reference quantiles, `cut_k = sorted_ref[ceil(k·n/B) − 1]` for k = 1..B−1, with duplicates removed; explicit ascending `edges` may replace them. A value goes in bin j, where j is the number of cut points strictly below it. Zero shares are replaced by `epsilon`. PSI = Σ (c − r) · ln(c / r).
- `ks(reference, current)` is the exact two-sample statistic `max |i·m − j·n| / (n·m)`, the same construction as `worker/lib/model-monitoring.js`. The numerator and denominator are kept.
- `driftScan({ reference, current, thresholds, bins, epsilon, min_samples })` computes indicators `score` and `feature:<key>`. Each has a PSI and a KS status from `model-monitoring` `INDICATOR_STATUS`: within limits, breached, limit not set, insufficient history.
- Thresholds are inputs. The defaults are `PENDING`, the same object as `model-monitoring`, so an unset limit is reported as limit not set and never as a pass. A limit needs `max` and a `source`.
- Values are rounded to 9 decimal places. The tests check hand-computed answers within a tolerance of 1e-9. The scan carries a `drift_hash`, and `verifyDrift` recomputes it.

### Report, gate and recommendation (`validation-report.js`)

- `buildValidationReport({ methodology, evidence, leakage, drift, admission, claims, now, synthetic })`. `now` is required and is the only time source. The report is deterministic: the same inputs give byte-identical `canonicalJson` and the same `report_hash`, which covers everything except `report_hash` and `release_signature`. Content problems are recorded and never thrown.
- Evidence items: `kind`, `ref`, `status` (`executed` or `proposed`), `statement`. An executed item needs `artifact_hash`, `measured {total, passed, failed}`, `executed_at` and `executor_role`. A proposed item may not carry results, an execution time or a review. A `review` holds `reviewer_role`, `independence`, `outcome` and `at`.
- `claims[]` are `{ text, evidence_refs }`. Every claim must cite executed evidence that has measured results.
- `lintClaims(texts)` refuses `REFUSED_WORDS` (from `model-monitoring`), `VALIDATION_REFUSED_PHRASES` (from `model-validation`), `BANNED_PHRASES` (from `walk-forward`), and the intel words "qualified", "qualifies", "predictive", "predictively" and "guaranteed". It reads limitations, evidence statements, review notes, claims and admission notes.
- `attachReleaseSignature(report, signature)`, `releaseSigningPayload(report)`, `verifyReport(report)`.
- `qualificationGate(report, { policy, trusted_keys, revocations })` returns `{ qualified, blockers }`. It fails closed.
- `promote(model, report, gateOptions)` returns a recommendation record: `open_change_control` with the next forward edge from `ALLOWED_EDGES`, or `refused` with blockers. It has **no side effects**: it writes, calls and transitions nothing.

### Gate blockers

A blocker is `code[:detail]`.

| Code | Meaning |
| --- | --- |
| `gate_policy_unset`, `gate_policy_invalid` | No policy, or a malformed policy |
| `report_invalid`, `report_hash_mismatch` | The input is not a report, or the report changed after hashing. Nothing else is evaluated |
| `methodology_invalid` | The methodology is malformed or does not match its id |
| `limitations_missing` | No methodology limitations |
| `rights_not_cleared` | A dataset's rights status is not `cleared` |
| `calibration_not_executed` | Calibration is only proposed |
| `leakage_not_assessed`, `leakage_record_tampered`, `leakage_detected` | Leakage was not scanned, the scan record changed, or the scan has a finding |
| `drift_not_assessed`, `drift_record_tampered`, `drift_invalid`, `drift_breached` | Drift was not scanned (when the policy requires it), the scan changed, the scan is invalid, or a measured limit is breached |
| `evidence_invalid` | A malformed evidence item |
| `evidence_missing` | A required kind is absent |
| `evidence_not_executed` | A required kind is only proposed |
| `evidence_failed` | Executed evidence measured failures, or its review failed |
| `evidence_unreviewed` | A required kind has no independent review |
| `independence_insufficient` | The review's independence is below the policy level (`INDEPENDENCE_LEVELS` order; a stronger level satisfies a weaker one) |
| `reviewer_not_independent` | The reviewer role is the author or the executor |
| `claim_refused` | The lint found refused wording |
| `claim_without_measured_evidence` | A claim cites nothing executed and measured |
| `admission_missing`, `admission_not_admitted`, `admission_reviewer_is_author`, `admission_independence_insufficient`, `admission_incomplete` | Independent knowledge admission: an `admitted` decision by a role other than the author, at the policy independence level, covering every `train`, `calibration` and `retrieval` dataset |
| `signature_missing`, `signature_invalid`, `signature_key_untrusted`, `signature_key_revoked`, `signature_revoked`, `report_revoked`, `signer_is_author` | The release signature is absent, malformed or does not verify, its key is not trusted, its key, signature or report is revoked, or the signer is the author |

Promotion blockers, added by `promote`:

| Code | Meaning |
| --- | --- |
| `model_invalid` | The model input could not be snapshotted |
| `model_state_unknown` | The state is not in `LIFECYCLE` |
| `state_not_promotable` | There is no forward edge (`active`, `retired`, `rolled_back`) |
| `model_report_mismatch` | The model's `parameters_hash` differs from the report's methodology |
| `synthetic_report_for_real_model` | A synthetic report was offered for a model not marked synthetic |

## How this maps to the registry and change control

| Here | Production (unchanged) |
| --- | --- |
| `LIFECYCLE`, `ALLOWED_EDGES` (mirror) | `worker/lib/model-registry.js` |
| `parameters_hash` = `"sha256:" + paramsHash` | `model-registry` `paramsHash` over `canonicalJson` |
| `INDEPENDENCE_LEVELS`, `REVIEW_OUTCOMES`, `REGISTRY_EVIDENCE_KINDS`, `VALIDATION_REFUSED_PHRASES` (mirror) | `worker/lib/model-validation.js` (#185, #526, #527) |
| `REFUSED_WORDS`, `PENDING`, `INDICATOR_STATUS` (mirror) | `worker/lib/model-monitoring.js` |
| `BANNED_PATTERNS` and the embargo rule (mirror) | `scripts/validation/walk-forward.mjs`, `scripts/validation/as-of-view.mjs` |
| `promote()` recommendation | change control #185: `worker/lib/model-change.js` `reviewChange` → shadow → canary → `promote`, see `docs/models/change-control.md` |

`tools/intel/` may not import production code (`tools/intel/isolation.mjs`), so the vocabularies are copied by name. `test/intel-model-validation.mjs` imports both copies and fails when they differ. A passing gate does not register or promote anything. It is evidence that a reviewer can attach when opening change control. The served model and the 2026.12 candidate are not touched.

## Provenance

- Every record carries a content hash: methodology `id`, dataset `content_hash`, evidence `artifact_hash`, `leakage_hash`, `drift_hash`, `report_hash` and `recommendation_hash`.
- Inputs are snapshotted once into frozen plain data. Getters, class instances, prototype keys (`__proto__`, `constructor`, `prototype`), non-finite numbers, sparse arrays, nesting deeper than 16 and inputs over the node limit are refused. Later mutation of the caller's objects cannot change a recorded hash.
- Roles are role names (`^[a-z][a-z0-9_]{0,47}$`), never people. Provenance text with an email address or link is refused.
- The modules read no clock, environment, filesystem or network, and use no randomness. `now` is passed in.

## Failure modes

| Failure | Behaviour |
| --- | --- |
| Malformed or hostile input | Recorded as problems, or `input_invalid` / `valid: false`. Each blocks the gate; none is a silent pass |
| A report, scan or methodology edited after hashing | `report_hash_mismatch`, `leakage_record_tampered`, `drift_record_tampered` or `content_hash_mismatch` |
| Evidence reported as executed without results | `evidence_invalid` (`executed_without_measurement`) |
| A proposed experiment presented with results | `evidence_invalid` (`proposed_with_results`) |
| Unset thresholds | Limit not set: recorded and never a pass. A breach needs a measured limit with a source |
| Missing policy, trust root or revocation feed | `gate_policy_unset` or `signature_key_untrusted`: fails closed |
| A dependency (#1111, #1114, #1115, #1086) changes its record shape | Interfaces here are provisional. The contract version bumps and the mirrors are updated |

## Independent tests

`test/intel-model-validation.mjs` contains:

- mirror checks that import `worker/lib/model-registry.js`, `model-validation.js`, `model-monitoring.js` and `scripts/validation/walk-forward.mjs` and compare every mirrored constant, plus `canonicalJson` and `paramsHash` byte for byte;
- hand-computed drift answers: PSI 0.274653072 for `[1,2,3,4]` against `[1,1,1,4]` with 2 bins; PSI 18.418838676 with epsilon-smoothed empty bins; KS 8/16; quantile edges 30, 50 and 80;
- leakage cases: exact duplicate dataset and record, same key with different content, window overlap, time inside the embargo, the embargo boundary itself, a record observed inside the embargo, a source after the evaluation window, an answer key in a retrieval corpus (passage hash and substring), and a clean case;
- one test per gate blocker, each changing exactly one thing from a passing variant and expecting exactly that blocker;
- adversarial input: a record mutated after hashing, caller mutation after creation, `__proto__`, `constructor` and `prototype` keys, NaN and Infinity, getters, class instances, 100,000-deep nesting, 300,000-element arrays and over-size sample arrays;
- reproducibility: report hashes for both fixtures are pinned in `test/fixtures/intel-model-validation/expected.json`;
- isolation: `importViolations` over `tools/intel/finance`, imports limited to `node:crypto` and sibling modules, and no clock, randomness, filesystem or network.

The end-to-end fixture is **synthetic**. Candidate B is refused on twelve blockers. Candidate A passes the provisional gate on synthetic evidence only. No real model, dataset or measurement is described, and no real model has passed this gate.

## Limitations

- Nothing here runs an experiment. Evidence is accepted as supplied, and its truth depends on the producer (#1111, #1114, #1115) and on the independent reviewer.
- The leakage scan sees only the record keys, content hashes and texts it is given. Near-duplicates that normalisation does not fold, such as paraphrases, numeric rounding or reordered fields, are not detected.
- PSI depends on the binning and on epsilon; both are recorded in the scan. KS is computed on raw values, and ties are handled by the exact construction.
- The signature trust root, key distribution and revocation feed are inputs until #1086.
- The gate policy is a provisional fixture default. The decision on who validates belongs to #527.
- The test is registered as deferred in `test/manifest.json`. `test/run.mjs` is unchanged.
