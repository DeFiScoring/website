/* Qualified experience consolidation (INT-070, #1138).
 *
 * Internal engineering-intelligence tooling only. Pure module: no I/O, no
 * network, no model. It turns approved lessons into an immutable experience
 * generation that later sessions retrieve from, and INT-072 promotes or rolls
 * back.
 *
 * Inputs (knowledge-adapter.mjs reads the first three from the real logs):
 *   lessons     intel.lesson/1 records (below): repair patterns (INT-039),
 *               rejected solutions (INT-041) or reviewed guidance, each with
 *               scope, provenance and a claim with polarity
 *   admissions  intel.admission-state.v1 (INT-025) records, as admissionRecord()
 *               returns them: a lesson enters only when a record of kind
 *               `lesson` for its id and digest is `admitted` and the reviewer
 *               is neither its submitter nor its recorder. Its optional
 *               record_ids are the crosswalk ids (INT-022) of the lesson and
 *               its sources, which a notice may name instead of the lesson id
 *   rights      intel-rights/1 decisions (INT-023): use `rag` must be granted;
 *               unresolved is denied
 *   notice      intel.revocation-notice.v1 (INT-029): the verified payload as
 *               published, or { schema, sequence, issued_at, revoked[] }. It
 *               revokes lesson ids and source ids, with a monotonic sequence
 *   revoked     ids already revoked in the admission log, notice or not
 *
 * Guarantees:
 *   - Contradictions stay visible. Two included lessons about the same subject
 *     with overlapping scope and opposite polarity are both kept, both marked
 *     `contested`, and listed in `conflicts`; neither wins silently and they
 *     are never merged.
 *   - Revoked lessons cannot enter a new generation: a lesson is excluded when
 *     it, any lesson it depends on, or any of its sources is revoked
 *     (transitively). build() refuses a notice whose sequence is lower than the
 *     parent generation's. The parent retains every observed revocation.
 *     verifyGeneration() rejects any generation that contains a revoked lesson.
 *   - Every exclusion is listed with a reason; nothing is dropped silently.
 */
import { createHash } from "node:crypto";
import { adaptNotice, noticeExpired } from "./notice-adapter.mjs";
import { sameActor as sameIdentity } from "../lib/identity.mjs";

export const LESSON_SCHEMA = "intel.lesson/1";
export const GENERATION_SCHEMA = "intel.experience-generation/1";
export const KINDS = Object.freeze(["repair_pattern", "rejected_solution", "guidance"]);
export const POLARITIES = Object.freeze(["do", "avoid"]);
export const EXCLUSION_REASONS = Object.freeze([
  "invalid_lesson", "not_admitted", "admission_digest_mismatch", "reviewer_not_independent",
  "rights_not_granted", "revoked", "revoked_source", "revoked_dependency", "dependency_missing",
  "expired", "not_yet_valid", "duplicate",
]);
export const REFUSALS = Object.freeze(["notice_sequence_regressed", "notice_invalid", "parent_invalid", "built_at_invalid", "parent_after_build"]);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const REL = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_./*-]{1,200}$/;
const CTRL = /[\u0000-\u001f\u007f-\u009f]/;
const str = (v, max = 1000) => typeof v === "string" && v.length > 0 && v.length <= max && !CTRL.test(v);
const lessonIdOk = (v) => typeof v === "string" && /^ls1:[0-9a-f]{32}$/.test(v);
const plain = (o) => o !== null && typeof o === "object" && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const snapshot = (o) => { try { return JSON.parse(JSON.stringify(o)); } catch { return null; } };
/* Revocation is read leniently (any case, spacing or kind), because missing one
 * would admit a revoked lesson; admission is read strictly. */
const isRevocation = (a) => plain(a) && typeof a.state === "string" && a.state.trim().toLowerCase() === "revoked" && lessonIdOk(a.id);

export function canonicalJson(v) {
  if (v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError("non-finite number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}
export const sha256Hex = (s) => createHash("sha256").update(s).digest("hex");
export const digestOf = (o) => { const { digest, ...rest } = o; return "sha256:" + sha256Hex(canonicalJson(rest)); };
export const lessonId = (l) => "ls1:" + sha256Hex(canonicalJson({ schema: l.schema, kind: l.kind, claim: l.claim, scope: l.scope })).slice(0, 32);

const LESSON_KEYS = ["schema", "id", "digest", "kind", "claim", "scope", "depends_on", "provenance"];
/** Problems list; empty = valid. Messages never echo values. */
export function validateLesson(l) {
  const p = [];
  if (!plain(l)) return ["lesson: not a plain object"];
  for (const k of Object.keys(l)) if (!LESSON_KEYS.includes(k)) p.push(`lesson: unknown field ${k}`);
  for (const k of LESSON_KEYS) if (!(k in l)) p.push(`lesson: missing ${k}`);
  if (p.length) return p;
  if (l.schema !== LESSON_SCHEMA) p.push("schema: unknown version");
  if (!KINDS.includes(l.kind)) p.push("kind: unknown");
  const c = l.claim;
  if (!plain(c) || !str(c.subject, 200) || !POLARITIES.includes(c.polarity) || !str(c.statement, 1200) || Object.keys(c).some((k) => !["subject", "polarity", "statement"].includes(k))) p.push("claim: { subject, polarity: do|avoid, statement }");
  else if (l.kind === "rejected_solution" && c.polarity !== "avoid") p.push("claim.polarity: a rejected solution is always avoid");
  const s = l.scope;
  if (!plain(s) || !Array.isArray(s.paths) || !s.paths.length || !s.paths.every((x) => typeof x === "string" && REL.test(x)) ||
    typeof s.valid_from !== "string" || !ISO.test(s.valid_from) || (s.valid_until != null && !(typeof s.valid_until === "string" && ISO.test(s.valid_until) && s.valid_until > s.valid_from)) ||
    Object.keys(s).some((k) => !["paths", "valid_from", "valid_until"].includes(k))) p.push("scope: { paths[], valid_from, valid_until? }");
  if (!Array.isArray(l.depends_on) || !l.depends_on.every(lessonIdOk)) p.push("depends_on: lesson ids");
  const pv = l.provenance;
  if (!plain(pv) || !Array.isArray(pv.sources) || !pv.sources.length || !pv.sources.every((x) => str(x, 200)) || !str(pv.recorded_by, 80) ||
    typeof pv.recorded_at !== "string" || !ISO.test(pv.recorded_at) || Object.keys(pv).some((k) => !["sources", "recorded_by", "recorded_at"].includes(k))) p.push("provenance: { sources[], recorded_by, recorded_at }");
  if (!p.length && l.id !== lessonId(l)) p.push("id: does not match the content");
  if (!p.length && l.digest !== digestOf(l)) p.push("digest: does not match the content");
  return p;
}

/** Problems with a revocation notice: INT-029's published payload, or the flat { schema, sequence, issued_at, revoked: [ids] }. */
export function validateNotice(raw) {
  const n = adaptNotice(raw);
  if (n == null) return [];
  const p = [];
  if (!plain(n) || n.schema !== "intel.revocation-notice.v1") p.push("notice: schema intel.revocation-notice.v1");
  else {
    if (!Number.isSafeInteger(n.sequence) || n.sequence < 0) p.push("notice.sequence: non-negative safe integer");
    if (!Array.isArray(n.revoked) || !n.revoked.every((x) => str(x, 200))) p.push("notice.revoked: ids");
    if (typeof n.issued_at !== "string" || !ISO.test(n.issued_at)) p.push("notice.issued_at: ISO");
    if (n.expires_at !== undefined && !(typeof n.expires_at === "string" && ISO.test(n.expires_at))) p.push("notice.expires_at: ISO");
  }
  return p;
}

/**
 * Overlap of two path scopes, segment by segment. A scope covers what lies
 * under it. `*` stands for any part of a segment and `**` for any segments.
 * When two patterns may share a path they count as overlapping: a contested
 * lesson can be looked at, a missed contradiction cannot.
 */
export function pathsOverlap(a, b) {
  const segments = (x) => x.split("/").filter((s) => s && s !== ".");
  const literal = (s) => s.replace(/[.+^$|()\\]/g, "\\$&");
  const wild = (s) => /[*?[{]/.test(s);
  const head = (s) => s.slice(0, s.search(/[*?[{]/)), tail = (s) => /[^*?\]}]*$/.exec(s)[0];
  const meet = (p, q) => {
    if (!wild(p) && !wild(q)) return p === q;
    if (wild(p) !== wild(q)) {
      const [pattern, name] = wild(p) ? [p, q] : [q, p];
      return new RegExp(`^${literal(pattern.replace(/\[[^\]]*\]?|\{[^}]*\}?|\?/g, "*")).replace(/\*+/g, ".*")}$`).test(name);
    }
    const [h, k, t, u] = [head(p), head(q), tail(p), tail(q)];
    return (h.startsWith(k) || k.startsWith(h)) && (t.endsWith(u) || u.endsWith(t));
  };
  const overlap = (x, y) => {
    const p = segments(x), q = segments(y);
    for (let i = 0; i < Math.min(p.length, q.length); i++) {
      if (p[i].includes("**") || q[i].includes("**")) return true;
      if (!meet(p[i], q[i])) return false;
    }
    return true; // one ends: it covers what is under it
  };
  return a.some((x) => b.some((y) => overlap(x, y)));
}
const timeOverlap = (a, b) => (a.valid_until == null || a.valid_until > b.valid_from) && (b.valid_until == null || b.valid_until > a.valid_from);

/* The flat record INT-025's admissionRecord() returns: { contract, id,
 * kind, digest, state, submitter, reviewer, ... }. Its state machine says
 * `approved`; the record says `admitted`. Only that exact word admits. */
export const ADMISSION_CONTRACT = "intel.admission-state.v1";
export const LESSON_KIND = "lesson";
function admissionOk(l, adm) {
  if (adm.contract !== ADMISSION_CONTRACT || adm.kind !== LESSON_KIND || adm.state !== "admitted") return "not_admitted";
  if (adm.digest !== l.digest) return "admission_digest_mismatch";
  if (!str(adm.reviewer, 80) || !str(adm.submitter, 80) || !adm.reviewer.trim() || !adm.submitter.trim()
    || sameIdentity(adm.reviewer, adm.submitter) || sameIdentity(adm.reviewer, l.provenance.recorded_by)) return "reviewer_not_independent";
  if (adm.record_ids !== undefined && !recordIdsOk(adm.record_ids)) return "not_admitted";
  return null;
}
const recordIdsOk = (ids) => Array.isArray(ids) && ids.every((id) => str(id, 200)) && new Set(ids).size === ids.length;

function findConflicts(included) {
  const conflicts = [];
  const contested = new Set();
  for (let i = 0; i < included.length; i++) for (let j = i + 1; j < included.length; j++) {
    const a = included[i], b = included[j];
    if (a.claim.subject !== b.claim.subject || !pathsOverlap(a.scope.paths, b.scope.paths) || !timeOverlap(a.scope, b.scope)) continue;
    const kind = a.claim.polarity !== b.claim.polarity ? "contradiction" : "overlap";
    conflicts.push({ kind, subject: a.claim.subject, lessons: [a.id, b.id] });
    if (kind === "contradiction") { contested.add(a.id); contested.add(b.id); }
  }
  return { conflicts, contested };
}

function entryFrom(l, status, record_ids) {
  return { id: l.id, record_ids, digest: l.digest, kind: l.kind, subject: l.claim.subject, polarity: l.claim.polarity,
    status, scope: l.scope, depends_on: l.depends_on, sources: l.provenance.sources, lesson: l };
}

/**
 * build({ lessons, admissions, rights, notice, revoked, parent, built_at, built_by })
 * rights: (lessonId, use, at) -> "granted" | "denied" | "unresolved"   (INT-023 decision)
 * parent: the previous generation (or null for the first)
 * Returns { ok: true, generation } or { ok: false, refusal }.
 */
export function build({ lessons = [], admissions = [], rights = () => "unresolved", notice: suppliedNotice = null, revoked: known = [], parent = null, built_at, built_by = "unset" } = {}) {
  if (typeof built_at !== "string" || !ISO.test(built_at)) return { ok: false, refusal: "built_at_invalid" };
  const notice = adaptNotice(suppliedNotice);
  if (validateNotice(notice).length || noticeExpired(notice, built_at) || !Array.isArray(known) || !known.every((id) => str(id, 200))) return { ok: false, refusal: "notice_invalid" };
  if (parent) {
    if (verifyGeneration(parent).length) return { ok: false, refusal: "parent_invalid" };
    if (parent.built_at > built_at) return { ok: false, refusal: "parent_after_build" };
    if (notice && notice.sequence < parent.revocation_sequence) return { ok: false, refusal: "notice_sequence_regressed" };
    if (!notice && parent.revocation_sequence > 0) return { ok: false, refusal: "notice_sequence_regressed" };
  }
  const revoked = new Set([...(parent?.revoked ?? []), ...(notice?.revoked ?? []), ...known]);
  for (const admission of admissions) if (isRevocation(admission)) revoked.add(admission.id);
  const excluded = [];
  const exclude = (id, reason) => excluded.push({ id, reason });
  // 1. validate, admit, rights, time
  const pool = new Map(), recordIds = new Map();
  for (const raw of lessons) {
    const l = snapshot(raw);
    const id = plain(l) && typeof l.id === "string" ? l.id : "(unidentified)";
    if (!l || validateLesson(l).length) { exclude(id, "invalid_lesson"); continue; }
    if (pool.has(l.id)) { exclude(l.id, "duplicate"); continue; }
    if (revoked.has(l.id)) { exclude(l.id, "revoked"); continue; }
    if (l.provenance.sources.some((s) => revoked.has(s))) { exclude(l.id, "revoked_source"); continue; }
    const mine = admissions.filter((a) => plain(a) && a.id === l.id);
    const results = mine.map((a) => admissionOk(l, a));
    if (!results.includes(null)) { exclude(l.id, results.find((r) => r !== "not_admitted") || "not_admitted"); continue; }
    const record_ids = [...(mine[results.indexOf(null)].record_ids ?? [])].sort();
    if (record_ids.some((id) => revoked.has(id))) { exclude(l.id, "revoked"); continue; }
    if (rights(l.id, "rag", built_at) !== "granted") { exclude(l.id, "rights_not_granted"); continue; }
    if (l.scope.valid_from > built_at) { exclude(l.id, "not_yet_valid"); continue; }
    if (l.scope.valid_until != null && l.scope.valid_until <= built_at) { exclude(l.id, "expired"); continue; }
    pool.set(l.id, l);
    recordIds.set(l.id, record_ids);
  }
  // 2. dependency closure: a lesson whose dependency is revoked, missing or excluded is excluded too
  let changed = true;
  while (changed) {
    changed = false;
    for (const l of [...pool.values()]) {
      const bad = l.depends_on.find((d) => !pool.has(d));
      if (bad) { pool.delete(l.id); exclude(l.id, revoked.has(bad) || excluded.some((e) => e.id === bad && /^revoked/.test(e.reason)) ? "revoked_dependency" : "dependency_missing"); changed = true; }
    }
  }
  // 3. conflicts: same subject, overlapping scope in paths and time
  const included = [...pool.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const { conflicts, contested } = findConflicts(included);
  const entries = included.map((l) => entryFrom(l, contested.has(l.id) ? "contested" : "consolidated", recordIds.get(l.id)));
  excluded.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.reason < b.reason ? -1 : 1));
  const gen = {
    schema: GENERATION_SCHEMA, generation: parent ? parent.generation + 1 : 1, parent: parent ? parent.digest : null,
    built_at, built_by, revocation_sequence: notice ? notice.sequence : 0, revoked: [...revoked].sort(),
    lessons: entries, conflicts, excluded,
    data_class: "admitted-knowledge", note: "Consolidated from admitted lessons; contested entries are shown with their contradiction and are not guidance until resolved.",
  };
  gen.digest = digestOf(gen);
  return { ok: true, generation: gen };
}

/** Problems with a generation, optionally against a (newer) revocation notice. Empty = valid. */
export function verifyGeneration(gen, suppliedNotice = null) {
  const notice = adaptNotice(suppliedNotice);
  const p = [];
  if (!plain(gen) || gen.schema !== GENERATION_SCHEMA) return ["generation: unknown schema"];
  const noticeProblems = validateNotice(notice);
  if (noticeProblems.length) return noticeProblems;
  if (!Array.isArray(gen.lessons) || !Array.isArray(gen.conflicts) || !Array.isArray(gen.revoked)
      || !gen.revoked.every((id) => str(id, 200)) || !Number.isSafeInteger(gen.revocation_sequence) || gen.revocation_sequence < 0) {
    return ["generation: invalid lessons, conflicts or revocation history"];
  }
  try {
    if (gen.digest !== digestOf(gen)) p.push("digest: does not match the content");
  } catch {
    return ["generation: content cannot be digested"];
  }
  const lessons = new Map(), named = new Map();
  for (const entry of gen.lessons) {
    if (!plain(entry) || validateLesson(entry.lesson).length) { p.push("lesson: invalid entry"); continue; }
    const l = entry.lesson;
    if (lessons.has(l.id)) p.push("lesson: duplicate entry");
    lessons.set(l.id, l);
    named.set(l.id, Array.isArray(entry.record_ids) ? entry.record_ids : []);
    if (!recordIdsOk(entry.record_ids)) p.push("lesson: invalid record ids");
    else if (canonicalJson(entry) !== canonicalJson(entryFrom(l, entry.status, entry.record_ids))) {
      p.push(`lesson ${l.id.slice(0, 12)}: entry does not match its lesson`);
    }
  }
  const included = [...lessons.values()].sort((a, b) => a.id < b.id ? -1 : 1);
  for (const l of included) {
    for (const d of l.depends_on) if (!lessons.has(d)) p.push(`lesson ${l.id.slice(0, 12)}: dependency not in the generation`);
  }
  const expected = findConflicts(included);
  if (canonicalJson(expected.conflicts) !== canonicalJson(gen.conflicts)) {
    p.push("conflicts: missing, extra or inconsistent conflict records");
  }
  const listed = new Set(gen.conflicts.filter((c) => c?.kind === "contradiction" && Array.isArray(c.lessons))
    .flatMap((c) => c.lessons));
  for (const entry of gen.lessons) {
    if (!plain(entry)) continue;
    if (expected.contested.has(entry.lesson?.id)) {
      if (entry.status !== "contested") p.push("conflicts: a contradicted lesson is not marked contested");
      else if (!listed.has(entry.lesson.id)) p.push("conflicts: contested without a listed contradiction");
    } else if (entry.status !== "consolidated") p.push("conflicts: invalid status for an uncontested lesson");
  }
  const revoked = new Set([...gen.revoked, ...(notice?.revoked ?? [])]);
  const bad = new Set();
  for (const l of included) {
    if (revoked.has(l.id) || l.provenance.sources.some((s) => revoked.has(s)) || named.get(l.id).some((id) => revoked.has(id))) {
      bad.add(l.id);
      p.push(`lesson ${l.id.slice(0, 12)}: revoked`);
    }
  }
  // transitive: a lesson depending on a revoked one is itself unusable
  let grew = true;
  while (grew) { grew = false; for (const l of included) if (!bad.has(l.id) && l.depends_on.some((d) => revoked.has(d) || bad.has(d))) { bad.add(l.id); grew = true; p.push(`lesson ${l.id.slice(0, 12)}: depends on a revoked lesson`); } }
  return p;
}

/** Lessons a retriever may serve from a generation: consolidated ones as guidance, contested ones only with their conflict. */
export function serve(gen, { paths = [], at } = {}) {
  const live = gen.lessons.filter((e) => (!paths.length || pathsOverlap(e.scope.paths, paths)) && (!at || (e.scope.valid_from <= at && (e.scope.valid_until == null || at < e.scope.valid_until))));
  return {
    guidance: live.filter((e) => e.status === "consolidated" && e.polarity === "do").map((e) => ({ id: e.id, statement: e.lesson.claim.statement, sources: e.sources })),
    avoid: live.filter((e) => e.status === "consolidated" && e.polarity === "avoid").map((e) => ({ id: e.id, statement: e.lesson.claim.statement, sources: e.sources })),
    contested: gen.conflicts.filter((c) => c.kind === "contradiction" && c.lessons.some((id) => live.some((e) => e.id === id)))
      .map((c) => ({ subject: c.subject, sides: c.lessons.map((id) => { const e = gen.lessons.find((x) => x.id === id); return { id, polarity: e.polarity, statement: e.lesson.claim.statement, sources: e.sources }; }) })),
  };
}

/** Make a valid lesson from parts (id and digest computed). */
export function makeLesson({ kind, claim, scope, depends_on = [], provenance }) {
  const l = { schema: LESSON_SCHEMA, id: "", digest: "", kind, claim, scope, depends_on, provenance };
  l.id = lessonId(l);
  l.digest = digestOf(l);
  return l;
}
