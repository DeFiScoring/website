/* Root-cause ledger (INT-038, #1106): positive, negative and adversarial
 * cases on synthetic INT-007 artifacts and synthetic pull-request reviews.
 *
 * Acceptance: unverified hypotheses cannot be marked confirmed. Tested both
 * through the API (every confirmation rule refuses on its own) and through
 * the stored ledger (a re-hashed forged `confirm` does not replay).
 *
 * Standalone, offline: node --no-warnings test/intel-root-causes.mjs
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  RootCauseLedger, Observations, buildEvidence, checkConfirmation, reviewStatus, annotateGroups, describe,
  REFUSAL_CODES, STATES,
} from "../tools/intel/lib/root-causes.mjs";
import { artifact, jsonl, beta, alphaPass, REPO, C1, C2, C3 } from "./fixtures/intel-failure-fingerprint/build.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const clone = (x) => structuredClone(x);
const C4 = "4".repeat(40), C5 = "5".repeat(40), C9 = "9".repeat(40);
const HEAD = "a".repeat(40), OLD_HEAD = "b".repeat(40), OFF = "c".repeat(40);
const HISTORY = [C1, C2, C3, C4];          // default branch, oldest first; the repair merges at C3
const T = (m) => `2026-12-19T10:${String(m).padStart(2, "0")}:00Z`;

/* ---------- synthetic observations ---------- */
const betaPass = () => ({ suite: "beta", path: "test/beta.mjs", assertions: [{ name: "accepts", outcome: "passed" }, { name: "rejects", outcome: "passed" }], failures: [] });
const main = (run_id, commit, tests) => jsonl(artifact({ run_id, commit, event: "push", trust: "trusted-default-branch", tests }));
const pr = (run_id, commit, tests) => jsonl(artifact({ run_id, commit, event: "pull_request", trust: "untrusted-pull-request", tests }));

function observe(texts) { const o = new Observations(); for (const t of texts) o.add(t); return o; }
const FAIL_C1 = main("3001", C1, [alphaPass(), beta()]);
const FAIL_C2 = main("3002", C2, [alphaPass(), beta("rejects: expected 3 got 4 after 31ms at 2026-12-19T05:00:00Z (run /actions/runs/3002/job/1)")]);
const FAIL_PR = pr("3003", OFF, [beta()]);
const PASS_C3 = main("3004", C3, [alphaPass(), betaPass()]);
const PASS_C4 = main("3005", C4, [betaPass()]);
const GOOD = [FAIL_C1, FAIL_C2, FAIL_PR, PASS_C3, PASS_C4];
const obs = observe(GOOD);
const FP = obs.catalogue.groups().find((g) => g.suite === "beta").fingerprint;
const OTHER_FP = createHash("sha256").update("other").digest("hex");

const REPAIR = () => ({
  repository: REPO, number: 41, author: "dev-a", merged: true, head_sha: HEAD, merge_commit: C3,
  reviews: [
    { reviewer: "rev-b", state: "COMMENTED", commit_id: OLD_HEAD, submitted_at: T(1) },
    { reviewer: "rev-b", state: "APPROVED", commit_id: HEAD, submitted_at: T(2) },
  ],
});
const evidence = (o = obs, repair = REPAIR(), history = HISTORY, fp = FP) => buildEvidence({ observations: o, fingerprint: fp, history, repair });

let minute = 0;
const at = () => new Date(Date.parse(T(0)) + ++minute * 60_000).toISOString().replace(".000Z", "Z");
function underTest(ledger = new RootCauseLedger(), proposer = "dev-c") {
  const p = ledger.propose({ at: at(), actor: proposer, fingerprint: FP, statement: `fixture ${minute}: rejects path reads a stale cache`, suspects: [{ path: "worker/lib/cache.js", line: 12 }] });
  const b = ledger.beginTest({ at: at(), actor: proposer, hypothesis: p.hypothesis.id });
  return { ledger, id: p.hypothesis.id, p, b };
}
function confirmWith(ev, actor = "lead-d") {
  const { ledger, id } = underTest();
  return { ledger, id, r: ledger.confirm({ at: at(), actor, hypothesis: id, evidence: ev }) };
}
const codesOf = (ev, actor) => { const { r } = confirmWith(ev, actor); return r.ok ? [] : (r.codes || [r.code]); };

/* ---------- observations ---------- */
check("observations: the beta failure groups across main runs at C1, C2 and the PR run", obs.catalogue.group(FP).count === 3, obs.catalogue.group(FP));
check("observations: passes of the beta 'rejects' assertion recorded at C3 and C4",
  obs.passesFor("assertion", obs.catalogue.group(FP).basis.assertion_key).map((p) => p.commit).sort().join() === [C3, C4].join());
{
  const again = new Observations();
  again.add(PASS_C3); const r2 = again.add(PASS_C3);
  check("observations: re-adding an artifact adds no pass", r2.passes === 0 && again.passes.size === new Set([...again.passes.keys()]).size, r2);
  const bad = again.add(PASS_C3.replace('"status":"passed"', '"status":"PASSED"'));
  check("observations: an invalid artifact adds nothing", bad.ok === false && bad.passes === undefined, bad);
}

/* ---------- lifecycle and the happy path ---------- */
{
  const l = new RootCauseLedger();
  const p = l.propose({ at: at(), actor: "dev-c", fingerprint: FP, statement: "rejects path reads a stale cache", suspects: [{ path: "worker/lib/cache.js", line: 12 }] });
  check("propose: applied, state proposed, rch_ id", p.ok && p.hypothesis.state === "proposed" && /^rch_[0-9a-f]{24}$/.test(p.hypothesis.id), p);
  check("propose: INT-034 suspects recorded as unresolved, never evidence",
    p.hypothesis.suspects.length === 1 && p.hypothesis.suspects[0].status === "unresolved" && p.hypothesis.suspects[0].source === "INT-034");
  const dup = l.propose({ at: at(), actor: "dev-e", fingerprint: FP, statement: "  Rejects path reads a STALE cache ", suspects: [] });
  check("propose: an open duplicate (same fingerprint, same statement) is refused and logged", !dup.ok && dup.logged && dup.codes.join() === "duplicate_hypothesis", dup);
  const competing = l.propose({ at: at(), actor: "dev-e", fingerprint: FP, statement: "rejects path races the queue", suspects: [] });
  check("propose: a competing hypothesis for the same fingerprint is allowed", competing.ok, competing);

  const early = l.confirm({ at: at(), actor: "lead-d", hypothesis: p.hypothesis.id, evidence: evidence() });
  check("confirm: refused from `proposed` (testing has not begun), and logged", !early.ok && early.logged && early.codes.includes("state_not_allowed") && l.get(p.hypothesis.id).state === "proposed", early);

  const b = l.beginTest({ at: at(), actor: "dev-c", hypothesis: p.hypothesis.id });
  check("begin_test: proposed → under_test", b.ok && b.hypothesis.state === "under_test", b);
  const c = l.confirm({ at: at(), actor: "lead-d", hypothesis: p.hypothesis.id, evidence: evidence() });
  check("confirm: every rule met → confirmed", c.ok && c.hypothesis.state === "confirmed", c);
  const conf = c.hypothesis.confirmation || {};
  check("confirm: binds the reviewed repair (PR, merge commit, independent approver)",
    conf.repair && conf.repair.number === 41 && conf.repair.merge_commit === C3 && conf.repair.approvers.join() === "rev-b", conf);
  check("confirm: binds reproduction before the fix (trusted C1, C2) and verification after (C3, C4)",
    conf.reproduced_at?.join() === [C1, C2].join() && conf.verified_at?.join() === [C3, C4].join(), conf);
  check("confirm: evidence digest and entry hash recorded", /^[0-9a-f]{64}$/.test(conf.evidence_digest) && conf.hash === c.entry.hash, conf);
  check("confirmedFor: lists the confirmed cause only, not the competing hypothesis",
    l.confirmedFor(FP).map((h) => h.id).join() === p.hypothesis.id, l.confirmedFor(FP));
  check("confirmationEntry: returns the stored evidence bundle", l.confirmationEntry(p.hypothesis.id)?.body.evidence.repair.number === 41);
  check("refused attempts counted on the hypothesis", l.get(p.hypothesis.id).refusals === 1, l.get(p.hypothesis.id));
  const again = l.confirm({ at: at(), actor: "lead-d", hypothesis: p.hypothesis.id, evidence: evidence() });
  check("confirm: a confirmed hypothesis cannot be confirmed again", !again.ok && again.codes.includes("state_not_allowed"), again);

  // Group annotation.
  const groups = annotateGroups(obs.catalogue.groups(), l);
  const g = groups.find((x) => x.fingerprint === FP);
  check("annotateGroups: the fingerprint group carries its confirmed cause", Array.isArray(g.root_cause) && g.root_cause.length === 1 && g.root_cause[0].hypothesis === p.hypothesis.id, g.root_cause);
  check("annotateGroups: other groups keep root_cause null", groups.filter((x) => x.fingerprint !== FP).every((x) => x.root_cause === null));

  // Reopen on recurrence.
  const recurred = observe([...GOOD, main("3006", C5, [beta()])]);
  const occ = buildEvidence({ observations: recurred, fingerprint: FP, history: [...HISTORY, C5], repair: REPAIR() }).occurrences;
  const noRecur = l.reopen({ at: at(), actor: "ops-f", hypothesis: p.hypothesis.id, history: [...HISTORY, C5], occurrences: occ.filter((o) => o.commit !== C5) });
  check("reopen: refused without a recurrence at or after the merge", !noRecur.ok && noRecur.codes.join() === "recurrence_missing", noRecur);
  const rewritten = l.reopen({ at: at(), actor: "ops-f", hypothesis: p.hypothesis.id, history: [C1, C9, C3, C4, C5], occurrences: occ });
  check("reopen: refused when the history does not extend the confirmed one", !rewritten.ok && rewritten.codes.join() === "history_rewritten", rewritten);
  const ro = l.reopen({ at: at(), actor: "ops-f", hypothesis: p.hypothesis.id, history: [...HISTORY, C5], occurrences: occ });
  check("reopen: a recurrence after the repair returns the cause to under_test", ro.ok && ro.hypothesis.state === "under_test" && ro.hypothesis.confirmation === null, ro);
  check("reopen: no longer listed as confirmed; group root_cause back to null",
    l.confirmedFor(FP).length === 0 && annotateGroups(obs.catalogue.groups(), l).find((x) => x.fingerprint === FP).root_cause === null);
  const reconfirm = l.confirm({ at: at(), actor: "lead-d", hypothesis: p.hypothesis.id, evidence: buildEvidence({ observations: recurred, fingerprint: FP, history: [...HISTORY, C5], repair: REPAIR() }) });
  check("reopen: the old repair cannot re-confirm it (recurred_after_repair)", !reconfirm.ok && reconfirm.codes.includes("recurred_after_repair"), reconfirm);
  const old = l.confirm({ at: at(), actor: "lead-d", hypothesis: p.hypothesis.id, evidence: evidence() });
  check("reopen: the bundle from before the recurrence is refused", !old.ok && old.codes.join() === "history_rewritten,recurrence_omitted", old);
  const hidden = l.confirm({ at: at(), actor: "lead-d", hypothesis: p.hypothesis.id, evidence: { ...evidence(), history: [...HISTORY, C5] } });
  check("reopen: the new history without the recurrence is refused", !hidden.ok && hidden.codes.join() === "recurrence_omitted", hidden);
  {
    const twin = RootCauseLedger.load(l.entries()).ledger;
    const q = twin.propose({ at: at(), actor: "dev-c", fingerprint: FP, statement: "the same failure under a new name", suspects: [] }).hypothesis.id;
    twin.beginTest({ at: at(), actor: "dev-c", hypothesis: q });
    const r = twin.confirm({ at: at(), actor: "lead-d", hypothesis: q, evidence: evidence() });
    check("reopen: a new hypothesis for the failure cannot leave the recurrence out either", !r.ok && r.codes.includes("recurrence_omitted"), r);
  }

  // Round trip.
  const entries = l.entries();
  const loaded = RootCauseLedger.load(entries);
  check("load: the ledger replays with the same hypotheses", loaded.ok && JSON.stringify(loaded.ledger.hypotheses()) === JSON.stringify(l.hypotheses()), loaded.errors);
  check("verify: ok", RootCauseLedger.verify(entries).ok);
  globalThis.ENTRIES = entries;
  globalThis.HID = p.hypothesis.id;
}

/* ---------- every confirmation rule refuses on its own ---------- */
{
  // A recurrence that a refused confirmation showed the ledger cannot be left out of the next one.
  const recur = observe([...GOOD, main("3104", C4, [beta()])]), { ledger: l, id } = underTest();
  const first = l.confirm({ at: at(), actor: "lead-d", hypothesis: id, evidence: evidence(recur) });
  const second = l.confirm({ at: at(), actor: "lead-d", hypothesis: id, evidence: evidence() });
  check("a recurrence refused once cannot be dropped from the next request", first.codes?.join() === "recurred_after_repair" && !second.ok && second.codes.includes("recurrence_omitted"), [first, second]);
  check("the ledger replays with that refusal", RootCauseLedger.verify(l.entries()).ok);
  const { ledger: m, id: mid } = underTest();
  m.confirm({ at: at(), actor: "lead-d", hypothesis: mid, evidence: evidence(observe([...GOOD, pr("3105", C4, [beta()])])) });
  const after = m.confirm({ at: at(), actor: "lead-d", hypothesis: mid, evidence: evidence() });
  check("a failure on an untrusted run does not block later confirmations", after.ok, after);
}
{
  // A ledger written before rc/2: each entry is judged by the rules of its time.
  const old = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/intel/root-cause-ledger-rc1.json"), "utf8"));
  for (const [name, entries] of Object.entries(old.ledgers)) {
    const l = RootCauseLedger.load(entries);
    check(`an rc/1 ledger still loads (${name})`, l.ok, l.errors);
    if (!l.ok) continue;
    const h = l.ledger.hypotheses().find((x) => x.state === "confirmed");
    check(`… and its confirmation says which rules it met (${name})`, h.confirmation.rules === "rc/1", h);
    const p = l.ledger.propose({ at: "2026-12-20T10:00:00Z", actor: "dev-c", fingerprint: h.fingerprint, statement: "a later cause", suspects: [] });
    check(`… and is continued under the current rules (${name})`, p.entry.v === 4 && RootCauseLedger.verify(l.ledger.entries()).ok, p);
    const back = [...l.ledger.entries(), { ...p.entry, v: 1, seq: p.entry.seq + 1, prev: p.entry.hash }];
    check(`… never going back to the older ones (${name})`, RootCauseLedger.verify(back).errors[0]?.code === "entry_malformed");
  }
}
const cases = [
  ["repair not merged", () => { const r = REPAIR(); r.merged = false; r.merge_commit = null; return evidence(obs, r); }, ["repair_not_merged"]],
  ["closed unmerged, still carrying a test-merge commit", () => evidence(obs, { ...REPAIR(), merged: false }), ["repair_not_merged"]],
  ["merge commit not on the history", () => evidence(obs, { ...REPAIR(), merge_commit: C9 }), ["repair_merge_not_in_history"]],
  ["no review at all", () => evidence(obs, { ...REPAIR(), reviews: [] }), ["repair_unreviewed"]],
  ["comments only", () => evidence(obs, { ...REPAIR(), reviews: [{ reviewer: "rev-b", state: "COMMENTED", commit_id: HEAD, submitted_at: T(2) }] }), ["repair_unreviewed"]],
  ["approved only by its author", () => evidence(obs, { ...REPAIR(), reviews: [{ reviewer: "Dev-A", state: "APPROVED", commit_id: HEAD, submitted_at: T(2) }] }), ["repair_self_approved"]],
  ["approved only by its author's app account", () => evidence(obs, { ...REPAIR(), author: "octo[bot]", reviews: [{ reviewer: "octo", state: "APPROVED", commit_id: HEAD, submitted_at: T(2) }] }), ["repair_self_approved"]],
  ["approved only by the person behind the app", () => evidence(obs, { ...REPAIR(), author: "octo", reviews: [{ reviewer: "Octo[bot]", state: "APPROVED", commit_id: HEAD, submitted_at: T(2) }] }), ["repair_self_approved"]],
  ["approval on an earlier head", () => evidence(obs, { ...REPAIR(), reviews: [{ reviewer: "rev-b", state: "APPROVED", commit_id: OLD_HEAD, submitted_at: T(2) }] }), ["repair_review_stale"]],
  ["another reviewer's latest review requests changes", () => evidence(obs, { ...REPAIR(), reviews: [...REPAIR().reviews, { reviewer: "rev-g", state: "CHANGES_REQUESTED", commit_id: HEAD, submitted_at: T(3) }] }), ["repair_changes_requested"]],
  ["approval later dismissed", () => evidence(obs, { ...REPAIR(), reviews: [...REPAIR().reviews, { reviewer: "rev-b", state: "DISMISSED", commit_id: HEAD, submitted_at: T(4) }] }), ["repair_unreviewed"]],
  ["passing-only claim: no failure before the fix", () => evidence(observe([PASS_C3, PASS_C4, FAIL_C1]), REPAIR(), [C1, C2, C3, C4].slice(1)), ["reproduction_missing", "occurrence_outside_history"]],
  ["reproduced only on an untrusted PR run", () => evidence(observe([FAIL_PR, pr("3101", C1, [beta()]), PASS_C3, PASS_C4])), ["reproduction_untrusted_only"]],
  ["failure seen only off the history", () => evidence(observe([main("3102", OFF, [beta()]), PASS_C3, PASS_C4])), ["reproduction_missing", "occurrence_outside_history"]],
  ["a trusted failure on a commit newer than the history given", () => evidence(observe([...GOOD, main("3103", C5, [beta()])])), ["occurrence_outside_history"]],
  ["no pass after the fix", () => evidence(observe([FAIL_C1, FAIL_C2])), ["verification_missing"]],
  ["post-fix pass only on an untrusted PR run", () => evidence(observe([FAIL_C1, pr("3103", C3, [betaPass()])])), ["verification_missing"]],
  ["post-fix pass before the merge commit only", () => evidence(observe([FAIL_C1, main("3104", C2, [betaPass()])])), ["verification_missing"]],
  ["recurrence after the fix", () => evidence(observe([...GOOD, main("3105", C4, [beta()])])), ["recurred_after_repair"]],
];
for (const [name, mk, want] of cases) {
  const got = codesOf(mk());
  check(`confirm refused: ${name} → ${want.join(",")}`, got.join() === want.join(), got);
}
{
  const latest = evidence(obs, { ...REPAIR(), reviews: [
    { reviewer: "rev-b", state: "CHANGES_REQUESTED", commit_id: OLD_HEAD, submitted_at: T(1) },
    { reviewer: "rev-b", state: "APPROVED", commit_id: HEAD, submitted_at: T(2) },
    { reviewer: "rev-b", state: "COMMENTED", commit_id: HEAD, submitted_at: T(3) }] });
  const later = evidence(obs, { ...REPAIR(), reviews: [{ reviewer: "rev-b", state: "APPROVED", commit_id: HEAD, submitted_at: "2099-01-01T00:00:00Z" }] });
  check("review: an approval submitted after the confirmation does not count", codesOf(later).join() === "review_after_confirmation", codesOf(later));
  check("review: the latest non-comment review counts (changes requested, then approved, then a comment)", codesOf(latest).length === 0, codesOf(latest));
  // "00Z" sorts after "00.900Z" as text, but it is the earlier instant.
  const sub = (first, second) => ({ ...REPAIR(), reviews: [{ reviewer: "rev-b", state: first, commit_id: HEAD, submitted_at: "2026-12-19T09:00:00Z" }, { reviewer: "rev-b", state: second, commit_id: HEAD, submitted_at: "2026-12-19T09:00:00.900Z" }] });
  check("review: fractions of a second are compared as time, not as text", reviewStatus(sub("APPROVED", "CHANGES_REQUESTED")).code === "repair_changes_requested" && reviewStatus(sub("CHANGES_REQUESTED", "APPROVED")).ok === true);
  check("review: a review time that does not exist is malformed", reviewStatus({ ...REPAIR(), reviews: [{ ...REPAIR().reviews[1], submitted_at: "2026-02-30T00:00:00Z" }] }).code === "malformed");
  {
    const l = new RootCauseLedger(), mk = (t, n) => l.propose({ at: t, actor: "dev-c", fingerprint: FP, statement: `time ${n}`, suspects: [] });
    check("ledger: time is compared as time: half a second later is accepted, earlier is refused", mk("2026-12-19T09:00:00Z", 1).ok && mk("2026-12-19T09:00:00.500Z", 2).ok && mk("2026-12-19T09:00:00.500Z", 5).ok && mk("2026-12-19T09:00:00Z", 3).code === "time_regressed" && mk("2026-13-01T00:00:00Z", 4).code === "malformed");
  }
  for (const [what, over] of [["reviewer", { reviewer: "not a login!" }], ["state", { state: "MAYBE" }], ["commit", { commit_id: "abc" }], ["time as a number", { submitted_at: 5 }], ["time without a zone", { submitted_at: "2026-12-19 09:00:00" }]])
    check(`review: a malformed ${what} is refused`, reviewStatus({ ...REPAIR(), reviews: [{ ...REPAIR().reviews[1], ...over }] }).code === "malformed");
  const order = evidence(obs, { ...REPAIR(), reviews: [REPAIR().reviews[1], { reviewer: "rev-b", state: "CHANGES_REQUESTED", commit_id: HEAD, submitted_at: T(0) }] });
  check("review: ordered by submitted_at, not by array position", codesOf(order).length === 0, codesOf(order));
}
check("independence: the proposer cannot confirm", codesOf(evidence(), "DEV-C").join() === "confirmer_not_independent", codesOf(evidence(), "DEV-C"));
check("independence: the repair author cannot confirm", codesOf(evidence(), "dev-a").join() === "confirmer_not_independent", codesOf(evidence(), "dev-a"));
check("independence: nor either of them through an app account", codesOf(evidence(), "dev-c[bot]").join() === "confirmer_not_independent" && codesOf(evidence(), "dev-a[bot]").join() === "confirmer_not_independent");
check("independence: the approving reviewer may confirm", codesOf(evidence(), "rev-b").length === 0, codesOf(evidence(), "rev-b"));
{
  const otherFailure = observe([...GOOD, main("3106", C1, [{ suite: "gamma", path: "test/gamma.mjs", assertions: [{ name: "ok", outcome: "failed" }], failures: [{ assertion: 0, kind: "assertion", message: "gamma broke" }] }])]);
  const gfp = otherFailure.catalogue.groups().find((g) => g.suite === "gamma").fingerprint;
  check("evidence for another fingerprint → evidence_fingerprint_mismatch",
    codesOf(evidence(otherFailure, REPAIR(), HISTORY, gfp)).includes("evidence_fingerprint_mismatch"), codesOf(evidence(otherFailure, REPAIR(), HISTORY, gfp)));
  const ev = evidence(); ev.basis = { ...ev.basis, message: ev.basis.message + " (edited)" };
  check("edited basis → evidence_fingerprint_mismatch", codesOf(ev).includes("evidence_fingerprint_mismatch"), codesOf(ev));
  const ev2 = evidence(); ev2.passes.push({ ...ev2.passes[0], record: "asr_" + "f".repeat(24), key: "ak_" + "0".repeat(24) });
  check("a pass of another assertion smuggled in → evidence_inconsistent", codesOf(ev2).includes("evidence_inconsistent"), codesOf(ev2));
  const ev3 = evidence(); ev3.occurrences.push(clone(ev3.occurrences[0]));
  check("a duplicated occurrence → evidence_inconsistent", codesOf(ev3).includes("evidence_inconsistent"), codesOf(ev3));
  const ev4 = evidence(); ev4.repair.repository = "example/other-fixture";
  check("repair from another repository → repair_repository_mismatch", codesOf(ev4).includes("repair_repository_mismatch"), codesOf(ev4));
  const ev5 = evidence(); ev5.passes = ev5.passes.map((p) => ({ ...p, source_trust: "trusted-default-branch", commit: OFF }));
  check("forged post-fix passes off the history do not verify", codesOf(ev5).includes("verification_missing"), codesOf(ev5));
}
{
  // Combined failures are all reported.
  const ev = evidence(observe([FAIL_PR]), { ...REPAIR(), reviews: [] });
  const got = codesOf(ev, "dev-a");
  check("several broken rules are all reported", ["repair_unreviewed", "reproduction_missing", "verification_missing", "confirmer_not_independent"].every((c) => got.includes(c)), got);
  check("every reported code is a documented refusal code", got.every((c) => REFUSAL_CODES.includes(c)), got);
}

/* ---------- malformed or unsafe requests are rejected, not logged ---------- */
{
  const { ledger, id } = underTest();
  const n = ledger.entries().length;
  const ev = evidence(); ev.suspects = [{ path: "worker/lib/cache.js", line: 12 }];
  const r1 = ledger.confirm({ at: at(), actor: "lead-d", hypothesis: id, evidence: ev });
  check("confirm: an extra field in the bundle (e.g. INT-034 suspects) is rejected", !r1.ok && r1.logged === false && r1.code === "unknown_field", r1);
  const r2 = ledger.confirm({ at: "yesterday", actor: "lead-d", hypothesis: id, evidence: evidence() });
  check("bad time rejected", !r2.ok && r2.code === "malformed", r2);
  const r3 = ledger.confirm({ at: "2026-01-01T00:00:00Z", actor: "lead-d", hypothesis: id, evidence: evidence() });
  check("time going backwards rejected", !r3.ok && r3.code === "time_regressed", r3);
  const r4 = ledger.confirm({ at: at(), actor: "lead d; drop", hypothesis: id, evidence: evidence() });
  check("bad actor rejected", !r4.ok && r4.code === "malformed", r4);
  const tok = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const r5 = ledger.propose({ at: at(), actor: "dev-c", fingerprint: FP, statement: `token ${tok} leaked`, suspects: [] });
  check("credential-shaped statement rejected", !r5.ok && r5.code === "statement_unsanitized", r5);
  const r6 = ledger.refute({ at: at(), actor: "dev-c", hypothesis: id, reason: `see ${tok}` });
  check("credential-shaped refutation reason rejected", !r6.ok && r6.code === "statement_unsanitized", r6);
  const r7 = ledger.propose({ at: at(), actor: "dev-c", fingerprint: FP, statement: "x", suspects: [{ path: "../etc/passwd", line: null }] });
  check("suspect path escaping the repository rejected", !r7.ok && r7.code === "malformed", r7);
  const r8 = ledger.confirm({ at: at(), actor: "lead-d", hypothesis: id, evidence: { ...evidence(), rules: "rc/0" } });
  check("bundle for another rules version rejected", !r8.ok && r8.code === "malformed", r8);
  check("none of the rejected requests was appended", ledger.entries().length === n, ledger.entries().length - n);
  check("the token never reaches the ledger", !JSON.stringify(ledger.entries()).includes(tok));
  const r9 = ledger.confirm({ at: at(), actor: "lead-d", hypothesis: "rch_" + "0".repeat(24), evidence: evidence() });
  check("an unknown hypothesis is refused and logged", !r9.ok && r9.logged && r9.codes.join() === "unknown_hypothesis", r9);
}

/* ---------- withdraw and refute ---------- */
{
  const { ledger, id } = underTest();
  const w1 = ledger.withdraw({ at: at(), actor: "lead-d", hypothesis: id });
  check("withdraw: only the proposer", !w1.ok && w1.codes.join() === "not_proposer", w1);
  const w2 = ledger.withdraw({ at: at(), actor: "dev-c", hypothesis: id });
  check("withdraw: by the proposer → withdrawn", w2.ok && w2.hypothesis.state === "withdrawn", w2);
  const c = ledger.confirm({ at: at(), actor: "lead-d", hypothesis: id, evidence: evidence() });
  check("a withdrawn hypothesis cannot be confirmed", !c.ok && c.codes.includes("state_not_allowed"), c);
  const re = ledger.propose({ at: at(), actor: "dev-c", fingerprint: FP, statement: ledger.get(id).statement, suspects: [] });
  check("a withdrawn statement may be proposed again (new id)", re.ok && re.hypothesis.id !== id, re);
}
{
  const { ledger, id } = underTest();
  const r = ledger.refute({ at: at(), actor: "lead-d", hypothesis: id, reason: "the cache was cold in every failing run" });
  check("refute → refuted", r.ok && r.hypothesis.state === "refuted", r);
  const c = ledger.confirm({ at: at(), actor: "lead-d", hypothesis: id, evidence: evidence() });
  check("a refuted hypothesis cannot be confirmed", !c.ok && c.codes.includes("state_not_allowed"), c);
  check("states are the documented five", STATES.join() === "proposed,under_test,confirmed,refuted,withdrawn");
}

/* ---------- the stored ledger: tampering and forged confirmation ---------- */
{
  const E = globalThis.ENTRIES;
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
  const rehash = (e) => { const { hash, ...rest } = e; return { ...e, hash: sha(canon(rest)) }; };
  const rechain = (entries) => { let prev = "0".repeat(64); return entries.map((e) => { const x = rehash({ ...e, prev }); prev = x.hash; return x; }); };
  const errOf = (entries) => RootCauseLedger.verify(entries).errors[0]?.code;

  const t1 = clone(E); t1[0].body.statement = "edited";
  check("tamper: an edited entry → hash_mismatch", errOf(t1) === "hash_mismatch", RootCauseLedger.verify(t1));
  const t2 = clone(E); t2.splice(2, 1);
  check("tamper: a removed entry → seq_gap", errOf(t2) === "seq_gap", RootCauseLedger.verify(t2));
  const t3 = clone(E); t3.splice(2, 1); t3.forEach((e, i) => { e.seq = i + 1; });
  check("tamper: removed and renumbered → prev_mismatch", errOf(t3) === "prev_mismatch", RootCauseLedger.verify(t3));
  const t4 = clone(E); t4[1].extra = true;
  check("tamper: an extra field → entry_malformed", errOf(t4) === "entry_malformed");

  // Forge: turn the refused early confirm (from `proposed`) into a confirm, re-hash the whole chain.
  const i = E.findIndex((e) => e.type === "refused" && e.body.attempted === "confirm");
  const f1 = clone(E); f1[i] = { ...f1[i], type: "confirm", body: f1[i].body.request };
  check("forgery: a refused confirm rewritten as `confirm` and re-hashed does not replay", errOf(rechain(f1)) === "replay_mismatch", RootCauseLedger.verify(rechain(f1)));

  // Forge: a fresh hypothesis, under test, confirmed with evidence that fails reproduction; chain fully re-hashed.
  const { ledger, id } = underTest();
  const bad = evidence(observe([FAIL_PR, PASS_C3, PASS_C4]));   // reproduced only on an untrusted PR run
  const forged = [...ledger.entries(), { v: 4, seq: 3, prev: ledger.head(), at: at(), actor: "lead-d", type: "confirm", hypothesis: id, body: { evidence: bad }, hash: "" }];
  check("forgery: an unverified hypothesis written as confirmed with a valid chain does not load", RootCauseLedger.load(rechain(forged)).ok === false && errOf(rechain(forged)) === "replay_mismatch", RootCauseLedger.verify(rechain(forged)));

  // Forge: a refused entry whose codes were edited.
  const f3 = clone(E); f3[i].body.codes = ["duplicate_hypothesis"];
  check("forgery: edited refusal codes do not replay", errOf(rechain(f3)) === "replay_mismatch", RootCauseLedger.verify(rechain(f3)));
  // Forge: the proposer confirms their own hypothesis.
  const g = underTest();
  const self = [...g.ledger.entries(), { v: 4, seq: 3, prev: g.ledger.head(), at: at(), actor: "dev-c", type: "confirm", hypothesis: g.id, body: { evidence: evidence() }, hash: "" }];
  check("forgery: a self-confirmation written into the ledger does not replay", errOf(rechain(self)) === "replay_mismatch", RootCauseLedger.verify(rechain(self)));
  {
    // A confirmation written under rc/2, when only case was ignored, still replays as what it was.
    const { ledger, id } = underTest();
    ledger.confirm({ at: at(), actor: "lead-d", hypothesis: id, evidence: evidence() });
    const old = rechain(ledger.entries().map((e) => ({ ...clone(e), v: 2, ...(e.type === "confirm" ? { actor: "dev-c[bot]", body: { evidence: { ...clone(e.body.evidence), rules: "rc/2" } } } : {}) })));
    const oldRes = RootCauseLedger.verify(old);
    check("an rc/2 ledger still loads, judged by rc/2; the same entries as rc/3 do not", oldRes.ok && !RootCauseLedger.verify(rechain(old.map((e) => ({ ...clone(e), v: 3, ...(e.type === "confirm" ? { body: { evidence: { ...clone(e.body.evidence), rules: "rc/3" } } } : {}) })))).ok, oldRes);
  }
  {
    // rc/4: a failure that nobody can tell from another one gets no cause.
    const bare = (message) => ({ ...beta(), assertions: [{ name: "accepts", outcome: "passed" }], failures: [{ assertion: null, kind: "crash", message }] });
    const good = { suite: "beta", path: "test/beta.mjs", assertions: [{ name: "accepts", outcome: "passed" }], failures: [] };
    const story = (message) => {
      const o = observe([main("3201", C1, [bare(message)]), main("3202", C3, [good]), main("3203", C4, [good])]);
      const fp = o.catalogue.groups()[0].fingerprint, l = new RootCauseLedger();
      const h = l.propose({ at: at(), actor: "dev-c", fingerprint: fp, statement: "the suite ran out of memory", suspects: [] }).hypothesis.id;
      l.beginTest({ at: at(), actor: "dev-c", hypothesis: h });
      return { l, r: l.confirm({ at: at(), actor: "lead-d", hypothesis: h, evidence: evidence(o, REPAIR(), HISTORY, fp) }) };
    };
    const named = story("RangeError: heap limit reached");
    check("a suite-level failure that says why it failed can be confirmed", named.r.ok, named.r);
    for (const m of ["exit code 1", "(text withheld: password)"]) check(`failure_not_identified alone refuses "${m}"`, story(m).r.codes?.join() === "failure_not_identified", story(m).r);
    // The same entries as rc/3 wrote them, where the rule did not exist yet.
    const { l } = story("exit code 1"), to3 = (e) => { const x = { ...clone(e), v: 3 }; if (e.type === "refused") { x.type = "confirm"; x.body = { evidence: { ...clone(e.body.request.evidence), rules: "rc/3" } }; } return x; };
    const as3 = rechain(l.entries().map(to3)), res = RootCauseLedger.load(as3);
    check("an rc/3 ledger still loads, and its confirmation says rc/3", res.ok && res.ledger.hypotheses()[0].confirmation.rules === "rc/3", res.errors);
    const key = "sk" + "_live_" + "a1B2".repeat(7);
    const p = new RootCauseLedger().propose({ at: at(), actor: "dev-c", fingerprint: FP, statement: `the key ${key} expired`, suspects: [] });
    check("a new statement that INT-015 would redact is refused and not stored", !p.ok && JSON.stringify(p).includes("statement_unsanitized") && !JSON.stringify(p).includes(key), p);
  }
  // Forge: a malformed request inserted with a valid chain.
  const m = [...g.ledger.entries(), { v: 4, seq: 3, prev: g.ledger.head(), at: "not-a-time", actor: "lead-d", type: "begin_test", hypothesis: g.id, body: {}, hash: "" }];
  check("forgery: a malformed entry with a valid chain → replay_rejected", errOf(rechain(m)) === "replay_rejected", RootCauseLedger.verify(rechain(m)));
  check("verify: a non-array → entry_malformed", RootCauseLedger.verify({}).errors[0].code === "entry_malformed");
  check("diagnostics carry seq and code only", RootCauseLedger.verify(t1).errors.every((e) => Object.keys(e).sort().join() === "code,seq"));
}

/* ---------- determinism ---------- */
{
  const run = () => { minute = 40; const { ledger, id } = underTest(); ledger.confirm({ at: at(), actor: "lead-d", hypothesis: id, evidence: evidence() }); return ledger.entries(); };
  const a = run(), b = run();
  check("determinism: the same requests give byte-identical entries", JSON.stringify(a) === JSON.stringify(b));
  const shuffled = observe([...GOOD].reverse());
  check("determinism: evidence does not depend on ingest order",
    JSON.stringify(evidence(shuffled)) === JSON.stringify(evidence()));
}

/* ---------- reviewStatus (shared with INT-039) ---------- */
check("reviewStatus: good repair ok with its approver", reviewStatus(REPAIR()).ok && reviewStatus(REPAIR()).approvers.join() === "rev-b");
check("reviewStatus: malformed repair", reviewStatus({ ...REPAIR(), reviews: [{ reviewer: "x" }] }).code === "malformed");
check("checkConfirmation is pure (same input, same output)",
  JSON.stringify(checkConfirmation({ fingerprint: FP, proposer: "dev-c" }, evidence(), "lead-d")) === JSON.stringify(checkConfirmation({ fingerprint: FP, proposer: "dev-c" }, evidence(), "lead-d")));

/* ---------- contract and CLI ---------- */
{
  const file = path.join(root, "tools/intel/contracts/root-causes.v1.json");
  check("contract: file matches describe() (regenerate with root-causes-cli.mjs --write-contract)",
    fs.readFileSync(file, "utf8") === JSON.stringify(describe(), null, 2) + "\n");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const good = path.join(dir, "good.json"), bad = path.join(dir, "bad.json");
  fs.writeFileSync(good, JSON.stringify(globalThis.ENTRIES));
  const t = clone(globalThis.ENTRIES); t[0].body.statement = "edited"; fs.writeFileSync(bad, JSON.stringify(t));
  const cli = (f) => spawnSync(process.execPath, [path.join(root, "tools/intel/lib/root-causes-cli.mjs"), "verify", f], { encoding: "utf8" });
  const g = cli(good), b = cli(bad);
  check("cli: a good ledger exits 0 and lists the hypotheses", g.status === 0 && JSON.parse(g.stdout).hypotheses.some((h) => h.id === globalThis.HID), g.stderr);
  check("cli: a tampered ledger exits 1 with hash_mismatch", b.status === 1 && JSON.parse(b.stdout).errors[0].code === "hash_mismatch", b.stdout);
  fs.rmSync(dir, { recursive: true, force: true });
}

suiteResult(passed, failed);
