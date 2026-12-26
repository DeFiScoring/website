/* Automatic research-gap discovery (INT-068, #1136) and the shared skill
 * registry: positive, negative and adversarial cases on synthetic inputs.
 *
 * Acceptance: known synthetic gaps are surfaced without fabricating
 * evidence. Eight gaps are planted (failing, regressed, unmeasured, missing
 * evidence, three kinds of stale knowledge); exactly those eight are found,
 * every citation resolves to an input with the same values, and a clean
 * control finds none.
 *
 * Standalone, offline: node --no-warnings test/intel-research-gaps.mjs
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { discover, checkCitations, reportDigestOk, describe, KINDS } from "../tools/intel/eval/gaps.mjs";
import { sealRegistry, checkRegistry, topoOrder, dependents, prerequisitesOf } from "../tools/intel/eval/skills.mjs";
import { compare } from "../tools/intel/eval/longitudinal.mjs";
import { tasks, cohort, run } from "./fixtures/intel-eval/build.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const clone = (x) => structuredClone(x);
const ids = (prefix, from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}-${String(from + i).padStart(3, "0")}`);
const passing = (list) => { const s = new Set(list); return (t) => (s.has(t) ? "pass" : "fail"); };
const NOW = "2026-12-19T12:00:00Z";

/* ---------- skill registry ---------- */
const REG = sealRegistry({ skills: [
  { skill: "parsing", risk: "high", prerequisites: [] },
  { skill: "queries", risk: "medium", prerequisites: ["parsing"] },
  { skill: "caching", risk: "high", prerequisites: ["parsing"] },
  { skill: "docs", risk: "low", prerequisites: [] },
  { skill: "planning", risk: "medium", prerequisites: ["queries", "caching"] },
] });
check("registry: sealed registry checks out", checkRegistry(REG).ok, checkRegistry(REG));
check("registry: prerequisite order", topoOrder(REG).join() === "docs,parsing,caching,queries,planning", topoOrder(REG));
const D = dependents(REG);
check("registry: transitive dependents", D.get("parsing").join() === "caching,planning,queries" && D.get("queries").join() === "planning" && D.get("docs").length === 0);
check("registry: transitive prerequisites", prerequisitesOf(REG, "planning").join() === "caching,parsing,queries");
{
  const cyc = sealRegistry({ skills: [{ skill: "a", risk: "low", prerequisites: ["b"] }, { skill: "b", risk: "low", prerequisites: ["a"] }] });
  check("registry: a cycle → prerequisite_cycle", checkRegistry(cyc).code === "prerequisite_cycle");
  const self = sealRegistry({ skills: [{ skill: "a", risk: "low", prerequisites: ["a"] }] });
  check("registry: a self-prerequisite → prerequisite_cycle", checkRegistry(self).code === "prerequisite_cycle");
  check("registry: unknown prerequisite", checkRegistry(sealRegistry({ skills: [{ skill: "a", risk: "low", prerequisites: ["z"] }] })).code === "unknown_prerequisite");
  check("registry: duplicate skill", checkRegistry(sealRegistry({ skills: [{ skill: "a", risk: "low", prerequisites: [] }, { skill: "a", risk: "high", prerequisites: [] }] })).code === "duplicate_skill");
  check("registry: unknown risk → malformed", checkRegistry(sealRegistry({ skills: [{ skill: "a", risk: "severe", prerequisites: [] }] })).code === "registry_malformed");
  const edited = clone(REG); edited.skills[0].risk = "low";
  check("registry: edited without resealing → registry_digest_mismatch", checkRegistry(edited).code === "registry_digest_mismatch");
}

/* ---------- synthetic evaluation: 30 held-out tasks each for four skills, none for docs ---------- */
const T = { parsing: tasks("pa", 30, { skill: "parsing" }), queries: tasks("qu", 30, { skill: "queries" }), caching: tasks("ca", 30, { skill: "caching" }), planning: tasks("pl", 30, { skill: "planning" }) };
const C1 = cohort("skills", 1, Object.values(T).flat());
const COH = new Map([[C1.digest, C1]]);
const V1 = [...ids("pa", 1, 28), ...ids("qu", 1, 10), ...ids("ca", 1, 28), ...ids("pl", 1, 27)];
const V2 = [...ids("pa", 1, 28), ...ids("qu", 1, 10), ...ids("ca", 1, 14), ...ids("pl", 1, 27)];   // caching: 14 broken
const base = run("g-v1", C1, { version: "v1", outcome: passing(V1), started_at: "2026-12-10T00:00:00Z" });
const cand = run("g-v2", C1, { version: "v2", outcome: passing(V2), started_at: "2026-12-17T00:00:00Z" });
const REPORT = compare(base, cand, { cohorts: COH }).report;
check("fixture: the INT-067 report exists and checks out", REPORT && reportDigestOk(REPORT));

const K = (id, skills, { admitted = true, verified_at = "2026-12-01T00:00:00Z", source = null, revision = null } = {}) => ({ id, skills, admitted, verified_at, source, revision });
const src = (uri) => ({ kind: "resource", system: "github", uri });
const KNOWLEDGE = [
  K("k-parse-1", ["parsing"], { source: src("repo://parser.md"), revision: "r1" }),      // superseded: resolver says r2
  K("k-parse-2", ["parsing"], { verified_at: "2026-05-01T00:00:00Z" }),                  // 232 days old
  K("k-parse-3", ["parsing"], { source: src("repo://grammar.md"), revision: "r1" }),     // current
  K("k-q-1", ["queries"]),
  K("k-c-1", ["caching"], { admitted: false }),                                          // awaiting admission: does not count
  K("k-d-1", ["docs"], { source: src("repo://docs.md"), revision: "r1" }),               // source ambiguous
  K("k-p-1", ["planning", "queries"]),
];
const REVISIONS = { "repo://parser.md": { status: "resolved", revision: "r2" }, "repo://grammar.md": { status: "resolved", revision: "r1" }, "repo://docs.md": { status: "pending" } };
const resolveSource = (s) => REVISIONS[s.uri] ?? { status: "unknown" };
const INPUT = { registry: REG, reports: [REPORT], knowledge: KNOWLEDGE, now: NOW, resolveSource };

/* ---------- the planted gaps ---------- */
const OUT = discover(INPUT);
const G = OUT.result?.gaps || [];
const sig = (g) => `${g.kind}:${g.skill}${g.kind === "stale_knowledge" ? ":" + g.evidence[0].id : ""}`;
const EXPECTED = [
  "regressed_skill:caching", "failing_skill:caching", "failing_skill:queries", "missing_evidence:caching",
  "stale_knowledge:parsing:k-parse-1", "stale_knowledge:parsing:k-parse-2", "stale_knowledge:docs:k-d-1", "unmeasured_skill:docs",
];
check("discover: ok", OUT.ok, OUT);
check("discover: exactly the eight planted gaps, in priority order", G.map(sig).join() === EXPECTED.join(), G.map(sig));
check("discover: priorities = risk × (1 + dependents) × kind weight (24, 18, 12, 12, 12, 12, 1, 1)", G.map((g) => g.priority).join() === "24,18,12,12,12,12,1,1", G.map((g) => g.priority));
const byKey = Object.fromEntries(G.map((g) => [sig(g), g]));
check("regressed: cites the report digest, broken tasks and p, marked exploratory",
  byKey["regressed_skill:caching"]?.evidence[0].digest === REPORT.digest && byKey["regressed_skill:caching"].evidence[0].broken === 14 && byKey["regressed_skill:caching"].evidence[0].exploratory === true, byKey["regressed_skill:caching"]);
check("failing: 10/30 with the Wilson upper bound below 0.8", byKey["failing_skill:queries"]?.evidence[0].k === 10 && byKey["failing_skill:queries"].evidence[0].ci[1] < 0.8, byKey["failing_skill:queries"]?.evidence);
check("unmeasured: docs cited as an absence in the report (0 results)", byKey["unmeasured_skill:docs"]?.evidence[0].type === "absence" && byKey["unmeasured_skill:docs"].evidence[0].scored === 0);
check("missing evidence: cited as a query over the knowledge set (0 admitted, 1 awaiting)",
  byKey["missing_evidence:caching"]?.evidence[0].admitted_found === 0 && byKey["missing_evidence:caching"].evidence[0].unadmitted_found === 1 && /awaiting admission/.test(byKey["missing_evidence:caching"].summary));
check("stale: superseded source cites both revisions", byKey["stale_knowledge:parsing:k-parse-1"]?.evidence[0].reasons.join() === "source_superseded" && byKey["stale_knowledge:parsing:k-parse-1"].evidence[0].current_revision === "r2");
check("stale: age", byKey["stale_knowledge:parsing:k-parse-2"]?.evidence[0].reasons.join() === "age");
check("stale: an ambiguous source is unresolved, never guessed", byKey["stale_knowledge:docs:k-d-1"]?.evidence[0].reasons.join() === "source_unresolved" && byKey["stale_knowledge:docs:k-d-1"].evidence[0].source_status === "pending");
check("no gap for healthy skills (parsing and planning pass; k-parse-3 is current)", !G.some((g) => ["failing_skill", "regressed_skill"].includes(g.kind) && ["parsing", "planning"].includes(g.skill)) && !G.some((g) => g.evidence[0].id === "k-parse-3"));
check("gaps are proposals with risk and dependents", G.every((g) => g.status === "proposed" && /^gap_[0-9a-f]{24}$/.test(g.id)) && byKey["missing_evidence:caching"].dependents.join() === "planning");

/* ---------- no fabricated evidence ---------- */
{
  const c = checkCitations(OUT.result, INPUT);
  check("citations: every reference resolves to an input, with the same values", c.ok, c.problems);
  const t1 = clone(OUT.result); t1.gaps.find((g) => g.kind === "failing_skill").evidence[0].k = 3;
  check("citations: an altered copied value is caught", checkCitations(t1, INPUT).problems.some((p) => p.problem === "value_differs:k"));
  const t2 = clone(OUT.result); t2.gaps[0].evidence[0].digest = "0".repeat(64);
  check("citations: a report that is not an input is caught", checkCitations(t2, INPUT).problems.some((p) => p.problem === "report_not_in_inputs"));
  const t3 = clone(OUT.result); t3.gaps.find((g) => g.kind === "stale_knowledge").evidence[0].id = "k-invented";
  check("citations: an invented knowledge item is caught", checkCitations(t3, INPUT).problems.some((p) => p.problem === "knowledge_not_in_inputs"));
  const withAdmitted = { ...INPUT, knowledge: [...KNOWLEDGE, K("k-c-2", ["caching"])] };
  check("citations: a stated absence that is false against the inputs is caught", checkCitations(OUT.result, withAdmitted).problems.some((p) => p.problem === "absence_false"));
  const r2 = discover(withAdmitted);
  const claimedAbsence = clone(r2.result);
  const priorAbsence = clone(byKey["missing_evidence:caching"]);
  priorAbsence.evidence[0].digest = r2.result.inputs.knowledge;
  priorAbsence.evidence[0].admitted_found = 1;
  priorAbsence.evidence[0].unadmitted_found = 2;
  claimedAbsence.gaps.push(priorAbsence);
  check("citations: a nonzero admitted count cannot support a missing-evidence gap", !checkCitations(claimedAbsence, withAdmitted).ok);
  const looseThreshold = clone(OUT.result);
  looseThreshold.gaps.find((g) => g.kind === "unmeasured_skill").evidence[0].min_n = 100;
  check("citations: an absence uses the report's declared minimum", !checkCitations(looseThreshold, INPUT).ok);
  const inventedRevision = clone(OUT.result);
  inventedRevision.gaps.find((g) => g.evidence[0].id === "k-parse-1").evidence[0].current_revision = "r99";
  check("citations: a resolver's current revision is verified", !checkCitations(inventedRevision, INPUT).ok);
  check("citations: source claims require the input resolver", !checkCitations(OUT.result, { ...INPUT, resolveSource: null }).ok);
  const wrongSkill = clone(OUT.result);
  wrongSkill.gaps.find((g) => g.kind === "regressed_skill").skill = "docs";
  check("citations: a report citation belongs to the gap skill", !checkCitations(wrongSkill, INPUT).ok);
  const noEvidence = clone(OUT.result);
  noEvidence.gaps[0].evidence = [];
  check("citations: a gap must cite evidence", !checkCitations(noEvidence, INPUT).ok);
  const highBound = clone(OUT.result);
  highBound.gaps.find((g) => g.kind === "failing_skill").evidence[0].target = 0.01;
  check("citations: a failing skill must cite the declared threshold", !checkCitations(highBound, INPUT).ok);
  check("an admitted item for caching removes its missing-evidence gap (and nothing else changes)",
    r2.ok && !r2.result.gaps.some((g) => g.kind === "missing_evidence") && r2.result.gaps.length === 7, r2.result?.gaps.map(sig));
  check("summaries quote only cited numbers", G.every((g) => (g.summary.match(/\d+\/\d+/g) || []).every((q) => { const [k, n] = q.split("/").map(Number); return g.evidence.some((e) => e.k === k && e.n === n); })));
  const noReports = discover({ ...INPUT, reports: [] }).result;
  check("with no reports, no report-derived gap is invented", noReports.gaps.every((g) => ["missing_evidence", "stale_knowledge"].includes(g.kind)), noReports.gaps.map(sig));
  const noResolver = discover({ ...INPUT, resolveSource: null }).result;
  check("without a source resolver, no source staleness is claimed (only age)", noResolver.options.source_resolution === "none" && noResolver.gaps.filter((g) => g.kind === "stale_knowledge").map((g) => g.evidence[0].id).join() === "k-parse-2");
}

/* ---------- clean control: no false gaps ---------- */
{
  const TD = tasks("do", 30, { skill: "docs" });
  const C2 = cohort("skills", 2, [...Object.values(T).flat(), ...TD]);
  const good = [...ids("pa", 1, 28), ...ids("qu", 1, 28), ...ids("ca", 1, 28), ...ids("pl", 1, 28), ...ids("do", 1, 29)];
  const b2 = run("c-v1", C2, { version: "v1", outcome: passing(good), started_at: "2026-12-01T00:00:00Z" });
  const c2 = run("c-v2", C2, { version: "v2", outcome: passing(good), started_at: "2026-12-18T00:00:00Z" });
  const clean = compare(b2, c2, { cohorts: new Map([[C2.digest, C2]]) }).report;
  const kn = ["parsing", "queries", "caching", "docs", "planning"].map((s) => K(`ok-${s}`, [s], { source: src(`repo://${s}.md`), revision: "r1" }));
  const r = discover({ registry: REG, reports: [clean], knowledge: kn, now: NOW, resolveSource: () => ({ status: "resolved", revision: "r1" }) });
  check("clean control: no gaps at all", r.ok && r.result.gaps.length === 0 && r.result.warnings.length === 0, r.result?.gaps.map(sig));
}

/* ---------- uncertainty: no gap claimed beyond what the sample shows ---------- */
{
  // parsing at 22/30 (0.73): below target on the point estimate, but the Wilson upper bound is above 0.8.
  // docs with only 10 held-out tasks, all failing: too few to call failing.
  const TP = tasks("up", 30, { skill: "parsing" }), TDOC = tasks("ud", 10, { skill: "docs" });
  const C3 = cohort("uncertain", 1, [...TP, ...TDOC]);
  const pass22 = passing(ids("up", 1, 22));
  const u1 = run("u-v1", C3, { version: "v1", outcome: pass22, started_at: "2026-12-01T00:00:00Z" }), u2 = run("u-v2", C3, { version: "v2", outcome: pass22, started_at: "2026-12-18T00:00:00Z" });
  const rep = compare(u1, u2, { cohorts: new Map([[C3.digest, C3]]) }).report;
  const r = discover({ registry: REG, reports: [rep], knowledge: [], now: NOW }).result;
  const pc = rep.by_skill.skills.parsing.candidate;
  check("uncertain: 22/30 has rate < 0.8 but Wilson upper ≥ 0.8 (fixture premise)", pc.rate < 0.8 && pc.ci[1] >= 0.8, pc);
  check("uncertain: no failing gap for parsing at 22/30", !r.gaps.some((g) => g.kind === "failing_skill" && g.skill === "parsing"), r.gaps.map(sig));
  const dg = r.gaps.find((g) => g.kind === "unmeasured_skill" && g.skill === "docs");
  check("uncertain: docs with 10 failing tasks is unmeasured (10 < 20 results), not failing", dg?.evidence[0].scored === 10 && !r.gaps.some((g) => g.kind === "failing_skill" && g.skill === "docs"), r.gaps.map(sig));
  check("uncertain: citations still resolve", checkCitations(r, { reports: [rep], knowledge: [] }).ok);
}

/* ---------- inputs that contribute nothing ---------- */
{
  const tampered = clone(REPORT); tampered.by_skill.skills.queries.candidate.k = 29;
  const r = discover({ ...INPUT, reports: [tampered] }).result;
  check("a tampered report is rejected with a warning and contributes nothing", r.warnings.some((w) => w.code === "report_rejected") && !r.gaps.some((g) => ["failing_skill", "regressed_skill", "unmeasured_skill"].includes(g.kind)));
  const badK = discover({ ...INPUT, knowledge: [...KNOWLEDGE, { id: "k-x", skills: ["docs"], admitted: "yes" }] }).result;
  check("a malformed knowledge item is rejected with a warning", badK.warnings.some((w) => w.code === "knowledge_rejected" && w.ref === "knowledge[7]") && badK.gaps.length === 8);
  const lonely = sealRegistry({ skills: REG.skills.filter((s) => s.skill !== "planning").map((s) => s) });
  const u = discover({ ...INPUT, registry: lonely }).result;
  check("a reported skill outside the registry → unregistered_skill warning, no gap", u.warnings.some((w) => w.code === "unregistered_skill" && w.ref === "planning") && !u.gaps.some((g) => g.skill === "planning"));
  check("unusable registry or time → error", discover({ ...INPUT, registry: { ...REG, digest: "x" } }).ok === false && discover({ ...INPUT, now: "today" }).code === "malformed");
  const older = run("g-v0", C1, { version: "v0", outcome: passing(V1), started_at: "2026-12-01T00:00:00Z" });
  const stale = compare(older, base, { cohorts: COH }).report;
  const both = discover({ ...INPUT, reports: [REPORT, stale] }).result;
  check("only the latest report per subject is used", both.inputs.reports.join() === REPORT.digest && both.gaps.length === 8);
  const precise = run("g-v3", C1, { version: "v3", outcome: passing(V1), started_at: "2026-12-17T00:00:00.500Z" });
  const newest = compare(cand, precise, { cohorts: COH }).report;
  const mixed = discover({ ...INPUT, reports: [newest, REPORT] }).result;
  check("the latest report is selected by UTC instant with mixed timestamp precision", mixed.inputs.reports.join() === newest.digest);
}

/* ---------- times that are not real UTC instants, or lie in the future ---------- */
{
  const at = (verified_at) => discover({ ...INPUT, knowledge: [K("k-when", ["docs"], { verified_at })] }).result;
  const refused = (v) => { const r = at(v); return r.warnings.some((w) => w.code === "knowledge_rejected") && r.gaps.some((g) => g.kind === "missing_evidence" && g.skill === "docs"); };
  check("knowledge verified in the future does not count as current evidence", refused("2099-01-01T00:00:00Z"));
  check("knowledge with an impossible verification date does not count", refused("2026-02-30T00:00:00Z") && refused("2026-13-01T00:00:00Z"));
  check("knowledge verified at the assessment instant still counts", !refused(NOW));
  check("an impossible assessment time is refused, not read as nothing being stale", ["2026-99-20T00:00:00Z", "2026-02-30T00:00:00Z"].every((now) => discover({ ...INPUT, now }).code === "malformed"));
  const early = discover({ ...INPUT, now: "2026-12-16T00:00:00Z" }).result;
  check("a report measured after the assessment time is rejected with a warning", early.inputs.reports.length === 0 && early.warnings.some((w) => w.code === "report_rejected"));
}

/* ---------- determinism ---------- */
{
  const a = discover(INPUT).result, b = discover({ ...INPUT, knowledge: [...KNOWLEDGE].reverse() }).result;
  check("deterministic: knowledge order does not change the result digest", a.digest === b.digest);
  check("deterministic: digest covers the content", a.digest === OUT.result.digest && /^[0-9a-f]{64}$/.test(a.digest));
  const staleItems = Array.from({ length: 5 }, (_, i) => K(`k-stale-${i}`, ["parsing"], { verified_at: null }));
  const tied = discover({ ...INPUT, knowledge: staleItems }).result.gaps.filter((g) => g.kind === "stale_knowledge").map((g) => g.id);
  check("deterministic: gaps with equal kind, skill and subject sort by ID", tied.length === 5 && tied.join() === [...tied].sort().join());
  const later = discover({ ...INPUT, now: "2027-06-01T00:00:00Z" }).result;
  check("time is an input: later, more items are stale", later.gaps.filter((g) => g.kind === "stale_knowledge").length > 3);
  check("every gap kind is documented", G.every((g) => Object.hasOwn(KINDS, g.kind)));
}

/* Skill identifiers are slugs and may contain literal dots. */
{
  const skill = "parser.syntax";
  const registry = sealRegistry({ skills: [{ skill, risk: "high", prerequisites: [] }] });
  const batch = cohort("dotted", 1, tasks("dt", 30, { skill }));
  const report = compare(run("d-v1", batch), run("d-v2", batch, { version: "v2", outcome: () => "fail" }), {
    cohorts: new Map([[batch.digest, batch]]),
  }).report;
  const input = { registry, reports: [report], knowledge: [K("k-dot", [skill])], now: NOW };
  const result = discover(input).result;
  check("citations: report paths preserve literal dots in skill IDs",
    result.gaps.length === 2 && checkCitations(result, input).ok);
}

/* ---------- contract and CLI ---------- */
{
  const file = path.join(root, "tools/intel/contracts/research-gaps.v1.json");
  check("contract: file matches describe() (regenerate with gaps-cli.mjs --write-contract)", fs.readFileSync(file, "utf8") === JSON.stringify(describe(), null, 2) + "\n");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gp-"));
  const f = path.join(dir, "in.json");
  fs.writeFileSync(f, JSON.stringify({ registry: REG, reports: [REPORT], knowledge: KNOWLEDGE, now: NOW }));
  const r = spawnSync(process.execPath, [path.join(root, "tools/intel/eval/gaps-cli.mjs"), "discover", f], { encoding: "utf8" });
  const out = r.status === 0 ? JSON.parse(r.stdout) : null;
  check("cli: discover exits 0 and matches the library without a resolver", out && out.result.digest === discover({ ...INPUT, resolveSource: null }).result.digest, r.stderr || r.stdout.slice(0, 300));
  fs.rmSync(dir, { recursive: true, force: true });
}

{
  // The measured regression, then a later mock report in which everything passes.
  const run3 = (id, day, source_kind, outcome) => run(id, C1, { version: id, source_kind, outcome, started_at: `2026-12-${day}T00:00:00Z` });
  const LATE = compare(run3("m-v1", 17, "mock", passing(V2)), run3("m-v2", 18, "mock", () => "pass"), { cohorts: COH }).report;
  const both = discover({ ...INPUT, reports: [REPORT, LATE] });
  const alone = discover(INPUT);
  check("a later report that does not qualify cannot hide a measured regression", both.ok && JSON.stringify(both.result.gaps) === JSON.stringify(alone.result.gaps) && both.result.warnings.some((w) => w.code === "report_not_qualifying" && w.ref === "reports[1]"), both.result?.warnings ?? both);
  // 20 of 30 caching tasks errored in a measured run.
  const errored = compare(run3("e-v1", 17, "measured", passing(V1)), run3("e-v2", 18, "measured", (t) => (t.startsWith("ca-") && Number(t.slice(3)) <= 20 ? "error" : "pass")), { cohorts: COH }).report;
  const five = discover({ ...INPUT, reports: [errored], options: { ...(INPUT.options ?? {}), min_n: 5 } });
  const g = five.result?.gaps.find((x) => x.skill === "caching" && x.kind === "unmeasured_skill");
  check("a skill where most tasks errored is unmeasured, whatever the minimum", !!g && g.evidence[0].excluded === 20 && g.evidence[0].scored === 10, five.result?.gaps ?? five);
}

/* ---------- ways a report could hide a gap ---------- */
{
  const gapsOf = (reports) => { const r = discover({ ...INPUT, reports }); return { sigs: r.result.gaps.map(sig), codes: r.result.warnings.map((w) => w.code), r }; };
  const reseal = (r, change) => { const c = structuredClone(r); change(c); delete c.digest; c.digest = createHash("sha256").update(canon(c)).digest("hex"); return c; };
  const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((q) => [q, x[q]])) : x));
  check("premise: a resealed report has a valid digest", reportDigestOk(reseal(REPORT, () => {})));
  for (const [name, change, code] of [
    ["a mock run labelled qualifying", (c) => { c.candidate.source_kind = "mock"; }, "report_not_qualifying"],
    ["a run with no source kind", (c) => { delete c.baseline.source_kind; }, "report_not_qualifying"],
    ["a test too strict to see a regression", (c) => { c.options.alpha = 1e-9; }, "report_method_weaker"],
    ["a minimum no skill can reach", (c) => { c.options.min_pairs = 1000; }, "report_method_weaker"],
    ["any share of errors allowed", (c) => { c.options.max_excluded_share = 0.9; }, "report_method_weaker"],
    ["no options", (c) => { delete c.options; }, "report_method_weaker"],
  ]) check(`not evidence: ${name}`, gapsOf([reseal(REPORT, change)]).codes.includes(code));

  // v2 regressed against v1. v2 is then run again, twice: nothing changed between those runs.
  const again = (id, day, list = V2) => run(id, C1, { version: "v2", outcome: passing(list), started_at: `2026-12-${day}T00:00:00Z` });
  const rerun = compare(again("d-1", 18), again("d-2", 19), { cohorts: COH }).report;
  check("premise: a re-run of one version is a drift report", rerun.kind === "drift" && rerun.verdict === "stable");
  check("a re-run cannot clear the regression against the version before", gapsOf([REPORT, rerun]).sigs.includes("regressed_skill:caching"), gapsOf([REPORT, rerun]).sigs);
  check("each gap is listed once", new Set(gapsOf([REPORT, rerun]).sigs).size === gapsOf([REPORT, rerun]).sigs.length);
  const slipped = gapsOf([compare(again("d-1", 18, V1), again("d-2", 19, V2), { cohorts: COH }).report]);
  check("a version that got worse with no change is a regression too", slipped.sigs.includes("regressed_skill:caching") && checkCitations(slipped.r.result, { ...INPUT, reports: [compare(again("d-1", 18, V1), again("d-2", 19, V2), { cohorts: COH }).report] }).ok, slipped.sigs);

  // 80 new parsing tasks, all failing, next to 30 old ones that pass.
  const more = cohort("skills", 2, [...C1.tasks, ...tasks("np", 80, { skill: "parsing" })]);
  const back = gapsOf([compare(again("d-1", 18, V1), again("d-2", 19, V2), { cohorts: COH }).report, compare(again("d-2", 19, V2), run("d-3", C1, { version: "v3", outcome: () => "pass", started_at: "2026-12-19T12:00:00Z" }), { cohorts: COH }).report]);
  check("… until a later version has been measured", !back.sigs.some((x) => x.startsWith("regressed_skill")), back.sigs);
  {
    const n = (t) => Number(t.slice(t.lastIndexOf("-") + 1)), many = cohort("many", 1, tasks("ca", 120, { skill: "caching" }));
    const r = (id, day, outcome) => run(id, many, { version: "v2", outcome: (t) => outcome(n(t)), started_at: `2026-12-${day}T00:00:00Z` });
    const mixed = compare(r("x-1", 17, (i) => (i <= 10 ? "fail" : "pass")), r("x-2", 18, (i) => (i > 10 && i <= 21 ? "error" : "pass")), { cohorts: new Map([[many.digest, many]]) }).report;
    check("a re-run with 10 fixed and 11 errors is not significantly worse", !gapsOf([mixed]).sigs.includes("regressed_skill:caching"), gapsOf([mixed]).sigs);
  }
  {
    const { heldout_totals, digest, ...older } = REPORT, sealed = { ...older, digest: createHash("sha256").update(canon(older)).digest("hex") };
    check("a report from before the totals is named as outdated, not as broken", gapsOf([sealed]).r.result.warnings.some((w) => w.code === "report_outdated"), gapsOf([sealed]).r.result.warnings);
  }
  const grown = compare(base, run("n-v2", more, { version: "v2", outcome: passing(V1), started_at: "2026-12-17T00:00:00Z" }), { cohorts: new Map([...COH, [more.digest, more]]) }).report;
  const g = gapsOf([grown]);
  check("failures on tasks new to the cohort count", g.sigs.includes("failing_skill:parsing") && g.r.result.gaps.find((x) => sig(x) === "failing_skill:parsing").evidence[0].n === 110, g.sigs);
}

suiteResult(passed, failed);
