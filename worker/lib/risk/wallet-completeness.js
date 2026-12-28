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
 * LP position slots over a wallet scan (getAllDeFiPositions rows).
 * `attempted` counts only the slots the reader tried: an unknown there is a
 * failed read, which a retry can fix, so it keeps the scan out of the complete
 * history. Slots beyond the reader's limit are `not_attempted`: always
 * reported, never credited as read, but no reason to exclude the scan, because
 * no retry would ever read them. `count_unread` names chains whose position
 * count itself could not be read: a failed read (`lpCountFailed`, or an error
 * on the row or the chain) excludes the scan; a chain with no provider to read
 * it from (`lpCountUnread`), or one the reader leaves out (`chain_not_scanned`),
 * is only reported. None of them is ever "0 held, complete".
 */
export function lpCoverage(defiByChain = []) {
  const slots = [], count_unread = [];
  let held = 0, failed = false;
  for (const c of defiByChain ?? []) if (c?.error) { count_unread.push(c.chain); failed = true; }
  for (const c of defiByChain ?? []) for (const p of c?.error ? [] : c?.protocols ?? []) {
    if (p?.protocol !== "uniswap-v3-lp") continue;
    if (p.lpCountFailed || p.error) { count_unread.push(p.chain ?? c.chain); failed = true; continue; }
    if (p.lpCountUnread || p.reason === "chain_not_scanned") { count_unread.push(p.chain ?? c.chain); continue; }
    const n = p.lpCount ?? 0, read = p.positionsRead ?? 0, active = p.activeLpCount ?? 0;
    held += n;
    for (let i = 0; i < Math.max(p.positionsAttempted ?? 0, read); i++) {
      slots.push(i < read ? { read: "ok", state: i < active ? "active" : "closed" } : { read: "failed" });
    }
  }
  const attempted = countPositions(slots);
  if (failed) attempted.complete = false;
  const not_attempted = Math.max(0, held - attempted.total);
  return {
    attempted,
    summary: { held, active: attempted.active, closed: attempted.closed, unknown: attempted.unknown + not_attempted,
      read_failed: attempted.unknown, not_attempted, count_unread, complete: attempted.complete && not_attempted === 0 && count_unread.length === 0 },
  };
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
