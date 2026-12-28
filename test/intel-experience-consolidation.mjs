/* Qualified experience consolidation (INT-070, #1138).
 *   node --import ./test/lib/net-guard.mjs test/intel-experience-consolidation.mjs
 * Offline; synthetic lessons only.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LESSON_SCHEMA, GENERATION_SCHEMA, KINDS, POLARITIES, EXCLUSION_REASONS, REFUSALS,
  validateLesson, makeLesson, build, verifyGeneration, serve, pathsOverlap, digestOf, lessonId, canonicalJson,
} from "../tools/intel/experience/consolidate.mjs";
import { lessonInputs, lessonObservation, gapKnowledge, trainingSet, TRAINING_REFUSALS, TRAINING_EXCLUSIONS } from "../tools/intel/experience/knowledge-adapter.mjs";
import { eligibility, newLog, promote, reconcile, current, decide, digestOf as evidenceDigestOf, BASELINE } from "../tools/intel/experience/promotion.mjs";
import * as crosswalk from "../tools/intel/lib/crosswalk.js";
import * as rightsLedger from "../tools/intel/lib/rights.js";
import * as admission from "../tools/intel/lib/admission.mjs";
import { createAuthzAudit, reviewerGate } from "../tools/intel/lib/reviewer-authz.mjs";
import { buildNotice } from "../tools/intel/lib/revocation.mjs";
import { discover } from "../tools/intel/eval/gaps.mjs";
import { sealRegistry } from "../tools/intel/eval/skills.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const AT = "2026-12-19T18:00:00Z";
const P = (sources, by = "synthetic-recorder") => ({ sources, recorded_by: by, recorded_at: "2026-12-19T12:00:00Z" });
const S = (paths, from = "2026-12-01T00:00:00Z", until) => (until ? { paths, valid_from: from, valid_until: until } : { paths, valid_from: from });

// Synthetic lessons modelled on this repository's own history (no production data).
const L = {
  inclusive: makeLesson({ kind: "guidance", claim: { subject: "freshness.stale_after boundary", polarity: "do", statement: "A value aged exactly stale_after is fresh (inclusive budget)." }, scope: S(["worker/lib/freshness.js"]), provenance: P(["#759", "commit:ebde3183"]) }),
  exclusive: makeLesson({ kind: "guidance", claim: { subject: "freshness.stale_after boundary", polarity: "avoid", statement: "Do not make the stale_after boundary inclusive." }, scope: S(["worker/lib/"]), provenance: P(["synthetic:older-review"]) }),
  withhold: makeLesson({ kind: "rejected_solution", claim: { subject: "freshness.withhold_after boundary", polarity: "avoid", statement: "Do not make withhold_after inclusive; release-candidates reports 8 #362 findings." }, scope: S(["worker/lib/freshness.js"]), provenance: P(["rs1:freshness-withhold", "#362"]) }),
  versioned: makeLesson({ kind: "repair_pattern", claim: { subject: "boundary tables", polarity: "do", statement: "Add a new boundary-table version; never edit a frozen one." }, scope: S(["test/fixtures/score-boundaries.json"]), provenance: P(["#592"]) }),
  versioned2: makeLesson({ kind: "guidance", claim: { subject: "boundary tables", polarity: "do", statement: "Bump FRESHNESS_REGISTRY_VERSION with any boundary change." }, scope: S(["test/fixtures/"]), provenance: P(["#759"]) }),
};
L.dependent = makeLesson({ kind: "guidance", claim: { subject: "freshness fixtures", polarity: "do", statement: "Fixture budgets follow the inclusive boundary." }, scope: S(["test/fixtures/freshness.json"]), depends_on: [L.inclusive.id], provenance: P(["#759"]) });
L.dependent2 = makeLesson({ kind: "guidance", claim: { subject: "freshness docs", polarity: "do", statement: "Docs describe the inclusive budget." }, scope: S(["docs/data-contracts/freshness.md"]), depends_on: [L.dependent.id], provenance: P(["#759"]) });
const ALL = Object.values(L);
const admit = (l, o = {}) => ({
  contract: "intel.admission-state.v1", item_id: "adm_" + "0".repeat(32), id: l.id, kind: "lesson", digest: l.digest, data_class: "knowledge-candidate", state: "admitted",
  submitter: "synthetic-submitter", reviewer: "synthetic-reviewer", decided_at: "2026-12-19T13:00:00Z", evidence: [{ kind: "review", digest: "sha256:" + "e".repeat(64) }], audit_seq: 4, audit_hash: "a".repeat(64), ...o });
const ADM = ALL.map((l) => admit(l));
const granted = () => "granted";
const base = (o = {}) => build({ lessons: ALL, admissions: ADM, rights: granted, built_at: AT, built_by: "synthetic-builder", ...o });

/* ---------- contract and docs ---------- */
{
  const c = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/experience-consolidation.v1.json"), "utf8"));
  check("contract enums equal the module's", c.lesson_schema === LESSON_SCHEMA && c.generation_schema === GENERATION_SCHEMA &&
    canonicalJson(c.kinds) === canonicalJson(KINDS) && canonicalJson(c.polarities) === canonicalJson(POLARITIES) &&
    canonicalJson(c.exclusion_reasons) === canonicalJson(EXCLUSION_REASONS) && canonicalJson(c.refusals) === canonicalJson(REFUSALS), c);
  check("consumed interfaces record landing status", c.consumes.length >= 5 && c.consumes.every((x) => x.status === "landed"));
  const doc = fs.readFileSync(path.join(root, "docs/intel/experience-consolidation.md"), "utf8");
  check("docs name every exclusion reason and refusal", [...EXCLUSION_REASONS, ...REFUSALS].every((r) => doc.includes("`" + r + "`")));
}

/* ---------- lesson validation ---------- */
{
  check("every synthetic lesson is valid", ALL.every((l) => validateLesson(l).length === 0), ALL.map(validateLesson));
  const rej = (name, fn, re) => { const l = clone(L.inclusive); fn(l); l.id = lessonId(l); l.digest = digestOf(l); const p = validateLesson(l); check("rejects " + name, p.some((x) => re.test(x)), p); };
  rej("an unknown kind", (l) => { l.kind = "opinion"; }, /kind/);
  rej("an unknown polarity", (l) => { l.claim.polarity = "maybe"; }, /claim/);
  rej("a rejected solution with polarity do", (l) => { l.kind = "rejected_solution"; }, /always avoid/);
  rej("a scope without paths", (l) => { l.scope.paths = []; }, /scope/);
  rej("a traversal path", (l) => { l.scope.paths = ["../x"]; }, /scope/);
  rej("valid_until before valid_from", (l) => { l.scope.valid_until = "2026-01-01T00:00:00Z"; }, /scope/);
  rej("no sources", (l) => { l.provenance.sources = []; }, /provenance/);
  rej("an unknown field", (l) => { l.approved = true; }, /unknown field approved/);
  { const l = clone(L.inclusive); l.claim.statement = "edited"; check("rejects an edit without recomputing id and digest", validateLesson(l).some((x) => /id: does not match/.test(x))); }
  { const l = clone(L.inclusive); l.provenance.sources = ["changed"]; l.id = lessonId(l); check("rejects a stale digest", validateLesson(l).some((x) => /digest/.test(x))); }
  check("validator messages never echo values", !validateLesson({ ...clone(L.inclusive), kind: "SECRETVALUE" }).join(" ").includes("SECRETVALUE"));
}

/* ---------- contradictions stay visible ---------- */
const g1 = base().generation;
{
  check("build succeeds and verifies", g1 && verifyGeneration(g1).length === 0, verifyGeneration(g1));
  const contr = g1.conflicts.filter((c) => c.kind === "contradiction");
  check("opposite polarity on the same subject with overlapping scope is a listed contradiction",
    contr.length === 1 && contr[0].lessons.slice().sort().join() === [L.inclusive.id, L.exclusive.id].sort().join(), g1.conflicts);
  check("both sides are kept and marked contested; neither is dropped or merged",
    g1.lessons.filter((e) => e.status === "contested").map((e) => e.id).sort().join() === [L.inclusive.id, L.exclusive.id].sort().join());
  const sv = serve(g1, { paths: ["worker/lib/freshness.js"], at: AT });
  check("serve(): a contested lesson is never served as guidance or avoid; it is shown with both sides",
    !sv.guidance.some((x) => x.id === L.inclusive.id) && !sv.avoid.some((x) => x.id === L.exclusive.id) &&
    sv.contested.length === 1 && sv.contested[0].sides.length === 2 && sv.contested[0].sides.every((s) => s.sources.length), sv);
  check("serve(): an uncontested avoid lesson is served as avoid", sv.avoid.some((x) => x.id === L.withhold.id));
  const ov = g1.conflicts.filter((c) => c.kind === "overlap");
  check("same polarity, same subject, overlapping scope is listed as overlap and both stay consolidated",
    ov.length === 1 && ov[0].lessons.slice().sort().join() === [L.versioned.id, L.versioned2.id].sort().join() &&
    [L.versioned.id, L.versioned2.id].every((id) => g1.lessons.find((e) => e.id === id).status === "consolidated"));
  const far = makeLesson({ kind: "guidance", claim: { subject: "freshness.stale_after boundary", polarity: "avoid", statement: "Other module." }, scope: S(["worker/handlers/other.js"]), provenance: P(["x"]) });
  const old = makeLesson({ kind: "guidance", claim: { subject: "freshness.stale_after boundary", polarity: "avoid", statement: "Expired era." }, scope: S(["worker/lib/freshness.js"], "2026-01-01T00:00:00Z", "2026-06-01T00:00:00Z"), provenance: P(["x"]) });
  const g = build({ lessons: [L.inclusive, far], admissions: [admit(L.inclusive), admit(far)], rights: granted, built_at: AT }).generation;
  check("no conflict when scopes do not overlap", g.conflicts.length === 0);
  check("pathsOverlap: prefix and glob overlap, siblings do not", pathsOverlap(["worker/lib/"], ["worker/lib/x.js"]) && pathsOverlap(["worker/*"], ["worker/lib/x.js"]) && !pathsOverlap(["worker/lib/a.js"], ["worker/lib/b.js"]) && !pathsOverlap(["worker/li"], ["worker/lib/x.js"]));
  const pairs = [["worker/*.js", "worker/fee.js", true], ["worker/fee*", "worker/fee.js", true], ["worker/*/x.js", "worker/a/x.js", true], ["./worker/fee.js", "worker/fee.js", true], ["worker/**/x.js", "worker/a/b/x.js", true],
    ["worker/f*.js", "worker/*e.js", true], ["worker/fee.{js,mjs}", "worker/fee.js", true], ["worker/fee?.js", "worker/fee1.js", true], ["*", "worker/fee.js", true], ["worker/*/", "worker/a/x.js", true],
    ["worker/*.js", "worker/fee.mjs", false], ["worker/*.js", "test/fee.js", false], ["worker/a*.js", "worker/b*.js", false], ["worker/*.js", "worker/*.mjs", false], ["worker/fee.js", "worker/feexjs", false], ["worker/*/x.js", "worker/a/y.js", false]];
  const wrong = pairs.filter(([a, b, want]) => pathsOverlap([a], [b]) !== want || pathsOverlap([b], [a]) !== want);
  check("pathsOverlap: patterns inside a path, ./ and extensions, both ways round", wrong.length === 0, wrong);
  const glob = makeLesson({ kind: "guidance", claim: { subject: "freshness.stale_after boundary", polarity: "avoid", statement: "Contrary." }, scope: S(["worker/lib/*.js"]), provenance: P(["x"]) });
  const gg = build({ lessons: [L.inclusive, glob], admissions: [admit(L.inclusive), admit(glob)], rights: granted, built_at: AT }).generation;
  check("a contradiction between a file and a *.js scope is contested, not served", gg.conflicts.length === 1 && gg.conflicts[0].kind === "contradiction", gg.conflicts);
  const ge = build({ lessons: [L.inclusive, old], admissions: [admit(L.inclusive), admit(old)], rights: granted, built_at: AT }).generation;
  check("an expired lesson is excluded as expired, not left as a conflict", ge.conflicts.length === 0 && ge.excluded.some((e) => e.id === old.id && e.reason === "expired"));
  const t = clone(g1); t.lessons.find((e) => e.id === L.inclusive.id).status = "consolidated"; t.digest = digestOf(t);
  check("verifyGeneration rejects a generation that hides a contradiction (re-digested)", verifyGeneration(t).some((x) => /contested/.test(x)));
  const t2 = clone(g1); t2.conflicts = t2.conflicts.filter((c) => c.kind !== "contradiction"); t2.digest = digestOf(t2);
  check("verifyGeneration rejects contested lessons without their listed contradiction", verifyGeneration(t2).some((x) => /contested without/.test(x)));
  const cleared = clone(t2);
  cleared.lessons.forEach((e) => { e.status = "consolidated"; });
  cleared.digest = digestOf(cleared);
  check("verifyGeneration independently checks that a real contradiction is listed", verifyGeneration(cleared).some((x) => /conflicts/.test(x)));
  const wrongSubject = clone(g1);
  wrongSubject.conflicts.find((c) => c.kind === "contradiction").subject = "unrelated subject";
  wrongSubject.digest = digestOf(wrongSubject);
  check("verifyGeneration cross-checks the conflict subject against the lessons", verifyGeneration(wrongSubject).some((x) => /conflicts/.test(x)));
  const malformed = { ...g1, lessons: null };
  let problems;
  try { problems = verifyGeneration(malformed); } catch { problems = []; }
  check("verifyGeneration reports malformed generation collections", problems.length > 0);
}

/* ---------- admission, rights, exclusion reasons ---------- */
{
  const reason = (g, l) => g.excluded.find((e) => e.id === l.id)?.reason;
  const g = base({ admissions: ADM.filter((a) => a.id !== L.versioned.id) }).generation;
  check("no admission: excluded as not_admitted", reason(g, L.versioned) === "not_admitted");
  check("an admission for another digest: admission_digest_mismatch", reason(base({ admissions: ADM.map((a) => a.id === L.versioned.id ? admit(L.versioned, { digest: "sha256:" + "0".repeat(64) }) : a) }).generation, L.versioned) === "admission_digest_mismatch");
  check("reviewer equal to the recorder (case-insensitive): reviewer_not_independent", reason(base({ admissions: ADM.map((a) => a.id === L.versioned.id ? admit(L.versioned, { reviewer: " Synthetic-Recorder" }) : a) }).generation, L.versioned) === "reviewer_not_independent");
  check("a pending admission: not_admitted", reason(base({ admissions: ADM.map((a) => a.id === L.versioned.id ? admit(L.versioned, { state: "review" }) : a) }).generation, L.versioned) === "not_admitted");
  check("a revoked admission beside an approved one: revoked", reason(base({ admissions: [...ADM, admit(L.versioned, { state: "revoked" })] }).generation, L.versioned) === "revoked");
  const only = (o) => reason(base({ admissions: ADM.map((a) => a.id === L.versioned.id ? admit(L.versioned, o) : a) }).generation, L.versioned);
  check("only the exact word admitted admits: approved, ADMITTED, APPROVED, superseded and every other INT-025 state do not",
    ["approved", "ADMITTED", "APPROVED", "superseded", "quarantine", "candidate", "review", "rejected", " admitted", null].every((state) => only({ state }) === "not_admitted"));
  check("a record of another kind, or without the INT-025 contract, does not admit a lesson", only({ kind: "repair-pattern" }) === "not_admitted" && only({ contract: undefined }) === "not_admitted" && only({ contract: "intel.admission-state.v2" }) === "not_admitted");
  check("an INT-025 submission (nested subject) is not an admission", (() => {
    const nested = { contract: "intel.admission-state.v1", subject: { kind: "lesson", id: L.versioned.id, digest: L.versioned.digest }, state: "admitted", reviewer: "synthetic-reviewer", submitter: "synthetic-submitter" };
    return reason(base({ admissions: ADM.map((a) => (a.id === L.versioned.id ? nested : a)) }).generation, L.versioned) === "not_admitted"; })());
  check("a revocation is honoured whatever its case, spacing, kind or digest", ["revoked", "REVOKED", " Revoked "].every((state) =>
    reason(base({ admissions: [...ADM, admit(L.versioned, { state, kind: "other", digest: "sha256:" + "0".repeat(64) })] }).generation, L.versioned) === "revoked"));
  check("malformed admission entries are ignored, never fatal", base({ admissions: [null, 7, "x", [], {}, { state: 3 }, ...ADM] }).generation.lessons.length === g1.lessons.length);
  check("an INT-029 notice with missing fields is refused, not half-read (fails closed)", build({ lessons: ALL, admissions: ADM, rights: granted, built_at: AT,
    notice: { schema: "intel.revocation-notice", version: 1, sequence: 1, issued_at: AT, revoked_generations: [], revoked_records: [{ record_id: L.versioned.id, digest: null, reason_code: "superseded" }] } }).refusal === "notice_invalid");
  check("blank reviewer identity is not independent", reason(base({ admissions: ADM.map((a) => a.id === L.versioned.id
    ? admit(L.versioned, { reviewer: "  " }) : a) }).generation, L.versioned) === "reviewer_not_independent");
  check("rights unresolved (default): nothing is included, each excluded as rights_not_granted or for a dependency", (() => { const gg = build({ lessons: ALL, admissions: ADM, built_at: AT }).generation; return gg.lessons.length === 0 && gg.excluded.length === ALL.length && gg.excluded.every((e) => e.reason === "rights_not_granted" || /dependency/.test(e.reason)); })());
  check("rights denied for one lesson: only it (and its dependents) excluded", (() => { const gg = base({ rights: (id) => (id === L.versioned2.id ? "denied" : "granted") }).generation; return reason(gg, L.versioned2) === "rights_not_granted" && gg.lessons.length === ALL.length - 1; })());
  check("rights are asked for use rag at build time", (() => { const calls = []; base({ rights: (id, use, at) => { calls.push([use, at]); return "granted"; } }); return calls.length === ALL.length && calls.every(([u, a]) => u === "rag" && a === AT); })());
  check("a not-yet-valid lesson is excluded", (() => { const f = makeLesson({ kind: "guidance", claim: { subject: "z", polarity: "do", statement: "future" }, scope: S(["worker/z.js"], "2027-01-01T00:00:00Z"), provenance: P(["x"]) }); return reason(build({ lessons: [f], admissions: [admit(f)], rights: granted, built_at: AT }).generation, f) === "not_yet_valid"; })());
  const bad = clone(L.versioned); bad.claim.statement = "tampered";
  check("an invalid lesson is excluded as invalid_lesson and listed", base({ lessons: [...ALL.filter((l) => l !== L.versioned), bad] }).generation.excluded.some((e) => e.reason === "invalid_lesson"));
  check("a duplicate id is listed, not silently merged", base({ lessons: [...ALL, clone(L.versioned)] }).generation.excluded.some((e) => e.id === L.versioned.id && e.reason === "duplicate"));
  check("every input lesson is either included or listed as excluded", (() => { const gg = base({ admissions: ADM.slice(2) }).generation; return gg.lessons.length + gg.excluded.length === ALL.length; })());
}

/* ---------- revocation propagation ---------- */
{
  const notice = (revoked, sequence = 1) => ({ schema: "intel.revocation-notice.v1", sequence, issued_at: AT, revoked });
  const g = base({ notice: notice([L.inclusive.id]), parent: g1, built_at: "2026-12-19T19:00:00Z" }).generation;
  const reason = (l) => g.excluded.find((e) => e.id === l.id)?.reason;
  check("a revoked lesson cannot enter the new generation", !g.lessons.some((e) => e.id === L.inclusive.id) && reason(L.inclusive) === "revoked");
  check("its dependents are excluded transitively (two levels) as revoked_dependency", reason(L.dependent) === "revoked_dependency" && reason(L.dependent2) === "revoked_dependency");
  check("the contradiction disappears only because one side is revoked; the other side is no longer contested",
    g.conflicts.every((c) => c.kind !== "contradiction") && g.lessons.find((e) => e.id === L.exclusive.id).status === "consolidated");
  check("the new generation records the revocation sequence and its parent", g.revocation_sequence === 1 && g.parent === g1.digest && g.generation === 2);
  const src = base({ notice: notice(["rs1:freshness-withhold"]), parent: g1, built_at: "2026-12-19T19:00:00Z" }).generation;
  check("a revoked source revokes the lessons derived from it", src.excluded.some((e) => e.id === L.withhold.id && e.reason === "revoked_source"));
  check("verifyGeneration(old generation, newer notice) reports the revoked lesson and its dependents",
    (() => { const p = verifyGeneration(g1, notice([L.inclusive.id])); return p.filter((x) => /revoked/.test(x)).length === 3; })());
  check("a notice with a lower sequence than the parent's is refused", base({ notice: notice([], 0), parent: g, built_at: "2026-12-19T20:00:00Z" }).refusal === "notice_sequence_regressed");
  check("dropping the notice after a revocation is refused", base({ parent: g, built_at: "2026-12-19T20:00:00Z" }).refusal === "notice_sequence_regressed");
  const next = (parent, updates) => base({ parent, built_at: "2026-12-19T20:00:00Z", ...updates });
  const lifted = next(g, { notice: notice(["rs1:freshness-withhold"], 2) }).generation;
  check("newer notices preserve older revocations and their dependent exclusions",
    lifted.revoked.includes(L.inclusive.id) && lifted.revoked.includes("rs1:freshness-withhold")
      && [L.inclusive, L.dependent, L.dependent2, L.withhold].every((l) => !lifted.lessons.some((e) => e.id === l.id)));
  const sameSequence = next(g, { notice: notice([], 1) }).generation;
  check("reusing a sequence cannot remove a known revocation", sameSequence.revoked.includes(L.inclusive.id)
    && !sameSequence.lessons.some((e) => e.id === L.inclusive.id));
  const zeroSequence = base({ notice: notice([L.inclusive.id], 0) }).generation;
  const withoutNotice = next(zeroSequence, {}).generation;
  check("sequence zero still carries recorded revocations into a child", withoutNotice.revoked.includes(L.inclusive.id)
    && !withoutNotice.lessons.some((e) => e.id === L.inclusive.id));
  const revokedAdmission = base({ admissions: [...ADM, admit(L.inclusive, { state: "revoked" })] }).generation;
  const withoutAdmission = next(revokedAdmission, {}).generation;
  check("replaying approvals cannot restore a previously revoked admission", withoutAdmission.revoked.includes(L.inclusive.id)
    && [L.inclusive, L.dependent, L.dependent2].every((l) => !withoutAdmission.lessons.some((e) => e.id === l.id)));
  const alteredEntry = clone(g1);
  alteredEntry.lessons.find((e) => e.id === L.withhold.id).sources = ["synthetic:unrelated"];
  alteredEntry.digest = digestOf(alteredEntry);
  check("verifyGeneration checks revocation against the lesson's actual sources",
    verifyGeneration(alteredEntry, notice(["rs1:freshness-withhold"])).some((x) => /revoked/.test(x)));
  const alteredDependency = clone(g1);
  alteredDependency.lessons.find((e) => e.id === L.dependent.id).depends_on = [];
  alteredDependency.digest = digestOf(alteredDependency);
  check("verifyGeneration checks transitive revocation against the actual lesson dependencies",
    verifyGeneration(alteredDependency, notice([L.inclusive.id])).filter((x) => /revoked/.test(x)).length === 3);
  check("a malformed notice is refused", base({ notice: { schema: "x" } }).refusal === "notice_invalid");
  check("verifyGeneration reports a malformed notice", verifyGeneration(g1, notice("not-an-array")).some((x) => /notice/.test(x)));
  const forged = clone(g); forged.lessons.push(clone(g1.lessons.find((e) => e.id === L.inclusive.id))); forged.digest = digestOf(forged);
  check("a generation that carries a revoked lesson (even re-digested) fails verification", verifyGeneration(forged).some((x) => /revoked/.test(x)));
  check("building on a tampered parent is refused", base({ parent: { ...clone(g1), built_by: "x" }, built_at: "2026-12-19T19:00:00Z" }).refusal === "parent_invalid");
  check("a parent built after the new build time is refused", base({ parent: g1, built_at: "2026-12-19T10:00:00Z" }).refusal === "parent_after_build");
  check("an invalid build time is refused", base({ built_at: "now" }).refusal === "built_at_invalid");
}

/* ---------- determinism and isolation ---------- */
{
  const a = base().generation, b = base({ lessons: [...ALL].reverse(), admissions: [...ADM].reverse() }).generation;
  check("input order does not change the generation digest", a.digest === b.digest);
  const t = clone(a); t.built_by = "someone-else";
  check("any edit to a generation breaks its digest", verifyGeneration(t).some((x) => /digest/.test(x)));
  let n = 0;
  const evil = { ...clone(L.versioned) };
  Object.defineProperty(evil, "kind", { enumerable: true, get: () => (n++ === 0 ? "repair_pattern" : "opinion") });
  const ge = build({ lessons: [evil], admissions: [admit(L.versioned)], rights: granted, built_at: AT }).generation;
  check("lessons are snapshotted once: an accessor cannot change between checks", ge.lessons.length === 1 && verifyGeneration(ge).length === 0 && ge.lessons[0].kind === "repair_pattern" && ge.lessons[0].lesson.kind === "repair_pattern", ge);
  const src = fs.readFileSync(path.join(root, "tools/intel/experience/consolidate.mjs"), "utf8");
  check("module performs no I/O and no network access", !/node:(fs|net|http|https|child_process)/.test(src) && !/\bfetch\s*\(/.test(src));
}

/* ---------- the real logs: INT-022, INT-023, INT-025, INT-026 and INT-029, no doubles ---------- */
{
  const json = (p) => JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts", p), "utf8"));
  const AUTHZ = json("reviewer-authz.v1.json"), LATER = "2026-12-19T19:00:00Z";
  // Test-only copy: who may review lessons is still open in reviewer-authz.v1.
  const withLessons = clone(AUTHZ);
  if (!withLessons.knowledge_kinds.includes("lesson")) withLessons.knowledge_kinds.push("lesson");
  for (const r of ["engineering-reviewer", "revocation-reviewer"]) if (!withLessons.roles[r].kinds.includes("lesson")) withLessons.roles[r].kinds.push("lesson");
  const withoutLessons = clone(AUTHZ);
  withoutLessons.knowledge_kinds = withoutLessons.knowledge_kinds.filter((k) => k !== "lesson");
  for (const r of Object.values(withoutLessons.roles)) r.kinds = r.kinds.filter((k) => k !== "lesson");
  const grant = (id, roles) => ({ id, roles, granted_by: "owner-designate", granted_at: "2026-12-10T00:00:00Z", expires_at: "2027-01-10T00:00:00Z" });
  const gate = (contract) => reviewerGate(contract, { version: 1, grants: [grant("rev-a", ["engineering-reviewer"]), grant("rev-r", ["revocation-reviewer"])] },
    { identities: json("identities.v1.json"), environment: "intel-local", audit: createAuthzAudit(), credentialFor: () => ({ name: "INTEL_REVIEWER_TOKEN", key_id: "rev-key", issued_at: "2026-12-18T00:00:00Z" }) });
  const CITE = [{ kind: "review", digest: "sha256:" + "e".repeat(64) }], PROC = { role: "processor", id: "intel-processor" }, steward = { authorize: () => true };

  function world({ contract = withLessons, gated = true } = {}) {
    const s = { xw: crosswalk.createStore(), ledger: rightsLedger.createLedger(), adm: admission.createAdmission() };
    let t = Date.parse("2026-12-19T10:00:00Z");
    const deps = { evidenceCollected: (list) => ({ collected: list.every((e) => e.kind === CITE[0].kind && e.digest === CITE[0].digest) }), resolveIdentity: (x) => crosswalk.resolve(s.xw, x.id), rightsPermit: (x, uses, at) => rightsLedger.permits(s.ledger, s.xw, x.id, uses, at), ...(gated ? { authorizeDecision: gate(contract) } : {}) };
    const run = (cmd) => admission.apply(s.adm, { at: new Date(t += 1000).toISOString(), ...cmd }, deps);
    const right = (id, use) => rightsLedger.recordRight(s.ledger, s.xw, { subject: id, use, state: "granted", source: "internal_authored", licence_ref: "INTERNAL-SYN-1", grantor: "synthetic-owner", valid_from: "2026-12-01T00:00:00Z", recorded_by: "steward-s", recorded_at: "2026-12-19T09:00:00Z" }, steward);
    function add(obs, kind, digest, uses = ["storage", "indexing", "rag"]) {
      const id = crosswalk.ingest(s.xw, obs).canonical_id;
      for (const u of uses) right(id, u);
      const item_id = run({ command: "submit", actor: PROC, submission: { contract: admission.ADMISSION_CONTRACT, subject: { kind, id, digest, data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter: { role: "processor", id: "synthetic-submitter" }, evidence: [] } }).entry.item_id;
      run({ command: "promote", item_id, actor: PROC, evidence: CITE });
      const opened = run({ command: "open_review", item_id, actor: { role: "reviewer", id: "rev-a" } });
      const ok = run({ command: "approve", item_id, actor: { role: "reviewer", id: "rev-a" }, digest, evidence: CITE, rationale: "Reproduced." });
      return { id, item_id, reason: opened.ok ? ok.reason : opened.reason };
    }
    return { s, right, add, lesson: (l, uses) => add(lessonObservation(l, { agent_id: "intel-processor", observed_at: "2026-12-19T09:00:00Z" }), "lesson", l.digest, uses),
      revoke: (item_id) => run({ command: "revoke", item_id, actor: { role: "reviewer", id: "rev-r" }, rationale: "Wrong." }) };
  }
  const buildFrom = (w, lessons, o = {}) => { const { ok, ...inputs } = lessonInputs(lessons, w.s); return build({ lessons, ...inputs, built_at: AT, built_by: "synthetic-builder", ...o }).generation; };
  const why = (g, l) => g.excluded.find((e) => e.id === l.id)?.reason;

  const w = world();
  const src = w.add({ kind: "knowledge", agent_id: "intel-processor", agent_ref: "rp-1", source: { system: "synthetic", uri: "kb://synthetic/1" }, source_revision: "r1", content_digest: "sha256:" + "1".repeat(64), observed_at: "2026-12-19T09:00:00Z" }, "repair-pattern", "sha256:" + "1".repeat(64));
  const own = makeLesson({ kind: "repair_pattern", claim: { subject: "real path", polarity: "do", statement: "Synthetic." }, scope: S(["worker/real.js"]), provenance: P([src.id]) });
  const plainLesson = makeLesson({ kind: "guidance", claim: { subject: "real path two", polarity: "do", statement: "Synthetic." }, scope: S(["worker/real2.js"]), provenance: P(["#1"]) });
  const a = w.lesson(own), b = w.lesson(plainLesson);
  const g = buildFrom(w, [own, plainLesson]);
  check("real logs: a lesson observed, reviewed and approved enters, and carries its crosswalk ids and its source's", a.reason === "applied" && b.reason === "applied" && g.lessons.length === 2 && verifyGeneration(g).length === 0
    && g.lessons.find((e) => e.id === own.id).record_ids.join() === [a.id, src.id].sort().join(), [a, b, g.excluded]);
  check("real logs: INT-025 names an item by its crosswalk id, so its raw record alone admits no lesson",
    build({ lessons: [plainLesson], admissions: [admission.admissionRecord(w.s.adm, b.item_id)], rights: granted, built_at: AT }).generation.excluded[0].reason === "not_admitted");
  const refused = world({ contract: withoutLessons }), r = refused.lesson(plainLesson);
  check("a reviewer contract without the kind lesson admits no lesson", r.reason === "reviewer-not-authorized" && why(buildFrom(refused, [plainLesson]), plainLesson) === "not_admitted", r);
  const ungated = world({ gated: false });
  check("an approval that did not pass the reviewer gate does not count", ungated.lesson(plainLesson).reason === "applied" && why(buildFrom(ungated, [plainLesson]), plainLesson) === "not_admitted");
  const swapped = { ...w.s, adm: { ...w.s.adm, log: w.s.adm.log.slice(1) } };
  check("an admission log that does not verify gives no inputs", lessonInputs([own], swapped).code === "admission_log_invalid");

  const later = (id) => buildNotice({ channel: "intel-knowledge", issuedAt: "2026-12-19T18:30:00Z", ttlS: 86400, addRecords: [{ record_id: id, reason_code: "incorrect" }] });
  for (const [name, id, l] of [["the lesson", b.id, plainLesson], ["its source", src.id, own]]) {
    check(`a published notice that names the crosswalk id of ${name} revokes the lesson: in the next build, and in the generation already built`,
      /^revoked/.test(why(buildFrom(w, [own, plainLesson], { notice: later(id), parent: g, built_at: LATER }), l)) && verifyGeneration(g, later(id)).some((x) => /revoked/.test(x))
      && eligibility({ kind: "experience_generation", generation: g }, later(id)).includes("candidate_contains_revoked"));
  }
  // INT-072: a promoted generation is rolled back by the real notice, which knows only crosswalk ids.
  const N = "2026-12-20T12:00:00Z", part = (o) => { const e = { candidate_digest: g.digest, produced_at: "2026-12-20T00:00:00Z", ...o }; return { ...e, digest: evidenceDigestOf(e) }; };
  const input = { candidate: { kind: "experience_generation", generation: g }, baseline: BASELINE, notice: null, now: N, requester: "synthetic-requester", evidence: {
    comparison: part({ schema: "intel.longitudinal-report/1", baseline_digest: BASELINE.digest, verdict: "improved", source_kinds: ["measured", "measured"], evaluator: "synthetic-evaluator" }),
    qualification: part({ contract_status: "provisional", gates: [{ id: "regression_rate", mandatory: true, status: "passed" }] }),
    negative_tests: part({ details: [{ id: "NT-RET-01", mandatory: true, status: "passed" }] }),
    regression_fixtures: part({ results: [{ slug: "synthetic", verdict: "reproduced" }] }) } };
  const approval = { decision_digest: decide({ ...input, approval: null }).decision_digest, approver: "synthetic-owner", role: "owner", approved_at: "2026-12-20T06:00:00Z", expires_at: "2026-12-27T00:00:00Z" };
  const promoted = promote(newLog("rehearsal"), { ...input, approval }, N);
  const undone = promoted.ok && reconcile(promoted.log, buildNotice({ channel: "intel-knowledge", issuedAt: "2026-12-20T11:30:00Z", ttlS: 86400, addRecords: [{ record_id: src.id, reason_code: "incorrect" }] }), N);
  check("INT-072: a real notice that names a source by its crosswalk id rolls the promoted generation back", promoted.ok && current(promoted.log).candidate_digest === g.digest && undone.changed === true && current(undone.log) === null, promoted.ok ? undone : promoted);
  const cut = clone(g); for (const e of cut.lessons) delete e.record_ids; cut.digest = digestOf(cut);
  check("a generation without record ids does not verify", verifyGeneration(cut).length > 0);

  for (const bad of ["int:x", [1], [a.id, a.id], null]) {
    const odd = clone(g); odd.lessons[0].record_ids = bad; odd.digest = digestOf(odd);
    check(`record ids ${JSON.stringify(bad).slice(0, 20)} do not verify`, verifyGeneration(odd).some((x) => /record ids/.test(x)));
  }

  const NOWISH = "2026-12-20T00:00:00Z";
  const before = trainingSet(g, w.s, { at: NOWISH });
  check("INT-071: a right to retrieve is no right to train", before.ok && before.training.rights_status === "pending" && before.training.item_count === 0 && before.excluded.every((e) => e.reason === "rights_not_granted"), before);
  w.right(a.id, "training"); w.right(b.id, "training");
  const half = trainingSet(g, w.s, { at: NOWISH });
  check("INT-071: with training granted, a lesson is selected; one whose source has no such right is not", half.items.join() === plainLesson.digest && half.excluded.length === 1 && half.excluded[0].id === own.id && half.training.rights_status === "cleared" && half.training.item_count === 1, half);
  check("INT-071: a changed selection has other digests", (() => { w.right(src.id, "training"); const all = trainingSet(g, w.s, { at: NOWISH }); return all.items.length === 2 && all.training.items_digest !== half.training.items_digest && all.training.rights_evidence[0] !== half.training.rights_evidence[0]; })());
  const { ok: _ok, ...mixedIn } = lessonInputs([L.exclusive, L.inclusive, L.withhold], w.s);
  const mixed = build({ lessons: [L.exclusive, L.inclusive, L.withhold], ...mixedIn, admissions: ADM, rights: granted, built_at: AT }).generation;
  check("INT-071: contested and avoid lessons never become training items", trainingSet(mixed, w.s, { at: NOWISH }).excluded.map((e) => e.reason).sort().join() === "avoid,contested,contested");
  check("INT-071: refusals", trainingSet({ ...g, built_by: "x" }, w.s, { at: NOWISH }).code === "generation_invalid" && trainingSet(g, swapped, { at: NOWISH }).code === "admission_log_invalid" && trainingSet(g, w.s, { at: "soon" }).code === "invalid_time" && trainingSet(null, w.s, { at: NOWISH }).code === "generation_invalid" && TRAINING_REFUSALS.length === 3 && TRAINING_EXCLUSIONS.length === 4);

  // INT-068 over the same logs.
  const registry = sealRegistry({ skills: [{ skill: "repairs", risk: "high", prerequisites: [] }, { skill: "docs", risk: "low", prerequisites: [] }] });
  const skillsOf = (x) => (x.kind === "repair-pattern" ? ["repairs"] : ["docs"]);
  const gapsOf = (at) => { const k = gapKnowledge(w.s, { at, skillsOf }); return discover({ registry, reports: [], knowledge: k.knowledge, resolveSource: k.resolveSource, now: at }).result; };
  check("INT-068: approved, current knowledge is no gap", gapsOf(NOWISH).gaps.length === 0 && gapsOf(NOWISH).warnings.length === 0, gapsOf(NOWISH));
  crosswalk.ingest(w.s.xw, { kind: "knowledge", agent_id: "intel-processor", agent_ref: "rp-1", source: { system: "synthetic", uri: "kb://synthetic/1" }, source_revision: "r2", content_digest: "sha256:" + "2".repeat(64), observed_at: "2026-12-19T23:00:00Z" });
  const stale = gapsOf(NOWISH).gaps;
  check("INT-068: a newer observed revision makes the approved item stale", stale.length === 1 && stale[0].kind === "stale_knowledge" && stale[0].evidence[0].reasons.join() === "source_superseded" && stale[0].evidence[0].current_revision === "r2", stale);
  rightsLedger.revoke(w.s.ledger, w.s.xw, { subject: src.id, uses: ["rag"], reason: "withdrawn", revoked_by: "steward-s", at: "2026-12-20T01:00:00Z" }, steward);
  check("INT-068: knowledge that may no longer be retrieved leaves a gap", gapsOf("2026-12-20T02:00:00Z").gaps.map((x) => `${x.kind}:${x.skill}`).join() === "missing_evidence:repairs");
  check("a withdrawn right of the source keeps the lesson out", why(buildFrom(w, [own, plainLesson], { built_at: "2026-12-20T02:00:00Z" }), own) === "rights_not_granted");

  check("(the source is revoked in the admission log)", w.revoke(src.item_id).ok);
  const after = buildFrom(w, [own, plainLesson], { parent: g, built_at: LATER });
  check("an item revoked in the log counts before any notice about it is published", why(after, own) === "revoked_source" && after.revoked.includes(src.id) && after.lessons.length === 1, after.excluded);
  check("INT-071: and it is no training item any more", trainingSet(g, w.s, { at: NOWISH }).excluded.some((e) => e.id === own.id && e.reason === "revoked"));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-experience-consolidation checks passed`);
process.exit(nfail ? 1 : 0);
