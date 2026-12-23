## Unreleased — Intel adversarial suite and release-candidate check (#1098, INT-030)

- New, internal only: a versioned adversarial corpus (`intel.adversarial-corpus` v1, 78 cases). Its categories are archive attacks, secret canaries (plain, split, base64, percent-encoded), embedded instructions, forged evidence, self-approval, revoked knowledge, forged releases and forged requests. `test/intel-adversarial.mjs` runs every case against the real collector, redaction, signature, sync and revocation code.
- New: `tools/intel/lib/candidate-check.mjs`, a release-candidate check. It blocks:
  - credentials, customer data and canaries, in any key or value of a record, including folded and decoded forms;
  - instruction-like text in a record's title or data;
  - hidden characters;
  - missing or self-approved admissions;
  - forged, untrusted or misquoted evidence;
  - revoked records and their dependents.

  Instruction-like text in evidence quotes is flagged. A release needs every flag acknowledged by a reviewer other than the submitter.
- An end-to-end run covers a synthetic CI failure, a reviewed repair, the check, a signed release (test double), sync and local retrieval. The injected text reaches the client only as untrusted quoted evidence.
- Nothing is deployed, and no real data or keys are used.
- The self-approval check ignores case, width and surrounding spaces in ids, and treats an unknown submitter as a refusal.
