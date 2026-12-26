/* Outcome definitions, labelling and warning metrics (#249).
 *
 * Offline validation tooling: never imported by the Worker, never in the
 * request path, no network. Machine form of docs/models/outcomes.md.
 *
 * Every threshold in OUTCOME_DEFINITIONS is `null` = pending baseline
 * measurement. Labelling functions take thresholds as explicit arguments so
 * fixtures can run with synthetic values without those values becoming the
 * published definition.
 *
 * Times are ISO strings or epoch milliseconds; durations are seconds.
 */

import { createHash } from 'node:crypto';

export const OUTCOMES_VERSION = '0.1.3-draft';

export const OUTCOME_DEFINITIONS = Object.freeze({
  peg_loss: {
    question: 'Did a pegged asset trade away from its reference beyond a threshold for at least a stated duration?',
    source: 'Reference price series named per subject in the class card (market_feed); the reference is the peg target.',
    threshold: { deviation: null, min_duration_seconds: null },
    duration: 'Continuous for at least min_duration_seconds.',
    horizon: 'P30D',
    classes: ['stablecoin', 'derivative_position'],
    exclusions: ['assets without a stated peg target', 'intentional re-pegs announced in advance with dated evidence'],
  },
  severe_drawdown: {
    question: 'Did the price fall from its running peak by more than a threshold within a stated window?',
    source: 'Reference price series (market_feed).',
    threshold: { decline: null, window_seconds: null },
    duration: 'No minimum: the first sample at or beyond the threshold starts the event, and it ends at the last such sample.',
    horizon: 'P30D',
    classes: ['native_crypto', 'protocol_token', 'rwa', 'nft_collection', 'derivative_position'],
    exclusions: ['pegged assets (use peg_loss)', 'redenominations and splits with dated evidence'],
    note: 'A decline that recovers inside the window still counts: the outcome is the loss a holder could have realised, not its persistence.',
  },
  redemption_suspension: {
    question: 'Was redemption or withdrawal gated, paused or suspended?',
    source: 'Dated, sourced evidence (issuer notice, contract event, filing), reviewed; never derived from price.',
    threshold: { min_duration_seconds: 0 },
    duration: 'No minimum: any confirmed suspension counts, from its dated start.',
    horizon: 'P30D',
    classes: ['stablecoin', 'rwa', 'derivative_position'],
    exclusions: ['scheduled maintenance windows announced in advance with dated evidence'],
  },
  liquidity_shock: {
    question: 'Did executable depth at a stated trade size fall by more than a threshold within a window?',
    source: 'Depth at the stated trade size from venue order books or pool state (indexer / node_rpc).',
    threshold: { drop: null, window_seconds: null, trade_size_usd: null },
    duration: 'No minimum: the first sample at or beyond the threshold starts the event, and it ends at the last such sample.',
    horizon: 'P30D',
    classes: ['native_crypto', 'protocol_token', 'stablecoin', 'rwa', 'derivative_position', 'nft_collection'],
    exclusions: ['venue outages recorded as unavailable observations (not a fall to zero)'],
  },
});

const ordered = (v) => (Array.isArray(v) ? v.map(ordered) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordered(v[k])])) : v);
/**
 * Hash of the definitions as written. The version is typed by hand, so a test
 * pins the pair: a changed definition under an old version fails.
 */
export const definitionsHash = (defs = OUTCOME_DEFINITIONS) => 'sha256:' + createHash('sha256').update(JSON.stringify(ordered(defs))).digest('hex');

export const EVENT_STATES = Object.freeze(['confirmed', 'candidate', 'disputed', 'not_applicable', 'censored']);

const ms = (t) => (typeof t === 'number' ? t : Date.parse(t));
const iso = (t) => new Date(ms(t)).toISOString();

/** Thresholds still pending baseline measurement, per outcome. */
export function pendingThresholds(defs = OUTCOME_DEFINITIONS) {
  const out = {};
  for (const [k, d] of Object.entries(defs)) {
    const p = Object.entries(d.threshold).filter(([, v]) => v === null).map(([n]) => n);
    if (p.length) out[k] = p;
  }
  return out;
}

// ── labelling ───────────────────────────────────────────────────────────────

const refuse = (code, message) => { throw Object.assign(new Error(`${code}: ${message}`), { code }); };
/** A pending threshold is null, and null compares like 0, so it would turn every sample into an event. */
function needThresholds(values, zeroAllowed = []) {
  for (const [k, v] of Object.entries(values)) {
    if (typeof v !== 'number' || Number.isNaN(v) || !(v > 0 || (v === 0 && zeroAllowed.includes(k)))) refuse('threshold_not_set', `${k} is ${v}`);
  }
}
/** Ratios are compared at 12 decimals: 1 - 0.995 is a little more than 0.005 in binary, and is still not above it. */
const ratio = (x) => Number(x.toFixed(12));
/** The series in time order, each reading once. Two readings for one time that differ have no order between them. */
function timeline(series, field) {
  const usable = (p) => p.status !== 'unavailable' && Number.isFinite(p[field]) && p[field] >= 0;
  const out = [];
  for (const p of series.map((x) => ({ ...x, usable: usable(x) })).sort((a, b) => ms(a.t) - ms(b.t))) {
    if (!Number.isFinite(ms(p.t))) refuse('unreadable_time', String(p.t));
    const last = out[out.length - 1];
    if (last && ms(last.t) === ms(p.t)) {
      if (last.usable !== p.usable || (p.usable && last[field] !== p[field])) refuse('conflicting_readings', iso(p.t));
      continue;
    }
    out.push(p);
  }
  return out;
}

/**
 * Peg loss: |price - reference| / reference > deviation continuously for at
 * least min_duration_seconds. A breach is held between consecutive samples
 * (step interpolation); a gap in the series ends the breach.
 */
export function labelPegLoss(series, { deviation, min_duration_seconds, reference = 1, max_gap_seconds = Infinity }) {
  needThresholds({ deviation, min_duration_seconds, reference, max_gap_seconds }, ['deviation', 'min_duration_seconds']);
  const events = [];
  let start = null, last = null;
  const close = (endT) => {
    if (start != null && (ms(endT) - ms(start)) / 1000 >= min_duration_seconds) events.push({ type: 'peg_loss', start: iso(start), end: iso(endT) });
    start = null;
  };
  for (const p of timeline(series, 'price')) {
    if (!p.usable) {
      if (last) close(last.t);
      last = null;
      continue;
    }
    if (last && (ms(p.t) - ms(last.t)) / 1000 > max_gap_seconds) close(last.t);
    const breach = ratio(Math.abs(p.price - reference) / reference) > ratio(deviation);
    if (breach && start == null) start = p.t;
    if (!breach && start != null) close(p.t);
    last = p;
  }
  if (start != null && last) close(last.t);
  return events;
}

/** Severe drawdown: decline from the running peak in the trailing window ≥ `decline`. One event per breach run. */
export function labelDrawdown(series, { decline, window_seconds }) {
  needThresholds({ decline, window_seconds });
  series = timeline(series, 'price').filter((p) => p.usable);
  const events = [];
  let inEvent = null;
  for (let i = 0; i < series.length; i++) {
    const p = series[i];
    let peak = -Infinity;
    for (let j = i; j >= 0 && (ms(p.t) - ms(series[j].t)) / 1000 <= window_seconds; j--) peak = Math.max(peak, series[j].price);
    const dd = peak > 0 ? ratio((peak - p.price) / peak) : 0;
    if (dd >= ratio(decline)) {
      if (!inEvent) inEvent = { type: 'severe_drawdown', start: iso(p.t), end: iso(p.t), max_decline: dd };
      inEvent.end = iso(p.t); inEvent.max_decline = Math.max(inEvent.max_decline, dd);
    } else if (inEvent) { events.push(inEvent); inEvent = null; }
  }
  if (inEvent) events.push(inEvent);
  return events.map((e) => ({ ...e, max_decline: Number(e.max_decline.toFixed(6)) }));
}

/** Redemption suspension: confirmed, dated, sourced evidence only. Candidates are listed, not counted. */
export function labelRedemptionSuspension(evidence) {
  const events = [], candidates = [];
  for (const e of evidence) {
    if (e.kind !== 'redemption_suspension') continue;
    const dated = !!e.start && !Number.isNaN(ms(e.start));
    if (e.review_status === 'confirmed' && dated && e.source) {
      events.push({ type: 'redemption_suspension', start: iso(e.start), end: e.end ? iso(e.end) : null, source: e.source });
    } else candidates.push({ ...e, state: e.review_status === 'disputed' ? 'disputed' : 'candidate' });
  }
  return { events, candidates };
}

/** Liquidity shock: depth falls ≥ `drop` relative to its trailing-window maximum. Unavailable points are skipped, not zero. */
export function labelLiquidityShock(series, { drop, window_seconds }) {
  needThresholds({ drop, window_seconds });
  const pts = timeline(series, 'depth').filter((p) => p.usable);
  const events = [];
  let inEvent = null;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    let max = -Infinity;
    for (let j = i; j >= 0 && (ms(p.t) - ms(pts[j].t)) / 1000 <= window_seconds; j--) max = Math.max(max, pts[j].depth);
    const fall = max > 0 ? ratio((max - p.depth) / max) : 0;
    if (fall >= ratio(drop)) {
      if (!inEvent) inEvent = { type: 'liquidity_shock', start: iso(p.t), end: iso(p.t) };
      inEvent.end = iso(p.t);
    } else if (inEvent) { events.push(inEvent); inEvent = null; }
  }
  if (inEvent) events.push(inEvent);
  return events;
}

// ── warnings and metrics ────────────────────────────────────────────────────

/** Collapse repeated warnings for the same subject within dedupe_seconds into the first. */
export function dedupeWarnings(warnings, dedupe_seconds) {
  const out = [];
  const lastBy = new Map();
  for (const w of warnings.slice().sort((a, b) => ms(a.t) - ms(b.t))) {
    const prev = lastBy.get(w.subject);
    if (prev != null && (ms(w.t) - prev) / 1000 < dedupe_seconds) continue;
    lastBy.set(w.subject, ms(w.t));
    out.push(w);
  }
  return out;
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/**
 * Warning metrics for one class / outcome / horizon cell.
 *
 *   warnings:    [{ subject, t }]   (a band crossing or threshold breach under a stated rule)
 *   events:      [{ subject, type, start }]
 *   abstentions: [{ subject, t }]   (model withheld; counted separately, never as correct silence)
 *   data_range:  { start, end }      (archive coverage; horizons past `end` are censored)
 *   min_events:  minimum events before any rate is reported (pending baseline)
 *
 * An event is warned when a warning precedes its start within the horizon;
 * a warning at or after the start does not count (late = missed).
 */
export function warningMetrics({ warnings, events, abstentions = [], horizon_seconds, dedupe_seconds = 0, data_range, min_events }) {
  const W = dedupeWarnings(warnings, dedupe_seconds);
  const H = horizon_seconds * 1000;
  const start = ms(data_range.start);
  const end = ms(data_range.end);
  const coveredEvents = events.filter((e) => ms(e.start) >= start);
  const leads = [];
  const missed = [];
  const used = new Set();
  for (const e of coveredEvents) {
    const s = ms(e.start);
    const prior = W.filter((w) => w.subject === e.subject && ms(w.t) < s && s - ms(w.t) <= H);
    if (!prior.length) { missed.push({ subject: e.subject, start: e.start, late_warning: W.some((w) => w.subject === e.subject && ms(w.t) >= s && ms(w.t) - s <= H) }); continue; }
    const first = prior.reduce((a, b) => (ms(a.t) < ms(b.t) ? a : b));
    leads.push((s - ms(first.t)) / 1000);
    for (const w of prior) used.add(w);
  }
  let false_alarms = 0, censored = 0;
  for (const w of W) {
    if (used.has(w)) continue;
    const t = ms(w.t);
    const hit = events.some((e) => e.subject === w.subject && ms(e.start) > t && ms(e.start) - t <= H);
    const late = events.some((e) => e.subject === w.subject && ms(e.start) <= t && t - ms(e.start) <= H);
    if (hit || late) continue; // a late warning is attached to a missed event, not a false alarm
    if (t + H > end) censored++; else false_alarms++;
  }
  const sorted = leads.slice().sort((a, b) => a - b);
  const counts = { events: coveredEvents.length, censored_events: events.length - coveredEvents.length, warned: leads.length, missed: missed.length, warnings: W.length, false_alarms, censored_warnings: censored, abstentions: abstentions.length };
  // Each rate names its numerator and denominator (counts keys), so a reader
  // never has to guess what a share is of. The false-alarm denominator is
  // every warning issued in the range, censored ones included.
  const denominators = {
    missed_share: { numerator: 'missed', denominator: 'events', denominator_count: counts.events },
    false_alarm_share: { numerator: 'false_alarms', denominator: 'warnings', denominator_count: counts.warnings },
  };
  const base = { outcomes_version: OUTCOMES_VERSION, horizon_seconds, data_range: { start: iso(data_range.start), end: iso(data_range.end) }, counts, denominators };
  if (!(Number.isInteger(min_events)) || coveredEvents.length === 0 || coveredEvents.length < min_events) {
    return { ...base, status: 'insufficient_events', rates: null, lead_time_seconds: null, missed, note: 'Counts only: below the minimum event count, no rate is reported.' };
  }
  return {
    ...base, status: 'complete',
    lead_time_seconds: { n: sorted.length, min: sorted[0] ?? null, p25: quantile(sorted, 0.25), median: quantile(sorted, 0.5), p75: quantile(sorted, 0.75), max: sorted[sorted.length - 1] ?? null },
    rates: { missed_share: missed.length / coveredEvents.length, false_alarm_share: W.length ? false_alarms / W.length : null },
    missed,
  };
}

/**
 * Calibration rule: a probability for a cell may be shown only with at least
 * `min_events` events, and always with its horizon and data range. Otherwise:
 * counts only. `events` counts subjects with an event, so it can never exceed
 * the subjects at risk; a cell where it does was counted wrongly and is refused.
 */
export function calibrationCell({ events, subjects_at_risk, horizon, data_range, min_events }) {
  if (!horizon) throw new Error('horizon_required');
  if (!data_range || !(ms(data_range.start) <= ms(data_range.end))) throw new Error('data_range_required');
  const count = (n) => Number.isInteger(n) && n >= 0;
  if (!count(events) || !count(subjects_at_risk) || events > subjects_at_risk) throw new Error('invalid_counts');
  const range = { start: iso(data_range.start), end: iso(data_range.end) };
  if (!Number.isInteger(min_events) || events === 0 || events < min_events) {
    return { status: 'insufficient_events', horizon, data_range: range, counts: { events, subjects_at_risk }, probability: null };
  }
  return { status: 'estimated', horizon, data_range: range, counts: { events, subjects_at_risk }, probability: events / subjects_at_risk, note: 'Historical frequency over the stated horizon; not a forecast.' };
}

/** Agreement between two labellers on the same evidence set (share of identical labels), with disagreements kept. */
export function labellerAgreement(a, b) {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const disagreements = keys.filter((k) => a[k] !== b[k]).map((k) => ({ item: k, a: a[k] ?? null, b: b[k] ?? null }));
  return { items: keys.length, agreed: keys.length - disagreements.length, agreement_rate: keys.length ? (keys.length - disagreements.length) / keys.length : null, disagreements };
}
