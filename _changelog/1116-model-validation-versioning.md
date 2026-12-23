## Unreleased — Internal intelligence: financial model validation and methodology versioning (#1116)

- `tools/intel/finance/methodology.js` records content-addressed methodology versions. Each names its parameter hash, its datasets (with role, `as_of` window, provenance and rights status), its calibration and at least one limitation. It also gives a version diff, a lineage chain and a create-only store that refuses the same id or version label with different content.
- `tools/intel/finance/leakage.js` finds overlap between holdout or validation data and training, calibration or retrieval data: by content hash, by record key, and by time window with an embargo. It also finds evaluation answer keys in retrieval or training corpora. Any finding blocks the gate.
- `tools/intel/finance/drift.js` computes PSI (reference-quantile bins) and the exact KS statistic. Thresholds are inputs and default to pending.
- `tools/intel/finance/validation-report.js` builds a reproducible report with a `report_hash`. Its qualification gate requires no leakage; executed and independently reviewed evidence of each required kind; limitations; cleared rights; independent knowledge admission; and an Ed25519 release signature that is not revoked. `promote()` returns a recommendation record only, with no side effects.
- The `invariant_suite`, `stress_benchmark` and `reference_comparison` evidence kinds and the release signature are provisional until #1114, #1115, #1111 and #1086.
- Vocabularies mirror `worker/lib/model-registry.js`, `model-validation.js`, `model-monitoring.js` and `scripts/validation/walk-forward.mjs` by name. `test/intel-model-validation.mjs` fails when they drift. The fixtures are synthetic, and no real model has passed this gate.
- The served model, the 2026.12 candidate, change control (#185), `test/run.mjs` and the workflows are unchanged.
- Fixes from an independent review, before merge:
  - The gate now rebuilds the report from its stored inputs and reads only that verified snapshot, so forged derived fields, Proxies and getters cannot change what it evaluates.
  - The leakage and drift scans are bound to the methodology's declared `validation_inputs`: datasets, embargo, answer-key and corpus hashes, drift indicators and `min_samples`.
  - Pending drift limits and thin history now block, and executed evidence must account for every check.
  - Impossible timestamps are refused by a round-trip check.
  - Policies are snapshotted and pinned by hash. Signatures and revocations are compared on strictly decoded bytes, and keys are also revoked by SPKI fingerprint.
  - The signer role is bound to the trusted key, and the signer must not be an author, executor or reviewer.
  - Answer-key matching and the wording lint fold zero-width characters, NFKC forms and Cyrillic/Greek lookalikes. Every input string is linted against field allowlists, and negation is allowed in limitations only.
