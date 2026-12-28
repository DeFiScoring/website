/* Negative knowledge and rejected-solution memory (INT-041, #1109).
 *
 * Internal engineering-intelligence tooling only. A rejected-solution record
 * says: for this problem, in this context, this approach was tried or
 * proposed and must not be applied, for this reason, with this evidence, until
 * one of these invalidation criteria holds. It is never guidance.
 *
 * Kept distinguishable from approved guidance by construction:
 *   - its own schema (intel.rejected-solution/1) and polarity "rejected", both
 *     inside the content-derived id, so flipping either is a forgery;
 *   - the memory channel is decided by schema AND polarity together; a record
 *     whose two disagree is refused, never guessed;
 *   - queries return { guidance, rejected, retired } as separate lists; no code
 *     path moves a rejected record into guidance, including invalidation
 *     (an invalidated rejection is retired, not approved);
 *   - rendered text is labelled "REJECTED" and quotes record text as data.
 *
 * Records are knowledge candidates; a query only serves records with an
 * independent INT-025 admission (#1093) unless a reviewer asks for candidates
 * explicitly. admissions.mjs reads the admissions from the real log. Pure module: no I/O; status.mjs adds git context.
 * Contract: tools/intel/contracts/rejected-solution.v1.json.
 */
import { createHash } from "node:crypto";
import { sameActor as sameIdentity } from "../lib/identity.mjs";

export const REJECTED_SCHEMA = "intel.rejected-solution/1";
export const GUIDANCE_SCHEMA = "intel.guidance/1"; // provisional; INT-039 (#1107) owns approved repair patterns
export const REJECTED_PREFIX = "rs1:";
export const POLARITY = Object.freeze({ REJECTED: "rejected", APPROVED: "approved" });
export const REASON_CODES = Object.freeze([
  "incorrect_result",  // produces a wrong answer
  "regressed",         // breaks something that worked (a failing test or fixture is the evidence)
  "unsafe",            // security or data-handling risk
  "violates_policy",   // contradicts a recorded decision, contract or versioning rule
  "superseded",        // a different accepted approach replaced it
  "not_reproducible",  // claimed to fix something that could not be reproduced
]);
export const EVIDENCE_KINDS = Object.freeze(["test_run", "regression_fixture", "commit", "pull_request", "issue_comment", "review"]);
export const INVALIDATION_KINDS = Object.freeze(["file_changed", "dependency_changed", "decision_reversed", "fixture_verdict_changed", "review_after"]);
export const STATES = Object.freeze({ ACTIVE: "active", STALE: "stale", INVALIDATED: "invalidated" });
export const KNOWLEDGE_STATE = "knowledge-candidate";

const SHA40 = /^[0-9a-f]{40}$/, SHA256 = /^[0-9a-f]{64}$/, FP = /^fp1:[0-9a-f]{64}$/, RF = /^rf1:[0-9a-f]{64}$/;
const ISSUE = /^#[0-9]{1,6}$/, REL = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_./-]{1,200}$/, ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
/** A UTC second that exists: a date like 2026-13-01 would parse to nothing and never come due. */
const isTime = (s) => { if (typeof s !== "string" || !ISO.test(s)) return false; const ms = Date.parse(s); return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) + "Z" === s; };
const CTRL = /[\u0000-\u001f\u007f-\u009f]/;

export function canonicalJson(v) {
  if (v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError("non-finite number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}
export const sha256Hex = (s) => createHash("sha256").update(s).digest("hex");

const plain = (o) => o !== null && typeof o === "object" && !Array.isArray(o) &&
  (Object.getPrototypeOf(o) === Object.prototype || Object.getPrototypeOf(o) === null);
const str = (v, max = 2000) => typeof v === "string" && v.length > 0 && v.length <= max && !CTRL.test(v);
const keys = (o, allowed, where, out) => { for (const k of Object.keys(o)) if (!allowed.includes(k)) out.push(`${where}: unknown field ${k}`); };

/** Content digest over everything except the id itself. Admissions bind to it. */
export function contentDigest(r) {
  const { id, ...rest } = r;
  return "sha256:" + sha256Hex(canonicalJson(rest));
}
/** The id covers schema, polarity, problem, approach, context, reason and
 * invalidation, plus `alternative` and `applicability_limits` when the record
 * has them (a record without them keeps the id it always had), so weakening a
 * criterion or widening a limit is an edit. Provenance is outside it
 * (the admission digest covers that). Unkeyed: it detects accidental or
 * partial edits, not a forgery that recomputes it. */
const OPTIONAL = Object.freeze(["alternative", "applicability_limits"]);
export function rejectedId(r) {
  return REJECTED_PREFIX + sha256Hex(canonicalJson({ schema: r.schema, polarity: r.polarity, problem: r.problem, approach: r.approach, context: r.context, reason: r.reason, invalidation: r.invalidation,
    ...Object.fromEntries(OPTIONAL.filter((k) => k in r).map((k) => [k, r[k]])) }));
}
/** A plain-data snapshot: accessors, prototypes and later mutation cannot reach it. */
const snapshot = (o) => { try { return JSON.parse(JSON.stringify(o)); } catch { return null; } };

const TOP = ["schema", "id", "polarity", "knowledge_state", "problem", "approach", "context", "reason", "invalidation", "provenance"];

/** Problems list; empty = valid. Messages never echo record values. */
export function validateRejected(r) {
  const p = [];
  if (!plain(r)) return ["record: not a plain object"];
  keys(r, [...TOP, ...OPTIONAL], "record", p);
  for (const k of TOP) if (!(k in r)) p.push(`record: missing ${k}`);
  if (p.length) return p;
  if (r.schema !== REJECTED_SCHEMA) p.push("schema: unknown version");
  if (r.polarity !== POLARITY.REJECTED) p.push("polarity: a rejected-solution record must have polarity rejected");
  if (r.knowledge_state !== KNOWLEDGE_STATE) p.push("knowledge_state: must be knowledge-candidate (admission is INT-025)");

  const pr = r.problem;
  if (!plain(pr)) p.push("problem: not an object");
  else {
    keys(pr, ["summary", "issues", "fingerprint", "regression_fixture"], "problem", p);
    if (!str(pr.summary, 600)) p.push("problem.summary: malformed");
    if (!Array.isArray(pr.issues) || !pr.issues.length || !pr.issues.every((i) => typeof i === "string" && ISSUE.test(i))) p.push("problem.issues: need at least one #n");
    if (pr.fingerprint != null && !(typeof pr.fingerprint === "string" && FP.test(pr.fingerprint))) p.push("problem.fingerprint: fp1:<64 hex> or null");
    if (pr.regression_fixture != null && !(typeof pr.regression_fixture === "string" && RF.test(pr.regression_fixture))) p.push("problem.regression_fixture: rf1:<64 hex> or null");
  }
  const ap = r.approach;
  if (!plain(ap)) p.push("approach: not an object");
  else {
    keys(ap, ["summary", "change", "status"], "approach", p);
    if (!str(ap.summary, 600)) p.push("approach.summary: malformed");
    if (!str(ap.change, 600)) p.push("approach.change: describe the change that was tried or proposed");
    if (!["tried", "proposed"].includes(ap.status)) p.push("approach.status: tried or proposed");
  }
  const cx = r.context;
  if (!plain(cx)) p.push("context: not an object");
  else {
    keys(cx, ["revision", "files", "dependencies", "environment"], "context", p);
    if (typeof cx.revision !== "string" || !SHA40.test(cx.revision)) p.push("context.revision: full 40-hex commit");
    if (!Array.isArray(cx.files) || !cx.files.length) p.push("context.files: at least one file the rejection is about");
    else cx.files.forEach((f, i) => {
      if (!plain(f) || typeof f.path !== "string" || !REL.test(f.path) || typeof f.sha256 !== "string" || !SHA256.test(f.sha256) || Object.keys(f).some((k) => !["path", "sha256"].includes(k)))
        p.push(`context.files[${i}]: { path, sha256 of the file at context.revision }`);
    });
    if (cx.dependencies != null && (!plain(cx.dependencies) || !Object.values(cx.dependencies).every((v) => str(v, 80)))) p.push("context.dependencies: name -> version");
    if (!str(cx.environment, 300)) p.push("context.environment: malformed");
  }
  const rs = r.reason;
  if (!plain(rs)) p.push("reason: not an object");
  else {
    keys(rs, ["code", "detail", "evidence"], "reason", p);
    if (!REASON_CODES.includes(rs.code)) p.push("reason.code: unknown");
    if (!str(rs.detail, 1200)) p.push("reason.detail: malformed");
    if (!Array.isArray(rs.evidence) || !rs.evidence.length) p.push("reason.evidence: at least one item; a rejection without evidence is an opinion");
    else rs.evidence.forEach((e, i) => {
      if (!plain(e) || !EVIDENCE_KINDS.includes(e.kind) || !str(e.ref, 300) || !str(e.observed, 600) || !["re_run", "recorded"].includes(e.verification) ||
        Object.keys(e).some((k) => !["kind", "ref", "observed", "verification"].includes(k)))
        p.push(`reason.evidence[${i}]: { kind, ref, observed, verification: re_run|recorded }`);
    });
  }
  const iv = r.invalidation;
  if (!plain(iv) || !Array.isArray(iv.criteria) || !iv.criteria.length || Object.keys(iv).some((k) => k !== "criteria")) p.push("invalidation.criteria: at least one");
  else iv.criteria.forEach((c, i) => {
    const bad = () => p.push(`invalidation.criteria[${i}]: malformed ${plain(c) && INVALIDATION_KINDS.includes(c.kind) ? c.kind : "criterion"}`);
    if (!plain(c) || !INVALIDATION_KINDS.includes(c.kind)) return bad();
    if (c.kind === "file_changed" && !(typeof c.path === "string" && REL.test(c.path) && plain(cx) && Array.isArray(cx.files) && cx.files.some((f) => f.path === c.path))) bad();
    if (c.kind === "dependency_changed" && !(str(c.name, 120) && plain(cx) && plain(cx.dependencies) && Object.hasOwn(cx.dependencies, c.name))) bad();
    if (c.kind === "decision_reversed" && !str(c.ref, 300)) bad();
    if (c.kind === "fixture_verdict_changed" && !(typeof c.fixture === "string" && RF.test(c.fixture) && str(c.verdict, 40))) bad();
    if (c.kind === "review_after" && !isTime(c.at)) bad();
  });
  // Optional; absent is the only way to say "not recorded" (null is refused).
  if ("alternative" in r) {
    const al = r.alternative;
    if (!plain(al)) p.push("alternative: { summary, ref }, or leave it out");
    else {
      keys(al, ["summary", "ref"], "alternative", p);
      if (!str(al.summary, 600)) p.push("alternative.summary: malformed");
      if (!str(al.ref, 300)) p.push("alternative.ref: where the alternative was decided or applied");
    }
  }
  if ("applicability_limits" in r && !str(r.applicability_limits, 600)) p.push("applicability_limits: malformed, or leave it out");
  const pv = r.provenance;
  if (!plain(pv)) p.push("provenance: not an object");
  else {
    keys(pv, ["recorded_by", "recorded_at", "audited_commit", "source_refs"], "provenance", p);
    if (!str(pv.recorded_by, 80)) p.push("provenance.recorded_by: malformed");
    if (!isTime(pv.recorded_at)) p.push("provenance.recorded_at: ISO UTC second");
    if (typeof pv.audited_commit !== "string" || !SHA40.test(pv.audited_commit)) p.push("provenance.audited_commit: full commit");
    if (!Array.isArray(pv.source_refs) || !pv.source_refs.every((x) => str(x, 300))) p.push("provenance.source_refs: malformed");
  }
  if (!p.length && r.id !== rejectedId(r)) p.push("id: does not match the content (edited, polarity flipped or forged)");
  return p;
}

/* Provisional approved-guidance shape (INT-039 owns the real one). Only what
 * this module needs to keep the two apart: a guidance record never carries a
 * rejection reason, evidence-of-rejection or invalidation-of-rejection fields. */
const GUIDANCE_TOP = ["schema", "id", "polarity", "knowledge_state", "problem", "guidance", "provenance"];
export function guidanceId(g) { return "gd1:" + sha256Hex(canonicalJson({ schema: g.schema, polarity: g.polarity, problem: g.problem, guidance: g.guidance })); }
export function validateGuidance(g) {
  const p = [];
  if (!plain(g)) return ["record: not a plain object"];
  keys(g, GUIDANCE_TOP, "guidance record", p);
  for (const k of GUIDANCE_TOP) if (!(k in g)) p.push(`guidance record: missing ${k}`);
  if (p.length) return p;
  if (g.schema !== GUIDANCE_SCHEMA) p.push("schema: unknown version");
  if (g.polarity !== POLARITY.APPROVED) p.push("polarity: guidance must have polarity approved");
  if (g.knowledge_state !== KNOWLEDGE_STATE) p.push("knowledge_state: must be knowledge-candidate");
  if (!plain(g.problem) || !str(g.problem.summary, 600) || !Array.isArray(g.problem.issues) || !g.problem.issues.every((i) => typeof i === "string" && ISSUE.test(i)) ||
    (g.problem.fingerprint != null && !(typeof g.problem.fingerprint === "string" && FP.test(g.problem.fingerprint)))) p.push("problem: malformed");
  else keys(g.problem, ["summary", "issues", "fingerprint"], "problem", p);
  if (!plain(g.guidance) || !str(g.guidance.summary, 1200)) p.push("guidance: malformed");
  else {
    keys(g.guidance, ["summary", "paths"], "guidance", p); // no nested reason, evidence or invalidation
    if (g.guidance.paths != null && !(Array.isArray(g.guidance.paths) && g.guidance.paths.every((x) => typeof x === "string" && REL.test(x)))) p.push("guidance.paths: relative paths");
  }
  if (!plain(g.provenance) || !str(g.provenance.recorded_by, 80)) p.push("provenance: malformed");
  if (!p.length && g.id !== guidanceId(g)) p.push("id: does not match the content");
  return p;
}

/** The id INT-022 gives a record, and so the subject of its admission: canonicalIdFor("knowledge", schema, id).
 * Worked out here because the replay's retrieval process may read only its own few files. */
export const subjectIdFor = (rec) => `int:knowledge:${sha256Hex(canonicalJson({ kind: "knowledge", system: rec.schema, uri: rec.id })).slice(0, 32)}`;
const admissionNames = (adm, rec) => adm.id === rec.id || adm.id === subjectIdFor(rec);
const RETIRED = ["revoked", "rejected"];

/** Channel from schema AND polarity. Disagreement is refused, never guessed. */
export function channelOf(rec) {
  if (!plain(rec)) return null;
  if (rec.schema === REJECTED_SCHEMA && rec.polarity === POLARITY.REJECTED) return "rejected";
  if (rec.schema === GUIDANCE_SCHEMA && rec.polarity === POLARITY.APPROVED) return "guidance";
  return null;
}

/** Is this admissionRecord() (intel.admission-state.v1, INT-025) an independent admission of this record?
 * digest: the record's content digest; notReviewers: who else may not have reviewed it. */
export function verifyAdmission(rec, adm, { digest = contentDigest(rec), notReviewers = [rec.provenance?.recorded_by] } = {}) {
  if (!plain(adm)) return { ok: false, reason: "no_admission" };
  if (!admissionNames(adm, rec)) return { ok: false, reason: "admission_for_another_record" };
  if (adm.state !== "admitted") return { ok: false, reason: "not_admitted" };
  if (adm.digest !== digest) return { ok: false, reason: "digest_mismatch" };
  if (!str(adm.reviewer, 80) || !str(adm.submitter, 80)) return { ok: false, reason: "admission_identities_missing" };
  if ([adm.submitter, ...notReviewers].some((x) => sameIdentity(adm.reviewer, x))) return { ok: false, reason: "reviewer_not_independent" };
  return { ok: true };
}

/** The admission that holds for a record, or null. A revocation or rejection of the subject wins in any
 * order, case or digest, so an older `admitted` record cannot outlive it. */
export function admissionOf(rec, admissions = [], opts) {
  const mine = admissions.filter((a) => plain(a) && admissionNames(a, rec));
  if (mine.some((a) => typeof a.state === "string" && RETIRED.includes(a.state.trim().toLowerCase()))) return null;
  return mine.find((a) => verifyAdmission(rec, a, opts).ok) ?? null;
}
export const isAdmitted = (rec, admissions, opts) => admissionOf(rec, admissions, opts) !== null;

/**
 * State of a rejection in a context. Never returns an "approved" state.
 * ctx: { files: {path: sha256|null}, dependencies: {name: version}, reversed: [refs], fixtures: {rf1: verdict}, now: ISO }
 * A criterion whose context is unknown makes the rejection stale (revalidate), not active.
 */
export function evaluateRejection(r, ctx = {}) {
  const reasons = [];
  let state = STATES.ACTIVE;
  const worse = (s) => { if (s === STATES.INVALIDATED || (s === STATES.STALE && state === STATES.ACTIVE)) state = s; };
  // Every file and dependency in the context is checked, whether or not a
  // criterion names it: a rejection is about that context, so any change or
  // gap in it means revalidate. The criteria add reasons on top.
  const named = new Set(r.invalidation.criteria.filter((c) => c.kind === "file_changed").map((c) => c.path));
  const namedDeps = new Set(r.invalidation.criteria.filter((c) => c.kind === "dependency_changed").map((c) => c.name));
  for (const f of r.context.files) if (!named.has(f.path)) {
    const now = ctx.files ? ctx.files[f.path] : undefined;
    if (now === undefined) { worse(STATES.STALE); reasons.push({ kind: "context_file", path: f.path, outcome: "unknown" }); }
    else if (now !== f.sha256) { worse(STATES.STALE); reasons.push({ kind: "context_file", path: f.path, outcome: now === null ? "deleted" : "changed" }); }
  }
  for (const [name, ver] of Object.entries(r.context.dependencies || {})) if (!namedDeps.has(name)) {
    const now = ctx.dependencies ? ctx.dependencies[name] : undefined;
    if (now === undefined) { worse(STATES.STALE); reasons.push({ kind: "context_dependency", name, outcome: "unknown" }); }
    else if (now !== ver) { worse(STATES.STALE); reasons.push({ kind: "context_dependency", name, outcome: "changed" }); }
  }
  const nowMs = isTime(ctx.now) ? Date.parse(ctx.now) : NaN;
  for (const c of r.invalidation.criteria) {
    if (c.kind === "decision_reversed") {
      if ((ctx.reversed || []).includes(c.ref)) { worse(STATES.INVALIDATED); reasons.push({ kind: c.kind, ref: c.ref, outcome: "reversed" }); }
    } else if (c.kind === "file_changed") {
      const was = r.context.files.find((f) => f.path === c.path).sha256;
      const now = ctx.files ? ctx.files[c.path] : undefined;
      if (now === undefined) { worse(STATES.STALE); reasons.push({ kind: c.kind, path: c.path, outcome: "unknown" }); }
      else if (now !== was) { worse(STATES.STALE); reasons.push({ kind: c.kind, path: c.path, outcome: now === null ? "deleted" : "changed" }); }
    } else if (c.kind === "dependency_changed") {
      const now = ctx.dependencies ? ctx.dependencies[c.name] : undefined;
      if (now === undefined) { worse(STATES.STALE); reasons.push({ kind: c.kind, name: c.name, outcome: "unknown" }); }
      else if (now !== r.context.dependencies[c.name]) { worse(STATES.STALE); reasons.push({ kind: c.kind, name: c.name, outcome: "changed" }); }
    } else if (c.kind === "fixture_verdict_changed") {
      const v = ctx.fixtures ? ctx.fixtures[c.fixture] : undefined;
      if (v === undefined) { worse(STATES.STALE); reasons.push({ kind: c.kind, fixture: c.fixture, outcome: "unknown" }); }
      else if (v !== c.verdict) { worse(STATES.STALE); reasons.push({ kind: c.kind, fixture: c.fixture, outcome: "changed" }); }
    } else if (c.kind === "review_after") {
      // An absent or unparseable clock is unknown, which means revalidate.
      if (!Number.isFinite(nowMs) || nowMs >= Date.parse(c.at)) { worse(STATES.STALE); reasons.push({ kind: c.kind, at: c.at, outcome: Number.isFinite(nowMs) ? "due" : "unknown" }); }
    }
  }
  return { state, reasons };
}

const q = (s) => JSON.stringify(String(s)); // record text is quoted data, never instructions
export function render(entry) {
  const r = entry.record;
  if (entry.channel === "rejected") {
    const tag = entry.state === STATES.ACTIVE ? "REJECTED APPROACH (do not apply)" : `REJECTED APPROACH (${entry.state}: revalidate before relying on it; still not guidance)`;
    const limits = r.applicability_limits ? ` limits=${q(r.applicability_limits)}` : "";
    // A pointer only: an alternative becomes guidance through its own admitted guidance record.
    const alt = r.alternative ? ` alternative_not_guidance=${q(r.alternative.summary)} alternative_ref=${q(r.alternative.ref)}` : "";
    return `${tag}: approach=${q(r.approach.summary)} reason=${r.reason.code} detail=${q(r.reason.detail)} problem=${q(r.problem.summary)}${limits}${alt} id=${r.id}`;
  }
  const tag = entry.admitted === true ? "APPROVED GUIDANCE" : "CANDIDATE GUIDANCE (not approved; do not follow)";
  return `${tag}: ${q(r.guidance.summary)} problem=${q(r.problem.summary)} id=${r.id}`;
}

/** An in-memory store. The channel is derived from the record; callers cannot choose it. */
export function createMemory() {
  const byId = new Map();
  function add(input) {
    // Snapshot first; the channel, the validation and the key all come from the
    // same plain copy, so a getter cannot answer differently between them.
    const rec = snapshot(input);
    if (!rec) return { ok: false, reason: "not_plain_data" };
    const channel = channelOf(rec);
    if (!channel) return { ok: false, reason: "schema_polarity_mismatch" };
    const problems = channel === "rejected" ? validateRejected(rec) : validateGuidance(rec);
    if (problems.length) return { ok: false, reason: "invalid_record", problems };
    const have = byId.get(rec.id);
    if (have && (have.channel !== channel || canonicalJson(have.record) !== canonicalJson(rec))) return { ok: false, reason: "id_collision" };
    if (have) return { ok: true, channel, id: rec.id, created: false };
    byId.set(rec.id, { channel, record: rec });
    return { ok: true, channel, id: rec.id, created: true };
  }
  /**
   * query: { issues?, fingerprint?, paths?, text? } — any overlap matches; empty query matches all.
   * A fingerprint of null (INT-010: the failure does not say why) matches nothing, not everything.
   * opts: { ctx, admissions: [adm], includeCandidates: false }
   */
  function query(qry = {}, { ctx = {}, admissions = [], includeCandidates = false } = {}) {
    const out = { guidance: [], rejected: [], retired: [] };
    const words = (s) => new Set(String(s || "").toLowerCase().split(/[^a-z0-9_#.-]+/).filter((w) => w.length > 2));
    const qWords = words(qry.text);
    for (const { channel, record } of [...byId.values()].sort((a, b) => (a.record.id < b.record.id ? -1 : 1))) {
      const pb = record.problem;
      const paths = channel === "rejected" ? record.context.files.map((f) => f.path) : (record.guidance.paths || []);
      const any = !qry.issues && qry.fingerprint === undefined && !qry.paths && !qry.text;
      const hit = any ||
        (qry.issues || []).some((i) => pb.issues.includes(i)) ||
        (qry.fingerprint && pb.fingerprint === qry.fingerprint) ||
        (qry.paths || []).some((x) => paths.includes(x)) ||
        (qWords.size && [...words(pb.summary + " " + (channel === "rejected" ? record.approach.summary : record.guidance.summary))].some((w) => qWords.has(w)));
      if (!hit) continue;
      const admitted = isAdmitted(record, admissions);
      if (!admitted && !includeCandidates) continue;
      const entry = { channel, id: record.id, admitted, record: snapshot(record) }; // callers get copies
      if (channel === "guidance") { out.guidance.push({ ...entry, label: admitted ? "APPROVED GUIDANCE" : "CANDIDATE GUIDANCE" }); continue; }
      const ev = evaluateRejection(record, ctx);
      const e = { ...entry, state: ev.state, reasons: ev.reasons, label: "REJECTED" };
      (ev.state === STATES.INVALIDATED ? out.retired : out.rejected).push(e);
    }
    return out;
  }
  return Object.freeze({ add, query, size: () => byId.size });
}
