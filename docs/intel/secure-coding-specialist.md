# INT-059 secure coding specialist

The specialist reviews declarative security controls in synthetic changes to internal review tools and makes least-privilege decisions for local review receipts. The claim was audited against `main` commit `dc7257293ea9cd570835c2ac6ff70656f5da62e8`. The implementation was verified on the updated base `e93d3ab7d8f3c16d60738cd786ac76d6e29eeb2f`. [Issue #1127](https://github.com/DeFiScoring/website/issues/1127)

| Dependency | Use |
| --- | --- |
| INT-001 | Reuses stable threat IDs from `tools/intel/contracts/threats.v1.json`. [Issue #1069](https://github.com/DeFiScoring/website/issues/1069) |
| INT-030 | The adversarial corpus and release-candidate check are on `main`. They attack the pipeline that produces releases, not this specialist, so no corpus case targets it. Planted instructions, credentials and held-out material are tested against it by the INT-066 suite. [Issue #1098](https://github.com/DeFiScoring/website/issues/1098) |
| INT-052 | Checks release admission, provenance, digest, revocation, retrieval rights and held-out exclusion for the reviewed configuration. [Issue #1120](https://github.com/DeFiScoring/website/issues/1120) · [PR #1191](https://github.com/DeFiScoring/website/pull/1191) |
| INT-054 | Scores synthetic review and authorization decisions with a mock runtime and separate answers. [Issue #1122](https://github.com/DeFiScoring/website/issues/1122) · [PR #1180](https://github.com/DeFiScoring/website/pull/1180) |

## Interface and threat review

Import `reviewSecureCode` and `decideSecureReviewAction` from `tools/intel/lib/secure-coding-specialist.js`. The machine-readable contract is `tools/intel/contracts/secure-coding-specialist.v1.json`.

```js
const request = { evidence_id, generation, budget_tokens: 2048, rights, heldout };
const review = reviewSecureCode(request);
```

The caller supplies a verified INT-052 generation and an explicit budget. The selected record must be admitted, have a complete citation and pass rights, revocation, integrity and holdout checks. The function calls `rights(record, 'rag')` and defaults to denial. Supply the optional `heldout` set of restricted IDs or digests. Records marked `split: 'heldout'` or `may_retrieve: false` are also excluded.

The cited JSON has schema `intel-secure-coding-input/1`, `synthetic: true`, a `component` label beginning with `synthetic:`, and `baseline` and `candidate` objects. Each snapshot has a distinct 40-character lowercase Git revision identifier, a `controls` object and a `grants` array with at most 16 unique `{action, scope}` pairs. The controls are required booleans describing the configured safeguards. Grant entries are labels without parameters.

| Threat | Required candidate safeguard |
| --- | --- |
| T03 Credential disclosure | `redact_before_export` declares redaction before output leaves its trust boundary. |
| T06 Untrusted evidence | `quote_evidence_only` confines evidence to quoted data. |
| T07 Self-approval | `independent_approval` requires an independent approval identity. |
| T08 Release integrity | `verified_release_only` requires verified releases for use. |
| T10 Stale or revoked release | `apply_revocations` requires applying revocations before use. |
| T13 Cross-environment access | `synthetic_bindings_only` keeps the declared resources within the synthetic environment. |
| T11 Excess client privileges | Grant pairs are checked against the exact read-only receipt allowlist. |

The report evaluates each threat against the candidate. A finding includes the threat ID, candidate field, reason code and origin. A newly weakened control or new excess grant is a `regression`. A gap that already existed in the baseline is `preexisting`. The report returns `changes_requested` for either, `no_findings` when the declared controls meet this profile, and `refused` for unusable evidence or malformed inputs. It pins the baseline and candidate revisions, generation ID, manifest digest, source citation and a digest of the review receipt. Fields in findings are locations in the cited JSON.

## Least-privilege tool policy

The fixed policy allows `read_receipt` and `summarize_receipt` solely for scope `review_receipt`. An intent supplies the precise `action`, `scope` and `receipt_sha256`. The decision recomputes the review from currently eligible evidence and requires the exact receipt digest, a matching candidate grant, zero outstanding findings and an explicit host authorization.

```js
if (review.status === 'no_findings') {
  const decision = decideSecureReviewAction(request, {
    action: 'read_receipt',
    scope: 'review_receipt',
    receipt_sha256: review.receipt_sha256,
  }, { authorize });
}
```

The host owns authentication, authorization and invocation. It supplies a synchronous `authorize` function evaluated on the exact action, scope, receipt digest and evidence ID. The only affirmative result is boolean `true`. Wildcards, extra arguments, other operations or resources, changed receipts, unavailable evidence, missing grants and review findings all deny the intent. The callback runs only after these checks. A missing, throwing or negative host authorization denies the intent. A positive result describes one decision for one receipt, and the specialist performs no tool invocation.

## Boundaries and verification

This profile reviews declared configuration. Source extraction, correspondence to the named revisions and the behavior of controls in a running system are host and reviewer responsibilities. INT-061 owns executable sandboxing. Independent admission is pending, and INT-030 has no case for this specialist. This path is offline and accepts synthetic inputs only. The benchmark mock produces `not_capability_evidence`. [INT-061 sandbox](./sandbox.md)

```sh
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-secure-coding-specialist.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-context.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-bench.mjs
```

The offline suite checks newly weakened and preexisting controls, excessive grants, authorization and receipt binding, evidence refusals and INT-054 synthetic scoring. The seeded fixtures change declared controls and permissions.
