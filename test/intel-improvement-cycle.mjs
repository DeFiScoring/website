/* The improvement cycle, end to end (#1135, #1136): gap, new baseline,
 * correction verified in the real sandbox, measurement, closure, promotion.
 *
 * Synthetic subjects, tasks, outcomes and people. "measured" labels only
 * exercise the gates; no model or specialist was measured. The correction is a
 * real patch to a throwaway repository. It is verified by INT-063 in the
 * sandbox where user namespaces work; otherwise the receipt is made here, the
 * suite says so, and the live check is not counted.
 *
 * Standalone, offline: node --no-warnings test/intel-improvement-cycle.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { checkCycle, describe, CODES, STAGES } from "../tools/intel/eval/cycle.mjs";
import { discover } from "../tools/intel/eval/gaps.mjs";
import { compare } from "../tools/intel/eval/longitudinal.mjs";
import { sealRegistry } from "../tools/intel/eval/skills.mjs";
import { patchDigest, sealVerification } from "../tools/intel/github/submit.mjs";
import { SUITE_SCHEMA, VERIFICATION_SCHEMA, suiteDigest, verifyPatch } from "../tools/intel/lib/patch-verification.mjs";
import { seal } from "../tools/intel/qualify/gates.mjs";
import { tasks, cohort, run } from "./fixtures/intel-eval/build.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

let passed = 0, failed = 0;
const seenCodes = new Set();
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const root = new URL("..", import.meta.url).pathname;

/* ---------- the correction: a real patch, verified by INT-063 ---------- */
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "intel-cycle-"));
const git = (...a) => execFileSync("/usr/bin/git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...a], { encoding: "utf8" });
const code = (n) => `#!/bin/sh\necho $(($1 * ${n}))\n`;
git("init", "-q", "-b", "main");
fs.writeFileSync(path.join(repo, "rate.sh"), code(2)); git("add", "."); git("commit", "-qm", "base");
const patch = { synthetic: true, submitter: "author-x", repository: "DeFiScoring/website", base: "main", base_sha: git("rev-parse", "HEAD").trim(), head: "intel/fixture-cycle",
  files: [{ path: "rate.sh", content: code(3) }], title: "Synthetic fix", body: "Synthetic patch." };
patch.patch_digest = patchDigest(patch);
const suite = { schema: SUITE_SCHEMA, synthetic: true, suite_id: "cycle-rate", author: "suite-author", source_paths: ["rate.sh"], patch_paths: ["rate.sh"],
  cases: [{ case_id: "two", argv: ["/bin/sh", "/work/rate.sh", "2"], baseline: { exit_code: 0, stdout: "4\n" }, candidate: { exit_code: 0, stdout: "6\n" } }] };
const policy = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/pr-submission.v1.json"), "utf8"));
let receipt = await verifyPatch(patch, { repo, policy, suite, approved_suite_sha256: suiteDigest(suite), verifier: "verifier-y", authorize: () => true });
if (receipt.reason === "sandbox_unavailable") {
  console.log("        live: the sandbox is unusable here; the correction was NOT verified for real and a made-up receipt is used below");
  receipt = sealVerification({ schema: VERIFICATION_SCHEMA, verifier: "verifier-y", submitter: "author-x", base_sha: patch.base_sha, patch_digest: patch.patch_digest,
    suite_sha256: suiteDigest(suite), suite_id: suite.suite_id, suite_author: suite.author, status: "passed", reason: "checks_matched", checks: [], engine: "linux-namespaces", verified: true });
} else check("live: the correction fails before and passes after, in the sandbox", receipt.verified && receipt.checks.length === 2, receipt);
fs.rmSync(repo, { recursive: true, force: true });

/* ---------- the evaluation ---------- */
const REG = sealRegistry({ skills: [{ skill: "parsing", risk: "high", prerequisites: [] }, { skill: "caching", risk: "high", prerequisites: ["parsing"] }] });
const TASKS = [...tasks("pa", 30, { skill: "parsing" }), ...tasks("ca", 30, { skill: "caching" })];
const C1 = cohort("skills", 1, TASKS);
const cohorts = new Map([[C1.digest, C1]]);
// Passes the first `pa` parsing and the first `ca` caching tasks.
const passes = (pa, ca) => (t) => (Number(t.slice(3)) <= (t.startsWith("pa") ? pa : ca) ? "pass" : "fail");
const R = (id, version, pa, ca, day, extra = {}) => run(id, extra.cohort ?? C1, { version, outcome: passes(pa, ca), started_at: `2026-12-${day}T00:00:00Z`, ...extra });
const discovery = { baseline: R("d-v1", "v1", 28, 28, 10), candidate: R("d-v2", "v2", 28, 12, 12) };
const setup = (d = discovery, kind = "failing_skill", opts = {}) => {
  const reports = [compare(d.baseline, d.candidate, { cohorts }).report], gap_inputs = { registry: REG, reports, knowledge: [] };
  const gaps = discover({ ...gap_inputs, now: "2026-12-13T00:00:00Z", ...opts }).result;
  return { gaps, gap_id: gaps.gaps.find((g) => g.kind === kind && g.skill === "caching")?.id, gap_inputs, discovery: d };
};
const BASE = { ...setup(), baseline: R("b-v2", "v2", 28, 13, 14), candidate: R("c-v3", "v3", 28, 29, 16), verification: receipt, qualification: null, cohorts,
  now: "2026-12-19T12:00:00Z", revoked: () => false, resolveBuild: (s) => (s.version === "v3" ? { base_version: "v2", patch_digest: receipt.patch_digest } : null) };
const go = (change = {}) => checkCycle({ ...BASE, ...change });
const statusOf = (r) => r.stages.map((s) => s.status);

const good = go();
check("a whole cycle closes the gap, and promotion is refused without qualification evidence",
  good.outcome === "gap_closed" && statusOf(good).join() === "passed,passed,passed,passed,passed,refused" && good.promotion.reason === "no_qualification_evidence", good);
check("the record cites every piece by digest and stays a candidate", good.admission === "candidate" && good.evidence.verification === receipt.digest
  && ["gaps", "discovery_report", "verification", "baseline_run", "candidate_run", "comparison"].every((k) => /^[0-9a-f]{64}$/.test(good.evidence[k])), good.evidence);
check("it reports the new baseline, not the run that revealed the gap", good.measured.before.k === 13 && good.measured.after.k === 29 && good.measured.fixed === 16 && good.measured.broken === 0, good.measured);
check("the same input gives the same record", go().digest === good.digest);
check("a regression gap can be closed the same way", go(setup(discovery, "regressed_skill")).outcome === "gap_closed");

/* ---------- each way to break the chain ---------- */
function refuses(name, stage, code, change) {
  const r = go(change), s = r.stages.find((x) => x.status === "refused");
  seenCodes.add(s?.code);
  const later = r.stages.slice(STAGES.indexOf(stage) + 1);
  check(`${stage}: ${name} → ${code}`, s?.stage === stage && s.code === code && later.every((x) => x.status === "not_reached") && r.promotion === null
    && r.outcome === (stage === "closure" ? "gap_open" : "refused"), [r.outcome, r.stages]);
}
const reseal = (o) => sealVerification(o);
const g0 = BASE.gaps;
refuses("not a gap result", "gap", "gaps_malformed", { gaps: { schema: "x" } });
refuses("an edited gap result", "gap", "gaps_digest_mismatch", { gaps: { ...g0, gaps: g0.gaps.map((g) => ({ ...g, priority: 99 })) } });
refuses("a gap that is not in it", "gap", "gap_not_found", { gap_id: "gap_000000000000000000000000" });
refuses("a missing-knowledge gap, which a measurement cannot close", "gap", "gap_kind_not_measurable", { gap_id: g0.gaps.find((g) => g.kind === "missing_evidence").id });
refuses("the report behind it was withheld", "gap", "citation_false", { gap_inputs: { ...BASE.gap_inputs, reports: [] } });
{
  const { createHash } = await import("node:crypto");
  const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((q) => [q, x[q]])) : x));
  const { digest, ...rest } = g0, forged = { ...rest, gaps: rest.gaps.map((g) => ({ ...g, priority: 99 })) };
  refuses("a resealed result with a raised priority", "gap", "gap_not_reproduced", { gaps: { ...forged, digest: createHash("sha256").update(canon(forged)).digest("hex") } });
}
refuses("other runs than the report's", "gap", "report_not_reproduced", { discovery: { baseline: discovery.baseline, candidate: BASE.baseline } });
{
  const syn = { ...discovery, candidate: R("d-v2", "v2", 28, 12, 12, { source_kind: "synthetic" }) };
  check("gap: synthetic runs reveal no gap to close", setup(syn).gap_id === undefined && setup(syn).gaps.warnings.some((w) => w.code === "report_not_qualifying"));
}
refuses("the new baseline is another version", "evaluation", "baseline_wrong_version", { baseline: R("b-v1", "v1", 28, 13, 14) });
refuses("the run that revealed the gap is reused as baseline", "evaluation", "baseline_is_discovery_run", { baseline: discovery.candidate });
refuses("a baseline from before discovery", "evaluation", "baseline_before_discovery", { baseline: R("b-old", "v2", 28, 13, 11) });
{
  const drop = cohort("skills", 2, TASKS.filter((t) => t.task !== "ca-030")), swap = cohort("skills", 3, TASKS.map((t) => (t.task === "ca-030" ? tasks("ca", 30, { skill: "caching", rev: 1 })[29] : t)));
  const all = new Map([...cohorts, [drop.digest, drop], [swap.digest, swap]]);
  refuses("a failing held-out task was dropped", "evaluation", "heldout_tasks_changed", { cohorts: all, candidate: R("c-v3", "v3", 28, 29, 16, { cohort: drop }) });
  refuses("a held-out task was rewritten", "evaluation", "heldout_tasks_changed", { cohorts: all, candidate: R("c-v3", "v3", 28, 29, 16, { cohort: swap }) });
  const more = cohort("skills", 4, [...TASKS, ...tasks("cb", 2, { skill: "caching" })]);
  check("evaluation: added tasks are allowed", go({ cohorts: new Map([...cohorts, [more.digest, more]]), candidate: R("c-v3", "v3", 28, 29, 16, { cohort: more }) }).outcome === "gap_closed");
}
refuses("a receipt from a test double", "correction", "correction_not_verified", { verification: reseal({ ...receipt, engine: "test-double" }) });
refuses("a rejected patch", "correction", "correction_not_verified", { verification: reseal({ ...receipt, status: "rejected", verified: false }) });
refuses("no receipt", "correction", "correction_not_verified", { verification: null });
refuses("an edited receipt", "correction", "correction_digest_mismatch", { verification: { ...receipt, suite_id: "other" } });
refuses("the author verified it, in other letter case", "correction", "verifier_not_independent", { verification: reseal({ ...receipt, verifier: "Author-X" }) });
refuses("the author wrote the checks", "correction", "verifier_not_independent", { verification: reseal({ ...receipt, suite_author: "author-x" }) });
refuses("nobody can say what the version was built from", "correction", "build_unknown", { resolveBuild: () => null });
refuses("the lookup fails", "correction", "build_unknown", { resolveBuild: () => { throw new Error("down"); } });
refuses("the version was built from another patch", "correction", "build_mismatch", { resolveBuild: () => ({ base_version: "v2", patch_digest: "0".repeat(64) }) });
refuses("the version was built on another version", "correction", "build_mismatch", { resolveBuild: () => ({ base_version: "v1", patch_digest: receipt.patch_digest }) });
refuses("the author evaluated the result", "correction", "evaluator_is_author", { candidate: R("c-v3", "v3", 28, 29, 16, { evaluator: "Author-X" }) });
refuses("a run edited after it was sealed", "measurement", "comparison_refused", { candidate: { ...BASE.candidate, results: BASE.candidate.results.map((x) => ({ ...x, outcome: "pass" })) } });
refuses("the operator evaluated their own run", "measurement", "comparison_refused", { candidate: R("c-v3", "v3", 28, 29, 16, { evaluator: "ops-a" }) });
refuses("the same version measured twice", "measurement", "not_an_improvement_run", { candidate: R("c-v2", "v2", 28, 29, 16), resolveBuild: () => ({ base_version: "v2", patch_digest: receipt.patch_digest }) });
refuses("a mock result", "measurement", "not_qualifying", { candidate: R("c-v3", "v3", 28, 29, 16, { source_kind: "mock" }) });
refuses("two more passes, which chance explains", "measurement", "skill_not_improved", { candidate: R("c-v3", "v3", 28, 15, 16) });
refuses("the skill improved and another got worse", "measurement", "other_skill_regressed", { candidate: R("c-v3", "v3", 18, 29, 16) });
refuses("the skill improved while the held-out set got worse", "measurement", "heldout_regressed", { candidate: R("c-v3", "v3", 0, 22, 16) });
{
  // The other skill must be measured again: errors, skips and missing tasks are not "did not regress".
  const parsing = (outcome) => run("c-v3", C1, { version: "v3", started_at: "2026-12-16T00:00:00Z", outcome: (t) => (t.startsWith("pa") ? outcome(t) : passes(28, 29)(t)) });
  refuses("every task of the other skill errors", "measurement", "heldout_incomplete", { candidate: parsing(() => "error") });
  const FOUR = [...TASKS, ...tasks("qu", 300, { skill: "queries" }), ...tasks("sm", 30, { skill: "small" })], C5 = cohort("skills", 5, FOUR);
  const reg = sealRegistry({ skills: [...REG.skills, { skill: "queries", risk: "low", prerequisites: [] }, { skill: "small", risk: "low", prerequisites: [] }] });
  const four = new Map([[C5.digest, C5]]);
  const R5 = (id, version, day, ca, small, more = {}) => R(id, version, 28, ca, day, { cohort: C5, outcome: (t) => (t.startsWith("sm") ? small(t) : t.startsWith("qu") ? "pass" : passes(28, ca)(t)), ...more });
  const failing = () => "fail";
  const d = { baseline: R5("d-v1", "v1", 10, 28, failing), candidate: R5("d-v2", "v2", 12, 12, failing) };
  const reports = [compare(d.baseline, d.candidate, { cohorts: four }).report], gap_inputs = { registry: reg, reports, knowledge: [] };
  const gaps = discover({ ...gap_inputs, now: "2026-12-13T00:00:00Z" }).result;
  const ctx = { gaps, gap_id: gaps.gaps.find((g) => g.kind === "failing_skill" && g.skill === "caching").id, gap_inputs, discovery: d, cohorts: four, baseline: R5("b-v2", "v2", 14, 13, failing) };
  check("control: four skills, one of them failing throughout", go({ ...ctx, candidate: R5("c-v3", "v3", 16, 29, failing) }).outcome === "gap_closed");
  refuses("a failing skill turned into errors", "measurement", "other_skill_unmeasured", { ...ctx, candidate: R5("c-v3", "v3", 16, 29, () => "error") });
  // Measured from 20 tasks on, as when the gap was found, and compared with what was measured then.
  const FEW = [...TASKS, ...tasks("sm", 25, { skill: "small" }), ...tasks("qu", 400, { skill: "queries" })], C6 = cohort("skills", 6, FEW), few = new Map([[C6.digest, C6]]);
  const cycleOf = (before, after) => {
    const at = (id, version, day, ca, small) => R(id, version, 28, ca, day, { cohort: C6, outcome: (t) => (t.startsWith("sm") ? small : t.startsWith("qu") ? "pass" : passes(28, ca)(t)) });
    const seen = { baseline: at("e-v1", "v1", 10, 28, before), candidate: at("e-v2", "v2", 12, 12, before) };
    const inputs = { registry: reg, reports: [compare(seen.baseline, seen.candidate, { cohorts: few }).report], knowledge: [] };
    const found = discover({ ...inputs, now: "2026-12-13T00:00:00Z" }).result;
    return { gaps: found, gap_id: found.gaps.find((g) => g.kind === "failing_skill" && g.skill === "caching").id, gap_inputs: inputs, discovery: seen, cohorts: few, baseline: at("f-v2", "v2", 14, 13, before), candidate: at("f-v3", "v3", 16, 29, after) };
  };
  refuses("a skill of 25 tasks passed at discovery and errors now", "measurement", "other_skill_unmeasured", cycleOf("pass", "error"));
  check("a skill that errored at discovery as well does not block the cycle", go(cycleOf("error", "error")).outcome === "gap_closed", go(cycleOf("error", "error")).stages);
  refuses("a failing skill was skipped", "measurement", "other_skill_unmeasured", { ...ctx, candidate: R5("c-v3", "v3", 16, 29, () => "skipped") });
}
for (const verifier of ["", "author\u2010x", "\u0430uthor-x", "author-x\u200b"]) {
  refuses(`verifier ${JSON.stringify(verifier) ?? "missing"}`, "correction", "verifier_not_independent", { verification: reseal({ ...receipt, verifier }) });
  refuses(`suite author ${JSON.stringify(verifier) ?? "missing"}`, "correction", "verifier_not_independent", { verification: reseal({ ...receipt, suite_author: verifier }) });
}
for (const bad of [undefined, { name: "verifier-y" }, ["verifier-y"]]) check(`correction: ${JSON.stringify(bad) ?? "a missing name"} is nobody`,
  ["verifier", "suite_author"].every((k) => go({ verification: reseal({ ...receipt, [k]: bad }) }).stages.some((x) => x.stage === "correction" && x.status === "refused")));
refuses("a result dated in the future", "closure", "malformed", { candidate: R("c-v3", "v3", 28, 29, 25) });
refuses("a run on a task set nobody supplied", "evaluation", "comparison_refused", { candidate: R("c-v3", "v3", 28, 29, 16, { cohort: cohort("other", 1, TASKS) }) });
refuses("part of the skill was left out as errors in the new run", "measurement", "skill_not_improved", { candidate: run("c-v3", C1, { version: "v3", started_at: "2026-12-16T00:00:00Z", outcome: (t) => (t.startsWith("ca") && Number(t.slice(3)) <= 8 ? "error" : "pass") }) });
refuses("better, yet still below the target", "closure", "gap_still_open", { candidate: R("c-v3", "v3", 28, 19, 16) });
for (const name of ["gaps", "discovery_report", "verification", "baseline_run", "candidate_run", "comparison"]) {
  const r = go({ revoked: (d) => d === good.evidence[name] });
  check(`a revoked ${name} stops the cycle`, r.outcome === "refused" && r.stages.some((s) => s.code === "revoked" && s.detail === name), r.stages); seenCodes.add("revoked");
}
refuses("the revocation list cannot be read", "gap", "revocation_unknown", { revoked: () => { throw new Error("offline"); } });
refuses("the revocation answer is not a boolean", "gap", "revocation_unknown", { revoked: () => undefined });
refuses("no revocation check", "gap", "malformed", { revoked: undefined });
check("bad input never throws", [undefined, null, 1, [], {}].every((x) => checkCycle(x).outcome === "refused"));
check("every refusal code is exercised here", CODES.every((c) => seenCodes.has(c)), CODES.filter((c) => !seenCodes.has(c)));

/* ---------- promotion goes through INT-064 only ---------- */
{
  const committed = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/qualification.v1.json"), "utf8"));
  const accepted = { ...committed, status: "accepted" }; // test-only copy
  const ev = (over = {}) => ({ licence_qualified: seal({ gate: "licence_qualified", subject: "specialist:coder@v3", source_kind: "measured-local", measured_at: "2026-12-17T00:00:00Z",
    evaluator: "eval-b", operator: "ops-a", approved: true, approved_by: "licence-reviewer", reference: "#1119", ...over }) });
  const q = (over = {}) => ({ qualification: { contract: accepted, evidence: ev(), datasets: new Set(), operators: [], current: null, target: "L0", ...over } });
  const reason = (x) => { const r = go(x); return `${r.outcome}:${r.promotion.reason}`; };
  check("promotion: the committed contract is provisional, so nothing is eligible", reason(q({ contract: committed })) === "gap_closed:contract_provisional", reason(q({ contract: committed })));
  check("promotion: a contract that is not the installed one is a rehearsal, whatever it says about itself", reason(q()) === "promotion_rehearsal:passed", reason(q()));
  check("promotion: a closed gap does not skip levels", reason(q({ target: "L3" })) === "gap_closed:skip_level");
  check("promotion: evidence about the old version does not count", reason(q({ evidence: ev({ subject: "specialist:coder@v2" }) })) === "gap_closed:level_not_qualified");
  check("promotion: the patch author cannot approve the subject", reason(q({ evidence: ev({ approved_by: "Author-X" }) })) === "gap_closed:level_not_qualified");
  check("promotion: a caller's own assessment is not read", reason(q({ evidence: {}, assessment: { qualified_level: "L5" } })) === "gap_closed:level_not_qualified");
  check("promotion: malformed qualification input is refused", reason({ qualification: { contract: 1 } }) === "gap_closed:qualification_malformed");
}
check("contract: file matches describe() (regenerate with cycle.mjs --write-contract)",
  fs.readFileSync(path.join(root, "tools/intel/contracts/improvement-cycle.v1.json"), "utf8") === JSON.stringify(describe(), null, 2) + "\n");
suiteResult(passed, failed);
