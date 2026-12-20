#!/usr/bin/env node
// Benchmark CLI for the internal engineering-intelligence system (INT-054, #1122).
// Offline. By default it runs the synthetic held-out suite on the MOCK runtime.
// A mock run measures the harness, not a model. Its record says
// qualification_eligible: false and evidence_status: not_capability_evidence.
//
//   node scripts/intel-bench.mjs [--out result.json]
//   node scripts/intel-bench.mjs --deterministic --out a.json   fake clock, fixed timestamp: byte-identical output
//   node scripts/intel-bench.mjs --runtime <module> --authorization <ref> --model-id <id> [--model-digest sha256:...]
//       Loads a non-mock runtime adapter module (default export or createRuntime()). It is REFUSED
//       without --authorization, before the module is even imported. This change ships no such module
//       and runs no model.
//
// Options: --tasks <file> --answers <file> --repetitions N --warmup N --seed N --temperature T
//          --max-output-bytes N --quiet
// Exit codes: 0 completed run; 2 usage error; 3 non-mock runtime without authorization;
//             4 dataset or held-out isolation refused; 5 other harness refusal.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { loadDataset, runBenchmark, serializeRecord, fakeClock, normalize, BenchRefusal, isAuthorizationRef } from "../tools/intel/lib/bench.js";
import { createMockRuntime } from "../tools/intel/lib/routing.js";

export const EXIT = Object.freeze({ ok: 0, usage: 2, authorization_required: 3, dataset_refused: 4, refused: 5 });
const DATASET_CODES = new Set(["invalid_dataset", "heldout_flags_missing", "heldout_metadata_missing", "heldout_leak", "answers_in_task_file", "dataset_mismatch", "not_synthetic", "invalid_task", "invalid_answer", "unknown_scorer"]);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = {
  tasks: "tools/intel/bench/tasks.synthetic.v1.json", answers: "tools/intel/bench/answers.synthetic.v1.json",
  out: null, runtime: null, authorization: null, modelId: null, modelDigest: null, deterministic: false, quiet: false, protocol: {},
};
function usage(msg) { console.error(`intel-bench: ${msg}`); process.exit(EXIT.usage); }
const int = (a, v) => { if (!/^\d+$/.test(v)) usage(`${a} needs a non-negative integer`); return Number(v); };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const val = () => { const v = args[++i]; if (v == null || v.startsWith("--")) usage(`${a} needs a value`); return v; };
  if (a === "--tasks") opt.tasks = val();
  else if (a === "--answers") opt.answers = val();
  else if (a === "--out") opt.out = val();
  else if (a === "--runtime") opt.runtime = val();
  else if (a === "--authorization") opt.authorization = val();
  else if (a === "--model-id") opt.modelId = val();
  else if (a === "--model-digest") opt.modelDigest = val();
  else if (a === "--repetitions") opt.protocol.repetitions = int(a, val());
  else if (a === "--warmup") opt.protocol.warmup_runs = int(a, val());
  else if (a === "--seed") opt.protocol.seed = int(a, val());
  else if (a === "--max-output-bytes") opt.protocol.max_output_bytes = int(a, val());
  else if (a === "--temperature") { const v = Number(val()); if (!Number.isFinite(v) || v < 0) usage("--temperature needs a number >= 0"); opt.protocol.params = { ...opt.protocol.params, temperature: v }; }
  else if (a === "--deterministic") opt.deterministic = true;
  else if (a === "--quiet") opt.quiet = true;
  else usage(`unknown argument ${a}`);
}

// Authorization is checked BEFORE a runtime module is imported: an unauthorized
// non-mock adapter never gets to run its top-level code.
if (opt.runtime && !opt.authorization) {
  console.error("intel-bench: refused: --runtime loads a non-mock runtime and needs --authorization <ref> (an approved authorization reference). Nothing was loaded or run.");
  process.exit(EXIT.authorization_required);
}
if (opt.runtime && !isAuthorizationRef(opt.authorization)) {
  console.error("intel-bench: refused: --authorization is not a valid authorization reference. Nothing was loaded or run.");
  process.exit(EXIT.authorization_required);
}
if (opt.authorization && !opt.runtime) usage("--authorization is only meaningful with --runtime");
if (opt.runtime && !opt.modelId) usage("--runtime needs --model-id");
// The CLI has no trusted authorization verifier yet (the approval register is INT-049/051), so
// it cannot confirm a reference. It fails closed: no non-mock runtime module is imported or run.
// Library callers inject a verifier into runBenchmark({ verifyAuthorization }).
if (opt.runtime) {
  console.error("intel-bench: refused: authorization_unverified: no trusted authorization verifier is available to the CLI (INT-049/051), so a non-mock runtime cannot be confirmed. Nothing was loaded or run.");
  process.exit(EXIT.authorization_required);
}

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(path.resolve(root, p), "utf8")); } catch (e) { usage(`cannot read ${p}: ${e.message}`); } };
let dataset;
try { dataset = loadDataset(readJson(opt.tasks), readJson(opt.answers)); } catch (e) {
  if (e instanceof BenchRefusal) { console.error(`intel-bench: dataset refused: ${e.message}`); process.exit(EXIT.dataset_refused); }
  throw e;
}

const clock = opt.deterministic ? fakeClock() : null;
let runtime;
let model;
if (opt.runtime) {
  const mod = await import(pathToFileURL(path.resolve(process.cwd(), opt.runtime)).href);
  runtime = typeof mod.createRuntime === "function" ? await mod.createRuntime() : mod.default;
  model = { model_id: opt.modelId, digest: opt.modelDigest };
} else {
  // Default: a mock that loads nothing and answers a constant, so its accuracy is
  // meaningless by construction. On --deterministic a synthetic latency moves the fake clock.
  runtime = createMockRuntime({
    name: "intel-bench-default-mock", latency_ms: 0,
    respond: (req) => { if (clock) clock.advance(3 + (normalize(req.prompt).length % 17)); return "UNANSWERED (mock runtime)"; },
  });
  model = { model_id: "mock/constant-responder", digest: null };
}

const res = await runBenchmark({
  dataset, runtime, model, authorization: opt.authorization, protocol: opt.protocol, clock,
  hardware: opt.deterministic ? { platform: "fixed", arch: "fixed", cpu_model: "fixed", cpu_count: 0, total_memory_mb: 0, node_version: "fixed" } : null,
  generated_at: opt.deterministic ? "2026-01-01T00:00:00.000Z" : null,
});
if (!res.ok) {
  console.error(`intel-bench: refused: ${res.code}${res.detail ? `: ${res.detail}` : ""}`);
  process.exit(res.code === "authorization_required" || res.code === "authorization_unverified" ? EXIT.authorization_required : DATASET_CODES.has(res.code) ? EXIT.dataset_refused : EXIT.refused);
}
const text = serializeRecord(res.record);
if (opt.out) fs.writeFileSync(path.resolve(process.cwd(), opt.out), text);
else process.stdout.write(text);
if (!opt.quiet) {
  const m = res.record.metrics, p = res.record.provenance;
  console.error(`intel-bench: ${res.record.dataset.task_count} tasks x ${res.record.protocol.repetitions} on runtime ${p.runtime_kind}: accuracy ${m.overall.accuracy}, latency p50 ${m.latency_ms.p50} ms p95 ${m.latency_ms.p95} ms, failures ${m.failures}`);
  console.error(`intel-bench: measured=${p.measured} qualification_eligible=${p.qualification_eligible} (${p.evidence_status})${opt.out ? `; wrote ${opt.out}` : ""}`);
}
process.exit(EXIT.ok);
