# INT-060 CI debugging and repair specialist

This offline specialist matches a selected synthetic CI failure to admitted repair memory and proposes one scoped repair for review. It also reports earlier unsuccessful attempts for the same failure. The claim was audited at `main` commit `24d03b503023855a5ba115c19014b9af6e34bc36`. Verification used updated base `26f42ddbb7ad78f2b39f32ef32b86e3d1dd9f65c`. [Issue #1128](https://github.com/DeFiScoring/website/issues/1128)

| Dependency | Use |
| --- | --- |
| INT-007 and INT-037 | Reuses the validated CI artifact and normalized `ffp/1` failure fingerprint. [Issue #1075](https://github.com/DeFiScoring/website/issues/1075) · [Issue #1105](https://github.com/DeFiScoring/website/issues/1105) |
| INT-042 | Follows the strict historical cutoff for repair retrieval. PR #1197 merged into `claude/s14-int041-negative-knowledge`. The replay module and corpus are absent from the pinned main, so this specialist implements the cutoff over admitted repair records. [Issue #1110](https://github.com/DeFiScoring/website/issues/1110) · [PR #1197](https://github.com/DeFiScoring/website/pull/1197) |
| INT-052 | Requires verified release context and complete citations for positive and unsuccessful repair memory. [Issue #1120](https://github.com/DeFiScoring/website/issues/1120) · [PR #1191](https://github.com/DeFiScoring/website/pull/1191) |
| INT-054 | Scores selected repair, unsuccessful observation and cutoff behavior through a mock runtime. [Issue #1122](https://github.com/DeFiScoring/website/issues/1122) · [PR #1180](https://github.com/DeFiScoring/website/pull/1180) |

## Interface

Import `reviewCiFailure` from `tools/intel/lib/ci-debugging-repair-specialist.mjs`. The versioned contract is `tools/intel/contracts/ci-debugging-repair-specialist.v1.json`.

```js
const result = reviewCiFailure({
  synthetic: true,
  failure_artifact: syntheticCiArtifactText,
  occurrence_id: failedOccurrenceId,
  cutoff: '2026-12-19T02:00:00Z',
  generation,
  allowed_paths: ['tools/intel/fixtures/window.mjs'],
  budget_tokens: 2048,
  rights,
  heldout,
});
```

The failure input is INT-007 JSONL and the caller selects an INT-037 failure occurrence ID. The selected failure must belong to a failed attempt, with a valid artifact creation time at or before the cutoff. The tool recomputes the fingerprint and reports its algorithm, failed revision, occurrence, observed time and test path.

The caller furnishes a verified INT-052 generation and its authenticated historical availability time in `generation.available_at`. Optional `heldout` identifies restricted IDs and digests. The tool calls `rights(record, 'rag')` and defaults to denial. Repair memory must be admitted knowledge with a full digest-checked citation. Quarantined, revoked, held-out, rights-denied and invalid records are excluded. The caller sets exact repository-relative change paths. The tool matches the failure fingerprint and the verification test path exactly alongside the scope check.

Each selected release record contains structured JSON in schema `intel-ci-repair-memory/1`. It declares `synthetic: true`, the normalized `fingerprint`, the proposed change `revision`, a short plain-text `summary`, change `paths`, the change `time`, and the `recorded_at` time when the historical observation entered memory. Its `verification` contains `outcome`, `at`, `test_path`, `check_id` and `reason`. The supported outcomes are `passed` with a null reason and `failed` with `assertion_still_failed`, `new_regression` or `validation_inconclusive`. A record that repeats a JSON key is not used.

## Historical cutoff and evidence

Use UTC timestamps in ISO format with seconds and optional three-digit milliseconds. Eligibility requires this ordering.

```text
change time ≤ verification time ≤ recorded time ≤ generation availability < cutoff
```

The release must have been available strictly before the cutoff. Historical filtering runs before citation assembly or rights callbacks. A change from before the cutoff with verification added after the cutoff is excluded. The retrieved data and reports contain only eligible admitted memory. Failed attempts stay visible even when there is no proposal. A visible failed verification disqualifies that repair revision from recommendation. The most recently recorded eligible passing revision is proposed, with ties resolved by record ID. The failing revision itself is ineligible as a proposed fix.

A result has one of these statuses.

- `repair_proposed` includes a cited summary, scoped change paths and a recorded validation check, with any unsuccessful attempts listed separately.
- `no_verified_repair` includes any eligible unsuccessful attempts, with an empty proposal.
- `refused` includes a failure code for invalid request, scope, cutoff, failure artifact, ambiguous evidence, unusable generation or insufficient citation budget. A partial citation batch is refused so omission of an unsuccessful observation cannot silently change a proposal.

Receipts carry the cutoff, generation ID, manifest digest and generation availability. Individual results carry the source file, line range, commit and record digest. The caller must attest the historical release time, revision mapping, admission decisions and the recorded verification outcomes. The specialist checks exact matches and returns a review-only recommendation. Historical INT-042 integration and independent admission are pending. The mock score is recorded as `not_capability_evidence`.

## Verification

```sh
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-ci-debugging-repair-specialist.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-failure-fingerprint.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-context.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-bench.mjs
```

The suite compares snapshots with and without future data, tests changes verified only after the cutoff, keeps earlier failed attempts visible and checks fingerprint matching, scope, context budget and release lifecycle using invented artifacts. INT-054 scores three synthetic outcomes with answers held by the scorer.
