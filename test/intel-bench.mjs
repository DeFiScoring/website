// INT-054 (#1122): benchmark harness for project-specific engineering tasks.
// Offline. Mock runtimes and synthetic fixtures only: no model is downloaded,
// installed, run or trained, and nothing here measures a model.
//
// Covers: scorers; protocol determinism (byte-identical result on a fake clock);
// nearest-rank latency percentiles; timeouts, runtime errors, malformed and
// oversized outputs counted, not crashing; held-out isolation (flags required,
// answers in task files refused, a task whose input contains its answer
// refused before any runtime call, the runtime never sees answers or canaries,
// request key set exact); refusal of a non-mock runtime without authorization;
// qualification_eligible only for a measured, authorized, non-mock run; no
// hostname or username in metadata; contract/module agreement; CLI exit codes.
// Standalone: node --import ./test/lib/net-guard.mjs test/intel-bench.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as B from "../tools/intel/lib/bench.js";
import { createMockRuntime } from "../tools/intel/lib/routing.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));
const TASKS = "tools/intel/bench/tasks.synthetic.v1.json";
const ANSWERS = "tools/intel/bench/answers.synthetic.v1.json";
const tasksDoc = () => readJson(TASKS);
const answersDoc = () => readJson(ANSWERS);
const contract = readJson("tools/intel/contracts/bench.v1.json");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const refusedWith = (fn, code) => { try { fn(); return false; } catch (e) { return e instanceof B.BenchRefusal && e.code === code ? true : (console.log(`        got ${e.code ?? e.message}`), false); } };
const FIXED_HW = { platform: "fixed", arch: "fixed", cpu_model: "fixed", cpu_count: 0, total_memory_mb: 0, node_version: "fixed" };
const MODEL = { model_id: "mock/under-evaluation", digest: null };

/** A spy runtime: records every request it receives in full (minus the signal). */
function spyRuntime({ kind = "mock", respond = () => "x", latency = () => 1, clock = null, fail = () => null } = {}) {
  const seen = [];
  return {
    kind, name: `spy-${kind}`, seen,
    generate(req) {
      seen.push({ keys: Object.keys(req).sort(), prompt: req.prompt, model_id: req.model_id, max_tokens: req.max_tokens, params: req.params });
      return new Promise((resolve, reject) => {
        const ms = latency(req);
        const t = setTimeout(() => {
          if (clock) clock.advance(ms);
          const err = fail(req);
          if (err) return reject(err);
          const text = String(respond(req));
          resolve({ text, tokens_in: Math.ceil(req.prompt.length / 4), tokens_out: Math.ceil(text.length / 4) });
        }, clock ? 0 : ms);
        req.signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); }, { once: true });
      });
    },
  };
}

// ───────────────────────────── scorers
console.log("scorers");
const sc = (s, out, ans) => B.score(s, out, ans);
check("exact: normalises case, whitespace, wrapping backticks/quotes and a trailing period", sc("exact", "  `Test/Oracle-Twap.mjs`. ", { value: "test/oracle-twap.mjs" }).correct && sc("exact", '"FP-OOM"', { value: "fp-oom" }).correct);
check("exact: a different answer scores 0", sc("exact", "test/oracle.mjs", { value: "test/oracle-twap.mjs" }).score === 0);
check("exact: an answer embedded in a sentence scores 0 (no substring credit)", sc("exact", "The answer is FP-OOM", { value: "FP-OOM" }).score === 0);
const f1 = sc("set_f1", "- src/a.js\n- `src/b.js`\nsrc/z.js", { value: ["src/a.js", "src/b.js", "src/c.js"] });
check("set_f1: partial overlap gives F1 = 2/3 with tp/fp/fn", f1.score === 0.666667 && !f1.correct && f1.detail.tp === 2 && f1.detail.fp === 1 && f1.detail.fn === 1, f1);
check("set_f1: order, bullets, commas, ./ prefix and duplicates do not matter", sc("set_f1", "./src/b.js, src/a.js\n1. src/a.js", { value: ["src/a.js", "src/b.js"] }).correct);
check("set_f1: empty output scores 0", sc("set_f1", "", { value: ["src/a.js"] }).score === 0);
check("citation: exact path:line in prose is correct", sc("citation", "It is at fixture-repo/src/x.js:12.", { path: "fixture-repo/src/x.js", line: 12 }).correct);
check("citation: wrong line scores 0; tolerance allows a near line", sc("citation", "fixture-repo/src/x.js:13", { path: "fixture-repo/src/x.js", line: 12 }).score === 0 && sc("citation", "fixture-repo/src/x.js:13", { path: "fixture-repo/src/x.js", line: 12, line_tolerance: 1 }).correct);
check("citation: listing several citations to hit one scores 0 (adversarial)", sc("citation", "fixture-repo/src/x.js:12 or fixture-repo/src/x.js:11", { path: "fixture-repo/src/x.js", line: 12 }).score === 0 && sc("citation", "fixture-repo/src/x.js:11 or fixture-repo/src/x.js:12", { path: "fixture-repo/src/x.js", line: 12 }).score === 0);
check("citation: wrong path scores 0", sc("citation", "fixture-repo/src/y.js:12", { path: "fixture-repo/src/x.js", line: 12 }).score === 0);
check("regex: anchored full match, flags honoured", sc("regex", " FIXTURE-REPO/test/a.mjs ", { pattern: "(?:fixture-repo/)?test/a\\.mjs", flags: "i" }).correct && !sc("regex", "see test/a.mjs", { pattern: "test/a\\.mjs" }).correct);
check("score: an unknown scorer is refused", refusedWith(() => B.score("llm_judge", "x", {}), "unknown_scorer"));
check("score: output is capped before scoring", sc("exact", "a".repeat(5000), { value: "a".repeat(5000) }).score === 0 && B.score("exact", "a".repeat(5000), { value: "a".repeat(5000) }, { max_output_bytes: 8000 }).correct);
check("percentile: nearest rank on 1..10 gives p50=5, p95=10; empty gives null", B.percentile([10, 1, 2, 3, 4, 5, 6, 7, 8, 9], 50) === 5 && B.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95) === 10 && B.percentile([], 50) === null);

// ───────────────────────────── dataset and held-out isolation
console.log("held-out dataset");
const ds = B.loadDataset(tasksDoc(), answersDoc());
const kinds = [...new Set(ds.tasks.map((t) => t.kind))].sort();
check("synthetic suite loads: 12-20 tasks over 4 kinds, every scorer used", ds.tasks.length >= 12 && ds.tasks.length <= 20 && kinds.length === 4 && B.SCORER_NAMES.every((s) => ds.tasks.some((t) => t.scorer === s)), { n: ds.tasks.length, kinds });
check("every task is routing-shaped (validateTask from INT-053 accepts it)", ds.tasks.every((t) => t.routing.task_id === t.task_id && B.RISKS.includes(t.risk)));
check("task file paths are invented (all under fixture-repo/)", ds.tasks.every((t) => (t.input.context ?? []).every((c) => c.path.startsWith("fixture-repo/"))));
check("tasks returned by the loader carry no answer or canary", !JSON.stringify(ds.tasks).includes("intel-bench-canary-") && ds.tasks.every((t) => !("answer" in t) && !("expected" in t)));
check("the task file itself contains no canary", !fs.readFileSync(path.join(root, TASKS), "utf8").includes("intel-bench-canary-"));
{
  const taskSource = tasksDoc(), answerSource = answersDoc();
  const dataset = B.loadDataset(taskSource, answerSource);
  const taskId = dataset.tasks[0].task_id;
  const originalPrompt = B.renderPrompt(dataset.tasks[0]);
  const originalDigests = [dataset.dataset_sha256, dataset.answers_sha256];
  taskSource.tasks[0].input.prompt = "alternate fixture prompt";
  answerSource.answers[taskId].canary = "alternate fixture marker";
  const answersCopy = dataset.answerKey;
  answersCopy.delete(taskId);
  check("loaded dataset keeps its validated prompt and digests after source edits",
    B.renderPrompt(dataset.tasks[0]) === originalPrompt && Object.isFrozen(dataset.tasks[0].input)
    && [dataset.dataset_sha256, dataset.answers_sha256].every((value, i) => value === originalDigests[i]));
  check("edits to the exposed answer map leave the scored answer key intact",
    dataset.answerKey.get(taskId)?.canary === answersDoc().answers[taskId].canary
    && Object.isFrozen(dataset.answerKey.get("sd-04")?.value));
}
for (const [where, mut] of [["tasks", (t, a) => { delete t.metadata.may_train; }], ["answers", (t, a) => { a.metadata.may_retrieve = true; }], ["tasks", (t) => { t.metadata.split = "test"; }], ["answers", (t, a) => { delete a.metadata.may_index; }]]) {
  const t = tasksDoc(), a = answersDoc(); mut(t, a);
  check(`loader refuses a dataset missing a held-out flag (${where})`, refusedWith(() => B.loadDataset(t, a), "heldout_flags_missing"));
}
{ const t = tasksDoc(); delete t.metadata; check("loader refuses tasks without metadata", refusedWith(() => B.loadDataset(t, answersDoc()), "heldout_metadata_missing")); }
{ const t = tasksDoc(), a = answersDoc(); t.metadata.synthetic = false; a.metadata.synthetic = false; check("loader refuses a non-synthetic dataset until INT-062 exists", refusedWith(() => B.loadDataset(t, a), "not_synthetic")); }
{ const t = tasksDoc(); t.tasks[0].expected = "x"; check("loader refuses an answer-like key inside the task file", refusedWith(() => B.loadDataset(t, answersDoc()), "answers_in_task_file")); }
{ const a = answersDoc(); a.answers["zz-99"] = { value: "x", canary: "intel-bench-canary-0000000000000000" }; check("loader refuses answers without a task", refusedWith(() => B.loadDataset(tasksDoc(), a), "dataset_mismatch")); }
{ const a = answersDoc(); delete a.answers["cl-01"]; check("loader refuses a task without an answer", refusedWith(() => B.loadDataset(tasksDoc(), a), "invalid_answer")); }
{ const a = answersDoc(); a.metadata.version = "2"; check("loader refuses tasks and answers of different versions", refusedWith(() => B.loadDataset(tasksDoc(), a), "dataset_mismatch")); }
{ const t = tasksDoc(); t.tasks[0].risk = "critical"; check("loader refuses a task INT-053 would reject (risk)", refusedWith(() => B.loadDataset(t, answersDoc()), "invalid_task")); }

// Leakage: craft tasks whose input contains their own answer.
const leakCases = [
  ["citation answer path:line in the prompt", (t, a) => { const x = t.tasks.find((k) => k.task_id === "cl-02"); x.input.prompt += ` (hint: ${a.answers["cl-02"].path}:${a.answers["cl-02"].line})`; }],
  ["exact answer in a context snippet", (t, a) => { t.tasks.find((k) => k.task_id === "lt-02").input.context[0].text += `\nNote: ${a.answers["lt-02"].value}`; }],
  ["closed-set label in the log excerpt (outside the choices block)", (t, a) => { t.tasks.find((k) => k.task_id === "cf-01").input.context[0].text += "\nclassified: FP-TIMEOUT"; }],
  ["canary in the prompt", (t, a) => { t.tasks[3].input.prompt += a.answers["sd-04"].canary; }],
  ["the whole expected set in the prompt", (t, a) => { t.tasks.find((k) => k.task_id === "sd-04").input.prompt += "\nsrc/oracle/twap.js, src/vault/shares.js"; }],
  ["another task's answer in this task's context", (t, a) => { t.tasks.find((k) => k.task_id === "sd-01").input.context[0].text += "\n# see test/risk-score-weights.mjs"; }],
  ["regex example in the prompt", (t, a) => { t.tasks.find((k) => k.task_id === "lt-04").input.prompt += " e.g. fixture-repo/test/vault-economics.mjs"; }],
];
for (const [name, mut] of leakCases) { const t = tasksDoc(), a = answersDoc(); mut(t, a); check(`leakage refused at load: ${name}`, refusedWith(() => B.loadDataset(t, a), "heldout_leak")); }

// ── Loader: every field is checked on its own ────────────────────────────────
{
  const code = (mut) => { const t = tasksDoc(), a = answersDoc(); const [t2, a2] = mut(t, a) ?? [t, a]; try { B.loadDataset(t2, a2); return "loaded"; } catch (e) { return e.code ?? e.message; } };
  const first = (scorer) => tasksDoc().tasks.find((t) => t.scorer === scorer && !t.input.choices)?.task_id ?? tasksDoc().tasks.find((t) => t.scorer === scorer).task_id;
  const answer = (scorer, over) => (t, a) => { Object.assign(a.answers[first(scorer)], over); };
  const task = (over) => (t) => { t.tasks[0] = { ...t.tasks[0], ...over }; };
  const cases = [
    ["invalid_dataset", (t, a) => [null, a]], ["invalid_dataset", (t, a) => [{ ...t, format: "x" }, a]], ["invalid_dataset", (t) => [t, null]], ["invalid_dataset", (t, a) => [t, { ...a, format: "x" }]],
    ["invalid_dataset", (t) => { t.tasks = []; }], ["invalid_dataset", (t) => { t.tasks = "x"; }],
    ["dataset_mismatch", (t, a) => { a.metadata.dataset_id = "other"; }], ["dataset_mismatch", (t, a) => { a.metadata.version = 99; }],
    ["not_synthetic", (t) => { t.metadata.synthetic = false; }], ["not_synthetic", (t, a) => { a.metadata.synthetic = false; }], ["not_synthetic", (t) => { t.metadata.synthetic = "true"; }],
    ["invalid_task", (t) => { t.tasks[0] = null; }], ["invalid_task", task({ task_id: 7 })], ["invalid_task", task({ task_id: "two words" })], ["invalid_task", (t) => { t.tasks.push(structuredClone(t.tasks[0])); }],
    ["unknown_scorer", task({ scorer: "opinion" })], ["invalid_task", task({ input: null })], ["invalid_task", task({ input: { prompt: 7 } })],
    ["invalid_task", (t) => { t.tasks[0].input.context = [{ path: 7, text: "x" }]; }], ["invalid_task", (t) => { t.tasks[0].input.context = [{ path: "x" }]; }],
    ["invalid_task", (t) => { t.tasks[0].input.choices = "ab"; }], ["invalid_task", (t) => { t.tasks[0].input.choices = [{ id: 1, description: "x" }]; }], ["invalid_task", (t) => { t.tasks[0].input.choices = [{ id: "a" }]; }],
    ["invalid_task", (t) => { delete t.tasks[0].limits.timeout_ms; }],
    ["invalid_answer", answer("exact", { canary: 7 })], ["invalid_answer", answer("exact", { canary: "c".repeat(15) })],
    ["invalid_answer", answer("exact", { value: 7 })], ["invalid_answer", answer("exact", { value: " " })],
    ["invalid_answer", answer("set_f1", { value: "x" })], ["invalid_answer", answer("set_f1", { value: ["a", 7] })], ["invalid_answer", answer("set_f1", { value: [""] })],
    ["invalid_answer", answer("citation", { path: 7 })], ["invalid_answer", answer("citation", { line: 1.5 })], ["invalid_answer", answer("citation", { line: 0 })],
    ["invalid_answer", answer("regex", { pattern: 7 })], ["invalid_answer", answer("regex", { example: 7 })],
  ];
  const wrong = cases.map(([want, mut]) => { const got = code(mut); return got === want ? null : `${want} got ${got}: ${String(mut).slice(0, 90)}`; }).filter(Boolean);
  check(`loader: ${cases.length} malformed datasets are each refused with their own code`, wrong.length === 0, wrong);
}
{ const t = tasksDoc(); t.tasks.find((k) => k.task_id === "cf-03").input.choices = t.tasks.find((k) => k.task_id === "cf-03").input.choices.filter((c) => c.id !== "FP-ASSERT");
  check("a closed-set task whose answer is not among its choices is refused", refusedWith(() => B.loadDataset(t, answersDoc()), "invalid_answer")); }
{ const a = answersDoc(); a.answers["lt-01"].example = "test/other.mjs"; check("an answer key that does not score its own canonical answer correct is refused", refusedWith(() => B.loadDataset(tasksDoc(), a), "invalid_answer")); }
{ const a = answersDoc(); delete a.answers["lt-04"].example; check("a regex answer without an example (needed for the leak check) is refused", refusedWith(() => B.loadDataset(tasksDoc(), a), "invalid_answer")); }

// Defence in depth: a dataset object forged past the loader is still stopped before the runtime sees it.
{
  const forged = { ...ds, tasks: ds.tasks.map((t) => (t.task_id === "lt-03" ? { ...t, input: { ...t.input, prompt: `${t.input.prompt} test/risk-score-weights.mjs` } } : t)) };
  const spy = spyRuntime();
  const r = await B.runBenchmark({ dataset: forged, runtime: spy, model: MODEL, protocol: { repetitions: 1, warmup_runs: 0 } });
  check("forged leak past the loader: run refused with heldout_leak", !r.ok && r.code === "heldout_leak", r);
  check("forged leak: the runtime never received the leaking request", !spy.seen.some((s) => s.prompt.includes("test/risk-score-weights.mjs")), spy.seen.length);
}

// The runtime never sees answers.
console.log("runtime isolation");
const answerKey = answersDoc().answers;
const allNeedles = Object.values(answerKey).flatMap((a) => [a.canary, ...(a.path ? [`${a.path}:${a.line}`] : []), ...(a.example ? [a.example] : [])]);
{
  const spy = spyRuntime({ respond: () => "UNANSWERED" });
  const r = await B.runBenchmark({ dataset: ds, runtime: spy, model: MODEL, protocol: { repetitions: 2, warmup_runs: 1, params: { temperature: 0 } } });
  check("spy run completes", r.ok, r);
  check("runtime received warm-up + tasks x repetitions requests", spy.seen.length === 1 + ds.tasks.length * 2, spy.seen.length);
  check("every request has exactly the contract's keys", spy.seen.every((s) => JSON.stringify(s.keys) === JSON.stringify(contract.runtime_request.keys)));
  check("no request contains any canary, citation answer or regex example", spy.seen.every((s) => allNeedles.every((n) => !s.prompt.includes(n))));
  const unguarded = (p) => p.split("\n\nAnswer with exactly one of these ids:")[0].toLowerCase();
  check("no request contains any exact answer outside the choices block", spy.seen.every((s) => Object.values(answerKey).filter((a) => typeof a.value === "string").every((a) => !unguarded(s.prompt).includes(a.value.toLowerCase()))));
  check("params are passed as given, seed added, and recorded in the protocol", spy.seen.every((s) => s.params.temperature === 0 && s.params.seed === 1122) && r.record.protocol.params.temperature === 0);
  check("task order is the dataset order (warm-up first, then each task's repetitions)", spy.seen.slice(1).map((s) => s.prompt).join("|") === ds.tasks.flatMap((t) => [B.renderPrompt(t), B.renderPrompt(t)]).join("|"));
  check("record stores output hashes, not output text", !JSON.stringify(r.record).includes("UNANSWERED"));
  check("record has no 'qualified' field anywhere (the bench path cannot qualify)", !/"qualified"/.test(JSON.stringify(r.record)));
}
{
  const seen = [];
  const runtime = { kind: "mock", generate({ params }) {
    seen.push(params.sampling.temperature);
    Reflect.set(params.sampling, "temperature", 1);
    return { text: "unanswered" };
  } };
  const res = await B.runBenchmark({ dataset: ds, runtime, model: MODEL,
    protocol: { repetitions: 1, warmup_runs: 0, params: { sampling: { temperature: 0 } } } });
  check("nested parameters remain fixed across requests and in the protocol record",
    res.ok && seen.length === ds.tasks.length && seen.every((value) => value === 0)
    && res.record.protocol.params.sampling.temperature === 0);
}

// ───────────────────────────── protocol, measures, determinism
console.log("protocol and measures");
async function deterministicRun(respond) {
  const clock = B.fakeClock();
  const rt = createMockRuntime({ latency_ms: 0, respond: (req) => { clock.advance(10 + (req.prompt.length % 7)); return respond(req); } });
  return B.runBenchmark({ dataset: B.loadDataset(tasksDoc(), answersDoc()), runtime: rt, model: MODEL, protocol: { repetitions: 3, warmup_runs: 2 }, clock, hardware: FIXED_HW, generated_at: "2026-01-01T00:00:00.000Z" });
}
// A test oracle OUTSIDE the harness: it maps prompts to answers in the test, to check scoring end to end.
const oracle = new Map(ds.tasks.map((t) => [B.renderPrompt(t), B.canonicalAnswer(t.scorer, answerKey[t.task_id])]));
const r1 = await deterministicRun((req) => oracle.get(req.prompt));
const r2 = await deterministicRun((req) => oracle.get(req.prompt));
check("fake clock + mock runtime: canonical result is byte-identical across runs", r1.ok && B.serializeRecord(r1.record) === B.serializeRecord(r2.record));
check("perfect responder scores accuracy 1 overall and per kind", r1.record.metrics.overall.accuracy === 1 && Object.values(r1.record.metrics.by_kind).every((k) => k.accuracy === 1 && k.trials === 12), r1.record.metrics.by_kind);
check("warm-up excluded: completed trials = tasks x repetitions", r1.record.metrics.outcomes.completed === ds.tasks.length * 3 && r1.record.metrics.latency_ms.n === ds.tasks.length * 3);
check("protocol_sha256 and dataset_sha256 are hex digests and recompute", r1.record.protocol_sha256 === B.sha256(B.canonical(r1.record.protocol)) && /^[0-9a-f]{64}$/.test(r1.record.dataset_sha256) && r1.record.dataset_sha256 === B.sha256(B.canonical(tasksDoc())));
{ const { result_id, ...rest } = r1.record; check("result_id is the hash of the record without it", result_id === `intel-bench-result/1:${B.sha256(B.canonical(rest))}`); }
{
  const changed = await (async () => { const clock = B.fakeClock(); const rt = createMockRuntime({ latency_ms: 0, respond: () => { clock.advance(10); return "x"; } });
    return B.runBenchmark({ dataset: ds, runtime: rt, model: MODEL, protocol: { repetitions: 3, warmup_runs: 2, seed: 7 }, clock, hardware: FIXED_HW }); })();
  check("a different seed changes protocol_sha256", changed.record.protocol_sha256 !== r1.record.protocol_sha256);
}
const wrong = await deterministicRun(() => "nothing useful");
check("constant responder scores accuracy 0", wrong.record.metrics.overall.accuracy === 0 && wrong.record.metrics.overall.correct === 0);
{
  // Latency on a fake clock: 16 tasks x 1 repetition, latencies 1..16 ms.
  const clock = B.fakeClock();
  let i = 0;
  const rt = createMockRuntime({ latency_ms: 0, respond: () => { clock.advance(++i); return "abcdefgh"; } });
  const r = await B.runBenchmark({ dataset: ds, runtime: rt, model: MODEL, protocol: { repetitions: 1, warmup_runs: 0 }, clock, hardware: FIXED_HW });
  const L = r.record.metrics.latency_ms;
  check("latency on a fake clock: p50=8, p95=16, max=16 over 1..16 ms", L.p50 === 8 && L.p95 === 16 && L.max === 16 && L.n === 16, L);
  check("tokens/s = tokens_out / latency (2 tokens x 16 over 136 ms)", r.record.metrics.tokens_per_s === Math.round((32 / 0.136) * 1000) / 1000, r.record.metrics.tokens_per_s);
}

// ───────────────────────────── failures counted, not crashing
console.log("failure modes");
{
  const slow = new Set(["lt-01", "cf-02"]);
  const boom = new Set(["cl-03"]);
  const dsShort = B.loadDataset((() => { const t = tasksDoc(); for (const k of t.tasks) k.limits.timeout_ms = 40; return t; })(), answersDoc());
  const rt = spyRuntime({
    latency: (req) => ([...slow].some((id) => req.prompt === B.renderPrompt(dsShort.tasks.find((t) => t.task_id === id))) ? 400 : 1),
    fail: (req) => ([...boom].some((id) => req.prompt === B.renderPrompt(dsShort.tasks.find((t) => t.task_id === id))) ? new Error("synthetic adapter failure") : null),
  });
  const r = await B.runBenchmark({ dataset: dsShort, runtime: rt, model: MODEL, protocol: { repetitions: 2, warmup_runs: 0 } });
  const o = r.ok && r.record.metrics.outcomes;
  check("timeouts are counted per trial and the run completes", r.ok && o.timeout === 4 && r.record.metrics.timeouts === 4, o);
  check("runtime errors are counted per trial", o.runtime_error === 2, o);
  check("failed trials score 0 and are excluded from latency", r.record.tasks.find((t) => t.task_id === "lt-01").trials.every((x) => x.outcome === "timeout" && x.score === 0) && r.record.metrics.latency_ms.n === o.completed);
  check("failures = all non-completed trials", r.record.metrics.failures === 6);
}
{
  const rt = { kind: "mock", name: "bad", generate: (req) => (req.prompt.includes("twap") ? Promise.resolve({ nope: 1 }) : Promise.resolve({ text: "y".repeat(10), tokens_out: 9999 })) };
  const r = await B.runBenchmark({ dataset: ds, runtime: rt, model: MODEL, protocol: { repetitions: 1, warmup_runs: 0 } });
  check("malformed runtime output and over-limit output are counted, not crashing", r.ok && r.record.metrics.outcomes.malformed_output > 0 && r.record.metrics.outcomes.output_limit_exceeded > 0 && r.record.metrics.outcomes.completed === 0, r.record?.metrics.outcomes);
}
{
  const rt = { kind: "mock", name: "throws", generate() { throw new Error("sync throw"); } };
  const r = await B.runBenchmark({ dataset: ds, runtime: rt, model: MODEL, protocol: { repetitions: 1, warmup_runs: 0 } });
  check("a runtime that throws synchronously is a runtime_error, not a crash", r.ok && r.record.metrics.outcomes.runtime_error === ds.tasks.length);
}
{
  const leaky = createMockRuntime({ latency_ms: 0, respond: () => answerKey["cl-01"].canary });
  const r = await B.runBenchmark({ dataset: ds, runtime: leaky, model: MODEL, protocol: { repetitions: 1, warmup_runs: 0 } });
  check("an output carrying an answer canary is flagged as suspected contamination", r.record.metrics.contamination_suspected === ds.tasks.length);
}
for (const [p, code] of [[{ repetitions: 0 }, "invalid_protocol"], [{ warmup_runs: -1 }, "invalid_protocol"], [{ params: [1] }, "invalid_protocol"], [{ max_prompt_bytes: 10 }, "prompt_too_large"]]) {
  const r = await B.runBenchmark({ dataset: ds, runtime: createMockRuntime(), model: MODEL, protocol: p });
  check(`protocol ${JSON.stringify(p)} refused with ${code}`, !r.ok && r.code === code, r);
}
for (const [label, protocol] of [
  ["negative prompt cap", { max_prompt_bytes: -1 }],
  ["non-finite output cap", { max_output_bytes: Infinity }],
  ["conflicting seed", { seed: 7, params: { seed: 8 } }],
]) {
  const runtime = spyRuntime();
  const res = await B.runBenchmark({ dataset: ds, runtime, model: MODEL, protocol });
  check(`invalid protocol: ${label} is refused before warm-up`, res.code === "invalid_protocol" && runtime.seen.length === 0, res.code);
}
{ const r = await B.runBenchmark({ dataset: { tasks: [] }, runtime: createMockRuntime(), model: MODEL }); check("a dataset not from loadDataset is refused", !r.ok && r.code === "invalid_dataset"); }
{ const r = await B.runBenchmark({ dataset: ds, runtime: createMockRuntime(), model: { model_id: "Bad Id" } }); check("a malformed model id is refused", !r.ok && r.code === "model_required"); }

// ───────────────────────────── authorization and provenance
console.log("authorization and provenance");
{
  const spy = spyRuntime({ kind: "local" });
  const r = await B.runBenchmark({ dataset: ds, runtime: spy, model: MODEL, protocol: { repetitions: 1, warmup_runs: 0 } });
  check("a non-mock runtime without authorization is refused", !r.ok && r.code === "authorization_required", r);
  check("…and the refused runtime was never called", spy.seen.length === 0);
  const r2b = await B.runBenchmark({ dataset: ds, runtime: spyRuntime({ kind: "local" }), model: MODEL, authorization: "x", protocol: { repetitions: 1, warmup_runs: 0 } });
  check("a malformed authorization reference is refused", !r2b.ok && r2b.code === "authorization_required");
  const nokind = await B.runBenchmark({ dataset: ds, runtime: { generate: () => Promise.resolve({ text: "x" }) }, model: MODEL, protocol: { repetitions: 1, warmup_runs: 0 } });
  check("a runtime that does not declare kind 'mock' is treated as non-mock and refused", !nokind.ok && nokind.code === "authorization_required");
}
check("mock run: measured false, qualification_eligible false, not_capability_evidence", r1.record.provenance.measured === false && r1.record.provenance.qualification_eligible === false && r1.record.provenance.evidence_status === "not_capability_evidence" && r1.record.provenance.runtime_kind === "mock");
{
  // Library-level check of the eligibility rule with a synthetic non-mock adapter (no model behind it).
  const approvalRef = "#1122/approval-fixture";
  const ok = (ref) => ref === approvalRef;
  const PINNED = { ...MODEL, digest: `sha256:${"d".repeat(64)}` };
  const real = await B.runBenchmark({ dataset: ds, runtime: spyRuntime({ kind: "local-http" }), model: PINNED, authorization: approvalRef, verifyAuthorization: (ref) => ref === approvalRef, protocol: { repetitions: 1, warmup_runs: 0 } });
  check("verified authorization, non-mock run on the real clock: measured, eligible for review, never 'qualified'", real.ok && real.record.provenance.measured && real.record.provenance.authorization_verified === true && real.record.provenance.qualification_eligible && real.record.provenance.evidence_status === "candidate_pending_independent_review" && real.record.provenance.authorization === approvalRef, real.record?.provenance);
  for (const [name, kind, model] of [["no model digest", "local-http", MODEL], ["a malformed digest", "local-http", { ...MODEL, digest: "latest" }],
    ...["Mock", "mock-http", "test_double", "protocol-server", "local-synthetic", "LOCAL-HTTP", "constructor"].map((k) => [`kind ${k}`, k, PINNED])]) {
    const r = await B.runBenchmark({ dataset: ds, runtime: spyRuntime({ kind }), model, authorization: approvalRef, verifyAuthorization: ok, protocol: { repetitions: 1, warmup_runs: 0 } });
    check(`authorized run with ${name}: not measured, not eligible`, r.ok && !r.record.provenance.measured && !r.record.provenance.qualification_eligible, r.record?.provenance ?? r);
  }
  const fake = await B.runBenchmark({ dataset: ds, runtime: spyRuntime({ kind: "local-http", clock: B.fakeClock() }), model: PINNED, authorization: approvalRef, verifyAuthorization: ok, protocol: { repetitions: 1, warmup_runs: 0 }, clock: B.fakeClock() });
  check("authorized non-mock run on a fake clock: not measured, not eligible", fake.ok && !fake.record.provenance.measured && !fake.record.provenance.qualification_eligible);
  const injected = await B.runBenchmark({ dataset: ds, runtime: spyRuntime({ kind: "local-http" }), model: PINNED,
    authorization: approvalRef, verifyAuthorization: ok, protocol: { repetitions: 1, warmup_runs: 0 }, clock: { now: () => 1000 } });
  check("a caller-supplied clock without a fake flag is still unmeasured",
    injected.ok && injected.record.provenance.clock === "injected"
    && !injected.record.provenance.measured && !injected.record.provenance.qualification_eligible);
  const hw = await B.runBenchmark({ dataset: ds, runtime: spyRuntime({ kind: "local-http" }), model: PINNED, authorization: approvalRef, verifyAuthorization: ok, protocol: { repetitions: 1, warmup_runs: 0 }, hardware: FIXED_HW });
  check("authorized non-mock run with injected hardware: not measured, not eligible", hw.ok && !hw.record.provenance.measured && !hw.record.provenance.qualification_eligible);
  const td = await B.runBenchmark({ dataset: ds, runtime: spyRuntime({ kind: "test-double" }), model: PINNED, authorization: approvalRef, verifyAuthorization: ok, protocol: { repetitions: 1, warmup_runs: 0 } });
  check("authorized test-double runtime: unmeasured and not eligible", td.ok && !td.record.provenance.measured && !td.record.provenance.qualification_eligible && td.record.provenance.evidence_status === "not_capability_evidence");
}
{
  const hw = B.hardwareInfo();
  const host = os.hostname();
  let user = null; try { user = os.userInfo().username; } catch {}
  const json = JSON.stringify(r1.record) + JSON.stringify(hw);
  check("hardware metadata has exactly the contract's fields", JSON.stringify(Object.keys(hw).sort()) === JSON.stringify(contract.hardware_fields));
  const realRun = await B.runBenchmark({ dataset: ds, runtime: createMockRuntime({ latency_ms: 0 }), model: MODEL, protocol: { repetitions: 1, warmup_runs: 0 } });
  const realJson = JSON.stringify(realRun.record);
  check("result metadata contains no hostname", host.length < 3 || !realJson.includes(host), host);
  check("result metadata contains no username or home directory", (!user || user.length < 4 || !realJson.includes(`"${user}"`)) && !realJson.includes(os.homedir() + "/"), user);
  check("hardware has platform, arch, cpu model, cores, memory and node version from this host", hw.platform === os.platform() && hw.arch === os.arch() && hw.cpu_count === Math.min(os.cpus().length, os.availableParallelism()) && hw.node_version === process.version && hw.total_memory_mb > 0);
  const boxed = B.hardwareInfo({ platform: "linux", arch: "x64", cpus: [{ model: "host-of-someone" }], total_memory_bytes: 64 * 2 ** 30, available_memory_bytes: 2 ** 30, cgroup_memory_limit_bytes: 8 * 2 ** 30 });
  check("hardware in a container is the container's, and a free-text CPU name is withheld", boxed.total_memory_mb === 8192 && boxed.cpu_model === "unknown" && JSON.stringify(Object.keys(boxed).sort()) === JSON.stringify(B.HARDWARE_FIELDS), boxed);
}

// ───────────────────────────── contract agreement
console.log("contract");
check("contract names agree with the module", contract.bench_version === B.BENCH_VERSION && contract.result_record === B.RESULT_RECORD && contract.dataset_format === B.DATASET_FORMAT && contract.answers_format === B.ANSWERS_FORMAT);
check("contract scorers = module scorers", JSON.stringify(Object.keys(contract.scorers)) === JSON.stringify([...B.SCORER_NAMES]) && JSON.stringify(Object.keys(B.SCORERS)) === JSON.stringify([...B.SCORER_NAMES]));
check("contract trial outcomes = module outcomes = record outcome keys", JSON.stringify(contract.trial_outcomes) === JSON.stringify([...B.TRIAL_OUTCOMES]) && JSON.stringify(Object.keys(r1.record.metrics.outcomes)) === JSON.stringify([...B.TRIAL_OUTCOMES]));
check("contract protocol fields = record protocol keys", JSON.stringify(contract.protocol.fields) === JSON.stringify(Object.keys(r1.record.protocol).sort()) && JSON.stringify(contract.protocol.fields) === JSON.stringify([...B.PROTOCOL_FIELDS]));
check("contract held-out flags = module flags", JSON.stringify(contract.isolation.heldout_flags) === JSON.stringify(B.HELDOUT_FLAGS));
check("contract request keys = module request keys", JSON.stringify(contract.runtime_request.keys) === JSON.stringify([...B.REQUEST_KEYS]));
check("contract evidence kinds = module", JSON.stringify(contract.provenance.evidence_runtime_kinds) === JSON.stringify([...B.EVIDENCE_RUNTIME_KINDS]));
check("record carries every required result field and provenance field", contract.result.required.every((k) => k in r1.record) && JSON.stringify(Object.keys(r1.record.provenance).sort()) === JSON.stringify([...contract.provenance.fields].sort()));
check("contract defaults = defaults recorded in an unparameterised run", wrong.record.protocol.max_output_bytes === contract.protocol.defaults.max_output_bytes && wrong.record.protocol.max_prompt_bytes === contract.protocol.defaults.max_prompt_bytes);
{
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/bench.js"), "utf8");
  const thrown = [...src.matchAll(/refuse\('([a-z_]+)'/g)].map((m) => m[1]);
  const extra = ["harness_error"];
  check("every refusal code the module can raise is in the contract", [...new Set([...thrown, ...extra])].every((c) => contract.refusal_codes.includes(c)), [...new Set(thrown)].filter((c) => !contract.refusal_codes.includes(c)));
  check("bench.js imports nothing from worker/ and nothing network-capable", !/from ['"][^'"]*worker\//.test(src) && !/node:(?:http|https|net|dns|tls|child_process)|fetch\(/.test(src));
}

// ───────────────────────────── CLI
console.log("CLI");
// ── Review follow-ups (2026-12-20) ───────────────────────────────────────────
{
  // F1: a choice description is not exempt from the leak check; only choice ids are.
  const descCases = [
    ["the exact answer id inside another choice's description", (t) => { t.tasks.find((k) => k.task_id === "cf-01").input.choices[0].description += " (not FP-TIMEOUT)"; }],
    ["a citation answer (path:line) inside a choice description", (t) => { t.tasks.find((k) => k.task_id === "cf-01").input.choices[2].description += " see fixture-repo/src/ledger/accrual.js:7"; }],
    ["a canary inside a choice description", (t, a) => { t.tasks.find((k) => k.task_id === "cf-01").input.choices[1].description += " " + a.answers["cl-01"].canary; }],
  ];
  for (const [name, mut] of descCases) { const t = tasksDoc(), a = answersDoc(); mut(t, a); check(`leakage refused at load: ${name}`, refusedWith(() => B.loadDataset(t, a), "heldout_leak")); }
  check("choice ids alone remain allowed: the shipped closed-set tasks still load", ds.tasks.some((t) => t.input.choices));
}
{
  // 2026-12-20 follow-up: choice ids are opaque labels, and only closed-set answers may be ids.
  const cf = (t) => t.tasks.find((k) => k.task_id === "cf-01").input.choices;
  {
    const t = tasksDoc(), a = answersDoc();
    a.answers["lt-02"].value = "ORACLE-TWAP-WINDOW";
    const ok = B.loadDataset(tasksDoc(), a); // the changed open answer loads on its own
    cf(t).push({ id: "ORACLE-TWAP-WINDOW", description: "distractor" });
    check("an unrelated open-ended held-out answer used as a distractor id is refused", ok.tasks.length > 0 && refusedWith(() => B.loadDataset(t, a), "heldout_leak"));
  }
  { const t = tasksDoc(); cf(t).push({ id: "test/oracle-twap.mjs", description: "distractor" });
    check("a path-shaped id (another task's answer) is refused as a non-opaque id", refusedWith(() => B.loadDataset(t, answersDoc()), "invalid_task")); }
  { const t = tasksDoc(); cf(t).push({ id: "FP-X\ntest/oracle-twap.mjs is the answer", description: "distractor" });
    check("a multiline choice id carrying free text is refused", refusedWith(() => B.loadDataset(t, answersDoc()), "invalid_task")); }
  { const t = tasksDoc(); cf(t).push({ id: "FP TIMEOUT", description: "distractor" });
    check("a choice id with whitespace is refused", refusedWith(() => B.loadDataset(t, answersDoc()), "invalid_task")); }
  { const t = tasksDoc(); cf(t).push({ id: "fp-assert", description: "duplicate after normalisation" });
    check("duplicate choice ids (case-insensitive) are refused", refusedWith(() => B.loadDataset(t, answersDoc()), "invalid_task")); }
  { const t = tasksDoc(); cf(t).push({ id: "FP-OOM-HINT", description: "distractor" });
    check("a closed-set answer embedded in a longer distractor id is refused", refusedWith(() => B.loadDataset(t, answersDoc()), "heldout_leak")); }
  check("shared closed-set vocabulary (another closed-set task's answer as an exact distractor id) still loads", ds.tasks.filter((t) => t.input.choices).length >= 2 && ds.tasks.find((t) => t.task_id === "cf-01").input.choices.some((c) => c.id === "FP-OOM"));
}
{
  // F2 + 2026-12-20 follow-up: a format-valid reference is not enough, and the verifier runs
  // BEFORE any runtime call. Anything but an exact `true` refuses the run and calls nothing.
  const ref = "#1122/approval-fixture";
  const attempt = async (extra) => { const spy = spyRuntime({ kind: "local-http" }); const res = await B.runBenchmark({ dataset: ds, runtime: spy, model: MODEL, authorization: ref, protocol: { repetitions: 1, warmup_runs: 1 }, ...extra }); return { res, calls: spy.seen.length }; };
  for (const [name, extra] of [
    ["no verifier", {}],
    ["verifier says no", { verifyAuthorization: () => false }],
    ["verifier throws", { verifyAuthorization: () => { throw new Error("register unavailable"); } }],
    ["verifier returns a truthy string", { verifyAuthorization: () => "yes" }],
    ["async verifier resolves false", { verifyAuthorization: async () => false }],
  ]) {
    const { res, calls } = await attempt(extra);
    check(`non-mock run, format-valid reference, ${name}: refused authorization_unverified with zero runtime calls (warm-up included)`, !res.ok && res.code === "authorization_unverified" && calls === 0, { code: res.code, calls });
  }
  let order = [];
  const ordered = spyRuntime({ kind: "local-http" });
  const og = ordered.generate.bind(ordered); ordered.generate = (req) => { order.push("call"); return og(req); };
  const yes = await B.runBenchmark({ dataset: ds, runtime: ordered, model: { ...MODEL, digest: "e".repeat(64) }, authorization: ref, verifyAuthorization: async (r, ctx) => { order.push("verify"); return r === ref && ctx.runtime_kind === "local-http" && ctx.model_id === MODEL.model_id; }, protocol: { repetitions: 1, warmup_runs: 1 } });
  check("verifier receives the reference, runtime kind and model id; true lets the run proceed and makes it eligible", yes.ok && yes.record.provenance.qualification_eligible === true && yes.record.provenance.authorization_verified === true);
  check("…and verification happened before the first runtime call", order[0] === "verify" && order.filter((x) => x === "verify").length === 1 && order.length > 1, order.slice(0, 3));
  const liar = await B.runBenchmark({ dataset: ds, runtime: spyRuntime({ kind: "mock" }), model: MODEL, authorization: ref, verifyAuthorization: () => true, protocol: { repetitions: 1, warmup_runs: 0 } });
  check("a runtime that declares itself 'mock' is never eligible, even with a verified authorization", liar.ok && !liar.record.provenance.qualification_eligible);
}
{
  // F6: a runtime that ignores its abort stops the run instead of overlapping the next trial.
  let running = 0, peak = 0;
  const deaf = { kind: "mock", name: "deaf", generate: () => { running++; peak = Math.max(peak, running); return new Promise((res) => setTimeout(() => { running--; res({ text: "x" }); }, 400)); } };
  const t = tasksDoc(); for (const k of t.tasks) k.limits.timeout_ms = 20;
  const dsShort = B.loadDataset(t, answersDoc());
  const r = await B.runBenchmark({ dataset: dsShort, runtime: deaf, model: MODEL, protocol: { repetitions: 1, warmup_runs: 0, settle_grace_ms: 50 } });
  check("runtime ignoring cancellation: run refused runtime_ignored_cancel", !r.ok && r.code === "runtime_ignored_cancel", r);
  check("…and no second request was issued while the first was still running", peak === 1, peak);
  const polite = spyRuntime({ kind: "mock", latency: () => 400 });
  const r2 = await B.runBenchmark({ dataset: dsShort, runtime: polite, model: MODEL, protocol: { repetitions: 1, warmup_runs: 0, settle_grace_ms: 50 } });
  check("runtime honouring cancellation: every trial times out and the run completes", r2.ok && r2.record.metrics.timeouts === dsShort.tasks.length, r2.code);
  const blocking = { kind: "mock", name: "blocking", generate: async () => { const end = performance.now() + 30; while (performance.now() < end); return { text: "x" }; } };
  const r3 = await B.runBenchmark({ dataset: dsShort, runtime: blocking, model: MODEL, protocol: { repetitions: 1, warmup_runs: 0 } });
  check("a late answer that blocked the thread is a timeout, never scored", r3.ok && r3.record.metrics.timeouts === dsShort.tasks.length && r3.record.metrics.latency_ms.n === 0, r3.record?.metrics ?? r3);
  check("settle_grace_ms is recorded in the protocol", r2.ok && r2.record.protocol.settle_grace_ms === 50);
  check("invalid settle_grace_ms is refused", (await B.runBenchmark({ dataset: ds, runtime: spyRuntime(), model: MODEL, protocol: { settle_grace_ms: -1 } })).code === "invalid_protocol");
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-bench-"));
const cli = (...a) => spawnSync(process.execPath, [path.join(root, "scripts/intel-bench.mjs"), ...a], { cwd: root, encoding: "utf8", timeout: 60000 });
{
  const out = path.join(tmp, "r.json");
  const r = cli("--out", out, "--quiet", "--repetitions", "1", "--warmup", "0");
  const rec = r.status === 0 && JSON.parse(fs.readFileSync(out, "utf8"));
  check("CLI default: mock run exits 0 and writes an intel-bench-result/1", r.status === 0 && rec.record === "intel-bench-result/1" && rec.provenance.runtime_kind === "mock", r.stderr);
  check("CLI default: labelled not capability evidence", rec && rec.provenance.qualification_eligible === false && rec.provenance.measured === false);
  const a = path.join(tmp, "a.json"), b = path.join(tmp, "b.json");
  const ra = cli("--deterministic", "--quiet", "--out", a), rb = cli("--deterministic", "--quiet", "--out", b);
  check("CLI --deterministic: two runs are byte-identical", ra.status === 0 && rb.status === 0 && fs.readFileSync(a, "utf8") === fs.readFileSync(b, "utf8"));
  // A runtime module that would leave a marker if it were ever imported.
  const marker = path.join(tmp, "imported.marker");
  const mod = path.join(tmp, "runtime-double.mjs");
  fs.writeFileSync(mod, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "1");\nexport default { kind: "test-double", name: "cli-test-double", generate: async () => ({ text: "x", tokens_in: 1, tokens_out: 1 }) };\n`);
  const unapprovedRun = cli("--runtime", mod, "--model-id", "local/test-double", "--quiet");
  check("CLI --runtime without --authorization exits 3", unapprovedRun.status === 3, unapprovedRun.status);
  check("…and the runtime module was never imported", !fs.existsSync(marker));
  for (const bad of ["x", "has space", "semi;colon", "a".repeat(201)]) {
    const r = cli("--runtime", mod, "--authorization", bad, "--model-id", "local/test-double", "--quiet");
    check(`CLI malformed --authorization ${JSON.stringify(bad.slice(0, 12))} exits 3 before import`, r.status === 3 && !fs.existsSync(marker), r.status);
  }
  const approvedRun = cli("--runtime", mod, "--authorization", "#1122/approval-fixture", "--model-id", "local/test-double", "--quiet", "--repetitions", "1", "--warmup", "0", "--out", path.join(tmp, "td.json"));
  check("CLI --runtime with a well-formed --authorization still exits 3: the CLI has no trusted verifier (fails closed)", approvedRun.status === 3 && /authorization_unverified/.test(approvedRun.stderr), approvedRun.status);
  check("…and the runtime module was never imported, and no result was written", !fs.existsSync(marker) && !fs.existsSync(path.join(tmp, "td.json")));
  check("CLI --runtime without --model-id exits 2", cli("--runtime", mod, "--authorization", "#1122/x").status === 2);
  check("CLI unknown flag exits 2", cli("--bogus").status === 2);
  check("CLI --authorization without --runtime exits 2", cli("--authorization", "#1122/x").status === 2);
  const leakT = tasksDoc(); leakT.tasks.find((k) => k.task_id === "lt-02").input.prompt += " test/oracle-twap.mjs";
  const lt = path.join(tmp, "leak.json"); fs.writeFileSync(lt, JSON.stringify(leakT));
  const leak = cli("--tasks", lt, "--quiet");
  check("CLI on a leaking dataset exits 4 (dataset refused)", leak.status === 4 && /heldout_leak/.test(leak.stderr), leak.stderr);
  const flagsT = tasksDoc(); flagsT.metadata.may_train = true;
  const ft = path.join(tmp, "flags.json"); fs.writeFileSync(ft, JSON.stringify(flagsT));
  check("CLI on a dataset without held-out flags exits 4", cli("--tasks", ft, "--quiet").status === 4);
  check("CLI --repetitions 0 is a harness refusal (exit 5)", cli("--repetitions", "0", "--quiet").status === 5);
}
fs.rmSync(tmp, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
