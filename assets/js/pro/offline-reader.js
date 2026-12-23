// Local packet verification and exact recomputation shared by browser and CLI.
import { digestOf } from './canon.js';

export const KNOWN_SCHEMAS = ['ds-offline-packet/1', 'ds-offline-packet/2'];
export const MAX_PACKET_BYTES = 4 * 1024 * 1024;
export const MAX_AGE_MS = 30 * 24 * 3600_000;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const S = 10n ** 18n;
function dec(x) {
  if (typeof x !== 'string' || !/^-?\d+(\.\d+)?$/.test(x)) return null;
  const neg = x.startsWith('-'); const [i, f = ''] = (neg ? x.slice(1) : x).split('.');
  if (f.length > 18) return null;
  const v = BigInt(i) * S + BigInt((f + '0'.repeat(18)).slice(0, 18)); return neg ? -v : v;
}
function fmt(v, dp) {
  const neg = v < 0n; let a = neg ? -v : v; const unit = 10n ** BigInt(18 - dp);
  a = (a + unit / 2n) / unit; const s = a.toString().padStart(dp + 1, '0');
  return (neg && a !== 0n ? '-' : '') + s.slice(0, -dp) + '.' + s.slice(-dp);
}

function linkedReturn(periods) {
  let growth = S;
  let nextStart = null;
  for (const period of periods) {
    const start = dec(period.start), end = dec(period.end), flow = dec(period.flow_after ?? '0');
    if ((period.currency && period.currency !== 'USD') || start === null || start <= 0n || end === null
      || flow === null || (nextStart !== null && nextStart !== start)) return null;
    growth = (growth * ((end * S) / start)) / S;
    nextStart = end + flow;
  }
  return fmt((growth - S) * 100n, 4);
}

function sameList(a, b) {
  if (!Array.isArray(b) || a.length !== b.length) return false;
  const ordered = [...b].sort();
  return [...a].sort().every((value, index) => value === ordered[index]);
}

export function readPacket(text, { now = Date.now(), issuerCheck = null, digest = digestOf } = {}) {
  if (typeof text !== 'string' || text.length > MAX_PACKET_BYTES) return { state: 'unreadable', shown: null };
  let p;
  try { p = JSON.parse(text); } catch { return { state: 'unreadable', shown: null }; }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { state: 'unreadable', shown: null };
  const { digest: expected, ...body } = p;
  let actual;
  try { actual = digest(body); } catch { return { state: 'unreadable', shown: null }; }
  if (typeof expected !== 'string' || expected !== actual) return { state: 'invalid_digest', shown: null };
  if (!KNOWN_SCHEMAS.includes(p.schema)) return { state: 'unknown_version', shown: null };
  const exported = Date.parse(p.exported_at), cutoff = Date.parse(p.cutoff);
  if (typeof p.exported_at !== 'string' || typeof p.cutoff !== 'string' || !UTC.test(p.exported_at) || !UTC.test(p.cutoff) || !Number.isFinite(now)
      || !Number.isFinite(exported) || !Number.isFinite(cutoff) || cutoff > exported || exported > now) {
    return { state: 'invalid_packet', shown: null };
  }
  const freshness = now - cutoff > MAX_AGE_MS ? 'expired' : 'historical';
  let recomputed;
  try { recomputed = recompute(p); } catch { return { state: 'invalid_packet', shown: null }; }
  const expectedBreaches = p.schema === 'ds-offline-packet/1' && Array.isArray(p.published.breached)
    ? p.published.breached.map((scope) => typeof scope === 'string' ? scope.replace(/\|account$/, '') : scope)
    : p.published.breached;
  const matches = recomputed.subtotal_usd === p.published.subtotal_usd && recomputed.pnl_usd === p.published.pnl_usd
    && sameList(recomputed.unsupported, p.published.unsupported) && sameList(recomputed.breached, expectedBreaches)
    && (!p.return_periods || recomputed.linked_return_pct === p.published.linked_return_pct);
  return {
    state: 'checksum_ok',
    issuer: issuerCheck ? issuerCheck(p) : 'unverified',
    freshness, as_of: p.cutoff, revision: p.revision, correction_at_export: p.correction_at_export.status,
    notice: `Snapshot as of ${p.cutoff}; it is not known offline whether this is still current.`,
    recomputed, matches_published: matches,
  };
}

function recompute(p) {
  if (!p.published || typeof p.revision !== 'string'
      || !['current_at_export', 'unconfirmed_at_export', 'superseded_at_export'].includes(p.correction_at_export?.status)) {
    throw new TypeError('missing packet metadata');
  }
  // Check the input types before arithmetic and before returning any IDs to a caller.
  if (!Array.isArray(p.holdings) || p.holdings.some((row) => !row || typeof row.id !== 'string' || typeof row.supported !== 'boolean'
      || (row.supported && dec(row.value_usd) === null)) || !Array.isArray(p.loan_inputs)) throw new TypeError('invalid position data');
  const subtotal = p.holdings.filter((h) => h.supported).reduce((t, h) => t + dec(h.value_usd), 0n);
  const scopes = new Map();
  for (const l of p.loan_inputs) {
    if (typeof l?.scope !== 'string' || !['collateral', 'debt'].includes(l.side)) throw new TypeError('invalid loan input');
    const s = scopes.get(l.scope) ?? { w: 0n, d: 0n, missing: false };
    const value = dec(l.value_usd);
    const threshold = dec(l.threshold);
    if (value === null || (l.side === 'collateral' && threshold === null)) s.missing = true;
    else if (l.side === 'debt') s.d += value;
    else s.w += (value * threshold) / S;
    scopes.set(l.scope, s);
  }
  const loans = [...scopes].map(([scope, s]) => {
    const hf = s.missing || s.d === 0n ? null : (s.w * S) / s.d;
    return { scope, health_factor: hf === null ? null : fmt(hf, 4), breached: hf !== null && hf < S, deficit_usd: hf !== null && hf < S ? fmt(s.d - s.w, 2) : null };
  });
  const v = p.valuation;
  const pnl = dec(v.close) - dec(v.start) - v.contributions.reduce((t, x) => t + dec(x), 0n) + v.withdrawals.reduce((t, x) => t + dec(x), 0n);
  return {
    subtotal_usd: fmt(subtotal, 2), breached: loans.filter((l) => l.breached).map((l) => l.scope), loans, pnl_usd: fmt(pnl, 2),
    unsupported: p.holdings.filter((h) => !h.supported).map((h) => h.id),
    ...(p.return_periods ? { linked_return_pct: linkedReturn(p.return_periods) } : {}),
  };
}
