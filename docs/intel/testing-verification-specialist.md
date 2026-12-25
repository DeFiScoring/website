# INT-058 testing and verification specialist

The offline specialist generates candidate tests and independent expected outputs from a cited synthetic specification. It compares two complete observation sets to check whether the candidate tests reproduce a defect and verify its fix. The integration was audited at `main` commit `dc7257293ea9cd570835c2ac6ff70656f5da62e8`. [Issue #1126](https://github.com/DeFiScoring/website/issues/1126)

| Dependency | Use |
| --- | --- |
| INT-040 | Reuses the failing/fixing revision pattern and candidate-only evidence model. The historical replay runner is on `main`; this specialist does not call it. It takes the caller's observations for each revision. [Issue #1108](https://github.com/DeFiScoring/website/issues/1108) · [PR #1177](https://github.com/DeFiScoring/website/pull/1177) |
| INT-052 | Uses release context assembly for admission, integrity, usage rights, holdout exclusion and citations. [Issue #1120](https://github.com/DeFiScoring/website/issues/1120) · [PR #1191](https://github.com/DeFiScoring/website/pull/1191) |
| INT-054 | Scores synthetic regression verdicts through a mock runtime. Scorer answers stay in the benchmark harness. [Issue #1122](https://github.com/DeFiScoring/website/issues/1122) · [PR #1180](https://github.com/DeFiScoring/website/pull/1180) |

## Prepare candidate tests

Import the functions from `tools/intel/lib/testing-verification-specialist.js`. The machine-readable contract is `tools/intel/contracts/testing-verification-specialist.v1.json`.

```js
const request = {
  evidence_id: 'synthetic-window-policy',
  generation,
  budget_tokens: 1000,
  rights,
  heldout,
};
const plan = prepareVerification(request);
```

Pass a caller-verified INT-052 release generation and name exactly one admitted evidence record. Usage rights are evaluated with `rights(record, 'rag')` and default to denial. Supply the optional `heldout` set of restricted record IDs and digests. The selected record must fit the budget with a complete citation. The input is the digest-checked JSON text of that record. This synthetic specification covers a closed interval.

```json
{
  "schema": "intel-testing-verification-input/1",
  "synthetic": true,
  "subject": "fixture-window",
  "revisions": {
    "before": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "after": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  },
  "rule": { "kind": "inclusive_integer_range", "minimum": 2, "maximum": 6 }
}
```

The revision fields must be distinct 40-character lowercase hexadecimal identifiers. The caller is responsible for their correspondence to the observations. Each rule defines the input domain and how the specialist derives oracle outputs:

| Rule | Input generation | Oracle |
| --- | --- | --- |
| `inclusive_integer_range` | Accepts ordered safe integer endpoints with room for both outside neighbors. Generates the endpoints and their immediate neighbors, sorted and deduplicated. | Boolean membership in the closed interval. |
| `stable_distinct` | Accepts an ordered `alphabet` of two to four distinct short labels and integer `max_length` from two to four. Enumerates every sequence from length zero through that maximum, in length and alphabet order. | Sequence of first occurrences, in original input order. |

A plan has status `candidate` and cases with `case_id`, `input` and `oracle`. The oracle comes from the released rule. Subject observations and restricted evaluator answers are outside this derivation. The plan includes the release generation ID, manifest digest, citation with file, source lines, commit and record digest, and a `plan_sha256` digest of the versioned plan and cases. A version change can alter case IDs or plan hashes.

## Compare observed revisions

Provide the plan digest and both observation sets to `assessVerificationRegression(request, observations)`. Each set contains its pinned `revision` and `results` with precisely one `{ case_id, output }` for each candidate case. A subject adapter should receive only the input needed to obtain the observed output.

```js
if (plan.status === 'candidate') {
  const collect = (revision, observe) => ({
    revision,
    results: plan.cases.map(({ case_id, input }) => ({
      case_id,
      output: observe(structuredClone(input)),
    })),
  });
  const receipt = assessVerificationRegression(request, {
    plan_sha256: plan.plan_sha256,
    before: collect(plan.revisions.before, observeBefore),
    after: collect(plan.revisions.after, observeAfter),
  });
}
```

Assessment rechecks evidence admission and recreates the plan from the released rule. Reports carry the plan digest and provenance and give each revision's checked count and failed case IDs. Raw observed output stays with the caller.

- `reproduced` means at least one candidate fails before and all candidates pass after.
- `not_reproduced` means both revisions pass the candidate suite.
- `regressed` means at least one candidate passed before and fails after. `introduced_cases` names them. This outranks every other result, even when the change also fixed something.
- `still_failing` means at least one candidate fails after, and none of them is new.
- `refused` carries an error code and no finding. Release provenance, revocation, heldout state, rights, digest or budget can make an input unusable. Invalid specifications (a repeated JSON key included, because a reader and the parser could take different values), mismatched revision or plan pins, malformed outputs and incomplete, extra or repeated case observations also cause refusal.

These checks cover declared synthetic domains. The caller owns revision execution, observation collection and the quality and independence of the released specification. Release records supply structured rule inputs. Feeding it from the INT-040 replay runner, and independent admission, are not done.

## Verification

```sh
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-testing-verification-specialist.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-context.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-bench.mjs
```

The offline suite checks boundary generation, stable sequence enumeration, six seeded functional defects, fix verification, incomplete and mismatched observations and held-out exclusions. INT-054 scores four verdicts with separate mock scorer data. Those results carry `not_capability_evidence`.
