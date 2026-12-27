/* Failure dossiers: one fingerprint joined to its confirmed cause, reviewed
 * repair, regression fixture and rejected solutions (#1106 to #1109).
 * Synthetic ledgers and records; offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-failure-dossier.mjs
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dossier, GAPS, UNRESOLVED, SCHEMA, STANDINGS } from "../tools/intel/lib/failure-dossier.mjs";
import { RootCauseLedger, Observations, buildEvidence } from "../tools/intel/lib/root-causes.mjs";
import { deriveCandidate, admissionSubmission } from "../tools/intel/lib/repair-patterns.mjs";
import { validateFixture, fixtureId } from "../tools/intel/regression/fixture.mjs";
import { loadRecords } from "../tools/intel/memory/status.mjs";
import { rejectedId, validateRejected } from "../tools/intel/memory/negative-knowledge.mjs";
import { rejectionSubmission } from "../tools/intel/memory/admissions.mjs";
import { noticeView } from "../tools/intel/lib/revocation.mjs";
import { admissionLog } from "./fixtures/intel-admission/admit.mjs";
import { artifact, jsonl, beta, alphaPass, REPO, C1, C2, C3 } from "./fixtures/intel-failure-fingerprint/build.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) pass++; else fail++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const clone = (x) => structuredClone(x);

/* ---------- a failure seen at C1 and C2, repaired by PR 41 merged at C3 ---------- */
const HEAD = "a".repeat(40), C4 = "4".repeat(40), OTHER = "9".repeat(40);
const ok = () => ({ suite: "beta", path: "test/beta.mjs", assertions: [{ name: "accepts", outcome: "passed" }, { name: "rejects", outcome: "passed" }], failures: [] });
const main = (run_id, commit, tests) => jsonl(artifact({ run_id, commit, event: "push", trust: "trusted-default-branch", tests }));
const obs = new Observations();
for (const a of [main("1", C1, [alphaPass(), beta()]), main("2", C2, [beta()]), main("3", C3, [ok()]), main("4", C4, [ok()])]) obs.add(a);
const FP = obs.catalogue.groups().find((g) => g.suite === "beta").fingerprint;
const repair = { repository: REPO, number: 41, author: "dev-a", merged: true, head_sha: HEAD, merge_commit: C3, reviews: [{ reviewer: "rev-b", state: "APPROVED", commit_id: HEAD, submitted_at: "2026-12-19T09:01:00Z" }] };
let s = 0; const at = () => `2026-12-19T10:00:${String(++s).padStart(2, "0")}Z`;
const ledger = new RootCauseLedger();
const prop = (statement) => { const p = ledger.propose({ at: at(), actor: "dev-c", fingerprint: FP, statement, suspects: [] }).hypothesis.id; ledger.beginTest({ at: at(), actor: "dev-c", hypothesis: p }); return p; };
const cause = prop("rejects path reads a stale cache"), rival = prop("rejects path races the queue");
const evidence = buildEvidence({ observations: obs, fingerprint: FP, history: [C1, C2, C3, C4], repair });
const before = ledger.entries();
check("setup: the cause is confirmed", ledger.confirm({ at: at(), actor: "lead-d", hypothesis: cause, evidence }).ok);
const entries = ledger.entries();
const pattern = deriveCandidate({ entries, links: [cause], changes: { [cause]: { repository: REPO, number: 41, head_sha: HEAD, files: [{ path: "worker/lib/cache.js", status: "modified", additions: 2, deletions: 1 }] } }, title: "Stale cache", summary: "Invalidate on write." }).candidate;

const seed = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/regression/fixtures/freshness-stale-after-inclusive.json"), "utf8"));
const fx = (over = {}) => { const f = { ...clone(seed), ...over }; f.id = fixtureId(f); return f; };
const fixture = fx({ slug: "synthetic-stale-cache", revisions: { ...seed.revisions, failing: C2, fixing: C3 } });
const elsewhere = fx({ slug: "synthetic-other-repair", revisions: { ...seed.revisions, failing: C2, fixing: OTHER } });
const rj = (via, over = {}) => { const r = { ...clone(loadRecords()[0].record), ...over }; r.problem = { ...r.problem, regression_fixture: via }; r.id = rejectedId(r); return r; };
const rejected = rj(fixture.id), unrelated = rj(null);
check("setup: the fixture and rejection records are valid", !validateFixture(fixture).length && !validateRejected(rejected).length, [validateFixture(fixture), validateRejected(rejected)]);
const context = { files: Object.fromEntries(rejected.context.files.map((f) => [f.path, f.sha256])), now: "2026-12-20T00:00:00Z" };
// Admissions are what the real INT-025 state machine logged for these submissions.
const BY = { submitter: { role: "processor", id: "processor-1" } };
const admitP = (over = {}, p = pattern) => ({ submission: admissionSubmission(p, BY).submission, ...over });
const admitR = (r = rejected) => ({ submission: rejectionSubmission(r, BY).submission });
const FULL = { fingerprint: FP, entries, patterns: [pattern], fixtures: [elsewhere, fixture], verdicts: { [fixture.id]: "reproduced" }, rejected: [unrelated, rejected], admission: admissionLog([admitP(), admitR()]), context };
const run = (over = {}) => dossier({ ...clone(FULL), ...over });

/* ---------- the joined story ---------- */
{
  const d = run();
  check("joins fingerprint to confirmed cause and reviewed repair", d.schema === SCHEMA && d.causes.length === 1 && d.causes[0].hypothesis === cause && d.causes[0].repair.merge_commit === C3 && d.causes[0].repair.approvers.join() === "rev-b", d);
  check("joins the cause to its admitted repair pattern", d.repair_patterns.length === 1 && d.repair_patterns[0].id === pattern.id && d.repair_patterns[0].admitted === true, d.repair_patterns);
  check("joins the repair to the fixture that replays it, and only that one", d.regression_fixtures.map((f) => f.id).join() === fixture.id && d.regression_fixtures[0].guards_repair === true, d.regression_fixtures);
  check("joins the fixture to the rejected solution, labelled REJECTED", d.rejected_solutions.length === 1 && d.rejected_solutions[0].id === rejected.id && d.rejected_solutions[0].label === "REJECTED" && d.rejected_solutions[0].state === "active", d.rejected_solutions);
  check("a rival hypothesis is listed apart, never as a cause", d.hypotheses.length === 1 && d.hypotheses[0].hypothesis === rival && d.hypotheses[0].status === "under_test");
  check("a complete story has no gap and nothing unresolved", d.gaps.length === 0 && d.unresolved.length === 0, d);
  check("input order does not change the result", JSON.stringify(run({ fixtures: [fixture, elsewhere], rejected: [rejected, unrelated], })) === JSON.stringify(d));
  check("each solution says how far it got, and an admission is shown with its place in the log", d.causes[0].standing === "verified" && d.repair_patterns[0].standing === "qualified" && d.rejected_solutions[0].standing === "rejected" && d.attempts.length === 0 && d.repair_patterns[0].admission.reviewer === "knowledge-reviewer" && FULL.admission.log[d.repair_patterns[0].admission.audit_seq - 1].hash === d.repair_patterns[0].admission.audit_hash, d);
}

/* ---------- the admission log is checked, not believed ---------- */
{
  const { log, head } = FULL.admission;
  const forged = clone(log); forged.find((e) => e.command === "approve").actor.id = "somebody-else";
  check("an edited admission log is refused whole, and so are plain records", run({ admission: { log: forged } }).code === "admission_log_invalid" && run({ admission: { log: [{ id: pattern.id, state: "admitted" }] } }).code === "admission_log_invalid" && run({ admission: {} }).code === "admission_log_invalid");
  const revoked = admissionLog([admitP({ until: "revoked" }), admitR()]);
  const cut = revoked.log.slice(0, revoked.log.findIndex((e) => e.command === "revoke"));
  check("a log with its revocation cut off is refused when the head is known", run({ admission: { log: cut, head: revoked.head } }).code === "admission_log_cut");
  check("… and without a head the dossier says that this was not checked", run({ admission: { log: cut } }).admission.head_checked === false && run().admission.head_checked === true);
  check("a log that grew since its head was recorded is accepted", run({ admission: { log, head: { length: 1, head: log[0].hash } } }).ok && head.length === log.length);
  const notice = (record_id, digest = null) => noticeView({ revoked_generations: [], revoked_records: [{ record_id, digest }] });
  for (const [name, n] of [["digest", notice("any", `sha256:${pattern.digest}`)], ["id", notice(pattern.id)], ["INT-025 item", notice(FULL.admission.log[0].item_id)], ["INT-022 identity", notice(admitP().submission.subject.id)]]) {
    const d = run({ admission: { ...FULL.admission, notice: n } });
    check(`a revocation notice that names the ${name} withdraws the pattern`, d.ok && d.admission.notice_checked === true && d.repair_patterns[0].admitted === false, d);
  }
}

/* ---------- each link needs its proof ---------- */
const why = (d) => d.unresolved.map((u) => `${u.kind}:${u.reason}`).join();
{
  const d = run({ entries: before });
  check("no confirmation: no cause, and the pattern, fixture and rejection do not attach", d.causes.length === 0 && d.hypotheses.length === 2 && !d.repair_patterns.length && !d.regression_fixtures.length && !d.rejected_solutions.length && why(d) === "repair_pattern:cause_not_confirmed_now" && d.gaps.join() === "no_confirmed_cause,no_repair_pattern,no_regression_fixture", d);
  const again = RootCauseLedger.load(entries).ledger;
  again.reopen({ at: at(), actor: "ops-f", hypothesis: cause, history: [C1, C2, C3, C4], occurrences: [{ ...evidence.occurrences[0], occurrence: "fal_" + "c".repeat(24), commit: C4 }] });
  check("a cause reopened by a recurrence no longer supports its pattern", again.get(cause).state === "under_test" && why(run({ entries: again.entries() })) === "repair_pattern:cause_not_confirmed_now");
  check("the evidence from before the recurrence cannot confirm it again", again.confirm({ at: at(), actor: "lead-d", hypothesis: cause, evidence }).ok === false);
  // A second repair, merged at C5, with a pass after it.
  const C5 = "5".repeat(40), HEAD2 = "b".repeat(40);
  const second = { ...clone(evidence), history: [C1, C2, C3, C4, C5], occurrences: [...evidence.occurrences.filter((o) => o.commit !== C4), { ...evidence.occurrences[0], occurrence: "fal_" + "c".repeat(24), commit: C4 }],
    passes: [{ ...evidence.passes[0], commit: C5 }], repair: { ...repair, number: 42, head_sha: HEAD2, merge_commit: C5, reviews: [{ ...repair.reviews[0], commit_id: HEAD2 }] } };
  const c2 = again.confirm({ at: at(), actor: "lead-d", hypothesis: cause, evidence: second });
  check("a second repair, with the recurrence in its evidence, confirms it", c2.ok, c2);
  {
    const d = run({ entries: again.entries() }), [a] = d.attempts;
    check("the repair that failed is kept as attempted, with the reason, beside the verified one", d.causes[0].repair.number === 42 && d.attempts.length === 1 && a.repair.number === 41 && a.standing === "attempted" && a.failure_came_back === true && a.codes.join() === "recurred_after_repair,recurrence_omitted" && a.entries.length === 2, d.attempts);
    const early = RootCauseLedger.load(before).ledger;
    early.confirm({ at: at(), actor: "lead-d", hypothesis: rival, evidence: { ...clone(evidence), repair: { ...repair, number: 40, merged: false, merge_commit: null } } });
    const p = run({ entries: early.entries() }).attempts;
    check("a repair that was never merged is kept as proposed, with the refusal codes", p.length === 1 && p[0].standing === "proposed" && p[0].repair.number === 40 && p[0].codes.includes("repair_not_merged") && p[0].failure_came_back === false, p);
    early.refute({ at: at(), actor: "dev-c", hypothesis: rival, reason: "The queue is single-threaded." });
    check("a refuted hypothesis keeps its reason", run({ entries: early.entries() }).hypotheses.find((h) => h.status === "refuted")?.reason === "The queue is single-threaded.", run({ entries: early.entries() }).hypotheses);
  }
  check("a pattern from an earlier confirmation is not carried to a new one", again.get(cause).state === "confirmed" && why(run({ entries: again.entries() })) === "repair_pattern:confirmation_differs");
  const forged = clone(entries); forged.at(-1).actor = "dev-c";
  check("a ledger that does not replay is refused whole", run({ entries: forged }).code === "ledger_invalid" && run({ entries: null }).code === "ledger_invalid");
  check("a malformed fingerprint is refused, an fp1: one included", run({ fingerprint: `fp1:${FP}` }).code === "malformed" && run({ fingerprint: null }).code === "malformed");
  const none = run({ fingerprint: "0".repeat(64) });
  check("another failure gets none of it", none.ok && !none.causes.length && !none.hypotheses.length && !none.repair_patterns.length && !none.regression_fixtures.length && !none.rejected_solutions.length && !none.unresolved.length);
}
{
  const edited = { ...clone(pattern), summary: "Do something else." };
  check("an edited pattern is unresolved", why(run({ patterns: [edited] })) === "repair_pattern:pattern_invalid");
  check("a pattern of the wrong shape is unresolved, not a crash", why(run({ patterns: [{ ...clone(pattern), digest: 5 }, null, {}] })) === "repair_pattern:pattern_invalid");
  const barred = admissionSubmission(pattern, { submitter: { role: "processor", id: "processor-1" } }).submission.reviewer_must_not_be;
  // Edited and hashed again, so it is well formed but no longer says what the ledger says.
  const sortKeys = (x) => (Array.isArray(x) ? x.map(sortKeys) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortKeys(x[k])])) : x);
  const rehash = ({ id, digest, admitted: _, ...content }) => { const d = createHash("sha256").update(JSON.stringify(sortKeys(content))).digest("hex"); return { id: `rpc_${d.slice(0, 24)}`, digest: d, admitted: false, ...content }; };
  const moved = clone(pattern); moved.cases[0].repair.merge_commit = OTHER;
  check("rehash reproduces the module's own digest", rehash(clone(pattern)).digest === pattern.digest);
  check("a pattern naming another repair is unresolved even with a matching digest", why(run({ patterns: [rehash(moved)] })) === "repair_pattern:repair_differs", run({ patterns: [rehash(moved)] }).unresolved);
  // A submission that left out whom it bars, or names another digest.
  const lax = (over) => { const { submission: x } = admitP(); return { ...x, reviewer_must_not_be: [], subject: { ...x.subject, ...over } }; };
  const cases = [["no admission", []], ["a revoked one", [admitP({ until: "revoked" })]], ["a rejected one", [admitP({ until: "rejected" })]], ["another digest", [{ submission: lax({ digest: "sha256:" + "0".repeat(64) }) }]],
    ["one id revoked under another kind", [admitP(), { submission: lax({ kind: "renamed-pattern" }), until: "revoked" }]],
    ...["quarantine", "candidate", "review"].map((until) => [`only in ${until}`, [admitP({ until })]]), ["reviewer is the submitter", [admitP({ reviewer: "Processor-1" })]],
    ...barred.flatMap((p) => [p, p.toUpperCase(), `github:${p}`].map((reviewer) => [`reviewer ${reviewer} took part in the repair, and the submission did not say so`, [{ submission: lax(), reviewer }]]))];
  check("the repair's author, approver and confirmer are all barred", barred.length === 3);
  for (const [name, adm] of cases) { const d = run({ admission: admissionLog([...adm, admitR()]) }); check(`pattern not admitted: ${name}`, d.repair_patterns[0].admitted === false && d.gaps.join() === "no_admitted_pattern", d.gaps); }
}
{
  const g = (verdicts) => { const d = run({ verdicts }); return [d.regression_fixtures[0].verdict, d.regression_fixtures[0].guards_repair, d.gaps.join()].join("|"); };
  check("a fixture that was not replayed guards nothing", g({}) === "not_run|false|fixture_not_replayed" && g({ [fixture.id]: undefined }) === "not_run|false|fixture_not_replayed");
  for (const v of ["regressed_at_head", "pending", "invalid", "not_reproduced"]) check(`a ${v} fixture guards nothing`, g({ [fixture.id]: v }) === `${v}|false|fixture_not_reproduced`, g({ [fixture.id]: v }));
  const bad = { ...clone(fixture), title: "x".repeat(300) };
  const d = run({ fixtures: [bad] });
  check("an invalid fixture is unresolved and links no rejection", why(d) === "regression_fixture:fixture_invalid" && !d.rejected_solutions.length);
}
{
  check("a rejection that is not admitted is withheld", why(run({ admission: admissionLog([admitP()]) })) === "rejected_solution:rejection_not_admitted");
  const edited = clone(rejected); edited.approach.summary = "Apply this change.";
  check("an edited rejection is unresolved", why(run({ rejected: [edited] })) === "rejected_solution:rejection_invalid");
  check("a rejection in a changed context is shown as stale", run({ context: {} }).rejected_solutions[0].state === "stale");
  const ref = "#1 decision", rev = rj(fixture.id, { invalidation: { criteria: [{ kind: "decision_reversed", ref }] } });
  check("a retired rejection is withheld", why(run({ rejected: [rev], admission: admissionLog([admitP(), admitR(rev)]), context: { ...context, reversed: [ref] } })) === "rejected_solution:rejection_retired");
}
{
  // Order: several of each, given in both directions.
  const f2 = fx({ slug: "synthetic-stale-cache-b", revisions: { ...seed.revisions, failing: C2, fixing: C3 } }), r2 = rj(f2.id), r3 = rj(f2.id, { reason: { ...rejected.reason, detail: "Another synthetic reason." } });
  const admission = admissionLog([admitP(), admitR(rejected), admitR(r2)]);
  const p2 = deriveCandidate({ entries, links: [cause], changes: { [cause]: { repository: REPO, number: 41, head_sha: HEAD, files: [{ path: "worker/lib/cache.js", status: "modified", additions: 2, deletions: 1 }] } }, title: "Another name", summary: "Another summary of the same repair." }).candidate;
  const bad = { ...clone(pattern), summary: "edited" }, bad2 = { ...clone(pattern), id: 7 };
  const lists = { patterns: [pattern, p2, bad, bad2], fixtures: [fixture, f2], rejected: [rejected, r2, r3] };
  const one = run({ ...lists, admission }), two = run({ ...Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, [...v].reverse()])), admission });
  const sorted = (xs) => xs.length > 1 && xs.every((x, i) => i === 0 || xs[i - 1].id <= x.id);
  check("several of each are listed by id, whatever the input order", sorted(one.repair_patterns) && sorted(one.regression_fixtures) && sorted(one.rejected_solutions) && JSON.stringify(one) === JSON.stringify(two), one);
  check("an unresolved item names its id, or null when the id is not text", one.unresolved.some((u) => u.id === pattern.id) && one.unresolved.some((u) => u.id === null) && one.unresolved.map((u) => u.id).join() === [r3.id, null, pattern.id].join(), one.unresolved);
  const solo = new RootCauseLedger(), h = solo.propose({ at: at(), actor: "dev-c", fingerprint: FP, statement: "rejects path reads a stale cache", suspects: [] }).hypothesis.id;
  solo.beginTest({ at: at(), actor: "dev-c", hypothesis: h }); solo.confirm({ at: at(), actor: "lead-d", hypothesis: h, evidence });
  const sp = deriveCandidate({ entries: solo.entries(), links: [h], changes: { [h]: { repository: REPO, number: 41, head_sha: HEAD, files: [{ path: "worker/lib/cache.js", status: "modified", additions: 2, deletions: 1 }] } }, title: "Stale cache", summary: "Invalidate it." }).candidate;
  check("a single hypothesis is enough to join a pattern", run({ entries: solo.entries(), patterns: [sp] }).repair_patterns.length === 1);
  check("a refusal is not ok", run({ entries: null }).ok === false && run({ fingerprint: null }).ok === false);
  check("a fixture verdict is never inherited or read from nothing", run({ verdicts: null }).regression_fixtures[0].verdict === "not_run" && run({ verdicts: Object.create({ [fixture.id]: "reproduced" }) }).regression_fixtures[0].verdict === "not_run");
}
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/failure-intelligence.md"), "utf8");
  check("the doc names every gap and unresolved reason", [...GAPS, ...UNRESOLVED, ...STANDINGS].every((x) => doc.includes("`" + x + "`")), [...GAPS, ...UNRESOLVED].filter((x) => !doc.includes("`" + x + "`")));
}
console.log(`\n${pass}/${pass + fail} intel-failure-dossier checks passed`);
process.exit(fail ? 1 : 0);
