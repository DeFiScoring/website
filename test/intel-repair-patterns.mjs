/* Repair-pattern candidates (INT-039, #1107): positive, negative and
 * adversarial cases over synthetic INT-038 ledgers.
 *
 * Acceptance: unreviewed PRs and passing-only claims cannot qualify
 * patterns. Tested through the API (a ledger that refused the link) and
 * through forged ledgers (a re-hashed `confirm` that would let them in).
 * Also: candidates are bound to a content digest, never admitted, scoped,
 * and handed to INT-025 admission in `quarantine`.
 *
 * Standalone, offline: node --no-warnings test/intel-repair-patterns.mjs
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  deriveCandidate, verifyCandidate, admissionSubmission, isTestPath, describe, REFUSAL_CODES, DATA_CLASS, isProsePath } from "../tools/intel/lib/repair-patterns.mjs";
import { RootCauseLedger, Observations, buildEvidence } from "../tools/intel/lib/root-causes.mjs";
import { artifact, jsonl, beta, alphaPass, REPO, C1, C2, C3 } from "./fixtures/intel-failure-fingerprint/build.mjs";
import { validateSubmission } from "../tools/intel/lib/admission.mjs";
import { canonicalIdFor } from "../tools/intel/lib/crosswalk.js";
import { patternAdmission } from "../tools/intel/lib/failure-dossier.mjs";
import { admissionsFrom } from "../tools/intel/memory/admissions.mjs";
import { admissionSystem } from "./fixtures/intel-admission/admit.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const clone = (x) => structuredClone(x);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const rechain = (entries) => { let prev = "0".repeat(64); return entries.map((e) => { const { hash, ...rest } = { ...e, prev }; const h = sha(canon(rest)); prev = h; return { ...rest, hash: h }; }); };

/* ---------- synthetic history: beta repaired by PR 41 at C3, gamma by PR 42 at C4, delta (timeout) by PR 43 at C4 ---------- */
const C4 = "4".repeat(40), C5 = "5".repeat(40);
const HISTORY = [C1, C2, C3, C4, C5];
const H41 = "a".repeat(40), H42 = "d".repeat(40), H43 = "e".repeat(40), OLD = "b".repeat(40), OFF = "c".repeat(40);
const betaPass = () => ({ suite: "beta", path: "test/beta.mjs", assertions: [{ name: "accepts", outcome: "passed" }, { name: "rejects", outcome: "passed" }], failures: [] });
const gamma = (ok) => ({ suite: "gamma", path: "test/gamma.mjs", assertions: [{ name: "sums", outcome: ok ? "passed" : "failed" }], failures: ok ? [] : [{ assertion: 0, kind: "assertion", message: "sums: expected 10 got 9" }] });
const delta = (ok) => ({ suite: "delta", path: "test/delta.mjs", assertions: ok ? [{ name: "completes", outcome: "passed" }] : [], failures: ok ? [] : [{ assertion: null, kind: "timeout", message: "suite timed out after 120s" }] });
const main = (run_id, commit, tests) => jsonl(artifact({ run_id, commit, event: "push", trust: "trusted-default-branch", tests }));
const pr = (run_id, commit, tests) => jsonl(artifact({ run_id, commit, event: "pull_request", trust: "untrusted-pull-request", tests }));
const ARTIFACTS = [
  main("4001", C1, [alphaPass(), beta(), gamma(false), delta(false)]),
  main("4002", C2, [beta(), gamma(false), delta(false)]),
  main("4003", C3, [betaPass(), gamma(false), delta(false)]),
  main("4004", C4, [betaPass(), gamma(true), delta(true)]),
  main("4005", C5, [betaPass(), gamma(true), delta(true)]),
];
const obs = new Observations();
for (const a of ARTIFACTS) obs.add(a);
const fpOf = (suite) => obs.catalogue.groups().find((g) => g.suite === suite).fingerprint;
const FP = { beta: fpOf("beta"), gamma: fpOf("gamma"), delta: fpOf("delta") };
const review = (reviewer, state, commit_id, m) => ({ reviewer, state, commit_id, submitted_at: `2026-12-19T09:${String(m).padStart(2, "0")}:00Z` });
const REPAIRS = {
  beta: { repository: REPO, number: 41, author: "dev-a", merged: true, head_sha: H41, merge_commit: C3, reviews: [review("rev-b", "APPROVED", H41, 1)] },
  gamma: { repository: REPO, number: 42, author: "dev-h", merged: true, head_sha: H42, merge_commit: C4, reviews: [review("rev-b", "APPROVED", H42, 2)] },
  delta: { repository: REPO, number: 43, author: "dev-h", merged: true, head_sha: H43, merge_commit: C4, reviews: [review("rev-i", "APPROVED", H43, 3)] },
};
const CHANGES = {
  beta: { repository: REPO, number: 41, head_sha: H41, files: [
    { path: "worker/lib/cache.js", status: "modified", additions: 6, deletions: 2 },
    { path: "test/beta.mjs", status: "modified", additions: 4, deletions: 0 }] },
  gamma: { repository: REPO, number: 42, head_sha: H42, files: [{ path: "worker/lib/sum.js", status: "modified", additions: 1, deletions: 1 }] },
  delta: { repository: REPO, number: 43, head_sha: H43, files: [{ path: "worker/lib/queue.js", status: "modified", additions: 3, deletions: 3 }] },
};

let minute = 0;
const at = () => { minute++; return `2026-12-19T${String(10 + Math.floor(minute / 3600)).padStart(2, "0")}:${String(Math.floor(minute / 60) % 60).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}Z`; };
/** A ledger where each named failure has a hypothesis; `confirm` decides which ones are confirmed (with an optional repair override). */
function scenario({ confirm = ["beta"], repair = {}, evidenceObs = {}, propose = ["beta", "gamma", "delta"] } = {}) {
  const ledger = new RootCauseLedger();
  const ids = {}, results = {};
  for (const name of propose) {
    const p = ledger.propose({ at: at(), actor: "dev-c", fingerprint: FP[name], statement: `${name}: cause under test`, suspects: [{ path: "worker/lib/suspect.js", line: 3 }] });
    ids[name] = p.hypothesis.id;
    ledger.beginTest({ at: at(), actor: "dev-c", hypothesis: ids[name] });
  }
  for (const name of confirm) {
    const ev = buildEvidence({ observations: evidenceObs[name] ?? obs, fingerprint: FP[name], history: HISTORY, repair: repair[name] ?? clone(REPAIRS[name]) });
    results[name] = ledger.confirm({ at: at(), actor: "lead-d", hypothesis: ids[name], evidence: ev });
  }
  return { ledger, ids, results };
}
const request = (s, links, over = {}) => ({
  entries: s.ledger.entries(), links: links.map((n) => s.ids[n]),
  changes: Object.fromEntries(links.map((n) => [s.ids[n], clone(CHANGES[n])])),
  title: "Stale cache read on the rejects path", summary: "Reads after a write went to the old cache entry; the fix invalidates on write.",
  constraints: ["only where worker/lib/cache.js is the cache layer"], ...over,
});

/* ---------- the happy path ---------- */
const S = scenario({ confirm: ["beta", "gamma", "delta"] });
check("scenario: all three links confirmed", Object.values(S.results).every((r) => r.ok), Object.fromEntries(Object.entries(S.results).map(([k, r]) => [k, r.codes])));
const R = deriveCandidate(request(S, ["beta"]));
const C = R.candidate || {};
check("derive: a confirmed, reviewed, reproduced and verified link yields a candidate", R.ok, R);
check("candidate: id rpc_ + digest prefix, 64-hex digest", /^rpc_[0-9a-f]{24}$/.test(C.id) && /^[0-9a-f]{64}$/.test(C.digest) && C.id === `rpc_${C.digest.slice(0, 24)}`, C);
check("candidate: knowledge-candidate, never admitted", C.data_class === DATA_CLASS && DATA_CLASS === "knowledge-candidate" && C.admitted === false);
check("candidate: verifyCandidate accepts it", verifyCandidate(C).ok, verifyCandidate(C));
const k = C.cases?.[0] || {};
check("candidate: before evidence = trusted failures at C1, C2", k.before?.commits.join() === [C1, C2].join() && k.before.trusted_occurrences === 2, k.before);
check("candidate: after evidence = trusted passes at C3, C4, C5", k.after?.commits.join() === [C3, C4, C5].join() && k.after.trusted_passes === 3, k.after);
check("candidate: binds the confirmation entry, the evidence digest and the reviewed repair",
  /^[0-9a-f]{64}$/.test(k.confirmation?.entry) && /^[0-9a-f]{64}$/.test(k.confirmation.evidence_digest) && k.repair.number === 41 && k.repair.approvers.join() === "rev-b", k);
check("candidate: applicability is scoped (repository, kind, code and test paths, valid from the merge commit)",
  C.applicability?.repository === REPO && C.applicability.failure_kind === "assertion" && C.applicability.code_paths.join() === "worker/lib/cache.js"
  && C.applicability.test_paths.join() === "test/beta.mjs" && C.applicability.valid_from.join() === C3 && C.applicability.observed_cases === 1, C.applicability);
check("candidate: constraints and a scope note are carried", C.applicability?.constraints.length === 1 && /not evidence for other repositories/.test(C.applicability.scope_note));
check("candidate: INT-034 suspects never appear", !JSON.stringify(C).includes("worker/lib/suspect.js"));
check("candidate: failure basis carried (normalised message, keys)", C.failures?.length === 1 && C.failures[0].fingerprint === FP.beta && /^tk_/.test(C.failures[0].basis.test_key));

/* ---------- determinism and scope ---------- */
{
  const shuffled = request(S, ["beta"]); shuffled.changes[S.ids.beta].files.reverse();
  check("determinism: file order does not change the digest", deriveCandidate(shuffled).candidate?.digest === C.digest);
  const two = deriveCandidate(request(S, ["beta", "gamma"])), owt = deriveCandidate(request(S, ["gamma", "beta"]));
  check("multi-link: two confirmed links of one repository and kind → one candidate, two cases", two.ok && two.candidate.cases.length === 2 && two.candidate.applicability.observed_cases === 2, two);
  check("multi-link: link order does not change the digest", two.candidate?.digest === owt.candidate?.digest);
  check("multi-link: code paths are the union", two.candidate?.applicability.code_paths.join() === "worker/lib/cache.js,worker/lib/sum.js");
  const mixed = deriveCandidate(request(S, ["beta", "delta"]));
  check("scope: an assertion failure and a suite timeout do not form one pattern → scope_mismatch", !mixed.ok && mixed.codes.join() === "scope_mismatch", mixed);
  const solo = deriveCandidate(request(S, ["delta"]));
  check("scope: the suite-level timeout qualifies on its own (pass = suite passed)", solo.ok && solo.candidate.applicability.failure_kind === "timeout", solo);
  check("different title → different digest", deriveCandidate(request(S, ["beta"], { title: "Another title" })).candidate?.digest !== C.digest);
}

/* ---------- unreviewed PRs cannot qualify ---------- */
const reviewCases = [
  ["no review", { reviews: [] }, "repair_unreviewed"],
  ["approved only by its author", { reviews: [review("dev-a", "APPROVED", H41, 1)] }, "repair_self_approved"],
  ["approval on an earlier head", { reviews: [review("rev-b", "APPROVED", OLD, 1)] }, "repair_review_stale"],
  ["changes requested after the approval", { reviews: [review("rev-b", "APPROVED", H41, 1), review("rev-g", "CHANGES_REQUESTED", H41, 2)] }, "repair_changes_requested"],
  ["not merged", { merged: false }, "repair_not_merged"],
];
for (const [name, over, code] of reviewCases) {
  const s = scenario({ repair: { beta: { ...clone(REPAIRS.beta), ...over } } });
  check(`unreviewed (${name}): INT-038 refused the link with ${code}`, s.results.beta.ok === false && s.results.beta.codes.includes(code), s.results.beta);
  const r = deriveCandidate(request(s, ["beta"]));
  check(`unreviewed (${name}): no pattern → link_not_confirmed`, !r.ok && r.codes.join() === "link_not_confirmed", r);
}
{
  // Forged: write the unreviewed link into the ledger as confirmed and re-hash the chain.
  const s = scenario({ repair: { beta: { ...clone(REPAIRS.beta), reviews: [] } } });
  const e = s.ledger.entries();
  const i = e.findIndex((x) => x.type === "refused" && x.body.attempted === "confirm");
  e[i] = { ...e[i], type: "confirm", body: e[i].body.request };
  const r = deriveCandidate({ ...request(s, ["beta"]), entries: rechain(e) });
  check("unreviewed, forged as confirmed in a re-hashed ledger → ledger_invalid", !r.ok && r.codes.join() === "ledger_invalid", r);
  const self = scenario({ repair: { beta: { ...clone(REPAIRS.beta), reviews: [review("dev-a", "APPROVED", H41, 1)] } } });
  const e2 = self.ledger.entries(); const j = e2.findIndex((x) => x.type === "refused" && x.body.attempted === "confirm");
  e2[j] = { ...e2[j], type: "confirm", body: e2[j].body.request };
  check("self-approved, forged as confirmed → ledger_invalid", deriveCandidate({ ...request(self, ["beta"]), entries: rechain(e2) }).codes?.join() === "ledger_invalid");
}

/* ---------- passing-only claims cannot qualify ---------- */
{
  const passOnly = new Observations();
  for (const a of ARTIFACTS.slice(2)) passOnly.add(a);
  passOnly.add(pr("4101", OFF, [beta()]));   // the failure exists, but only off the history, on an untrusted run
  const s = scenario({ evidenceObs: { beta: passOnly } });
  check("passing-only: INT-038 refused (reproduction_missing)", s.results.beta.ok === false && s.results.beta.codes.includes("reproduction_missing"), s.results.beta);
  const r = deriveCandidate(request(s, ["beta"]));
  check("passing-only: no pattern → link_not_confirmed", !r.ok && r.codes.join() === "link_not_confirmed", r);
  const e = s.ledger.entries(); const i = e.findIndex((x) => x.type === "refused" && x.body.attempted === "confirm");
  e[i] = { ...e[i], type: "confirm", body: e[i].body.request };
  check("passing-only, forged as confirmed → ledger_invalid", deriveCandidate({ ...request(s, ["beta"]), entries: rechain(e) }).codes?.join() === "ledger_invalid");

  const untrusted = new Observations();
  untrusted.add(pr("4102", C1, [beta()])); untrusted.add(pr("4103", C2, [beta()]));
  for (const a of ARTIFACTS.slice(2)) untrusted.add(a);
  const u = scenario({ evidenceObs: { beta: untrusted } });
  check("failure claimed only from untrusted PR runs: no pattern", u.results.beta.codes?.includes("reproduction_untrusted_only") && deriveCandidate(request(u, ["beta"])).codes?.join() === "link_not_confirmed");

  const noAfter = new Observations();
  for (const a of ARTIFACTS.slice(0, 2)) noAfter.add(a);
  const n = scenario({ evidenceObs: { beta: noAfter } });
  check("no pass after the fix: no pattern", n.results.beta.codes?.includes("verification_missing") && deriveCandidate(request(n, ["beta"])).codes?.join() === "link_not_confirmed");
}

/* ---------- other link states ---------- */
{
  const s = scenario({ confirm: [] });
  check("under_test (never confirmed) → link_not_confirmed", deriveCandidate(request(s, ["beta"])).codes?.join() === "link_not_confirmed");
  const w = scenario({ confirm: [] });
  w.ledger.withdraw({ at: at(), actor: "dev-c", hypothesis: w.ids.beta });
  check("withdrawn → link_not_confirmed", deriveCandidate(request(w, ["beta"])).codes?.join() === "link_not_confirmed");
  const ro = scenario();
  const recurred = new Observations(); for (const a of [...ARTIFACTS, main("4006", C5, [beta()])]) recurred.add(a);
  const occ = buildEvidence({ observations: recurred, fingerprint: FP.beta, history: HISTORY, repair: REPAIRS.beta }).occurrences;
  const reopened = ro.ledger.reopen({ at: at(), actor: "ops-f", hypothesis: ro.ids.beta, history: HISTORY, occurrences: occ });
  check("reopened after a recurrence → link_not_confirmed", reopened.ok && deriveCandidate(request(ro, ["beta"])).codes?.join() === "link_not_confirmed", reopened);
  const unk = request(S, ["beta"]); unk.links = ["rch_" + "0".repeat(24)]; unk.changes = { [unk.links[0]]: clone(CHANGES.beta) };
  check("unknown hypothesis → link_unknown", deriveCandidate(unk).codes?.join() === "link_unknown");
  const tampered = request(S, ["beta"]); tampered.entries[0].body.statement = "edited";
  check("tampered ledger → ledger_invalid", deriveCandidate(tampered).codes?.join() === "ledger_invalid");
}

/* ---------- defence in depth (white box) ----------
 * INT-038's replay already refuses these ledgers, so no public input reaches
 * the re-checks below. They are exercised by stubbing RootCauseLedger.load to
 * hand over a ledger that claims `confirmed` without replaying, as a future or
 * buggy ledger implementation might. */
{
  const realLoad = RootCauseLedger.load;
  const stubbed = (mutateEvidence) => {
    const base = scenario();
    const id = base.ids.beta;
    const entry = base.ledger.confirmationEntry(id);
    mutateEvidence(entry.body.evidence);
    const h = base.ledger.get(id);
    RootCauseLedger.load = () => ({ ok: true, errors: [], ledger: { get: (x) => (x === id ? h : null), confirmationEntry: (x) => (x === id ? entry : null), head: () => base.ledger.head() } });
    try { return deriveCandidate(request(base, ["beta"])); } finally { RootCauseLedger.load = realLoad; }
  };
  const unrev = stubbed((ev) => { ev.repair.reviews = []; });
  check("white box: a ledger claiming confirmed for an unreviewed repair is still refused (review gate re-applied)",
    !unrev.ok && unrev.codes.includes("repair_unreviewed") && unrev.codes.includes("link_unverified"), unrev);
  const self = stubbed((ev) => { ev.repair.reviews = [review("dev-a", "APPROVED", H41, 1)]; });
  check("white box: … self-approved repair → repair_self_approved", !self.ok && self.codes.includes("repair_self_approved"), self);
  const passOnly = stubbed((ev) => { ev.occurrences = []; });
  check("white box: a ledger claiming confirmed for a passing-only claim is still refused → passing_only",
    !passOnly.ok && passOnly.codes.includes("passing_only") && passOnly.codes.includes("link_unverified"), passOnly);
  const noAfter = stubbed((ev) => { ev.passes = []; });
  check("white box: … no pass after the fix → passing_only", !noAfter.ok && noAfter.codes.includes("passing_only"), noAfter);
  const recurred = stubbed((ev) => { ev.occurrences.push({ ...ev.occurrences[0], occurrence: "fal_" + "e".repeat(24), commit: C5 }); });
  check("white box: … recurrence after the fix → link_unverified", !recurred.ok && recurred.codes.join() === "link_unverified", recurred);
  check("white box: the real loader is restored", RootCauseLedger.load === realLoad && deriveCandidate(request(S, ["beta"])).ok);
}

/* ---------- names of test files ---------- */
{
  const tests = ["Test/beta.mjs", "TESTS/a.js", "spec/a.js", "e2e/login.mjs", "cypress/e2e/login.cy.js", "src/a.snap", "worker/a.golden.json", "worker/beta_test.mjs", "src/__mocks__/a.js", "src/__fixtures__/a.json", "lib/testdata/x.json", "pkg/a_test.go", "app/test_models.py", "app/conftest.py", "src/PaymentControllerTests.java", "app/tests.py", "test.js", "jest.config.js", "test-utils/a.js", "unittests/a.py", "foo_test.cc", "packages/app/e2e/login.ts", "jest.setup.ts", "src/setupTests.ts", "internal/mocks/repo.go", "features/support/env.rb"];
  check("test files are recognised in any folder convention and letter case", tests.every(isTestPath), tests.filter((p) => !isTestPath(p)));
  const code = ["worker/lib/latest.js", "worker/contest/a.js", "tools/intel/code/test-map.mjs", "worker/lib/inspect.js", "worker/attest.js", "src/snapshot.js", "package-lock.json", "src/product-spec.ts", "src/specs/sizes.ts", "src/license.ts", "lib/changelog.js", "src/authors.ts", "app/Latest.java", "requirements.txt", "docs/package.json", "docs/.vitepress/config.ts", "CMakeLists.txt", "requirements/base.txt", "docs/Makefile", "_includes/notice.html", "_data/news.json", "bin/install", "install.ps1", "src/e2e/crypto.ts", "worker/lib/ab-test.js", "src/contests.js", "app/setup.ts"];
  check("ordinary code is not taken for a test or a document", code.every((p) => !isTestPath(p) && !isProsePath(p)), code.filter((p) => isTestPath(p) || isProsePath(p)));
  check("a readme in any format and repository settings are not code", ["README.html", ".gitignore", "x/.gitattributes", "LICENSE-MIT", "NEWS", "docs/spec/protocol.md", ".vscode/settings.json"].every(isProsePath));
}

{
  // Labelled by somebody who had not seen the rules. The author has seen it since: a floor, not a measurement.
  const kind = (p) => (isTestPath(p) ? "test" : isProsePath(p) ? "prose" : "code");
  for (const day of ["2026-12-25", "2026-12-26"]) {
    const { heldout, measured } = JSON.parse(fs.readFileSync(path.join(root, `test/fixtures/intel-path-classes/heldout/cohort-${day}.json`), "utf8"));
    const right = Object.fromEntries(Object.entries(heldout).map(([k, list]) => [k, list.filter((p) => kind(p) === k).length]));
    check(`the paths labelled independently on ${day} are read no worse than when they were measured`, Object.keys(right).length === 3 && Object.entries(right).every(([k, n]) => n >= measured.heldout_passes[k][1]), right);
  }
}

/* ---------- the change itself ---------- */
{
  const onlyTest = request(S, ["beta"]); onlyTest.changes[S.ids.beta].files = [{ path: "test/beta.mjs", status: "modified", additions: 1, deletions: 1 }];
  check("a change to the failing test only (assertion edited) → test_only_repair", deriveCandidate(onlyTest).codes?.join() === "test_only_repair", deriveCandidate(onlyTest));
  const prose = (p) => { const r = request(S, ["beta"]); r.changes[S.ids.beta].files = [{ path: "test/beta.mjs", status: "modified", additions: 1, deletions: 1 }, { path: p, status: "added", additions: 1, deletions: 0 }]; return deriveCandidate(r); };
  check("a test change with only a changelog note or a document beside it → test_only_repair", ["_changelog/x.md", "CHANGELOG.md", "docs/a.md"].every((p) => prose(p).codes?.join() === "test_only_repair"));
  check("a lockfile beside a test is a dependency change, not prose", prose("package-lock.json").ok);
  const only = (...files) => { const r = request(S, ["beta"]); r.changes[S.ids.beta].files = files.map(([p, additions = 1, status = "modified"]) => ({ path: p, status, additions, deletions: 0 })); return deriveCandidate(r).codes?.join() ?? "accepted"; };
  const nothing = [[["docs/a.md"]], [["_changelog/1.md", 3, "added"]], [["README.md"], ["CHANGELOG.md"]], [["LICENSE"], ["docs/README"]], [["worker/a.js", 0, "changed"]], [["worker/b.js", 0, "renamed"]], [["test/beta.mjs"], ["worker/a.js", 0, "renamed"]]];
  check("documents, notes, a rename or a mode change repair nothing → no_code_change", nothing.every((f) => only(...f) === "no_code_change"), nothing.map((f) => only(...f)));
  check("nested test folders, snapshots and a LICENSE beside a test → test_only_repair", [[["worker/test/a.mjs"]], [["tools/__tests__/a.js"]], [["worker/__snapshots__/a.snap"]], [["test/beta.mjs"], ["LICENSE"]]].every((f) => only(...f) === "test_only_repair"));
  check("one changed line of code beside documents is a repair", only(["worker/a.js"], ["docs/a.md", 200]) === "accepted");
  const fixtures = request(S, ["beta"]); fixtures.changes[S.ids.beta].files = [
    { path: "test/fixtures/beta/expected.json", status: "modified", additions: 1, deletions: 1 },
    { path: "worker/lib/cache.test.mjs", status: "added", additions: 9, deletions: 0 }];
  check("fixtures and *.test files only → test_only_repair", deriveCandidate(fixtures).codes?.join() === "test_only_repair");
  check("isTestPath: test/, fixtures/, .test., .spec. yes; worker code no",
    ["test/a.mjs", "a/fixtures/b.json", "x/y.test.js", "x/y.spec.ts"].every(isTestPath) && !["worker/lib/cache.js", "testing/notes.md", "worker/latest.js"].some(isTestPath));
  for (const [name, mut] of [
    ["another PR number", (c) => { c.number = 99; }],
    ["another head commit", (c) => { c.head_sha = OLD; }],
    ["another repository", (c) => { c.repository = "example/other-fixture"; }],
    ["no files", (c) => { c.files = []; }],
  ]) {
    const r = request(S, ["beta"]); mut(r.changes[S.ids.beta]);
    check(`changed files from ${name} → changes_mismatch`, deriveCandidate(r).codes?.join() === "changes_mismatch", deriveCandidate(r));
  }
  const miss = request(S, ["beta"]); miss.changes = {};
  check("no changed files supplied for a link → changes_missing", deriveCandidate(miss).codes?.join() === "changes_missing");
  const multi = request(S, ["beta"]); multi.links.push(S.ids.gamma); multi.changes[S.ids.gamma] = clone(CHANGES.gamma); multi.changes[S.ids.gamma].files = [{ path: "test/gamma.mjs", status: "modified", additions: 1, deletions: 1 }];
  check("multi-link: one test-only link refuses the whole pattern", deriveCandidate(multi).codes?.join() === "test_only_repair");
}

/* ---------- malformed and unsafe requests ---------- */
{
  const tok = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  for (const [name, over, code] of [
    ["credential in the title", { title: `see ${tok}` }, "text_unsanitized"],
    ["credential in the summary", { summary: `Bearer ${"x".repeat(30)}` }, "text_unsanitized"],
    ["credential in a constraint", { constraints: [`password=${"y".repeat(12)}`] }, "text_unsanitized"],
    ["empty title", { title: " " }, "malformed"],
    ["over-long summary", { summary: "s".repeat(1001) }, "malformed"],
    ["no links", { links: [] }, "malformed"],
    ["a non-hypothesis link", { links: ["fal_" + "0".repeat(24)] }, "malformed"],
  ]) {
    const r = deriveCandidate({ ...request(S, ["beta"]), ...over });
    check(`rejected: ${name} → ${code}`, !r.ok && r.code === code && !JSON.stringify(r).includes(tok), r);
  }
  const dup = request(S, ["beta"]); dup.links.push(dup.links[0]);
  check("rejected: duplicate links → malformed", deriveCandidate(dup).code === "malformed");
  for (const [name, f] of [
    ["path escaping the repository", { path: "../etc/passwd", status: "modified", additions: 1, deletions: 0 }],
    ["absolute path", { path: "/etc/passwd", status: "modified", additions: 1, deletions: 0 }],
    ["negative additions", { path: "worker/a.js", status: "modified", additions: -1, deletions: 0 }],
    ["unknown status", { path: "worker/a.js", status: "rewritten", additions: 1, deletions: 0 }],
    ["extra field", { path: "worker/a.js", status: "modified", additions: 1, deletions: 0, patch: "@@" }],
  ]) {
    const r = request(S, ["beta"]); r.changes[S.ids.beta].files.push(f);
    check(`rejected: changed file with ${name} → malformed`, deriveCandidate(r).code === "malformed", deriveCandidate(r));
  }
  const dupFile = request(S, ["beta"]); dupFile.changes[S.ids.beta].files.push(clone(dupFile.changes[S.ids.beta].files[0]));
  check("rejected: the same path twice → malformed", deriveCandidate(dupFile).code === "malformed");
  check("every refusal code used is documented", ["scope_mismatch", "link_not_confirmed", "ledger_invalid", "test_only_repair", "changes_mismatch", "changes_missing", "link_unknown"].every((c) => REFUSAL_CODES.includes(c)));
}

/* ---------- the candidate as received, and the admission handoff ---------- */
{
  const edited = clone(C); edited.summary = "a better story";
  check("verify: an edited candidate → digest_mismatch", verifyCandidate(edited).codes.join() === "digest_mismatch");
  const adm = clone(C); adm.admitted = true;
  check("verify: a candidate marked admitted → admitted_set", verifyCandidate(adm).codes.join() === "admitted_set");
  const idm = clone(C); idm.id = "rpc_" + "0".repeat(24);
  check("verify: another id → id_mismatch", verifyCandidate(idm).codes.join() === "id_mismatch");
  const extra = clone(C); extra.approved_by = "rev-b";
  check("verify: an extra field → candidate_malformed", verifyCandidate(extra).codes.join() === "candidate_malformed");
  const S = { role: "collector", id: "svc-collector" };
  const D = /^sha256:[0-9a-f]{64}$/;
  const keysAre = (o, k) => Object.keys(o).sort().join() === [...k].sort().join();
  const shapeOk = (x) => keysAre(x, ["contract", "subject", "initial_state", "submitter", "evidence", "reviewer_must_not_be"])
    && keysAre(x.subject, ["kind", "id", "digest", "data_class"]) && D.test(x.subject.digest) && keysAre(x.submitter, ["role", "id"])
    && x.evidence.length > 0 && x.evidence.every((e) => keysAre(e, ["kind", "digest"]) && D.test(e.digest))
    && new Set(x.evidence.map((e) => e.digest)).size === x.evidence.length;
  const reseal = (c) => { const { id, digest, admitted, ...content } = c; const d = sha(canon(content)); return { id: `rpc_${d.slice(0, 24)}`, digest: d, admitted: false, ...content }; };

  const sub = admissionSubmission(C, { submitter: S });
  check("admission: exactly the contract's fields, every digest sha256:-prefixed", sub.ok && shapeOk(sub.submission), sub);
  check("admission: enters INT-025 in quarantine, bound to the candidate's digest", sub.ok && sub.submission.initial_state === "quarantine" && sub.submission.subject.digest === `sha256:${C.digest}` && sub.submission.subject.id === canonicalIdFor("knowledge", C.schema, C.id) && sub.submission.contract === "intel.admission-state.v1", sub);
  check("admission: cites the confirmation and evidence digests", sub.submission?.evidence.map((e) => e.digest).join() === [C.cases[0].confirmation.entry, C.cases[0].confirmation.evidence_digest].map((h) => `sha256:${h}`).join(), sub.submission?.evidence);
  check("admission: the repair author, confirmer and approvers may not review it",
    ["dev-a", "lead-d", "rev-b"].every((p) => sub.submission?.reviewer_must_not_be.includes(p)), sub.submission?.reviewer_must_not_be);
  check("admission: the submitter is passed through", sub.submission?.submitter.role === "collector" && sub.submission.submitter.id === "svc-collector");
  check("admission: no submitter → submitter_missing, never guessed", [undefined, {}, { submitter: null }].every((o) => admissionSubmission(C, o).codes?.join() === "submitter_missing"));
  check("admission: a bad role, id or extra field → submitter_malformed",
    [{ role: "admin", id: "x" }, { role: "collector", id: "" }, { role: "collector", id: "a b" }, { role: "collector" }, { ...S, note: "x" }, "svc"].every((x) => admissionSubmission(C, { submitter: x }).codes?.join() === "submitter_malformed"));
  check("admission: a tampered candidate is not submitted", admissionSubmission(edited, { submitter: S }).codes?.join() === "digest_mismatch");

  const twice = clone(C); twice.cases.push(clone(twice.cases[0]));
  const dedup = admissionSubmission(reseal(twice), { submitter: S });
  check("admission: links resting on the same evidence cite each digest once", dedup.ok && dedup.submission.evidence.length === 2 && shapeOk(dedup.submission), dedup);
  const bot = clone(C); bot.cases[0].repair.author = "dependabot[bot]";
  check("admission: an excluded identity the contract cannot name → refused, not dropped", admissionSubmission(reseal(bot), { submitter: S }).codes?.join() === "exclusions_not_expressible");
  const crowd = (n) => { const c = clone(C); c.cases[0].repair.approvers = Array.from({ length: n }, (_, i) => `rev-${i}`); return admissionSubmission(reseal(c), { submitter: S }); };
  check("admission: 64 exclusions are kept, 65 are refused, none are cut", crowd(62).submission?.reviewer_must_not_be.length === 64 && crowd(63).codes?.join() === "exclusions_not_expressible", crowd(62).submission?.reviewer_must_not_be.length);

  check("admission: INT-025's own validator accepts the submissions", [sub, dedup, crowd(62)].every((x) => validateSubmission(x.submission) === null));

  // The whole way through the real INT-022, INT-023, INT-025 and INT-026 code.
  const sys = admissionSystem(["dev-a", "rev-b", "lead-d"]), records = async () => admissionsFrom(await sys.admission()).admissions;
  for (const p of ["dev-a", "rev-b", "lead-d"]) {
    const other = { ...clone(C), summary: `Reviewed by ${p}.` }, c = reseal(other), r = await sys.admit(c, admissionSubmission(c, { submitter: S }).submission, { reviewer: p });
    check(`admission, end to end: ${p} took part in the repair and is refused as reviewer`, r.reason === "reviewer-not-independent" && patternAdmission(c, await records()) === null, r);
  }
  const done = await sys.admit(C, sub.submission);
  check("admission, end to end: the candidate gets its INT-022 identity and an independent reviewer admits it", done.seen.canonical_id === sub.submission.subject.id && patternAdmission(C, await records())?.reviewer === "reviewer-a", done);
  check("admission, end to end: a revocation withdraws it", (await sys.revoke(done.item_id)).ok && patternAdmission(C, await records()) === null);
}

/* ---------- contract and CLI ---------- */
{
  const file = path.join(root, "tools/intel/contracts/repair-pattern.v1.json");
  check("contract: file matches describe() (regenerate with repair-patterns-cli.mjs --write-contract)", fs.readFileSync(file, "utf8") === JSON.stringify(describe(), null, 2) + "\n");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rp-"));
  const reqF = path.join(dir, "req.json"), candF = path.join(dir, "cand.json"), badF = path.join(dir, "bad.json");
  fs.writeFileSync(reqF, JSON.stringify(request(S, ["beta"])));
  const cli = (...a) => spawnSync(process.execPath, [path.join(root, "tools/intel/lib/repair-patterns-cli.mjs"), ...a], { encoding: "utf8" });
  const d = cli("derive", reqF);
  check("cli derive: exit 0 and the same digest as the library", d.status === 0 && JSON.parse(d.stdout).candidate.digest === C.digest, d.stderr || d.stdout.slice(0, 300));
  fs.writeFileSync(candF, JSON.stringify(C));
  const e = clone(C); e.title = "x"; fs.writeFileSync(badF, JSON.stringify(e));
  check("cli verify: good exits 0, edited exits 1", cli("verify", candF).status === 0 && cli("verify", badF).status === 1);
  fs.rmSync(dir, { recursive: true, force: true });
}

suiteResult(passed, failed);
