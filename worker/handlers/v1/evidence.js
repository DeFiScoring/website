// worker/handlers/v1/evidence.js — signed-out evidence of one published asset snapshot, /api/v1 (#222).
// ----------------------------------------------------------------------------
// Contract: docs/data-contracts/read-api-v1.md, "Asset evidence (#222)".
//
//   GET /api/v1/assets/{id}/evidence[?as_of=|?snapshot=][&format=json|csv]
//
// Returns null for any other path. opts: { now, register, licenceRegister }
//   register         a licence register already in the shape the browser export reads
//                    ({ register_version, sources: { <source_id>: { redistribution, licence } } }).
//                    Explicit injection (tests); null means "no register": nothing is
//                    cleared, every value is withheld under licence and named as such.
//   licenceRegister  a source-licences/1 document to use in place of the channel register.
//   Neither (what the router passes): the channel register (owner decision 2026-12-16,
//   #222/#195), docs/data-contracts/source-licences.json bundled into the Worker, read for
//   the `api` channel by sourceRegisterFor() in worker/lib/licence-register.js. No fetch,
//   no KV. An invalid register clears nothing (fail closed); a source absent from it is
//   withheld with licence "not in the licence register".
//
// Everything is read from a published risk snapshot (#179) and the lineage
// chain its item references (#175): the item, the features behind each driver
// and the observations behind each feature, each with value, unit, source,
// data status (#119 words) and age at the snapshot's as-of. Nothing is
// recomputed and no provider is called. #184 extends the same body with its
// evidence items (stance) and the override markers in force at publication.
//
// Snapshot selection:
//   ?snapshot=<id>  that published snapshot, marked superseded if a revision exists
//   ?as_of=<time>   the latest snapshot of the subject with as-of and publication
//                   at or before <time> (what was current then); none → not_found
//                   with reason no_snapshot, never current data under an old date
//   neither         the cohort's current snapshot (its pointer, #179)
//
// ?format=json|csv returns the export file built by assets/js/research-export.js
// from this same body, so the endpoint, the JSON export and the CSV export
// describe one snapshot with one set of values (test/v1-evidence.mjs).
//
// Cache: per snapshot. The ETag starts with the snapshot id and adds a short
// digest of the body (superseded and override-state markers can appear later,
// as in handlers/snapshots.js); max-age 300.
// ----------------------------------------------------------------------------

import { handleV1Rankings } from './rankings.js';
import { envelope, canonicalJson, parseAsOf, errorBody, ERROR_CODES, LICENSE_NOTICE } from '../../lib/read-envelope.js';
import { getItem, currentPointer } from '../../lib/snapshot.js';
import { evidenceExport } from '../../lib/risk-cohort.js';
import { FEATURE_CONTRACTS } from '../../lib/risk-features.js';
import { assetEvidencePayload, evidenceItemsFor, redistributable } from '../../lib/evidence.js';
import { listOverrides, overrideState } from '../../lib/overrides.js';
import { sourceRegisterFor } from '../../lib/licence-register.js';
// The channel register (#195), bundled: the endpoint never fetches or caches it.
import CHANNEL_REGISTER from '../../../docs/data-contracts/source-licences.json' with { type: 'json' };
// The browser export module, so the server download and the page download share one builder
// (format parity, CSV injection rules, licence markers). It registers globalThis.DefiResearchExport.
import '../../../assets/js/research-export.js';

const PREFIX = '/api/v1';
const SNAPSHOT_ID = /^[0-9a-f]{64}$/;
const SUBJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SUBJECT_TYPE = 'asset';
export const EVIDENCE_VERSION = '1';
const MARKED = 'public, max-age=300';
const SHORT = 'public, max-age=60';
const DAY = 86400000;

/** Dimension state (decide()) → #119 data-status word, with the reason for anything not observed. */
const DIM_STATUS = Object.freeze({ assessed: 'observed', stale: 'stale', insufficient: 'insufficient', conflicting: 'conflicting' });
const dimStatus = (state) => DIM_STATUS[state] || 'unavailable';

const ms = (s) => (s == null ? null : Date.parse(s));
const ageSeconds = (at, asOf) => (at == null ? null : Math.max(0, Math.round((ms(asOf) - ms(at)) / 1000)));
/** The register this request is checked against (see opts above); null clears nothing. */
export function resolveRegister(opts, now) {
  if (opts.register !== undefined) return opts.register || null;
  const doc = opts.licenceRegister !== undefined ? opts.licenceRegister : CHANNEL_REGISTER;
  try { return sourceRegisterFor(doc, 'api', now); } catch { return null; }
}

const label = (k) => k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function handleV1Evidence(request, env, opts = {}) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(PREFIX + '/')) return null;
  const m = url.pathname.slice(PREFIX.length).match(/^\/assets\/([^/]+)\/evidence$/);
  if (!m) return null;

  const now = (opts.now || Date.now)();
  const self = url.pathname + url.search;
  const fail = (code, message, extra = null) => {
    const body = errorBody(code, message, { now, self });
    if (extra) Object.assign(body.data.error, extra);
    const status = ERROR_CODES[code];
    return reply(body, { status, cache: status >= 500 ? 'no-store' : status === 404 ? SHORT : 'no-store' });
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('method_not_allowed', 'read-only API');
  let id;
  try { id = decodeURIComponent(m[1]); } catch { return fail('invalid_id', 'the asset identifier is not valid'); }
  if (!SUBJECT_ID.test(id)) return fail('invalid_id', `'${id.slice(0, 64)}' is not an asset identifier`);
  const q = url.searchParams;
  const format = q.get('format') || null;
  if (format && format !== 'json' && format !== 'csv') return fail('invalid_parameter', 'format is json or csv');
  const snapParam = q.get('snapshot');
  if (snapParam && !SNAPSHOT_ID.test(snapParam)) return fail('invalid_parameter', 'snapshot is a 64-character snapshot id');
  const asOf = parseAsOf(q.get('as_of'), now);
  if (!asOf.ok) return fail('invalid_as_of', 'as_of is an ISO-8601 time or unix milliseconds');
  if (snapParam && asOf.explicit) return fail('invalid_parameter', 'give snapshot or as_of, not both');

  const db = env?.HEALTH_DB;
  try {
    if (!db) throw new Error('no database binding');
    await db.prepare('SELECT 1 FROM risk_snapshot_items LIMIT 1').first();
  } catch {
    return fail('registry_unavailable', 'published snapshots cannot be read; the evidence export is unavailable');
  }

  try {
    const pick = await selectSnapshot(db, id, { snapParam, asOf, now });
    if (pick.error) return fail('not_found', pick.error.text, pick.error.extra);
    const got = await getItem(db, pick.snapshot_id, SUBJECT_TYPE, id);
    if (got.status === 'integrity_error') return fail('registry_unavailable', 'the snapshot failed its integrity check; no item is served', { reason: 'integrity_error' });
    if (got.status !== 'ok' && got.status !== 'item_withheld') return fail('not_found', `asset ${id} is not in snapshot ${pick.snapshot_id}`, { reason: got.status });
    // #754: a rolled-back model's rating is not a current one. The snapshot itself stays readable by id
    // or as-of, marked model_withdrawn, but no cache or conditional read may confirm it.
    const withdrawn = got.item.model_withdrawn === true;
    if (withdrawn && !snapParam && !asOf.explicit) {
      const body = errorBody('not_found', `the current rating of ${id} came from a withdrawn model version; no current rating is served`, { now, self });
      Object.assign(body.data.error, { reason: 'model_withdrawn', snapshots: [{ snapshot_id: pick.snapshot_id, as_of: got.item.as_of }] });
      return reply(body, { status: 404, cache: 'no-store' });
    }
    const register = resolveRegister(opts, now);
    const data = await evidenceBody(db, got, { id, register, now });
    // The capitalization known when this risk snapshot was published (#222). compare.js reads it by itself.
    const cap = opts.capitalization === false ? {} : await capitalizationFor(request, env, opts, data, { register, now });
    Object.assign(data.snapshot, cap.fields);
    const cache = withdrawn || cap.unread ? 'no-store' : MARKED;
    const body = envelope({
      data, status: data.snapshot.rating.status === 'partially_assessed' ? 'partial' : 'populated',
      asOf: ms(data.snapshot.as_of), knownAt: ms(data.snapshot.published_at), now, self,
      methodologyUrl: data.snapshot.model_card_url || undefined,
    });
    body.meta.license_notice = LICENSE_NOTICE;
    if (!format) return reply(body, { request, cache, etagPrefix: data.snapshot.snapshot_id });
    const X = globalThis.DefiResearchExport;
    const x = X.build(data, register);
    const text = format === 'csv' ? X.toCSV(x) : X.toJSON(x);
    const etag = `"${data.snapshot.snapshot_id}.${format}.${(await sha256Hex(text)).slice(0, 16)}"`;
    const headers = {
      'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${X.fileName(x, format)}"`,
      'cache-control': cache, etag, 'x-content-type-options': 'nosniff',
    };
    if (!withdrawn && request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
    return new Response(request.method === 'HEAD' ? null : text, { status: 200, headers });
  } catch (e) {
    console.error('[v1 evidence] read failed:', e?.message || e);
    return fail('registry_unavailable', 'published snapshots cannot be read; the evidence export is unavailable');
  }
}

async function reply(body, { status = 200, cache, request = null, etagPrefix = null }) {
  const { generated_at, ...metaRest } = body.meta;
  const digest = (await sha256Hex(canonicalJson({ ...body, meta: metaRest }))).slice(0, 16);
  const etag = `"${etagPrefix ? etagPrefix + '.' : ''}${digest}"`;
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': cache, etag, 'x-content-type-options': 'nosniff' };
  if (request && status === 200 && cache !== 'no-store' && request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
  return new Response(request?.method === 'HEAD' ? null : JSON.stringify(body), { status, headers });
}

/** The published snapshot this request names, or a typed not-found with a hint. */
async function selectSnapshot(db, id, { snapParam, asOf, now }) {
  const { results: all } = await db.prepare(
    `SELECT s.snapshot_id, s.cohort_id, s.as_of, s.published_at FROM risk_snapshots s
       JOIN risk_snapshot_items i ON i.snapshot_id = s.snapshot_id
      WHERE s.state = 'published' AND i.subject_type = ? AND i.subject_id = ?
      ORDER BY s.as_of DESC, s.published_at DESC, s.snapshot_id`,
  ).bind(SUBJECT_TYPE, id).all();
  const list = (rows) => rows.slice(0, 20).map((r) => ({ snapshot_id: r.snapshot_id, as_of: r.as_of }));
  if (!all.length) {
    // Unknown identifier: name the resolver and the nearest published subjects.
    const { results: near } = await db.prepare(
      `SELECT DISTINCT subject_id FROM risk_snapshot_items WHERE subject_type = ? AND lower(subject_id) LIKE ? ORDER BY subject_id LIMIT 5`,
    ).bind(SUBJECT_TYPE, id.slice(0, 3).toLowerCase().replace(/[%_]/g, '') + '%').all();
    return { error: { text: `no published snapshot holds asset ${id}`, extra: { reason: 'unknown_subject',
      // A canonical identifier is looked up in the directory; anything else may be a ticker.
      hint: { resolver: /^(ast|col)_/.test(id) ? `/api/v1/assets/${encodeURIComponent(id)}` : `/api/v1/resolve?ticker=${encodeURIComponent(id)}`,
        candidates: near.map((r) => r.subject_id) } } } };
  }
  if (snapParam) {
    const hit = all.find((r) => r.snapshot_id === snapParam);
    return hit ? { snapshot_id: hit.snapshot_id } : { error: { text: `asset ${id} is not in published snapshot ${snapParam}`, extra: { reason: 'no_snapshot', snapshots: list(all) } } };
  }
  if (asOf.explicit) {
    const t = new Date(asOf.ms).toISOString();
    // What was current then: as-of and publication both at or before the requested time.
    const hit = all.find((r) => ms(r.as_of) <= asOf.ms && ms(r.published_at) <= asOf.ms);
    return hit ? { snapshot_id: hit.snapshot_id }
      : { error: { text: `no snapshot of asset ${id} was published at or before ${t}`, extra: { reason: 'no_snapshot', snapshots: list(all) } } };
  }
  // Current: each cohort's pointer (a rollback moves it back); the newest pointed snapshot that holds the subject.
  const cohorts = [...new Set(all.map((r) => r.cohort_id))];
  const current = [];
  for (const c of cohorts) {
    const p = await currentPointer(db, c);
    const hit = p && all.find((r) => r.snapshot_id === p.snapshot_id);
    if (hit) current.push(hit);
  }
  current.sort((a, b) => ms(b.as_of) - ms(a.as_of) || ms(b.published_at) - ms(a.published_at));
  return current[0] ? { snapshot_id: current[0].snapshot_id }
    : { error: { text: `asset ${id} is not in any cohort's current snapshot; ask for a past one with ?as_of= or ?snapshot=`, extra: { reason: 'no_current_snapshot', snapshots: list(all) } } };
}

/**
 * The capitalization of this asset in the ranking that was published at this risk snapshot's time, from the #166
 * read, in the shape the export builder reads: value, rank, price, supply and the arithmetic. Never today's
 * figure under an older snapshot. A failed read says so and its file is not cached.
 */
async function capitalizationFor(request, env, opts, data, { register, now }) {
  const s = data.snapshot, id = data.subject.subject_id;
  const none = (reason) => ({ cap_usd: null, cap_status: 'unavailable', cap_as_of: null, rank: null, rank_status: 'unavailable', rank_reason: reason });
  let d;
  try {
    const u = new URL(`${PREFIX}/assets/${encodeURIComponent(id)}/capitalization`, request.url);
    u.searchParams.set('as_of', s.as_of);
    u.searchParams.set('known_at', s.published_at);
    const res = await handleV1Rankings(new Request(u), env, { ...opts, now: () => now });
    if (res.status === 400 || res.status === 404) return { fields: none('not_in_a_published_ranking') };
    if (res.status !== 200) throw new Error(`capitalization answered ${res.status}`);
    d = (await res.json()).data;
  } catch (e) {
    console.error('[v1 evidence] capitalization not read:', e?.message || e);
    return { unread: true, fields: none('capitalization_unreadable') };
  }
  const cap = d.circulating_market_cap;
  if (!cap || !d.snapshot_id) return { fields: none('not_in_a_published_ranking') };
  // A value the ranking read withheld names its licence, as every other withheld value does.
  const input = (o, value, unit) => {
    if (!o) return { value: null, unit, status: 'unavailable', reason: 'not_recorded', observed_at: null, source: null };
    const held = o.null_reasons?.value === 'licence';
    return { value: held ? null : value(o), unit, status: held ? 'unavailable' : o.status, observed_at: o.observed_at, source: o.source_id,
      ...(held ? { reason: `withheld_under_licence: ${withheld(register, o.source_id).licence}` } : {}) };
  };
  const ccy = d.price?.quote_currency ?? 'USD', fx = d.fx, netted = d.representations_netted?.length ?? 0;
  const formula = `cap_usd = price_${ccy.toLowerCase()} x circulating_supply`
    + (fx ? ` x ${fx.null_reasons ? 'withheld' : fx.value} (${fx.quote} per ${fx.base}, ${fx.fx_date}, ${fx.source_id})` : '')
    + (netted ? `, with ${netted} other form${netted === 1 ? '' : 's'} of the asset netted: see the capitalization record` : '');
  return { fields: {
    cap_usd: cap.value, cap_status: cap.value == null ? 'unavailable' : 'observed',
    cap_as_of: cap.value == null ? null : [d.price?.observed_at, d.supply?.observed_at].filter(Boolean).sort()[0] ?? d.effective_at,
    rank: d.rank, rank_status: d.rank == null ? d.rank_status : 'ranked', rank_reason: cap.reason ?? d.reason ?? null,
    cap_inputs: { formula, price: input(d.price, (o) => o.value, `${ccy} per unit`), circulating_supply: input(d.supply, (o) => units(o.value, o.decimals), 'units') },
  } };
}

/** Base units as a decimal string of whole units, exact. */
function units(base, decimals) {
  if (!/^\d+$/.test(String(base)) || !Number.isInteger(decimals)) return null;
  const t = String(base).padStart(decimals + 1, '0'), cut = t.length - decimals;
  return decimals ? `${t.slice(0, cut)}.${t.slice(cut)}`.replace(/\.?0+$/, '') : t;
}

/** Licence marker in the shape the browser export reads. */
function withheld(register, source) {
  const e = register?.sources?.[source];
  return { withheld_under_licence: true, source, licence: e ? e.licence : 'not in the licence register' };
}

/** The status shown beside a withheld value. `observed_zero` would state the value (#222). */
const withheldStatus = (status) => (status === 'observed_zero' ? 'observed' : status);

/**
 * The response body. Shape: the research answer the browser export reads
 * ({ asset, snapshot, superseded_by }) so build() needs no adapter, plus the
 * per-feature observations and the #184 extension.
 */
export async function evidenceBody(db, got, { id, register, now }) {
  const item = got.item;
  const snap = await db.prepare('SELECT snapshot_id, cohort_id, as_of, published_at, content_hash, revision_of FROM risk_snapshots WHERE snapshot_id = ?').bind(item.snapshot_id).first();
  const exp = await evidenceExport(db, item.snapshot_id, SUBJECT_TYPE, id);
  const params = exp.model.params || {};
  const maxAgeDays = params.onboarding?.max_input_age_days ?? null;
  const asOf = item.as_of;

  // Observations: value, unit, source, status, age; licence decides whether the value is shown.
  const obsOut = (o, unit) => {
    const base = { observation_id: o.observation_id, metric_key: o.metric_key, unit, status: o.status, source: o.source_id, source_class: o.source_class,
      observed_at: o.observed_at, ingested_at: o.ingested_at, age_seconds: ageSeconds(o.observed_at, asOf), raw_ref: o.raw_hash ?? null };
    if (o.value_text != null && !redistributable(register, o.source_id)) return { ...base, status: withheldStatus(o.status), value: null, ...withheld(register, o.source_id) };
    return { ...base, value: o.value_text ?? null };
  };
  const byDim = new Map();
  const unattributed = [];
  for (const f of exp.features) {
    const sources = [...new Set(f.observations.map((o) => o.source_id))].sort();
    const counted = f.observations.filter((o) => o.value_text != null);
    let status = f.status, reason = null;
    if (f.value_text == null) reason = (f.missingness || []).map((x) => `input_${x.status}`).join(';') || `feature_${f.status}`;
    else if (maxAgeDays != null && ms(asOf) - ms(f.window_end) > maxAgeDays * DAY) { status = 'stale'; reason = 'older_than_max_input_age'; }
    else if (f.status === 'observed' && Number(f.value_text) === 0 && counted.length && counted.every((o) => o.status === 'observed_zero')) status = 'observed_zero';
    const restrictedBy = f.value_text != null ? (sources.length ? sources.find((s) => !redistributable(register, s)) : '(no source recorded)') : undefined;
    const out = {
      key: f.feature_key, label: f.feature_key, unit: f.unit, status, feature_status: f.status, reason,
      observed_at: f.window_end, computed_at: f.computed_at, age_seconds: ageSeconds(f.window_end, asOf),
      source: sources, sources, window: { start: f.window_start, end: f.window_end }, definition_version: f.definition_version,
      missingness: f.missingness || [], observations: f.observations.map((o) => obsOut(o, f.unit)),
      ...(restrictedBy ? { status: withheldStatus(status), feature_status: withheldStatus(f.status), value: null, ...withheld(register, restrictedBy) } : { value: f.value_text ?? null }),
    };
    const dim = FEATURE_CONTRACTS[f.feature_key]?.factor;
    if (dim) { if (!byDim.has(dim)) byDim.set(dim, []); byDim.get(dim).push(out); } else unattributed.push(out);
  }
  const weights = params.aggregation?.weights || null;
  const dimensions = (item.dimensions || []).map((d) => {
    const status = dimStatus(d.state);
    const feats = byDim.get(d.key) || [];
    // A driver that was not assessed and has no stored feature row names that, instead of an empty list.
    const features = feats.length || status === 'observed' ? feats
      : [{ key: `${d.key}.inputs`, label: `${label(d.key)} inputs`, value: null, unit: null, status: 'unavailable', reason: 'no_feature_recorded', observed_at: null, source: [], observations: [] }];
    return {
      key: d.key, label: label(d.key), required: !!d.required, state: d.state, status,
      reason: status === 'observed' ? null : `dimension_${d.state}`, severity: d.severity ?? null, band: d.band ?? null, as_of: d.as_of ?? null,
      weight: weights?.[d.key] ?? null, contribution: null,
      evidence_ids: features.flatMap((f) => (f.observations || []).map((o) => o.observation_id)),
      features,
    };
  });
  const evidence = [];
  const seen = new Set();
  for (const d of dimensions) for (const f of d.features) for (const o of f.observations || []) {
    if (seen.has(o.observation_id)) continue;
    seen.add(o.observation_id);
    evidence.push({ id: o.observation_id, type: o.source_class, source: o.source, observed_at: o.observed_at, ingested_at: o.ingested_at,
      status: o.status, reason: null, role: 'supporting', doc_url: null,
      summary: o.withheld_under_licence ? null : `${o.metric_key}: ${o.value ?? 'no value'}${o.unit ? ' ' + o.unit : ''}`,
      ...(o.withheld_under_licence ? { withheld_under_licence: true, licence: o.licence } : {}) });
  }
  evidence.sort((a, b) => (a.id < b.id ? -1 : 1));

  let superseded_by = null;
  if (got.superseded_by?.length) {
    const r = await db.prepare('SELECT snapshot_id, as_of FROM risk_snapshots WHERE snapshot_id = ?').bind(got.superseded_by[0]).first();
    superseded_by = { snapshot_id: r.snapshot_id, as_of: r.as_of };
  }
  const rated = item.state === 'rated' && item.overall?.severity != null;
  return {
    evidence_version: EVIDENCE_VERSION,
    // The contract shape (#156), with the id as the snapshot holds it. `asset` stays for existing readers.
    subject: { subject_type: SUBJECT_TYPE, subject_id: id },
    asset: { subject_type: SUBJECT_TYPE, asset_id: id, name: null, symbol: null, name_reason: 'not-recorded', classes: item.class_label ? [item.class_label] : [], issuer: null },
    snapshot: {
      snapshot_id: item.snapshot_id, cohort_id: snap.cohort_id, as_of: asOf, published_at: item.published_at, content_hash: snap.content_hash,
      revision_of: snap.revision_of, item_hash: item.item_hash, model_version: item.model_version, model_role: item.model_role,
      ...(item.model_withdrawn ? { model_withdrawn: true } : {}),
      model_card_url: exp.model.card_ref ? '/' + exp.model.card_ref.replace(/\.md$/, '/') : null,
      aggregation: params.aggregation?.method ?? null,
      rating: { status: item.state, value: rated ? item.overall.severity : null, band: rated ? item.overall.band : null, label: item.label ?? null,
        direction: item.overall?.direction ?? params.direction ?? null, horizon: item.overall?.horizon ?? params.horizon ?? null, as_of: asOf,
        confidence: item.overall?.confidence ?? null, coverage: item.coverage?.value ?? null, withheld_reason: item.reasons?.[0] ?? null, reasons: item.reasons || [] },
      dimensions,
      unattributed_features: unattributed,
      evidence,
      // A risk snapshot holds no capitalization: that is the #166 read. The handler adds what it answers for this time.
      cap_usd: null, cap_status: 'unavailable', rank: null, rank_status: 'unavailable', rank_reason: 'not_in_risk_snapshot',
      links: { capitalization: `/api/v1/assets/${encodeURIComponent(id)}/capitalization`, item: item.url, reconstruct: item.url + '/reconstruct' },
      critical_condition: item.critical_condition,
      // #184: the markers the published item carries. The export reads them, so they sit in the snapshot part.
      overrides: item.overrides || [],
    },
    superseded_by,
    evidence_items: await evidenceItemsSection(db, id, item, register, now),
    licence_register: register?.register_version ?? null,
    demo: false,
  };
}

/**
 * #184 extension: evidence items with stance, as recorded and reviewed by the
 * snapshot's as-of, and the override markers. A marker is "applied" only when
 * the published item carries it; overrides recorded for the subject that were
 * not in force at the as-of (expired, revoked, not started) are listed as not
 * applied, never as applied.
 */
async function evidenceItemsSection(db, id, item, register, now) {
  const asOf = item.as_of;
  let payload;
  try {
    const items = (await evidenceItemsFor(db, { subject_type: SUBJECT_TYPE, subject_id: id }))
      .filter((it) => ms(it.recorded_at) <= ms(asOf))
      .map((it) => ({ ...it, reviews: (it.reviews || []).filter((r) => ms(r.at) <= ms(asOf)) }));
    payload = { status: 'recorded', ...assetEvidencePayload({ subject_type: SUBJECT_TYPE, subject_id: id, items, register, as_of: asOf }) };
  } catch {
    // The evidence_items table (proposed 0049) is not in this database: say so, never an empty "no evidence".
    payload = { status: 'unavailable', reason: 'not-recorded', evidence: [], counts: null, counterevidence: null, licence_register: register?.register_version ?? null };
  }
  const markers = item.overrides || [];
  let recorded = [];
  try {
    recorded = (await listOverrides(db, { now: new Date(now).toISOString(), soon_seconds: 0 }))
      .filter((o) => o.subject?.type === SUBJECT_TYPE && o.subject?.id === id);
  } catch { recorded = null; }
  const byId = new Map((recorded || []).map((o) => [o.override_id, o]));
  const applied = markers.map((mk) => ({ ...mk, applied_in_snapshot: true, state_now: byId.get(mk.override_id)?.state ?? 'unknown' }));
  const notApplied = (recorded || [])
    .filter((o) => !markers.some((mk) => mk.override_id === o.override_id) && o.audited && ms(o.recorded_at ?? o.starts_at) <= ms(asOf))
    .map((o) => ({ override_id: o.override_id, kind: o.kind, reason_code: o.reason_code, starts_at: o.starts_at, expires_at: o.expires_at,
      applied_in_snapshot: false, state_at_snapshot: overrideState(o, asOf), state_now: o.state }));
  return { ...payload, overrides: { applied, not_applied: notApplied, ...(recorded === null ? { status: 'unavailable', reason: 'not-recorded' } : {}) } };
}
