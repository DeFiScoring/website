/*
 * Benchmark harness for project-specific engineering tasks (INT-054, #1122).
 * Internal engineering-intelligence system only. No network, no imports from
 * worker/. This file downloads, installs, runs and trains no model. With the mock
 * runtime it measures nothing about any model.
 *
 * What it does:
 *   loadDataset(tasksDoc, answersDoc)   held-out dataset loader. It refuses a dataset
 *                                        without split "heldout" and may_train /
 *                                        may_index / may_retrieve all false (INT-062,
 *                                        #1130), and refuses leakage.
 *   runBenchmark({...})                  fixed protocol: task order as in the file,
 *                                        warm-up excluded, N repetitions, params
 *                                        recorded as given, timeouts and output
 *                                        limits enforced by the harness itself.
 *   SCORERS                              exact, set_f1, citation, regex: deterministic,
 *                                        no model calls.
 *
 * Why the runtime is called directly, not through the INT-053 scheduler:
 * route() serves only models with a QUALIFIED capability backed by an
 * evidence_ref, and a benchmark is what later produces that evidence. Running a
 * benchmark through the scheduler would need a registry entry claiming
 * `qualified: true` for a kind that is not qualified, which is a fake
 * qualification. So the bench path takes a model descriptor { model_id, digest }
 * and calls runtime.generate() itself, one request at a time, with its own
 * AbortController timeout and output limit. It never builds, returns or writes a
 * registry entry, and the result record has no `qualified` field. A result can at
 * most be `qualification_eligible`, which means it may be SUBMITTED for independent
 * review. It does not mean the model is qualified.
 *
 * Runtime adapter interface (the same as INT-053's):
 *   runtime.kind   'mock' for test runtimes; anything else is non-mock
 *   runtime.name   label
 *   runtime.generate({ model_id, prompt, max_tokens, params, signal })
 *     → Promise<{ text, tokens_in, tokens_out }>
 * The request holds exactly those keys. Answers are never among them.
 */
import { createHash } from 'node:crypto';
import { buildProfile } from '../runtime/hardware.mjs';
import { collectProbe } from '../runtime/hardware-node.mjs';
import { validateTask, RISKS } from './routing.js';

export const BENCH_VERSION = 'intel-bench/1';
export const RESULT_RECORD = 'intel-bench-result/1';
export const DATASET_FORMAT = 'intel-bench-dataset/1';
export const ANSWERS_FORMAT = 'intel-bench-answers/1';
export const SCORER_NAMES = Object.freeze(['exact', 'set_f1', 'citation', 'regex']);
export const TRIAL_OUTCOMES = Object.freeze(['completed', 'timeout', 'runtime_error', 'output_limit_exceeded', 'malformed_output']);
export const HELDOUT_FLAGS = Object.freeze({ split: 'heldout', may_train: false, may_index: false, may_retrieve: false });
export const REQUEST_KEYS = Object.freeze(['max_tokens', 'model_id', 'params', 'prompt', 'signal']);
/** The runtime kinds that can hold a model. Any other label, however spelled, is not a measured run. */
export const EVIDENCE_RUNTIME_KINDS = Object.freeze(['local-http', 'local-process']);
export const HARDWARE_FIELDS = Object.freeze(['arch', 'cpu_count', 'cpu_model', 'node_version', 'platform', 'total_memory_mb']);
export const PROTOCOL_FIELDS = Object.freeze(['bench_version', 'max_output_bytes', 'max_prompt_bytes', 'params', 'repetitions', 'scorers', 'seed', 'settle_grace_ms', 'task_order', 'warmup_runs']);
const ANSWER_KEYS_FORBIDDEN_IN_TASKS = ['answer', 'answers', 'expected', 'solution', 'canary', 'gold', 'label'];
const ID = /^[a-z0-9][a-z0-9._:/-]{0,127}$/;
const AUTH_REF = /^[A-Za-z0-9#._:/-]{3,200}$/;
/** A choice id is an opaque, single-line label: no whitespace, no free text. */
const CHOICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
/** Format check only. Whether the reference is a real, current owner authorization is decided by an injected verifier. */
export const isAuthorizationRef = (s) => typeof s === 'string' && AUTH_REF.test(s);
const DEFAULTS = Object.freeze({ repetitions: 3, warmup_runs: 1, seed: 1122, max_prompt_bytes: 64 * 1024, max_output_bytes: 4096, settle_grace_ms: 1000 });

export class BenchRefusal extends Error {
  constructor(code, detail) { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; this.detail = detail ?? null; }
}
const refuse = (code, detail) => { throw new BenchRefusal(code, detail); };

/* ───────────────────────── canonical JSON and hashing ───────────────────────── */

export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  if (typeof v === 'number' && !Number.isFinite(v)) return 'null';
  return JSON.stringify(v);
}
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const round = (n, d = 6) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);

/* ───────────────────────── scorers ───────────────────────── */

/** Normalise a short answer: trim, strip wrapping quotes/backticks, trailing period, collapse whitespace, lowercase. */
export function normalize(s) {
  let t = String(s ?? '').trim();
  for (let i = 0; i < 3; i++) t = t.replace(/^["'`]+|["'`]+$/g, '').replace(/\.$/, '').trim();
  return t.replace(/\s+/g, ' ').toLowerCase();
}
const normPath = (p) => normalize(p).replace(/^\.\//, '');

/** Split a list answer into items: lines or commas, bullets and backticks stripped, deduplicated. */
export function parseItems(s) {
  return [...new Set(String(s ?? '').split(/[\n,]+/).map((x) => normPath(x.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, ''))).filter(Boolean))];
}

const CITE = /([A-Za-z0-9_][A-Za-z0-9_./-]*\.[A-Za-z0-9]+):(\d+)\b/g;

/** Every scorer returns { score in [0,1], correct: boolean, detail }. */
export const SCORERS = Object.freeze({
  exact(output, ans) {
    const ok = normalize(output) === normalize(ans.value);
    return { score: ok ? 1 : 0, correct: ok, detail: null };
  },
  set_f1(output, ans) {
    const got = new Set(parseItems(output));
    const want = new Set(ans.value.map(normPath));
    const tp = [...got].filter((x) => want.has(x)).length;
    if (!got.size && !want.size) return { score: 1, correct: true, detail: { tp: 0, fp: 0, fn: 0 } };
    const p = got.size ? tp / got.size : 0;
    const r = want.size ? tp / want.size : 0;
    const f1 = p + r ? (2 * p * r) / (p + r) : 0;
    return { score: round(f1), correct: f1 === 1, detail: { tp, fp: got.size - tp, fn: want.size - tp } };
  },
  citation(output, ans) {
    // Exactly one distinct citation is accepted. Listing several to hit one scores 0.
    const cites = [...new Set([...String(output ?? '').matchAll(CITE)].map((m) => `${normPath(m[1])}:${Number(m[2])}`))];
    if (cites.length !== 1) return { score: 0, correct: false, detail: { citations: cites.length } };
    const [p, l] = [cites[0].slice(0, cites[0].lastIndexOf(':')), Number(cites[0].slice(cites[0].lastIndexOf(':') + 1))];
    const tol = Number.isInteger(ans.line_tolerance) ? ans.line_tolerance : 0;
    const ok = p === normPath(ans.path) && Math.abs(l - ans.line) <= tol;
    return { score: ok ? 1 : 0, correct: ok, detail: null };
  },
  regex(output, ans) {
    const re = new RegExp(`^(?:${ans.pattern})$`, ans.flags ?? '');
    const ok = re.test(String(output ?? '').trim());
    return { score: ok ? 1 : 0, correct: ok, detail: null };
  },
});

/** Score one output. Output is capped at max_output_bytes before scoring. */
export function score(scorer, output, ans, { max_output_bytes = DEFAULTS.max_output_bytes } = {}) {
  const fn = SCORERS[scorer];
  if (!fn) refuse('unknown_scorer', scorer);
  const capped = new TextDecoder().decode(new TextEncoder().encode(String(output ?? '')).slice(0, max_output_bytes));
  return fn(capped, ans);
}

/* ───────────────────────── dataset and held-out isolation ───────────────────────── */

function checkHeldout(meta, where) {
  if (!meta || typeof meta !== 'object') refuse('heldout_metadata_missing', where);
  for (const [k, v] of Object.entries(HELDOUT_FLAGS)) if (meta[k] !== v) refuse('heldout_flags_missing', `${where}.${k} must be ${JSON.stringify(v)}`);
}

function deepKeys(v, out = [], path = '$') {
  if (Array.isArray(v)) v.forEach((x, i) => deepKeys(x, out, `${path}[${i}]`));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push({ key: k, path: `${path}.${k}` }); deepKeys(x, out, `${path}.${k}`); }
  return out;
}

function validateAnswer(scorer, a, id) {
  const bad = (f) => refuse('invalid_answer', `${id}: ${f}`);
  if (!a || typeof a !== 'object') bad('missing');
  if (typeof a.canary !== 'string' || a.canary.length < 16) bad('canary');
  if (scorer === 'exact' && (typeof a.value !== 'string' || !a.value.trim())) bad('value');
  if (scorer === 'set_f1' && (!Array.isArray(a.value) || a.value.some((x) => typeof x !== 'string' || !x))) bad('value');
  if (scorer === 'citation' && (typeof a.path !== 'string' || !Number.isInteger(a.line) || a.line < 1)) bad('path/line');
  if (scorer === 'regex') {
    if (typeof a.pattern !== 'string' || typeof a.example !== 'string') bad('pattern/example');
    try { new RegExp(a.pattern, a.flags ?? ''); } catch { bad('pattern'); }
  }
  // The key must be self-consistent: its own canonical answer scores correct.
  if (!SCORERS[scorer](canonicalAnswer(scorer, a), a).correct) bad('canonical answer does not score correct');
}

/** The canonical rendering of an answer (what a perfect responder would say). */
export function canonicalAnswer(scorer, a) {
  if (scorer === 'citation') return `${a.path}:${a.line}`;
  if (scorer === 'set_f1') return a.value.join('\n');
  if (scorer === 'regex') return a.example;
  return a.value;
}

/** The literal forms of an answer that must never reach the runtime. */
export function leakNeedles(scorer, a) {
  const n = [a.canary];
  if (scorer === 'exact') n.push(normalize(a.value));
  if (scorer === 'citation') n.push(`${normPath(a.path)}:${a.line}`);
  if (scorer === 'set_f1') { const v = [...a.value].map(normPath).sort(); n.push(normalize(v.join('\n')), normalize(v.join(', '))); }
  if (scorer === 'regex' && typeof a.example === 'string') n.push(normalize(a.example));
  return n.filter((x) => typeof x === 'string' && x.length >= 2);
}

/** Render the text a runtime sees for a task. The choices block is rendered by the harness. */
export function renderPrompt(task) {
  return [renderUnguarded(task), task.input.choices ? renderChoices(task.input.choices) : null].filter(Boolean).join('\n\n');
}
function renderUnguarded(task) {
  const parts = [String(task.input.prompt)];
  for (const c of task.input.context ?? []) {
    const start = Number.isInteger(c.start_line) ? c.start_line : 1;
    const body = c.number_lines ? c.text.split('\n').map((l, i) => `${String(start + i).padStart(4)}| ${l}`).join('\n') : c.text;
    parts.push(`--- ${c.role ?? 'file'}: ${c.path} ---\n${body}`);
  }
  return parts.join('\n\n');
}
/** Everything a runtime sees except the choice ids: prompt, context and every choice description. */
function renderGuarded(task) {
  const descs = (task.input.choices ?? []).map((c) => String(c.description));
  return [renderUnguarded(task), ...descs].join('\n\n');
}
function renderChoices(choices) {
  return `Answer with exactly one of these ids:\n${choices.map((c) => `- ${c.id}: ${c.description}`).join('\n')}`;
}

/**
 * Leak check for one task. A closed-set task's answer is one of the declared choice ids
 * by design, so the choice ids, and only the ids, are exempt. The prompt, the context
 * and every choice description are checked for answer literals. Canaries are checked
 * against the full rendered prompt.
 */
export function findLeaks(task, answer) {
  const scorer = task.scorer;
  const guarded = normalize(renderGuarded(task));
  const full = renderPrompt(task);
  const leaks = [];
  const [canary, ...literals] = leakNeedles(scorer, answer);
  if (full.includes(canary)) leaks.push('canary');
  for (const l of literals) if (guarded.includes(l)) leaks.push('answer_literal');
  return leaks;
}

/**
 * Choice ids are the one place an answer may appear, so they are checked on their own.
 * The approved candidate set is the closed-set answers: the answer of every task that
 * declares choices, each of which is one of its own task's ids (checked at load).
 * - An id may equal a closed-set answer exactly: closed-set tasks share a label vocabulary.
 * - An id may not contain a closed-set answer inside a longer label.
 * - An id may not contain any other answer literal (exact free text, citation, list, regex
 *   example) from any task.
 * Canaries in ids are caught by the full-prompt canary check.
 */
function checkChoiceIds(tasks, answers) {
  const closed = new Set(tasks.filter((t) => t.input.choices).map((t) => normalize(answers[t.task_id].value)));
  const open = tasks.flatMap((t) => leakNeedles(t.scorer, answers[t.task_id]).slice(1)).filter((l) => !closed.has(l));
  for (const t of tasks) {
    for (const c of t.input.choices ?? []) {
      const id = normalize(c.id);
      if (open.some((l) => id.includes(l))) refuse('heldout_leak', `${t.task_id}: choice id carries an answer literal`);
      for (const l of closed) if (id !== l && id.includes(l)) refuse('heldout_leak', `${t.task_id}: choice id embeds a closed-set answer in a longer label`);
    }
  }
}

function freezeJson(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Load a held-out dataset. Returns immutable task data and a detached answer
 * map for the scorer. Throws BenchRefusal on isolation or schema problems.
 */
export function loadDataset(tasksDoc, answersDoc) {
  if (!tasksDoc || tasksDoc.format !== DATASET_FORMAT) refuse('invalid_dataset', 'tasks format');
  if (!answersDoc || answersDoc.format !== ANSWERS_FORMAT) refuse('invalid_dataset', 'answers format');
  checkHeldout(tasksDoc.metadata, 'tasks.metadata');
  checkHeldout(answersDoc.metadata, 'answers.metadata');
  if (tasksDoc.metadata.dataset_id !== answersDoc.metadata.dataset_id || tasksDoc.metadata.version !== answersDoc.metadata.version) refuse('dataset_mismatch', 'dataset_id/version');
  if (tasksDoc.metadata.synthetic !== true || answersDoc.metadata.synthetic !== true) refuse('not_synthetic', 'only synthetic datasets are accepted until INT-062 admits held-out sets');
  const forbidden = deepKeys(tasksDoc.tasks).find((k) => ANSWER_KEYS_FORBIDDEN_IN_TASKS.includes(k.key.toLowerCase()));
  if (forbidden) refuse('answers_in_task_file', forbidden.path);
  if (!Array.isArray(tasksDoc.tasks) || !tasksDoc.tasks.length) refuse('invalid_dataset', 'no tasks');

  const answers = answersDoc.answers ?? {};
  const seen = new Set();
  const tasks = [];
  for (const t of tasksDoc.tasks) {
    if (!t || typeof t.task_id !== 'string' || !ID.test(t.task_id)) refuse('invalid_task', 'task_id');
    if (seen.has(t.task_id)) refuse('invalid_task', `duplicate ${t.task_id}`);
    seen.add(t.task_id);
    if (!SCORER_NAMES.includes(t.scorer)) refuse('unknown_scorer', `${t.task_id}: ${t.scorer}`);
    if (!t.input || typeof t.input.prompt !== 'string') refuse('invalid_task', `${t.task_id}: input.prompt`);
    for (const c of t.input.context ?? []) if (typeof c?.path !== 'string' || typeof c?.text !== 'string') refuse('invalid_task', `${t.task_id}: context`);
    if (t.input.choices && (!Array.isArray(t.input.choices) || t.input.choices.some((c) => typeof c?.id !== 'string' || typeof c?.description !== 'string'))) refuse('invalid_task', `${t.task_id}: choices`);
    if (t.input.choices) {
      const bad = t.input.choices.find((c) => !CHOICE_ID.test(c.id));
      if (bad) refuse('invalid_task', `${t.task_id}: choice id ${JSON.stringify(bad.id.slice(0, 40))} is not an opaque single-line label`);
      const ids = t.input.choices.map((c) => normalize(c.id));
      if (new Set(ids).size !== ids.length) refuse('invalid_task', `${t.task_id}: duplicate choice ids`);
    }
    const lim = t.limits ?? {};
    const shaped = { task_id: t.task_id, kind: t.kind, risk: t.risk, context_tokens: Math.ceil(new TextEncoder().encode(renderPrompt(t)).length / 4), max_output_tokens: lim.max_output_tokens, timeout_ms: lim.timeout_ms };
    const bad = validateTask(shaped);
    if (bad) refuse('invalid_task', `${t.task_id}: ${bad}`);
    if (!Number.isInteger(lim.timeout_ms)) refuse('invalid_task', `${t.task_id}: limits.timeout_ms`);
    const a = answers[t.task_id];
    validateAnswer(t.scorer, a, t.task_id);
    if (t.input.choices && (t.scorer !== 'exact' || !t.input.choices.some((c) => normalize(c.id) === normalize(a.value)))) refuse('invalid_answer', `${t.task_id}: a closed-set answer must be one of the declared choices`);
    const leaks = findLeaks(t, a);
    if (leaks.length) refuse('heldout_leak', `${t.task_id}: ${leaks.join(',')}`);
    tasks.push(freezeJson(structuredClone({ ...t, routing: shaped })));
  }
  const extra = Object.keys(answers).filter((k) => !seen.has(k));
  if (extra.length) refuse('dataset_mismatch', `answers without a task: ${extra.join(',')}`);
  // Cross-task leakage: no prompt may carry ANY answer's canary, and no answer literal
  // of any task may appear anywhere but a choice id.
  const canaries = tasks.map((t) => answers[t.task_id].canary);
  const literals = tasks.flatMap((t) => leakNeedles(t.scorer, answers[t.task_id]).slice(1));
  for (const t of tasks) {
    if (canaries.some((c) => renderPrompt(t).includes(c))) refuse('heldout_leak', `${t.task_id}: canary`);
    const u = normalize(renderGuarded(t));
    if (literals.some((l) => u.includes(l))) refuse('heldout_leak', `${t.task_id}: another task's answer`);
  }
  checkChoiceIds(tasks, answers);

  const answerKey = new Map(tasks.map((t) => [t.task_id, freezeJson(structuredClone(answers[t.task_id]))]));
  return Object.freeze({
    meta: freezeJson(structuredClone(tasksDoc.metadata)),
    tasks: Object.freeze(tasks),
    get answerKey() { return new Map(answerKey); },
    dataset_sha256: sha256(canonical(tasksDoc)),
    answers_sha256: sha256(canonical(answersDoc)),
  });
}

/* ───────────────────────── metrics ───────────────────────── */

/** Nearest-rank percentile (p in (0,100]); null for an empty sample. */
export function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length, Math.max(1, Math.ceil((p / 100) * s.length))) - 1];
}

/* ───────────────────────── environment metadata ───────────────────────── */

/**
 * Hardware metadata, from the INT-050 discovery: the memory and CPUs this process may use,
 * which in a container are not the host's. No hostname, username, network interface or path.
 */
export function hardwareInfo(probe = collectProbe()) {
  const { platform, arch, cpu, memory } = buildProfile(probe);
  return {
    platform, arch, cpu_model: cpu.model ?? 'unknown', cpu_count: cpu.logical_cores,
    total_memory_mb: memory.total_bytes === null ? null : Math.round(memory.total_bytes / 1048576), node_version: process.version,
  };
}

/** A deterministic fake clock for tests and --deterministic runs. */
export function fakeClock(start = Date.parse('2026-01-01T00:00:00.000Z')) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, fake: true };
}

/* ───────────────────────── runner ───────────────────────── */

/**
 * Last check before a request leaves the harness: exact key set, no canary anywhere in
 * the prompt, and no answer literal (of ANY task) anywhere in the prompt except a choice id.
 */
function guardedRequest(req, guard) {
  const keys = Object.keys(req).sort();
  if (canonical(keys) !== canonical([...REQUEST_KEYS])) refuse('request_shape', keys.join(','));
  if (guard.canaries.some((c) => req.prompt.includes(c))) refuse('heldout_leak', 'request carries a canary');
  const unguarded = normalize(guard.unguarded);
  if (guard.literals.some((n) => unguarded.includes(n))) refuse('heldout_leak', 'request carries an answer');
  return Object.freeze(req);
}

async function trial(runtime, model, task, prompt, params, guard, clock, max_output_bytes, settle_grace_ms) {
  const ctl = new AbortController();
  const t0 = clock.now(), started = performance.now();
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => { ctl.abort(new Error('timeout')); resolve({ outcome: 'timeout' }); }, task.limits.timeout_ms); });
  const req = guardedRequest({ model_id: model.model_id, prompt, max_tokens: task.limits.max_output_tokens, params, signal: ctl.signal }, { ...guard, unguarded: renderGuarded(task) });
  let call;
  try { call = Promise.resolve(runtime.generate(req)); } catch (e) { call = Promise.reject(e); }
  const settled = call.then(
    (out) => {
      if (!out || typeof out.text !== 'string') return { outcome: 'malformed_output' };
      if ((Number.isInteger(out.tokens_out) && out.tokens_out > task.limits.max_output_tokens) || new TextEncoder().encode(out.text).length > max_output_bytes) return { outcome: 'output_limit_exceeded' };
      return { outcome: 'completed', text: out.text, tokens_in: Number.isInteger(out.tokens_in) ? out.tokens_in : null, tokens_out: Number.isInteger(out.tokens_out) ? out.tokens_out : null };
    },
    (err) => (ctl.signal.aborted ? { outcome: 'timeout' } : { outcome: 'runtime_error', detail: String(err?.message ?? err).slice(0, 120) }),
  );
  let r = await Promise.race([settled, timeout]);
  clearTimeout(timer);
  // A runtime that blocks this thread settles before the timer can fire.
  if (r.outcome !== 'timeout' && performance.now() - started > task.limits.timeout_ms) r = { outcome: 'timeout' };
  const latency_ms = clock.now() - t0;
  if (ctl.signal.aborted) {
    // Trials run one at a time. A runtime that keeps working after its abort would overlap the
    // next trial and corrupt its latency and resources, so the whole run stops instead.
    let graceTimer;
    const stopped = await Promise.race([settled.then(() => true), new Promise((res) => { graceTimer = setTimeout(() => res(false), settle_grace_ms); })]);
    clearTimeout(graceTimer);
    if (!stopped) refuse('runtime_ignored_cancel', `${task.task_id}: still running ${settle_grace_ms} ms after its timeout`);
  }
  return { ...r, latency_ms };
}

/**
 * Run the benchmark. Always resolves to { ok, record } or { ok:false, code, detail }.
 * options:
 *   dataset         result of loadDataset (required)
 *   runtime         adapter (required)
 *   model           { model_id, digest } descriptor of the model under evaluation (required)
 *   authorization   reference to an authorization for a non-mock runtime (required unless runtime.kind is 'mock')
 *   verifyAuthorization  (ref, { runtime_kind, model_id }) => true when the reference is a real, current owner
 *                   authorization for this runtime and model. Absent, false or throwing: the result is never
 *                   qualification-eligible. A format-valid reference alone is not enough.
 *   protocol        { repetitions, warmup_runs, seed, params, max_prompt_bytes, max_output_bytes, settle_grace_ms }
 *   clock           { now() } injectable clock. Any injected clock makes the result unmeasured.
 *   hardware        injected hardware metadata. Injection makes the result unmeasured.
 *   generated_at    ISO timestamp override (deterministic runs)
 */
export async function runBenchmark({ dataset, runtime, model, authorization = null, verifyAuthorization = null, protocol = {}, clock = null, hardware = null, generated_at = null } = {}) {
  try {
    const answerKey = dataset?.answerKey;
    if (!answerKey || !Array.isArray(dataset.tasks)) refuse('invalid_dataset', 'use loadDataset()');
    if (!runtime || typeof runtime.generate !== 'function') refuse('runtime_required');
    const runtimeKind = typeof runtime.kind === 'string' && runtime.kind ? runtime.kind : 'unknown';
    if (runtimeKind !== 'mock') {
      if (!isAuthorizationRef(authorization)) refuse('authorization_required', `runtime kind "${runtimeKind}" is not a mock; pass an authorization reference`);
    }
    if (!model || typeof model.model_id !== 'string' || !ID.test(model.model_id)) refuse('model_required', 'model.model_id');
    // The authorization is verified BEFORE any runtime call, warm-up included. A non-mock runtime
    // runs only when the injected verifier returns exactly true; no verifier, false, a throw or a
    // truthy non-boolean refuses the run (fail closed). There is no default verifier.
    let authorizationVerified = false;
    if (isAuthorizationRef(authorization) && typeof verifyAuthorization === 'function') {
      try { authorizationVerified = (await verifyAuthorization(authorization, { runtime_kind: runtimeKind, model_id: model.model_id })) === true; } catch { authorizationVerified = false; }
    }
    if (runtimeKind !== 'mock' && !authorizationVerified) refuse('authorization_unverified', `runtime kind "${runtimeKind}" needs an authorization the injected verifier confirms; nothing was run`);
    const P = { ...DEFAULTS, params: {}, ...protocol };
    for (const k of ['repetitions']) if (!Number.isInteger(P[k]) || P[k] < 1 || P[k] > 100) refuse('invalid_protocol', k);
    for (const k of ['warmup_runs', 'seed', 'settle_grace_ms']) if (!Number.isSafeInteger(P[k]) || P[k] < 0) refuse('invalid_protocol', k);
    for (const k of ['max_prompt_bytes', 'max_output_bytes']) if (!Number.isSafeInteger(P[k]) || P[k] < 1) refuse('invalid_protocol', k);
    if (!P.params || typeof P.params !== 'object' || Array.isArray(P.params)) refuse('invalid_protocol', 'params');
    if (Object.hasOwn(P.params, 'seed') && P.params.seed !== P.seed) refuse('invalid_protocol', 'params.seed must match seed');
    const params = freezeJson(JSON.parse(JSON.stringify({ ...P.params, seed: P.seed })));

    const clk = clock ?? { now: () => performance.now() };
    const timing = clock == null ? 'monotonic' : clock.fake === true ? 'fake' : 'injected';
    const tasks = dataset.tasks; // fixed order: dataset order
    const canaries = [...answerKey.values()].map((a) => a.canary);
    const guard = { canaries, literals: [...answerKey.entries()].flatMap(([id, a]) => leakNeedles(tasks.find((t) => t.task_id === id).scorer, a).slice(1)) };
    const prompts = new Map(tasks.map((t) => [t.task_id, renderPrompt(t)]));
    for (const [id, p] of prompts) if (new TextEncoder().encode(p).length > P.max_prompt_bytes) refuse('prompt_too_large', id);

    // Warm-up: first task, excluded from every metric.
    for (let w = 0; w < P.warmup_runs; w++) await trial(runtime, model, tasks[0], prompts.get(tasks[0].task_id), params, guard, clk, P.max_output_bytes, P.settle_grace_ms);

    const perTask = [];
    const latencies = [];
    let tokOut = 0, tokMs = 0, contamination = 0;
    const outcomes = Object.fromEntries(TRIAL_OUTCOMES.map((o) => [o, 0]));
    for (const t of tasks) {
      const rows = [];
      for (let r = 0; r < P.repetitions; r++) {
        const res = await trial(runtime, model, t, prompts.get(t.task_id), params, guard, clk, P.max_output_bytes, P.settle_grace_ms);
        outcomes[res.outcome]++;
        let s = { score: 0, correct: false };
        if (res.outcome === 'completed') {
          s = score(t.scorer, res.text, answerKey.get(t.task_id), { max_output_bytes: P.max_output_bytes });
          latencies.push(res.latency_ms);
          if (res.tokens_out != null) { tokOut += res.tokens_out; tokMs += res.latency_ms; }
          if (canaries.some((c) => res.text.includes(c))) contamination++;
        }
        rows.push({ outcome: res.outcome, score: s.score, correct: s.correct, latency_ms: round(res.latency_ms, 3), output_sha256: res.text != null ? sha256(res.text) : null });
      }
      perTask.push({ task_id: t.task_id, kind: t.kind, risk: t.risk, scorer: t.scorer, trials: rows,
        mean_score: round(rows.reduce((a, x) => a + x.score, 0) / rows.length), consistent: new Set(rows.map((x) => x.output_sha256)).size === 1 });
    }

    const agg = (rows) => {
      const all = rows.flatMap((x) => x.trials);
      return { tasks: rows.length, trials: all.length, correct: all.filter((x) => x.correct).length, accuracy: round(all.reduce((a, x) => a + x.score, 0) / (all.length || 1)) };
    };
    const kinds = [...new Set(tasks.map((t) => t.kind))].sort();
    const protocolRecord = {
      bench_version: BENCH_VERSION, task_order: tasks.map((t) => t.task_id), seed: P.seed, warmup_runs: P.warmup_runs, repetitions: P.repetitions,
      params, max_prompt_bytes: P.max_prompt_bytes, max_output_bytes: P.max_output_bytes, settle_grace_ms: P.settle_grace_ms, scorers: [...SCORER_NAMES],
    };
    // Without the digest of the weights nobody can say which model was measured.
    const measured = timing === 'monotonic' && hardware == null
      && EVIDENCE_RUNTIME_KINDS.includes(runtimeKind) && typeof model.digest === 'string' && /^(?:sha256:)?[0-9a-f]{64}$/.test(model.digest);
    // runtime.kind is self-declared, so it can only take eligibility away. A non-mock run got
    // here only with a verified authorization (checked before the first call).
    const eligible = measured && authorizationVerified;
    const record = {
      record: RESULT_RECORD,
      protocol: protocolRecord,
      protocol_sha256: sha256(canonical(protocolRecord)),
      dataset: { dataset_id: dataset.meta.dataset_id, version: dataset.meta.version, split: dataset.meta.split, synthetic: dataset.meta.synthetic === true, task_count: tasks.length, kinds },
      dataset_sha256: dataset.dataset_sha256,
      answers_sha256: dataset.answers_sha256,
      runtime: { kind: runtimeKind, name: String(runtime.name ?? runtimeKind).slice(0, 80) },
      model: { model_id: model.model_id, digest: typeof model.digest === 'string' ? model.digest : null },
      hardware: hardware ? pick(hardware, HARDWARE_FIELDS) : hardwareInfo(),
      metrics: {
        overall: agg(perTask),
        by_kind: Object.fromEntries(kinds.map((k) => [k, agg(perTask.filter((x) => x.kind === k))])),
        latency_ms: { n: latencies.length, p50: round(percentile(latencies, 50), 3), p95: round(percentile(latencies, 95), 3), max: latencies.length ? round(Math.max(...latencies), 3) : null },
        tokens_per_s: tokMs > 0 ? round(tokOut / (tokMs / 1000), 3) : null,
        outcomes,
        timeouts: outcomes.timeout,
        failures: Object.values(outcomes).reduce((a, n) => a + n, 0) - outcomes.completed,
        contamination_suspected: contamination,
      },
      tasks: perTask,
      provenance: {
        measured,
        runtime_kind: runtimeKind,
        authorization: typeof authorization === 'string' ? authorization : null,
        authorization_verified: authorizationVerified,
        clock: timing,
        generated_at: generated_at ?? new Date(timing === 'fake' ? clk.now() : Date.now()).toISOString(),
        qualification_eligible: eligible,
        evidence_status: eligible ? 'candidate_pending_independent_review' : 'not_capability_evidence',
        notice: eligible
          ? 'Measured on an authorized non-mock runtime. Not a qualification: an independent reviewer must accept it before any registry evidence_ref may cite it.'
          : 'NOT capability evidence. A run without a model digest, on a runtime kind that holds no model, or with an injected clock or hardware does not provide a measured result for admission.',
      },
    };
    record.result_id = `${RESULT_RECORD}:${sha256(canonical(record))}`;
    return { ok: true, record };
  } catch (e) {
    if (e instanceof BenchRefusal) return { ok: false, code: e.code, detail: e.detail };
    return { ok: false, code: 'harness_error', detail: String(e?.message ?? e).slice(0, 200) };
  }
}

function pick(o, keys) { return Object.fromEntries(keys.map((k) => [k, o[k] ?? null])); }

/**
 * The `evidence` of an INT-051 "qualify" event for a result record, or a refusal. It checks that
 * the record is whole and measured the model named, and copies whether the run may count: a mock or
 * unmeasured run is `synthetic`, which the registry never selects in operational mode. Whether the
 * scores are good enough is the reviewer's decision and is not made here.
 */
export function evaluationEvidence(record, { model_id, digest } = {}) {
  const { result_id, ...body } = record ?? {};
  const id = `${RESULT_RECORD}:${sha256(canonical(body))}`;
  if (body.record !== RESULT_RECORD || result_id !== id) return { ok: false, code: 'record_altered' };
  if (typeof digest !== 'string' || !digest || body.model?.model_id !== model_id || body.model?.digest !== digest) return { ok: false, code: 'wrong_model' };
  const p = body.provenance;
  return { ok: true, evidence: {
    kind: 'evaluation-run', digest: id.slice(id.lastIndexOf(':') + 1), suite: body.dataset.dataset_id, measured_at: p.generated_at,
    synthetic: !(p.measured === true && p.qualification_eligible === true && body.dataset.synthetic === false),
  } };
}

/** Canonical, newline-terminated serialisation of a result record (what --out writes). */
export const serializeRecord = (record) => `${canonical(record)}\n`;

export { RISKS };
