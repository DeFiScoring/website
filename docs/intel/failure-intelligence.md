# Failure intelligence (Epic 7): fingerprints, root causes, repair patterns

**Status: provisional.** These components read the INT-007 CI records (`intel.ci-records.v1`, provisional until INT-001 is accepted). Nothing here is provisioned, deployed or released. Session `DFS-20261219-INT-S13`, audited at `main` `681edb54`.

This page is the architecture and operating note for the Epic 7 failure-analysis chain. Each stage is a pure library under `tools/intel/lib/`, with a generated contract under `tools/intel/contracts/` and a standalone offline suite.

```mermaid
flowchart LR
  R[INT-007 records<br/>run, attempt, job, test,<br/>assertion, failure] --> F[INT-037 fingerprints<br/>dedup by run-independent basis]
  F --> C[INT-038 root causes<br/>hypothesis ≠ confirmed cause]
  C --> P[INT-039 repair patterns<br/>candidates only]
  P --> A[INT-025 independent admission]
```

| Stage | Issue | Module | Contract | Tests |
|---|---|---|---|---|
| Failure fingerprints | INT-037, #1105 | `tools/intel/lib/failure-fingerprint.mjs`, CLI `fingerprint-cli.mjs` | `failure-fingerprint.v1.json` (`intel.failure-fingerprint.v1`) | `test/intel-failure-fingerprint.mjs` |

Where the stages sit in the INT-001 architecture:
- They consume records that INT-011 to INT-017 have collected, validated, classified and quarantined.
- Their outputs are `ci-internal` data (fingerprints) and `knowledge-candidate` data (repair patterns).
- Neither leaves D1 or the quarantine until INT-025 admits it.

## INT-037: normalised failure fingerprints

### Interface

```js
import { readArtifact, annotateArtifact, FailureCatalogue, fingerprintOf, normalizeMessage } from "tools/intel/lib/failure-fingerprint.mjs";

readArtifact(jsonlText)
// → { ok, errors, occurrences: [{ occurrence, fingerprint, algorithm, basis, where, test, assertion }], refused: [{ failure, code, labels? }] }

annotateArtifact(jsonlText)
// → the same artifact with each failure's `fingerprint` filled in; still valid INT-007

const cat = new FailureCatalogue();
cat.add(jsonlText);   // → { ok, added, duplicates, refused, conflicts, errors }
cat.groups();         // → one group per fingerprint, deterministic order
```

CLI:

```
node tools/intel/lib/fingerprint-cli.mjs <artifact.jsonl> [...]   # prints files + groups; exit 1 if any file is rejected or conflicts
node tools/intel/lib/fingerprint-cli.mjs --write-contract          # regenerates the contract
```

### What is hashed

The fingerprint is `sha256(canonical JSON ["ci-intel", "ffp/1", test_key, assertion_key, kind, message])`, written as 64 lowercase hex digits. That is the format INT-007 reserves for `failure.fingerprint`.

| Basis field | Source | Why |
|---|---|---|
| `test_key` | INT-007 `tk_…` (repository, source path, suite) | The same suite file across runs; another file or repository is another failure. |
| `assertion_key` | INT-007 `ak_…` (test key, assertion name, occurrence), or null for a suite-level failure | The assertion identity: another assertion, or a second occurrence of one name, is another failure. |
| `kind` | INT-007 failure kind | An assertion failure and a timeout of the same suite are different. |
| `message` | The failure message after noise normalisation | Same assertion with another expected or actual value is another failure. |

Left out on purpose: run id, attempt, commit, job name, ordinal, times, record ids and provenance. These change from run to run and would stop a repeated failure from deduplicating. They are kept on the occurrence instead.

**Noise rules.** They are the INT-010 `NOISE` list (PR #1161): ISO and clock times, durations, UUIDs, hex SHAs of 7 to 64 characters that contain both a digit and a letter, Actions run URLs, temporary paths and local ports. Whitespace collapses. Plain numbers are kept. When #1161 lands, both modules should import one list; the test pins the rule count and placeholders, so any drift is visible.

### Deduplication and distinctness

- **Occurrence id.** This is the INT-007 failure record id. It is derived from run, attempt, job, test, assertion, kind and ordinal.
- **Repeated failure.** Another run, attempt, commit or ordinal gives the same fingerprint and a new occurrence in the same group.
- **Retry.** A retry is a separate occurrence; the group's `retried_in_run` becomes true.
- **Ingest replay.** Re-adding the same artifact adds nothing; the repeats are counted as `duplicates`.
- **Distinct failure.** Another suite name, file, repository, assertion name or occurrence, kind or normalised message gives another fingerprint.
- **Tampered replay.** The same occurrence id with another basis is reported as `occurrence_conflict` and not merged.
- **Collision guard.** A fingerprint already held by a group whose basis differs is reported as `fingerprint_collision`.

Each group lists its commits and a trust mix: trusted default branch, untrusted pull request, or local. INT-038 uses the mix, because an occurrence from an untrusted pull request is weaker reproduction evidence.

### Refusals and sanitisation

- **Invalid artifact.** If INT-007 validation fails (forged id, unknown field such as an invented `root_cause`, broken reference), the whole artifact contributes nothing. Errors name the line, code and field, never a value.
- **`message_unsanitized`.** The message matches a credential shape: private key, GitHub token, JWT, AWS key, Slack token, URL credentials, a bearer or basic value, a secret assignment, or an email address. Redaction is INT-015's job (#1083, PR #1155); this library refuses instead of redacting, so a secret is never hashed or stored. The refusal names the shape, never the text. Redaction markers such as `[REDACTED:github-token]` are accepted.
- **`assertion_not_failed`.** The failure cites an assertion whose outcome is `passed`. INT-007 accepts that link, but it is not a credible assertion identity.

`root_cause` is always null at this stage.

### Failure modes and limitations

- **Values in the message.** A timestamp, duration or SHA inside an assertion's expected or actual value is normalised. Two runs of the same assertion that differ only in such a value deduplicate; different assertions still stay apart through `assertion_key`.
- **Assertion names with values.** The assertion key includes the assertion name, so a check whose name embeds a value (for example `balance is 1000`) gets a new key whenever that value changes. That is distinct by design.
- **Renames.** Renaming a suite or file, or reordering repeated assertion names, changes the keys. A renamed failure is a new fingerprint. Linking renames belongs to INT-034 (#1102), which is unclaimed.
- **Coverage of the credential check.** It is a refusal net, not a complete detector. INT-015 stays the control.
- **Hash collisions.** A real SHA-256 collision is not expected. The collision guard is tested white-box only.
- **Storage.** In memory only. D1 persistence waits for INT-019 (#1143, open), which has no fingerprint table yet.

### Tests

```
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-failure-fingerprint.mjs
```

The suite makes 53 checks on synthetic artifacts (`test/fixtures/intel-failure-fingerprint/build.mjs`, `example/*` repositories, invented commits). It covers:
- dedup across a retry, another run, commit, event and ordinal, and an ingest replay;
- order independence;
- seven distinct-failure variants;
- suite-level failures;
- the noise rules;
- each credential shape;
- a forged assertion link, a forged id, an unknown field, a tampered replay and the collision guard;
- annotated output still validating as INT-007;
- the contract drift check and the CLI.
