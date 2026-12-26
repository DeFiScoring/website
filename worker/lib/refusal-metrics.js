// worker/lib/refusal-metrics.js
// ----------------------------------------------------------------------------
// Refusal counts by reason, for operations (#223: "Refusal counts by reason
// are exposed to operations"). Contract: docs/access-classes.md, section
// "Refusal counts for operations".
//
// classifyRefusal() maps a Worker response to the typed reason the client
// shows. The alias table mirrors assets/js/access-state.js (DefiAccess.reason);
// test/refusal-metrics.mjs fails if the two disagree on any word or fixture.
//
// RefusalCounter aggregates by window, access class and reason. It keeps no
// user id, session, key, IP, wallet or route parameter: a recorded event is
// reduced to { window, access_class, reason } before it is stored.
//
// Zero against unknown (the #463 rule): a reason with no refusals reads 0 only
// for windows the counter covered completely. A window it did not cover reads
// null with status "unknown", never 0.
//
// Pure: no I/O. Where the counts live (D1 rows, Analytics Engine, KV) is the
// worker/API owner's choice; test/fixtures/refusal-metrics/proposed-refusal-counts.sql
// is one proposal and is not a migration.
// ----------------------------------------------------------------------------

export const REFUSAL_METRICS_VERSION = 'refusal-metrics/1.0.0';

/** The typed reasons, in DefiAccess.REASONS order. */
export const REASONS = Object.freeze([
  'sign_in_required', 'tier_required', 'quota_exhausted', 'rate_limited',
  'subscription_lapsed', 'billing_unavailable', 'not_permitted',
]);

/** Mirror of DefiAccess's ALIAS: existing Worker words → typed reason. */
export const ALIAS = Object.freeze({
  upgrade_required: 'tier_required', limit_reached: 'quota_exhausted', alert_limit_reached: 'quota_exhausted',
  watchlist_limit_reached: 'quota_exhausted', wallet_limit_reached: 'quota_exhausted', channel_limit_reached: 'quota_exhausted',
  api_quota_exceeded: 'quota_exhausted', api_access_not_in_plan: 'tier_required',
  forbidden: 'not_permitted', role_required: 'not_permitted',
});

/** Access classes from docs/access-classes.md. Anything else is counted as `unclassified_route`. */
export const ACCESS_CLASSES = Object.freeze(['public', 'signed_in', 'paid']);

/** Bucket for refusals whose reason cannot be typed; kept visible, never dropped. */
export const UNTYPED = 'untyped';

export const DEFAULT_WINDOW_SECONDS = 3600;

/**
 * Typed reason for a response, `untyped` for a refusal (4xx/5xx with a body
 * the client cannot type), or null for a non-refusal (2xx/3xx, or a 5xx that
 * is an outage rather than an access decision).
 *   res: { status, body }
 */
export function classifyRefusal(res) {
  const status = res?.status;
  const b = (res && res.body) || {};
  if (!Number.isInteger(status) || status < 400) return null;
  let r = b.error;
  if (r === 'unauthorized') return b.reason === 'session_hmac_key_unset' ? UNTYPED : 'sign_in_required';
  if (b.reason === 'subscription_lapsed') return b.reason;
  r = ALIAS[r] || r;
  if (REASONS.includes(r)) return r;
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 402 || status === 403) return UNTYPED;
  return null; // 400 validation, 404, 5xx outages: not access refusals
}

const windowStart = (atMs, sec) => Math.floor(atMs / (sec * 1000)) * sec * 1000;

export class RefusalCounter {
  constructor({ window_seconds = DEFAULT_WINDOW_SECONDS } = {}) {
    this.window_seconds = window_seconds;
    this.counts = new Map();   // `${window}|${class}|${reason}` → n
    this.coverage = [];        // [{ from, to }] ms intervals the counter was running
  }

  /** Mark an interval during which every refusal was offered to record(). */
  covered(from, to) {
    const f = Date.parse(from), t = Date.parse(to);
    if (!(t > f)) throw new RangeError('coverage interval must have to > from');
    this.coverage.push({ from: f, to: t });
    return this;
  }

  /**
   * Offer one response. Extra fields (user, ip, key, path params) are
   * ignored; only time, access class and reason survive.
   *   ev: { at, access_class, status, body }
   * Returns the reason recorded, or null when the response was no refusal.
   */
  record(ev) {
    const reason = classifyRefusal(ev);
    if (reason === null) return null;
    const at = Date.parse(ev.at);
    if (Number.isNaN(at)) throw new RangeError('record needs an ISO time');
    const cls = ACCESS_CLASSES.includes(ev.access_class) ? ev.access_class : 'unclassified_route';
    const k = `${windowStart(at, this.window_seconds)}|${cls}|${reason}`;
    this.counts.set(k, (this.counts.get(k) || 0) + 1);
    return reason;
  }

  _coveredFully(from, to) {
    const iv = this.coverage.slice().sort((a, b) => a.from - b.from);
    let cur = from;
    for (const c of iv) {
      if (c.from > cur) break;
      if (c.to > cur) cur = c.to;
      if (cur >= to) return true;
    }
    return cur >= to;
  }

  /**
   * Counts for [from, to), whole windows only. Each reason is a number when
   * every window in range was covered, or null ("unknown") otherwise. A
   * partially covered range reports the counts seen as `observed_at_least`.
   */
  snapshot({ from, to }) {
    const f = Date.parse(from), t = Date.parse(to);
    const step = this.window_seconds * 1000;
    if (!(t > f) || f % step !== 0 || t % step !== 0) throw new RangeError('snapshot range must be whole windows');
    const windows = [];
    for (let w = f; w < t; w += step) windows.push(w);
    const coveredWindows = windows.filter((w) => this._coveredFully(w, w + step));
    const status = coveredWindows.length === windows.length ? 'complete' : coveredWindows.length === 0 ? 'unknown' : 'partial';

    const seen = Object.fromEntries([...REASONS, UNTYPED].map((r) => [r, 0]));
    const byClass = {};
    for (const [k, n] of this.counts) {
      const [w, cls, reason] = k.split('|');
      const wn = Number(w);
      if (wn < f || wn >= t) continue;
      seen[reason] += n;
      byClass[cls] = byClass[cls] || {};
      byClass[cls][reason] = (byClass[cls][reason] || 0) + n;
    }
    const counts = Object.fromEntries(Object.entries(seen).map(([r, n]) => [r, status === 'complete' ? n : null]));
    return {
      contract: REFUSAL_METRICS_VERSION,
      window_seconds: this.window_seconds,
      from: new Date(f).toISOString(),
      to: new Date(t).toISOString(),
      status,
      windows: windows.length,
      covered_windows: coveredWindows.length,
      counts,
      observed_at_least: status === 'complete' ? null : seen,
      by_access_class: status === 'complete' ? byClass : null,
    };
  }

  /** Rows for storage: { window_start, access_class, reason, count }. No identity columns exist. */
  rows() {
    return [...this.counts].map(([k, n]) => {
      const [w, cls, reason] = k.split('|');
      return { window_start: new Date(Number(w)).toISOString(), access_class: cls, reason, count: n };
    }).sort((a, b) => (a.window_start + a.access_class + a.reason < b.window_start + b.access_class + b.reason ? -1 : 1));
  }
}
