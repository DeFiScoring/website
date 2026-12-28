/*
 * Model routing and inference resource budgets for the isolated internal
 * engineering-intelligence system (INT-053, #1121). Pure ESM: no network, no
 * imports from worker/, no model is downloaded, installed or run by this file.
 *
 * Two parts:
 *
 *   route(task, { registry, hardware, policy })
 *     Picks a model for a task, or refuses. A model is eligible only if
 *       - its licence is qualified (INT-051 registry field),
 *       - it has a QUALIFIED capability for the task kind, backed by an
 *         evidence reference (a benchmark result id; INT-054) — a claim without
 *         evidence is not a qualification,
 *       - its risk ceiling covers the task's risk,
 *       - context + output fit its context window,
 *       - its memory fits what the host has left after the reserve (INT-050).
 *     Among eligible models the smallest memory footprint wins (ties by id),
 *     so routing is deterministic. Nothing is routed by default.
 *
 *   createScheduler({ registry, hardware, runtime, limits, policy, now })
 *     registry may be a function, read again at every routing decision.
 *     Runs routed tasks on an injected runtime adapter (INT-049) under limits:
 *     global and per-model concurrency, a bounded queue, a memory budget for
 *     resident models, per-task timeouts, cancellation (AbortSignal) and a halt
 *     switch. Overload is refused immediately (fail fast, never unbounded
 *     queueing); every outcome is a result object, never an unhandled throw.
 *
 * The runtime adapter:
 *   runtime.generate({ model_id, model_digest, prompt, max_tokens, signal })
 *     → Promise<{ text, tokens_in, tokens_out, finish_reason? }>; must honour `signal`.
 * runtimeAdapter() in tools/intel/runtime/local-run.mjs puts an INT-049 runtime
 * behind it, and createLocalRunner() there joins the real registry (INT-051),
 * hardware budget (INT-050) and context (INT-052) to this scheduler.
 * `createMockRuntime()` below is for tests only: it never loads a model.
 */

export const ROUTING_VERSION = 'intel-routing/1';
export const RISKS = Object.freeze(['low', 'medium', 'high']);
export const ROUTE_REFUSALS = Object.freeze([
  'invalid_task', 'unsupported_task', 'no_qualified_model', 'licence_not_qualified', 'risk_exceeds_ceiling',
  'context_too_large', 'insufficient_memory', 'registry_unavailable', 'hardware_unknown',
]);
export const RUN_OUTCOMES = Object.freeze(['completed', 'refused', 'overloaded', 'cancelled', 'timeout', 'runtime_error', 'halted', 'output_limit_exceeded']);

const ID = /^[a-z0-9][a-z0-9._:/-]{0,127}$/;
const isInt = (n, min = 0) => Number.isSafeInteger(n) && n >= min;
const rank = (r) => RISKS.indexOf(r);
function memoryHeadroom(hardware, policy) {
  if (!isInt(hardware?.memory_mb_available)) return null;
  const reserve = isInt(policy.memory_reserve_mb) ? policy.memory_reserve_mb : 1024;
  return Math.max(0, hardware.memory_mb_available - reserve);
}

const TASK_FIELDS = Object.freeze(['task_id', 'kind', 'risk', 'context_tokens', 'max_output_tokens', 'timeout_ms']);

// setTimeout fires at once above this.
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Validate a task; returns null or a field name. */
export function validateTask(t) {
  if (!t || typeof t !== 'object') return 'task';
  if (typeof t.task_id !== 'string' || !ID.test(t.task_id)) return 'task_id';
  if (typeof t.kind !== 'string' || !ID.test(t.kind)) return 'kind';
  if (!RISKS.includes(t.risk)) return 'risk';
  if (!isInt(t.context_tokens)) return 'context_tokens';
  if (!isInt(t.max_output_tokens, 1)) return 'max_output_tokens';
  if (t.timeout_ms != null && (!isInt(t.timeout_ms, 1) || t.timeout_ms > MAX_TIMER_MS)) return 'timeout_ms';
  return null;
}

/** Is `model` qualified for `kind`? Requires qualified:true AND an evidence reference. */
export function capabilityFor(model, kind) {
  const c = model?.capabilities?.[kind];
  return c && c.qualified === true && typeof c.evidence_ref === 'string' && c.evidence_ref.length > 0 ? c : null;
}

/**
 * Route one task. Returns { ok:true, model_id, memory_mb, reasons, human_review }
 * or { ok:false, code, detail, considered:[{model_id, reason}] }.
 */
export function route(task, { registry, hardware, policy = {} } = {}) {
  const bad = validateTask(task);
  if (bad) return { ok: false, code: 'invalid_task', detail: bad, considered: [] };
  if (!Array.isArray(registry)) return { ok: false, code: 'registry_unavailable', considered: [] };
  const usable = memoryHeadroom(hardware, policy);
  if (usable === null) return { ok: false, code: 'hardware_unknown', considered: [] };
  const allowedKinds = policy.allowed_kinds; // optional allow-list of task kinds the system serves at all
  if (Array.isArray(allowedKinds) && !allowedKinds.includes(task.kind)) return { ok: false, code: 'unsupported_task', detail: task.kind, considered: [] };

  const considered = [];
  const eligible = [];
  for (const m of [...registry].sort((a, b) => String(a?.model_id).localeCompare(String(b?.model_id)))) {
    let reason = null;
    if (!m || typeof m.model_id !== 'string') reason = 'malformed_entry';
    else if (m.licence_qualified !== true) reason = 'licence_not_qualified';
    else if (m.revoked === true) reason = 'model_revoked';
    else if (typeof m.digest !== 'string' || !m.digest) reason = 'revision_not_pinned';
    else if (!capabilityFor(m, task.kind)) reason = 'unsupported_task';
    else if (!RISKS.includes(m.risk_ceiling) || rank(task.risk) > rank(m.risk_ceiling)) reason = 'risk_exceeds_ceiling';
    else if (!isInt(m.max_context_tokens, 1) || task.context_tokens + task.max_output_tokens > m.max_context_tokens) reason = 'context_too_large';
    else if (!isInt(m.memory_mb, 1) || m.memory_mb > usable) reason = 'insufficient_memory';
    considered.push({ model_id: m?.model_id ?? null, reason: reason ?? 'eligible' });
    if (!reason) eligible.push(m);
  }
  if (!eligible.length) {
    // Report the furthest check any model reached; a registry with no licence-qualified,
    // unrevoked model at all is `no_qualified_model`.
    const stage = { malformed_entry: 0, licence_not_qualified: 0, model_revoked: 0, revision_not_pinned: 0, unsupported_task: 1, risk_exceeds_ceiling: 2, context_too_large: 3, insufficient_memory: 4 };
    const furthest = considered.reduce((best, c) => (stage[c.reason] > (stage[best] ?? -1) ? c.reason : best), null);
    const code = !furthest || stage[furthest] === 0 ? 'no_qualified_model' : furthest;
    return { ok: false, code, considered };
  }
  eligible.sort((a, b) => a.memory_mb - b.memory_mb || a.model_id.localeCompare(b.model_id));
  const m = eligible[0];
  const cap = capabilityFor(m, task.kind);
  return {
    ok: true, model_id: m.model_id, model_digest: m.digest, memory_mb: m.memory_mb,
    evidence_ref: cap.evidence_ref, human_review: task.risk === 'high', considered,
  };
}

/* ───────────────────────── scheduler ───────────────────────── */

// No tokenizer packs more: the same bound as runtime.mjs LIMITS.max_output_bytes_per_token.
const MAX_BYTES_PER_TOKEN = 16;

const DEFAULT_LIMITS = Object.freeze({ max_concurrent: 2, max_queue: 8, per_model_concurrency: 1, memory_budget_mb: null, default_timeout_ms: 30_000, max_prompt_bytes: 256 * 1024, queue_timeout_ms: 60_000 });

/**
 * A bounded scheduler. submit() always resolves to a result:
 *   { outcome, task_id, model_id?, model_digest?, code?, text?, finish_reason?, tokens_in?, tokens_out?, queued_ms, run_ms }
 */
export function createScheduler({ registry, hardware, runtime, limits = {}, policy = {}, now = () => Date.now() } = {}) {
  const L = { ...DEFAULT_LIMITS, ...limits };
  for (const k of ['max_concurrent', 'per_model_concurrency', 'default_timeout_ms', 'max_prompt_bytes', 'queue_timeout_ms']) if (!isInt(L[k], 1) || (/timeout/.test(k) && L[k] > MAX_TIMER_MS)) throw new Error(`invalid limit ${k}`);
  if (!isInt(L.max_queue)) throw new Error('invalid limit max_queue');
  if (L.memory_budget_mb != null && !isInt(L.memory_budget_mb)) throw new Error('invalid limit memory_budget_mb');
  const memoryBudget = () => Math.min(L.memory_budget_mb ?? Infinity, memoryHeadroom(hardware, policy) ?? 0);
  if (!runtime || typeof runtime.generate !== 'function') throw new Error('runtime adapter required');
  // A registry that cannot be read routes nothing.
  const models = () => { try { return typeof registry === 'function' ? registry() : registry; } catch { return null; } };

  const queue = []; // { job }
  const running = new Map(); // task_id → job
  const resident = new Map(); // model_id → { digest, memory_mb, active }
  let halted = false;
  const stats = { submitted: 0, completed: 0, refused: 0, overloaded: 0, cancelled: 0, timeout: 0, runtime_error: 0, halted: 0, output_limit_exceeded: 0, peak_running: 0, peak_queue: 0, peak_memory_mb: 0 };

  const memoryInUse = () => [...resident.values()].reduce((s, r) => s + r.memory_mb, 0);
  const finish = (job, result) => {
    if (job.done) return;
    job.done = true;
    clearTimeout(job.timer);
    clearTimeout(job.queueTimer);
    if (job.onAbort && job.signal) job.signal.removeEventListener('abort', job.onAbort);
    stats[result.outcome] = (stats[result.outcome] ?? 0) + 1;
    job.resolve({ task_id: job.task?.task_id ?? null, model_id: job.route?.model_id ?? null, queued_ms: (job.started ?? now()) - job.enqueued, run_ms: job.started != null ? now() - job.started : 0, ...result });
  };
  const stop = (job, outcome) => {
    if (job.done) return;
    finish(job, { outcome, code: outcome });
    job.ctl.abort(new Error(outcome));
  };

  // A model may start if its per-model slots allow and its memory is resident or fits.
  const canStart = (job) => {
    if (running.size >= L.max_concurrent) return false;
    const { model_id, model_digest, memory_mb } = job.route;
    const r = resident.get(model_id);
    const sameReservation = r && r.digest === model_digest && r.memory_mb === memory_mb;
    if (r?.active && (!sameReservation || r.active >= L.per_model_concurrency)) return false;
    if (r && !sameReservation) resident.delete(model_id);
    const required = sameReservation ? 0 : memory_mb;
    // Evict idle resident models to make room (deterministic: by id).
    let free = memoryBudget() - memoryInUse();
    if (required <= free) return true;
    for (const [id, rr] of [...resident.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (id !== model_id && rr.active === 0) {
        resident.delete(id); free += rr.memory_mb;
        if (required <= free) return true;
      }
    }
    return false;
  };

  const pump = () => {
    if (halted) return;
    for (let i = 0; i < queue.length && running.size < L.max_concurrent;) {
      const job = queue[i];
      // Re-route at start: the registry may have changed while the job waited (a revoked
      // licence or capability, a lowered ceiling). A job whose route no longer holds is refused.
      const r = route(job.task, { registry: models(), hardware, policy });
      if (!r.ok || r.memory_mb > memoryBudget()) { queue.splice(i, 1); job.route = null; finish(job, { outcome: 'refused', code: r.ok ? 'insufficient_memory' : r.code, detail: 'revalidated_at_start' }); continue; }
      job.route = r;
      if (canStart(job)) { queue.splice(i, 1); start(job); } else i++;
    }
  };

  const start = (job) => {
    clearTimeout(job.queueTimer);
    job.started = now();
    if (!resident.has(job.route.model_id)) resident.set(job.route.model_id, { digest: job.route.model_digest, memory_mb: job.route.memory_mb, active: 0 });
    resident.get(job.route.model_id).active++;
    running.set(job.task.task_id, job);
    stats.peak_running = Math.max(stats.peak_running, running.size);
    stats.peak_memory_mb = Math.max(stats.peak_memory_mb, memoryInUse());
    const ctl = new AbortController();
    job.ctl = ctl;
    const timeoutMs = job.task.timeout_ms ?? L.default_timeout_ms;
    // The slot and the model's memory are held until the runtime actually settles, even after a
    // timeout or cancellation has already been reported: a runtime that ignores its signal keeps
    // its resources counted (reported as `stuck`), so limits are never exceeded by abandoned work.
    const launched = performance.now();
    // A runtime that blocks this thread settles before the timer can fire.
    const late = () => { if (performance.now() - launched > timeoutMs) stop(job, 'timeout'); };
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      running.delete(job.task.task_id);
      const r = resident.get(job.route.model_id);
      if (r) r.active = Math.max(0, r.active - 1);
      queueMicrotask(pump);
    };
    job.timer = setTimeout(() => stop(job, 'timeout'), timeoutMs);
    let p;
    try {
      p = Promise.resolve(runtime.generate({ model_id: job.route.model_id, model_digest: job.route.model_digest, prompt: job.prompt, max_tokens: job.task.max_output_tokens, signal: ctl.signal }));
    } catch (e) { p = Promise.reject(e); }
    p.then((out) => {
      late();
      if (job.done) return release();
      if (!out || typeof out.text !== 'string' || !isInt(out.tokens_in) || !isInt(out.tokens_out)) { finish(job, { outcome: 'runtime_error', code: 'malformed_runtime_output' }); }
      // The token count is the adapter's own claim; the size of the text is not.
      else if (out.tokens_out > job.task.max_output_tokens || new TextEncoder().encode(out.text).length > job.task.max_output_tokens * MAX_BYTES_PER_TOKEN) { finish(job, { outcome: 'output_limit_exceeded', code: 'output_limit_exceeded', tokens_out: out.tokens_out }); }
      else finish(job, { outcome: 'completed', text: out.text, tokens_in: out.tokens_in, tokens_out: out.tokens_out, finish_reason: out.finish_reason ?? null, model_digest: job.route.model_digest, human_review: job.route.human_review, evidence_ref: job.route.evidence_ref });
      release();
    }, (err) => {
      late();
      if (job.done) return release();
      finish(job, { outcome: 'runtime_error', code: 'runtime_error', detail: String(err?.message ?? err).slice(0, 200) });
      release();
    });
  };

  function submit(input, options) {
    const { prompt = '', signal } = options ?? {};
    stats.submitted++;
    // A copy: a caller that edits its task later must not raise its limits or
    // change the id its slot is held under.
    let task = input;
    if (input && typeof input === 'object') {
      try { task = Object.freeze(Object.fromEntries(TASK_FIELDS.map((k) => [k, input[k]]))); } catch { task = null; }
    }
    return new Promise((resolve) => {
      const job = { task, prompt, signal, resolve, enqueued: now(), done: false };
      if (halted) return finish(job, { outcome: 'halted', code: 'halted' });
      if (typeof prompt !== 'string' || new TextEncoder().encode(prompt).length > L.max_prompt_bytes) return finish(job, { outcome: 'refused', code: 'prompt_too_large' });
      if (signal != null && typeof signal.addEventListener !== 'function') return finish(job, { outcome: 'refused', code: 'invalid_signal' });
      if (signal?.aborted) return finish(job, { outcome: 'cancelled', code: 'cancelled_before_start' });
      if (isInt(task?.context_tokens) && new TextEncoder().encode(prompt).length > task.context_tokens * MAX_BYTES_PER_TOKEN) return finish(job, { outcome: 'refused', code: 'prompt_exceeds_context_tokens' });
      const r = route(task, { registry: models(), hardware, policy });
      if (!r.ok) return finish(job, { outcome: 'refused', code: r.code, detail: r.detail ?? null });
      if (r.memory_mb > memoryBudget()) return finish(job, { outcome: 'refused', code: 'insufficient_memory' });
      if (running.has(task.task_id) || queue.some((q) => q.task.task_id === task.task_id)) return finish(job, { outcome: 'refused', code: 'duplicate_task_id' });
      job.route = r;
      if (signal) {
        job.onAbort = () => {
          const qi = queue.indexOf(job);
          if (qi >= 0) { queue.splice(qi, 1); finish(job, { outcome: 'cancelled', code: 'cancelled_in_queue' }); return; }
          if (job.ctl) stop(job, 'cancelled');
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      // Overload: start now, or queue within the bound, or refuse at once.
      if (running.size < L.max_concurrent && queue.length === 0 && canStart(job)) return start(job);
      if (queue.length >= L.max_queue) return finish(job, { outcome: 'overloaded', code: 'queue_full' });
      queue.push(job);
      // Bounded wait: a queued job that has not started within queue_timeout_ms resolves as
      // overloaded/queue_timeout, so a stuck runtime holding every slot cannot strand the queue.
      job.queueTimer = setTimeout(() => {
        const qi = queue.indexOf(job);
        if (qi >= 0) { queue.splice(qi, 1); finish(job, { outcome: 'overloaded', code: 'queue_timeout' }); }
      }, L.queue_timeout_ms);
      stats.peak_queue = Math.max(stats.peak_queue, queue.length);
      pump();
    });
  }

  /** Stop accepting work, cancel the queue, abort running tasks. */
  function halt() {
    halted = true;
    for (const job of queue.splice(0)) finish(job, { outcome: 'halted', code: 'halted' });
    for (const job of running.values()) stop(job, 'halted');
  }

  const snapshot = () => ({ running: running.size, stuck: [...running.values()].filter((j) => j.done).length, queued: queue.length, memory_in_use_mb: memoryInUse(), memory_budget_mb: memoryBudget(), resident: [...resident.keys()].sort(), halted, stats: { ...stats } });
  /** Resolves when nothing is running or queued. */
  const idle = () => new Promise((res) => { const t = () => (running.size || queue.length ? setTimeout(t, 1) : res()); t(); });
  return { submit, halt, snapshot, idle, limits: { ...L, memory_budget_mb: memoryBudget() } };
}

/**
 * Deterministic mock runtime for tests and the benchmark harness. It loads and
 * runs nothing: `respond(req)` decides the text. Honours `signal`.
 * options: { latency_ms | latency(req), respond(req), fail(req) → Error|null, tokens(text) }
 */
export function createMockRuntime({ latency_ms = 1, latency, respond = () => 'ok', fail = () => null, tokens = (s) => Math.ceil(new TextEncoder().encode(s).length / 4), name = 'mock' } = {}) {
  const calls = [];
  return {
    name, kind: 'mock', calls,
    generate(req) {
      calls.push({ model_id: req.model_id, max_tokens: req.max_tokens });
      return new Promise((resolve, reject) => {
        if (req.signal?.aborted) return reject(new Error('aborted'));
        const ms = typeof latency === 'function' ? latency(req) : latency_ms;
        const t = setTimeout(() => {
          const err = fail(req);
          if (err) return reject(err);
          const text = String(respond(req));
          resolve({ text, tokens_in: tokens(req.prompt ?? ''), tokens_out: tokens(text) });
        }, ms);
        req.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
      });
    },
  };
}
