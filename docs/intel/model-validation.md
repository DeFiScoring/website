# Financial model validation and methodology versioning (INT-048)

Issue: DeFiScoring/website#1116. Internal engineering-intelligence pipeline only; never customer-facing.

This module records what a financial methodology version is, checks its evaluation data for leakage, measures drift, and builds a reproducible validation report. A qualification gate reads the report. It is the internal-intelligence side of validation. It does not replace the production registry, change control or the independent validation record, and it changes none of them.

| File | Role |
| --- | --- |
| `tools/intel/finance/methodology.js` | Content-addressed `MethodologyVersion` and `DatasetVersion` records, the declared `validation_inputs`, validation, diff, lineage and a create-only store |
| `tools/intel/finance/leakage.js` | Overlap between evaluation data and training, calibration or retrieval data, and evaluation answer keys found in corpora |
| `tools/intel/finance/drift.js` | Population and score drift (PSI and KS) between a reference window and a current window |
| `tools/intel/finance/validation-report.js` | `buildValidationReport`, `qualificationGate`, `promote` (a recommendation record only), the wording lint and the mirrored vocabularies |
| `tools/intel/contracts/model-validation.v1.json` | Schemas for the records, the report, the gate result, the recommendation, every enum, the field allowlists and the lint vocabulary |
| `test/intel-model-validation.mjs` | Unit, determinism, leakage, drift, gate, adversarial, mirror, review-regression and end-to-end checks |
| `test/fixtures/intel-model-validation/` | Two **synthetic** candidates and their pinned hashes |

Run: `node --import ./test/lib/net-guard.mjs test/intel-model-validation.mjs` (offline; node built-ins plus the repository's existing `@noble/hashes` for the `worker/lib` cross-checks).

## Where evidence comes from

This module measures nothing. Each finance evidence kind records the output of one module:

| Evidence kind | Measured by |
| --- | --- |
| `invariant_suite` | INT-046, `invariants.js` `runInvariants` |
| `stress_benchmark` | INT-047, `stress-scenarios.js` `checkScenario`, one result for each case |
| `reference_comparison` | INT-044, `finmath-vectors.mjs` `compareFinmath`: finmath against the exact references |

`evidenceFromRun` turns such an output into an evidence record. It counts the results, and a check that is missing from the run counts as skipped. `artifact_hash` is the digest of the whole output. The record has no review, so the gate refuses it (`evidence_unreviewed`) until a person has reviewed it. The gate cannot tell whether a recorded run took place; that is the reviewer's work.

`tools/intel/lib/signature.js` (#1086) verifies signed requests, and `signed-envelope.mjs` verifies release manifests and revocation notices. There is no payload type for a validation report in either. The release signature is defined here as an Ed25519 signature, verified with `node:crypto`, over the UTF-8 bytes `intel.validation-report-release/1\n<report_hash>`. The trusted keys and the revocation list are inputs. When a release trust root exists, its key distribution and revocation feed should replace these inputs, and the record shape should be reconciled with it.

## Trust model

The gate trusts nothing stored in the report except its inputs, and trusts the caller for policy, keys and revocations:

- **Report.** The report carries its raw inputs (`inputs`: methodology, evidence, leakage scan, drift scan, admission, claims). The gate snapshots the report once (no getter or Proxy trap is read twice). It checks `report_hash` over the snapshot, rebuilds the report from `inputs`, and refuses with `report_invalid` unless the rebuilt `report_hash` equals the stored one. It then evaluates only the rebuilt snapshot, so stored derived fields (`problems`, `lint`, summaries) are never trusted. A producer who rewrites a derived field and re-hashes gets `report_invalid`.
- **Scans.** The leakage and drift scans are bound to the methodology's declared `validation_inputs`: a narrower, empty or substituted scan gives `leakage_scan_unbound` or `drift_scan_unbound`.
- **Policy.** The policy is an input supplied by the caller, snapshotted once. The gate result and the recommendation carry `policy_hash`: SHA-256 of the canonical JSON of the policy without `policy_id`. `PINNED_POLICY_HASHES` pins known ids to their hash, so a policy reusing a pinned id with other content gives `policy_id_mismatch`. A caller can still supply a weaker policy under a new id; that gate result then carries a different `policy_hash`. **Whoever consumes a gate result must check `policy_hash` against a policy they trust.**
- **Evidence.** Executed evidence names the methodology version it measured (`subject`). Results for one version do not count for another. No date may lie after the report, evidence may not predate the methodology or the collection of its datasets, a dataset may not be collected before its window ends, a calibration may not run before its data window ends, an admission may not predate the data it covers, and a signature may not predate the report.
- **Keys and revocations.** Supplied by the caller and snapshotted once. Each trusted key has a `role`, and the signature's `signer_role` must equal it.

`PROVISIONAL_GATE_POLICY` (`intel-finance-provisional-2`) requires the three finance kinds, reviewer independence `separate_person` or stronger, a drift scan, a record-level leakage scan, and declared answer keys and corpora. It is a fixture default and not a decision. Who validates is still #527's decision (`worker/lib/model-validation.js` fails closed on that). With no policy, the gate refuses with `gate_policy_unset`.

## Interfaces

### Methodology versions (`methodology.js`)

- `createMethodologyVersion(input)` returns a deep-frozen record. Its `id` is `"sha256:" + SHA-256(canonicalJson(record without id))`. Datasets are sorted by name, so input order and key order do not change the id. Malformed input throws `MethodologyError("methodology_invalid")`.
- Fields (an allowlist, `FIELDS`; any other field is `unknown_field`): `schema`, `methodology_id` (slug), `semver`, `parent` (an id or null), `document_hash`, `parameters_hash`, `datasets[]`, `calibration`, `limitations[]` (required and non-empty), `created_at`, `author_role` (a role name, never a person), `validation_inputs`.
- `DatasetVersion`: `name`, `content_hash`, `role` ∈ `train`, `calibration`, `validation`, `holdout`, `retrieval`; `as_of {start, end}`; `provenance {source, collected_by_role, collected_at}`; `rights {status ∈ cleared|pending|restricted|refused, ref}`. At least one `validation` or `holdout` dataset is required.
- `validation_inputs` declares what the scans must cover: `embargo_seconds` (the minimum embargo), `answer_keys` (`leakage.answerKeysHash(...)` or `"none"`), `corpora` (`leakage.corporaHash(...)` or `"none"`), `drift_indicators` (`score`, `feature:<key>`) and `drift_min_samples`.
- `calibration`: `status` is `executed` (requires `measured` with at least one finite number, `executed_at` and a declared calibration dataset), `proposed` (may not carry results) or `not_applicable` (requires a reason).
- Timestamps are checked with `isIsoTime`: the ISO pattern plus a round trip through `Date`. `24:00:01`, month 13 and 30 February are refused, not rolled over.
- `methodologyProblems(record)`, `verifyMethodology(record)`. The second recomputes the id; a record mutated after hashing gives `content_hash_mismatch`.
- `diffMethodology(a, b)` returns the semver bump, whether the parameters changed, field changes (including `validation_inputs`), datasets added/removed/changed, and limitations added/removed. For a direct child it also flags `semver_not_increased` and `parameters_changed_in_patch`.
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
| `window_overlap` | critical | The `as_of` windows intersect; touching end points count |
| `window_after_eval` | critical | The source window starts after the evaluation window ends |
| `window_embargo` | high | `source.end + embargo > eval.start`; the walk-forward rule in `scripts/validation/walk-forward.mjs` |
| `record_look_ahead` | high | A source record has `observed_at + embargo > eval.start`, or `observed_at` at or after `eval.start` |
| `record_outside_window` | high | An evaluation record has `observed_at` outside its own dataset's `as_of` window. The window checks rest on that window, so a wrong one would hide an overlap |
| `answer_key_in_corpus` | critical | An evaluation answer key is found in a corpus (see matching) |
| `input_invalid` | critical | The input could not be checked, including any timestamp that fails `isIsoTime` and any record field other than `key`, `content_hash` and `observed_at` |

Normalisation (`normaliseText`): remove format and default-ignorable characters (zero-width spaces and joiners, soft hyphens, bidi marks, variation selectors, the grapheme joiner, Hangul fillers), apply NFKC and lower case, fold `CONFUSABLES` (Cyrillic and Greek letters that look like Latin ones, and dotless i), remove combining marks and accents, then turn every run of non-letter, non-digit characters into one space.

Matching: an answer of at least `min_answer_chars` (default 24) normalised characters matches when it is a substring of the whole normalised document, so it is found across passage breaks. A shorter answer matches when it occurs at word boundaries anywhere in the normalised document, sentence and passage breaks included. Short answers can match unrelated text; such a false positive blocks the gate.

The scan records what it checked in `inputs`: each dataset's name, role, content hash, window, record count, number of records without `observed_at`, and record hash (over key, content hash and time); the answer-key count and `answer_keys_hash`; the corpus count and `corpora_hash`; and `min_answer_chars`. Findings are sorted by severity, code, evaluation and source. The scan carries a `leakage_hash`, and `verifyLeakage` recomputes it. **Any finding blocks the gate.**

### Drift (`drift.js`)

- `psi(reference, current, { bins = 10, edges, epsilon = 1e-4 })`. Interior cut points are reference quantiles, `cut_k = sorted_ref[ceil(k·n/B) − 1]` for k = 1..B−1, with duplicates removed; explicit ascending `edges` may replace them. A value goes in bin j, where j is the number of cut points strictly below it. Zero shares are replaced by `epsilon`. PSI = Σ (c − r) · ln(c / r). Each bin reports `upper`, `ref_count`, `cur_count` and `term`.
- `ks(reference, current)` is the exact two-sample statistic `max |i·m − j·n| / (n·m)`, the same construction as `worker/lib/model-monitoring.js`. The numerator and denominator are kept.
- `driftScan({ reference, current, thresholds, bins, epsilon, min_samples })` computes indicators `score` and `feature:<key>`. Each has a PSI and a KS status from `model-monitoring` `INDICATOR_STATUS`: within limits, breached (value strictly greater than `max`), limit not set, insufficient history (fewer than `min_samples` on a side). Windows are optional `{start, end}` round-trip timestamps.
- Thresholds are inputs. A limit is exactly `PENDING` (the same object as `model-monitoring`, compared by content) or exactly `{ max, source }`; anything else, such as a limit that also carries `pending` or `value` markers, makes the scan invalid (`threshold_invalid`). `per_indicator` limits replace the global limit for one statistic of one indicator and are validated the same way. `thresholds: null` gives `valid: false`; the function does not throw on malformed input.
- Values are rounded to 9 decimal places. The tests check hand-computed answers within a tolerance of 1e-9. The scan carries a `drift_hash`, and `verifyDrift` recomputes it.

### Report, gate and recommendation (`validation-report.js`)

- `buildValidationReport({ methodology, evidence, leakage, drift, admission, claims, now, synthetic })`. `now` is required, must pass `isIsoTime`, and is the only time source. The report stores its inputs (snapshotted; evidence and claims sorted, with a canonical-JSON tiebreak) and the findings derived from them. The same inputs give byte-identical `canonicalJson` and the same `report_hash`, which covers everything except `report_hash` and `release_signature`. Content problems are recorded and never thrown.
- Evidence items (allowlist: `kind`, `ref`, `status`, `statement`, `subject`, `artifact_hash`, `measured`, `executed_at`, `executor_role`, `review`). An executed item needs `subject` (the `id` of the methodology version it measured; another id is `subject_mismatch`), `artifact_hash`, `measured {total, passed, failed, skipped?, metrics?}` with `passed + failed + skipped = total` and `total > 0`, `executed_at` and `executor_role`. A proposed item may not carry results, an execution time, an artifact hash or a review. A `review` holds `reviewer_role`, `independence`, `outcome`, `at` (not before `executed_at`), and optional `ref` and `notes`. Duplicate `ref`s are `ref_duplicated`. An item executed or reviewed after `now`, or executed before the methodology's `created_at`, is a problem.
- Admission (allowlist: `decision`, `reviewer_role`, `independence`, `at`, `ref`, `covers`, `notes`); `at` and `ref` are required.
- `claims[]` are `{ text, evidence_refs }`. Every claim must cite executed evidence that has measured results.
- Wording lint (`lintText`, `lintClaims`, `lintAll`): every string in the report inputs is linted, including object keys. Refused: `REFUSED_WORDS` (from `model-monitoring`), `VALIDATION_REFUSED_PHRASES` (from `model-validation`), `BANNED_PHRASES` (from `walk-forward`), `INTEL_REFUSED_WORDS` (qualified, qualifies, qualify, predictive, predictively, guaranteed, certifiable, production, production-ready, validated, approved, ready), `INTEL_REFUSED_PHRASES` and a small `NON_ENGLISH_REFUSED_WORDS` set. Text is folded first: format, default-ignorable and uncomposed combining characters removed, NFKC, lower case, confusables folded, `i/l/1/|/!` and `0/o` read alike, spaced-out single letters joined (`Q U A L I F I E D`), and accented letters also read without the accent. In `methodology.limitations` only, a hit preceded by a negation cue (`NEGATION_CUES`) in the same clause is allowed ("not qualified", "no compliance review", "does not predict", "nothing here is guaranteed"); the same text anywhere else is refused.
- `attachReleaseSignature(report, signature)`, `releaseSigningPayload(report)`, `verifyReport(report)`, `decodeSignature(s)`, `keyFingerprint(publicKey)`, `policyHash(policy)`.
- `qualificationGate(report, { policy, trusted_keys, revocations })` returns `{ qualified, blockers, report_hash, policy_id, policy_hash }`. It snapshots every argument once and does not throw. `revocations` is required: `{}` states that nothing is revoked, and a missing feed is `revocations_invalid`.
- `promote(model, report, gateOptions)` returns a recommendation record: `open_change_control` with the next forward edge from `ALLOWED_EDGES` (`draft>shadow`, `shadow>canary` or `canary>active`), or `refused` with blockers. It names the `policy_hash` the gate ran under. It has **no side effects**: it writes, calls and transitions nothing; the edge is a suggestion for change control (#185) to act on or not.

### Gate rules and blockers

A blocker is `code[:detail]`. The gate requires, under the given policy:

- the report intact and self-consistent; the methodology valid, with limitations, cleared rights and executed (or not applicable) calibration;
- a leakage scan with no findings, bound to `validation_inputs`;
- when the policy requires drift, a drift scan bound to `validation_inputs` in which every indicator has a measured limit, enough history and no breach;
- for each required evidence kind, at least one executed item with **every check passed** (`failed = 0` and `skipped = 0`, so `passed = total`), reviewed at or above the policy independence by a role that is neither the author nor the executor; any executed item that failed or was incomplete also blocks;
- claims backed by executed, measured evidence, and no refused wording anywhere in the inputs;
- independent knowledge admission covering every source dataset;
- a release signature that verifies under a trusted key whose role equals `signer_role`, is not revoked, and whose signer is not the author, an executor, a reviewer or the admission reviewer.

| Code | Meaning |
| --- | --- |
| `gate_policy_unset`, `gate_policy_invalid` | No policy, or a malformed policy (unknown field, getter, wrong type) |
| `policy_id_mismatch` | A pinned `policy_id` with content that does not hash to its pin |
| `report_invalid`, `report_hash_mismatch` | The input is not a well-formed report, its derived fields do not match a rebuild from its inputs, or it changed after hashing. Nothing else is evaluated |
| `methodology_invalid` | The methodology is malformed or does not match its id |
| `limitations_missing` | No methodology limitations |
| `rights_not_cleared` | A dataset's rights status is not `cleared` |
| `calibration_not_executed` | Calibration is only proposed |
| `leakage_not_assessed`, `leakage_record_tampered`, `leakage_detected` | Leakage was not scanned, the scan record changed, or the scan has a finding |
| `leakage_scan_unbound` | The scan is malformed or its `clean` flag contradicts its findings; or it does not cover the declared datasets (name, role, content hash, window), records, embargo, answer keys or corpora; or a record has no `observed_at` (`records_untimed`), so look-ahead cannot be tested on it; `"none"` is accepted only where the policy allows it |
| `drift_not_assessed`, `drift_record_tampered`, `drift_invalid` | Drift was not scanned (when required), the scan changed, or the scan is invalid: malformed, with a value that does not follow from its stored counts, or with a status that does not follow from its value, limit and sample sizes |
| `drift_scan_unbound` | The scan misses a declared indicator or uses a lower `min_samples` than declared, or uses an `epsilon` above the default (a large epsilon makes PSI near 0 whatever the drift) |
| `drift_breached`, `drift_limit_not_set`, `drift_insufficient_history` | A measured limit is breached; or, when drift is required, a limit is still pending or a side has too few samples |
| `evidence_invalid` | A malformed evidence item (including unknown fields and duplicate refs), evidence that measured another methodology version, or evidence with contradictory dates |
| `evidence_missing` | A required kind is absent |
| `evidence_not_executed` | A required kind is only proposed |
| `evidence_failed` | Executed evidence measured failures, or its review failed |
| `evidence_incomplete` | Executed evidence skipped checks |
| `evidence_unreviewed` | A required kind has no review |
| `independence_insufficient` | The review's independence is below the policy level (`INDEPENDENCE_LEVELS` order; a stronger level satisfies a weaker one) |
| `reviewer_not_independent` | The reviewer role is the author or the executor |
| `claim_invalid` | A claim with unknown fields, no text or malformed refs |
| `claim_refused` | The lint found refused wording |
| `claim_without_measured_evidence` | A claim cites nothing executed and measured |
| `admission_missing`, `admission_invalid`, `admission_not_admitted`, `admission_reviewer_is_author`, `admission_independence_insufficient`, `admission_incomplete` | Independent knowledge admission: a well-formed `admitted` decision by a role other than the author, at the policy independence level, covering every `train`, `calibration` and `retrieval` dataset |
| `signature_missing`, `signature_invalid`, `signature_key_untrusted`, `signer_role_mismatch` | The release signature is absent, malformed, not canonical base64 of 64 bytes, or does not verify; its key is not trusted; or its role is not the key's role |
| `signature_predates_report` | `signed_at` is before the report's `generated_at` |
| `signature_key_revoked`, `signature_revoked`, `report_revoked`, `revocations_invalid` | The key (by id or by SPKI fingerprint, whatever id it is listed under), the signature (compared on decoded bytes) or the report is revoked; or the revocation list is malformed (fails closed) |
| `signer_is_author`, `signer_not_independent` | The signer is the author, or an executor, reviewer or admission reviewer |

Promotion blockers, added by `promote`:

| Code | Meaning |
| --- | --- |
| `model_invalid` | The model input could not be snapshotted, or it has no version id (`<slug>@<version>`) |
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

- Every record carries a content hash: methodology `id`, dataset `content_hash`, evidence `artifact_hash`, `leakage_hash`, `drift_hash`, `report_hash`, `policy_hash` and `recommendation_hash`.
- Inputs are snapshotted once into frozen plain data. Getters, class instances, prototype keys (`__proto__`, `constructor`, `prototype`), non-finite numbers, sparse arrays, nesting deeper than 16 and inputs over the node limit are refused. Later mutation of the caller's objects cannot change a recorded hash.
- Roles are role names (`^[a-z][a-z0-9_]{0,47}$`), never people. Provenance text with an email address or link is refused. Roles are self-declared labels: nothing here authenticates who held a role.
- The modules read no clock, environment, filesystem or network, and use no randomness. `now` is passed in.

## Failure modes

| Failure | Behaviour |
| --- | --- |
| Malformed or hostile input | Recorded as problems, `input_invalid` or `valid: false`; each blocks the gate. The gate and the scans do not throw on malformed input; `createMethodologyVersion` and `buildValidationReport` throw on unrepresentable input |
| Impossible timestamp | Refused by `isIsoTime` wherever a timestamp is read |
| A report, scan or methodology edited after hashing | `report_hash_mismatch`, `report_invalid`, `leakage_record_tampered`, `drift_record_tampered` or `content_hash_mismatch` |
| A narrower or substituted scan | `leakage_scan_unbound` or `drift_scan_unbound` |
| Evidence reported as executed without complete results | `evidence_invalid` (`executed_without_measurement`, `measured_counts_inconsistent`), `evidence_failed` or `evidence_incomplete` |
| A proposed experiment presented with results | `evidence_invalid` (`proposed_with_results`) |
| Unset thresholds | Recorded as limit not set; blocks when drift is required |
| Missing policy, trust root or revocation feed | `gate_policy_unset`, `signature_key_untrusted` or `revocations_invalid` |
| A caller supplies a weak policy under a new id | Not detected by the gate; visible as a different `policy_hash` (see trust model) |
| A finance module changes its output | `evidenceFromRun` throws when it cannot count the results; the suite runs it on the real modules |

## Independent tests

`test/intel-model-validation.mjs` contains:

- mirror checks that import `worker/lib/model-registry.js`, `model-validation.js`, `model-monitoring.js` and `scripts/validation/walk-forward.mjs` and compare every mirrored constant, plus `canonicalJson` and `paramsHash` byte for byte;
- hand-computed drift answers: PSI 0.274653072 for `[1,2,3,4]` against `[1,1,1,4]` with 2 bins; PSI 18.418838676 with epsilon-smoothed empty bins; KS 8/16; quantile edges 30, 50 and 80; a value equal to its limit is within limits; `n = min_samples` is enough;
- leakage cases: exact duplicate dataset and record, same key with different content, window overlap including touching windows, time inside the embargo, the embargo boundary itself, a record observed inside the embargo, a source after the evaluation window, answer keys in corpora (substring, short answers at word boundaries, zero-width characters, soft hyphens, Cyrillic and Greek homoglyphs, fullwidth digits, split passages), impossible timestamps, and a clean case;
- one test per gate blocker, each changing one thing from a passing variant and expecting exactly that blocker;
- a regression test for each finding of the independent review of the first commit: unbound scans, pending and thin drift, executed-with-nothing-passed evidence, impossible timestamps, getter and reused-id policies, a Proxy report, forged derived fields and odd shapes, re-encoded signatures and revocations, key fingerprints, answer-key evasion, threshold merging, lint evasion and negation, signer roles, and hash-order ties;
- a regression test for each finding of the second independent check (V1–V7): evidence reused from another version, contradictory dates, an epsilon that hides drift, re-hashed scans with contradictory or malformed content, evaluation records outside their window, answers hidden by sentence ends or invisible and combining characters, a missing revocation feed, throwing options, and a model with no version id;
- adversarial input: a record mutated after hashing, caller mutation after creation, `__proto__`, `constructor` and `prototype` keys, NaN and Infinity, getters, class instances, 100,000-deep nesting, 300,000-element arrays and over-size sample arrays;
- reproducibility: report hashes for both fixtures are pinned in `test/fixtures/intel-model-validation/expected.json`;
- isolation: `importViolations` over `tools/intel/finance`, imports limited to `node:crypto` and sibling modules, and no clock, randomness, filesystem or network.

The end-to-end fixture is **synthetic**. Candidate B is refused on thirteen blockers. Candidate A passes the provisional gate on synthetic evidence only. No real model, dataset or measurement is described, and no real model has passed this gate.

## Limitations

- Nothing here runs an experiment. Evidence is accepted as supplied, and its truth depends on the producer and on the independent reviewer.
- The leakage scan sees only the record keys, content hashes and texts it is given. It cannot check that the records it was given are all the records of a dataset (`content_hash` is not recomputed from records); the gate only requires at least one record per dataset. Paraphrase, translation, numbers written differently (82.5, 82,5, eighty-two point five), confusables outside the documented set, answers split by inserted words and reordered fields are not detected.
- Drift samples are not bound to dataset content hashes, and neither the limits nor the bin count is bound to the methodology or the policy. The gate binds only the indicator names, `min_samples` and the largest `epsilon`. A reviewer must judge whether a limit is meaningful. Counts that were all changed together and still agree are not found out without the samples.
- Dates are self-declared. The gate refuses dates that contradict each other; it cannot tell whether a consistent date is true.
- `promote` binds the model to the report by `parameters_hash`. The model's `version_id` is checked for shape only.
- The lint is a word and phrase list. It covers English and a few words in German, French, Spanish and Italian; other languages, paraphrase ("can be relied on for lending") and euphemism are not detected. Negation is recognised only as a cue word earlier in the same clause, and only in methodology limitations.
- PSI depends on the binning and on epsilon; both are recorded in the scan. KS is computed on raw values, and ties are handled by the exact construction.
- The signature trust root, key distribution and revocation feed are inputs. No release trust root exists. Roles are not authenticated.
- The gate policy is caller-supplied (see trust model). The provisional policy is a fixture default; the decision on who validates belongs to #527.
- The test is registered as deferred in `test/manifest.json`. `test/run.mjs` is unchanged.
