// worker/lib/ratings-in-force.js — the published rating of every asset at one date (#217, #219).
// ----------------------------------------------------------------------------
// The same choice as the evidence read (handlers/v1/evidence.js selectSnapshot),
// made for all assets at once, so a list and an asset's own page agree:
//   no date   the newest snapshot that is some cohort's current one and holds the asset
//   a date    the newest snapshot holding the asset, with as-of and publication by then
//
// A snapshot is read whole and verified. One that fails throws: a list with
// some ratings missing would read as "not rated".
// ----------------------------------------------------------------------------

import { currentPointer, getSnapshot } from './snapshot.js';

const ORDER = 's.as_of DESC, s.published_at DESC, s.snapshot_id';

/**
 * The rating fields of one public snapshot item. A figure and a band only when it is rated.
 * `overridden` is there, and true, when an override applies (#184). Which one, and why, is on the asset's own page.
 */
export function ratingOf(i) {
  const rated = i.state === 'rated' && i.overall?.severity != null;
  return { status: i.state, value: rated ? i.overall.severity : null, band: rated ? i.overall.band : null, withheld_reason: i.reasons?.[0] ?? null,
    confidence: i.overall?.confidence ?? null, coverage: i.coverage?.value ?? null, horizon: rated ? i.overall.horizon ?? null : null,
    as_of: i.as_of, model_version: i.model_version, snapshot_id: i.snapshot_id,
    ...(i.overrides?.length ? { overridden: true } : {}) };
}

/** Map of asset id → public snapshot item. `atMs` null means now, by each cohort's pointer. */
export async function ratingsInForce(db, atMs = null) {
  let picks;
  if (atMs == null) {
    const { results } = await db.prepare("SELECT DISTINCT cohort_id FROM risk_snapshots WHERE state = 'published'").all();
    const ids = [];
    for (const { cohort_id } of results) { const p = await currentPointer(db, cohort_id); if (p) ids.push(p.snapshot_id); }
    if (!ids.length) return new Map();
    picks = (await db.prepare(`SELECT i.subject_id, s.snapshot_id FROM risk_snapshots s JOIN risk_snapshot_items i ON i.snapshot_id = s.snapshot_id
      WHERE s.state = 'published' AND i.subject_type = 'asset' AND s.snapshot_id IN (SELECT value FROM json_each(?)) ORDER BY ${ORDER}`).bind(JSON.stringify(ids)).all()).results;
  } else {
    const at = new Date(atMs).toISOString();
    picks = (await db.prepare(`SELECT subject_id, snapshot_id FROM (
        SELECT i.subject_id, s.snapshot_id, ROW_NUMBER() OVER (PARTITION BY i.subject_id ORDER BY ${ORDER}) AS n
          FROM risk_snapshots s JOIN risk_snapshot_items i ON i.snapshot_id = s.snapshot_id
         WHERE s.state = 'published' AND i.subject_type = 'asset' AND julianday(s.as_of) <= julianday(?) AND julianday(s.published_at) <= julianday(?))
      WHERE n = 1`).bind(at, at).all()).results;
  }
  const chosen = new Map();
  for (const p of picks) if (!chosen.has(p.subject_id)) chosen.set(p.subject_id, p.snapshot_id);
  const out = new Map();
  for (const id of new Set(chosen.values())) {
    const got = await getSnapshot(db, id);
    if (got.status !== 'ok') throw new Error(`risk snapshot: ${got.status}`);
    for (const i of got.items) if (i.subject.subject_type === 'asset' && chosen.get(i.subject.subject_id) === id) out.set(i.subject.subject_id, i);
  }
  return out;
}
