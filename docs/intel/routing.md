# Model routing and inference resource budgets (INT-053)

Issue: #1121 · Contract: `tools/intel/contracts/routing.v1.json` · Module: `tools/intel/lib/routing.js` · Tests: `test/intel-routing.mjs` · Session `DFS-20261219-INT-S18`

This is part of the isolated internal engineering-intelligence system. **No model is acquired, installed, loaded or run by this change.** Every model in the tests is a synthetic registry entry (`syn-*`), and the only runtime is `createMockRuntime()`, which returns text from a function and loads nothing.

## What it does

`route(task, {registry, hardware, policy})` picks a model for one task, or refuses. A model is eligible only if:

| Check | Refusal | Why |
|---|---|---|
| `licence_qualified === true`, not `revoked` | `licence_not_qualified`, or `model_revoked` per model | A model whose licence has not been qualified (INT-051) is never used, however small or capable it is. |
| `digest` is present | `revision_not_pinned` per model | A name can move to other weights. The digest is passed to the runtime adapter with the request. |
| `capabilities[kind]` is `{qualified: true, evidence_ref}` | `unsupported_task` | A capability counts only with an evidence reference, normally a reviewed benchmark result (INT-054). `qualified: true` without evidence is ignored. |
| `risk_ceiling` ≥ task `risk` (low < medium < high) | `risk_exceeds_ceiling` | A high-risk task needs a model qualified for high risk. A high-risk route also sets `human_review: true`. |
| `context_tokens + max_output_tokens` ≤ `max_context_tokens` | `context_too_large` | |
| `memory_mb` ≤ available memory − reserve (default 1024 MB) | `insufficient_memory` | Unknown hardware is refused (`hardware_unknown`); it is never guessed. |

Among eligible models, the one with the smallest memory footprint wins, with ties broken by id. Routing therefore does not depend on registry order. If nothing is eligible, the refusal names the furthest check any model reached. If no licensed, unrevoked model exists at all, it is `no_qualified_model`. `policy.allowed_kinds` restricts the task kinds the system serves at all.

`createScheduler({registry, hardware, runtime, limits})` runs routed work on an injected runtime adapter:

| Limit | Default | On breach |
|---|---|---|
| `max_concurrent` | 2 | queued |
| `per_model_concurrency` | 1 | queued |
| `max_queue` | 8 | `overloaded` / `queue_full`, immediately, without a runtime call |
| `memory_budget_mb` | available − reserve | The effective budget is the lower of the configured ceiling and current host headroom. Idle reservations can be evicted by model ID. A model bigger than the whole budget is `refused` / `insufficient_memory`. |
| `timeout_ms` (task) / `default_timeout_ms` | 30 000 | `timeout`; the runtime's signal is aborted. Values above 2³¹ − 1 are invalid: the timer would fire at once. A late answer from a runtime that blocked the thread is also a `timeout`. |
| `max_prompt_bytes` | 256 KiB | `refused` / `prompt_too_large`. A prompt larger than 16 bytes for each of its declared `context_tokens` is `refused` / `prompt_exceeds_context_tokens`. |
| `queue_timeout_ms` | 60 000 | A queued task that has not started by then resolves as `overloaded` / `queue_timeout`. A task that has started is not affected. |
| output > `max_output_tokens` | — | `output_limit_exceeded`; the text is discarded. So is text larger than 16 bytes for each allowed token, whatever count the runtime reports. Missing or invalid token counts produce `runtime_error` / `malformed_runtime_output`. |

Cancellation uses an `AbortSignal`:
- A task cancelled while queued is removed and never reaches the runtime (`cancelled_in_queue`).
- A task cancelled while running resolves as `cancelled` and passes the abort to the runtime.
- A signal that is already aborted is refused before routing.

A queued task is routed again when it reaches the front of the queue. If the registry changed while it waited, for example a revoked model or licence, it goes to a model that is still eligible, or it is refused with the current refusal code and `detail: 'revalidated_at_start'`. A revoked model never receives a task that was queued before the revocation.

`halt()` resolves queued and running submissions as `halted`, signals running runtimes to abort, and refuses new work.

Every `submit()` resolves exactly once, to `{outcome, code, ...}`. It never throws and never waits without bound. A `null` or non-object task resolves to `refused` with `task_id: null`. Runtime exceptions, both synchronous and asynchronous, and malformed runtime output become `runtime_error`. The scheduler works on its own copy of the task, so editing it after submitting changes nothing.

**Resources are held until the runtime settles.** After timeout, cancellation or halt has been reported, the slot and the model's memory stay counted until the runtime promise settles. A runtime that ignores its signal is reported as `stuck` in `snapshot()`, and its late output is discarded. If a model's digest or declared memory changes, work for the new entry waits for the old reservation to become idle. If host headroom falls, new work waits until its reservation fits alongside active work.

## Interfaces it depends on

- **INT-049 (#1117), runtime abstraction.** The scheduler's injected adapter is `generate({model_id, model_digest, prompt, max_tokens, signal}) → Promise<{text, tokens_in, tokens_out, finish_reason?}>`. It must honour `signal` and report nonnegative integer token counts. `runtimeAdapter()` in `tools/intel/runtime/local-run.mjs` puts an INT-049 runtime behind it.
- **INT-050 (#1118), hardware discovery.** Only `memory_mb_available` is read. `createLocalRunner()` passes the INT-050 budget of one device. A missing figure is refused.
- **INT-051 (#1119), model registry and licence qualification.** The routing contract lists the fields read from a registry entry. `routingEntries()` builds them from the registry log. `registry` may be a function, which is then read again at every routing decision. Revocation of a model, `revoked: true`, takes effect at the next `route()`, including the re-route of every queued task when it starts.
- **INT-054 (#1122), benchmarks.** Supplies the `evidence_ref` a capability needs. A benchmark result becomes evidence only after independent review. Routing does not check the evidence itself; it requires that one is cited.
- **INT-052 (#1120), context assembly.** Supplies `context_tokens`.

## One run, end to end

`createLocalRunner()` in `tools/intel/runtime/local-run.mjs` joins the real modules. A caller does not wire the gates by hand.

```js
const runner = createLocalRunner({ provider, kind: "local-http", registry, resolveBinding, capabilities, modelRights,
  profile, context_tokens: 8192, knowledge: syncClient, recordRights, heldout });
const out = await runner.run({ task: { task_id, kind, risk, max_output_tokens }, query, budget_tokens }, { signal });
```

1. It asks the INT-028 sync client for its verified generation. It accepts the client, not a generation object.
2. `assembleContext()` builds the context. With no admitted record in it, the run is refused (`no_admitted_evidence`).
3. The scheduler routes the task. A model is listed only when the provider has loaded it at the registered revision, and the INT-051 registry selects it. The memory account is that of one device: the INT-050 budget with its reserve already taken off, and weights plus KV cache for the whole window.
4. A capability counts only when a grant in `capabilities` names the digest of the evaluation run that qualified this exact version. Grants are a reviewer's decision. None exist.
5. The runtime asks the registry again before it calls the provider. A remote provider is refused when the runner is created.
6. After the answer, the release and the registry are read once more. If a cited record or the model was withdrawn meanwhile, the answer is withheld (`context_withdrawn`, `model_withdrawn`).

A completed run returns `provenance` (`intel.local-run.v1`): the model with its version, source revision, file digests, licence and evidence; the provider; the hardware profile, device and budget; the digests of the context, its release, the prompt and the answer; each citation; the finish reason, token counts and times. It holds no prompt or answer text. Two things are stated by the host and not checked: which weights are loaded, and `kind`.

Measure `profile` before a model is loaded. A loaded model lowers the available memory, and the scheduler counts it already.

## Failure modes

| Situation | Result |
|---|---|
| Registry missing | `registry_unavailable` |
| Registry entry malformed (null, no id) | skipped, as `malformed_entry` in `considered` |
| Hardware unknown | `hardware_unknown` |
| Burst beyond queue | `overloaded`, immediately |
| Runtime hangs and ignores cancellation | `timeout` reported; slot held and shown as `stuck`; new work `overloaded` (queue full) or, if queued, `overloaded` / `queue_timeout` after `queue_timeout_ms` |
| Runtime throws or returns garbage | `runtime_error` (`malformed_runtime_output`) |
| Duplicate in-flight `task_id` | `refused` / `duplicate_task_id` |

## Limitations

- Concurrency and memory are accounted within one process. Several processes on one host would need a shared lock or a single scheduler daemon; that is not built.
- Scheduler memory is reservation accounting over the registry's declared `memory_mb` and the caller's hardware snapshot. The runtime adapter owns physical allocation and unloading.
- `human_review` is advisory. The caller must enforce it, for example by INT-026 reviewer flows before any output is admitted.
- There is no priority or fairness between tasks beyond FIFO with model availability.
- Timing in the tests uses real timers with small delays. Five consecutive runs passed. A heavily loaded CI host could slow them, but every wait is bounded.

## Test

```bash
node test/intel-routing.mjs
```

The suite also joins the real runtime, registry, hardware policy, context assembly, benchmark harness and release path. Only the provider, the registry entry and the hardware facts are synthetic there.

The suite is listed in `test/manifest.json` as `deferred`. Adding it to the runner is requested from session 03 through #200.
