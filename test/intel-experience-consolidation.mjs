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
  check("consumed interfaces record landing status", c.consumes.length >= 5 && c.consumes.every((x) => x.status === (x.from === "INT-023" ? "landed" : "provisional")));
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

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-experience-consolidation checks passed`);
process.exit(nfail ? 1 : 0);
