/**
 * worker/lib/asset-watchlist-read.js — what an asset watchlist shows for each
 * item (#226, #719): the published rating now, the one published when the asset
 * was added, and the one published at the previous visit.
 *
 * "Published at a time" is the newest snapshot, over all cohorts, that was
 * current at that time and holds the asset. It is read from the append-only
 * pointer log, so a later correction does not rewrite what the user saw; the
 * earlier figure is marked `corrected` instead.
 *
 * A figure is never filled in: no snapshot, a snapshot that fails its hashes
 * and a withdrawn model each give no value and say why.
 */
import { getItems, RISK_QUANTITY } from "./snapshot.js";

const ASSET = "asset";
const ms = (t) => (typeof t === "number" ? t : Date.parse(t));

/** A published item as the rating object of the rating citation (assets/js/rating-citation.js). */
export function ratingOf(found) {
  const it = found.item, rated = it.state === "rated" && Number.isFinite(it.overall?.severity) && !it.model_withdrawn;
  return {
    status: it.state, value: rated ? it.overall.severity : null, band: rated ? it.overall.band : null,
    withheld_reason: it.model_withdrawn ? "model_withdrawn" : rated ? null : it.reasons?.[0] ?? null,
    horizon: it.overall?.horizon ?? null, as_of: it.as_of, snapshot_id: it.snapshot_id, model_version: it.model_version,
    ...(rated ? { quantity: RISK_QUANTITY, direction: "higher_is_more_risk" } : {}), // #174
    ...(found.superseded ? { corrected: true } : {}),
  };
}

/** Snapshot ids that were current at `at`, newest first: one per cohort. `log` is in event order. */
function currentAt(log, at) {
  const by = new Map();
  for (const p of log) if (ms(p.at) <= at) by.set(p.cohort_id, p);
  return [...by.values()].sort((a, b) => ms(b.at) - ms(a.at) || b.event_id - a.event_id).map((p) => p.snapshot_id);
}

/**
 * Adds rating, rating_at_added, rating_at_last_visit, critical_condition,
 * coverage_state and coverage_since to each item of `lists`.
 * If the published ratings cannot be read, each item gets
 * `rating_unavailable: <reason>` and no rating fields, so that the page never
 * says "no rating published" for a failed read.
 */
export async function withRatings(db, lists, { now, lastVisitAt = null } = {}) {
  const items = lists.flatMap((l) => l.items);
  if (!items.length) return lists;
  let read;
  try { read = await ratingsFor(db, items, now, lastVisitAt); }
  catch (e) {
    console.warn("[asset-watchlist] ratings could not be read:", String(e?.message || e).slice(0, 200));
    read = () => ({ rating_unavailable: "store_unavailable" });
  }
  return lists.map((l) => ({ ...l, items: l.items.map((i) => ({ ...i, ...read(i) })) }));
}

async function ratingsFor(db, items, now, lastVisitAt) {
  const { results: log } = await db.prepare("SELECT event_id, cohort_id, snapshot_id, at FROM risk_snapshot_pointer_events ORDER BY event_id").all();
  const sets = new Map(), at = (t) => { if (!sets.has(t)) sets.set(t, currentAt(log, t)); return sets.get(t); };
  const times = (i) => ({ rating: now, rating_at_added: ms(i.added_at), ...(lastVisitAt == null ? {} : { rating_at_last_visit: lastVisitAt }) });
  for (const i of items) Object.values(times(i)).forEach(at);
  const found = await getItems(db, [...new Set([...sets.values()].flat())], ASSET, [...new Set(items.map((i) => i.asset_id))]);
  const pick = (id, t) => { for (const s of at(t)) { const f = found.get(`${s}|${id}`); if (f) return f; } return null; };

  const lost = new Map();
  const view = new Map(items.map((i) => {
    const out = {};
    for (const [k, t] of Object.entries(times(i))) {
      const f = pick(i.asset_id, t);
      if (f?.status === "integrity_error") return [i, { rating_unavailable: "integrity_error" }];
      out[k] = f ? ratingOf(f) : null;
      if (k === "rating") out.critical_condition = f?.item.critical_condition ?? null;
    }
    if (out.rating?.value == null) lost.set(i.asset_id, null);
    return [i, { ...out, coverage_state: "ok", coverage_since: null }];
  }));
  // Rated before and not now: since the publication that followed the last rated one.
  if (lost.size) {
    const { results } = await db.prepare(`SELECT i.subject_id, p.cohort_id, MAX(p.event_id) AS event_id FROM risk_snapshot_pointer_events p JOIN risk_snapshot_items i ON i.snapshot_id = p.snapshot_id
      WHERE i.subject_type = ? AND i.state = 'rated' AND i.subject_id IN (SELECT value FROM json_each(?)) GROUP BY i.subject_id, p.cohort_id ORDER BY event_id`).bind(ASSET, JSON.stringify([...lost.keys()])).all();
    for (const r of results) lost.set(r.subject_id, log.find((p) => p.cohort_id === r.cohort_id && p.event_id > r.event_id)?.at ?? null);
    for (const [i, v] of view) if (v.coverage_state && lost.get(i.asset_id)) Object.assign(v, { coverage_state: "lost", coverage_since: lost.get(i.asset_id) });
  }
  return (i) => view.get(i);
}
