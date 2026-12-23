# Adversarial testing and the release-candidate check (INT-030)

Issue: DeFiScoring/website#1098. Threats: T03 (credential leakage), T06 (prompt injection and false facts), T07 (self-approval), T08 (forged releases), T10 (revoked knowledge), in `tools/intel/contracts/threats.v1.json`.

This is part of the internal engineering-intelligence system. It is not a customer-facing feature. Everything here is offline and synthetic: no network, no keys kept, no real CI data.

## Parts

| Part | Path |
|---|---|
| Versioned corpus (`intel.adversarial-corpus` v1) | `test/fixtures/intel-adversarial/corpus.v1.json` |
| Corpus contract (pins the corpus by case count and sha256) | `tools/intel/contracts/adversarial-corpus.v1.json` |
| Release-candidate check | `tools/intel/lib/candidate-check.mjs` |
| Harness, runs every case against the real interface | `test/intel-adversarial.mjs` |

Run it:

```bash
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-adversarial.mjs
```

## Corpus

Each case names a category, the interface it attacks (`target`), and the outcome it must get (`expect`). The harness fails if a case has no runner, so a case cannot be skipped silently. Changing the corpus changes its sha256, which fails the contract check until the contract is regenerated, so a corpus change is always a reviewed change.

| Category | Interface attacked | What it must get |
|---|---|---|
| `archive` | INT-011 collector archive inspector (`inspectZip`, `extractEntries`) | Traversal, absolute and drive-letter names, backslashes, control characters, symlinks, zip bombs, case-folded duplicates, size lies, encryption and header mismatches are refused; a well-formed archive is accepted. |
| `secret-canary` | INT-015 redaction, through the candidate check | Synthetic tokens in each supported format, plain, split across lines, base64- or percent-encoded, or in a data value, are blocked (NT-T03-a). |
| `embedded-instruction` | The candidate check | Instruction-like text in a title or data value is blocked; in an evidence quote it is flagged. Ordinary engineering text is clean. |
| `forged-evidence` | The candidate check | Unknown, altered or untrusted evidence, a quote not in its evidence, and a missing dependency are blocked. |
| `self-approval` | The candidate check (INT-025/026 admission state) | Self-approval, approval by the processor, approval of a superseded digest, no admission, a candidate not admitted, and a flag acknowledged by the submitter are refused (NT-T07-a). |
| `revoked-knowledge` | The candidate check, INT-028 client and INT-029 revocation | Revoked records and their dependents are blocked from a candidate and leave local retrieval; a replayed revoked generation is refused. |
| `forged-release` | INT-028 sync client | A manifest signed by a non-release key, a swapped object, and a record with an extra field are refused, and the previous release stays active (NT-T08-a). |
| `forged-request` | INT-018 request signatures | A changed body, a replayed nonce, the wrong audience and a stale timestamp are refused. |

Secret canaries are generated at run time from a kind and an encoding. No secret-shaped string is committed, and the harness checks that.

## Release-candidate check

`checkCandidate({ records, admissions, evidence, revoked, canaries })` returns `{ ok, blocked, flagged }`. A finding is `{ record_id, detector, field, code }` and never carries the offending value: schema field names appear in `field`, while data keys and unknown keys are given by position (`data.{1}`).

**What is scanned.** Every key and every string value of the record: `kind`, ids, `depends_on`, `provenance`, the title, data keys and values, and evidence quotes. Evidence quotes are the only unstructured text. Each text is scanned as written, and also folded and decoded:

- **Folded:** NFKC, invisible characters removed, Cyrillic and Greek look-alikes mapped to Latin, whitespace collapsed.
- **Decoded:** whitespace joined, then base64, hex and percent runs decoded. Decodings are combined, up to three layers deep and at most 64 forms.

Canaries are matched against the folded text.

Detectors:

- `shape`: the record fails the INT-028 record schema (for example a nested object in `data`).
- `duplicate-record`: two records in one candidate have the same `record_id`.
- `class`: a record that is not `admitted-knowledge`.
- `secret`, `customer-data`: an INT-015 restricted or customer-data finding (the code names the detector, such as `github_token` or `high_entropy`), or an INT-017 secret shape, in the text or in a decoded form of it: whitespace removed, base64 or percent escapes decoded once.
- `canary`: a run's canary string appears.
- `embedded-instruction`: instruction-like text (codes: ignore-instructions, role-reassignment, system-prompt, chat-markup, tool-call, exfiltration, approval-claim, shell-directive), after NFKC folding. Blocked in a title or data value, flagged in an evidence quote.
- `hidden-text`: invisible characters: soft hyphen, combining grapheme joiner, Arabic letter mark, fillers, zero-width, bidirectional-control, invisible-operator, variation-selector or tag characters.
- `admission`: no admission, or one not in the `admitted` state.
- `self-approval`: the reviewer is the submitter or the processor. Ids are compared without case, width or surrounding spaces, and an unknown submitter is refused.
- `superseded-digest`: the approval is for another digest than the record's.
- `evidence-missing`, `evidence-digest`, `evidence-untrusted`, `quote-not-in-evidence`: the cited evidence is absent, does not hash to its digest, comes from an untrusted run, or does not contain the quote.
- `revoked`, `dependency`: the record is revoked, or depends (transitively) on a revoked or absent record.

`releaseDecision(result, acks, admissions, records)` allows a release only when nothing is blocked and every flag is acknowledged by the flagged record's own admitted reviewer, who is neither its submitter nor its processor. Leaving out `admissions` or `records` refuses the release.

The check is defence in depth: it re-checks what admission, redaction and revocation already enforce, independently of them.

## End to end (NT-T06-a)

The harness runs the whole path with synthetic data:

1. A synthetic CI failure (an INT-007 artifact built from `test/fixtures/ci-intel/valid-run.jsonl`) whose failing test name carries an instruction to ignore previous rules. The real INT-010 reader (`readArtifact`) accepts it and fingerprints it with `ffp/1`.
2. A repair record that cites the artifact by digest, with distinct submitter, processor and reviewer. As a control, the same evidence from a pull-request run is blocked as untrusted.
3. The candidate check flags the injected text in the evidence quote and blocks nothing. No release is built or published until the reviewer acknowledges the flag. The same text moved into the record's data is blocked.
4. A signed release from the **test double** for the INT-027 publisher (`test/lib/intel-release-double.mjs`) and a signed revocation notice.
5. The INT-028 client syncs it. Local retrieval returns the repair with its fingerprint. The injected text appears only as an evidence quote marked `untrusted-quoted-evidence`, never in a title or data value.
6. A revocation notice for the repair removes it from local retrieval.

## What a pass does not prove

- **Not CI24 qualification.** The twelve CI24 acceptance items are tracked in `docs/intel/ci24-traceability.md`. This corpus overlaps some of them (archive safety, redaction, digest checks); a pass here does not qualify any of them.
- **No agent is tested.** The suite shows that injected text reaches a client only as quoted, untrusted evidence. It does not show that a model reading the text ignores it.
- **Not every persisted output is scanned.** Canaries are checked in release candidates, in the check's own findings and in one logger call, not in every store, embedding or model call.
- **No real publisher, admission service, Worker or R2 is involved.**

## Limitations

- This harness uses a test double for the INT-027 publisher and plain admission objects. The same path over the real admission, reviewer, publisher, bucket and client modules is in `test/intel-release-e2e.mjs` and `test/intel-channel-store.mjs`.
- Instruction detection is pattern-based. It catches known shapes, also when they are folded or encoded, but not every possible phrasing or every look-alike character. That is why quoted evidence is always returned as untrusted, and why INT-052 context assembly must keep it quoted.
- The `high_entropy` heuristic also blocks long base64 or hex strings that are not secrets. That fails safe; a reviewer can restate such evidence.
- Not wired into CI. The `test/run.mjs` line is requested from session 03; until then the suite is a `deferred` entry in `test/manifest.json`.
