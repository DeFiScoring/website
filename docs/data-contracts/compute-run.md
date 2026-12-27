# Data contract: offline computation run manifest and result envelope

Status: draft (#529, parent #114). Runs are rehearsed with the local runner on synthetic data. The D1 store and the admin import handler exist and are tested, but nothing in production calls them. No outside compute is used, and no provider is chosen (that is owner decision #528).

- Code: [`worker/lib/compute-run.js`](../../worker/lib/compute-run.js), [`scripts/compute/local-runner.mjs`](../../scripts/compute/local-runner.mjs), [`scripts/compute/rehearsal.mjs`](../../scripts/compute/rehearsal.mjs).
- D1 store: [`worker/lib/compute-run-d1.js`](../../worker/lib/compute-run-d1.js), tables in [`migrations/0044_compute_runs.sql`](../../migrations/0044_compute_runs.sql).
- Import handler: [`worker/handlers/admin/compute-import.js`](../../worker/handlers/admin/compute-import.js).
- Tests: [`test/compute-run.mjs`](../../test/compute-run.mjs) runs the same cases on the in-memory and D1 stores, then the handler. [`test/workerd-evidence.mjs`](../../test/workerd-evidence.mjs) runs the rehearsal on workerd's D1 and R2.
- Rehearsal command: `node scripts/compute/rehearsal.mjs`. It runs offline.

## Run manifest (`compute-run-manifest/1`)

| Field | Meaning |
| :--- | :--- |
| `run_id` | Unique id of the run: letters, digits, `.`, `_` and `-`, at most 100 characters. It is one segment of every output key. |
| `idempotency_key` | The same key with the same manifest returns the stored run. The same key with a different manifest is refused (`idempotency_conflict`). |
| `run_kind` | `fit`, `simulation`, `backtest` or `reference` |
| `job` | Name of the registered job the runner executes |
| `model` | `{ family_id, version }`, matching the model registry (#176) |
| `code_revision` | Commit of the code that runs |
| `environment_digest` | `sha256:` digest of the environment. For the local runner this is the lockfile hash plus the Node major version. An image digest is used where a container runs. |
| `inputs[]` | `{ ref, sha256, as_of, visibility }`. Each is a reference to evidence, a replay or the archive (#196, #199, #245). Visibility is `public` or `synthetic` only. |
| `params`, `params_hash` | The parameter document and its canonical hash |
| `seed` | Seed for any randomness |
| `horizon` | Horizon of the quantity, where one applies |
| `deterministic` | Whether an identical manifest must reproduce identical outputs |
| `resource_class` | A descriptive size only. It names no vendor or capacity figure. |
| `deadline` | After this time the run expires and a late result is not imported |
| `requester_role` | A role, never a person or account |

**Never in a manifest.** A credential, wallet address or account identifier is never allowed.
- The validator refuses keys that look like secrets, tokens, API keys, private keys, account ids, wallets or mnemonics.
- It also refuses values that look like an EVM or Bitcoin address, a bearer token, a live or test API key, or a PEM private key.

## Result envelope (`compute-result-envelope/1`)

| Field | Meaning |
| :--- | :--- |
| `run_id` | The run it answers |
| `status` | `succeeded`, `failed`, `cancelled` or `timed_out` (closed set) |
| `started_at`, `finished_at` | Times the run started and finished |
| `environment_digest`, `input_manifest_hash`, `model`, `params_hash` | Echoed back. Each must equal the manifest's value. |
| `outputs` | `{ declared_count, files: [{ path, sha256, bytes }], partial? }`. Paths are relative, use plain characters and are unique. |
| `measured` | `{ run_ms, peak_memory_mb }`, stored in the run's transition log. Required for `succeeded`; a failed run states it when it could still measure |
| `quality_checks`, `warnings` | Lists |
| `failure_reason` | Set for a failed run |
| `attempt` | Attempt number |

## States

```
requested → dispatched → running → succeeded → imported
                                             ↘ rejected
requested/dispatched/running → failed | cancelled | expired
succeeded → expired (deadline passed before import)
```

- A run is persisted as `requested` before anything is dispatched.
- Transitions are append-only, numbered rows (`seq`). A seq that is already present cannot be rewritten.
- A run's state and its transition row are written together. A writer that read an older state is refused with `state_conflict` and writes nothing.
- `imported`, `rejected`, `failed`, `cancelled` and `expired` are terminal.

## Verified import

The importer checks the result **before writing anything**:

1. **The envelope is well formed.** Otherwise `envelope_invalid`.
2. **The run exists.** Otherwise `unknown_run`.
3. **The credential is valid (push path).** It must be single use, expiring, and bound to the run. Only its hash is stored. Any authenticated delivery consumes it.
   - No credential: `credential_missing`.
   - A credential for another run, or an unknown one: `credential_invalid`.
   - A second use: `credential_reused`. If two deliveries arrive together, only one can use it.
   - Past its expiry: `credential_expired`.
   - The pull path (the coordinator polls the runner) needs no credential. Key handling stays in #127.
4. **Duplicate handling.** If the run is already imported, an identical envelope gives `duplicate`, a no-op. A different envelope gives `conflicting_duplicate`.
5. **Run state.**
   - A cancelled run: `run_cancelled`.
   - An expired run, or one past its deadline: `run_expired`. A run past its deadline is moved to `expired`.
   - Any state other than dispatched, running or succeeded: `run_not_awaiting_result`.
6. **Result status.** A result with status other than `succeeded` is recorded as `failed` with its reason. Nothing is imported.
7. **Echoed values.** Each must match the manifest:
   - `environment_digest_mismatch`
   - `input_manifest_mismatch`
   - `model_version_mismatch`
   - `params_hash_mismatch`
8. **Completeness.** If the file count differs from `declared_count`, or the result is marked `partial`, the reason is `output_manifest_truncated`. Partial output is never marked complete.
9. **Output files.** Every output's delivered bytes must hash to the declared `sha256`.
   - A hash that differs: `output_hash_mismatch`.
   - An absent file: `output_missing`.
   - An existing object with a different hash: `output_conflicts_with_stored_object`.
   - Content the evidence store would refuse, such as a credential or an expired hash: `output_refused_by_store`.
10. **Write.** Only then are objects written, create-only, and the run moves to `imported`. The output key is `artifacts/compute/<run_id>/<path>`. In D1, `compute_run_outputs` maps the run and path to a content hash, and the bytes are in the evidence store's `artifacts/` class.

If the bucket fails part way, the run stays `succeeded` and nothing is imported. Delivering the same result again finishes the import, and objects already stored are reused. On the push path this needs a new completion credential, because the first delivery used the old one.

Two declared reasons are not recorded by these checks. `run_id_mismatch` is the import route's 400 when the path and the envelope name different runs; it is answered before any run is read. `result_not_succeeded` is reserved: a result that did not succeed is recorded as the `failed` transition in step 6, not as a rejection.

Every rejection of a known run is recorded with its reason and envelope hash.

**An import publishes nothing.** It changes no active model version and no published snapshot. The result enters model change control (#185) and lineage (#175). `compute-run.js` imports only the hashing library and issues no SQL, and the test checks this statically.

## Reuse rule

A deterministic result is reused only when all of these are identical:
- the input-manifest hash;
- the model family and version;
- the parameter hash;
- the horizon;
- the set of input as-of times.

A result is never reused across as-of times, or when the run is not deterministic.

## Dispatch adapter

The interface is `{ submit(manifest, inputData), status(run_id), cancel(run_id), logRef(run_id), artifacts(run_id) }`.

There is one implementation, `localRunner`, which runs a registered job in-process and measures run time and peak RSS. It is used on a contributor machine and in CI.

## Storage

`migrations/0044_compute_runs.sql` creates five tables:

| Table | Holds | Protected by triggers |
| :--- | :--- | :--- |
| `compute_runs` | One row per run: the manifest, its hashes, the state and, once imported, the envelope | The request cannot change, a finished run cannot change, and rows cannot be deleted |
| `compute_run_transitions` | The numbered state changes | Append-only |
| `compute_run_credentials` | The hash of each completion credential, its run, expiry and use | The only change allowed is unused to used |
| `compute_run_outputs` | Run and path to content hash | Create-only |
| `compute_run_rejections` | Each refused delivery | Append-only |

The state check on each transition is in the store and not in an insert trigger, so a D1 export can be restored with the triggers in place.

## Admin import

`POST /api/admin/compute-runs/{run_id}/import` with `{ envelope, content, completion_credential, reason }`. Each `content` entry is text, or `{ "base64": "…" }` for bytes.

- **Who:** `model.propose`, held by the model publisher role (owner decision, 2026-12-22). Step-up is not required today. The check runs, so the step-up policy can require it later.
- **Also needed:** the run's completion credential. A session alone cannot import.
- **Audit:** an `intent` row before the import, then `succeeded` or `failed` (`compute.run.import`). If the audit store is down, nothing is attempted.
- **Limits:** 5 MB per request and 262,144 characters per envelope.
- **Refused before any write:** no evidence bucket bound (503), a malformed body, an unknown run, or a credential in the envelope's text.

The handler is **not routed** in `worker/index.js` (owner decision, 2026-12-22). Requesting, dispatching and issuing a completion credential are library calls with no route.

## Remaining

- Route the handler in `worker/index.js`, when the owner wants imports available.
- Bind the evidence bucket (#80, owner step). Until then the handler answers `artifact_store_unavailable`.
- Choose a provider for outside compute (#528, owner decision).
