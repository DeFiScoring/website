---
title: "Intelligence: model registry and licence qualification (INT-051)"
issue: 1119
status: provisional
---

# Model registry and licence qualification (INT-051, #1119)

This is part of the **internal engineering intelligence system**. The registry records which local models may be used: the exact revision, file digests, licence, permitted uses and how far each model is qualified. Selection denies by default.

The registry **does not download, install or run a model**. It has no network, process or file-system code. Every entry in this change is synthetic, and no real model is registered or qualified.

| Piece | Path |
|---|---|
| Registry | `tools/intel/runtime/registry.mjs` |
| Contract (`intel.model-registry.v1`) | `tools/intel/contracts/model-registry.v1.json` |
| Synthetic entries | `test/fixtures/intel-models/entries.json` |
| Tests | `test/intel-model-registry.mjs` |

It uses INT-049 (`intel.runtime.v1`, #1117) for features and the runtime gate, INT-050 (`intel.hardware.v1`, #1118) for budgets, and INT-023 (`intel-rights/1`, #1091) for usage rights. The rights evaluator is injected, because INT-023 is not on `main` yet.

## Entry

```json
{
  "model_id": "namespace/name", "version": 1, "format": "gguf",
  "source": { "kind": "huggingface", "repository": "owner/name", "revision": "<40 hex commit>" },
  "files": [{ "path": "model.Q4_K_M.gguf", "sha256": "<64 hex>", "size_bytes": 4368439584 }],
  "licence": { "spdx": "Apache-2.0", "text_sha256": "<64 hex of the licence text as accepted>" },
  "permitted_uses": { "local-inference": "granted", "evaluation": "granted", "fine-tuning": "unresolved",
                      "output-in-repository": "granted", "commercial": "unresolved", "redistribution": "denied" },
  "runtime": { "context_tokens": 8192, "kv_bytes_per_token": 131072, "backends": ["cpu", "metal"], "features": ["chat", "json-output"] }
}
```

The following are refused:
- a branch, tag or short commit as the revision;
- an uppercase or short digest;
- absolute paths, `.` or `..` segments, or duplicate files;
- unknown fields, including any URL;
- a missing licence-text digest;
- unknown uses, use states, backends, features or formats;
- a non-commercial licence (`-NC-`) with a `commercial` grant.

A new revision of the same model is a new `version`.

## Qualification

The registry is an append-only log, `{ version, log }`. State is a pure function of the log: `replay(log)` gives the same answers after a JSON round trip.

| Action | Roles (INT-004) | Rule |
|---|---|---|
| `register` | processor | Creates the entry as `proposed`. The same model and version twice is refused. |
| `qualify-rights` | reviewer, not the proposer | `proposed → rights-qualified`. Apache-2.0, MIT, BSD-2-Clause and BSD-3-Clause need only the review. Any other licence needs `owner_decision: "#<issue>"`. |
| `qualify` | reviewer, not the proposer | `rights-qualified → qualified`, with evidence `{ kind: "evaluation-run", digest, suite, measured_at, synthetic }`. |
| `suspend` | reviewer or release | Any status except revoked goes to `suspended`. |
| `reinstate` | reviewer, not the suspender | `suspended →` the status before the suspension. |
| `revoke` | reviewer or release | Goes to `revoked`, which is final. `scope: "all-versions"` revokes every live version. |

`authorize(actor, action)` is injected and denies by default; only a literal `true` allows. Each event is checked as follows:
- it is snapshotted once, and getters are refused;
- it is frozen in the log;
- time must not go backwards.

**Qualification needs measured evidence.** The registry records the evaluation run's digest. It cannot judge the run; INT-054 (#1122) and INT-064 (#1132) produce and qualify those runs. Evidence marked `synthetic: true` is accepted only in `test` mode, so a model "qualified" on fixtures can never be selected in `operational` mode.

## Selection

```js
selectModel(registry, { use, model_id?, features?, context_tokens }, { budget, rights, mode: "operational", at })
// → { ok: true, model: { model_id, version, source_revision, files, licence, placement, bytes }, eligible, rejected }
//   | { ok: false, reasons, rejected: [{ model_id, version, reasons }] }
```

A model is selectable only when **all** of these hold:
1. Its status is `qualified`. Otherwise the reason is `not-qualified`, `suspended` or `revoked`.
2. In operational mode, its evidence is not synthetic. Otherwise: `synthetic-evidence`.
3. `permitted_uses[use]` is `granted`. Unresolved counts as denied. Otherwise: `use-not-granted`.
4. The INT-023 rights evaluator permits `storage` plus the mapped rights use (`fine-tuning → training`, `commercial`, `redistribution`) at time `at`. Otherwise: `rights-denied`. In operational mode, a missing evaluator gives `rights-unavailable`.
5. The model has the required features. Otherwise: `capability-missing`.
6. The context fits the model. Otherwise: `context-too-large`.
7. Weights plus `kv_bytes_per_token × context_tokens` fit an INT-050 budget on one of the entry's backends. Otherwise: `no-budget` or `over-budget`.

Among the eligible models, the highest version of the first model id wins.

`runtimeAuthorizer(registry, options)` is the INT-049 `authorizeModel` gate. It reads the registry live, so a suspension or revocation applies to the very next `generate()`.

### INT-023 adapter

The models are crosswalk `resource` items:

```js
const rights = (modelId, use, at) =>
  evaluate(ledger, xw, { kind: "resource", system: "model-registry", uri: modelId }, use, at);
```

The crosswalk observation's `content_digest` is `"sha256:" + files[0].sha256`.

I checked this against `tools/intel/lib/rights.js` and `crosswalk.js` at #1150 head `fe22fd34`, locally and outside the repository, because that code is not on `main`. All 8 checks passed:
- with no right recorded, the model is refused;
- with storage granted, it is selectable;
- with commercial unresolved, commercial use is refused;
- after a storage revocation, it is refused from the revocation time and still selectable before it.

Once #1150 lands, this check becomes a test in `test/intel-model-registry.mjs`.

## File verification (no downloads)

`verifyFiles(selected, readFile)` hashes files **already present**, through an injected `readFile(path) → Uint8Array | null`, and reports one of:
- `file-missing`
- `file-unreadable`
- `size-mismatch`
- `digest-mismatch`

Nothing is fetched. Acquiring weights is a separate step that needs owner approval, and it is not part of this change.

## Failure modes

| Failure | Behaviour |
|---|---|
| Licence withdrawn or vendor recall | `revoke` (all versions). The next request is refused, and so is every later selection. |
| A regression in a qualified model | `suspend` by the release identity. Reinstatement needs a different reviewer. |
| Tampered or partial weights | `verifyFiles` reports a digest or size mismatch, and the runtime must not load the model. |
| Rights ledger unavailable | Operational selection refuses (`rights-unavailable`). |
| A model too large for this machine | `over-budget`, with the budget from INT-050. |

## Tests

```bash
node test/intel-model-registry.mjs
```

The results, all local and offline:
- **Suite:** 121/121, with `fetch` trapped and 0 calls.
- **Mutation check:** 9 key rules were removed one at a time, and each removal failed the suite (synthetic-evidence, both separation-of-duties rules, rights-unavailable, use-not-granted, revoked, owner-decision, strict rights boolean, over-budget).
- **Runtime and hardware mutations:** 8 runtime and 6 hardware mutations were also caught by their suites.

The suite is registered as `deferred` in `test/manifest.json`, and the runner line is requested on #200.

## Limitations

- No real model is registered, so nothing here says any model is capable or qualified.
- The registry is in-memory, with the log as the persistence format. Storing it in `INTEL_DB` (INT-019, #1087) and releasing it as signed manifests (INT-027, #1095) are follow-ups.
- The licence list is a starting policy for the owner to confirm.
- The model id used by the runtime must equal the registry `model_id`.
