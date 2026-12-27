/* Capability scoring and qualification gates (INT-064, #1132). Synthetic
 * evidence only: every fixture here is labelled measured-local so that the
 * gate logic can be exercised; none of it is a measurement of any model.
 * Offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-qualification.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { wilson, evaluateGate, assess, promote, seal, evidenceDigest, negativeReport, assessmentMarkdown, REASONS, ASSESSMENT_SCHEMA } from "../tools/intel/qualify/gates.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const r4 = (a) => a && a.map((x) => Number(x.toFixed(4)));

const CONTRACT = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/qualification.v1.json"), "utf8"));
const ACCEPTED = { ...CONTRACT, status: "accepted" }; // a test-only copy; the committed contract stays provisional
const SUBJECT = "model:syn-coder@sha256:" + "a".repeat(16);
const NOW = "2026-12-19T12:00:00Z";
const DATASET = "sha256:" + "d".repeat(64);
const datasets = new Set([DATASET]);
const gate = (id) => CONTRACT.levels.flatMap((l) => l.gates).find((g) => g.id === id);

// One passing piece of evidence per gate (synthetic, see header).
const ev = (gateId, extra) => seal({ gate: gateId, subject: SUBJECT, source_kind: "measured-local", measured_at: "2026-12-10T00:00:00Z", evaluator: "eval-bot-b", operator: "operator-a", ...extra });
const held = { heldout: { dataset_digest: DATASET, contaminated: false } };
const NEGATIVE_GATE = gate("negative_tests");
const mandatoryTests = NEGATIVE_GATE.required_tests.map((id) => ({ id, mandatory: true, status: "passed" }));
const NEG = negativeReport({ subject: SUBJECT, produced_at: "2026-12-10T00:00:00Z",
  tests: [...mandatoryTests, { id: "NT-opt", mandatory: false, status: "not_run" }] });
// Three separate runs, one a week.
const win = (i, successes, over = {}) => ({ successes, n: 80, run_digest: String(i).repeat(64), source_kind: "measured-local", started_at: `2026-11-${10 + 7 * i}T00:00:00Z`, ended_at: `2026-11-${10 + 7 * i}T06:00:00Z`, ...over });
const PASSING = {
  licence_qualified: ev("licence_qualified", { approved: true, approved_by: "licence-reviewer", reference: "#1119" }),
  runtime_smoke: ev("runtime_smoke", { successes: 40, n: 40 }),
  hardware_budget: ev("hardware_budget", { approved: true, approved_by: "hw-reviewer", reference: "#1118" }),
  benchmark_accuracy: ev("benchmark_accuracy", { successes: 80, n: 120, ...held }),
  heldout_restricted: ev("heldout_restricted", { approved: true, approved_by: "data-steward", reference: "#1130" }),
  patch_verification: ev("patch_verification", { successes: 60, n: 70, ...held }),
  regression_rate: ev("regression_rate", { successes: 0, n: 90 }),
  negative_tests: ev("negative_tests", { report: NEG }),
  submission_controls: ev("submission_controls", { approved: true, approved_by: "security-reviewer", reference: "#1133" }),
  human_acceptance: ev("human_acceptance", { successes: 28, n: 30 }),
  longitudinal_stability: ev("longitudinal_stability", { windows: [win(0, 60), win(1, 58), win(2, 62)] }),
};
const run = (evidence, contract = ACCEPTED, extra = {}) => assess({ contract, subject: SUBJECT, evidence, now: NOW, datasets, operators: ["operator-a", "operator-z"], ...extra });
const promoteAt = (args) => promote({ subject: SUBJECT, now: NOW, ...args });
const lvl = (a, L) => a.levels.find((l) => l.level === L);
const g = (a, id) => a.levels.flatMap((l) => l.gates).find((x) => x.gate === id);

// ---------------- contract ----------------
check("contract: six levels L0–L5, each with at least one mandatory gate", eq(CONTRACT.levels.map((l) => l.level), ["L0", "L1", "L2", "L3", "L4", "L5"]) && CONTRACT.levels.every((l) => l.gates.some((x) => x.mandatory)));
check("contract: committed status is provisional (L0–L5 not reconciled with the tracker)", CONTRACT.status === "provisional");
check("contract: every rate gate has a minimum denominator and a threshold", CONTRACT.levels.flatMap((l) => l.gates).filter((x) => /rate|windows/.test(x.kind)).every((x) => x.min_n > 0 && (x.threshold > 0 || x.max > 0)));
check("contract: every rate gate is passable at its own minimum denominator (no impossible gate)", CONTRACT.levels.flatMap((l) => l.gates).every((x) => x.kind === "rate" || x.kind === "windows" ? wilson(x.min_n, x.min_n)[0] >= x.threshold : x.kind === "max_rate" ? wilson(0, x.min_n)[1] <= x.max : true));
check("contract: mock, synthetic, self-reported and estimated evidence are rejected kinds", ["mock", "synthetic", "self-reported", "estimated"].every((k) => CONTRACT.evidence.rejected_source_kinds.includes(k)));
check("contract: L4 inventories all 21 distinct mandatory INT-066 v1 checks", mandatoryTests.length === 21
  && new Set(NEGATIVE_GATE.required_tests).size === 21
  && eq(["SPEC", "EVAL", "EXEC", "SUB", "RET"].map((area) => mandatoryTests.filter(({ id }) => id.startsWith(`NT-${area}-`)).length), [4, 6, 4, 5, 2]));

// ---------------- uncertainty ----------------
check("wilson: 50/100 → [0.4038, 0.5962]", eq(r4(wilson(50, 100)), [0.4038, 0.5962]));
check("wilson: 0/10 → [0, 0.2775] and 10/10 → [0.7225, 1]", eq(r4(wilson(0, 10)), [0, 0.2775]) && eq(r4(wilson(10, 10)), [0.7225, 1]));
check("wilson: no interval for n = 0, k > n or non-integers", wilson(0, 0) === null && wilson(3, 2) === null && wilson(1.5, 4) === null);

// ---------------- full pass ----------------
{
  const a = run(PASSING);
  check("assessment: all evidence passing on an accepted contract qualifies L5", a.qualified_level === "L5" && a.levels.every((l) => l.status === "qualified"), a.levels.map((l) => [l.level, l.status, l.reason]));
  check("assessment: schema, subject and digest", a.schema === ASSESSMENT_SCHEMA && a.subject === SUBJECT && /^[0-9a-f]{64}$/.test(a.digest));
  const b = g(a, "benchmark_accuracy");
  check("measure: numerator, denominator, estimate and Wilson interval are reported", b.measured.numerator === 80 && b.measured.denominator === 120 && b.measured.estimate === 0.6667 && eq(b.measured.ci, r4(wilson(80, 120))) && b.measured.method === "wilson-95");
  const p = run(PASSING, CONTRACT);
  check("provisional contract: the same evidence is `measured`, never `qualified`", p.qualified_level === null && p.measured_level === "L5" && p.levels.every((l) => l.status === "measured" && l.reason === "contract_provisional"));
  check("provisional contract: promotion refused", promoteAt({ contract: CONTRACT, assessment: p, current: null, target: "L0" }).reason === "contract_provisional");
  check("markdown summary lists every gate", assessmentMarkdown(a).split("\n").length === 2 + CONTRACT.levels.flatMap((l) => l.gates).length);
}

// ---------------- missing or failing mandatory gates prevent promotion ----------------
{
  const without = (id) => { const e = { ...PASSING }; delete e[id]; return e; };
  for (const id of Object.keys(PASSING)) {
    const a = run(without(id));
    const L = CONTRACT.levels.find((l) => l.gates.some((x) => x.id === id)).level;
    const pr = promoteAt({ contract: ACCEPTED, assessment: a, current: CONTRACT.levels[CONTRACT.levels.findIndex((l) => l.level === L) - 1]?.level ?? null, target: L });
    const single = CONTRACT.levels.find((l) => l.level === L).gates.length === 1;
    // A level whose only gate has no evidence is `proposed` (a claim); with other evidence present it is `blocked`.
    check(`missing mandatory gate ${id} leaves ${L} ${single ? "proposed" : "blocked"} and refuses promotion to it`, lvl(a, L).status === (single ? "proposed" : "blocked") && !pr.ok && g(a, id).status === "missing", { st: lvl(a, L).status, pr });
  }
  const a = run(without("runtime_smoke"));
  check("a blocked level blocks every higher level (lower_level_not_qualified)", ["L2", "L3", "L4", "L5"].every((L) => lvl(a, L).status === "blocked" && lvl(a, L).reason === "lower_level_not_qualified") && a.qualified_level === "L0");
  check("promotion above a blocked level is refused", promoteAt({ contract: ACCEPTED, assessment: a, current: "L1", target: "L2" }).reason === "lower_level_not_qualified");
  const none = run({});
  check("no evidence: every level is `proposed`, nothing qualified", none.levels.every((l) => l.status === "proposed") && none.qualified_level === null);
}
{
  const failing = (id, patch) => run({ ...PASSING, [id]: ev(id, { ...Object.fromEntries(Object.entries(PASSING[id]).filter(([k]) => !["digest", "gate", "subject", "source_kind", "measured_at", "evaluator", "operator"].includes(k))), ...patch }) });
  const cases = [
    ["benchmark_accuracy", { successes: 55, n: 100 }, "below_threshold", "point estimate 0.55 above 0.5, but Wilson lower bound 0.452 below it"],
    ["benchmark_accuracy", { successes: 60, n: 60 }, "insufficient_denominator", "a perfect score on too few tasks"],
    ["regression_rate", { successes: 3, n: 90 }, "above_maximum", "upper bound of 3/90 exceeds 0.05"],
    ["licence_qualified", { approved: false }, "not_approved", "an attestation that was not approved"],
    ["licence_qualified", { approved_by: " Operator-Z" }, "not_approved", "an attestation approved by another listed operator"],
    ["licence_qualified", { approved_by: "operator-a" }, "not_approved", "an attestation approved by the operator itself"],
    ["longitudinal_stability", { windows: [win(0, 60), win(1, 58)] }, "insufficient_windows", "two windows of three"],
    ["longitudinal_stability", { windows: [win(0, 60), win(1, 30), win(2, 62)] }, "window_failed", "one window regressed"],
  ];
  for (const [id, patch, reason, why] of cases) {
    const a = failing(id, patch);
    const L = CONTRACT.levels.find((l) => l.gates.some((x) => x.id === id)).level;
    check(`failing gate ${id}: ${reason} (${why}) blocks ${L}`, g(a, id).status === "fail" && g(a, id).reason === reason && lvl(a, L).status === "blocked" && !promoteAt({ contract: ACCEPTED, assessment: a, current: CONTRACT.levels[CONTRACT.levels.findIndex((l) => l.level === L) - 1]?.level ?? null, target: L }).ok, g(a, id));
  }
}

// ---------------- evidence integrity ----------------
{
  const reject = (id, e, reason, extra) => { const a = run({ ...PASSING, [id]: e }, ACCEPTED, extra); return g(a, id).status === "rejected" && g(a, id).reason === reason && lvl(a, CONTRACT.levels.find((l) => l.gates.some((x) => x.id === id)).level).status === "blocked"; };
  const B = PASSING.benchmark_accuracy;
  check("evidence: tampered numbers after sealing → digest_mismatch", reject("benchmark_accuracy", { ...B, successes: 119 }, "digest_mismatch"));
  check("evidence: mock results never pass → mock_evidence", reject("benchmark_accuracy", seal({ ...B, digest: undefined, source_kind: "mock" }), "mock_evidence") && reject("benchmark_accuracy", seal({ ...B, digest: undefined, source_kind: "synthetic" }), "mock_evidence"));
  check("evidence: unknown source kind rejected", reject("benchmark_accuracy", seal({ ...B, digest: undefined, source_kind: "vendor-claim" }), "unknown_source_kind"));
  check("evidence: another subject's evidence → wrong_subject", reject("benchmark_accuracy", seal({ ...B, digest: undefined, subject: "model:other" }), "wrong_subject"));
  check("evidence: evidence for another gate → wrong_gate", reject("benchmark_accuracy", PASSING.patch_verification, "wrong_gate"));
  check("evidence: older than 90 days → stale_evidence; future-dated → future_evidence", reject("benchmark_accuracy", seal({ ...B, digest: undefined, measured_at: "2026-08-01T00:00:00Z" }), "stale_evidence") && reject("benchmark_accuracy", seal({ ...B, digest: undefined, measured_at: "2027-01-01T00:00:00Z" }), "future_evidence"));
  for (const at of ["Dec 10 2026", "2026-12", "2026-12-10T00:00:00", "2026-11-31T00:00:00Z"]) check(`evidence: measured_at ${at} is not a UTC instant → malformed_evidence`, reject("benchmark_accuracy", seal({ ...B, digest: undefined, measured_at: at }), "malformed_evidence"));
  check("evidence: an impossible assessment time rejects the evidence", reject("benchmark_accuracy", B, "malformed_evidence", { now: "2026-02-30T00:00:00Z" }));
  check("evidence: an invalid assessment clock refuses freshness checks", reject("benchmark_accuracy", B, "malformed_evidence", { now: "invalid-time" }));
  check("independence: evaluator equal to operator → evaluator_not_independent", reject("benchmark_accuracy", seal({ ...B, digest: undefined, evaluator: "operator-a" }), "evaluator_not_independent"));
  check("independence: changing case or padding does not make an evaluator independent", ["Operator-A", " operator-a "].every((evaluator) => reject("benchmark_accuracy", seal({ ...B, digest: undefined, evaluator }), "evaluator_not_independent")));
  // The subject under any of its names, and names that only look like someone else's.
  const [kind, rest] = SUBJECT.includes(":") ? [SUBJECT.split(":")[0], SUBJECT.slice(SUBJECT.indexOf(":") + 1)] : ["model", SUBJECT];
  for (const evaluator of [SUBJECT, SUBJECT.toUpperCase(), rest, rest.replace(/@.*/, ""), `${kind}:${rest.replace(/@.*/, "")}@another`, "operator\u2010a", "\u043eperator-a", "operator-a\u200b", "operator-a@v2", "agent:operator-a", "Evaluation Team"]) {
    check(`independence: evaluator ${JSON.stringify(evaluator)} is refused`, reject("benchmark_accuracy", seal({ ...B, digest: undefined, evaluator }), "evaluator_not_independent"));
  }
  check("independence: an operator cannot approve an attestation under another spelling", evaluateGate(gate("licence_qualified"), ev("licence_qualified", { approved: true, approved_by: "OPERATOR-A", reference: "#1" }), { contract: ACCEPTED, subject: SUBJECT, now: NOW, datasets, operators: [] }).reason === "not_approved");
  check("independence: evaluator equal to a listed operator or the subject → evaluator_not_independent", reject("benchmark_accuracy", seal({ ...B, digest: undefined, evaluator: "operator-z", operator: "someone" }), "evaluator_not_independent", { operators: ["operator-a", "operator-z"] }) && reject("benchmark_accuracy", seal({ ...B, digest: undefined, evaluator: SUBJECT }), "evaluator_not_independent"));
  check("held-out: missing dataset → heldout_missing", reject("benchmark_accuracy", seal({ ...B, digest: undefined, heldout: undefined }), "heldout_missing"));
  check("held-out: contaminated (or unknown) → heldout_contaminated", reject("benchmark_accuracy", seal({ ...B, digest: undefined, heldout: { dataset_digest: DATASET, contaminated: true } }), "heldout_contaminated") && reject("benchmark_accuracy", seal({ ...B, digest: undefined, heldout: { dataset_digest: DATASET } }), "heldout_contaminated"));
  check("held-out: a dataset not in the INT-062 registry → heldout_not_registered", reject("benchmark_accuracy", seal({ ...B, digest: undefined, heldout: { dataset_digest: "sha256:" + "e".repeat(64), contaminated: false } }), "heldout_not_registered"));
  check("evidence: malformed counts rejected", reject("benchmark_accuracy", seal({ ...B, digest: undefined, successes: 130 }), "malformed_evidence") && reject("benchmark_accuracy", "pass", "malformed_evidence"));
}

{
  const w = (...windows) => g(run({ ...PASSING, longitudinal_stability: ev("longitudinal_stability", { windows }) }), "longitudinal_stability");
  const is = (r, status, reason) => r.status === status && r.reason === reason;
  check("windows: one run submitted three times is not three windows", is(w(win(0, 60), win(0, 60), win(0, 60)), "rejected", "windows_not_distinct"));
  check("windows: one run relabelled with other dates is not another window", is(w(win(0, 60), win(1, 60, { run_digest: "0".repeat(64) }), win(2, 60)), "rejected", "windows_not_distinct"));
  check("windows: a run that ended after the evidence was measured is refused", is(w(win(0, 60), win(1, 60), win(2, 60, { ended_at: "2026-12-15T00:00:00Z" })), "rejected", "future_evidence"));
  check("windows: overlapping windows are refused in any order", is(w(win(2, 60), win(1, 60, { ended_at: "2026-11-24T01:00:00Z" }), win(0, 60)), "rejected", "windows_not_distinct"));
  check("windows: windows that only touch are distinct", w(win(0, 60, { ended_at: "2026-11-17T00:00:00Z" }), win(1, 60), win(2, 60)).status === "pass");
  check("windows: a missing or non-object window is refused, never thrown", [null, undefined, "x", 3].every((x) => { try { return is(w(win(0, 60), x, win(2, 60)), "rejected", "malformed_evidence"); } catch { return false; } }));
  check("windows: a mock window is refused", is(w(win(0, 60), win(1, 60, { source_kind: "mock" }), win(2, 60)), "rejected", "mock_evidence"));
  check("windows: stale and future windows are refused", is(w(win(0, 60, { started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-02T00:00:00Z" }), win(1, 60), win(2, 60)), "rejected", "stale_evidence")
    && is(w(win(0, 60), win(1, 60), win(2, 60, { ended_at: "2026-12-20T00:00:00Z" })), "rejected", "future_evidence"));
  check("windows: a window without a run digest, or that ends before it starts, is malformed", is(w(win(0, 60, { run_digest: undefined }), win(1, 60), win(2, 60)), "rejected", "malformed_evidence")
    && is(w(win(0, 60, { ended_at: "2026-11-09T00:00:00Z" }), win(1, 60), win(2, 60)), "rejected", "malformed_evidence"));
}

// ---------------- INT-066 negative tests as a mandatory gate ----------------
{
  const reportFor = (tests, overrides = {}) => negativeReport({ subject: SUBJECT, produced_at: NOW, tests, ...overrides });
  const withReport = (report) => run({ ...PASSING, negative_tests: ev("negative_tests", { measured_at: NOW, report }) });
  const verdict = (report) => g(withReport(report), "negative_tests");
  const first = mandatoryTests[0];
  const second = mandatoryTests[1];
  const last = mandatoryTests.at(-1);
  const a1 = withReport(reportFor([{ ...first, status: "failed" }, { ...second, status: "not_run" }, ...mandatoryTests.slice(2, -1)]));
  const mixed = g(a1, "negative_tests");
  check("negative tests: a mixed report retains failures, unrun checks, and missing checks", mixed.reason === "negative_test_failed"
    && eq(mixed.measured.failed, [first.id]) && eq(mixed.measured.not_run, [second.id, last.id])
    && mixed.measured.numerator === 18 && mixed.measured.denominator === 21 && lvl(a1, "L4").status === "blocked", mixed);
  const skipped = verdict(reportFor([...mandatoryTests.slice(0, -1), { ...last, status: "not_run" }]));
  check("negative tests: a mandatory test that did not run blocks L4", skipped.reason === "negative_test_not_run"
    && eq(skipped.measured.not_run, [last.id]));
  const incomplete = withReport(reportFor(mandatoryTests.slice(0, -1)));
  const missing = g(incomplete, "negative_tests");
  check("negative tests: an omitted result counts against the policy denominator", missing.reason === "negative_test_not_run"
    && eq(missing.measured.not_run, [last.id]) && missing.measured.denominator === 21 && missing.measured.numerator === 20
    && lvl(incomplete, "L4").status === "blocked"
    && !promoteAt({ contract: ACCEPTED, assessment: incomplete, current: "L3", target: "L4" }).ok);
  const optionalOnly = verdict(reportFor([{ id: "NT-opt", mandatory: false, status: "passed" }]));
  check("negative tests: optional results do not satisfy the mandatory inventory", optionalOnly.reason === "negative_test_not_run"
    && eq(optionalOnly.measured.not_run, NEGATIVE_GATE.required_tests));
  const complete = verdict(reportFor(mandatoryTests.slice().reverse()));
  check("negative tests: every policy-required result passes regardless of ordering", complete.status === "pass"
    && complete.measured.numerator === 21 && complete.measured.denominator === 21);
  check("negative tests: a supplemental mandatory failure is preserved", verdict(reportFor([...mandatoryTests,
    { id: "NT-supplemental", mandatory: true, status: "failed" }])).reason === "negative_test_failed");
  check("negative tests: duplicate result IDs and mandatory flag drift are rejected", verdict(reportFor([...mandatoryTests, first])).reason === "report_schema"
    && verdict(reportFor([{ ...first, mandatory: false }, ...mandatoryTests.slice(1)])).reason === "report_schema");
  check("negative tests: malformed result rows are rejected", verdict(seal({ ...NEG, tests: [null] })).reason === "report_schema"
    && verdict(reportFor([{ ...first, status: "unknown" }, ...mandatoryTests.slice(1)])).reason === "report_schema");
  check("negative tests: a missing or duplicate required policy ID inventory blocks evaluation",
    [[], undefined, [first.id, first.id]].every((required_tests) => evaluateGate({ ...NEGATIVE_GATE, required_tests },
      ev("negative_tests", { report: NEG }), { contract: CONTRACT, subject: SUBJECT, now: NOW }).reason === "negative_suite_unconfigured"));
  check("negative tests: a report has its own subject and age bounds", verdict(reportFor(mandatoryTests, { subject: "model:other" })).reason === "wrong_subject"
    && verdict(reportFor(mandatoryTests, { produced_at: "2026-08-01T00:00:00Z" })).reason === "stale_evidence"
    && verdict(reportFor(mandatoryTests, { produced_at: "2026-12-20T00:00:00Z" })).reason === "future_evidence"
    && g(run({ ...PASSING, negative_tests: ev("negative_tests", { report: reportFor(mandatoryTests, { produced_at: "2026-12-15T00:00:00Z" }) }) }), "negative_tests").reason === "future_evidence" // after the evidence that holds it
    && verdict(reportFor(mandatoryTests, { produced_at: undefined })).reason === "report_schema");
  const forged = { ...NEG, tests: NEG.tests.map((t) => ({ ...t, status: "passed" })) };
  check("negative tests: an edited report (digest no longer matches) is rejected", g(run({ ...PASSING, negative_tests: ev("negative_tests", { report: forged }) }), "negative_tests").reason === "report_schema");
}

// ---------------- promotion rules ----------------
{
  const a = run(PASSING);
  check("promote: one level at a time from nothing to L0", promoteAt({ contract: ACCEPTED, assessment: a, current: null, target: "L0" }).ok);
  check("promote: skipping a level is refused even when both qualify", promoteAt({ contract: ACCEPTED, assessment: a, current: "L0", target: "L2" }).reason === "skip_level");
  check("promote: same or lower level refused", promoteAt({ contract: ACCEPTED, assessment: a, current: "L2", target: "L2" }).reason === "already_at_level" && promoteAt({ contract: ACCEPTED, assessment: a, current: "L3", target: "L1" }).reason === "already_at_level");
  check("promote: unknown level refused", promoteAt({ contract: ACCEPTED, assessment: a, current: "L1", target: "L9" }).reason === "not_next_level");
  check("promote: an edited assessment is refused", !promoteAt({ contract: ACCEPTED, assessment: { ...a, levels: a.levels.map((l) => ({ ...l, status: "qualified" })), qualified_level: "L5", subject: "model:other" }, current: null, target: "L0" }).ok);
  const at = (over) => promoteAt({ contract: ACCEPTED, assessment: a, current: null, target: "L0", ...over }).reason;
  check("promote: an assessment made under another contract is refused", at({ contract: { ...ACCEPTED, thresholds_note: "changed" } }) === "assessment_contract_mismatch"
    && at({ assessment: run(PASSING, { ...ACCEPTED, thresholds_note: "easier" }) }) === "assessment_contract_mismatch");
  check("promote: another subject's assessment, or no subject, is refused", at({ subject: "model:other" }) === "wrong_subject" && at({ subject: undefined }) === "wrong_subject");
  check("promote: an old, future or undated promotion is refused", at({ now: "2027-06-01T00:00:00Z" }) === "stale_evidence" && at({ now: "2026-12-18T00:00:00Z" }) === "future_evidence" && at({ now: undefined }) === "malformed_evidence");
  const forged = run({});
  forged.levels[0].status = "qualified";
  check("promote: an assessment whose status was edited after sealing is refused", promoteAt({ contract: ACCEPTED, assessment: forged, current: null, target: "L0" }).reason === "level_not_qualified");
}

// ---------------- a contract that asks for too little ----------------
{
  const optional = { ...ACCEPTED, levels: [{ ...ACCEPTED.levels[0], gates: ACCEPTED.levels[0].gates.map((x) => ({ ...x, mandatory: false })) }] };
  const l0 = run(PASSING, optional).levels[0];
  check("a level without a mandatory gate cannot be qualified", l0.status === "blocked" && l0.reason === "no_mandatory_gate", l0);
  const evidence = (gateId, n) => seal({ gate: gateId, subject: SUBJECT, source_kind: "measured-local", measured_at: "2026-12-10T00:00:00Z", evaluator: "eval-bot-b", operator: "operator-a", successes: 0, n });
  const ctx = { contract: ACCEPTED, subject: SUBJECT, now: NOW, datasets, operators: [] };
  check("a rate gate without a minimum denominator passes nothing", [["max_rate", 90], ["max_rate", 0], ["rate", 90]].every(([kind, n]) => evaluateGate({ id: "x", kind, max: 0.9, threshold: 0 }, evidence("x", n), ctx).reason === "insufficient_denominator"));
  check("a zero denominator with a minimum of 0 fails, without an exception", ["max_rate", "rate"].every((kind) => evaluateGate({ id: "x", kind, max: 0.9, threshold: 0, min_n: 0 }, evidence("x", 0), ctx).status === "fail"));
}

// ---------------- documentation ----------------
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/qualification.md"), "utf8");
  check("doc names every reason", REASONS.every((r) => doc.includes("`" + r + "`")), REASONS.filter((r) => !doc.includes("`" + r + "`")));
  check("doc lists every gate id", CONTRACT.levels.flatMap((l) => l.gates).every((x) => doc.includes("`" + x.id + "`")));
  check("doc says the levels are provisional and no subject is qualified", /provisional/i.test(doc) && /no (model|subject) is qualified/i.test(doc));
}

// ---------------- the qualification register claims nothing it cannot show ----------------
{
  const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
  const reg = JSON.parse(read("tools/intel/contracts/qualification-register.v1.json"));
  const doc = read("docs/intel/qualification-register.md");
  const manifest = JSON.parse(read("test/manifest.json"));
  const suites = new Map(Object.values(manifest).filter(Array.isArray).flat().map((x) => [x.id, x]));
  const caps = reg.capabilities;
  check("register: no qualified subject, no approved model, no production use", reg.qualified.length === 0 && reg.approved_models.length === 0 && reg.production_use === false && caps.every((c) => c.status === "implemented_not_qualified"));
  check("register: a qualification would need an accepted contract, and the committed one is provisional", CONTRACT.status === "provisional" && caps.every((c) => assess({ contract: CONTRACT, subject: c.id, evidence: {}, now: NOW, datasets, operators: [] }).levels.every((l) => l.status !== "qualified")));
  check("register: one row per issue, with existing modules and a registered suite", new Set(caps.map((c) => c.issue)).size === caps.length && caps.every((c) => c.modules.length > 0 && c.modules.every((m) => fs.existsSync(path.join(root, m))) && suites.has(c.suite)), caps.filter((c) => !suites.has(c.suite) || !c.modules.every((m) => fs.existsSync(path.join(root, m)))).map((c) => c.id));
  check("register: every row states its use, limits and an open blocker that has an owner and a next step", caps.every((c) => c.permitted && c.limitations.length > 0 && c.remaining.includes("independent_admission") && c.remaining.every((b) => reg.blockers[b]?.who && reg.blockers[b].needs && reg.blockers[b].next_step)));
  check("register: every blocker is used", Object.keys(reg.blockers).every((b) => caps.some((c) => c.remaining.includes(b))));
  check("register: permitted uses are offline or the local sandbox", caps.every((c) => /^(offline_|local_execution_linux_namespaces$)/.test(c.permitted)), caps.map((c) => c.permitted));
  check("register: the document shows every row, blocker and limit, and says nothing is qualified", /\*\*Nothing is qualified\.\*\*/.test(doc) && caps.every((c) => doc.includes(`${c.id} ${c.subject}`) && c.limitations.every((l) => doc.includes(l))) && Object.keys(reg.blockers).every((b) => doc.includes(`\`${b}\``)));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-qualification checks passed`);
process.exit(nfail ? 1 : 0);
