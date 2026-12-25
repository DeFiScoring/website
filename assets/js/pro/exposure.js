// assets/js/pro/exposure.js
// ----------------------------------------------------------------------------
// Vault, tranche, staking, LP and synthetic exposure without double counting
// (#815). A holding is traced through wrappers to leaf claims. NAV counts
// each leaf claim once, at the owner's share along each path; a wrapper that
// two strategies share contributes its finite capacity once, not per path.
// Cycles and inaccessible legs are unresolved value, shown explicitly, and
// stop any conclusion that depends on them. So are amounts that were not read
// (no units, no supply, no legs) and leg kinds this trace does not know: what
// is missing is never zero, and never cash. Pending receipts are never cash
// available now.
//
//   lookThroughClaims(holdings, wrappers)  → { nav, by_asset[], unresolved[], shared_capacity[], rows[] }
//   applyWaterfall(tranches, loss)          → senior/junior allocation, exhaustion flags
//   availability(rows)                      → { available_now, pending, receivable, restricted }
// ----------------------------------------------------------------------------

import { dec } from "./canon.js";

export const CLAIM_KINDS = Object.freeze(["principal", "fee_receivable", "pending_withdrawal", "pending_slashing", "margin_restricted", "maturity_locked"]);

/**
 * holdings = [{ id, wrapper|asset, units }]      units of the wrapper (or asset) owned
 * wrappers = { [id]: { total_units, capacity?: { exit_per_day, asset }, legs: [{ to (wrapper|asset id), units, kind, price?, status?, reason? }] } }
 * assets   = { [asset]: { price } }
 */
export function lookThroughClaims(holdings, wrappers, assets = {}) {
  const rows = [];
  const unresolved = [];
  const sharedCap = new Map();

  const known = (v) => typeof v === "string" && /^\d+(\.\d+)?$/.test(v);

  function walk(node, share, path, holdingId) {
    const stop = (reason, at = [...path, node]) => unresolved.push({ holding: holdingId, path: at, reason, units: known(share) ? share : null });
    if (path.includes(node)) { unresolved.push({ holding: holdingId, path: [...path, node], reason: "cycle", share }); return; }
    if (!known(share)) return void stop("no_units");
    const w = wrappers[node];
    if (!w) {
      const a = assets[node];
      if (!a || a.price == null) { unresolved.push({ holding: holdingId, path: [...path, node], reason: "no_price", units: share }); return; }
      rows.push({ holding: holdingId, path: [...path, node], asset: node, units: share, kind: "principal", value: dec.mul(share, a.price) });
      return;
    }
    if (w.capacity) {
      const k = node;
      if (!sharedCap.has(k)) sharedCap.set(k, { wrapper: k, ...w.capacity, paths: new Set() });
      sharedCap.get(k).paths.add(holdingId);
    }
    if (!known(w.total_units) || dec.isZero(w.total_units)) return void stop("no_supply");
    if (dec.cmp(share, w.total_units) > 0) return void stop("units_exceed_supply");
    if (!w.legs?.length) return void stop("no_legs");
    for (const leg of w.legs) {
      if (!known(leg.units) && !(leg.status && leg.status !== "accessible")) { stop("no_units", [...path, node, leg.to]); continue; }
      if (leg.kind && !CLAIM_KINDS.includes(leg.kind)) { stop("unknown_kind", [...path, node, leg.to]); continue; }
      const legShare = known(leg.units) ? dec.div(dec.mul(share, leg.units), w.total_units, 18) : null;
      if (leg.status && leg.status !== "accessible") { unresolved.push({ holding: holdingId, path: [...path, node, leg.to], reason: leg.reason || leg.status, units: legShare }); continue; }
      if (leg.kind && leg.kind !== "principal") {
        const price = leg.price ?? assets[leg.to]?.price;
        if (price == null) { unresolved.push({ holding: holdingId, path: [...path, node, leg.to], reason: "no_price", units: legShare }); continue; }
        rows.push({ holding: holdingId, path: [...path, node, leg.to], asset: leg.to, units: legShare, kind: leg.kind, value: dec.mul(legShare, price), maturity: leg.maturity || null });
        continue;
      }
      walk(leg.to, legShare, [...path, node], holdingId);
    }
  }
  for (const h of holdings) walk(h.wrapper || h.asset, h.units, [], h.id);

  const byAsset = new Map();
  for (const r of rows) {
    const k = `${r.asset}|${r.kind}`;
    const cur = byAsset.get(k) || { asset: r.asset, kind: r.kind, units: "0", value: "0", paths: 0 };
    cur.units = dec.add(cur.units, r.units); cur.value = dec.add(cur.value, r.value); cur.paths++;
    byAsset.set(k, cur);
  }
  const nav = dec.round(dec.sum(rows.map((r) => r.value)), 6);
  return {
    nav, nav_label: unresolved.length ? `${nav} assessed; ${unresolved.length} leg(s) unresolved and excluded` : nav,
    conclusion: unresolved.length ? "withheld" : "complete",
    by_asset: [...byAsset.values()].map((a) => ({ ...a, units: dec.round(a.units, 12), value: dec.round(a.value, 6) })).sort((a, b) => (a.asset + a.kind < b.asset + b.kind ? -1 : 1)),
    unresolved,
    shared_capacity: [...sharedCap.values()].map((c) => ({ wrapper: c.wrapper, exit_per_day: c.exit_per_day, asset: c.asset, shared_by: [...c.paths].sort(), note: "One capacity shared by every path; not additive." })),
    rows,
  };
}

export function availability(rows) {
  const sum = (k) => dec.round(dec.sum(rows.filter((r) => r.kind === k).map((r) => r.value)), 6);
  return {
    available_now: sum("principal"),
    pending: dec.round(dec.add(sum("pending_withdrawal"), sum("pending_slashing")), 6),
    receivable: sum("fee_receivable"),
    restricted: dec.round(dec.add(sum("margin_restricted"), sum("maturity_locked")), 6),
    note: "Pending withdrawals, fee receivables and restricted margin are not cash available now.",
  };
}

/** tranches ordered senior → junior: [{ id, principal }]. Losses hit the most junior first. */
export function applyWaterfall(tranches, loss) {
  let remaining = dec.norm(loss);
  const out = tranches.map((t) => ({ ...t, loss: "0", remaining_principal: t.principal, exhausted: false }));
  for (let i = out.length - 1; i >= 0 && dec.cmp(remaining, "0") > 0; i--) {
    const take = dec.cmp(remaining, out[i].principal) >= 0 ? out[i].principal : remaining;
    out[i].loss = take;
    out[i].remaining_principal = dec.sub(out[i].principal, take);
    out[i].exhausted = dec.isZero(out[i].remaining_principal);
    remaining = dec.sub(remaining, take);
  }
  return { tranches: out, unabsorbed: remaining };
}
