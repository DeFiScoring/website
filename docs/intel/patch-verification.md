# INT-063 independent patch verification

The verifier checks a synthetic whole-file patch against a registered suite in separate clean baseline and candidate checkouts. It reads the exact file scope from a pinned local Git commit. The claim was audited against `main` commit `a34f5dc801d69f13d1dc8ffe292ca4a0a2a62337`. Verification used updated base `812d256a51f95368dad7a6bae4dd85e96b649b7d`. [Issue #1131](https://github.com/DeFiScoring/website/issues/1131)

| Dependency | Use |
| --- | --- |
| INT-061 | Runs verifier-owned observations with the existing Linux namespace sandbox. [Issue #1129](https://github.com/DeFiScoring/website/issues/1129) · [PR #1211](https://github.com/DeFiScoring/website/pull/1211) |
| INT-062 | Keeps held-out evaluator expectations outside the runtime workspace. The dataset store is still in review. [Issue #1130](https://github.com/DeFiScoring/website/issues/1130) · [PR #1278](https://github.com/DeFiScoring/website/pull/1278) |
| INT-058 | Uses independently supplied inputs and comparisons in support of the proposed verifier interface. Its specialist is still in review. [Issue #1126](https://github.com/DeFiScoring/website/issues/1126) · [PR #1274](https://github.com/DeFiScoring/website/pull/1274) |
| INT-065 | Reuses the existing whole-file patch request policy, patch digest and verification receipt seal. [Issue #1133](https://github.com/DeFiScoring/website/issues/1133) |

## Register the independent suite

The evaluator host prepares an `intel.patch-verification-suite.v1` document with `synthetic: true`, a stable `suite_id`, its authenticated `author`, exact repository-relative `source_paths`, exact `patch_paths`, and one or more ordered cases. Each case specifies a `case_id`, the verifier-owned `argv` and expected `{ exit_code, stdout }` outcomes for both `baseline` and `candidate`. Paired expectations can differ to demonstrate a fix. They can also agree to check for regressions. The host separately approves the digest returned by `suiteDigest(suite)`. Keep the suite and its expectations with the evaluator.

The submitter and verifier must be distinct, and the submitter must differ from the suite author. The host supplies authenticated identities and an affirmative `authorize(verifier, scope)` decision bound to the repository, revision, patch digest and suite digest. A missing or failing authorization callback denies verification before Git or sandbox execution.

## Verify a candidate

Import `verifyPatch` and `suiteDigest` from `tools/intel/lib/patch-verification.mjs`. The machine-readable contract is `tools/intel/contracts/patch-verification.v1.json`.

```js
const receipt = await verifyPatch(patch, {
  repo: localMirrorPath,
  policy,
  suite,
  approved_suite_sha256,
  verifier,
  authorize,
});
```

The patch is the INT-065 request shape `{repository, base, base_sha, head, files, title, body, patch_digest}` with `synthetic: true` and the authenticated `submitter` ID. Changes are `{path, content}` whole-file entries. A null content deletes a file. The verifier checks the submit policy, exact patch digest and allowed path scope before staging code. It stages regular UTF-8 files with mode `0644` or `0755` according to the pinned Git executable bit, independent of the host umask. Each checkout contains the declared sources and permitted changes. The Git reader uses committed blobs and local Git plumbing. The separate temporary workspaces share a private parent and are removed after the request.

Runs use the normal INT-061 Linux namespace backend with each workspace mounted read-only, no network, an explicit output limit and a five-second deadline per case. The evaluator compares exact stdout, exit code and absence of stderr or truncation outside the sandbox. It supplies only the case command to the execution environment. The case expectations and raw sandbox output are outside the receipt. A real successful baseline establishes the expected starting behavior before any candidate case runs.

A program outside `/usr` and `/bin`, such as Node in `/opt/node22`, needs `toolchain: ['/opt/node22']` in the options. The host lends at most four folders, read-only. The sandbox refuses folders that may hold credentials or host state, the receipt names the folders, and a patch cannot ask for one.

## Receipts and refusal behavior

An `intel.patch-verification.v1` receipt includes the verifier and submitter IDs, the pinned commit and digests, an ordered list of observations with verdicts, and the execution engine. `engine` is `none` when the request was refused before anything was launched. The seal is compatible with INT-065. A host should accept receipts only from its trusted verifier. Human approval to submit a PR is a separate step.

- `passed` means every paired observation matched. `verified: true` requires a successful run through the real Linux namespace backend. Injected runners produce `engine: 'test-double'` and `verified: false`.
- `rejected` means a candidate case differed from its verifier-owned expectation.
- `refused` includes self-review, unauthorized requests, a mismatched suite or patch digest, disallowed paths, missing pinned sources, a no-op patch, a bad baseline or an unavailable sandbox. Sandbox setup, timeout and protocol failures end the verification at that case. A program the sandbox cannot start gives `command_not_started`, not `sandbox_unavailable`.

Coverage is bounded by the approved source scope and suite. The caller owns repository attribution, identity mapping, suite independence and held-out fixture storage. INT-058 and INT-062 integration and independent admission are pending. The selected Cloud host can validate the checkout, policy and reporting path with a synthetic test double. Its namespace setup refusal prevents a live verification receipt.

## Verification

```sh
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-patch-verification.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-pr-submit.mjs
```

The synthetic suite creates two local revisions and leaves an unrelated dirty worktree. It checks the historical baseline, rejects three wrong arithmetic patches, confirms protected paths and independent authorization, and checks setup failure and output bounds without executing candidate code on the host.
