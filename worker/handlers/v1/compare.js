// worker/handlers/v1/compare.js — peer groups and side-by-side comparison, /api/v1 (#219).
// ----------------------------------------------------------------------------
// Contract: docs/data-contracts/read-api-v1.md, "Peers and comparison (#219)".
//
//   GET /api/v1/assets/{id}/peers[?as_of=]
//   GET /api/v1/compare?ids=a,b[,c,d][&as_of=]
//
// Returns null for any other path. Nothing is computed about risk or size
// here: every compared value comes from the public single-asset reads
// (directory, capitalization, evidence), called in-process, so a comparison
// can never differ from the asset's own page, and withheld fields stay
// withheld. What this file decides is only which assets share a peer group and
// whether the values may be compared. It names no winner.
//
// If one of those reads fails, the whole comparison answers 503. A verdict on
// part of the subjects would read as a verdict on all of them.
// ----------------------------------------------------------------------------

import { parseId, PARSE_STATUS } from '../../lib/ids.js';
import { envelope, respond, errorBody, parseAsOf, ERROR_CODES } from '../../lib/read-envelope.js';
import { classify, CLASSES, VOCABULARY_VERSION, METHODOLOGY_URL as GROUPS_URL } from '../../lib/classification.js';
import { _internals as R } from '../../lib/registry.js';
import { ratingsInForce, ratingOf } from '../../lib/ratings-in-force.js';
import { RISK_QUANTITY } from '../../lib/snapshot.js';
import { handleV1Directory } from './assets.js';
import { handleV1Rankings } from './rankings.js';
import { handleV1Evidence } from './evidence.js';

const PREFIX = '/api/v1';
export const MAX_COMPARE = 4;
// Longer lists are refused; 5 to 20 are cut to four, and the rest is named.
const MAX_IDS = 20;
const LIST_LIMIT = 500;
// Ratings further apart than this are not compared. It is the one-day age limit
// of the price and supply inputs (staleness.max_observation_age_s, #162).
export const MAX_SPREAD_HOURS = 24;
const CLASS_NAME = { nft_collection: 'NFT collections', receipt: 'Receipt tokens', stablecoin: 'Stablecoins', rwa: 'Real-world assets', protocol_token: 'Protocol tokens', native_crypto: 'Native chain assets' };

const iso = (t) => new Date(t).toISOString();
const words = (s) => s.replace(/_/g, ' ');
const uniq = (a) => [...new Set(a)];

/**
 * The peer group of an asset, from its registry labels and the published class
 * vocabulary: same primary class and same sub-class. Without a recorded class,
 * or with no single sub-class where the class has them, there is none.
 */
export function peerGroupOf(labels) {
  const { primary } = classify(labels || []);
  if (!primary) return { group: null, reason: 'no class is recorded' };
  const cls = CLASSES[primary];
  let sub = null;
  if (cls.sub_labels.length) {
    const subs = uniq(labels.filter((l) => l.label === primary && l.state !== 'disputed' && l.sub_label).map((l) => l.sub_label));
    if (subs.length !== 1) return { group: null, reason: subs.length ? 'more than one sub-class is recorded' : 'no sub-class is recorded' };
    sub = subs[0];
  }
  return { reason: null, group: {
    id: sub ? `${primary}.${sub}` : primary, name: CLASS_NAME[primary] + (sub ? `: ${words(sub)}` : ''),
    definition: cls.definition + (sub ? ` Sub-class: ${words(sub)}.` : ''), definition_url: GROUPS_URL, vocabulary_version: VOCABULARY_VERSION,
  } };
}
const NOT_PUBLISHED = { status: 'not_published', value: null, band: null, withheld_reason: null, as_of: null, model_version: null, snapshot_id: null };
// A rolled-back model's rating is not a current one (#754), as on the evidence read: without a date it is not
// published; at a past date it is shown as it was, marked, and no cache may keep it.
const summary = (item, dated) => {
  if (!item || (item.model_withdrawn && !dated)) return NOT_PUBLISHED;
  const { confidence, coverage, horizon, ...x } = ratingOf(item);
  // A severity never travels without its quantity, direction and horizon (#174).
  return { ...x, ...(x.value == null ? {} : { quantity: RISK_QUANTITY, direction: 'higher_is_more_risk', horizon }), ...(item.model_withdrawn ? { model_withdrawn: true } : {}) };
};
const brief = (g) => (g ? { id: g.id, name: g.name } : null);

export async function handleV1Compare(request, env, opts = {}) {
  const url = new URL(request.url);
  const m = url.pathname.match(/^\/api\/v1\/assets\/([^/]+)\/peers$/);
  if (!m && url.pathname !== PREFIX + '/compare') return null;
  const now = (opts.now || Date.now)();
  const self = url.pathname + url.search;
  const fail = (code, message) => respond(errorBody(code, message, { now, self }), { httpStatus: ERROR_CODES[code] });
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('method_not_allowed', 'read-only API');
  const asOf = parseAsOf(url.searchParams.get('as_of'), now);
  if (!asOf.ok) return fail('invalid_as_of', 'as_of is an ISO-8601 time or unix milliseconds');
  const ctx = { db: env?.HEALTH_DB, env, now, self, request, asOf, fail, opts: { ...opts, now: () => now } };
  try {
    if (!ctx.db) throw new Error('no database binding');
    return m ? await peers(ctx, decodeURIComponent(m[1])) : await compare(ctx, url.searchParams.get('ids'));
  } catch (e) {
    if (e instanceof URIError) return fail('invalid_id', 'the asset identifier is not valid');
    console.error('[v1 compare] read failed:', e?.message || e);
    return fail('registry_unavailable', 'published data cannot be read; nothing is compared');
  }
}

/** One of the public reads, in-process, at this request's as-of. Its data, null for its not_found, or a throw. */
async function read(ctx, handler, path, q = {}) {
  const u = new URL(PREFIX + path, ctx.request.url);
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  if (ctx.asOf.explicit) u.searchParams.set('as_of', iso(ctx.asOf.ms));
  const res = await handler(new Request(u), ctx.env, ctx.opts);
  const body = res ? await res.json() : null;
  if (res?.status === 200) return body;
  if (res?.status === 404) return null;
  throw new Error(`${path.split('/').pop()} answered ${res ? res.status : 'nothing'}`);
}

/** Labels in force at the as-of, by subject; all subjects, or just `ids`. */
async function labelsOf(ctx, ids = null) {
  const { results } = await ctx.db.prepare(
    `SELECT * FROM registry_labels WHERE ${ids ? `subject_id IN (${ids.map(() => '?').join(', ')}) AND ` : ''}${R.AS_OF_SQL} ORDER BY subject_id, id`,
  ).bind(...(ids || []), ...R.asOfBinds(ctx.asOf.ms, ctx.now)).all();
  const by = new Map();
  for (const r of results) { if (!by.has(r.subject_id)) by.set(r.subject_id, []); by.get(r.subject_id).push(r); }
  return by;
}

const isAssetId = (id) => { const p = parseId(id); return p.status === PARSE_STATUS.valid && ['asset', 'collection'].includes(p.kind); };

// ---------------------------------------------------------------------------
// Peers
// ---------------------------------------------------------------------------

async function peers(ctx, id) {
  if (!isAssetId(id)) return ctx.fail('invalid_id', `'${id.slice(0, 64)}' is not an asset identifier`);
  if (!(await read(ctx, handleV1Directory, `/assets/${id}`))) return ctx.fail('not_found', `no asset with identifier ${id} is recorded at this date`);
  // Every published ranking of assets. NFT collections are ranked by an indicative value, apart (#172).
  const cohorts = (await ctx.db.prepare("SELECT DISTINCT cohort_id FROM rank_snapshots WHERE cohort_id <> 'nft' ORDER BY cohort_id").all()).results.map((r) => r.cohort_id);
  const [labels, ...lists] = await Promise.all([labelsOf(ctx), ...cohorts.map((c) => read(ctx, handleV1Rankings, `/rankings/${c}`, { include: 'all', limit: LIST_LIMIT }))]);
  // Peers come from the ranking that ranks the asset, or withholds its rank. Real-world assets have
  // their own cohorts (#171), and the general ranking lists them too, as excluded: that one comes last.
  const listing = (statuses) => lists.findIndex((l) => l?.data?.some((r) => r.subject.subject_id === id && (!statuses || statuses.includes(r.rank_status))));
  let at = listing(['ranked', 'withheld']);
  if (at < 0) at = listing(null);
  if (at < 0) at = cohorts.indexOf('fungible');
  const list = lists[at] ?? null;
  const mine = peerGroupOf(labels.get(id));
  let ratings = null;
  try { ratings = await ratingsInForce(ctx.db, ctx.asOf.explicit ? ctx.asOf.ms : null); } catch (e) { console.error('[v1 peers] ratings not read:', e?.message || e); }
  const rows = (list?.data || []).filter((r) => r.subject.subject_id !== id && ['ranked', 'withheld'].includes(r.rank_status)).map((r) => {
    const g = peerGroupOf(labels.get(r.subject.subject_id)).group;
    const item = ratings?.get(r.subject.subject_id), rating = ratings ? summary(item, ctx.asOf.explicit) : null;
    return { asset_id: r.subject.subject_id, name: r.display_name, symbol: r.ticker, rank: r.rank, peer_group_id: g?.id ?? null, peer_group_name: g?.name ?? null,
      rating_summary: rating,
      // The recorded critical condition, rated or withheld (#525). Null where no rating is published, which is not "none recorded".
      critical_condition: rating && rating !== NOT_PUBLISHED ? item.critical_condition ?? null : null };
  });
  const inGroup = (r) => !!mine.group && r.peer_group_id === mine.group.id;
  const listed = rows.filter(inGroup);
  const members = mine.group ? [...labels].filter(([s, l]) => s !== id && peerGroupOf(l).group?.id === mine.group.id).length : 0;
  const whole = !!list && list.status !== 'none-yet' && !list.links.next;
  const data = {
    subject: { subject_type: id.startsWith('col_') ? 'nft_collection' : 'asset', subject_id: id },
    status: mine.group ? 'ok' : 'no_peer_group', reason: mine.reason, peer_group: mine.group,
    // Assets of the published ranking only. Members of the group outside it are counted, not listed.
    peers: listed, members_not_ranked: members - listed.length, others: rows.filter((r) => !inGroup(r)),
    ranking_cohort: cohorts[at] ?? null, ranking_snapshot_id: list?.meta?.coverage?.snapshot?.snapshot_id ?? null, ratings_status: ratings ? 'read' : 'unavailable',
  };
  return respond(envelope({ data, status: whole && ratings ? 'populated' : 'partial', asOf: ctx.asOf.ms, knownAt: ctx.now, now: ctx.now, self: ctx.self, methodologyUrl: GROUPS_URL }),
    { request: ctx.request, noStore: rows.some((r) => r.rating_summary?.model_withdrawn) });
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

const newest = (dates) => dates.filter(Boolean).sort().pop() || null;
const daysBetween = (from, to) => (from && to ? Math.round((Date.parse(to) - Date.parse(from)) / 864e4) / 10 : null);

async function subject(ctx, id, labels) {
  if (!isAssetId(id)) return { asset_id: id, status: 'not_found', message: 'This is not an asset identifier.' };
  const dir = await read(ctx, handleV1Directory, `/assets/${id}`);
  if (!dir) return { asset_id: id, status: 'not_found', message: 'No asset with this identifier is recorded at this date.' };
  const d = dir.data;
  if (d.status === 'tombstoned' || d.status === 'delisted') {
    const t = d.tombstone || {};
    return { asset_id: id, status: 'tombstoned', name: d.display_name ?? d.ticker ?? null, lifecycle: { status: d.status, reason: t.reason ?? null, effective_at: t.effective_at ?? null, successor_id: t.successor ?? null } };
  }
  const [cap, ev] = await Promise.all([read(ctx, handleV1Rankings, `/assets/${id}/capitalization`), read({ ...ctx, opts: { ...ctx.opts, capitalization: false } }, handleV1Evidence, `/assets/${id}/evidence`)]);
  const c = cap?.data, value = c?.circulating_market_cap, s = ev?.data.snapshot, pg = peerGroupOf(labels.get(id));
  const seen = newest((s?.evidence || []).map((e) => e.observed_at));
  return {
    status: 'ok', asset_id: id, subject_type: d.subject.subject_type, name: d.display_name, symbol: d.ticker, classes: d.class ? [d.class] : [],
    peer_group: brief(pg.group), peer_group_reason: pg.reason,
    rank: c?.rank ?? null, rank_status: c ? c.rank_status : 'unavailable', rank_reason: c ? c.reason ?? null : 'not-in-a-published-snapshot',
    // An NFT collection has an indicative value, which is never called a capitalization (#172).
    cap_usd: value?.value ?? null, cap_reason: value ? value.reason ?? null : c ? 'not-a-capitalization' : 'not-in-a-published-snapshot',
    ...(value?.value != null && c.supply_freshness?.status === 'stale' ? { cap_status: 'stale', supply_freshness: c.supply_freshness } : {}),
    cap_as_of: value?.value == null ? null : [c.price?.observed_at, c.supply?.observed_at].filter(Boolean).sort()[0] ?? c.effective_at,
    rating: s ? { ...s.rating, snapshot_id: s.snapshot_id, model_version: s.model_version, ...(s.model_withdrawn ? { model_withdrawn: true } : {}) }
      : { ...NOT_PUBLISHED, confidence: null, coverage: null },
    critical_condition: s?.critical_condition ?? null, model_version: s?.model_version ?? null, snapshot_as_of: s?.as_of ?? null,
    evidence_observed_at: seen, evidence_age_days: daysBetween(seen, s?.as_of),
    dimensions: (s?.dimensions || []).map((x) => ({ key: x.key, label: x.label, value: x.severity, unit: 'severity 0–100', quantity: RISK_QUANTITY, direction: 'higher_is_more_risk', horizon: s.rating.horizon, status: x.status, reason: x.reason,
      evidence_age_days: daysBetween(newest(x.features.map((f) => f.observed_at)), s.as_of) })),
  };
}

/** The verdict on the subjects that can be shown. A check that cannot be made has failed. */
export function comparability(subjects) {
  const ok = subjects.filter((x) => x.status === 'ok');
  if (ok.length < 2) return { comparable: false, checks: [] };
  const n = (x) => x.symbol || x.name || x.asset_id;
  const checks = [];
  const add = (key, pass, label, detail) => checks.push({ key, ok: pass, label, detail });
  const types = uniq(ok.map((x) => x.subject_type));
  add('subject_type', types.length === 1 && types[0] === 'asset', 'Same subject type',
    types.length > 1 ? `Mixed subject types: ${types.map(words).join(', ')}.` : types[0] === 'asset' ? 'All are assets.' : `All are ${words(types[0])}s. Only assets are compared.`);
  const same = ok.every((x) => x.peer_group && x.peer_group.id === ok[0].peer_group?.id);
  add('peer_group', same, 'Same peer group', same ? `All in ${ok[0].peer_group.name}.`
    : `Not true peers: ${ok.map((x) => (x.peer_group ? `${n(x)} is in ${x.peer_group.name}` : `${n(x)} has no peer group (${x.peer_group_reason})`)).join('; ')}.`);
  const unrated = ok.filter((x) => !x.model_version).map(n), models = uniq(ok.map((x) => x.model_version));
  const noScore = ok.filter((x) => x.model_version && x.rating.value == null).map(n);
  add('model_version', !unrated.length && models.length === 1, 'Same model version',
    (unrated.length ? `No published rating for ${unrated.join(', ')}.` : models.length === 1 ? `All assessed under ${models[0]}.`
      : `Assessed under different model versions: ${ok.map((x) => `${n(x)} ${x.model_version}`).join(', ')}.`) + (noScore.length ? ` No overall rating for ${noScore.join(', ')}.` : ''));
  const at = ok.map((x) => Date.parse(x.rating.as_of ?? '')), dated = at.every(Number.isFinite);
  const hours = dated ? (Math.max(...at) - Math.min(...at)) / 36e5 : null, near = dated && hours <= MAX_SPREAD_HOURS;
  add('as_of_spread', near, `Ratings dated within ${MAX_SPREAD_HOURS} hours of each other`,
    near ? `All ratings are dated within ${MAX_SPREAD_HOURS} hours.` : !dated ? `Not dated, because no rating is published: ${ok.filter((x, i) => !Number.isFinite(at[i])).map(n).join(', ')}.`
      : `The rating dates are ${Math.round(hours / 2.4) / 10} days apart: ${ok.map((x) => `${n(x)} ${x.rating.as_of.slice(0, 10)}`).join(', ')}.`);
  return { comparable: checks.every((c) => c.ok), same_peer_group: same, same_model_version: checks[2].ok, as_of_spread_hours: hours, max_spread_hours: MAX_SPREAD_HOURS, checks, warnings: checks.filter((c) => !c.ok).map((c) => c.detail) };
}

async function compare(ctx, param) {
  const asked = uniq((param || '').split(',').map((x) => x.trim()).filter(Boolean));
  if (!asked.length) return ctx.fail('invalid_parameter', 'ids is a comma-separated list of two to four asset identifiers');
  if (asked.length > MAX_IDS || asked.some((x) => x.length > 64)) return ctx.fail('invalid_parameter', `ids takes at most ${MAX_COMPARE} asset identifiers`);
  const ids = asked.slice(0, MAX_COMPARE);
  const labels = await labelsOf(ctx, ids);
  const subjects = await Promise.all(ids.map((id) => subject(ctx, id, labels)));
  const data = { subjects, trimmed: asked.slice(MAX_COMPARE), max: MAX_COMPARE, comparability: comparability(subjects) };
  return respond(envelope({ data, status: subjects.every((s) => s.status === 'ok' && s.rating.value != null) ? 'populated' : 'partial',
    asOf: ctx.asOf.ms, knownAt: ctx.now, now: ctx.now, self: ctx.self, methodologyUrl: GROUPS_URL }),
    { request: ctx.request, noStore: subjects.some((s) => s.rating?.model_withdrawn) });
}
