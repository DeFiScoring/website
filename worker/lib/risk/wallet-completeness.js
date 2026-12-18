// worker/lib/risk/wallet-completeness.js
// ----------------------------------------------------------------------------
// Risk R1 (#760): typed completeness for wallet positions, exact threshold
// tests and identity-safe concentration. Contract:
// docs/data-contracts/risk-wallet-completeness.md. Pure; BigInt raw units.
// ----------------------------------------------------------------------------

export const WALLET_COMPLETENESS_VERSION = "wallet-completeness/1";

/**
 * positions: [{ id, read: "ok" | "unchecked" | "failed", state?: "active" | "closed" }]
 * An unread slot is unknown: it gets no credit as active or closed.
 * `unassessed` = everything not known to be closed (active ones still need assessing).
 */
export function countPositions(positions = []) {
  let active = 0, closed = 0, unknown = 0;
  for (const p of positions) {
    if (p.read !== "ok") { unknown++; continue; }
    if (p.state === "active") active++;
    else if (p.state === "closed") closed++;
    else unknown++;
  }
  const total = positions.length;
  return { total, active, closed, unknown, unassessed: total - closed, complete: unknown === 0 };
}

/**
 * share(part)/total compared with num/den exactly, on integers, before any
 * rounding: part × den vs num × total. op "gt" (">80%") or "ge".
 * Amounts are integer raw units (bigint or integer string).
 */
export function compareShare(part, total, { num, den, op = "gt" }) {
  const P = BigInt(part), T = BigInt(total), N = BigInt(num), Dn = BigInt(den);
  if (T <= 0n) return { result: "not_defined", reason: "zero_total" };
  const l = P * Dn, r = N * T;
  const cmp = l > r ? 1 : l < r ? -1 : 0;
  return { result: (op === "gt" ? cmp > 0 : cmp >= 0) ? "triggered" : "not_triggered", equal: cmp === 0 };
}

/**
 * exposures: [{ id, network, amount (raw, integer), symbol, claim_id?, claim_verified?, bridge? }]
 * Underlying concentration merges exposures only by a verified claim id. A
 * matching symbol alone never merges. Every network and bridge row is kept.
 * Returns { total, groups: [{ key, basis, amount, share_num, share_den, members[] }], rows }.
 */
export function underlyingConcentration(exposures = []) {
  const total = exposures.reduce((a, e) => a + BigInt(e.amount), 0n);
  const groups = new Map();
  for (const e of exposures) {
    const key = e.claim_id && e.claim_verified ? `claim:${e.claim_id}` : `exposure:${e.id}`;
    const basis = key.startsWith("claim:") ? "verified_claim" : "unmerged";
    if (!groups.has(key)) groups.set(key, { key, basis, amount: 0n, members: [] });
    const g = groups.get(key);
    g.amount += BigInt(e.amount);
    g.members.push({ id: e.id, network: e.network, bridge: e.bridge ?? null, amount: String(e.amount), symbol: e.symbol ?? null });
  }
  const out = [...groups.values()].sort((a, b) => (a.amount === b.amount ? (a.key < b.key ? -1 : 1) : a.amount > b.amount ? -1 : 1))
    .map((g) => ({ ...g, amount: String(g.amount), share_num: String(g.amount), share_den: String(total) }));
  return { version: WALLET_COMPLETENESS_VERSION, total: String(total), groups: out,
    rows: exposures.map((e) => ({ id: e.id, network: e.network, bridge: e.bridge ?? null, amount: String(e.amount) })) };
}
