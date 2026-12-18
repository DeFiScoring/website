#!/usr/bin/env node
// scripts/offline-reader.mjs — isolated reader for offline packets (#870).
// ----------------------------------------------------------------------------
// Standalone on purpose: imports only node:crypto and node:fs, makes no
// network request and calls no model. It verifies the checksum BEFORE showing
// anything, then recomputes the headline numbers from the packet's own inputs
// and compares them with the published values.
//
// States shown distinctly:
//   invalid_digest      the file changed after export (nothing else is shown)
//   unknown_version     a schema this reader does not know (nothing shown)
//   checksum_ok         integrity only; the issuer is `unverified` unless a
//                       detached signature checks against a known issuer key
//   historical / expired   a packet is never "current" offline
// Usage: node scripts/offline-reader.mjs packet.json [--now ISO]
// ----------------------------------------------------------------------------
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const KNOWN_SCHEMAS = ['ds-offline-packet/1'];
export const MAX_AGE_MS = 30 * 24 * 3600_000;

function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
const S = 10n ** 18n;
function dec(x) {
  if (typeof x !== 'string' || !/^-?\d+(\.\d+)?$/.test(x)) return null;
  const neg = x.startsWith('-'); const [i, f = ''] = (neg ? x.slice(1) : x).split('.');
  const v = BigInt(i) * S + BigInt((f + '0'.repeat(18)).slice(0, 18)); return neg ? -v : v;
}
function fmt(v, dp) {
  const neg = v < 0n; let a = neg ? -v : v; const unit = 10n ** BigInt(18 - dp);
  a = (a + unit / 2n) / unit; const s = a.toString().padStart(dp + 1, '0');
  return (neg ? '-' : '') + s.slice(0, -dp) + '.' + s.slice(-dp);
}

export function readPacket(text, { now, issuerCheck = null } = {}) {
  let p;
  try { p = JSON.parse(text); } catch { return { state: 'unreadable' }; }
  const { digest, ...body } = p;
  const actual = 'sha256:' + createHash('sha256').update(canonical(body), 'utf8').digest('hex');
  if (digest !== actual) return { state: 'invalid_digest', shown: null };
  if (!KNOWN_SCHEMAS.includes(p.schema)) return { state: 'unknown_version', schema: p.schema, shown: null };
  const age = now - Date.parse(p.exported_at);
  const freshness = age > MAX_AGE_MS ? 'expired' : 'historical';
  // Recompute from inputs.
  const subtotal = p.holdings.filter((h) => h.supported).reduce((t, h) => t + dec(h.value_usd), 0n);
  const scopes = new Map();
  for (const l of p.loan_inputs) {
    const s = scopes.get(l.scope) ?? { w: 0n, d: 0n };
    if (l.side === 'debt') s.d += dec(l.value_usd); else s.w += (dec(l.value_usd) * dec(l.threshold)) / S;
    scopes.set(l.scope, s);
  }
  const loans = [...scopes].map(([scope, s]) => {
    const hf = s.d === 0n ? null : (s.w * S) / s.d;
    return { scope, health_factor: hf === null ? null : fmt(hf, 4), breached: hf !== null && hf < S, deficit_usd: hf !== null && hf < S ? fmt(s.d - s.w, 2) : null };
  });
  const v = p.valuation;
  const pnl = dec(v.close) - dec(v.start) - v.contributions.reduce((t, x) => t + dec(x), 0n) + v.withdrawals.reduce((t, x) => t + dec(x), 0n);
  const recomputed = { subtotal_usd: fmt(subtotal, 2), breached: loans.filter((l) => l.breached).map((l) => l.scope), loans, pnl_usd: fmt(pnl, 2),
    unsupported: p.holdings.filter((h) => !h.supported).map((h) => h.id) };
  const matches = recomputed.subtotal_usd === p.published.subtotal_usd && recomputed.pnl_usd === p.published.pnl_usd
    && recomputed.unsupported.join() === p.published.unsupported.join()
    && recomputed.breached.every((b) => p.published.breached.some((x) => x.includes(b)));
  return {
    state: 'checksum_ok',
    issuer: issuerCheck ? issuerCheck(p) : 'unverified',
    freshness, as_of: p.cutoff, revision: p.revision, correction_at_export: p.correction_at_export.status,
    notice: `Snapshot as of ${p.cutoff}; it is not known offline whether this is still current.`,
    recomputed, matches_published: matches,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2];
  const i = process.argv.indexOf('--now');
  const now = i > 0 ? Date.parse(process.argv[i + 1]) : Date.now();
  const r = readPacket(readFileSync(file, 'utf8'), { now });
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.state === 'checksum_ok' && r.matches_published ? 0 : 2);
}
