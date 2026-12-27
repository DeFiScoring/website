/* Durable knowledge logs -> what INT-070, INT-068 and INT-071 read (#1138, #1136, #1139).
 *
 * Internal engineering-intelligence tooling only. Pure: no I/O, no clock.
 * `state` is what knowledge.mjs load() returns: { xw, ledger, adm }, the
 * INT-022 crosswalk, the INT-023 rights ledger and the INT-025 admission log.
 *
 * In those logs an item is named by its crosswalk id (`int:knowledge:...`),
 * not by its lesson id, and a signed notice names it that way too. A lesson
 * therefore has to be observed first (lessonObservation). Its crosswalk ids,
 * and those of its sources, travel with it as `record_ids`, so that revoking
 * any of them is noticed later as well.
 *
 * Nothing is decided here. Admission is read from the replayed log, never from
 * the item map beside it, and only with an approval that the INT-026 reviewer
 * gate allowed. Rights are asked of INT-023. What cannot be read is refused.
 */
import { namesOf, resolve } from "../lib/crosswalk.js";
import { evaluate } from "../lib/rights.js";
import { admissionRecord, replay } from "../lib/admission.mjs";
import { utcMs } from "../lib/utc-time.mjs";
import { canonicalJson, sha256Hex, verifyGeneration } from "./consolidate.mjs";

export const LESSON_SYSTEM = "intel-lesson";
export const TRAINING_REFUSALS = Object.freeze(["generation_invalid", "admission_log_invalid", "invalid_time"]);
export const TRAINING_EXCLUSIONS = Object.freeze(["contested", "avoid", "revoked", "rights_not_granted"]);

const shaOf = (v) => "sha256:" + sha256Hex(canonicalJson(v));
const lessonRef = (id) => ({ kind: "knowledge", system: LESSON_SYSTEM, uri: id });

/** The INT-022 observation that gives a lesson its crosswalk identity. */
export const lessonObservation = (lesson, { agent_id, observed_at }) => ({
  kind: "knowledge", agent_id, agent_ref: lesson.id, source: { system: LESSON_SYSTEM, uri: lesson.id },
  source_revision: lesson.digest, content_digest: lesson.digest, observed_at,
});

const group = (xw, ref) => { const r = resolve(xw, ref); return r.status === "resolved" ? namesOf(xw, r.canonical_id).canonical_ids : []; };
/** Replays the log, or null when it does not verify. */
function admitted(state) { try { return replay(state.adm.log); } catch { return null; } }
/** As INT-027 requires: the approval itself was allowed by the reviewer gate. */
const gated = (adm, item_id) => adm.log.findLast((e) => e.item_id === item_id && e.command === "approve" && e.outcome === "applied")?.gates?.reviewer === "allowed";
/** Every item of the rights question: the lesson and each source that is itself a crosswalk item. */
const rightsRefs = (xw, lesson) => [lessonRef(lesson.id), ...lesson.provenance.sources.filter((s) => resolve(xw, s).status === "resolved")];
const permitted = (state, lesson, use, at) => rightsRefs(state.xw, lesson).every((ref) => evaluate(state.ledger, state.xw, ref, use, at).permitted === true);

/**
 * The admissions, rights and revocations build() needs for these lessons.
 * Returns { ok: true, admissions, rights, revoked } or { ok: false, code }.
 */
export function lessonInputs(lessons, state) {
  const adm = admitted(state);
  if (!adm) return { ok: false, code: "admission_log_invalid" };
  const items = [...adm.items.values()];
  const byId = new Map(lessons.map((l) => [l.id, l]));
  const admissions = [];
  for (const l of byId.values()) {
    const own = group(state.xw, lessonRef(l.id));
    const record_ids = [...new Set([...own, ...l.provenance.sources.flatMap((s) => group(state.xw, s))])].sort();
    for (const item of items.filter((i) => own.includes(i.subject.id))) {
      if (item.state === "approved" && !gated(adm, item.item_id)) continue;
      admissions.push({ ...admissionRecord(adm, item.item_id), id: l.id, record_ids });
    }
  }
  return {
    ok: true, admissions,
    rights: (id, use, at) => (byId.has(id) && permitted(state, byId.get(id), use, at) ? "granted" : "denied"),
    // An item revoked in the log counts at once, before a notice about it is published.
    revoked: [...new Set(items.filter((i) => i.state === "revoked").map((i) => i.subject.id))].sort(),
  };
}

/**
 * INT-071 training items of one generation: consolidated `do` lessons that
 * nothing has revoked and whose `training` right (never `rag`) is granted, for
 * the lesson and for each source in the crosswalk. It selects digests; it
 * builds no dataset and approves nothing.
 */
export function trainingSet(generation, state, { at, notice = null }) {
  if (!Number.isFinite(utcMs(at))) return { ok: false, code: "invalid_time" };
  const inputs = lessonInputs((Array.isArray(generation?.lessons) ? generation.lessons : []).map((e) => e?.lesson).filter((l) => l?.id && Array.isArray(l.provenance?.sources)), state);
  if (!inputs.ok) return { ok: false, code: inputs.code };
  if (verifyGeneration(generation, notice).length) return { ok: false, code: "generation_invalid" };
  const revoked = new Set(inputs.revoked), items = [], excluded = [];
  for (const e of generation.lessons) {
    const admission = inputs.admissions.find((a) => a.id === e.id && a.state === "admitted" && a.digest === e.digest);
    const reason = e.status !== "consolidated" ? "contested" : e.polarity !== "do" ? "avoid"
      : !admission || [...e.record_ids, ...admission.record_ids].some((id) => revoked.has(id)) ? "revoked"
      : inputs.rights(e.id, "training", at) !== "granted" ? "rights_not_granted" : null;
    if (reason) excluded.push({ id: e.id, reason }); else items.push(e.digest);
  }
  items.sort();
  const rights_evidence = shaOf({ at, use: "training", generation: generation.digest, items, excluded });
  return { ok: true, items, excluded, training: {
    items_digest: items.length ? shaOf(items) : null, item_count: items.length, rights_use: "training",
    ...(items.length ? { rights_status: "cleared", rights_evidence: [rights_evidence] } : { rights_status: "pending" }),
  } };
}

const latest = (c) => c.revisions.reduce((a, b) => (Date.parse(b.observed_at) >= Date.parse(a.observed_at) ? b : a));

/**
 * INT-068 knowledge items from the admission log. skillsOf(subject) names the
 * registered skills an item is about. An item counts as admitted only while it
 * is approved, through the reviewer gate, and may still be retrieved (`rag`).
 * Returns { ok: true, knowledge, resolveSource } or { ok: false, code }.
 */
export function gapKnowledge(state, { at, skillsOf }) {
  const adm = admitted(state);
  if (!adm) return { ok: false, code: "admission_log_invalid" };
  const knowledge = [...adm.items.values()].map((i) => {
    const c = state.xw.canonicals.get(i.subject.id);
    const usable = i.state === "approved" && gated(adm, i.item_id) && evaluate(state.ledger, state.xw, i.subject.id, "rag", at).permitted === true;
    return {
      id: i.item_id, skills: skillsOf(i.subject), admitted: usable, verified_at: i.state === "approved" ? i.decided_at : null,
      source: c ? { kind: c.kind, system: c.source.system, uri: c.source.uri } : null,
      // An approved digest that no observation has is not the current one.
      revision: c ? (c.revisions.findLast((r) => r.content_digest === i.digest)?.source_revision ?? "unobserved") : null,
    };
  });
  const resolveSource = (source) => {
    const r = resolve(state.xw, source);
    const id = state.xw.sources.get(`${source.kind}|${source.system}|${source.uri}`);
    return r.status === "resolved" ? { status: "resolved", revision: latest(state.xw.canonicals.get(id)).source_revision } : { status: r.status };
  };
  return { ok: true, knowledge, resolveSource };
}
