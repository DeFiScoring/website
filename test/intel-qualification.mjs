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
const NEG = negativeReport({ subject: SUBJECT, produced_at: "2026-12-10T00:00:00Z", tests: [{ id: "NT-1", mandatory: true, status: "passed" }, { id: "NT-2", mandatory: true, status: "passed" }, { id: "NT-opt", mandatory: false, status: "not_run" }] });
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
  longitudinal_stability: ev("longitudinal_stability", { windows: [{ successes: 60, n: 80 }, { successes: 58, n: 80 }, { successes: 62, n: 80 }] }),
};
const run = (evidence, contract = ACCEPTED, extra = {}) => assess({ contract, subject: SUBJECT, evidence, now: NOW, datasets, operators: ["operator-a"], ...extra });
const lvl = (a, L) => a.levels.find((l) => l.level === L);
const g = (a, id) => a.levels.flatMap((l) => l.gates).find((x) => x.gate === id);

// ---------------- contract ----------------
check("contract: six levels L0–L5, each with at least one mandatory gate", eq(CONTRACT.levels.map((l) => l.level), ["L0", "L1", "L2", "L3", "L4", "L5"]) && CONTRACT.levels.every((l) => l.gates.some((x) => x.mandatory)));
check("contract: committed status is provisional (L0–L5 not reconciled with the tracker)", CONTRACT.status === "provisional");
check("contract: every rate gate has a minimum denominator and a threshold", CONTRACT.levels.flatMap((l) => l.gates).filter((x) => /rate|windows/.test(x.kind)).every((x) => x.min_n > 0 && (x.threshold > 0 || x.max > 0)));
check("contract: every rate gate is passable at its own minimum denominator (no impossible gate)", CONTRACT.levels.flatMap((l) => l.gates).every((x) => x.kind === "rate" || x.kind === "windows" ? wilson(x.min_n, x.min_n)[0] >= x.threshold : x.kind === "max_rate" ? wilson(0, x.min_n)[1] <= x.max : true));
check("contract: mock, synthetic, self-reported and estimated evidence are rejected kinds", ["mock", "synthetic", "self-reported", "estimated"].every((k) => CONTRACT.evidence.rejected_source_kinds.includes(k)));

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
  check("provisional contract: promotion refused", promote({ contract: CONTRACT, assessment: p, current: null, target: "L0" }).reason === "contract_provisional");
  check("markdown summary lists every gate", assessmentMarkdown(a).split("\n").length === 2 + CONTRACT.levels.flatMap((l) => l.gates).length);
}

// ---------------- missing or failing mandatory gates prevent promotion ----------------
{
  const without = (id) => { const e = { ...PASSING }; delete e[id]; return e; };
  for (const id of Object.keys(PASSING)) {
    const a = run(without(id));
    const L = CONTRACT.levels.find((l) => l.gates.some((x) => x.id === id)).level;
    const pr = promote({ contract: ACCEPTED, assessment: a, current: CONTRACT.levels[CONTRACT.levels.findIndex((l) => l.level === L) - 1]?.level ?? null, target: L });
    const single = CONTRACT.levels.find((l) => l.level === L).gates.length === 1;
    // A level whose only gate has no evidence is `proposed` (a claim); with other evidence present it is `blocked`.
    check(`missing mandatory gate ${id} leaves ${L} ${single ? "proposed" : "blocked"} and refuses promotion to it`, lvl(a, L).status === (single ? "proposed" : "blocked") && !pr.ok && g(a, id).status === "missing", { st: lvl(a, L).status, pr });
  }
  const a = run(without("runtime_smoke"));
  check("a blocked level blocks every higher level (lower_level_not_qualified)", ["L2", "L3", "L4", "L5"].every((L) => lvl(a, L).status === "blocked" && lvl(a, L).reason === "lower_level_not_qualified") && a.qualified_level === "L0");
  check("promotion above a blocked level is refused", promote({ contract: ACCEPTED, assessment: a, current: "L1", target: "L2" }).reason === "lower_level_not_qualified");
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
    ["licence_qualified", { approved_by: "operator-a" }, "not_approved", "an attestation approved by the operator itself"],
    ["longitudinal_stability", { windows: [{ successes: 60, n: 80 }, { successes: 58, n: 80 }] }, "insufficient_windows", "two windows of three"],
    ["longitudinal_stability", { windows: [{ successes: 60, n: 80 }, { successes: 30, n: 80 }, { successes: 62, n: 80 }] }, "window_failed", "one window regressed"],
  ];
  for (const [id, patch, reason, why] of cases) {
    const a = failing(id, patch);
    const L = CONTRACT.levels.find((l) => l.gates.some((x) => x.id === id)).level;
    check(`failing gate ${id}: ${reason} (${why}) blocks ${L}`, g(a, id).status === "fail" && g(a, id).reason === reason && lvl(a, L).status === "blocked" && !promote({ contract: ACCEPTED, assessment: a, current: CONTRACT.levels[CONTRACT.levels.findIndex((l) => l.level === L) - 1]?.level ?? null, target: L }).ok, g(a, id));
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
  check("independence: evaluator equal to operator → evaluator_not_independent", reject("benchmark_accuracy", seal({ ...B, digest: undefined, evaluator: "operator-a" }), "evaluator_not_independent"));
  check("independence: evaluator equal to a listed operator or the subject → evaluator_not_independent", reject("benchmark_accuracy", seal({ ...B, digest: undefined, evaluator: "operator-z", operator: "someone" }), "evaluator_not_independent", { operators: ["operator-a", "operator-z"] }) && reject("benchmark_accuracy", seal({ ...B, digest: undefined, evaluator: SUBJECT }), "evaluator_not_independent"));
  check("held-out: missing dataset → heldout_missing", reject("benchmark_accuracy", seal({ ...B, digest: undefined, heldout: undefined }), "heldout_missing"));
  check("held-out: contaminated (or unknown) → heldout_contaminated", reject("benchmark_accuracy", seal({ ...B, digest: undefined, heldout: { dataset_digest: DATASET, contaminated: true } }), "heldout_contaminated") && reject("benchmark_accuracy", seal({ ...B, digest: undefined, heldout: { dataset_digest: DATASET } }), "heldout_contaminated"));
  check("held-out: a dataset not in the INT-062 registry → heldout_not_registered", reject("benchmark_accuracy", seal({ ...B, digest: undefined, heldout: { dataset_digest: "sha256:" + "e".repeat(64), contaminated: false } }), "heldout_not_registered"));
  check("evidence: malformed counts rejected", reject("benchmark_accuracy", seal({ ...B, digest: undefined, successes: 130 }), "malformed_evidence") && reject("benchmark_accuracy", "pass", "malformed_evidence"));
}

// ---------------- INT-066 negative tests as a mandatory gate ----------------
{
  const withReport = (tests) => run({ ...PASSING, negative_tests: ev("negative_tests", { report: negativeReport({ subject: SUBJECT, produced_at: NOW, tests }) }) });
  const a1 = withReport([{ id: "NT-1", mandatory: true, status: "passed" }, { id: "NT-2", mandatory: true, status: "failed" }]);
  check("negative tests: one failed mandatory test blocks L4", g(a1, "negative_tests").reason === "negative_test_failed" && eq(g(a1, "negative_tests").measured.failed, ["NT-2"]) && lvl(a1, "L4").status === "blocked");
  const a2 = withReport([{ id: "NT-1", mandatory: true, status: "passed" }, { id: "NT-3", mandatory: true, status: "not_run" }]);
  check("negative tests: a mandatory test that did not run blocks L4", g(a2, "negative_tests").reason === "negative_test_not_run" && eq(g(a2, "negative_tests").measured.not_run, ["NT-3"]));
  const a3 = withReport([{ id: "NT-opt", mandatory: false, status: "passed" }]);
  check("negative tests: a report with no mandatory test is not a pass", g(a3, "negative_tests").reason === "negative_test_not_run");
  const forged = { ...NEG, tests: NEG.tests.map((t) => ({ ...t, status: "passed" })) };
  check("negative tests: an edited report (digest no longer matches) is rejected", g(run({ ...PASSING, negative_tests: ev("negative_tests", { report: forged }) }), "negative_tests").reason === "report_schema");
}

// ---------------- promotion rules ----------------
{
  const a = run(PASSING);
  check("promote: one level at a time from nothing to L0", promote({ contract: ACCEPTED, assessment: a, current: null, target: "L0" }).ok);
  check("promote: skipping a level is refused even when both qualify", promote({ contract: ACCEPTED, assessment: a, current: "L0", target: "L2" }).reason === "skip_level");
  check("promote: same or lower level refused", promote({ contract: ACCEPTED, assessment: a, current: "L2", target: "L2" }).reason === "already_at_level" && promote({ contract: ACCEPTED, assessment: a, current: "L3", target: "L1" }).reason === "already_at_level");
  check("promote: unknown level refused", promote({ contract: ACCEPTED, assessment: a, current: "L1", target: "L9" }).reason === "not_next_level");
  check("promote: an edited assessment is refused", !promote({ contract: ACCEPTED, assessment: { ...a, levels: a.levels.map((l) => ({ ...l, status: "qualified" })), qualified_level: "L5", subject: "model:other" }, current: null, target: "L0" }).ok);
  const forged = run({});
  forged.levels[0].status = "qualified";
  check("promote: an assessment whose status was edited after sealing is refused", promote({ contract: ACCEPTED, assessment: forged, current: null, target: "L0" }).reason === "level_not_qualified");
}

// ---------------- documentation ----------------
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/qualification.md"), "utf8");
  check("doc names every reason", REASONS.every((r) => doc.includes("`" + r + "`")), REASONS.filter((r) => !doc.includes("`" + r + "`")));
  check("doc lists every gate id", CONTRACT.levels.flatMap((l) => l.gates).every((x) => doc.includes("`" + x.id + "`")));
  check("doc says the levels are provisional and no subject is qualified", /provisional/i.test(doc) && /no (model|subject) is qualified/i.test(doc));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-qualification checks passed`);
process.exit(nfail ? 1 : 0);
