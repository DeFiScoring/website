## Unreleased — Internal intelligence: model routing and inference resource budgets (#1121)

- `tools/intel/lib/routing.js` routes a task only to a licence-qualified, unrevoked model with a qualified capability backed by an evidence reference, within its risk ceiling, context window and the host's memory. Unsupported tasks, unknown hardware and an empty registry are refused with a declared code. High-risk routes are flagged for human review.
- A bounded scheduler enforces global and per-model concurrency, a queue limit, a memory budget, timeouts, cancellation and a halt switch. A burst beyond the queue is refused at once. A runtime that ignores cancellation keeps its slot counted, so limits are never overcommitted. Every submission resolves exactly once.
- Tests use synthetic registry entries and a mock runtime. The suite in `test/intel-routing.mjs` is listed as deferred.
- A queued task is routed again when it starts, so a model revoked while the task waited never receives it. A `null` task resolves to a refusal instead of rejecting.
- A queued task that has not started within `queue_timeout_ms` (default 60 s) resolves as `overloaded` / `queue_timeout`, so a runtime stuck in every slot cannot leave queued work waiting forever.
- Memory admissions respect current host headroom and account for changed model reservations. Cancellation and halt resolve before a stalled runtime releases its slot. Output with invalid token counts is discarded.
- The scheduler works on its own copy of a task. Editing a task after submitting it can no longer raise its output limit or hold its slot for good.
- Output and prompts are bounded by their size in bytes, not only by the token counts the runtime reports. A model without a digest is not routed, the digest is passed to the adapter, and timeouts the timer cannot hold are refused.
- A late answer from a runtime that blocked the thread is a timeout. Unusable submit options are refused instead of throwing.
