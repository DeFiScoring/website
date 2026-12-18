// Wallet-flow chart points traced to the economic transaction (#852, parent #843).
//
// A chart is drawn from one reconcile() result (flow-reconcile/1). Every point
// carries a stable id and the chain:tx:event references it stands for. A
// selection names the point and the manifest it was drawn from; resolving it
// returns the cited economic transaction (a swap's member input and output
// with every leg) or the single classified movement, never an aggregate of
// pool legs. A selection made on another manifest (a replaced branch, a
// correction, a refreshed chart) is refused as stale instead of being matched
// to whatever now sits at the same position. Pure: no storage, no network.

import { hashOf } from './pi-hash.js';

const CLASSES = [
  ['internal', 'internal_transfer'],
  ['contributions', 'contribution'],
  ['withdrawals', 'withdrawal'],
  ['unresolved', 'unresolved'],
  ['costs', 'cost'],
  ['quarantine', 'quarantine'],
];

const pointId = (kind, key) => 'pt_' + hashOf({ kind, key }).slice(7, 23);

/** Chart points for one reconcile() result. Order and ids are independent of input order. */
export function chartPoints(result) {
  const points = [];
  for (const e of result.economic) {
    const cites = result.legs.filter((l) => l.route_id === e.route_id).map((l) => l.ref);
    points.push({ point_id: pointId('swap', e.route_id), kind: 'swap', asset_id: e.gave.asset_id, amount: e.gave.amount, cites });
  }
  for (const [field, kind] of CLASSES) {
    for (const x of result[field]) {
      points.push({ point_id: pointId(kind, `${x.ref}|${x.kind ?? ''}`), kind, asset_id: x.asset_id ?? null, amount: x.amount ?? null, cites: [x.ref] });
    }
  }
  points.sort((a, b) => (a.point_id < b.point_id ? -1 : 1));
  return { manifest_hash: result.manifest_hash, points };
}

/**
 * Resolve a chart selection { manifest_hash, point_id } against the result it
 * was drawn from. Returns { ok, kind, transaction, evidence } or a refusal.
 */
export function resolveSelection(result, selection) {
  if (!selection || selection.manifest_hash !== result.manifest_hash) return { ok: false, code: 'stale_selection' };
  const p = chartPoints(result).points.find((x) => x.point_id === selection.point_id);
  if (!p) return { ok: false, code: 'not_found' };
  if (p.kind === 'swap') {
    const e = result.economic.find((x) => pointId('swap', x.route_id) === p.point_id);
    const legs = result.legs.filter((l) => l.route_id === e.route_id);
    return {
      ok: true, kind: 'swap',
      transaction: { route_id: e.route_id, gave: e.gave, received: e.received, hops: e.hops, legs },
      evidence: legs.map((l) => l.ref),
      venue_detail: { pool_leg_inputs_total: e.pool_leg_inputs_total, note: e.note },
    };
  }
  const field = CLASSES.find(([, k]) => k === p.kind)[0];
  const row = result[field].find((x) => pointId(p.kind, `${x.ref}|${x.kind ?? ''}`) === p.point_id);
  return { ok: true, kind: p.kind, transaction: row, evidence: [row.ref] };
}
