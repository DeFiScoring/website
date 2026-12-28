// worker/lib/lookthrough-graph.js
// ----------------------------------------------------------------------------
// Reviewed economic look-through graph (#749, evidence G6).
//
// #230's lookThrough() follows share edges between registry identities. This
// module checks a graph of ECONOMIC CLAIMS against what a holder actually
// owns. An accurate edge count can still hide a material exposure error, so
// every view must conserve value exactly and say what stays unresolved.
//
// Pure and deterministic: no D1, KV, fetch or clock. Exact decimal strings
// (worker/lib/decimal.js). Contract: docs/data-contracts/lookthrough-graph.md.
//
//   validateRevision(rev)                     → { ok, problems }
//   revisionAsOf(revisions, cutoff)           → the revision known at `cutoff`
//   evaluate(rev, view, { scenario })         → { legs, unresolved, facilities, dependencies, totals, conservation, usable }
//   compareViews(rev, expected, opts)         → per-view errors, duplicates, missed dependencies, reversals
//   compareMappings(a, b)                     → reviewer disagreements, kept as data
//   graphHash(x)                              → sha256 of canonical JSON
//
// What this is NOT: a topology score, and nothing here is a loss probability.
// The outputs are amounts, residuals and lists. A view whose conservation
// check fails is `usable: false`, and comparison refuses to rank it.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";
import * as D from "./decimal.js";

export const GRAPH_CONTRACT_VERSION = "1.0.0";
export const VIEWS = Object.freeze(["direct", "verified", "scenario", "unresolved"]);
// Claim kinds that move value from a held identity to what backs it.
export const VALUE_KINDS = Object.freeze(["backing", "conversion", "bridge"]);
// Kinds that create a dependency only: they never create or move an asset.
export const DEPENDENCY_KINDS = Object.freeze(["custody", "oracle", "bridge_operator", "administrator"]);
// A chain of claims is followed this far; what lies beyond is unresolved, never shown as final.
const MAX_DEPTH = 8;
export const CLAIM_STATES = Object.freeze(["verified", "scenario", "disputed", "masked"]);
export const REVIEW_STATUS = Object.freeze(["not_reviewed", "single_review", "independent_review"]);

const ID = /^(ast|pos|clm|fac|dep|rev|hld)_[a-z0-9_]{1,40}$/;

/* ---------- validation ---------- */

/**
 * A revision: { revision_id, known_at, effective_at, supersedes|null,
 *   holdings: [{ id, holder, asset_id, quantity, unit_value, kind?: "asset"|"debt", collateral?: bool }],
 *   claims: [{ id, from, to, kind, state, scenario?, rate?, fee_rate?, decimals?, evidence, uncertainty? }],
 *   facilities: [{ id, capacity, requests: [{ holding, quantity }] }],
 *   dependencies: [{ id, kind, of: [asset_id…] }],
 *   review: { status, reviewers: [labels] } }
 * unit_value is the value of one unit of the held identity at the common state
 * (the revision's effective_at), in the numeraire.
 */
export function validateRevision(rev) {
  const p = [];
  const need = (c, m) => { if (!c) p.push(m); };
  need(rev && typeof rev === "object", "revision must be an object");
  if (!rev || typeof rev !== "object") return { ok: false, problems: p };
  need(ID.test(rev.revision_id || ""), "revision_id must be rev_…");
  need(isIso(rev.known_at), "known_at must be an ISO time");
  need(isIso(rev.effective_at), "effective_at must be an ISO time");
  need(rev.supersedes == null || ID.test(rev.supersedes), "supersedes must be null or rev_…");
  const seen = new Set();
  const uniqId = (id, what) => { need(ID.test(id || ""), `${what} id ${JSON.stringify(id)} is not canonical`); need(!seen.has(id), `duplicate id ${id}`); seen.add(id); };
  for (const h of rev.holdings || []) {
    uniqId(h.id, "holding");
    need(ID.test(h.asset_id || ""), `holding ${h.id}: asset_id must be canonical`);
    need(D.isDecimal(h.quantity) && !h.quantity.startsWith("-"), `holding ${h.id}: quantity must be a non-negative decimal string`);
    need(D.isDecimal(h.unit_value) && !h.unit_value.startsWith("-"), `holding ${h.id}: unit_value must be a non-negative decimal string`);
    need(h.kind == null || h.kind === "asset" || h.kind === "debt", `holding ${h.id}: kind is asset or debt`);
  }
  for (const c of rev.claims || []) {
    uniqId(c.id, "claim");
    need([...VALUE_KINDS, ...DEPENDENCY_KINDS].includes(c.kind), `claim ${c.id}: unknown kind ${c.kind}`);
    need(CLAIM_STATES.includes(c.state), `claim ${c.id}: unknown state ${c.state}`);
    need(c.state !== "scenario" || (typeof c.scenario === "string" && c.scenario), `claim ${c.id}: a scenario claim names its scenario`);
    need(typeof c.evidence === "string" && c.evidence.length > 0, `claim ${c.id}: evidence is required`);
    if (VALUE_KINDS.includes(c.kind)) {
      need(D.isDecimal(c.rate ?? "1") && !String(c.rate ?? "1").startsWith("-"), `claim ${c.id}: rate must be a non-negative decimal`);
      need(c.share == null || (D.isDecimal(c.share) && D.cmp(c.share, "0") >= 0 && D.cmp(c.share, "1") <= 0), `claim ${c.id}: share in [0, 1]`);
      need(c.fee_rate == null || (D.isDecimal(c.fee_rate) && D.cmp(c.fee_rate, "0") >= 0 && D.cmp(c.fee_rate, "1") < 0), `claim ${c.id}: fee_rate in [0, 1)`);
      need(c.decimals == null || (Number.isInteger(c.decimals) && c.decimals >= 0 && c.decimals <= 18), `claim ${c.id}: decimals is an integer 0–18`);
    }
  }
  for (const f of rev.facilities || []) {
    uniqId(f.id, "facility");
    need(D.isDecimal(f.capacity) && !f.capacity.startsWith("-"), `facility ${f.id}: capacity must be a non-negative decimal`);
    for (const r of f.requests || []) need(D.isDecimal(r.quantity) && !r.quantity.startsWith("-"), `facility ${f.id}: request quantity must be a non-negative decimal`);
  }
  for (const d of rev.dependencies || []) { uniqId(d.id, "dependency"); need(Array.isArray(d.of) && d.of.length > 0, `dependency ${d.id}: of[] lists assets`); }
  need(rev.review && REVIEW_STATUS.includes(rev.review.status), "review.status is one of " + REVIEW_STATUS.join(", "));
  // A value claim chain must be acyclic.
  const out = new Map();
  for (const c of (rev.claims || []).filter((c) => VALUE_KINDS.includes(c.kind))) {
    if (!out.has(c.from)) out.set(c.from, []);
    out.get(c.from).push(c.to);
  }
  const cyc = findCycle(out);
  if (cyc) p.push("value claims form a cycle: " + cyc.join(" > "));
  return { ok: p.length === 0, problems: p };
}

/* ---------- revisions ---------- */

/** The latest revision whose known_at is at or before the cutoff (a correction never rewrites the past). */
export function revisionAsOf(revisions, cutoff) {
  const ms = Date.parse(cutoff);
  if (!Number.isFinite(ms)) throw new TypeError("cutoff must be an ISO time");
  const known = revisions.filter((r) => Date.parse(r.known_at) <= ms)
    .sort((a, b) => Date.parse(a.known_at) - Date.parse(b.known_at) || cmpStr(a.revision_id, b.revision_id));
  return known.length ? known[known.length - 1] : null;
}

/* ---------- evaluation ---------- */

/**
 * Evaluate one view over one revision.
 *  direct     every holding at its own identity; no claim is followed.
 *  verified   follow `verified` value claims only; disputed or masked links leave an explicit unresolved residual.
 *  scenario   verified plus the `scenario` claims tagged with opts.scenario (a hypothetical edge changes only its scenario).
 *  unresolved the verified view restricted to what stays unresolved.
 */
export function evaluate(rev, view, { scenario = null } = {}) {
  if (!VIEWS.includes(view)) throw new TypeError("unknown view " + JSON.stringify(view));
  if (view === "scenario" && !scenario) throw new TypeError("the scenario view needs opts.scenario");
  const v = validateRevision(rev);
  if (!v.ok) return { view, usable: false, problems: v.problems };

  const follow = (c) => view !== "direct" && VALUE_KINDS.includes(c.kind) &&
    (c.state === "verified" || (view === "scenario" && c.state === "scenario" && c.scenario === scenario));
  const claimsFrom = new Map();
  for (const c of rev.claims) {
    if (!VALUE_KINDS.includes(c.kind)) continue;
    if (!claimsFrom.has(c.from)) claimsFrom.set(c.from, []);
    claimsFrom.get(c.from).push(c);
  }

  const legs = [], unresolved = [], conversions = [], created = [];
  for (const h of [...rev.holdings].sort((a, b) => cmpStr(a.id, b.id))) {
    const sign = h.kind === "debt" ? "-1" : "1";
    const value = D.mul(D.mul(h.quantity, h.unit_value), sign);
    expand(h, h.asset_id, h.quantity, value, [h.asset_id], 0);
  }

  function expand(h, assetId, qty, value, path, depth) {
    const outs = (claimsFrom.get(assetId) || []).sort((a, b) => cmpStr(a.id, b.id));
    const taken = outs.filter(follow);
    // A holding of an identity that has value claims but none followable stays
    // direct in the direct view, and is unresolved in the others when a
    // disputed or masked claim exists for it.
    const blocked = outs.filter((c) => c.state === "disputed" || c.state === "masked");
    if (view === "direct" || (!taken.length && !blocked.length) ) {
      legs.push(leg(h, assetId, qty, value, path, "direct" === view || !outs.length ? "held" : "terminal"));
      return;
    }
    if (!taken.length) {
      unresolved.push({ holding: h.id, at: assetId, value, reason: blocked.map((c) => `${c.id}:${c.state}`).join(","), path });
      return;
    }
    // Without a stated share, a disputed or masked claim beside a followed one leaves the split unknown.
    // A followed claim to the same target covers it.
    const open = blocked.filter((c) => !taken.some((x) => x.to === c.to));
    if (taken.some((c) => c.share == null) && open.length) {
      unresolved.push({ holding: h.id, at: assetId, value, reason: `share_not_stated:${open.map((c) => `${c.id}:${c.state}`).join(",")}`, path });
      return;
    }
    // Nobody stated what one unit converts to: that is not one to one.
    const unrated = taken.filter((c) => c.rate == null);
    if (unrated.length) {
      unresolved.push({ holding: h.id, at: assetId, value, reason: `rate_not_stated:${unrated.map((c) => c.id).join(",")}`, path });
      return;
    }
    if (depth > MAX_DEPTH) {
      unresolved.push({ holding: h.id, at: assetId, value, reason: "depth_limit", path });
      return;
    }
    // Each followed claim takes a share of the holding's quantity: the claims
    // out of one identity split it by their `share` (default 1 for a single claim).
    let shareSum = "0";
    for (const c of taken) {
      const share = c.share ?? (taken.length === 1 ? "1" : null);
      if (share == null) throw new RangeError(`claims out of ${assetId} need explicit shares`);
      shareSum = D.add(shareSum, share);
      const inQty = D.mul(qty, share);
      const inValue = D.mul(value, share);
      // Conversion at the common state: out = in × rate − fee, rounded down to
      // the claim's decimals; the rounding residual is kept, never lost.
      const gross = D.mul(inQty, c.rate);
      const fee = c.fee_rate ? D.mul(gross, c.fee_rate) : "0";
      const net = D.sub(gross, fee);
      const outQty = c.decimals == null ? net : floorTo(net, c.decimals);
      const residualQty = D.sub(net, outQty);
      const targetUnit = unitValueOf(rev, c.to, assetId, c.rate, h);
      const outValue = D.mul(D.mul(outQty, targetUnit), h.kind === "debt" ? "-1" : "1");
      const feeValue = D.mul(D.mul(fee, targetUnit), h.kind === "debt" ? "-1" : "1");
      const residualValue = D.mul(D.mul(residualQty, targetUnit), h.kind === "debt" ? "-1" : "1");
      // Whatever the conversion does not explain stays as an explicit residual.
      const explained = D.add(D.add(outValue, feeValue), residualValue);
      const gap = D.sub(inValue, explained);
      conversions.push({ claim: c.id, holding: h.id, in_qty: inQty, gross, fee, out_qty: outQty, rounding_residual_qty: residualQty,
        in_value: inValue, out_value: outValue, fee_value: feeValue, rounding_residual_value: residualValue, unexplained_value: gap });
      if (!D.isZero(feeValue)) legs.push({ ...leg(h, c.to, fee, feeValue, [...path, c.to], "fee"), claim: c.id });
      if (!D.isZero(residualValue)) legs.push({ ...leg(h, c.to, residualQty, residualValue, [...path, c.to], "rounding_residual"), claim: c.id });
      // A mapping that pays out more than went in creates value: that is a
      // duplicated principal, and it blocks the mapping (never netted away).
      if (!D.isZero(gap) && (D.cmp(gap, "0") < 0) !== (D.cmp(inValue, "0") < 0)) created.push({ claim: c.id, holding: h.id, value: abs(gap) });
      else if (!D.isZero(gap)) unresolved.push({ holding: h.id, at: assetId, value: gap, reason: `${c.id}:unexplained_at_common_state`, path: [...path, c.to] });
      expand(h, c.to, outQty, outValue, [...path, c.to], depth + 1);
    }
    if (D.cmp(shareSum, "1") > 0) throw new RangeError(`shares out of ${assetId} sum to more than 1`);
    if (D.cmp(shareSum, "1") < 0) {
      const rest = D.sub(value, D.mul(value, shareSum));
      unresolved.push({ holding: h.id, at: assetId, value: rest, reason: "share_not_followed", path });
    }
  }

  // Finite facilities: requests are filled pro rata up to capacity, never beyond.
  const facilities = (rev.facilities || []).map((f) => {
    const asked = D.sum(f.requests.map((r) => r.quantity));
    const full = D.cmp(asked, f.capacity) <= 0;
    // Pro rata, rounded toward zero at 12 places, so the sum never exceeds capacity.
    const alloc = f.requests.map((r) => ({ holding: r.holding, requested: r.quantity,
      allocated: full ? r.quantity : floorTo(D.div(D.mul(r.quantity, f.capacity), asked, 18), 12) }));
    const allocated = D.sum(alloc.map((a) => a.allocated));
    return { id: f.id, capacity: f.capacity, requested: asked, allocated, shortfall: D.sub(asked, allocated), requests: alloc };
  });

  // Dependencies: a dependency's exposure is the value of every leg whose path
  // passes through an asset it serves (a vault administrator still matters
  // after the share is looked through). The same value can appear under
  // several dependencies; that never changes net assets.
  const legValueByAsset = new Map();
  for (const l of legs) legValueByAsset.set(l.asset_id, D.add(legValueByAsset.get(l.asset_id) || "0", l.value));
  const custodyOnly = [];
  const dependencies = [
    ...(rev.dependencies || []).map((d) => ({ id: d.id, kind: d.kind, of: [...d.of].sort() })),
    ...rev.claims.filter((c) => DEPENDENCY_KINDS.includes(c.kind)).map((c) => ({ id: c.id, kind: c.kind, of: [c.from] })),
  ].sort((a, b) => cmpStr(a.id, b.id)).map((d) => {
    const exposure = D.sum(legs.filter((l) => l.path.some((x) => d.of.includes(x))).map((l) => l.value));
    if (d.kind === "custody") custodyOnly.push(d.id);
    return { ...d, exposure };
  });

  const held = D.sum(rev.holdings.map((h) => D.mul(D.mul(h.quantity, h.unit_value), h.kind === "debt" ? "-1" : "1")));
  const legTotal = D.sum(legs.map((l) => l.value));
  const unresolvedTotal = D.sum(unresolved.map((u) => u.value));
  const conservation = {
    held, legs: legTotal, unresolved: unresolvedTotal,
    // Exactly: held = legs + unresolved. Fees and rounding residuals are legs.
    ok: D.cmp(held, D.add(legTotal, unresolvedTotal)) === 0 && created.length === 0,
  };
  conservation.difference = D.sub(held, D.add(legTotal, unresolvedTotal));
  conservation.created_value = D.sum(created.map((c) => c.value));
  conservation.created = created;
  const conversionsOk = conversions.every((c) => D.cmp(c.in_value, D.add(D.add(D.add(c.out_value, c.fee_value), c.rounding_residual_value), c.unexplained_value)) === 0);


  const sortedLegs = legs.sort((a, b) => cmpStr(`${a.holding}|${a.asset_id}|${a.role}|${a.path.join(">")}`, `${b.holding}|${b.asset_id}|${b.role}|${b.path.join(">")}`));
  const net_assets = view === "unresolved" ? unresolvedTotal : D.add(legTotal, unresolvedTotal);
  const result = {
    contract_version: GRAPH_CONTRACT_VERSION,
    revision_id: rev.revision_id, view, scenario: view === "scenario" ? scenario : null,
    legs: view === "unresolved" ? [] : sortedLegs,
    unresolved: unresolved.sort((a, b) => cmpStr(`${a.holding}|${a.reason}`, `${b.holding}|${b.reason}`)),
    conversions, facilities, dependencies,
    totals: { held, net_assets, legs: legTotal, unresolved: unresolvedTotal,
      by_asset: Object.fromEntries([...legValueByAsset.entries()].sort((a, b) => cmpStr(a[0], b[0]))) },
    custody_only: custodyOnly,
    conservation: { ...conservation, conversions_ok: conversionsOk },
    review: { status: rev.review.status, reviewers: [...(rev.review.reviewers || [])] },
  };
  result.usable = conservation.ok && conversionsOk;
  if (!result.usable) result.blocked_reason = !conservation.ok ? "conservation_failed" : "conversion_does_not_reconcile";
  return result;
}

function leg(h, assetId, qty, value, path, role) {
  return { holding: h.id, holder: h.holder, asset_id: assetId, quantity: qty, value, role, path: [...path], debt: h.kind === "debt" };
}

/** Unit value of the target identity: from a holding of it at the same state, else from the claim (value-preserving). */
function unitValueOf(rev, assetId, fromAsset, rate, h) {
  const direct = rev.unit_values?.[assetId];
  if (direct != null) return direct;
  // No stated unit value: one unit of the target is worth (unit value of the source) / rate.
  const src = rev.unit_values?.[fromAsset] ?? (fromAsset === h.asset_id ? h.unit_value : null);
  if (src == null) throw new RangeError(`no unit value for ${assetId} at the common state`);
  return D.isZero(rate) ? "0" : D.div(src, rate, 18);
}

/* ---------- comparison ---------- */

/**
 * Compare views over one revision against expected answers.
 * expected: { by_asset: {asset_id: value}, net_assets, dependencies: [id…], alert: { asset_id, threshold_share } }
 * Returns per view: exposure-weighted error, duplicate claims, missed
 * dependencies and whether the alert decision reverses. A view that fails
 * conservation is reported as blocked and is not scored.
 */
export function compareViews(rev, expected, { scenario = null } = {}) {
  const views = ["direct", "verified", ...(scenario ? ["scenario"] : [])];
  const reference = decide(expected.by_asset, expected.net_assets, expected.alert);
  return views.map((view) => {
    const r = evaluate(rev, view, { scenario });
    if (!r.usable) return { view, usable: false, blocked_reason: r.blocked_reason || "invalid_revision",
      duplicate_value: r.conservation ? r.conservation.created_value : null, problems: r.problems || [] };
    const keys = [...new Set([...Object.keys(expected.by_asset), ...Object.keys(r.totals.by_asset)])].sort();
    let absErr = "0", gross = "0";
    for (const k of keys) {
      const want = expected.by_asset[k] || "0", got = r.totals.by_asset[k] || "0";
      absErr = D.add(absErr, abs(D.sub(got, want)));
      gross = D.add(gross, abs(want));
    }
    // Duplicate claims: a holder's principal counted more than once shows up as
    // positive legs that exceed what was held.
    const positive = D.sum(r.legs.filter((l) => !l.debt).map((l) => l.value));
    const heldPositive = D.sum(rev.holdings.filter((h) => h.kind !== "debt").map((h) => D.mul(h.quantity, h.unit_value)));
    const duplicate_value = D.cmp(positive, heldPositive) > 0 ? D.sub(positive, heldPositive) : "0";
    const found = new Set(r.dependencies.filter((d) => !D.isZero(d.exposure)).map((d) => d.id));
    const missed = (expected.dependencies || []).filter((id) => !found.has(id)).sort();
    const decision = decide(r.totals.by_asset, r.totals.net_assets, expected.alert);
    return {
      view, usable: true,
      exposure_weighted_error: D.isZero(gross) ? "0" : D.div(absErr, gross, 6),
      absolute_error: absErr,
      duplicate_value,
      missed_dependencies: missed,
      unresolved_value: r.totals.unresolved,
      alert: decision, alert_reversed: decision !== reference,
    };
  });
}

function decide(byAsset, netAssets, alert) {
  if (!alert) return null;
  if (D.isZero(netAssets || "0")) return "no_assets";
  const share = D.div(byAsset[alert.asset_id] || "0", netAssets, 6);
  return D.cmp(share, alert.threshold_share) > 0 ? "alert" : "no_alert";
}

/**
 * Two reviewers' mappings of the same identities. Differences are kept as data:
 * nothing is averaged and nothing is resolved here.
 * mapping: { reviewer, claims: [{ from, to, kind, rate?, share?, state }], unresolved: [{ at, value }] }
 */
export function compareMappings(a, b) {
  const key = (c) => `${c.from}>${c.to}:${c.kind}`;
  const A = new Map(a.claims.map((c) => [key(c), c])), B = new Map(b.claims.map((c) => [key(c), c]));
  const disagreements = [];
  for (const k of [...new Set([...A.keys(), ...B.keys()])].sort()) {
    const x = A.get(k), y = B.get(k);
    if (!x || !y) { disagreements.push({ link: k, kind: "only_one_reviewer", [a.reviewer]: x || null, [b.reviewer]: y || null }); continue; }
    for (const f of ["rate", "share", "state", "fee_rate"]) {
      if ((x[f] ?? null) !== (y[f] ?? null)) disagreements.push({ link: k, kind: `differs_${f}`, [a.reviewer]: x[f] ?? null, [b.reviewer]: y[f] ?? null });
    }
  }
  const ua = D.sum((a.unresolved || []).map((u) => u.value)), ub = D.sum((b.unresolved || []).map((u) => u.value));
  return { reviewers: [a.reviewer, b.reviewer], disagreements, unresolved: { [a.reviewer]: ua, [b.reviewer]: ub }, agree: disagreements.length === 0 && ua === ub };
}

/* ---------- helpers ---------- */

export function graphHash(x) { return "sha256:" + hex(sha256(new TextEncoder().encode(canonicalJson(x)))); }

function floorTo(a, scale) {
  // Round toward zero to `scale` places (a conversion never pays out more than it owes).
  const [i, f = ""] = a.replace(/^-/, "").split(".");
  const neg = a.startsWith("-");
  if (f.length <= scale) return a;
  const cut = scale ? `${i}.${f.slice(0, scale)}` : i;
  const n = D.normalize(cut);
  return neg && !D.isZero(n) ? "-" + n : n;
}
function abs(a) { return a.startsWith("-") ? a.slice(1) : a; }
function isIso(s) { return typeof s === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(s) && Number.isFinite(Date.parse(s)); }
function cmpStr(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function findCycle(out) {
  const state = new Map();
  const visit = (n, stack) => {
    if (state.get(n) === 1) return [...stack.slice(stack.indexOf(n)), n];
    if (state.get(n) === 2) return null;
    state.set(n, 1);
    for (const m of out.get(n) || []) { const c = visit(m, [...stack, n]); if (c) return c; }
    state.set(n, 2);
    return null;
  };
  for (const n of [...out.keys()].sort()) { const c = visit(n, []); if (c) return c; }
  return null;
}
function canonicalJson(v) {
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
  return JSON.stringify(v);
}
function hex(b) { return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""); }
