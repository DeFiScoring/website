/**
 * worker/lib/incident-report.js — the report made from a reviewer incident
 * (#232, #234). Contract: docs/data-contracts/incidents.md, "Reports".
 *
 * A report says how the incident stood at its own `created_at`. Everything in
 * it is read back from records that cannot change: the incident's events and
 * history (append-only, migrations 0053 and 0073) and the published snapshots.
 * The incident row itself is not read, because a later event changes it. So
 * the same id and time give the same bytes, however far the incident has moved
 * on, and one path makes the report and rebuilds it.
 *
 * Who acted is left out: the history of the incident has that.
 *
 *   incidentReportSource(db, evaluators, { incident_id, created_at })
 *     → { inputs, attribution, loadIncident, incidentBuilder } | null
 */

import { groupIncidents } from "./incidents.js";
import { compare } from "./review-incident-scan.js";
import { D1IncidentStore } from "./review-incidents-d1.js";
import { getSnapshot } from "./snapshot.js";

export const INCIDENT_REPORT_SCHEMA = "incident-report/1";
/** What a reviewer decided. Assignment, replays and earlier reports are not part of the case. */
const DECISIONS = new Set(["acknowledge", "disposition", "reopen"]);
const uniq = (list) => [...new Set(list.filter(Boolean))].sort();

export async function incidentReportSource(db, evaluators, { incident_id, created_at }) {
  const store = new D1IncidentStore(db), cutoff = Date.parse(created_at);
  const past = (await store.history(`incident:${incident_id}`)).map((h) => h.entry).filter((e) => !e.refused && e.at < cutoff);
  const stored = new Map((await store.events(incident_id)).map((e) => [e.id, e]));
  const events = past.filter((e) => e.event_id).map((e) => stored.get(e.event_id));
  if (!events.length || events.includes(undefined)) return null;

  const cited = uniq(events.flatMap((e) => [e.before_snapshot_id, e.after_snapshot_id]));
  // A snapshot that is gone, or fails its hashes, is named. Nothing replaces it.
  let gone = null;
  for (const id of cited) if ((await getSnapshot(db, id)).status !== "ok") { gone = id; break; }

  // As the scan does it: the first published change opens the comparison, and later ones of that cohort move its end.
  const first = events.find((e) => e.after_snapshot_id);
  const last = first && events.filter((e) => e.after_snapshot_id && e.cohort_id === first.cohort_id).at(-1);
  const [group] = groupIncidents(events, { window_ms: Infinity });
  const upTo = last && groupIncidents(events.slice(0, events.indexOf(last) + 1), { window_ms: Infinity })[0];
  const change = last && !gone ? await compare(db, evaluators, last, first.before_snapshot_id, upTo.rating_change_asserted) : { snapshots: null, attribution: null, evidence_diff: null };
  const { before = null, after = null } = change.snapshots || {};

  const facts = { incident_id, gone, events, group, past, before, after, attribution: change.attribution, evidence_diff: change.evidence_diff };
  return {
    inputs: { incident_id, snapshot_ids: cited, model_versions: uniq([before?.model_version, after?.model_version]) },
    attribution: change.attribution,
    loadIncident: (id) => (id === incident_id ? facts : null),
    incidentBuilder: { build },
  };
}

const side = (s) => s && { snapshot_id: s.snapshot_id, model_version: s.model_version, state: s.state, rating: s.rating, band: s.band, dimensions: s.dimensions };
const iso = (t) => (t == null ? null : new Date(t).toISOString());

/** The typed snapshot. Missing values stay null, and an unavailable attribution keeps its reason. */
function build(f, { created_at }) {
  const { events: [e0] } = f;
  return {
    schema_version: INCIDENT_REPORT_SCHEMA,
    generated_at: created_at,
    incident: {
      id: f.incident_id, subject: { type: e0.subject_type, id: e0.subject }, class: e0.class ?? null,
      kind: f.group.kind, rating_change_asserted: f.group.rating_change_asserted, severity: f.group.severity,
      status: f.past.filter((e) => e.after?.status).at(-1).after.status,
      opened_at: iso(f.group.opened_at), last_event_at: iso(f.group.last_event_at),
    },
    events: f.events.map((e) => ({ id: e.id, type: e.type, at: iso(e.at), severity: e.severity ?? null, cohort_id: e.cohort_id ?? null,
      before_snapshot_id: e.before_snapshot_id ?? null, after_snapshot_id: e.after_snapshot_id ?? null, reasons: e.reasons ?? [],
      published_as: e.published_as ?? null, revises: e.revises ?? null, revision_reason: e.revision_reason ?? null })),
    before: side(f.before), after: side(f.after),
    attribution: f.attribution, evidence_diff: f.evidence_diff,
    decisions: f.past.filter((e) => DECISIONS.has(e.action)).map((e) => ({ action: e.action, at: iso(e.at), role: e.role ?? null,
      from: e.before?.status ?? null, to: e.after?.status ?? null, code: e.code ?? null, reason: e.reason ?? null, follow_up_at: iso(e.follow_up_at) })),
  };
}
