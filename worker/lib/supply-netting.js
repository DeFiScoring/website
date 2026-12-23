// worker/lib/supply-netting.js
// ----------------------------------------------------------------------------
// Double-count prevention for capitalization (issue #164). The rules are in
// docs/methodology/capitalization-double-counting.md, with the version
// NETTING_RULES_VERSION.
//
// This is a pure kernel: it reads no tables and makes no network calls. Its
// inputs are plain objects shaped like the rows of the #150 registry
// (`registry_deployments`, `registry_relationships`) and like the #160 supply
// observations, so the same function runs against fixtures, a replay set or
// live reads.
//
// Quantities are exact base-unit integer strings with their decimals. They
// are BigInt inside the kernel, and caps are computed only through #163's
// cap-math. A JavaScript number given for a quantity throws.
//
// Taxonomy (registry edge kind → representation):
//   (a deployment with no bridged_from edge)   → native issuance leg (counted)
//   bridged_from  dep → dep|ast                → bridged leg (excluded; escrow
//                                                reconciled)
//   wraps         ast → ast                    → wrapped representation
//   receipt_of    ast → ast                    → reserve-backed receipt
//   bridged_from  ast → ast                    → separately registered
//                                                bridged asset
//   underlying_of ast → ast                    → reverse of wraps (for cycles)
// Netting never happens without an evidence locator on the edge. A missing
// locator, a disputed edge or an untyped hint gives `backing-unknown`.
// ----------------------------------------------------------------------------

import { circulatingCapUsd, sumCaps, CAP_STATUS, CAP_MATH_VERSION } from './cap-math.js';

export const NETTING_RULES_VERSION = '1.1.0';

export const NETTING_STATUS = Object.freeze({
  netted: 'netted',
  noRepresentations: 'no-representations',
  unreconciled: 'unreconciled',
  backingUnknown: 'backing-unknown',
  cycleDetected: 'cycle-detected',
  partial: 'partial',
});

/** A row in one of these states publishes no counted supply and no cap. */
export const WITHHELD_STATUSES = Object.freeze([
  NETTING_STATUS.backingUnknown, NETTING_STATUS.cycleDetected, NETTING_STATUS.partial, NETTING_STATUS.unreconciled,
]);

/**
 * Policy for `unreconciled` (rules 1.1.0): withhold. An escrow that does not
 * match the minted bridged supply means the asset's supply story is not
 * established, so the row publishes no counted supply and no cap; the
 * residual stays visible. This matches #165's FLAG_REASONS, where an
 * `unreconciled` flag withholds the row as `unreconciled-representation`.
 * (Rules 1.0.0 flagged the row and kept its cap.)
 */
export const UNRECONCILED_POLICY = 'withhold';

export const REPRESENTATION = Object.freeze({
  wraps: 'wrapped',
  receipt_of: 'reserve-backed-receipt',
  bridged_from: 'bridged',
});

// Edge kinds that state "from is a representation of to". underlying_of
// points the other way and is reversed before cycle detection.
const REPRESENTATION_EDGES = new Set(['wraps', 'receipt_of', 'bridged_from']);

export const REASONS = Object.freeze({
  bridgedLeg: 'bridged-representation-of-escrowed-supply',
  withdrawn: 'deployment-withdrawn',
  noEvidence: 'relationship-without-evidence',
  disputed: 'relationship-disputed',
  unmapped: 'representation-unmapped',
  canonicalMissing: 'canonical-not-in-universe',
  bridgeTarget: 'bridge-target-not-a-leg-of-this-asset',
  supplyMissing: 'leg-supply-unavailable',
  conflicting: 'conflicting-supply-observations',
  escrowMissing: 'escrow-unobserved',
  residual: 'escrow-and-minted-do-not-reconcile',
  cycle: 'relationship-cycle',
  representation: 'counted-once-via-underlying',
  underlyingNotCounted: 'underlying-not-counted',
  excludedByPolicy: 'excluded-by-inclusion-policy',
  noPrice: 'no-price-observation',
  duplicateUnresolved: 'duplicate representation unresolved',
});

const INT_RE = /^(0|[1-9][0-9]*)$/;

// ---- exact quantity helpers -------------------------------------------------

function qty(base, decimals, where) {
  if (typeof base === 'number' || typeof base === 'bigint') {
    throw new TypeError(`${where}: quantity must be a base-unit integer string, not a ${typeof base}`);
  }
  if (typeof base !== 'string' || !INT_RE.test(base)) return null;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  return { int: BigInt(base), scale: decimals };
}

const up = (q, scale) => q.int * 10n ** BigInt(scale - q.scale);

function addQ(a, b) {
  const s = a.scale > b.scale ? a.scale : b.scale;
  return { int: up(a, s) + up(b, s), scale: s };
}
function subQ(a, b) {
  const s = a.scale > b.scale ? a.scale : b.scale;
  return { int: up(a, s) - up(b, s), scale: s };
}
function absQ(a) { return { int: a.int < 0n ? -a.int : a.int, scale: a.scale }; }
function cmpQ(a, b) {
  const s = a.scale > b.scale ? a.scale : b.scale;
  const x = up(a, s), y = up(b, s);
  return x < y ? -1 : x > y ? 1 : 0;
}
const out = (q) => (q ? { base: q.int.toString(), decimals: q.scale } : null);
const ZERO = { int: 0n, scale: 0 };

const hasEvidence = (e) => typeof e.evidence_locator === 'string' && e.evidence_locator.trim() !== '';

// ---- edges and observations -------------------------------------------------

function liveAt(row, asOf) {
  if (asOf == null) return true;
  if (row.valid_from != null && row.valid_from > asOf) return false;
  if (row.valid_to != null && row.valid_to <= asOf) return false;
  return true;
}

/**
 * Edges in effect. With `asOf`, an edge applies when its valid-time window
 * contains `asOf`, so a replay sees an edge that was closed later. With no
 * `asOf`, closed edges are history and only `current`/`disputed` apply.
 */
function activeEdges(relationships, asOf) {
  if (!Array.isArray(relationships)) throw new TypeError('relationships must be an array');
  return relationships.filter((e) => e && (asOf == null ? e.state !== 'closed' : liveAt(e, asOf)));
}

/**
 * Latest observation per (subject, measure) at or before `asOf`. Two
 * observations at the same instant with different values are a conflict, and
 * the leg is then treated as unavailable rather than guessed.
 */
function pickObservation(observations, subjectId, measure, asOf) {
  let best = null, conflict = false;
  for (const o of observations) {
    if (!o || o.subject_id !== subjectId || (o.measure || 'circulating') !== measure) continue;
    if (asOf != null && o.observed_at != null && o.observed_at > asOf) continue;
    if (!best || o.observed_at > best.observed_at) { best = o; conflict = false; }
    else if (o.observed_at === best.observed_at && (o.base !== best.base || o.status !== best.status)) conflict = true;
  }
  if (conflict) return { conflict: true };
  return best;
}

function readObservation(obs, where) {
  if (!obs) return { q: null, reason: REASONS.supplyMissing };
  if (obs.conflict) return { q: null, reason: REASONS.conflicting };
  if (obs.status && obs.status !== 'observed') return { q: null, reason: REASONS.supplyMissing };
  const q = qty(obs.base, obs.decimals, where);
  if (!q) return { q: null, reason: REASONS.supplyMissing };
  return { q, observedAt: obs.observed_at ?? null };
}

// ---- cycles -------------------------------------------------------------------

/**
 * Representation edges as a directed graph, lifted from deployments to their
 * assets when `depToAsset` is given. Returns the sorted node ids that lie on a
 * cycle (Tarjan's strongly connected components: any component with more than
 * one node, or a node with a self-edge).
 */
export function detectCycles(relationships, depToAsset = new Map(), asOf) {
  const lift = (id) => depToAsset.get(id) || id;
  const adj = new Map();
  const add = (a, b) => {
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a).add(b);
  };
  const selfLoops = new Set();
  for (const e of activeEdges(relationships, asOf)) {
    let from, to;
    if (REPRESENTATION_EDGES.has(e.kind)) { from = lift(e.from_id); to = lift(e.to_id); }
    else if (e.kind === 'underlying_of') { from = lift(e.to_id); to = lift(e.from_id); }
    else continue;
    // A deployment bridged from another deployment of the same asset lifts to
    // a self-edge. That is a bridge, not a loop, so it is skipped unless the
    // edge was already a self-edge at deployment level.
    if (from === to) { if (e.from_id === e.to_id) selfLoops.add(from); continue; }
    add(from, to);
  }
  let index = 0;
  const idx = new Map(), low = new Map(), onStack = new Set(), stack = [], cyc = new Set(selfLoops);
  const nodes = [...adj.keys()].sort();
  function strong(v) {
    idx.set(v, index); low.set(v, index); index++;
    stack.push(v); onStack.add(v);
    for (const w of [...adj.get(v)].sort()) {
      if (!idx.has(w)) { strong(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      let w;
      do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1) comp.forEach((c) => cyc.add(c));
    }
  }
  for (const v of nodes) if (!idx.has(v)) strong(v);
  return [...cyc].sort();
}

// ---- per asset ------------------------------------------------------------------

/**
 * Counted (netted) circulating supply of one economic asset.
 *
 *   asset: { id, deployments: [{ id, decimals, status? }], representationHint?,
 *            exclusion?: { reason } }
 *   relationships: registry_relationships-shaped rows
 *   supplyObservations: [{ subject_id, measure: 'circulating'|'escrow',
 *                          base, decimals, observed_at, status }]
 *   opts: { asOf?, tolerance?: { base, decimals }, knownAssets?: Set,
 *           cycleNodes?: Set }
 *
 * Returns { assetId, rulesVersion, status, reasons, counted, legs, excluded,
 * residuals, representation, inUniverseTotal }. `counted` is null whenever the
 * status is a withheld one. A partial supply is never published as if it were
 * the whole supply.
 */
export function nettedSupply(asset, relationships, supplyObservations, opts = {}) {
  if (!asset || typeof asset.id !== 'string') throw new TypeError('asset.id is required');
  if (!Array.isArray(supplyObservations)) throw new TypeError('supplyObservations must be an array');
  const { asOf } = opts;
  const tol = opts.tolerance ? qty(opts.tolerance.base, opts.tolerance.decimals, 'tolerance') : ZERO;
  if (!tol) throw new TypeError('tolerance must be { base, decimals } in base units');
  const edges = activeEdges(relationships, asOf);
  const deployments = [...(asset.deployments || [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const depIds = new Set(deployments.map((d) => d.id));

  const reasons = new Set();
  const legs = [], residuals = [];
  let withheld = false, partial = false, unreconciled = false, anyExcluded = false;

  for (const dep of deployments) {
    const bridge = edges.filter((e) => e.kind === 'bridged_from' && e.from_id === dep.id);
    const supplyRead = readObservation(pickObservation(supplyObservations, dep.id, 'circulating', asOf), dep.id);
    const leg = {
      deploymentId: dep.id,
      leg: bridge.length ? 'bridged' : 'native',
      counted: false,
      supply: out(supplyRead.q),
      observedAt: supplyRead.observedAt ?? null,
      reason: null,
      evidence: null,
    };

    if (dep.status === 'withdrawn') {
      leg.reason = REASONS.withdrawn; anyExcluded = true;
      legs.push(leg); continue;
    }

    if (bridge.length) {
      const e = bridge[0];
      if (bridge.length > 1) { leg.reason = REASONS.duplicateUnresolved; withheld = true; reasons.add(REASONS.duplicateUnresolved); }
      else if (e.state === 'disputed') { leg.reason = REASONS.disputed; withheld = true; reasons.add(REASONS.disputed); }
      else if (!hasEvidence(e)) { leg.reason = REASONS.noEvidence; withheld = true; reasons.add(REASONS.noEvidence); }
      else if (!(depIds.has(e.to_id) || e.to_id === asset.id)) { leg.reason = REASONS.bridgeTarget; withheld = true; reasons.add(REASONS.bridgeTarget); }
      else {
        leg.reason = REASONS.bridgedLeg; leg.evidence = e.evidence_locator; leg.backedBy = e.to_id; anyExcluded = true;
        // Reconcile minted bridged supply against the escrow that backs it.
        const esc = readObservation(pickObservation(supplyObservations, dep.id, 'escrow', asOf), dep.id);
        if (!supplyRead.q || !esc.q) {
          unreconciled = true; reasons.add(REASONS.escrowMissing);
          residuals.push({ deploymentId: dep.id, minted: out(supplyRead.q), escrow: out(esc.q), residual: null, tolerance: out(tol), reason: supplyRead.q ? REASONS.escrowMissing : REASONS.supplyMissing });
        } else {
          const r = subQ(supplyRead.q, esc.q);
          const off = cmpQ(absQ(r), tol) > 0;
          residuals.push({ deploymentId: dep.id, minted: out(supplyRead.q), escrow: out(esc.q), residual: r.int < 0n ? { base: r.int.toString(), decimals: r.scale } : out(r), tolerance: out(tol), reconciled: !off });
          if (off) { unreconciled = true; reasons.add(REASONS.residual); }
        }
      }
      legs.push(leg); continue;
    }

    // Native issuance leg: always counted, so its supply must be known.
    leg.counted = true;
    if (!supplyRead.q) { partial = true; leg.reason = supplyRead.reason; reasons.add(supplyRead.reason); }
    legs.push(leg);
  }

  // Asset-level representation of another asset.
  let representation = null;
  const repEdges = edges.filter((e) => e.from_id === asset.id && REPRESENTATION_EDGES.has(e.kind));
  if (repEdges.length > 1) { withheld = true; reasons.add(REASONS.duplicateUnresolved); }
  else if (repEdges.length === 1) {
    const e = repEdges[0];
    representation = { kind: REPRESENTATION[e.kind], of: e.to_id, ratio: e.ratio ?? null, evidence: hasEvidence(e) ? e.evidence_locator : null };
    if (e.state === 'disputed') { withheld = true; reasons.add(REASONS.disputed); }
    else if (!hasEvidence(e)) { withheld = true; reasons.add(REASONS.noEvidence); }
    else if (opts.knownAssets && !opts.knownAssets.has(e.to_id)) { withheld = true; reasons.add(REASONS.canonicalMissing); }
    else reasons.add(REASONS.representation);
  } else if (asset.representationHint) {
    // An untyped hint (e.g. an `underlying` ticker string) without a typed
    // edge: the duplicate cannot be resolved, so nothing is netted by guess.
    withheld = true; reasons.add(REASONS.unmapped);
    representation = { kind: 'unmapped', hint: String(asset.representationHint), of: null, ratio: null, evidence: null };
  }

  const onCycle = opts.cycleNodes && (opts.cycleNodes.has(asset.id) || deployments.some((d) => opts.cycleNodes.has(d.id)));
  if (onCycle) reasons.add(REASONS.cycle);

  let status;
  if (onCycle) status = NETTING_STATUS.cycleDetected;
  else if (withheld) status = NETTING_STATUS.backingUnknown;
  else if (partial) status = NETTING_STATUS.partial;
  else if (unreconciled) status = NETTING_STATUS.unreconciled;
  else if (anyExcluded || representation) status = NETTING_STATUS.netted;
  else status = NETTING_STATUS.noRepresentations;

  let counted = null;
  if (!WITHHELD_STATUSES.includes(status)) {
    const countedLegs = legs.filter((l) => l.counted);
    counted = countedLegs.length
      ? out(countedLegs.reduce((acc, l) => addQ(acc, { int: BigInt(l.supply.base), scale: l.supply.decimals }), ZERO))
      : null;
    if (!countedLegs.length) { status = NETTING_STATUS.partial; reasons.add(REASONS.supplyMissing); }
  }

  const exclusion = asset.exclusion && asset.exclusion.reason ? asset.exclusion.reason : null;
  return {
    assetId: asset.id,
    rulesVersion: NETTING_RULES_VERSION,
    status,
    reasons: [...reasons].sort(),
    counted,
    legs,
    // An excluded duplicate names the canonical leg or asset that already
    // counts its supply, and the evidence for that relationship (#164).
    excluded: legs.filter((l) => !l.counted).map((l) => ({ deploymentId: l.deploymentId, leg: l.leg, supply: l.supply, reason: l.reason,
      ...(l.backedBy ? { backed_by: l.backedBy, evidence: l.evidence } : {}) })),
    residuals,
    representation,
    exclusion,
    inUniverseTotal: !exclusion && !WITHHELD_STATUSES.includes(status) && !representation,
  };
}

// ---- universe -------------------------------------------------------------------

/**
 * Nets a whole universe and totals it exactly.
 *
 *   assets: as for nettedSupply
 *   prices: { [assetId]: { price: { amount, currency }, fx? } }
 *
 * Returns { rulesVersion, capMathVersion, rows, total, naiveTotal,
 * notInTotal }. `total` counts each economic asset once: a representation is
 * counted via its underlying, a bridged leg via its escrow, and withheld,
 * excluded or unpriced rows are left out. Every row left out is listed in
 * `notInTotal` with its reason, so nothing is dropped silently. A
 * representation whose canonical asset is itself out of the total was not
 * counted anywhere, and is listed as `underlying-not-counted`. `naiveTotal`
 * adds every observed leg of every priced, policy-included row with no netting.
 * It exists only so tests can show the size of the double count.
 */
export function nettedUniverse(assets, relationships, supplyObservations, prices = {}, opts = {}) {
  if (!Array.isArray(assets)) throw new TypeError('assets must be an array');
  const sorted = [...assets].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const depToAsset = new Map();
  for (const a of sorted) for (const d of a.deployments || []) depToAsset.set(d.id, a.id);
  const cycleNodes = new Set(detectCycles(relationships, depToAsset, opts.asOf));
  const knownAssets = new Set(sorted.map((a) => a.id));

  const rows = [], inTotal = [], naive = [], notInTotal = [];
  for (const a of sorted) {
    const row = nettedSupply(a, relationships, supplyObservations, { ...opts, cycleNodes, knownAssets });
    const p = prices[a.id];
    row.cap = null;
    if (row.counted && p) row.cap = circulatingCapUsd(row.counted, p.price, p.fx);
    rows.push(row);

    if (row.inUniverseTotal && row.cap && row.cap.status === CAP_STATUS.computed) inTotal.push(row.cap);
    else if (row.inUniverseTotal && row.cap && row.cap.status === CAP_STATUS.observedZero) inTotal.push(row.cap);
    else {
      const reason = row.exclusion ? REASONS.excludedByPolicy
        : WITHHELD_STATUSES.includes(row.status) ? row.status
        : row.representation ? REASONS.representation
        : !p ? REASONS.noPrice
        : row.cap ? row.cap.status : REASONS.supplyMissing;
      // A representation names the canonical subject it is counted through (#164).
      notInTotal.push(reason === REASONS.representation && row.representation?.of
        ? { assetId: a.id, reason, counted_via: row.representation.of } : { assetId: a.id, reason });
    }

    // Naive: every observed leg (native and bridged) at the row's price.
    if (!row.exclusion && p) {
      for (const l of row.legs) {
        if (!l.supply || l.reason === REASONS.withdrawn) continue;
        const c = circulatingCapUsd(l.supply, p.price, p.fx);
        if (c.status === CAP_STATUS.computed || c.status === CAP_STATUS.observedZero) naive.push(c);
      }
    }
  }
  // "Counted via" is true only when the canonical asset at the end of the
  // chain is in the total. A chain cannot loop here: cycles are withheld.
  const byId = new Map(rows.map((r) => [r.assetId, r]));
  const uncounted = new Set(notInTotal.map((n) => n.assetId));
  for (const n of notInTotal) {
    if (n.reason !== REASONS.representation) continue;
    let root = n.assetId;
    for (let hops = rows.length; hops > 0 && byId.get(root)?.representation?.of; hops--) root = byId.get(root).representation.of;
    if (byId.has(root) && !uncounted.has(root)) continue;
    n.reason = REASONS.underlyingNotCounted;
    n.underlying = n.counted_via;
    delete n.counted_via;
  }
  return {
    rulesVersion: NETTING_RULES_VERSION,
    capMathVersion: CAP_MATH_VERSION,
    rows,
    total: sumCaps(inTotal),
    naiveTotal: sumCaps(naive),
    notInTotal,
  };
}
