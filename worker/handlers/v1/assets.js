// worker/handlers/v1/assets.js — public directory read projection, /api/v1 (#157).
// ----------------------------------------------------------------------------
// Contract: docs/data-contracts/read-api-v1.md.
//
// handleV1Directory(request, env, opts) answers:
//   GET /api/v1/assets                 catalogue list (filters, cursor, as_of)
//   GET /api/v1/assets/{id}            one subject; tombstones are 200, never 404
//   GET /api/v1/resolve                ?chain=&address= | ?provider=&provider_id= | ?ticker= | ?name= | ?address=
//   GET /api/v1/excluded               excluded and unranked queue with reasons
//   GET /api/v1/entities/{id}          issuer / custodian and its linked assets
//   GET /api/v1/registry/changes       public change feed (?since=, cursor)
// and returns null for any other path, so the router can fall through.
//
// Reads only. Public: no cookie, key or session is read here; rate limiting
// stays with the router's per-IP mechanism. Every read is as of `as_of`
// (valid time) and as known at `known_at` (recorded time), using the
// registry's bitemporal columns. Registration in worker/index.js is a
// coordinated follow-up through #200.
// ----------------------------------------------------------------------------

import { parseId, isCanonicalId, canonicalPath, normalizeDeployment, PARSE_STATUS } from '../../lib/ids.js';
import { registryAvailable, relationshipsAsOf, _internals as R } from '../../lib/registry.js';
import { resolveAsset, resolveContract, resolveTicker, publishedDeployments, assetStatusFrom } from '../../lib/registry-lifecycle.js';
import { labelsAsOf, facetsAsOf, classify, METHODOLOGY_URL as CLASSIFICATION_URL } from '../../lib/classification.js';
import { decisionAt, decisionsAt, inclusionQueue, POLICY_V1, POLICY_URL } from '../../lib/inclusion.js';
import { subjectMarker, POLICY_URL as CORRECTIONS_POLICY_URL } from '../../lib/corrections.js';
import {
  envelope, respond, errorBody, parseAsOf, encodeCursor, decodeCursor, ERROR_CODES,
} from '../../lib/read-envelope.js';

// The wording rule for list counts (#157): never "all assets".
const COVERAGE_WORDING = 'counts are of catalogued subjects, not of every asset that exists';

const PREFIX = '/api/v1';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const SUBJECT_TYPE = { fungible: 'asset', nft_collection: 'nft_collection' };
// Subject type of a canonical id, by its kind (#156). An id of another kind keeps its own name.
const KIND_SUBJECT = { collection: 'nft_collection' };
// Inclusion decision → item status.
const DECISION_STATUS = { included: 'active', unranked: 'unranked', excluded: 'excluded', pending: 'pending' };

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

/**
 * opts: { now(), withheldFields: Set<string> } — withheldFields lists item
 * fields a source licence forbids publishing (#114, #195), e.g.
 * 'deployments.decimals'. They are returned null with reason 'licence'.
 */
export async function handleV1Directory(request, env, opts = {}) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(PREFIX + '/')) return null;
  const path = url.pathname.slice(PREFIX.length);
  const route = matchRoute(path);
  if (!route) return null;

  const now = (opts.now || Date.now)();
  const self = url.pathname + url.search;
  const fail = (code, message) => respond(errorBody(code, message, { now, self }), { httpStatus: ERROR_CODES[code] });
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('method_not_allowed', 'read-only API');

  const db = env.HEALTH_DB;
  let available = false;
  try { available = !!db && (await registryAvailable(db)); } catch { available = false; }
  if (!available) return fail('registry_unavailable', 'the registry cannot be read; retry later');

  const asOfP = parseAsOf(url.searchParams.get('as_of'), now);
  if (!asOfP.ok) return fail('invalid_as_of', 'as_of must be ISO-8601 or unix ms');
  // ?known_at= reads the registry as it was recorded at K (default now), so
  // what was published before a later correction is reproducible. Only a
  // read pinned on both axes is immutable; ?as_of= alone can still change
  // when a retroactive correction is recorded, so it is not cached long.
  const knownP = parseAsOf(url.searchParams.get('known_at'), now);
  if (!knownP.ok) return fail('invalid_as_of', 'known_at must be ISO-8601 or unix ms');
  // A time after the request clock is read as now, so that answer can still change.
  const fixed = (t) => t.explicit && !t.clamped;
  const ctx = {
    db, url, now, self, request, asOf: asOfP.ms, explicitAsOf: fixed(asOfP) && fixed(knownP), knownAt: knownP.ms,
    inPast: asOfP.explicit || knownP.explicit, asOfGiven: asOfP.explicit,
    withheld: opts.withheldFields instanceof Set ? opts.withheldFields : new Set(opts.withheldFields || []), fail,
  };
  try {
    return await route.fn(ctx, ...route.args);
  } catch (e) {
    console.error('[v1] read failed:', e?.message || e);
    return fail('registry_unavailable', 'the registry read failed');
  }
}

function matchRoute(path) {
  let m;
  if (path === '/assets') return { fn: listAssets, args: [] };
  if ((m = path.match(/^\/assets\/([^/]+)$/))) return { fn: getAsset, args: [decodeURIComponent(m[1])] };
  if (path === '/resolve') return { fn: resolve, args: [] };
  if (path === '/excluded') return { fn: excluded, args: [] };
  if ((m = path.match(/^\/entities\/([^/]+)$/))) return { fn: getEntity, args: [decodeURIComponent(m[1])] };
  if (path === '/registry/changes') return { fn: changes, args: [] };
  return null;
}

// ---------------------------------------------------------------------------
// Item projection
// ---------------------------------------------------------------------------

const all = async (db, sql, ...b) => (await db.prepare(sql).bind(...b).all()).results;
const one = (db, sql, ...b) => db.prepare(sql).bind(...b).first();
const T = (ctx) => ({ asOf: ctx.asOf, knownAt: ctx.knownAt });

function provenanceOf(row, what) {
  return {
    field: what, source_ref: row.source_ref, observed_at: iso(row.observed_at),
    recorded_at: iso(row.recorded_at), evidence_locator: row.evidence_locator, evidence_hash: row.evidence_hash ?? null,
  };
}

async function namesAt(ctx, subjectId) {
  const rows = await all(ctx.db, `SELECT * FROM registry_names WHERE subject_id = ? AND state <> 'disputed' AND ${R.AS_OF_SQL}
    ORDER BY recorded_at DESC, id DESC`, subjectId, ...R.asOfBinds(ctx.asOf, ctx.knownAt));
  const pick = (k) => rows.find((r) => r.name_kind === k) || null;
  return { ticker: pick('ticker'), display_name: pick('display_name'), legal_name: pick('legal_name') };
}

function nullable(value, reason) { return value == null ? { value: null, reason } : { value, reason: null }; }

/** Apply licence withholding: listed paths become null with reason 'licence'. */
function withhold(ctx, item) {
  const nulls = { ...item.null_reasons };
  for (const field of ctx.withheld) {
    const [head, sub] = field.split('.');
    if (!(head in item)) continue;
    if (sub && Array.isArray(item[head])) {
      item[head] = item[head].map((x) => (sub in x ? { ...x, [sub]: null } : x));
      nulls[field] = 'licence';
    } else if (!sub) {
      item[head] = null;
      nulls[field] = 'licence';
    }
  }
  item.null_reasons = nulls;
  return item;
}

// List reads (#157): load the per-subject tables once for the whole as-of
// set instead of once per subject. Same predicates and orderings as
// namesAt / labelsAsOf / publishedDeployments / decisionAt, so the
// projected items are identical; the statement count no longer grows with
// the catalogue (see docs/data-contracts/read-api-v1.md, measured cost).
async function prefetch(ctx) {
  const b = R.asOfBinds(ctx.asOf, ctx.knownAt);
  const [names, labels, deps, events, decisions] = await Promise.all([
    all(ctx.db, `SELECT * FROM registry_names WHERE state <> 'disputed' AND ${R.AS_OF_SQL} ORDER BY subject_id, recorded_at DESC, id DESC`, ...b),
    all(ctx.db, `SELECT * FROM registry_labels WHERE ${R.AS_OF_SQL} ORDER BY subject_id, id`, ...b),
    all(ctx.db, `SELECT * FROM registry_deployments WHERE ${R.PUBLISHED_SQL} AND ${R.AS_OF_SQL}
      ORDER BY asset_id, valid_from, id`, ctx.knownAt, ...b),
    all(ctx.db, `SELECT row_ref, after_json, evidence_locator FROM registry_events
      WHERE table_name = 'registry_assets' AND recorded_at <= ? ORDER BY id`, ctx.knownAt),
    decisionsAt(ctx.db, ctx.asOf, ctx.knownAt),
  ]);
  const group = (rows, key) => { const m = new Map(); for (const r of rows) { const k = r[key]; if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return m; };
  return { names: group(names, 'subject_id'), labels: group(labels, 'subject_id'), deps: group(deps, 'asset_id'), events: group(events, 'row_ref'), decisions };
}

async function summarize(ctx, asset, { detail = false, pre = null, lifecycle } = {}) {
  const subject = { subject_type: SUBJECT_TYPE[asset.asset_kind], subject_id: asset.id };
  let names, labels, deps, decision;
  if (pre) {
    const nrows = pre.names.get(asset.id) || [];
    const pick = (k) => nrows.find((r) => r.name_kind === k) || null;
    names = { ticker: pick('ticker'), display_name: pick('display_name'), legal_name: pick('legal_name') };
    labels = { classification: classify(pre.labels.get(asset.id) || []) };
    deps = pre.deps.get(asset.id) || [];
    // The lifecycle state that held at as_of, as known at known_at. The row's
    // own status column is the current one, so it is never read here.
    lifecycle = assetStatusFrom(pre.events.get(asset.id) || [], asset, ctx.asOf).status;
    decision = pre.decisions.get(`${subject.subject_type}|${subject.subject_id}`) || null;
  } else {
    [names, labels, deps, decision] = await Promise.all([
      namesAt(ctx, asset.id), labelsAsOf(ctx.db, asset.id, T(ctx)), publishedDeployments(ctx.db, asset.id, T(ctx)),
      decisionAt(ctx.db, subject, ctx.asOf, ctx.knownAt),
    ]);
  }
  const cls = labels.classification || classify([]);
  const status = lifecycle === 'delisted' ? 'delisted' : decision ? DECISION_STATUS[decision.decision] : 'pending';
  const ticker = nullable(names.ticker?.value ?? null, 'not-recorded');
  const display = nullable(names.display_name?.value ?? null, 'not-recorded');
  const item = {
    subject, id: asset.id, canonical_path: canonicalPath(asset.id, { api: true }),
    status, lifecycle, as_of: iso(ctx.asOf),
    ticker: ticker.value, display_name: display.value,
    class: cls.primary, classification_status: cls.status, labels: cls.labels,
    chains: [...new Set(deps.map((d) => `${d.chain_namespace}:${d.chain_reference}`))].sort(),
    inclusion: decision
      ? { decision: decision.decision, reasons: decision.reasons, policy_version: decision.policy_version, decided_at: iso(decision.decided_at), policy_url: POLICY_URL }
      : null,
    null_reasons: {
      ...(ticker.reason ? { ticker: ticker.reason } : {}),
      ...(display.reason ? { display_name: display.reason } : {}),
      ...(cls.primary == null ? { class: 'not-recorded' } : {}),
      ...(decision ? {} : { inclusion: 'not-recorded' }),
    },
    provenance: [provenanceOf(asset, 'subject'), ...(names.ticker ? [provenanceOf(names.ticker, 'ticker')] : []),
      ...(names.display_name ? [provenanceOf(names.display_name, 'display_name')] : [])],
  };
  if (detail) {
    const [facets, rels] = await Promise.all([facetsAsOf(ctx.db, asset.id, T(ctx)), relationshipsAsOf(ctx.db, asset.id, T(ctx))]);
    const issuer = rels.relationships.find((r) => r.kind === 'issued_by' && r.from_id === asset.id) || null;
    item.legal_name = names.legal_name?.value ?? null;
    if (item.legal_name == null) item.null_reasons.legal_name = 'not-recorded';
    item.deployments = deps.map((d) => ({
      id: d.id, natural_key: d.natural_key, chain: `${d.chain_namespace}:${d.chain_reference}`,
      token_standard: d.token_standard, address: d.asset_reference, decimals: d.decimals ?? null,
      status: d.status, valid_from: iso(d.valid_from), valid_to: iso(d.valid_to),
    }));
    item.issuer = issuer ? { id: issuer.to_id, canonical_path: canonicalPath(issuer.to_id, { api: true }) } : null;
    if (!issuer) item.null_reasons.issuer = 'not-recorded';
    item.control_facets = facets.facets;
    item.classification_url = CLASSIFICATION_URL; // #151: what the classes and facets mean
    item.relationships = rels.relationships.map((r) => ({
      kind: r.kind, from: r.from_id, to: r.to_id, ratio: r.ratio ?? null, valid_from: iso(r.valid_from), valid_to: iso(r.valid_to),
    }));
    // Corrections (#158): none | correction-open | disputed, and the policy link.
    try {
      item.corrections = { marker: await subjectMarker(ctx.db, asset.id, T(ctx)), policy_url: CORRECTIONS_POLICY_URL,
        log: `${canonicalPath(asset.id, { api: true })}/corrections` };
    } catch {
      item.corrections = null; // tables absent on an older schema
      item.null_reasons.corrections = 'not-available';
    }
    for (const d of deps) item.provenance.push(provenanceOf(d, `deployment:${d.id}`));
  }
  return withhold(ctx, item);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function limitOf(ctx) {
  const v = ctx.url.searchParams.get('limit');
  if (v == null) return { ok: true, n: DEFAULT_LIMIT };
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_LIMIT ? { ok: true, n } : { ok: false };
}

async function listAssets(ctx) {
  const q = ctx.url.searchParams;
  const lim = limitOf(ctx);
  if (!lim.ok) return ctx.fail('invalid_parameter', `limit must be 1–${MAX_LIMIT}`);
  let after = '';
  if (q.get('cursor')) {
    const c = decodeCursor(q.get('cursor'));
    if (!c) return ctx.fail('invalid_cursor', 'cursor is not valid');
    after = c.after; ctx.knownAt = c.known_at; ctx.asOf = c.as_of; ctx.explicitAsOf = true;
  }
  const decisionF = q.get('decision');
  if (decisionF && !['included', 'unranked', 'excluded', 'pending'].includes(decisionF)) return ctx.fail('invalid_parameter', 'unknown decision');
  const filters = { class: q.get('class'), chain: q.get('chain'), issuer: q.get('issuer'), decision: decisionF, text: (q.get('q') || '').toLowerCase() };
  if (filters.issuer && !isCanonicalId(filters.issuer, 'entity')) return ctx.fail('invalid_parameter', 'issuer must be an entity id');

  // Every catalogued subject valid at as_of (as known at known_at), in id order.
  const rows = await all(ctx.db, `SELECT * FROM registry_assets WHERE ${R.AS_OF_SQL} ORDER BY id`, ...R.asOfBinds(ctx.asOf, ctx.knownAt));
  const issuedBy = filters.issuer
    ? new Set((await all(ctx.db, `SELECT from_id FROM registry_relationships WHERE kind = 'issued_by' AND to_id = ? AND state <> 'disputed' AND ${R.AS_OF_SQL}`,
      filters.issuer, ...R.asOfBinds(ctx.asOf, ctx.knownAt))).map((r) => r.from_id))
    : null;
  const matched = [];
  const pre = await prefetch(ctx);
  for (const a of rows) {
    if (issuedBy && !issuedBy.has(a.id)) continue;
    const it = await summarize(ctx, a, { pre });
    if (filters.class && it.class !== filters.class) continue;
    if (filters.chain && !it.chains.includes(filters.chain)) continue;
    const decision = it.inclusion ? it.inclusion.decision : 'pending';
    if (filters.decision && decision !== filters.decision) continue;
    if (filters.text && !`${it.ticker || ''} ${it.display_name || ''}`.toLowerCase().includes(filters.text)) continue;
    matched.push(it);
  }
  const counts = { matched: matched.length, included: 0, unranked: 0, excluded: 0, pending: 0 };
  for (const it of matched) counts[it.inclusion ? it.inclusion.decision : 'pending']++;
  const page = matched.filter((it) => it.id > after).slice(0, lim.n);
  const last = page[page.length - 1];
  const more = last && matched.some((it) => it.id > last.id);
  const nextQ = new URLSearchParams(q);
  if (more) nextQ.set('cursor', encodeCursor({ after: last.id, as_of: ctx.asOf, known_at: ctx.knownAt }));
  const coverage = {
    scope: 'catalogue',
    wording: COVERAGE_WORDING,
    catalogued: rows.length, ...counts, inclusion_policy_url: POLICY_URL,
  };
  const body = envelope({
    data: page, status: matched.length ? 'populated' : 'empty', asOf: ctx.asOf, knownAt: ctx.knownAt, now: ctx.now,
    policyVersion: POLICY_V1.version, coverage, self: ctx.self, next: more ? `${ctx.url.pathname}?${nextQ}` : null,
  });
  return respond(body, { explicitAsOf: ctx.explicitAsOf, request: ctx.request });
}

async function getAsset(ctx, raw) {
  const p = parseId(raw);
  if (p.status !== PARSE_STATUS.valid || !['asset', 'collection'].includes(p.kind)) return ctx.fail('invalid_id', 'not a canonical asset or collection id');
  const r = await resolveAsset(ctx.db, p.id, T(ctx));
  if (r.status === 'unavailable') return ctx.fail('registry_unavailable', 'the registry cannot be read');
  if (r.status === 'not-found') {
    // An id the registry never issued (or not valid yet at as_of) is a 404;
    // a retired one is a 200 tombstone below.
    return ctx.fail('not_found', 'no subject with this id at as_of');
  }
  let data;
  if (r.status === 'tombstoned') {
    const t = r.tombstone;
    data = {
      subject: { subject_type: p.kind === 'asset' ? 'asset' : 'nft_collection', subject_id: p.id }, id: p.id,
      canonical_path: canonicalPath(p.id, { api: true }), status: 'tombstoned', as_of: iso(ctx.asOf),
      tombstone: {
        reason: t.reason, effective_at: iso(t.effective_at), successor: t.successor,
        successors: t.successors, successor_links: t.successors.map((s) => canonicalPath(s, { api: true })), evidence: t.evidence,
      },
      corrections_policy_url: CORRECTIONS_POLICY_URL,
      null_reasons: t.successors.length ? {} : { successor: 'not-applicable' },
      provenance: [],
    };
  } else {
    data = await summarize(ctx, r.asset, { detail: true, lifecycle: r.lifecycle });
    if (r.status === 'resolved-historical') data.resolution = 'resolved-historical';
  }
  const body = envelope({
    data, status: 'populated', asOf: ctx.asOf, knownAt: ctx.knownAt,
    now: ctx.now, policyVersion: POLICY_V1.version, self: ctx.self,
  });
  return respond(body, { explicitAsOf: ctx.explicitAsOf, request: ctx.request });
}

// Kinds with a by-id read under /api/v1. A protocol has none, so its candidate
// carries canonical_path null and not a link that would answer 404.
const READABLE = new Set(['asset', 'collection', 'entity']);
const MAX_CANDIDATES = 50;

/**
 * Subjects of any kind (asset, collection, entity, protocol) that carried this
 * exact name at as_of: display or legal name, ignoring ASCII case. A name is
 * not an identifier, so several matches are ambiguous and none is preferred.
 */
async function resolveName(ctx, name) {
  const rows = await all(ctx.db, `SELECT DISTINCT subject_id FROM registry_names
    WHERE name_kind IN ('display_name', 'legal_name') AND value = ? COLLATE NOCASE AND state <> 'disputed' AND ${R.AS_OF_SQL}
    ORDER BY subject_id LIMIT ?`, name.trim(), ...R.asOfBinds(ctx.asOf, ctx.knownAt), MAX_CANDIDATES);
  return pickOne(rows.map((x) => x.subject_id));
}

function pickOne(ids) {
  return { status: ids.length === 0 ? 'not-found' : ids.length > 1 ? 'ambiguous' : 'resolved', id: ids.length === 1 ? ids[0] : null, candidates: ids };
}

/**
 * An EVM address with no chain. The same address can be a different contract on
 * every chain, so each match names its chain and two assets are ambiguous.
 * Each match then follows the same rules as a chain+address read.
 */
async function resolveBareAddress(ctx, address, standard) {
  const n = normalizeDeployment({ chainNamespace: 'eip155', chainReference: '1', assetNamespace: standard, assetReference: address });
  if (n.status !== PARSE_STATUS.valid || standard === 'slip44') return { invalid: true };
  const rows = await all(ctx.db, `SELECT chain_reference FROM registry_deployments
    WHERE chain_namespace = 'eip155' AND asset_namespace = ? AND asset_reference = ? AND recorded_at <= ? ORDER BY natural_key LIMIT ?`,
  n.parts.assetNamespace, n.parts.assetReference, ctx.knownAt, MAX_CANDIDATES);
  const hits = (await Promise.all(rows.map(async (d) => ({
    chain: `eip155:${d.chain_reference}`,
    r: await resolveContract(ctx.db, { ...n.parts, chainReference: d.chain_reference }, T(ctx)),
  })))).filter((h) => ['resolved', 'resolved-historical', 'tombstoned'].includes(h.r.status));
  const ids = [...new Set(hits.map((h) => h.r.assetId))].sort();
  const extra = new Map(ids.map((id) => [id, { matches: hits.filter((h) => h.r.assetId === id).map((h) => ({ chain: h.chain, resolution: h.r.status })) }]));
  if (ids.length !== 1) return { ...pickOne(ids), extra };
  // One asset: a deployment still in force answers before a retired one.
  const best = ['resolved', 'resolved-historical', 'tombstoned'].map((s) => hits.find((h) => h.r.status === s)).find(Boolean);
  return { ...best.r, id: ids[0], candidates: ids, extra };
}

async function resolve(ctx) {
  const q = ctx.url.searchParams;
  let r, by;
  if (q.get('chain') && q.get('address')) {
    by = 'contract';
    const [chainNamespace, chainReference] = q.get('chain').split(':');
    if (!chainNamespace || !chainReference) return ctx.fail('invalid_parameter', 'chain must be CAIP-2, e.g. eip155:1');
    r = await resolveContract(ctx.db, { chainNamespace, chainReference, assetNamespace: q.get('standard') || 'erc20', assetReference: q.get('address') }, T(ctx));
    if (r.status === 'provisional') r = { status: 'not-found' }; // provisional deployments are never public
    if (!['resolved', 'resolved-historical', 'tombstoned', 'not-found'].includes(r.status)) return ctx.fail('invalid_parameter', `address: ${r.status}`);
    r = { ...r, id: r.assetId ?? null, candidates: r.assetId ? [r.assetId] : [] };
  } else if (q.get('provider') && q.get('provider_id')) {
    by = 'provider';
    const rows = await all(ctx.db, `SELECT DISTINCT subject_id FROM registry_identifier_mappings
      WHERE provider = ? AND provider_id = ? AND state <> 'disputed' AND ${R.AS_OF_SQL} ORDER BY subject_id`,
      q.get('provider'), q.get('provider_id'), ...R.asOfBinds(ctx.asOf, ctx.knownAt));
    const ids = rows.map((x) => x.subject_id);
    r = { status: ids.length === 0 ? 'not-found' : ids.length > 1 ? 'ambiguous' : 'resolved', id: ids.length === 1 ? ids[0] : null, candidates: ids };
  } else if (q.get('ticker')) {
    by = 'ticker';
    r = await resolveTicker(ctx.db, q.get('ticker'), T(ctx));
    // A ticker never yields one guess when several match.
    if (r.status === 'ambiguous') r.id = null;
  } else if (q.get('name')) {
    by = 'name';
    r = await resolveName(ctx, q.get('name'));
  } else if (q.get('address')) {
    by = 'address';
    r = await resolveBareAddress(ctx, q.get('address'), q.get('standard') || 'erc20');
    if (r.invalid) return ctx.fail('invalid_parameter', 'address is not valid for this standard; give chain+address');
  } else {
    return ctx.fail('invalid_parameter', 'give chain+address, address, provider+provider_id, ticker or name');
  }
  // One asset or collection answered: when it has itself been merged, split or
  // redenominated, say so and name its successor, whichever way it was looked up.
  if (['resolved', 'resolved-historical'].includes(r.status) && ['asset', 'collection'].includes(parseId(r.id).kind)) {
    const a = await resolveAsset(ctx.db, r.id, T(ctx));
    if (a.status === 'tombstoned') r = { ...r, status: 'tombstoned', tombstone: a.tombstone };
  }
  const data = {
    by, resolution: r.status, subject_id: r.status === 'ambiguous' ? null : (r.id ?? null),
    candidates: (r.candidates || []).map((id) => ({
      id, canonical_path: READABLE.has(parseId(id).kind) ? canonicalPath(id, { api: true }) : null, ...(r.extra?.get(id) || {}),
    })),
    tombstone: r.tombstone ? { reason: r.tombstone.reason, effective_at: iso(r.tombstone.effective_at), successor: r.tombstone.successor ?? null } : null,
  };
  const body = envelope({ data, status: 'populated', asOf: ctx.asOf, knownAt: ctx.knownAt, now: ctx.now, self: ctx.self });
  return respond(body, { explicitAsOf: ctx.explicitAsOf, request: ctx.request });
}

async function excluded(ctx) {
  const q = ctx.url.searchParams;
  const r = await inclusionQueue(ctx.db, { reason: q.get('reason') || undefined, class: q.get('class') || undefined, chain: q.get('chain') || undefined,
    ...(ctx.inPast ? { asOf: ctx.asOf, knownAt: ctx.knownAt } : {}) });
  if (r.status === 'unavailable') return ctx.fail('registry_unavailable', r.reason);
  const data = r.rows.map((x) => ({
    subject: { subject_type: x.subject_type, subject_id: x.subject_id }, status: x.decision,
    reasons: x.reasons, policy_version: x.policy_version, decided_at: iso(x.decided_at), class: x.class ?? null, chains: x.chains,
    under_review: x.under_review, as_of: iso(ctx.asOf),
    // Who decided is a kind (the job or a steward), never a person's id.
    provenance: [{ field: 'decision', source_ref: x.decided_by_kind === 'steward' ? 'steward' : `inclusion-policy/${x.policy_version}`,
      observed_at: iso(x.decided_at), recorded_at: iso(x.decided_at), evidence_locator: `inclusion-decision:${x.decision_id}`, evidence_hash: null }],
  }));
  const body = envelope({
    data, status: data.length ? 'populated' : 'empty', asOf: ctx.asOf, knownAt: ctx.knownAt, now: ctx.now,
    policyVersion: POLICY_V1.version,
    // #157: every list states how many catalogued subjects matched its filters, beside the queue totals.
    coverage: { scope: 'catalogue', wording: COVERAGE_WORDING, matched: data.length, ...r.counts, inclusion_policy_url: r.policy_url }, self: ctx.self, methodologyUrl: r.policy_url,
  });
  return respond(body, { request: ctx.request });
}

async function getEntity(ctx, raw) {
  const p = parseId(raw);
  if (p.status !== PARSE_STATUS.valid || p.kind !== 'entity') return ctx.fail('invalid_id', 'not a canonical entity id');
  const row = await one(ctx.db, 'SELECT * FROM registry_entities WHERE id = ? AND recorded_at <= ?', p.id, ctx.knownAt);
  if (!row || ctx.asOf < row.valid_from) return ctx.fail('not_found', 'no entity with this id at as_of');
  const names = await namesAt(ctx, p.id);
  const links = await all(ctx.db, `SELECT kind, from_id FROM registry_relationships WHERE to_id = ? AND kind IN ('issued_by', 'custodied_by')
    AND state <> 'disputed' AND ${R.AS_OF_SQL} ORDER BY from_id`, p.id, ...R.asOfBinds(ctx.asOf, ctx.knownAt));
  const ended = row.valid_to != null && row.closed_at <= ctx.knownAt && ctx.asOf >= row.valid_to;
  const data = {
    subject: { subject_type: 'entity', subject_id: p.id }, id: p.id, kind: row.kind,
    status: ended ? 'tombstoned' : 'active', as_of: iso(ctx.asOf),
    legal_name: names.legal_name?.value ?? null, display_name: names.display_name?.value ?? null,
    successor: row.successor_id ?? null,
    assets: links.map((l) => ({ id: l.from_id, relationship: l.kind, canonical_path: canonicalPath(l.from_id, { api: true }) })),
    null_reasons: {
      ...(names.legal_name ? {} : { legal_name: 'not-recorded' }), ...(names.display_name ? {} : { display_name: 'not-recorded' }),
    },
    provenance: [provenanceOf(row, 'subject')],
  };
  const body = envelope({ data, status: 'populated', asOf: ctx.asOf, knownAt: ctx.knownAt, now: ctx.now, self: ctx.self });
  return respond(body, { explicitAsOf: ctx.explicitAsOf, request: ctx.request });
}

/** { subject_type, subject_id } of a canonical registry id, or null when it is not one. */
function subjectOfId(id) {
  const p = parseId(id);
  return p.status === PARSE_STATUS.valid ? { subject_type: KIND_SUBJECT[p.kind] ?? p.kind, subject_id: p.id } : null;
}

// When a change took effect, as each item states it: from its row, else when it was observed.
const EFFECTIVE_SQL = "COALESCE(json_extract(after_json, '$.effective_at'), json_extract(after_json, '$.valid_from'), observed_at)";

async function changes(ctx) {
  const q = ctx.url.searchParams;
  const lim = limitOf(ctx);
  if (!lim.ok) return ctx.fail('invalid_parameter', `limit must be 1–${MAX_LIMIT}`);
  const sinceP = parseAsOf(q.get('since') || '0', ctx.now);
  if (!sinceP.ok) return ctx.fail('invalid_parameter', 'since must be ISO-8601 or unix ms');
  let afterId = 0;
  if (q.get('cursor')) {
    const c = decodeCursor(q.get('cursor'));
    if (!c || !/^\d+$/.test(c.after)) return ctx.fail('invalid_cursor', 'cursor is not valid');
    afterId = Number(c.after); ctx.knownAt = c.known_at;
  }
  // ?as_of= keeps the changes that had taken effect by then: the same date each item shows.
  const where = `recorded_at > ? AND recorded_at <= ?${ctx.asOfGiven ? ` AND ${EFFECTIVE_SQL} <= ?` : ''}`;
  const binds = [sinceP.ms, ctx.knownAt, ...(ctx.asOfGiven ? [ctx.asOf] : [])];
  const rows = await all(ctx.db, `SELECT id, op, subject_id, reason, after_json, source_ref, recorded_at, observed_at, evidence_locator, evidence_hash
    FROM registry_events WHERE ${where} AND id > ? ORDER BY id LIMIT ?`, ...binds, afterId, lim.n + 1);
  const total = await one(ctx.db, `SELECT COUNT(*) AS events, COUNT(DISTINCT subject_id) AS subjects FROM registry_events WHERE ${where}`, ...binds);
  const more = rows.length > lim.n;
  const page = rows.slice(0, lim.n);
  const data = page.map((e) => {
    const after = e.after_json ? JSON.parse(e.after_json) : {};
    return {
      seq: e.id, op: e.op, subject: subjectOfId(e.subject_id), subject_id: e.subject_id, reason: e.reason,
      effective_at: iso(after.effective_at ?? after.valid_from ?? e.observed_at), recorded_at: iso(e.recorded_at),
      evidence_locator: e.evidence_locator, as_of: iso(ctx.asOf), provenance: [provenanceOf(e, 'change')],
    };
  });
  const nextQ = new URLSearchParams(q);
  if (more) nextQ.set('cursor', encodeCursor({ after: String(page[page.length - 1].id), as_of: ctx.now, known_at: ctx.knownAt }));
  const body = envelope({
    data, status: data.length ? 'populated' : 'empty', asOf: ctx.asOf, knownAt: ctx.knownAt, now: ctx.now,
    // Events and subjects with an event, of the whole feed and not of this page.
    coverage: { scope: 'registry-changes', matched_events: total.events, matched_subjects: total.subjects,
      wording: 'counts are of changes to catalogued subjects, not of every change that happened' },
    self: ctx.self, next: more ? `${ctx.url.pathname}?${nextQ}` : null,
  });
  return respond(body, { request: ctx.request });
}
