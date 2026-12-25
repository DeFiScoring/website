// worker/lib/escrow.js
// ----------------------------------------------------------------------------
// The balances locked behind bridged tokens (#164): read as of a time, added
// up per bridged deployment, and checked again before publication.
// Schema: migrations/0074_escrow_observations.sql. Writer: appendEscrow in
// observations.js. Contract: docs/data-contracts/escrow-observations.md.
//
// Nothing here assumes a balance. A leg gets a total only when every account
// recorded for it has one usable, current figure; otherwise it gets a reason,
// and netting withholds the asset.
// ----------------------------------------------------------------------------

import { REASONS as NETTING_REASONS } from './supply-netting.js';

const IN_CHUNK = 90;
const USABLE = new Set(['observed', 'observed_zero']);

export const ESCROW_PROBLEMS = Object.freeze({
  notRecorded: 'escrow-not-recorded',
  otherDeployment: 'escrow-of-another-deployment',
  contradictory: 'escrow-contradicts-itself',
  unusable: 'escrow-unusable',
  shared: 'escrow-account-shared-between-legs',
  stale: 'escrow-stale',
});

/**
 * The newest rows of each account behind each bridged leg, as of `at` and as
 * known at `knownAt`. Rows tied at one instant are all kept, so an account
 * with two figures is seen as such. A schema older than 0074 has no recorded
 * escrow, which withholds; any other error is thrown.
 */
export async function readEscrows(db, { at, knownAt }) {
  try {
    return (await db.prepare(`SELECT * FROM (
        SELECT o.*, RANK() OVER (PARTITION BY o.bridged_deployment_id, o.escrow_account ORDER BY o.observed_at DESC) AS recency
          FROM escrow_observations o
         WHERE o.observed_at <= ? AND o.ingested_at <= ?
           AND NOT EXISTS (SELECT 1 FROM escrow_observations r WHERE r.supersedes = o.obs_id AND r.ingested_at <= ?)
      ) WHERE recency = 1 ORDER BY obs_id`).bind(at, knownAt, knownAt).all()).results || [];
  } catch (e) {
    if (/no such table: (main\.)?escrow_observations/.test(String(e?.message))) return [];
    throw e;
  }
}

const sum = (rows) => {
  const decimals = Math.max(...rows.map((r) => r.decimals));
  return { base: rows.reduce((t, r) => t + BigInt(r.amount_base) * 10n ** BigInt(decimals - r.decimals), 0n).toString(), decimals };
};
const byKey = (rows, key) => rows.reduce((m, r) => m.set(key(r), [...(m.get(key(r)) || []), r]), new Map());

/**
 * escrowTotals(rows, { backing, at, maxAgeMs })
 *   rows     readEscrows output
 *   backing  Map bridged deployment id -> Set of deployment ids its open
 *            bridged_from edge allows the escrow to be on
 * Returns Map bridged deployment id ->
 *   { base, decimals, observed_at, obs_ids } or { problem }.
 */
export function escrowTotals(rows, { backing, at, maxAgeMs }) {
  // One balance cannot back two legs. How a shared account divides between
  // them is not recorded anywhere, so neither leg gets a total from it.
  const claims = byKey(rows.filter((r) => r.amount_base !== '0'), (r) => `${r.escrow_deployment_id} ${r.escrow_account}`);
  const shared = new Set([...claims].filter(([, rs]) => new Set(rs.map((r) => r.bridged_deployment_id)).size > 1).map(([k]) => k));
  const legs = byKey(rows, (r) => r.bridged_deployment_id);
  const out = new Map();
  for (const [leg, allowed] of backing) {
    const mine = legs.get(leg) || [];
    const used = [];
    let problem = mine.length ? null : ESCROW_PROBLEMS.notRecorded;
    for (const same of byKey(mine, (r) => r.escrow_account).values()) {
      const [r] = same; // rows are in obs_id order: equal figures cite the lowest id
      if (same.some((x) => !allowed.has(x.escrow_deployment_id))) problem ??= ESCROW_PROBLEMS.otherDeployment;
      else if (same.some((x) => !USABLE.has(x.status))) problem ??= ESCROW_PROBLEMS.unusable;
      else if (same.some((x) => x.amount_base !== r.amount_base || x.decimals !== r.decimals)) problem ??= ESCROW_PROBLEMS.contradictory;
      else if (shared.has(`${r.escrow_deployment_id} ${r.escrow_account}`)) problem ??= ESCROW_PROBLEMS.shared;
      else if (at - r.observed_at > maxAgeMs) problem ??= ESCROW_PROBLEMS.stale;
      used.push(r);
    }
    out.set(leg, problem ? { problem }
      : { ...sum(used), observed_at: Math.min(...used.map((r) => r.observed_at)), obs_ids: used.map((r) => r.obs_id).sort() });
  }
  return out;
}

// ---- before publication ----------------------------------------------------------

const inputsOf = (r) => (typeof r.inputs === 'string' ? JSON.parse(r.inputs) : r.inputs) || {};
const bridgedEntries = (rows) => rows.filter((r) => r.rank != null)
  .flatMap((r) => (inputsOf(r).netted || []).filter((e) => e?.reason === NETTING_REASONS.bridgedLeg).map((e) => ({ r, e })));

/** The stored rows that ranked rows cite for their bridged legs: { minted, escrow }, Maps by obs_id. */
export async function loadCitedEscrows(db, rows) {
  const entries = bridgedEntries(rows);
  const load = async (table, ids) => {
    const m = new Map(), all = [...new Set(ids.filter((x) => typeof x === 'string'))].sort();
    for (let i = 0; i < all.length; i += IN_CHUNK) {
      const part = all.slice(i, i + IN_CHUNK);
      const { results } = await db.prepare(`SELECT * FROM ${table} WHERE obs_id IN (${part.map(() => '?').join(', ')})`).bind(...part).all();
      for (const o of results || []) m.set(o.obs_id, o);
    }
    return m;
  };
  return {
    minted: await load('supply_observations', entries.map(({ e }) => e.minted_obs_id)),
    escrow: await load('escrow_observations', entries.flatMap(({ e }) => e.escrow_obs_ids || [])),
  };
}

/**
 * Every bridged leg of a ranked row must be backed, exactly, by the escrow
 * rows it cites. Returns [{ subject_id, deployment_id, reason }]; empty is ok.
 */
export function unbackedLegs(header, rows, { supply, escrow }) {
  const at = Date.parse(header.snapshot_at), out = [];
  for (const { r, e } of bridgedEntries(rows)) {
    const minted = supply?.get(e.minted_obs_id);
    const ids = Array.isArray(e.escrow_obs_ids) ? e.escrow_obs_ids : [];
    const cited = ids.map((id) => escrow?.get(id));
    let reason = null;
    if (!ids.length || new Set(ids).size !== ids.length) reason = 'escrow-not-cited';
    else if (!minted || cited.some((o) => !o)) reason = 'observation-not-found';
    else if (minted.subject_type !== r.subject_type || minted.subject_id !== r.subject_id || (e.supply_obs_id != null && e.supply_obs_id !== e.minted_obs_id)
      || cited.some((o) => o.bridged_deployment_id !== e.deployment_id)) reason = 'foreign-observation';
    else if (new Set(cited.map((o) => o.escrow_account)).size !== cited.length) reason = 'account-cited-twice';
    else if (cited.some((o) => !USABLE.has(o.status) || o.observed_at > at)) reason = 'escrow-unusable';
    else {
      const locked = sum(cited), d = Math.max(locked.decimals, minted.decimals);
      const up = (base, decimals) => BigInt(base) * 10n ** BigInt(d - decimals);
      if (up(locked.base, locked.decimals) !== up(minted.amount_base, minted.decimals)) reason = 'escrow-and-minted-differ';
    }
    if (reason) out.push({ subject_id: r.subject_id, deployment_id: e.deployment_id ?? null, reason });
  }
  return out;
}
