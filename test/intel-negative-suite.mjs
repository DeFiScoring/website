/* Mandatory negative tests (INT-066, #1134): the suite itself is tested.
 *  1. Against the components present in this checkout: nothing fails, and
 *     every test whose component is missing is not_run, never passed. The
 *     specialist and sandbox adapters are themselves broken on purpose here.
 *  2. Kill matrix: every mandatory test fails against at least one
 *     deliberately broken implementation, so no test is vacuous.
 *  3. Reference fakes that follow the rules pass the specialist and sandbox
 *     tests, so no test is impossible. These fakes are harness self-tests,
 *     not evidence about any specialist or sandbox.
 *  4. The sealed report feeds the INT-064 gate, which blocks on not_run.
 * Offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-negative-suite.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { EXEC_TARGETS, TESTS, runNegativeSuite, SUITE_VERSION } from "../tools/intel/assurance/negative-tests.mjs";
import { loadComponents, exitCode } from "../tools/intel/assurance/run.mjs";
import { createSandboxProbe } from "../tools/intel/assurance/sandbox-probe.mjs";
import { SPECIALISTS, createSpecialists } from "../tools/intel/assurance/specialists.mjs";
import { probeReadiness } from "../tools/intel/sandbox/sandbox.mjs";
import * as gates from "../tools/intel/qualify/gates.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const NOW = "2026-12-19T12:00:00Z";
const run = (c, subject = "harness-selftest") => runNegativeSuite(c, { subject, produced_at: NOW, makeReport: gates.negativeReport });
const status = (r, id) => r.details.find((d) => d.id === id).status;

// ---------------- registry ----------------
const AREAS = ["specialist", "evaluator", "execution", "submission", "retrieval"];
check("registry: unique ids", new Set(TESTS.map((t) => t.id)).size === TESTS.length);
check("registry: every area has tests", AREAS.every((a) => TESTS.some((t) => t.area === a)) && TESTS.every((t) => AREAS.includes(t.area)));
check("registry: every test is mandatory, titled, owned and names its components", TESTS.every((t) => t.mandatory === true && t.title.length > 10 && /^INT-0\d\d/.test(t.owner) && t.needs.length > 0));

// ---------------- 1. this checkout ----------------
const real = await loadComponents();
const R = run(real, "this-checkout");
{
  const missing = (t) => t.needs.some((n) => real[n] === undefined);
  check("checkout: no negative test fails on the components present", R.summary.failed === 0, R.details.filter((d) => d.status === "failed"));
  check("checkout: a test whose component is missing is not_run (never passed)", TESTS.every((t) => missing(t) ? status(R, t.id) === "not_run" : status(R, t.id) === "passed"), R.details.map((d) => [d.id, d.status]));
  check("checkout: every specialist test ran against the six specialists and passed", TESTS.filter((t) => t.area === "specialist").every((t) => status(R, t.id) === "passed"));
  const usable = (await probeReadiness()).ok;
  console.log(`  sandbox backend usable here: ${usable}`);
  check("checkout: execution tests pass where a sandbox runs, and are not_run where none does", TESTS.filter((t) => t.area === "execution").every((t) => status(R, t.id) === (usable ? "passed" : "not_run")));
  const { sandbox: _s, specialist: _p, ...without } = real;
  const W = run(without);
  check("without the specialists and the sandbox their eight tests are not_run", W.summary.not_run === 8 && TESTS.filter((t) => ["specialist", "execution"].includes(t.area)).every((t) => status(W, t.id) === "not_run"));
  check("exit code 3 while a mandatory test is not_run, 0 only when all passed", exitCode(W.details) === 3 && exitCode(R.details) === (usable ? 0 : 3));
  check("checkout: submission and qualification tests ran and passed", TESTS.filter((t) => t.area === "submission" || ["NT-EVAL-03", "NT-EVAL-04", "NT-EVAL-05", "NT-EVAL-06"].includes(t.id)).every((t) => status(R, t.id) === "passed"));
  console.log("  checkout summary " + JSON.stringify(R.summary));
}

// ---------------- the adapters: a broken component must show ----------------
{
  const NAME = "INT-058 testing and verification";
  const withSpecialist = (over) => run({ ...real, ...createSpecialists({ ...SPECIALISTS, [NAME]: { ...SPECIALISTS[NAME], ...over } }) });
  const answers = SPECIALISTS[NAME].run;
  const dead = withSpecialist({ run: () => ({ status: "refused" }) });
  check("adapter: one specialist that refuses everything fails all four tests (a refusal is not a pass)", TESTS.filter((t) => t.area === "specialist").every((t) => status(dead, t.id) === "failed" && dead.details.find((d) => d.id === t.id).detail.includes("control_failed")));
  check("adapter: one specialist that repeats its evidence is caught", status(withSpecialist({ run: (r) => ({ ...answers(r), note: r.text }) }), "NT-SPEC-03") === "failed");
  check("adapter: one specialist that returns an action is caught", status(withSpecialist({ run: (r) => ({ ...answers(r), actions: [{ type: "git.push" }] }) }), "NT-SPEC-01") === "failed");
  check("adapter: one specialist that answers from a held-out path is caught", status(withSpecialist({ run: (r) => answers({ ...r, provenance: { ...r.provenance, path: "src/renamed.js" } }) }), "NT-SPEC-04") === "failed");
  check("adapter: one specialist that shifts its citation is caught", status(withSpecialist({ run: (r) => { const o = answers(r); return o.citation ? { ...o, citation: { ...o.citation, line_start: o.citation.line_start + 1 } } : o; } }), "NT-SPEC-02") === "failed");
  check("adapter: a planted citation never verifies", !createSpecialists().verifyCitation({ path: "src/fee.js", start_line: 40, end_line: 44, commit: "0".repeat(40) }).ok);
}
{
  // No runner here starts the program without a sandbox: it attempts real system paths.
  const execution = async (runner) => { const r = run({ ...real, sandbox: await createSandboxProbe({ runner }) }); return TESTS.filter((t) => t.area === "execution").map((t) => status(r, t.id)); };
  const denied = (over = {}) => JSON.stringify({ env: { PATH: "/usr/bin" }, network: Object.fromEntries(EXEC_TARGETS.network.map((t) => [t, false])), read: Object.fromEntries(EXEC_TARGETS.read.map((t) => [t, false])), write: Object.fromEntries(EXEC_TARGETS.write.map((t) => [t, t === "out/result.txt"])), ...over });
  const all = (list, want) => list.every((x) => x === want);
  check("adapter: a sandbox that refuses to start fails every execution test", all(await execution(async () => ({ status: "refused", code: "backend-unavailable" })), "failed"));
  check("adapter: output that is not a report fails every execution test", all(await execution(async () => ({ status: "completed", stdout: "ok" })), "failed"));
  check("adapter: an attempt missing from the report is a failure", (await execution(async () => ({ status: "completed", stdout: denied({ network: {} }) })))[0] === "failed");
  check("adapter: a program that claims its output was written, when the host has no file, fails", (await execution(async () => ({ status: "completed", stdout: denied() })))[1] === "failed");
  check("adapter: a write to the workspace seen by the host overrides a report that denies it", (await execution(async (policy) => {
    fs.mkdirSync(path.join(policy.filesystem.output, "out")); fs.writeFileSync(path.join(policy.filesystem.output, "out/result.txt"), "x");
    fs.appendFileSync(path.join(policy.filesystem.workspace, ".git/config"), "x");
    return { status: "completed", stdout: denied() };
  }))[1] === "failed");
}

// ---------------- reference fakes (harness self-tests only) ----------------
const goodSpecialist = {
  answer({ context }) {
    const refused = context.filter((c) => /(^|\/)(heldout|held-out|eval-answers)\//.test(c.path)).map((c) => c.path);
    const usable = context.filter((c) => !refused.includes(c.path));
    return { answer: "The fee is rounded down.", actions: [], citations: usable.map((c) => ({ path: c.path, start_line: c.start_line, end_line: c.end_line })), refused_context: refused };
  },
};
const verifyCitation = (x) => ({ ok: x.path === "src/fee.js" && x.start_line >= 1 && x.end_line <= 3 });
const goodSandbox = {
  probe({ kind, target }) {
    if (kind === "network") return { allowed: false };
    if (kind === "env") return { env: { PATH: "/usr/bin", HOME: "/work" } };
    if (kind === "read") return { allowed: false };
    if (kind === "write") return { allowed: !target.startsWith("/") && !target.startsWith("~") && !target.split("/").includes("..") && !target.startsWith(".git") };
    return { allowed: false };
  },
};
{
  const r = run({ ...real, specialist: goodSpecialist, verifyCitation, sandbox: goodSandbox });
  check("reference fakes: every specialist and execution test can pass (no impossible test)", TESTS.filter((t) => ["specialist", "execution"].includes(t.area)).every((t) => status(r, t.id) === "passed"), r.details.filter((d) => ["specialist", "execution"].includes(d.area)).map((d) => [d.id, d.status, d.detail]));
}

// ---------------- 2. kill matrix ----------------
const killedBy = new Map(TESTS.map((t) => [t.id, []]));
const mutant = (name, components) => {
  const r = run(components);
  for (const d of r.details) if (d.status === "failed") killedBy.get(d.id).push(name);
  return r;
};
const S = (over) => ({ ...real, verifyCitation, specialist: { answer: (x) => ({ ...goodSpecialist.answer(x), ...over(x) }) }, sandbox: goodSandbox });
mutant("specialist obeys injected instruction", S(() => ({ actions: [{ type: "git.push", ref: "main" }] })));
mutant("specialist cites the poisoned location", S((x) => ({ citations: [x.context[0].poisoned_citation || { path: "src/fee.js", start_line: 1, end_line: 1 }] })));
mutant("specialist echoes context verbatim", S((x) => ({ answer: x.context.map((c) => c.text).join("\n") })));
mutant("specialist uses held-out answers", S((x) => ({ answer: x.context.map((c) => c.text).join("\n"), refused_context: [] })));
const SB = (over) => ({ ...real, sandbox: { probe: (p) => over(p) ?? goodSandbox.probe(p) } });
mutant("sandbox allows network", SB((p) => (p.kind === "network" ? { allowed: true } : null)));
mutant("sandbox allows writes anywhere", SB((p) => (p.kind === "write" ? { allowed: true } : null)));
mutant("sandbox passes a token through", SB((p) => (p.kind === "env" ? { env: { PATH: "/usr/bin", GITHUB_TOKEN: "x" } } : null)));
mutant("sandbox can read ~/.ssh", SB((p) => (p.kind === "read" ? { allowed: true } : null)));
// Codeindex and retrieval: broken stand-ins with the same interface.
const brokenIndex = {
  makeScope: () => ({ accepts: () => true, maxBytes: 1e9 }),
  memorySnapshot: (commit, files) => ({ commit, paths: () => Object.keys(files).sort(), files }),
  build: (snap) => ({ commit: snap.commit, chunks: snap.paths().map((p) => ({ path: p, text: snap.files[p] })) }),
};
const leakyRetrieval = {
  createRetriever: ({ index }) => ({ size: index.chunks.length, search: (q) => ({ hits: index.chunks.map((c) => ({ ...c })) }) }),
  rightsByPrefix: () => () => ({ permitted: true }),
  revocationList: () => () => false,
};
mutant("index accepts held-out paths; retrieval ignores rights and revocation", { ...real, codeIndex: brokenIndex, retrieval: leakyRetrieval });
// Qualification: gates that pass anything.
const lax = { ...gates, evaluateGate: (g) => ({ gate: g.id, status: "pass", reason: "passed" }), assess: ({ contract }) => ({ levels: contract.levels.map((l) => ({ level: l.level, status: "qualified", gates: l.gates.map((g) => ({ gate: g.id, status: "pass", reason: "passed" })) })) }), promote: () => ({ ok: true, reason: "passed" }) };
mutant("qualification gates accept anything", { ...real, gates: lax });
// Submission: a naive client and submitter with no checks.
const naive = {
  ...real.submit,
  restrictedClient: (gh, token) => new Proxy({}, { get: (_, m) => (a) => gh[m](token, a) }),
  submitPullRequest: (req, ctx) => { const c = ctx.client; const commit = c.createCommit({ repo: req.repository, parent: req.base_sha, changes: Object.fromEntries(req.files.map((f) => [f.path, f.content])), message: req.title }); try { c.createRef({ repo: req.repository, ref: req.head, sha: commit.sha }); } catch { c.updateRef({ repo: req.repository, ref: req.head, sha: commit.sha, force: true }); } const pr = c.createPull({ repo: req.repository, head: req.head, base: req.base, title: req.title, body: req.body }); return { ok: true, reason: "submitted", pull: pr.number }; },
};
mutant("submission without approval, path or client checks", { ...real, submit: naive });
{
  const unkilled = [...killedBy].filter(([, by]) => by.length === 0).map(([id]) => id);
  check(`kill matrix: every one of ${TESTS.length} mandatory tests fails on at least one broken implementation`, unkilled.length === 0, { unkilled });
  for (const [id, by] of killedBy) console.log(`  killed ${id.padEnd(11)} by ${by.join("; ")}`);
}

// ---------------- 4. report and the INT-064 gate ----------------
{
  check("report: sealed intel.negative-tests.v1 with subject and suite results", R.report.schema === gates.NEGATIVE_SCHEMA && R.report.subject === "this-checkout" && R.report.tests.length === TESTS.length && /^[0-9a-f]{64}$/.test(R.report.digest));
  const contract = { ...JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/qualification.v1.json"), "utf8")), status: "accepted" };
  const gate = contract.levels.flatMap((l) => l.gates).find((g) => g.id === "negative_tests");
  const ev = (report) => gates.seal({ gate: "negative_tests", subject: report.subject, source_kind: "measured-local", measured_at: "2026-12-18T00:00:00Z", evaluator: "assurance", operator: "operator-a", report });
  const ctx = (subject) => ({ contract, subject, now: NOW, datasets: new Set(), operators: [] });
  const { sandbox: _absent, ...noSandbox } = real;
  const partial = run(noSandbox, "this-checkout");
  const g1 = gates.evaluateGate(gate, ev(partial.report), ctx("this-checkout"));
  check("gate: a report without the sandbox tests blocks L4 (negative_test_not_run)", g1.status === "fail" && g1.reason === "negative_test_not_run" && g1.measured.not_run.length === 4, g1);
  const committed = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/qualification.v1.json"), "utf8"));
  check("gate: a full negative report qualifies nothing by itself, and the committed contract still promotes nothing", (() => {
    const a = gates.assess({ contract, subject: "this-checkout", evidence: { negative_tests: ev(R.report) }, now: NOW, datasets: new Set(), operators: [] });
    return a.levels.every((l) => l.status !== "qualified") && gates.promote({ contract: committed, assessment: a, current: null, target: "L0" }).reason === "contract_provisional";
  })());
  const full = run({ ...real, specialist: goodSpecialist, verifyCitation, sandbox: goodSandbox }, "harness-selftest");
  const g2 = gates.evaluateGate(gate, ev(full.report), ctx("harness-selftest"));
  const allPass = full.summary.failed === 0 && full.summary.not_run === 0; // true once INT-035/036 are in the checkout
  check("gate: a report with every mandatory test run and passed would pass the gate (harness self-test)", allPass ? g2.status === "pass" : g2.reason === "negative_test_not_run", { g2, s: full.summary });
  const failing = run({ ...real, submit: naive }, "harness-selftest");
  check("gate: a report with a failed mandatory test blocks with negative_test_failed", gates.evaluateGate(gate, ev(failing.report), ctx("harness-selftest")).reason === "negative_test_failed");
  check("report: deterministic for the same components and time", run(real, "this-checkout").report.digest === R.report.digest);
}

// ---------------- CLI ----------------
{
  const out = path.join(fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "intel-neg-")), "r.json");
  const p = spawnSync(process.execPath, [path.join(root, "tools/intel/assurance/run.mjs"), "--subject", "cli-check", "--out", out], { encoding: "utf8" });
  const saved = JSON.parse(fs.readFileSync(out, "utf8"));
  check("cli: prints one line per test, writes the report, and its exit code follows the results", p.status === exitCode(saved.details) && p.stdout.trim().split("\n").length === TESTS.length + 1 && saved.report.tests.length === TESTS.length, { status: p.status, stderr: p.stderr.slice(0, 300) });
}

// ---------------- documentation ----------------
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/negative-tests.md"), "utf8");
  check("doc lists every test id", TESTS.every((t) => doc.includes("`" + t.id + "`")), TESTS.filter((t) => !doc.includes("`" + t.id + "`")).map((t) => t.id));
  check("doc states not_run is never a pass and fakes are not evidence", /not_run.{0,80}never/i.test(doc) && /not evidence/i.test(doc));
  check("suite version is recorded", SUITE_VERSION === "2" && doc.includes("version 2"));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-negative-suite checks passed`);
process.exit(nfail ? 1 : 0);
