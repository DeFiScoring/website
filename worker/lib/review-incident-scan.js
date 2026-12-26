/**
 * worker/lib/review-incident-scan.js — raises reviewer incidents from
 * published records (#232). Runs daily when REVIEW_INCIDENTS_ENABLED is
 * "true". Contract: docs/data-contracts/incidents.md, "Sources".
 *
 * Each time a cohort's current snapshot changed, the new one is compared with
 * the one it replaced, subject by subject:
 *   rating_changed     both rated, different band
 *   coverage_lost      rated before, not rated or not in the snapshot now
 *   coverage_restored  the reverse. It joins an incident that is still active;
 *                      on its own it opens none. If the band differs from the
 *                      last one published before the gap, it is rating_changed
 * A new snapshot that restates the old one, or an earlier one that was made
 * current again, is marked `published_as` on each event: the figure changed
 * because we changed it, which is not a market movement.
 * Each recorded override that ran out unrevoked is `override_expired`.
 *
 * Customers' alert rules and deliveries are not read: they are private to the
 * account, and what they fire on is these same published records.
 */

import { groupIncidents, attribute, evidenceDiff } from "./incidents.js";
import { D1IncidentStore } from "./review-incidents-d1.js";
import { getSnapshot } from "./snapshot.js";
import { lineageChain } from "./lineage.js";
import { decide, BAND_KEYS } from "./asset-bands.js";
import { applyOverrides } from "./overrides.js";
import { overrideRows, overrideRowState } from "./review-queue-producers.js";

export const ACTOR = "producer:scheduled:review-incidents";
export const GROUP_WINDOW_MS = 30 * 60_000;
export const POINTERS_PER_RUN = 20;
/** An override that ran out longer ago than this is not raised, so switching the scan on does not raise old ones. */
export const EXPIRED_WITHIN_MS = 7 * 86400_000;
const CONTEXT = "publication_context";
const missingTable = (e) => /no such table/i.test(String(e?.message || e));
const ms = (t) => (typeof t === "number" ? t : Date.parse(t));
const key = (s) => `${s.type}|${s.id}`;
const rated = (i) => i?.state === "rated";

/* ---------- what changed ---------- */

/** Provisional severities (docs/data-contracts/incidents.md); #225 owns the policy. */
function ratingSeverity(before, after) {
  const by = BAND_KEYS.indexOf(after.overall.band) - BAND_KEYS.indexOf(before.overall.band);
  return by >= 2 ? "critical" : by > 0 ? "warning" : "info";
}

/**
 * How the new figure came to be current: null for the next scheduled one,
 * "restated" for a revision (with its published reason), "rolled_back" when a
 * snapshot that had been current before was put back.
 */
export function publishedAs(after, earlier = []) {
  const s = after.snapshot;
  if (earlier.includes(s.snapshot_id)) return { published_as: "rolled_back" };
  return s.revision_of ? { published_as: "restated", revises: s.revision_of, revision_reason: s.revision_reason ?? null } : null;
}

/** Events between two published snapshots of one cohort. */
export function snapshotEvents(before, after, pointer, how = publishedAs(after)) {
  const was = new Map(before.items.map((i) => [key(i.subject), i])), is = new Map(after.items.map((i) => [key(i.subject), i]));
  const events = [];
  for (const k of [...new Set([...was.keys(), ...is.keys()])].sort()) {
    const b = was.get(k), a = is.get(k), s = (a ?? b).subject;
    let type, severity;
    if (rated(b) && rated(a)) { if (b.overall.band === a.overall.band) continue; type = "rating_changed"; severity = ratingSeverity(b, a); }
    else if (rated(b)) { type = "coverage_lost"; severity = "warning"; }
    else if (b && rated(a)) { type = "coverage_restored"; severity = "info"; }
    else continue;
    events.push({ id: `pub:${pointer.event_id}:${type}:${k}`, type, subject: s.id, subject_type: s.type, class: (a ?? b).class_label ?? null, at: ms(pointer.at), severity,
      cohort_id: pointer.cohort_id, before_snapshot_id: before.snapshot.snapshot_id, after_snapshot_id: after.snapshot.snapshot_id,
      reasons: type === "coverage_lost" ? (a ? a.reasons : ["not_in_snapshot"]) : [], ...how });
  }
  return events;
}

/** A rating that is back is compared with the last one published, or a move during the gap would go unseen. */
async function acrossGap(db, event, pointer, after) {
  const last = await db.prepare(`SELECT i.snapshot_id, i.item_json FROM risk_snapshot_pointer_events p JOIN risk_snapshot_items i ON i.snapshot_id = p.snapshot_id
      WHERE p.cohort_id = ? AND p.event_id < ? AND i.subject_type = ? AND i.subject_id = ? AND i.state = 'rated' ORDER BY p.event_id DESC LIMIT 1`)
    .bind(pointer.cohort_id, pointer.event_id, event.subject_type, event.subject).first();
  const was = last && JSON.parse(last.item_json), is = after.items.find((i) => i.subject.id === event.subject && i.subject.type === event.subject_type);
  const out = { ...event, restores: true };
  return was && was.overall.band !== is.overall.band
    ? { ...out, type: "rating_changed", severity: ratingSeverity(was, is), before_snapshot_id: last.snapshot_id } : out;
}

/* ---------- attribution from recorded lineage ---------- */

/** One side of the comparison, or null when the subject is not in the snapshot. */
export async function snapshotSide(db, snapshot_id, subject_type, subject_id) {
  const row = await db.prepare("SELECT evaluation_id, version_id, state, item_json FROM risk_snapshot_items WHERE snapshot_id = ? AND subject_type = ? AND subject_id = ?")
    .bind(snapshot_id, subject_type, subject_id).first();
  if (!row) return null;
  const item = JSON.parse(row.item_json);
  const chain = row.evaluation_id && item.decision_inputs ? await lineageChain(db, row.evaluation_id, { published_only: true }) : null;
  const inputs = {}, evidence = [];
  for (const f of chain?.features || []) {
    inputs[f.feature_key] = { status: f.status, value: { feature_id: f.feature_id, feature_key: f.feature_key, value_text: f.value_text, status: f.status, computed_at: f.computed_at, window_end: f.window.end } };
    for (const o of f.observations) evidence.push({ id: `${f.feature_key}/${o.source_id}/${o.metric_key}`, source: o.source_id, as_of: o.observed_at, status: o.observation_status ?? o.status, value: o.value_text });
  }
  if (chain) {
    const { dimensions, ...context } = item.decision_inputs;
    inputs[CONTEXT] = { status: "observed", value: { ...context, caps: (item.overrides || []).filter((m) => m.kind === "cap_dimension") } };
  }
  return {
    snapshot_id, model_version: row.version_id, state: row.state, rating: item.overall?.severity ?? null, band: item.overall?.band ?? null,
    dimensions: dimensionsOf(item.dimensions), lineage: chain && chain.features.length ? { inputs } : null, evidence,
  };
}
const dimensionsOf = (dims) => Object.fromEntries((dims || []).filter((d) => d.state === "assessed").map((d) => [d.key, d.severity]));

/**
 * evaluate(model_version, inputs) for attribute(): the version's evaluator and
 * parameters on recorded inputs, then decide(), as reconstruct() does. Throws
 * when there is no evaluator or no rating, which attribute() reports.
 */
export async function evaluatorFor(db, evaluators, versions) {
  const known = new Map();
  for (const id of new Set(versions.filter(Boolean))) {
    const v = await db.prepare("SELECT family_id, params_json FROM model_versions WHERE version_id = ?").bind(id).first();
    if (v) known.set(id, { params: JSON.parse(v.params_json), run: evaluators?.[v.family_id] });
  }
  return (version, values) => {
    const m = known.get(version), context = values[CONTEXT];
    if (typeof m?.run !== "function") throw new Error("no evaluator for this model");
    if (!context) throw new Error("the publication context is not recorded");
    const { caps, ...decision } = context;
    const features = Object.keys(values).filter((k) => k !== CONTEXT).map((k) => values[k]);
    const dims = applyOverrides(m.run(m.params, features), caps).dims;
    const out = decide({ ...decision, dimensions: dims.map((d) => ({ key: d.key, state: d.state, severity: d.severity ?? null, as_of: d.as_of || null })) }, m.params);
    if (!out.overall) throw new Error("the model gives no rating for these inputs");
    return { rating: out.overall.severity, dimensions: dimensionsOf(out.dimensions) };
  };
}

/** The two sides, their attribution and their evidence difference: for the scan, and for a report (incident-report.js). */
export async function compare(db, evaluators, event, first, asserted) {
  const before = await snapshotSide(db, first, event.subject_type, event.subject);
  const after = await snapshotSide(db, event.after_snapshot_id, event.subject_type, event.subject);
  const strip = (s) => { if (!s) return null; const { evidence, ...rest } = s; return rest; };
  const out = { snapshots: { before: strip(before), after: strip(after) }, attribution: null, evidence_diff: before?.lineage && after?.lineage ? evidenceDiff(before.evidence, after.evidence) : null };
  // A coverage incident says nothing about the rating, so it carries no attribution.
  if (asserted && before?.rating != null && after?.rating != null) {
    out.attribution = attribute(before, after, await evaluatorFor(db, evaluators, [before.model_version, after.model_version]));
  }
  return out;
}

/* ---------- storing ---------- */

/** "created", "joined", "known" or "ignored". */
export async function raise(store, evaluators, event, now) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await store.hasEvent(event.id)) return "known";
    const active = await store.active(event.subject_type, event.subject);
    if (active && ((event.restores && active.events.some((e) => e.type === "coverage_lost")) ||
        (event.type !== "coverage_restored" && event.at >= active.opened_at && event.at - active.last_event_at <= GROUP_WINDOW_MS))) {
      const events = [...active.events, event];
      // A restoration can come days later: what it says is kept apart from the window rule.
      const [g] = groupIncidents(events, { window_ms: Infinity });
      const pair = events.filter((e) => e.after_snapshot_id && e.cohort_id === event.cohort_id);
      const to = { ...active, ...g, id: active.id, subject: active.subject, version: active.version + 1, status: active.status };
      if (event.after_snapshot_id && pair[0].id === events.find((e) => e.after_snapshot_id)?.id) Object.assign(to, await compare(store.db, evaluators, event, pair[0].before_snapshot_id, g.rating_change_asserted));
      const entry = { incident_id: active.id, action: "event_added", actor: ACTOR, at: now, event_id: event.id,
        before: { status: active.status, version: active.version }, after: { status: active.status, version: to.version } };
      if (await store.join(active, to, event, entry)) return "joined";
      continue;                                   // a reviewer acted in between: read again
    }
    if (event.type === "coverage_restored") return "ignored";
    const [g] = groupIncidents([event]);
    const made = { ...g, subject_type: event.subject_type, class: event.class ?? null, ...(event.after_snapshot_id ? await compare(store.db, evaluators, event, event.before_snapshot_id, g.rating_change_asserted) : {}) };
    await store.create(made, event, { incident_id: made.id, action: "create", actor: ACTOR, at: now, event_id: event.id, after: { status: "open", version: 1 } });
    return "created";
  }
  throw new Error("the incident kept changing");
}

async function snapshotPairs(db, store) {
  const { results } = await db.prepare("SELECT event_id, cohort_id, snapshot_id, at FROM risk_snapshot_pointer_events ORDER BY event_id").all();
  const by = new Map();
  for (const p of results) by.set(p.cohort_id, [...(by.get(p.cohort_id) || []), p]);
  const pairs = [];
  for (const [cohort, list] of by) {
    const seen = await store.cursor(cohort);
    // First run for a cohort: only its latest change. Older history is not turned into incidents.
    const from = seen == null ? list.length - 1 : list.findIndex((p) => p.event_id > seen);
    if (from >= 0) for (let i = from; i < list.length; i++) pairs.push({ before: list[i - 1] ?? null, pointer: list[i], earlier: list.slice(0, i).map((p) => p.snapshot_id) });
  }
  return pairs.sort((a, b) => a.pointer.event_id - b.pointer.event_id);
}

/** The scheduled job; the result shape is the one runScheduledJob records. */
export async function scanReviewIncidents(env, { now = Date.now(), evaluators } = {}) {
  const db = env.HEALTH_DB;
  if (!db) return { ok: true, skipped: true, reason: "no_database" };
  const store = new D1IncidentStore(db);
  try { await store.cursor("-"); await store.recorded("-", 0); }
  catch (e) { if (missingTable(e)) return { ok: true, skipped: true, reason: "review_incident_tables_missing" }; throw e; }

  const n = { created: 0, joined: 0, known: 0, ignored: 0 };
  let attempted = 0, failed = 0;
  const errors = [];
  const fail = (what, e) => { failed++; errors.push({ what, error: String(e?.message || e).slice(0, 200) }); };
  const one = async (event) => { attempted++; n[await raise(store, evaluators, event, now)]++; };

  const pairs = await snapshotPairs(db, store);
  const stopped = new Set();
  for (const { before, pointer, earlier } of pairs.slice(0, POINTERS_PER_RUN)) {
    if (stopped.has(pointer.cohort_id)) continue;
    try {
      if (before && before.snapshot_id !== pointer.snapshot_id) {
        const b = await getSnapshot(db, before.snapshot_id), a = await getSnapshot(db, pointer.snapshot_id);
        // Snapshots are immutable, so one that fails its hashes will fail again: say so and go on.
        if (b.status !== "ok" || a.status !== "ok") fail(`snapshot ${b.status !== "ok" ? before.snapshot_id : pointer.snapshot_id}`, b.status !== "ok" ? b.status : a.status);
        else for (const e of snapshotEvents(b, a, pointer, publishedAs(a, earlier))) await one(e.type === "coverage_restored" ? await acrossGap(db, e, pointer, a) : e);
      }
      await store.advance(pointer.cohort_id, pointer.event_id, now);
    } catch (e) { stopped.add(pointer.cohort_id); fail(`cohort ${pointer.cohort_id}`, e); }   // the cursor stays: tried again next run
  }

  const unavailable = [];
  try {
    for (const o of await overrideRows(db)) {
      const at = ms(o.expires_at);
      if (overrideRowState(o, now) !== "expired" || now - at > EXPIRED_WITHIN_MS) continue;
      try { await one({ id: `override:${o.override_id}:expired`, type: "override_expired", subject: o.subject_id, subject_type: o.subject_type, at, severity: "info", override_id: o.override_id }); }
      catch (e) { fail(`override ${o.override_id}`, e); }
    }
  } catch (e) { if (missingTable(e)) unavailable.push("risk_overrides"); else throw e; }

  const capped = pairs.length > POINTERS_PER_RUN;
  return { ok: failed === 0, ...(capped ? { outcome: "aborted" } : {}), attempted, succeeded: attempted - failed, failed, ...n, capped, feeds_unavailable: unavailable,
    ...(errors.length ? { errors: errors.slice(0, 10) } : {}) };
}
