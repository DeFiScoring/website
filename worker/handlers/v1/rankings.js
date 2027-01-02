// worker/handlers/v1/rankings.js — capitalization, rank and history reads, /api/v1 (#166).
// ----------------------------------------------------------------------------
// Contract: docs/data-contracts/read-api-v1.md, "Rankings and capitalization".
//
//   GET /api/v1/rankings/{cohort}                    current / ?snapshot= / ?as_of=; ?class= ?backing= ?chain=
//   GET /api/v1/rankings/{cohort}/snapshots          published snapshots, newest first
//   GET /api/v1/assets/{id}/capitalization           latest published cap with inputs
//   GET /api/v1/assets/{id}/capitalization/history   one point per published snapshot
// Returns null for any other path. opts: { now, withheldFields, register, licenceRegister, staleAfterSeconds,
//   currentSnapshotId: { [cohort]: snapshot_id } (rollback alias, #170) }
//
// Source licences (#114, #195; owner decision 2026-12-15: live caps stay
// withheld with reason licence). Every figure is checked, at the time of the
// request, against the register the evidence read uses. A figure is served
// only while every source it was made from may be published on the `api`
// channel; one whose source is not on record is not. So a licence that ends
// after a snapshot was published hides its values here, on every route.
//
// Everything is read from frozen rank snapshots (#165) and the observation
// rows they reference (#160). Nothing here computes a capitalization: a
// response shows what a published snapshot holds, so a response addressed by
// snapshot id is byte-identical every time it is fetched. That includes the
// capitalization detail and its FDV, which is the one recorded by the
// snapshot's publication (#587).
//
// Row `inputs` convention (written by the snapshot builder's caller):
//   { price_obs_id, supply_obs_id, fx_obs_id?, source_verdict?, netted?: [...],
//     licence?: { price?: 'restricted', supply?: 'restricted' } }
// ----------------------------------------------------------------------------

import { parseId, PARSE_STATUS, canonicalPath } from '../../lib/ids.js';
import { POLICY_URL as INCLUSION_POLICY_URL } from '../../lib/inclusion.js';
import { parseDecimal } from '../../lib/cap-math.js';
import { envelope, respond, errorBody, parseAsOf, encodeCursor, decodeCursor, ERROR_CODES } from '../../lib/read-envelope.js';
import { classify, CLASSES } from '../../lib/classification.js';
import { _internals as R } from '../../lib/registry.js';
import { POLICY_URL as CORRECTIONS_POLICY_URL } from '../../lib/corrections.js';
import { resolveRegister } from './evidence.js';
import { freshness } from '../../lib/freshness.js';

// #164: how wrapped, bridged and receipt tokens are kept from counting twice.
const COUNTING_RULES_URL = '/methodology/#counting-once';
const PREFIX = '/api/v1';
const COHORTS = new Set(['fungible', 'nft', 'rwa-distributed', 'rwa-represented']);
const PUBLIC_STATUSES = "('published', 'restated', 'superseded')";
const DEFAULT_LIMIT = 100, MAX_LIMIT = 500;
export const CAP_UNIT = 'USD';
export const MEASURE_KEY = 'circulating_market_cap';
// #172 (owner decision, 15 Dec): the NFT cohort's floor × eligible supply is
// never a capitalization. It is served under its own key, labelled
// "indicative" on every row, and never under MEASURE_KEY.
export const NFT_MEASURE_KEY = 'indicative_value';
export const NFT_LABEL = 'Indicative (floor × eligible supply), not market cap';
// #171 (owner decision, 11 Dec): real-world assets are two cohorts, by
// tokenization type, both valued as supply × the issuer's NAV per token. That
// is not a capitalization either, so it has its own key and label.
export const RWA_MEASURE_KEY = 'rwa_nav_value';
export const RWA_LABEL = 'Supply × issuer NAV per token, not market cap';
const RWA = Object.freeze({ key: RWA_MEASURE_KEY, measure: 'supply-at-nav', label: RWA_LABEL });
const OWN_MEASURE = Object.freeze({ nft: { key: NFT_MEASURE_KEY, measure: 'indicative', label: NFT_LABEL }, 'rwa-distributed': RWA, 'rwa-represented': RWA });
export function measureKeyFor(cohort) { return OWN_MEASURE[cohort]?.key ?? MEASURE_KEY; }
function measureTag(cohort) { const m = OWN_MEASURE[cohort]; return m ? { measure: m.measure, label: m.label } : {}; }
const METHODOLOGY_URL = '/methodology/capitalization/';

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const ms = (s) => (s == null ? null : Date.parse(s));

export async function handleV1Rankings(request, env, opts = {}) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(PREFIX + '/')) return null;
  const path = url.pathname.slice(PREFIX.length);
  let m, route;
  if ((m = path.match(/^\/rankings\/([a-z0-9-]+)$/))) route = [rankings, m[1]];
  else if ((m = path.match(/^\/rankings\/([a-z0-9-]+)\/snapshots$/))) route = [snapshots, m[1]];
  else if ((m = path.match(/^\/assets\/([^/]+)\/capitalization$/))) route = [capitalization, decodeURIComponent(m[1])];
  else if ((m = path.match(/^\/assets\/([^/]+)\/capitalization\/history$/))) route = [history, decodeURIComponent(m[1])];
  else return null;

  const now = (opts.now || Date.now)();
  const self = url.pathname + url.search;
  const fail = (code, message) => respond(errorBody(code, message, { now, self }), { httpStatus: ERROR_CODES[code] });
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('method_not_allowed', 'read-only API');
  const db = env.HEALTH_DB;
  const pins = opts.currentSnapshotId ? { ok: true, map: opts.currentSnapshotId } : rollbackPins(env);
  // An operator set a rollback this Worker cannot read. Serving the newest
  // snapshot would undo that rollback in silence.
  if (!pins.ok) return fail('registry_unavailable', 'the current snapshot is not selected; this is not an empty ranking');
  const ctx = { db, url, now, self, request, fail, opts, pins: pins.map, withheld: new Set(opts.withheldFields || []), permitted: permission(opts, now) };
  try {
    if (!db) throw new Error('no database binding');
    await db.prepare('SELECT 1 FROM rank_snapshots LIMIT 1').first();
  } catch {
    return fail('registry_unavailable', 'snapshots cannot be read; this is not an empty ranking');
  }
  try {
    return await route[0](ctx, route[1]);
  } catch (e) {
    console.error('[v1 rankings] read failed:', e?.message || e);
    return fail('registry_unavailable', 'snapshots cannot be read; this is not an empty ranking');
  }
}

// ---------------------------------------------------------------------------
// Snapshot lookup
// ---------------------------------------------------------------------------

/**
 * The rollback setting (#170): RANKING_CURRENT_SNAPSHOTS, a JSON object
 * { "<cohort>": "<snapshot_id>" }. Unset means "the newest". Anything that is
 * not such an object, or names an unknown cohort, is { ok: false }.
 */
export function rollbackPins(env) {
  const raw = env?.RANKING_CURRENT_SNAPSHOTS;
  if (raw == null || String(raw).trim() === '') return { ok: true, map: {} };
  try {
    const v = JSON.parse(raw);
    const ok = v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([c, id]) => COHORTS.has(c) && typeof id === 'string' && id.trim() !== '');
    if (ok) return { ok: true, map: { ...v } };
  } catch { /* reported below */ }
  console.error('[v1 rankings] RANKING_CURRENT_SNAPSHOTS is not { cohort: snapshot_id }; no current ranking is served');
  return { ok: false };
}

const header = (db, id) => db.prepare(`SELECT * FROM rank_snapshots WHERE snapshot_id = ? AND status IN ${PUBLIC_STATUSES}`).bind(id).first();

async function snapshotFor(ctx, cohort) {
  const q = ctx.url.searchParams;
  if (q.get('snapshot')) {
    const h = await header(ctx.db, q.get('snapshot'));
    return h && h.cohort_id === cohort ? { h, addressed: true } : { missing: true };
  }
  // Rollback alias (#170): a configured snapshot id for the current read,
  // e.g. the last cohort size that met its gates. Never alters a snapshot.
  const pinned = ctx.pins[cohort];
  if (pinned && !q.get('as_of') && !q.get('known_at')) {
    const h = await header(ctx.db, pinned);
    return h && h.cohort_id === cohort ? { h, addressed: false, pinned: true } : { none: true };
  }
  const asOf = parseAsOf(q.get('as_of'), ctx.now);
  const knownAt = parseAsOf(q.get('known_at'), ctx.now);
  if (!asOf.ok || !knownAt.ok) return { bad: true };
  // As of T, known at K (default now, like the directory): the latest
  // snapshot time at or before T, in its latest revision published by K and
  // by T's own publication. So a restatement published later is read for an
  // old T, and ?known_at= reproduces what was public at K.
  const h = await ctx.db.prepare(
    `SELECT * FROM rank_snapshots WHERE cohort_id = ? AND status IN ${PUBLIC_STATUSES}
        AND snapshot_at <= ? AND published_at <= ?
      ORDER BY snapshot_at DESC, revision DESC LIMIT 1`,
  ).bind(cohort, iso(asOf.ms), iso(knownAt.ms)).first();
  // The pair addresses one snapshot only when both times were given and
  // neither lies after the request clock. A future time is read as now, so
  // the selection still moves when a snapshot or a restatement is published;
  // such a read is a current read, stamped and cached as one (#587).
  const fixed = (t) => t.explicit && !t.clamped;
  return h ? { h, addressed: fixed(asOf) && fixed(knownAt) } : { none: true };
}

// The snapshot a row's previous_rank comes from: the latest earlier snapshot
// as it stood when this one was published. Fixed for a given snapshot, so
// responses addressed by snapshot id never change.
async function previousOf(db, h) {
  return db.prepare(
    `SELECT snapshot_id FROM rank_snapshots WHERE cohort_id = ? AND snapshot_at < ? AND published_at IS NOT NULL
        AND published_at <= ? ORDER BY snapshot_at DESC, revision DESC LIMIT 1`,
  ).bind(h.cohort_id, h.snapshot_at, h.published_at).first();
}

function snapshotMeta(h, prev) {
  return {
    snapshot_id: h.snapshot_id, cohort: h.cohort_id, snapshot_at: h.snapshot_at, revision: h.revision,
    status: h.status, published_at: h.published_at, content_hash: h.content_hash,
    measure: OWN_MEASURE[h.cohort_id]?.key ?? h.measure, ...(OWN_MEASURE[h.cohort_id] ? { label: OWN_MEASURE[h.cohort_id].label } : {}), unit: CAP_UNIT, tie_policy: JSON.parse(h.tie_policy),
    universe: {
      catalogued: h.n_catalogued, eligible: h.n_eligible, ranked: h.n_ranked,
      withheld: h.n_withheld, excluded: h.n_excluded, pending: h.n_pending,
      wording: 'counts are of catalogued subjects in this cohort, not of every asset that exists',
    },
    policy_versions: {
      inclusion: h.inclusion_policy_version, source: h.source_policy_version, netting: h.netting_policy_version,
      arithmetic: h.arithmetic_version, builder: h.builder_version,
    },
    coverage: h.coverage == null ? null : JSON.parse(h.coverage),
    supersedes: h.supersedes, superseded_by: h.superseded_by, restatement_note: h.restatement_note,
    previous_snapshot_id: prev?.snapshot_id ?? null,
    corrections_policy_url: CORRECTIONS_POLICY_URL, inclusion_policy_url: INCLUSION_POLICY_URL,
    counting_rules_url: COUNTING_RULES_URL,
  };
}

// Responses addressed by snapshot id are stamped with the snapshot's own
// publication time, so the body (and ETag) is the same on every fetch.
function stamp(ctx, sel) {
  return sel.addressed ? { now: ms(sel.h.published_at), explicitAsOf: true } : { now: ctx.now, explicitAsOf: false };
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function capFields(r, cohort) {
  const value = r.cap_value ?? null;
  return {
    value, unit: CAP_UNIT,
    reason: value == null ? (r.reason || 'not-computed') : null,
    cap_status: r.cap_status ?? null,
    ...measureTag(cohort),
  };
}

/** Whether a source's data may be published on the api channel now. */
export function permission(opts, now) {
  const sources = resolveRegister(opts, now)?.sources || {};
  return (id) => typeof id === 'string' && Object.hasOwn(sources, id) && sources[id].redistribution === 'allowed';
}

// The sources a stored value was made from: the observations its row cites, or
// for NFT and RWA rows the ones its evidence names. null: not on record.
function sourcesOf(inputs, cited) {
  const by = (kind, id) => cited[kind].get(id)?.source_id ?? null;
  const out = Object.keys(OBS_TABLES).filter((k) => inputs[`${k}_obs_id`]).map((k) => by(k, inputs[`${k}_obs_id`]));
  for (const e of Array.isArray(inputs.netted) ? inputs.netted : []) if (e?.supply_obs_id) out.push(by('supply', e.supply_obs_id));
  if (inputs.nft) out.push(inputs.nft.floor_source_id ?? null, inputs.nft.eligible_supply_source_id ?? null);
  if (inputs.rwa) out.push(inputs.rwa.nav_source_id ?? null, inputs.rwa.supply_source_id ?? null);
  return out.length ? out : [null];
}

// The bridged legs left out of the counted supply (#164). Each amount is its
// source's own figure, so it follows that source's licence (#195): withheld
// when the source is not cleared, or is not on record. The leg stays listed.
function nettedLegs(ctx, inputs, cited) {
  return (Array.isArray(inputs.netted) ? inputs.netted : []).map((e) => {
    if (e?.amount_base == null) return e;
    const source_id = cited.supply.get(e.supply_obs_id)?.source_id ?? null;
    if (!ctx.withheld.has('supply') && ctx.permitted(source_id)) return e;
    return { ...e, amount_base: null, amount_reason: 'licence', source_id };
  });
}

/** Is the value of this row withheld? A row that has none is not: it keeps its own reason. */
function valueHeld(ctx, cohort, r, cited) {
  if (r.cap_value == null) return false;
  return ctx.withheld.has(measureKeyFor(cohort)) || !sourcesOf(JSON.parse(r.inputs || 'null') || {}, cited).every(ctx.permitted);
}

// The cohort's value under a source licence: null, reason licence, on every
// route that serves it, without the status that would give a zero away. The
// rank and row stay.
function licensed(cohort, out, held) {
  const key = measureKeyFor(cohort);
  if (!held) return out;
  return { ...out, ...(out.reason === 'observed-zero' ? { reason: 'licence' } : {}),
    [key]: { ...out[key], value: null, reason: 'licence', ...('cap_status' in out[key] ? { cap_status: null } : {}) } };
}

// Every source a snapshot's ranked values were made from: sourcesOf() for all
// its rows, in one statement. null stands for a source that is not on record.
const SOURCES_SQL = (n) => `WITH r AS (SELECT snapshot_id, inputs FROM rank_snapshot_rows WHERE snapshot_id IN (${Array(n).fill('?').join(', ')}) AND row_status = 'ranked'),
  c AS (SELECT r.snapshot_id, 'price' AS kind, json_extract(r.inputs, '$.price_obs_id') AS id FROM r
    UNION ALL SELECT r.snapshot_id, 'fx', json_extract(r.inputs, '$.fx_obs_id') FROM r
    UNION ALL SELECT r.snapshot_id, 'supply', json_extract(r.inputs, '$.supply_obs_id') FROM r
    UNION ALL SELECT r.snapshot_id, 'supply', json_extract(e.value, '$.supply_obs_id') FROM r, json_each(r.inputs, '$.netted') e WHERE e.type = 'object')
  SELECT c.snapshot_id, CASE c.kind WHEN 'price' THEN (SELECT source_id FROM price_observations WHERE obs_id = c.id)
      WHEN 'fx' THEN (SELECT source_id FROM fx_observations WHERE obs_id = c.id)
      ELSE (SELECT source_id FROM supply_observations WHERE obs_id = c.id) END AS source_id FROM c WHERE c.id IS NOT NULL
  UNION SELECT snapshot_id, json_extract(inputs, '$.nft.floor_source_id') FROM r WHERE json_type(inputs, '$.nft') = 'object'
  UNION SELECT snapshot_id, json_extract(inputs, '$.nft.eligible_supply_source_id') FROM r WHERE json_type(inputs, '$.nft') = 'object'
  UNION SELECT snapshot_id, json_extract(inputs, '$.rwa.nav_source_id') FROM r WHERE json_type(inputs, '$.rwa') = 'object'
  UNION SELECT snapshot_id, json_extract(inputs, '$.rwa.supply_source_id') FROM r WHERE json_type(inputs, '$.rwa') = 'object'
  UNION SELECT snapshot_id, NULL FROM r WHERE COALESCE(json_extract(inputs, '$.price_obs_id'), json_extract(inputs, '$.fx_obs_id'), json_extract(inputs, '$.supply_obs_id'), json_extract(inputs, '$.nft'), json_extract(inputs, '$.rwa')) IS NULL`;

/**
 * The snapshots whose cap_weighted coverage may be served: a sum of the ranked
 * values, so only when every one of them may. A failed read clears nothing.
 */
export async function clearedSums(db, ids, permitted) {
  const held = new Set(), out = new Set();
  try {
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const part = ids.slice(i, i + IN_CHUNK);
      const { results } = await db.prepare(SOURCES_SQL(part.length)).bind(...part).all();
      for (const x of results) if (!permitted(x.source_id)) held.add(x.snapshot_id);
      for (const id of part) if (!held.has(id)) out.add(id);
    }
  } catch (e) {
    console.error('[v1 rankings] sources of a coverage sum not readable:', e?.message || e);
  }
  return out;
}

/** A cap_weighted coverage row whose sum is withheld. */
export const sumWithheld = (c, reason = 'licence') => ({ ...c, status: 'not-available', numerator: null, ratio: null, reason });

// #166: each row names the source and observation time of every input it
// cites, read from the immutable observation rows (bounded IN queries per
// table for the page, not per row). A cited id with no stored row
// leaves source and time null; the row id is still shown.
const OBS_TABLES = Object.freeze({ price: 'price_observations', supply: 'supply_observations', fx: 'fx_observations' });
const IN_CHUNK = 90; // D1 binds at most 100 parameters per statement.
async function citedObservations(db, rows) {
  const out = { price: new Map(), supply: new Map(), fx: new Map() };
  for (const [kind, table] of Object.entries(OBS_TABLES)) {
    const ids = [...new Set(rows.flatMap((r) => {
      const i = JSON.parse(r.inputs || 'null') || {};
      return [i[`${kind}_obs_id`], ...(kind === 'supply' && Array.isArray(i.netted) ? i.netted.map((e) => e?.supply_obs_id) : [])];
    }).filter(Boolean))];
    if (!ids.length || !(await tableExists(db, table))) continue;
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const part = ids.slice(i, i + IN_CHUNK);
      const { results } = await db.prepare(
        `SELECT obs_id, source_id, observed_at${kind === 'supply' ? ', attribution, chain_ref, block_ref' : ''} FROM ${table} WHERE obs_id IN (${part.map(() => '?').join(', ')})`,
      ).bind(...part).all();
      for (const o of results) out[kind].set(o.obs_id, o);
    }
  }
  return out;
}

// #217: the registry's ticker, display name, primary class and chains for each row, so
// a reader of the ranking can name a subject without one request per row. Same
// rules as the directory (assets.js namesAt / classify), read at the snapshot's
// own time with its publication as the knowledge cutoff: a name recorded later
// does not change an earlier snapshot's body. One statement per table whatever
// the page size. Null with a reason when nothing is recorded, when the
// registry tables are absent, or under a source licence.
const DISPLAY_FIELDS = Object.freeze(['ticker', 'display_name', 'class', 'chains']);
// The chains a subject is deployed on, by the rule of the ?chain= filter below,
// so a filter built from the rows selects what the parameter selects.
async function chainsOf(db, h) {
  const { results } = await db.prepare(
    `SELECT DISTINCT asset_id, chain_namespace || ':' || chain_reference AS chain FROM registry_deployments
      WHERE asset_id IN (SELECT subject_id FROM rank_snapshot_rows WHERE snapshot_id = ?) AND ${R.PUBLISHED_SQL} AND ${R.AS_OF_SQL} ORDER BY asset_id, chain`,
  ).bind(h.snapshot_id, ms(h.published_at), ...R.asOfBinds(ms(h.snapshot_at), ms(h.published_at))).all();
  const by = new Map();
  for (const x of results) { if (!by.has(x.asset_id)) by.set(x.asset_id, []); by.get(x.asset_id).push(x.chain); }
  return by;
}
async function displayFields(ctx, h) {
  const read = async (table, where, order) => {
    const { results } = await ctx.db.prepare(
      `SELECT * FROM ${table} WHERE subject_id IN (SELECT subject_id FROM rank_snapshot_rows WHERE snapshot_id = ?)
          AND ${where}${R.AS_OF_SQL} ORDER BY subject_id, ${order}`,
    ).bind(h.snapshot_id, ...R.asOfBinds(ms(h.snapshot_at), ms(h.published_at))).all();
    const by = new Map();
    for (const r of results) { if (!by.has(r.subject_id)) by.set(r.subject_id, []); by.get(r.subject_id).push(r); }
    return by;
  };
  let names, labels, chains;
  try {
    [names, labels, chains] = await Promise.all([
      read('registry_names', "state <> 'disputed' AND ", 'recorded_at DESC, id DESC'),
      read('registry_labels', '', 'id'),
      chainsOf(ctx.db, h),
    ]);
  } catch (e) {
    if (!/no such table/i.test(String(e?.message || e))) throw e;
    names = labels = chains = null;
  }
  return (subjectId) => {
    const name = (kind) => names?.get(subjectId)?.find((r) => r.name_kind === kind)?.value ?? null;
    const out = { ticker: name('ticker'), display_name: name('display_name'), class: labels ? classify(labels.get(subjectId) || []).primary : null,
      chains: chains ? chains.get(subjectId) || [] : null };
    const nulls = {};
    for (const f of DISPLAY_FIELDS) {
      if (ctx.withheld.has(f)) { out[f] = null; nulls[f] = 'licence'; }
      else if (out[f] == null) nulls[f] = names ? 'not-recorded' : 'not-available';
    }
    return { ...out, null_reasons: nulls };
  };
}

// #172: executed sales and bid depth beside a collection's indicative value,
// as its snapshot stored them (nftEvidence in cohort-transforms.js). Each says
// its source and time, or why it is missing. A licence hides every figure and
// the status that would give a zero away.
const NFT_PARTS = Object.freeze({ executed_sales: 'sales', bid_depth: 'bids' });
function ownParts(ctx, inputs, cohort) {
  // #171: whose review placed the asset, and how old its NAV was (navEvidence
  // in cohort-transforms.js). No amounts, so a licence hides nothing here.
  if (OWN_MEASURE[cohort] === RWA) return { valuation: inputs.rwa ?? null, valuation_reason: inputs.rwa ? null : 'not-recorded' };
  if (cohort !== 'nft') return {};
  const out = {};
  for (const [field, kind] of Object.entries(NFT_PARTS)) {
    const v = inputs.nft?.[field];
    if (!v) out[field] = { status: 'unavailable', reason: 'not-recorded', observed_at: null, source_id: null };
    else if (ctx.withheld.has(field) || inputs.licence?.[kind] === 'restricted' || (v.source_id != null && !ctx.permitted(v.source_id))) out[field] = { status: 'withheld', reason: 'licence', observed_at: v.observed_at ?? null, source_id: v.source_id ?? null };
    else out[field] = v;
  }
  return out;
}

/**
 * How old the chain data behind a value is now (#215, #209): the oldest supply
 * read from a chain that the value was made from, held against the #146 budget.
 * `stale` says every node is behind or the reads stopped; the value stays as
 * published. Null when no supply came from a chain, and on a read of a past
 * date or snapshot, which is a fixed record.
 */
function supplyFreshness(ctx, inputs, cited) {
  const q = ctx.url.searchParams, past = (k) => { const t = parseAsOf(q.get(k), ctx.now); return t.explicit && !t.clamped; };
  if (q.get('snapshot') || past('as_of') || past('known_at')) return null;
  const ids = [inputs.supply_obs_id, ...(Array.isArray(inputs.netted) ? inputs.netted.map((e) => e?.supply_obs_id) : [])];
  const o = ids.map((id) => cited.supply.get(id)).filter((x) => x?.attribution === 'chain_derived').sort((a, b) => a.observed_at - b.observed_at)[0];
  if (!o) return null;
  const f = freshness('supply_observation', o.observed_at, ctx.now);
  return { status: f.status === null ? 'current' : 'stale', block_time: f.as_of, block: o.block_ref, chain: o.chain_ref, stale_after_seconds: f.stale_after_ms / 1000, budget: f.budget };
}
const freshnessField = (v) => (v ? { supply_freshness: v } : {});

function rowOut(r, { ctx, tieValues, prevRanks, cohort, cited, display }) {
  const inputs = JSON.parse(r.inputs || 'null') || {};
  const src = (kind) => {
    const o = inputs[`${kind}_obs_id`] ? cited?.[kind].get(inputs[`${kind}_obs_id`]) : null;
    return { [`${kind}_source_id`]: o?.source_id ?? null, [`${kind}_observed_at`]: o ? iso(o.observed_at) : null };
  };
  return {
    subject: { subject_type: r.subject_type, subject_id: r.subject_id },
    canonical_path: safePath(r.subject_id),
    ...display(r.subject_id),
    rank: r.rank ?? null,
    rank_status: r.row_status,
    tie: r.rank != null && (tieValues.get(r.cap_value) || 0) > 1,
    previous_rank: prevRanks.has(r.subject_id) ? prevRanks.get(r.subject_id) : null,
    reason: r.reason ?? null,
    [measureKeyFor(cohort)]: capFields(r, cohort),
    ...ownParts(ctx, inputs, cohort),
    inputs: {
      price_obs_id: inputs.price_obs_id ?? null, supply_obs_id: inputs.supply_obs_id ?? null, fx_obs_id: inputs.fx_obs_id ?? null,
      ...src('price'), ...src('supply'), ...src('fx'),
    },
    ...freshnessField(supplyFreshness(ctx, inputs, cited)),
  };
}

function safePath(id) {
  try { return canonicalPath(id, { api: true }); } catch { return null; }
}

async function loadRows(db, h) {
  const { results } = await db.prepare(
    `SELECT * FROM rank_snapshot_rows WHERE snapshot_id = ?
      ORDER BY CASE WHEN rank IS NULL THEN 1 ELSE 0 END, rank, subject_type, subject_id`,
  ).bind(h.snapshot_id).all();
  return results;
}

// Row filters (#166, #170). A filter selects rows; it never changes a rank,
// which stays the rank in the whole cohort.
const BACKINGS = CLASSES.stablecoin.sub_labels;
const CHAIN_RE = /^[a-z0-9-]{3,8}:[-_a-zA-Z0-9]{1,32}$/;
function filtersOf(q) {
  const f = { class: q.get('class'), backing: q.get('backing'), chain: q.get('chain') };
  if (f.class && !Object.hasOwn(CLASSES, f.class)) return { error: 'unknown class' };
  if (f.backing && !BACKINGS.includes(f.backing)) return { error: `backing must be one of ${BACKINGS.join(', ')}` };
  if (f.backing && f.class && f.class !== 'stablecoin') return { error: 'backing applies to class stablecoin only' };
  if (f.chain && !CHAIN_RE.test(f.chain)) return { error: 'chain must be CAIP-2, e.g. eip155:1' };
  return { f: f.class || f.backing || f.chain ? f : null };
}

/**
 * The subjects that pass the filters, from the registry as of the snapshot's
 * time and as known at its publication. Both are fixed per snapshot, so a
 * label recorded later does not change a snapshot-addressed page.
 */
async function filteredSubjects(db, h, f) {
  const b = R.asOfBinds(ms(h.snapshot_at), ms(h.published_at));
  let keep = null;
  const and = (ids) => { keep = keep ? new Set([...keep].filter((x) => ids.has(x))) : ids; };
  if (f.class || f.backing) {
    const { results } = await db.prepare(`SELECT * FROM registry_labels WHERE ${R.AS_OF_SQL} ORDER BY subject_id, id`).bind(...b).all();
    const by = new Map();
    for (const l of results) { if (!by.has(l.subject_id)) by.set(l.subject_id, []); by.get(l.subject_id).push(l); }
    const want = f.class || 'stablecoin';
    and(new Set([...by].filter(([, ls]) => classify(ls).primary === want
      && (!f.backing || ls.some((l) => l.label === 'stablecoin' && l.sub_label === f.backing && l.state !== 'disputed'))).map(([id]) => id)));
  }
  if (f.chain) {
    const { results } = await db.prepare(`SELECT DISTINCT asset_id FROM registry_deployments
      WHERE ${R.PUBLISHED_SQL} AND chain_namespace || ':' || chain_reference = ? AND ${R.AS_OF_SQL}`).bind(b[1], f.chain, ...b).all();
    and(new Set(results.map((r) => r.asset_id)));
  }
  return keep;
}

async function rankings(ctx, cohort) {
  if (!COHORTS.has(cohort)) return ctx.fail('not_found', `unknown cohort ${cohort}`);
  const q = ctx.url.searchParams;
  const include = new Set((q.get('include') || '').split(',').filter(Boolean));
  for (const i of include) if (!['withheld', 'excluded', 'pending', 'tombstoned', 'all'].includes(i)) return ctx.fail('invalid_parameter', `unknown include ${i}`);
  const limit = q.get('limit') == null ? DEFAULT_LIMIT : Number(q.get('limit'));
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return ctx.fail('invalid_parameter', `limit must be 1–${MAX_LIMIT}`);
  const flt = filtersOf(q);
  if (flt.error) return ctx.fail('invalid_parameter', flt.error);
  let after = -1;
  if (q.get('cursor')) {
    const c = decodeCursor(q.get('cursor'));
    if (!c || !/^\d+$/.test(c.after)) return ctx.fail('invalid_cursor', 'cursor is not valid');
    after = Number(c.after);
  }
  const sel = await snapshotFor(ctx, cohort);
  if (sel.bad) return ctx.fail('invalid_as_of', 'as_of must be ISO-8601 or unix ms');
  if (sel.missing) return ctx.fail('not_found', 'no published snapshot with this id in this cohort');
  if (sel.none) {
    const body = envelope({
      data: [], status: 'none-yet', asOf: ctx.now, knownAt: ctx.now, now: ctx.now, self: ctx.self,
      coverage: { scope: 'catalogue', snapshot: null, note: 'no snapshot has been published for this cohort yet' },
      methodologyUrl: METHODOLOGY_URL,
    });
    return respond(body, { request: ctx.request });
  }
  const { h } = sel;
  const prev = await previousOf(ctx.db, h);
  const prevRanks = new Map();
  if (prev) for (const r of await loadRows(ctx.db, { snapshot_id: prev.snapshot_id })) if (r.rank != null) prevRanks.set(r.subject_id, r.rank);
  const all = await loadRows(ctx.db, h);
  const tieValues = new Map();
  for (const r of all) if (r.rank != null) tieValues.set(r.cap_value, (tieValues.get(r.cap_value) || 0) + 1);
  const wanted = include.has('all') ? null : new Set(['ranked', ...include]);
  const passing = flt.f ? await filteredSubjects(ctx.db, h, flt.f) : null;
  const rows = all.filter((r) => (!wanted || wanted.has(r.row_status)) && (!passing || passing.has(r.subject_id))).map((r, i) => ({ i, r }));
  const page = rows.filter((x) => x.i > after).slice(0, limit);
  const more = page.length && rows.some((x) => x.i > page[page.length - 1].i);
  const nextQ = new URLSearchParams(q);
  if (more) {
    nextQ.set('cursor', encodeCursor({ after: String(page[page.length - 1].i), as_of: ms(h.snapshot_at), known_at: ms(h.published_at) }));
    nextQ.set('snapshot', h.snapshot_id);
  }
  const withheldCount = all.filter((r) => r.row_status !== 'ranked').length;
  const st = stamp(ctx, sel);
  const age = Math.floor((ctx.now - ms(h.snapshot_at)) / 1000);
  const budget = ctx.opts.staleAfterSeconds;
  const stale = !sel.addressed && Number.isFinite(budget) && age > budget;
  const status = all.length === 0 ? 'empty' : stale ? 'stale' : withheldCount ? 'partial' : 'populated';
  const cited = await citedObservations(ctx.db, page.map((x) => x.r));
  const display = await displayFields(ctx, h);
  const meta = snapshotMeta(h, prev);
  meta.current_alias = sel.pinned ? 'pinned' : sel.addressed ? null : 'latest';
  if (flt.f) meta.filter = { ...flt.f, matched: rows.length, note: 'ranks and counts are of the whole cohort' };
  meta.coverage_metrics = await coverageRows(ctx.db, h.snapshot_id);
  // The sum of the ranked values, and its share of a total, would give a withheld one away.
  if (meta.coverage_metrics?.some((c) => c.metric === 'cap_weighted' && c.numerator != null)
    && (ctx.withheld.has(measureKeyFor(cohort)) || !(await clearedSums(ctx.db, [h.snapshot_id], ctx.permitted)).has(h.snapshot_id))) {
    meta.coverage_metrics = meta.coverage_metrics.map((c) => (c.metric === 'cap_weighted' ? sumWithheld(c) : c));
  }
  const body = envelope({
    data: page.map((x) => licensed(cohort, rowOut(x.r, { ctx, tieValues, prevRanks, cohort, cited, display }), valueHeld(ctx, cohort, x.r, cited))), status,
    asOf: ms(h.snapshot_at), knownAt: ms(h.published_at), now: st.now,
    policyVersion: h.inclusion_policy_version,
    coverage: { scope: 'catalogue', ...meta.universe, snapshot: meta, age_seconds: sel.addressed ? null : age },
    self: ctx.self, next: more ? `${ctx.url.pathname}?${nextQ}` : null, methodologyUrl: METHODOLOGY_URL,
  });
  return respond(body, { explicitAsOf: st.explicitAsOf, request: ctx.request });
}

async function snapshots(ctx, cohort) {
  if (!COHORTS.has(cohort)) return ctx.fail('not_found', `unknown cohort ${cohort}`);
  const { results } = await ctx.db.prepare(
    `SELECT * FROM rank_snapshots WHERE cohort_id = ? AND status IN ${PUBLIC_STATUSES}
      ORDER BY snapshot_at DESC, revision DESC LIMIT 500`,
  ).bind(cohort).all();
  const data = results.map((h) => ({
    snapshot_id: h.snapshot_id, snapshot_at: h.snapshot_at, revision: h.revision, status: h.status,
    published_at: h.published_at, content_hash: h.content_hash,
    supersedes: h.supersedes, superseded_by: h.superseded_by, restatement_note: h.restatement_note,
    universe: { catalogued: h.n_catalogued, eligible: h.n_eligible, ranked: h.n_ranked, withheld: h.n_withheld, excluded: h.n_excluded, pending: h.n_pending },
    link: `${PREFIX}/rankings/${cohort}?snapshot=${encodeURIComponent(h.snapshot_id)}`,
  }));
  const body = envelope({
    data, status: data.length ? 'populated' : 'none-yet', asOf: ctx.now, knownAt: ctx.now, now: ctx.now,
    self: ctx.self, methodologyUrl: METHODOLOGY_URL,
  });
  return respond(body, { request: ctx.request });
}

// ---------------------------------------------------------------------------
// Capitalization detail and history
// ---------------------------------------------------------------------------

// #167 coverage rows stored with this snapshot (cohort-wide '*' only), or
// null when coverage has not been stored for it.
async function coverageRows(db, snapshotId) {
  if (!(await tableExists(db, 'coverage_metrics'))) return null;
  const { results } = await db.prepare(
    `SELECT metric, status, numerator, denominator, ratio, reason, reference_source, reference_as_of, reference_licence
       FROM coverage_metrics WHERE snapshot_id = ? AND chain = '*' ORDER BY metric`,
  ).bind(snapshotId).all();
  return results.length ? results : null;
}

// `name` is always one of this file's own table names, never request input.
// LIMIT 0 reads no row; asking sqlite_master reads the whole schema (#157).
async function tableExists(db, name) {
  try { await db.prepare(`SELECT 1 FROM ${name} LIMIT 0`).first(); return true; }
  catch (e) { if (/no such table/i.test(String(e && e.message))) return false; throw e; }
}

async function obsRow(db, table, id) {
  if (!id || !(await tableExists(db, table))) return null;
  return db.prepare(`SELECT * FROM ${table} WHERE obs_id = ?`).bind(id).first();
}

function summary(ctx, kind, o, licence) {
  if (!o) return null;
  const restricted = licence === 'restricted' || ctx.withheld.has(kind) || !ctx.permitted(o.source_id);
  const base = {
    obs_id: o.obs_id, source_id: o.source_id, observed_at: iso(o.observed_at), ingested_at: iso(o.ingested_at),
    status: o.status, evidence_locator: o.evidence_locator,
  };
  if (kind === 'price') Object.assign(base, { value: restricted ? null : o.price, quote_currency: o.quote_currency });
  if (kind === 'supply') Object.assign(base, { value: restricted ? null : o.amount_base, decimals: o.decimals, definition: o.definition, attribution: o.attribution });
  if (kind === 'fx') Object.assign(base, { value: restricted ? null : o.rate, fx_date: o.fx_date, base: o.base, quote: o.quote });
  if (restricted) base.null_reasons = { value: 'licence' };
  return base;
}

// Whole-token amount as an exact decimal (amount_base / 10^decimals).
function wholeUnits(o) {
  const d = parseDecimal(o.amount_base);
  return d ? { int: d.int, scale: d.scale + o.decimals } : null;
}
function cmpDec(a, b) {
  const s = Math.max(a.scale, b.scale);
  const x = a.int * 10n ** BigInt(s - a.scale), y = b.int * 10n ** BigInt(s - b.scale);
  return x < y ? -1 : x > y ? 1 : 0;
}

// Every supply definition/source on record as of the snapshot and as known when
// it was published (the cutoff its rows were built with), the latest per
// (definition, source), and the spread between the smallest and largest in
// basis points of the smallest (floor). Lists alternatives; never picks one.
async function divergence(db, subjectId, atMs, knownMs) {
  if (!(await tableExists(db, 'supply_observations'))) return null;
  const { results } = await db.prepare(
    `SELECT o.* FROM supply_observations o WHERE o.subject_id = ? AND o.observed_at <= ? AND o.ingested_at <= ?
        AND o.amount_base IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM supply_observations r WHERE r.supersedes = o.obs_id AND r.ingested_at <= ?)
      ORDER BY o.definition, o.source_id, o.observed_at DESC, o.ingested_at DESC`,
  ).bind(subjectId, atMs, knownMs, knownMs).all();
  const seen = new Set(), latest = [];
  for (const r of results) { const k = `${r.definition}|${r.source_id}`; if (!seen.has(k)) { seen.add(k); latest.push(r); } }
  if (latest.length < 2) return { alternatives: latest.length, entries: latest.map((r) => entry(r)), spread_bps: null };
  const vals = latest.map((r) => ({ r, v: wholeUnits(r) })).filter((x) => x.v);
  vals.sort((a, b) => cmpDec(a.v, b.v));
  const lo = vals[0].v, hi = vals[vals.length - 1].v;
  let spread = null;
  if (lo.int > 0n) {
    const s = Math.max(lo.scale, hi.scale);
    const L = lo.int * 10n ** BigInt(s - lo.scale), H = hi.int * 10n ** BigInt(s - hi.scale);
    spread = String(((H - L) * 10000n) / L);
  }
  return { alternatives: latest.length, entries: latest.map((r) => entry(r)), spread_bps: spread };
  function entry(r) {
    return { definition: r.definition, source_id: r.source_id, amount_base: r.amount_base, decimals: r.decimals,
      attribution: r.attribution, observed_at: iso(r.observed_at), obs_id: r.obs_id };
  }
}

// The alternatives under a source licence: which definitions exist stays, the
// amounts and the spread computed from them do not.
function licensedDivergence(ctx, div, licence) {
  if (!div) return div;
  const held = (e) => licence === 'restricted' || ctx.withheld.has('supply') || !ctx.permitted(e.source_id);
  if (!div.entries.some(held)) return div;
  return { ...div, spread_bps: null, entries: div.entries.map((e) => (held(e) ? { ...e, amount_base: null, null_reasons: { amount_base: 'licence' } } : e)) };
}

const ROW_SQL = `SELECT r.*, h.snapshot_at, h.published_at, h.snapshot_id AS sid, h.max_observation_age_s, h.source_policy_version, h.netting_policy_version
       FROM rank_snapshot_rows r JOIN rank_snapshots h ON h.snapshot_id = r.snapshot_id WHERE r.subject_id = ? AND h.snapshot_id = ?`;

// The row a capitalization read uses. Addressed (?snapshot=, ?as_of=,
// ?known_at=): the subject's row in the snapshot those select, exactly as
// rankings selects it, so a request pinned to an older snapshot shows the
// rank it had there even if the subject has since left eligibility
// (S04-067). Unaddressed: the snapshot of the rollback alias when one is
// configured, else the latest published snapshot carrying it.
// The selected row (or `absent` header) comes back with the rankings read's
// stamp, so a read pinned to one snapshot is stamped and cached the same way
// on both routes, also for a subject that is not in that snapshot (#587).
async function capRowFor(ctx, subjectId, cohort) {
  const q = ctx.url.searchParams;
  // A rollback alias (#170) also selects the snapshot of the default read, so
  // the capitalization read serves the same snapshot as the rankings read; a
  // subject outside the pinned cohort reads as not in that snapshot.
  if (q.get('snapshot') || q.get('as_of') || q.get('known_at') || ctx.pins[cohort]) {
    const sel = await snapshotFor(ctx, cohort);
    if (sel.bad) return { bad: true };
    if (sel.missing) return { missing: true };
    if (sel.none) return null;
    const row = await ctx.db.prepare(ROW_SQL).bind(subjectId, sel.h.snapshot_id).first();
    return { ...(row || { absent: sel.h }), snapshotStamp: stamp(ctx, sel) };
  }
  return ctx.db.prepare(
    `SELECT r.*, h.snapshot_at, h.published_at, h.snapshot_id AS sid, h.max_observation_age_s, h.source_policy_version, h.netting_policy_version
       FROM rank_snapshot_rows r JOIN rank_snapshots h ON h.snapshot_id = r.snapshot_id
      WHERE r.subject_id = ? AND h.cohort_id = ? AND h.status = 'published'
      ORDER BY h.snapshot_at DESC, h.revision DESC LIMIT 1`,
  ).bind(subjectId, cohort).first();
}

async function capitalization(ctx, raw) {
  const p = parseId(raw);
  if (p.status !== PARSE_STATUS.valid || !['asset', 'collection'].includes(p.kind)) return ctx.fail('invalid_id', 'not a canonical asset or collection id');
  const cohort = ctx.url.searchParams.get('cohort') || (p.kind === 'collection' ? 'nft' : 'fungible');
  if (!COHORTS.has(cohort)) return ctx.fail('invalid_parameter', 'unknown cohort');
  const r = await capRowFor(ctx, p.id, cohort);
  if (r?.bad) return ctx.fail('invalid_as_of', 'as_of must be ISO-8601 or unix ms');
  if (r?.missing) return ctx.fail('not_found', 'no published snapshot with this id in this cohort');
  const st = r?.snapshotStamp || { now: ctx.now, explicitAsOf: false };
  if (r?.absent) {
    const body = envelope({
      data: { subject: { subject_type: p.kind === 'asset' ? 'asset' : 'nft_collection', subject_id: p.id }, snapshot_id: r.absent.snapshot_id, effective_at: r.absent.snapshot_at,
        rank: null, rank_status: 'not-catalogued', [measureKeyFor(cohort)]: { value: null, unit: CAP_UNIT, reason: 'not-in-this-snapshot', cap_status: null, ...measureTag(cohort) } },
      status: 'populated', asOf: ms(r.absent.snapshot_at), knownAt: ms(r.absent.published_at), now: st.now, self: ctx.self, methodologyUrl: METHODOLOGY_URL,
    });
    return respond(body, { explicitAsOf: st.explicitAsOf, request: ctx.request });
  }
  if (!r) {
    const body = envelope({
      data: { subject: { subject_type: p.kind === 'asset' ? 'asset' : 'nft_collection', subject_id: p.id }, [measureKeyFor(cohort)]: { value: null, unit: CAP_UNIT, reason: 'not-in-a-published-snapshot', cap_status: null, ...measureTag(cohort) } },
      status: 'none-yet', asOf: ctx.now, knownAt: ctx.now, now: ctx.now, self: ctx.self, methodologyUrl: METHODOLOGY_URL,
    });
    return respond(body, { request: ctx.request });
  }
  const inputs = JSON.parse(r.inputs || 'null') || {};
  const lic = inputs.licence || {};
  const [price, supply, fx] = await Promise.all([
    obsRow(ctx.db, 'price_observations', inputs.price_obs_id), obsRow(ctx.db, 'supply_observations', inputs.supply_obs_id),
    obsRow(ctx.db, 'fx_observations', inputs.fx_obs_id),
  ]);
  const atMs = ms(r.snapshot_at);
  const div = licensedDivergence(ctx, await divergence(ctx.db, p.id, atMs, ms(r.published_at)), lic.supply);
  const cited = await citedObservations(ctx.db, [r]);
  const held = valueHeld(ctx, cohort, r, cited);
  const { [measureKeyFor(cohort)]: cap } = licensed(cohort, { [measureKeyFor(cohort)]: capFields(r, cohort) }, held);
  const detailStatus = r.row_status !== 'ranked' || held ? 'withheld'
    : r.cap_status === 'observed-zero' ? 'observed-zero'
      : div && div.alternatives > 1 && div.entries.some((e) => e.definition !== supply?.definition) ? 'divergent-definitions'
        : inputs.source_verdict === 'single-source' ? 'single-source' : 'computed';
  const fdv = await fdvFor(ctx, p.id, atMs, st.explicitAsOf ? ms(r.published_at) : null);
  const aged = supplyFreshness(ctx, inputs, cited);
  const data = {
    subject: { subject_type: r.subject_type, subject_id: r.subject_id },
    canonical_path: safePath(r.subject_id),
    snapshot_id: r.sid, effective_at: r.snapshot_at, status: detailStatus,
    rank: r.rank ?? null, rank_status: r.row_status, reason: held && r.reason === 'observed-zero' ? 'licence' : r.reason ?? null,
    [measureKeyFor(cohort)]: cap,
    price: summary(ctx, 'price', price, lic.price),
    supply: summary(ctx, 'supply', supply, lic.supply),
    fx: summary(ctx, 'fx', fx, lic.fx),
    ...ownParts(ctx, inputs, cohort),
    staleness: {
      max_observation_age_s: r.max_observation_age_s,
      price_age_s: price ? Math.floor((atMs - price.observed_at) / 1000) : null,
      supply_age_s: supply ? Math.floor((atMs - supply.observed_at) / 1000) : null,
    },
    ...freshnessField(aged),
    source_verdict: inputs.source_verdict ?? null, source_policy_version: r.source_policy_version,
    divergent_definitions: div,
    representations_netted: nettedLegs(ctx, inputs, cited),
    // The asset this one is a wrapper, receipt or bridged form of, and is counted through (#164).
    represents: inputs.represents?.of ? { kind: inputs.represents.kind ?? null, of: inputs.represents.of } : null,
    netting_status: inputs.netting_status ?? null, netting_reason: inputs.netting_reason ?? null,
    netting_policy_version: r.netting_policy_version,
    // Separate measures, never under a capitalization key.
    fully_diluted_valuation: fdv,
    protocol_tvl: null,
    // FDV: no row on record is not-recorded; a row withheld under a source
    // licence keeps its id with value null, reason licence (#157: null with a reason).
    null_reasons: { protocol_tvl: 'not-applicable',
      ...(fdv == null ? { fully_diluted_valuation: 'not-recorded' } : fdv.value == null ? { fully_diluted_valuation: 'licence' } : {}),
      ...(price ? {} : { price: 'not-recorded' }), ...(supply ? {} : { supply: 'not-recorded' }), ...(fx ? {} : { fx: 'not-applicable' }) },
  };
  const body = envelope({
    data, status: aged?.status === 'stale' && cap.value != null ? 'stale' : 'populated', asOf: atMs, knownAt: ms(r.published_at), now: st.now,
    self: ctx.self, methodologyUrl: METHODOLOGY_URL,
  });
  return respond(body, { explicitAsOf: st.explicitAsOf, request: ctx.request });
}

// The FDV row for a snapshot time: the latest computed row effective by then
// that no other row supersedes.
//
// knownMs is the knowledge cutoff of a read pinned to one snapshot (?snapshot=,
// or an explicit as_of and known_at): that snapshot's published_at. Both the
// candidate row and the row superseding it must have been recorded by then, so
// a correction recorded later neither replaces the value the snapshot was
// published with nor hides it, and a first FDV recorded later does not appear
// in an earlier snapshot. FDV is not part of the hashed snapshot rows; this
// cutoff is what keeps it fixed. The corrected value is read from the next
// publication on (a later snapshot time, or a restated revision).
//
// Owner decision (#587):
//  - knownMs null is every other read (no parameter, as_of alone, known_at
//    alone, or a time after the request clock). It shows the latest FDV on
//    record, with no cutoff. Only snapshot-addressed reads stop at the
//    publication cutoff.
//  - recorded_at is the writer's clock: computeFdv stores it and refuses a
//    caller's value more than RECORDED_AT_SKEW_MS away, so a row written
//    after the publication cannot pass the cutoff. Rows inserted with SQL
//    outside the helper are not covered (optional trigger, #200).
//  - for as_of + known_at the cutoff is the selected revision's published_at,
//    not the requested known_at, so a later known_at shows a correction only
//    where a later revision exists.
async function fdvFor(ctx, subjectId, atMs, knownMs) {
  if (!(await tableExists(ctx.db, 'fdv_observations'))) return null;
  const pinned = knownMs != null;
  const f = await ctx.db.prepare(
    `SELECT * FROM fdv_observations o WHERE o.subject_id = ? AND o.effective_at <= ? AND o.status = 'computed'
        ${pinned ? 'AND o.recorded_at <= ?' : ''}
        AND NOT EXISTS (SELECT 1 FROM fdv_observations r WHERE r.supersedes = o.fdv_id${pinned ? ' AND r.recorded_at <= ?' : ''})
      ORDER BY o.effective_at DESC, o.recorded_at DESC LIMIT 1`,
  ).bind(subjectId, atMs, ...(pinned ? [knownMs, knownMs] : [])).first();
  if (!f) return null;
  const cited = await citedObservations(ctx.db, [{ inputs: JSON.stringify({ price_obs_id: f.price_obs_id, supply_obs_id: f.supply_obs_id, fx_obs_id: f.fx_obs_id }) }]);
  const held = ctx.withheld.has('fully_diluted_valuation') || !sourcesOf(f, cited).every(ctx.permitted);
  return { value: held ? null : f.value, unit: f.currency, effective_at: iso(f.effective_at), fdv_id: f.fdv_id };
}

// History: one point per snapshot time, oldest first, in the latest
// revision public at K (?known_at=, default now). Paged by snapshot time
// (limit default 100, max 500); the cursor carries K, so a snapshot or
// restatement published mid-walk neither appears nor shifts a page (#166).
async function history(ctx, raw) {
  const p = parseId(raw);
  if (p.status !== PARSE_STATUS.valid || !['asset', 'collection'].includes(p.kind)) return ctx.fail('invalid_id', 'not a canonical asset or collection id');
  const q = ctx.url.searchParams;
  const cohort = q.get('cohort') || (p.kind === 'collection' ? 'nft' : 'fungible');
  const limit = q.get('limit') == null ? DEFAULT_LIMIT : Number(q.get('limit'));
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return ctx.fail('invalid_parameter', `limit must be 1–${MAX_LIMIT}`);
  let after = '', knownMs;
  if (q.get('cursor')) {
    const c = decodeCursor(q.get('cursor'));
    if (!c || typeof c.after !== 'string' || !Number.isFinite(c.known_at)) return ctx.fail('invalid_cursor', 'cursor is not valid');
    after = c.after; knownMs = c.known_at;
  } else {
    const k = parseAsOf(q.get('known_at'), ctx.now);
    if (!k.ok) return ctx.fail('invalid_as_of', 'known_at must be ISO-8601 or unix ms');
    knownMs = k.ms;
  }
  const K = iso(knownMs);
  const { results } = await ctx.db.prepare(
    `SELECT h.snapshot_id, h.snapshot_at, h.revision, r.row_status, r.rank, r.reason, r.cap_value, r.cap_status, r.inputs
       FROM rank_snapshots h LEFT JOIN rank_snapshot_rows r ON r.snapshot_id = h.snapshot_id AND r.subject_id = ?
      WHERE h.cohort_id = ? AND h.status IN ${PUBLIC_STATUSES} AND h.published_at <= ? AND h.snapshot_at > ?
        AND NOT EXISTS (SELECT 1 FROM rank_snapshots h2 WHERE h2.cohort_id = h.cohort_id AND h2.snapshot_at = h.snapshot_at
                          AND h2.revision > h.revision AND h2.status IN ${PUBLIC_STATUSES} AND h2.published_at <= ?)
      ORDER BY h.snapshot_at LIMIT ?`,
  ).bind(p.id, cohort, K, after, K, limit + 1).all();
  const more = results.length > limit;
  const page = results.slice(0, limit);
  const cited = await citedObservations(ctx.db, page);
  const data = page.map((x) => licensed(cohort, {
    snapshot_id: x.snapshot_id, snapshot_at: x.snapshot_at, revision: x.revision,
    rank: x.rank ?? null, rank_status: x.row_status ?? 'not-catalogued',
    [measureKeyFor(cohort)]: { value: x.cap_value ?? null, unit: CAP_UNIT, reason: x.cap_value == null ? (x.reason || (x.row_status ? 'not-computed' : 'not-catalogued')) : null, ...measureTag(cohort) },
  }, valueHeld(ctx, cohort, x, cited)));
  const nextQ = new URLSearchParams(q);
  nextQ.delete('known_at');
  if (more) nextQ.set('cursor', encodeCursor({ after: page[page.length - 1].snapshot_at, as_of: ctx.now, known_at: knownMs }));
  const body = envelope({
    data, status: data.length ? 'populated' : 'none-yet', asOf: ctx.now, knownAt: knownMs, now: ctx.now,
    self: ctx.self, next: more ? `${ctx.url.pathname}?${nextQ}` : null, methodologyUrl: METHODOLOGY_URL,
  });
  return respond(body, { request: ctx.request });
}
