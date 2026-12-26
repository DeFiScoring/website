#!/usr/bin/env node
// Release gate evaluator and contract fixtures (#246, #83).
//
// Standalone: not listed in test/run.mjs and not run by any workflow (those
// have owners; see #200). Run with:  node test/release-contract.mjs
//
// For every gate and contract: the passing bundle passes, and each failing
// fixture is caught with the expected status and message. Also covered: the
// waiver and feature-flag rules, determinism, exact decimal reconciliation,
// and, once the owning modules exist on the branch, the pinned #119
// vocabulary and #146 budgets cross-checked against worker/lib.
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  evaluate, GATES, CONTRACTS, STATUSES, USABLE, STATUS_VERSION,
  canonicalJson, contentHash, reconciles, valueObjectProblems, freshnessProblems,
} from "../scripts/release-gates.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const FIX = path.join(here, "fixtures", "release-contract");
const pass = JSON.parse(readFileSync(path.join(FIX, "pass.json"), "utf8"));
const failing = JSON.parse(readFileSync(path.join(FIX, "failing.json"), "utf8")).cases;

let failed = 0, passed = 0;
const ok = (cond, msg, extra) => {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.log(`  ✗ ${msg}${extra ? `\n      ${extra}` : ""}`); }
};
const clone = (x) => JSON.parse(JSON.stringify(x));
function setPath(obj, keys, value) {
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[k];
  const last = keys[keys.length - 1];
  if (value === null) { if (Array.isArray(o) && typeof last === "number") o[last] = null; else delete o[last]; }
  else o[last] = value;
}

console.log("passing bundle");
const base = evaluate(pass);
ok(base.result === "pass", "every gate and contract passes", JSON.stringify(base.blocking));
for (const g of GATES) ok(base.gates[g.key]?.status === "pass", `gate ${g.key} passes (${g.issue})`);
for (const c of CONTRACTS) ok(base.contracts[c]?.status === "pass", `contract ${c} passes`);
ok(canonicalJson(evaluate(pass)) === canonicalJson(base), "the same bundle gives the identical report");

console.log("failing fixtures (one change each)");
const covered = new Set();
for (const c of failing) {
  const b = clone(pass);
  // An array slot set to null stays null (to force an evaluator error); other nulls delete.
  for (const [keys, value] of c.set) {
    if (value === null && c.name.startsWith("evaluator crash")) { let o = b; for (const k of keys.slice(0, -1)) o = o[k]; o[keys.at(-1)] = null; }
    else setPath(b, keys, value);
  }
  const r = evaluate(b);
  const e = c.expect;
  const target = e.gate ? r.gates[e.gate] : r.contracts[e.contract];
  const fails = (target?.failures || []).join(" | ");
  const why = `got ${target?.status}: ${fails || target?.reason || ""}`;
  let good = target?.status === e.status && (!e.match || fails.includes(e.match));
  if (e.waiver_match) good = good && (target.waiver_notes || []).join(" ").includes(e.waiver_match);
  const blocks = r.blocking.includes(e.gate ?? `contract:${e.contract}`);
  if (["fail", "error"].includes(e.status)) good = good && blocks && r.result === "fail";
  if (["waived", "not_applicable"].includes(e.status)) good = good && !blocks;
  ok(good, c.name, why);
  if (e.status === "fail") covered.add(e.gate ?? e.contract);
}
for (const g of [...GATES.map((g) => g.key), ...CONTRACTS]) ok(covered.has(g), `${g} has at least one failing fixture`);

console.log("bundle-level errors");
ok(evaluate({ ...pass, schema: "release-evidence/0" }).result === "fail", "an unknown bundle schema fails");
ok(evaluate({ ...pass, evaluated_at: "yesterday" }).result === "fail", "no valid evaluation time fails");
{
  const b = clone(pass); b.flags = Object.fromEntries(Object.keys(pass.flags).map((k) => [k, false]));
  const r = evaluate(b);
  const na = GATES.filter((g) => g.flag).every((g) => r.gates[g.key].status === "not_applicable" && /feature flag .* is off/.test(r.gates[g.key].reason));
  ok(na, "every flagged gate states not_applicable with its flag when the flag is off");
  for (const [what, v] of [["missing", undefined], ["null", null], ["a word", "off"]]) {
    const u = clone(pass);
    for (const k of Object.keys(u.flags)) { if (v === undefined) delete u.flags[k]; else u.flags[k] = v; }
    const ru = evaluate(u);
    ok(GATES.filter((g) => g.flag).every((g) => ru.gates[g.key].status === "error" && ru.blocking.includes(g.key)), `a flag that is ${what} is an evaluation error, never "off"`);
  }
  ok(r.gates.no_fabrication.status === "pass" && r.gates.control_plane.status === "pass", "unflagged gates (no_fabrication, control_plane) are always evaluated");
}

console.log("helpers");
ok(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }) === canonicalJson({ a: [2, { c: 4, d: 3 }], b: 1 }), "canonical JSON ignores key order");
ok(/^sha256:[0-9a-f]{64}$/.test(contentHash({ x: 1 })), "content hash is sha256:<hex>");
ok(reconciles("1.0001", "1234444.45", "1234567.89"), "1.0001 × 1234444.45 = 1234567.894445 reconciles to a cap stated at 2 decimals");
ok(reconciles("1.0001", "1234444.45", "1234568"), "…and to a cap stated in whole dollars (compared at the cap's own precision)");
ok(!reconciles("1.0001", "1234444.45", "1234567.88") && !reconciles("1.0001", "1234444.45", "1234567"), "an off-by-one-unit cap fails at either precision");
ok(reconciles("0.1", "3", "0.3") && reconciles("0.1", "3", "0.30") && !reconciles("0.1", "3", "0.31"), "decimal strings multiply exactly (no float 0.30000000000000004)");
ok(!reconciles(null, "1", "1") && !reconciles("abc", "1", "1"), "missing or non-numeric inputs never reconcile");
ok(valueObjectProblems({ status: "observed_zero", value: 0, as_of: "2026-12-09T00:00:00Z", source: "x" }).length === 0, "observed_zero with 0 conforms");
ok(valueObjectProblems({ status: "insufficient", value: null }).some((p) => /no reason/.test(p)), "insufficient without a reason is caught");
ok(freshnessProblems({ status: "observed", as_of: "2026-12-09T12:10:00Z" }, { stale_after_ms: 1, withhold_after_ms: 2 }, Date.parse("2026-12-09T12:00:00Z")).some((p) => /invalid-age/.test(p)),
   "an as_of beyond clock skew in the future is invalid-age");

console.log("evidence that proves less than it seems (#246)");
{
  const LATE = "2099-01-01T00:00:00.000Z";
  const change = (fn) => { const b = clone(pass); fn(b); return evaluate(b); };
  const row = (b) => b.gates.top25_reconciliation.rows[0];
  const outage = (condition, output) => (b) => { b.gates.no_fabrication.cases.push({ path: "asset", condition, output }); };
  const refused = [
    ["provenance", "a snapshot dated after the evaluation", (b) => { b.gates.provenance.snapshots[0].as_of = LATE; }, "after the evaluation"],
    ["provenance", "a value beside an insufficient status", (b) => { Object.assign(b.gates.provenance.snapshots[0].items[0], { status: "insufficient" }); }, "carries value"],
    ["top25_reconciliation", "a price dated after the evaluation", (b) => { row(b).capitalization.price.as_of = LATE; }, "after the evaluation"],
    ["top25_reconciliation", "one row with no word on the other 24", (b) => { const g = b.gates.top25_reconciliation; g.rows = g.rows.slice(0, 1); delete g.eligible_rows; }, "eligible_rows"],
    ["top25_reconciliation", "an eligible count that differs from the rows", (b) => { b.gates.top25_reconciliation.eligible_rows = 25; }, "eligible_rows"],
    ["top25_reconciliation", "one asset ranked twice", (b) => { const g = b.gates.top25_reconciliation; g.rows[1] = { ...clone(g.rows[0]), rank: 2 }; }, "more than once"],
    ["top25_reconciliation", "a price and a supply both below zero", (b) => { const c = row(b).capitalization; c.price.value = "-1"; c.supply.value = "-1"; c.value = "1"; }, "below zero"],
    ["no_fabrication", "a score beside insufficient", outage("partial", { status: "insufficient", value: null, score: 700, reason: "x" }), "score 700 beside insufficient"],
    ["no_fabrication", "a score beside conflicting", outage("conflicting", { status: "conflicting", value: null, score: 700, reason: "x" }), "score 700 beside conflicting"],
    ["no_fabrication", "a stale answer with no status", outage("stale", { score: 700 }), "no status"],
    ["no_fabrication", "a stale value dated after the evaluation", outage("stale", { status: "stale", value: 1, as_of: LATE, source: "x" }), "after the evaluation"],
    ["control_plane", "no list of mutations", (b) => { delete b.gates.control_plane.mutations; }, "no list of mutations"],
    ["control_plane", "a route that does not say whether it changes anything", (b) => { b.gates.control_plane.routes.push({ method: "POST", path: "/api/admin/x" }); }, "does not say"],
    ["control_plane", "an audit row dated after the evaluation", (b) => { b.gates.control_plane.mutations[0].audit_rows[0].at = LATE; }, "after the evaluation"],
    ["workflows", "a failing run after a passing one", (b) => { const g = b.gates.workflows; const r = clone(g.runs.find((x) => x.viewport === "390")); r.steps[0].reached = false; g.runs.push(r); }, "unreachable"],
  ];
  for (const [gate, name, fn, match] of refused) {
    const g = change(fn).gates[gate];
    ok(g.status === "fail" && g.failures.join(" | ").includes(match), `${gate}: ${name} fails`, JSON.stringify(g));
  }
  ok(change((b) => { b.gates.control_plane.mutations = []; }).gates.control_plane.status === "pass", "an empty list of mutations says there were none");
  ok(change((b) => { b.gates.provenance.snapshots[0].as_of = "2026-12-09T12:04:00.000Z"; }).gates.provenance.status === "pass", "five minutes of clock skew are allowed");
  for (const c of CONTRACTS) {
    const r = change((b) => { b.contracts[c] = {}; });
    ok(r.contracts[c].status === "fail" && r.blocking.includes(`contract:${c}`), `contract ${c}: nothing to check is not a pass`);
  }
}

console.log("CLI");
{
  const cli = path.join(root, "scripts", "release-gates.mjs");
  const p = spawnSync(process.execPath, [cli, path.join(FIX, "pass.json")], { encoding: "utf8" });
  ok(p.status === 0 && JSON.parse(p.stdout).result === "pass", "exit 0 and a pass report for the passing bundle");
  const q = spawnSync(process.execPath, [cli, path.join(FIX, "pass.json"), "--now", "2027-06-01T00:00:00.000Z"], { encoding: "utf8" });
  const rq = JSON.parse(q.stdout);
  ok(q.status === 1 && rq.contracts.freshness.status === "fail", "--now six months later: the same evidence goes stale and blocks (exit 1)");
}

console.log("candidate artifact (fail-closed, candidate-specific)");
{
  const { candidateArtifact, GATE_POLICY, GATES: G } = await import("../scripts/release-gates.mjs");
  const SHA = "0000000000000000000000000000000000000000";
  const dated = (b, at) => ({ ...b, flags_source: "fixture flags", gates: Object.fromEntries(Object.entries(b.gates).map(([k, v]) => [k, { ...v, collected_at: at }])) });
  ok(G.every((g) => GATE_POLICY[g.key] && GATE_POLICY[g.key].stage && GATE_POLICY[g.key].max_evidence_age_h > 0), "every gate has a stage, calibration and maximum evidence age");
  ok(G.every((g) => { const p = GATE_POLICY[g.key]; return /^#\d+$/.test(p.producer_issue) && (p.producer === null || existsSync(path.join(root, p.producer))); }),
    "every gate names its evidence producer, a file that exists, or null, and the issue that owns the evidence");
  ok(Object.values(GATE_POLICY).every((p) => p.producer !== null || p.cost.runs === 0), "a gate with no producer has no measured cost");
  ok(Object.values(GATE_POLICY).every((p) => p.cost.median_s === null ? p.cost.runs === 0 : p.cost.runs >= 3), "a cost figure is either unmeasured (null, 0 runs) or measured over at least 3 runs");
  const good = candidateArtifact(dated(pass, "2026-12-09T11:00:00.000Z"), { commit: SHA });
  ok(good.result === "pass", "dated, flag-sourced evidence for the named commit passes", good.blocking);
  ok(G.every((g) => good.gates[g.key].producer === GATE_POLICY[g.key].producer
    && good.notes.includes(`${g.key}: no evidence producer yet (${GATE_POLICY[g.key].producer_issue})`) === (GATE_POLICY[g.key].producer === null)),
    "the artifact names each gate's producer and notes each gate that has none", good.notes);
  const early = candidateArtifact(dated(pass, "2099-01-01T00:00:00.000Z"), { commit: SHA });
  ok(early.result === "fail" && G.every((g) => early.gates[g.key].status === "error"), "evidence dated after the evaluation is an evaluation error");
  const noContract = candidateArtifact({ ...dated(pass, "2026-12-09T11:00:00.000Z"), contracts: undefined }, { commit: SHA });
  ok(noContract.result === "fail" && CONTRACTS.every((c) => noContract.blocking.includes(`contract:${c}`)), "a candidate with no contract evidence blocks");
  const fewer = dated(clone(pass), "2026-12-09T11:00:00.000Z");
  fewer.gates.no_fabrication.cases = fewer.gates.no_fabrication.cases.filter((c) => c.path !== "nft");
  const gap = candidateArtifact(fewer, { commit: SHA });
  ok(gap.gates.no_fabrication.status === "error" && gap.gates.no_fabrication.failures.some((f) => f.startsWith("path nft:")), "an outage path nobody tried blocks", JSON.stringify(gap.gates.no_fabrication.failures));
  fewer.gates.no_fabrication.not_covered = [{ path: "nft", reason: "not shipped" }, { condition: "error", reason: "same handler as timeout" }, { condition: "empty", reason: "not shipped" }];
  const named = candidateArtifact(fewer, { commit: SHA });
  ok(named.gates.no_fabrication.status === "pass" && named.gates.no_fabrication.not_covered.length === 3, "named with a reason, it passes and the report shows it");
  // Outage evidence from a suite with its own pinned clock (scripts/outage-evidence.mjs).
  {
    const { addOutageSuite, runOutageSuite } = await import("../scripts/outage-evidence.mjs");
    const clockAt = (at, as_of) => {
      const b = dated(clone(pass), "2026-12-09T11:00:00.000Z");
      b.gates.no_fabrication.cases.push({ path: "asset", condition: "stale", evaluated_at: at, output: { status: "stale", value: 1, as_of, source: "x", reason: "older" } });
      return candidateArtifact(b, { commit: SHA, now: "2026-12-10T00:00:00.000Z" }).gates.no_fabrication;
    };
    const later = clockAt("2026-12-09T20:00:00.000Z", "2026-12-09T19:00:00.000Z");
    ok(later.status === "pass", "an outage case is judged at the clock its suite states", JSON.stringify(later.failures));
    ok(clockAt("2026-12-09T20:00:00.000Z", "2026-12-09T21:00:00.000Z").status === "fail", "an answer dated after its own suite's clock fails");
    ok(clockAt("2026-12-11T00:00:00.000Z", "2026-12-09T19:00:00.000Z").status === "error", "a suite clock after the evaluation is refused, so it cannot excuse a future date");
    ok(clockAt("soon", "2026-12-09T19:00:00.000Z").status === "fail" && clockAt(null, "2026-12-09T19:00:00.000Z").status === "fail", "a suite clock that cannot be read fails");
    const one = { evaluated_at: "2026-12-09T20:00:00.000Z", gates: { no_fabrication: { cases: [{ path: "asset", condition: "error", output: {} }] } } };
    const add = (r) => { const b = { gates: {} }; const p = addOutageSuite(b, r); return [p.status, b.gates.no_fabrication?.cases.length ?? 0].join(); };
    ok(add({ exit: 0, bundle: one }) === "ran,1", "a passing outage suite adds its cases");
    ok([{ exit: 1, bundle: one }, { exit: null, signal: "SIGTERM", bundle: one }, { exit: 0, bundle: null }, { exit: 0, bundle: { ...one, evaluated_at: undefined } }, { exit: 0, bundle: { ...one, gates: { no_fabrication: { cases: [] } } } }]
      .every((r) => add(r) === "error,0"), "a suite that failed, was stopped, wrote nothing or states no clock adds no case");
    const real = runOutageSuite(root);
    const b = dated(clone(pass), "2026-12-09T11:00:00.000Z");
    b.gates.no_fabrication.cases = [];
    const rec = addOutageSuite(b, real);
    const g = candidateArtifact(b, { commit: SHA, now: "2099-01-01T00:00:00.000Z" }).gates.no_fabrication;
    ok(rec.status === "ran" && rec.cases >= 20 && !(g.failures || []).some((f) => /no outage case|unknown|produced|after the evaluation/.test(f)),
      "the real outage suite tries every condition and path, and its answers pass the gate", JSON.stringify([rec, g.failures]));
    ok(runOutageSuite(root, { suite: "test/no-such-suite.mjs" }).exit !== 0, "an outage suite that does not exist is not a pass");
  }
  const other = candidateArtifact(dated(pass, "2026-12-09T11:00:00.000Z"), { commit: "1234567" });
  ok(other.result === "fail" && other.blocking.includes("candidate"), "evidence produced for another commit blocks");
  const none = candidateArtifact(dated(pass, "2026-12-09T11:00:00.000Z"), {});
  ok(none.result === "fail" && none.blocking.includes("candidate"), "no candidate commit blocks");
  const undated = candidateArtifact({ ...pass, flags_source: "x" }, { commit: SHA });
  ok(undated.result === "fail" && undated.gates.provenance.status === "error", "undated evidence turns a pass into an evaluation error");
  const stale = candidateArtifact(dated(pass, "2026-12-01T00:00:00.000Z"), { commit: SHA, now: "2026-12-09T12:00:00.000Z" });
  ok(stale.gates.provenance.status === "error" && stale.gates.restore_rehearsal.status === "pass", "evidence past a gate's max age errors; a periodic gate's longer window still holds");
  const OFF = Object.fromEntries(Object.keys(pass.flags).map((k) => [k, false]));
  for (const now of ["soon", "", 0]) {
    const unclear = candidateArtifact(dated(pass, "2026-12-01T00:00:00.000Z"), { commit: SHA, now });
    ok(unclear.result === "fail" && unclear.blocking.includes("clock"), `a clock that reads ${JSON.stringify(now)} blocks, whatever the evidence says`, unclear.blocking);
  }
  const waiverCase = clone(pass);
  for (const [keys, value] of failing.find((c) => c.name.startsWith("waiver: named role")).set) setPath(waiverCase, keys, value);
  const waivedAt = (now) => candidateArtifact(dated(waiverCase, "2026-12-15T23:00:00.000Z"), { commit: SHA, now });
  ok(waivedAt("2026-12-15T23:59:59.000Z").gates.control_plane.status === "waived" && waivedAt("2026-12-16T00:00:00.000Z").gates.control_plane.status === "error" && waivedAt("2026-12-16T00:00:00.000Z").blocking.includes("control_plane"),
    "a waiver that was valid when the bundle was written blocks once it has expired");
  const off = candidateArtifact({ ...dated(pass, "2026-12-09T11:00:00.000Z"), flags: OFF, flags_source: undefined }, { commit: SHA });
  ok(off.gates.provenance.status === "error" && off.result === "fail", "not_applicable without a declared flags source is an error");
  const offOk = candidateArtifact({ ...dated(pass, "2026-12-09T11:00:00.000Z"), flags: OFF }, { commit: SHA });
  ok(offOk.gates.provenance.status === "not_applicable" && offOk.result === "pass", "not_applicable with a declared flags source is accepted and stated");
}

console.log("cross-checks against owning modules (run once they are on this branch)");
const ds = path.join(root, "worker", "lib", "data-status.js");
if (existsSync(ds)) {
  const m = await import(pathToFileURL(ds));
  ok(m.STATUS_VERSION === STATUS_VERSION, `#119 STATUS_VERSION is ${STATUS_VERSION}`);
  ok(canonicalJson([...m.STATUSES].sort()) === canonicalJson([...STATUSES].sort()), "pinned vocabulary equals worker/lib/data-status.js STATUSES");
  ok(canonicalJson([...m.USABLE].sort()) === canonicalJson([...USABLE].sort()), "pinned usable set equals worker/lib/data-status.js USABLE");
} else console.log("  – worker/lib/data-status.js not on this branch (#265 open); pinned copy used");
const fr = path.join(root, "worker", "lib", "freshness.js");
if (existsSync(fr)) {
  const m = await import(pathToFileURL(fr));
  for (const [k, b] of Object.entries(pass.contracts.freshness.budgets)) {
    const d = m.DATASETS?.[k];
    ok(d && d.stale_after_ms === b.stale_after_ms && d.withhold_after_ms === b.withhold_after_ms, `fixture budget ${k} equals worker/lib/freshness.js`);
  }
} else console.log("  – worker/lib/freshness.js not on this branch (#283 open); fixture budgets used");

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
