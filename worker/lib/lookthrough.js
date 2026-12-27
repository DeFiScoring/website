// worker/lib/lookthrough.js
// ----------------------------------------------------------------------------
// Portfolio position status, look-through and concentration (#229 / #230).
// Pure and deterministic: no D1, KV, fetch or clock. Contract:
// docs/data-contracts/lookthrough.md.
//
//   normalizePosition(row)              → typed position (#229 statuses)
//   dedupePositions(positions)          → { kept, duplicates }
//   lookThrough(positions, graph, opts) → { legs, nodes, edges, guards, totals, inputs, lookthrough_id }
//   concentration(result, by, graph)    → { by, rows, denominator, index }
//
// Value is conserved exactly: every valued position's value ends up in legs
// that sum to it, whether they resolve to an underlying or stay opaque.
// Nothing is dropped and nothing is counted twice.
//
// Privacy: outputs carry canonical ids, position ids and source ids only.
// raw_ref, holder_ref and label are read for status and dedupe and are never
// copied into a result.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";
import * as D from "./decimal.js";

export const LOOKTHROUGH_CONTRACT_VERSION = "1.0.0";
export const DEFAULT_MAX_DEPTH = 4;
const SHARE_SCALE = 12;

export const POSITION_STATUS = Object.freeze({
  OBSERVED: "observed",
  OBSERVED_ZERO: "observed_zero",
  UNPRICED: "unpriced",
  UNKNOWN_ASSET: "unknown_asset",
  UNAVAILABLE: "unavailable",
  STALE: "stale",
});
const VALUED = new Set([POSITION_STATUS.OBSERVED, POSITION_STATUS.OBSERVED_ZERO, POSITION_STATUS.STALE]);

export const RELATIONS = Object.freeze(["wraps", "receipt_for", "bridged_from", "lp_of"]);
export const DIMENSIONS = Object.freeze(["underlying", "issuer", "bridge", "custodian", "chain", "class"]);

const ID_RE = /^(ast|dep|col|ent|prt)_[0-9a-hjkmnp-tv-z]{1,26}$/;

/* ---------- positions (#229) ---------- */

/**
 * Normalise one imported row into a typed position. Throws TypeError on a
 * row that must not be imported (bad id, negative or non-decimal quantity);
 * the import handler turns that into `400 invalid_row`.
 *
 * row: { position_id, source_id, holder_ref?, chain?, asset_id|null, raw_ref?,
 *        quantity, value|null, price_as_of?, read: "ok"|"failed", stale?: bool,
 *        oracle_feeds?, lending? }
 */
export function normalizePosition(row) {
  if (!row || typeof row.position_id !== "string" || !row.position_id) throw new TypeError("position_id required");
  if (typeof row.source_id !== "string" || !row.source_id) throw new TypeError("source_id required");
  if (row.asset_id != null && !ID_RE.test(row.asset_id)) throw new TypeError("asset_id must be a canonical id");
  if (row.value != null && !D.isDecimal(row.value)) throw new TypeError("value must be a decimal string");
  if (row.read === "failed") {
    // A failed read is unavailable: never a zero position, never a value.
    return base(row, POSITION_STATUS.UNAVAILABLE, null, null);
  }
  if (!D.isDecimal(row.quantity) || D.cmp(row.quantity, "0") < 0) throw new TypeError("quantity must be a non-negative decimal string");
  if (row.asset_id == null) return base(row, POSITION_STATUS.UNKNOWN_ASSET, row.quantity, null);
  if (D.isZero(row.quantity)) return base(row, POSITION_STATUS.OBSERVED_ZERO, row.quantity, "0");
  if (row.value == null) return base(row, POSITION_STATUS.UNPRICED, row.quantity, null);
  return base(row, row.stale ? POSITION_STATUS.STALE : POSITION_STATUS.OBSERVED, row.quantity, row.value);
}

// An EVM address is one holder whatever its letter case (EIP-55 checksum case
// is a display form). Address sources store it lower-case, so a file or a
// wallet reference naming the same wallet in checksum case must dedupe with it.
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const holderKey = (h) => (h == null ? null : typeof h === "string" && EVM_ADDRESS.test(h) ? h.toLowerCase() : h);

function base(row, status, quantity, value) {
  const p = {
    position_id: row.position_id, source_id: row.source_id,
    holder_ref: holderKey(row.holder_ref), chain: row.chain ?? null,
    asset_id: row.asset_id ?? null, quantity, value, status,
    price_as_of: value == null ? null : row.price_as_of ?? null,
  };
  if (row.oracle_feeds) p.oracle_feeds = [...row.oracle_feeds];
  if (row.lending) p.lending = { ...row.lending };
  return p;
}

// Which observation of one holding to keep when two sources report it:
// a valued read beats an unpriced one, which beats an unreadable one.
const KEEP_RANK = { observed: 0, stale: 1, observed_zero: 2, unpriced: 3, unknown_asset: 4, unavailable: 5 };

// An account can have two loans on one asset and hold it as well: a loan is never a repeat of a plain
// holding, of another loan from its own source, or of a loan with other figures.
const loanKey = (l) => (l ? canonicalJson(["collateral_value", "debt_value", "liquidation_threshold"].map((k) => (D.isDecimal(l[k]) ? D.add(l[k], "0") : l[k] ?? null))) : "");

/**
 * The same holding seen through two sources (an address source and a wallet
 * reference to the same wallet) is counted once: the key is holder, chain and
 * asset, and for a loan its figures too. The best-status observation is kept
 * (ties: lowest position_id); the rest are reported as duplicates. A failed
 * read never displaces a good one.
 */
export function dedupePositions(positions) {
  const sorted = [...positions].sort((a, b) =>
    (KEEP_RANK[a.status] - KEEP_RANK[b.status]) || cmpStr(a.position_id, b.position_id));
  const seen = new Map();
  const kept = [], duplicates = [];
  for (const p of sorted) {
    if (p.holder_ref == null || p.asset_id == null) { kept.push(p); continue; }
    const k = `${p.holder_ref}|${p.chain}|${p.asset_id}|${loanKey(p.lending)}`, first = seen.get(k);
    if (first && !(p.lending && first.source_id === p.source_id)) duplicates.push({ position_id: p.position_id, source_id: p.source_id, duplicate_of: first.position_id });
    else { if (!first) seen.set(k, p); kept.push(p); }
  }
  kept.sort((a, b) => cmpStr(a.position_id, b.position_id));
  duplicates.sort((a, b) => cmpStr(a.position_id, b.position_id));
  return { kept, duplicates };
}

/* ---------- look-through (#230) ---------- */

/**
 * graph: { [asset_id]: { relation?, to?: [{ asset_id, share, as_of, source, status, bridge_id? }],
 *                        issuer_id?, custodian_id?, class?, label? } }
 * A node with `to` is looked through; shares are decimal strings summing to ≤ 1.
 * An edge whose status is not "observed" is not followed: its share is opaque.
 */
export function lookThrough(positions, graph, { maxDepth = DEFAULT_MAX_DEPTH, inputs = {} } = {}) {
  const typed = positions.map(normalizePosition);
  const { kept, duplicates } = dedupePositions(typed);
  const legs = [];
  const edges = new Map();
  const guards = { max_depth_hit: false, cycles: [] };

  for (const p of kept) {
    const common = { position_id: p.position_id, source_id: p.source_id, chain: p.chain };
    if (p.oracle_feeds) common.oracle_feeds = p.oracle_feeds;
    if (p.lending) common.lending = p.lending;
    if (p.asset_id == null) {
      legs.push({ ...common, path: ["unresolved"], underlying_id: null, direct: true, value: null,
        status: p.status, bridges: [], lineage: [] });
      continue;
    }
    // Unavailable reads carry no value. Lending positions are kept whole (net
    // value, one leg) so their lending fields are never split or repeated.
    if (p.status === POSITION_STATUS.UNAVAILABLE || p.lending) {
      legs.push({ ...common, path: [p.asset_id], underlying_id: p.asset_id, direct: true, value: p.value,
        status: p.status, bridges: [], lineage: [] });
      continue;
    }
    expand(p.asset_id, p.value, [p.asset_id], [], [], p.status, common, graph, maxDepth, legs, edges, guards);
  }

  legs.sort((a, b) => cmpStr(legKey(a), legKey(b)));
  guards.cycles = uniq(guards.cycles.map((c) => c.join(">"))).sort().map((s) => s.split(">"));

  const valuedLegs = legs.filter((l) => l.value != null);
  const totals = {
    valued: D.sum(valuedLegs.map((l) => l.value)),
    opaque: D.sum(valuedLegs.filter((l) => l.status === "opaque").map((l) => l.value)),
    positions_valued: D.sum(kept.filter((p) => VALUED.has(p.status)).map((p) => p.value)),
    unpriced_count: kept.filter((p) => p.status === POSITION_STATUS.UNPRICED).length,
    unknown_count: kept.filter((p) => p.status === POSITION_STATUS.UNKNOWN_ASSET).length,
    unavailable_count: kept.filter((p) => p.status === POSITION_STATUS.UNAVAILABLE).length,
    duplicate_count: duplicates.length,
  };
  const nodeIds = uniq(legs.flatMap((l) => l.path.filter((x) => x !== "unresolved" && x !== "opaque")));
  const nodes = [
    ...kept.map((p) => ({ id: p.position_id, type: "position", asset_id: p.asset_id })),
    ...nodeIds.sort().map((id) => ({ id, type: "asset", asset_id: id, issuer_id: graph[id]?.issuer_id ?? null })),
  ];
  const result = {
    contract_version: LOOKTHROUGH_CONTRACT_VERSION,
    legs,
    nodes,
    edges: [...edges.values()].sort((a, b) => cmpStr(`${a.from}>${a.to}`, `${b.from}>${b.to}`)),
    guards,
    duplicates,
    totals,
    inputs: { registry_version: inputs.registry_version ?? null, price_snapshot_id: inputs.price_snapshot_id ?? null },
    lookthrough_id: null,
  };
  result.lookthrough_id = "lkt_" + hex(sha256(new TextEncoder().encode(canonicalJson({
    legs, edges: result.edges, guards, duplicates, inputs: result.inputs, maxDepth,
  })))).slice(0, 32);
  return result;
}

/** The graph as it was known at `asOfMs`: edges dated later are marked, so lookThrough() leaves their share opaque. */
export function graphKnownBy(graph, asOfMs) {
  const later = [], out = {};
  for (const [id, node] of Object.entries(graph)) {
    if (!Array.isArray(node?.to) || !node.to.some((e) => Date.parse(e.as_of) > asOfMs)) { out[id] = node; continue; }
    out[id] = { ...node, to: node.to.map((e) => {
      if (!(Date.parse(e.as_of) > asOfMs)) return e;
      later.push({ from: id, to: e.asset_id, relationship_as_of: e.as_of });
      return { ...e, status: "not_known_yet" };
    }) };
  }
  later.sort((a, b) => (`${a.from}>${a.to}` < `${b.from}>${b.to}` ? -1 : 1));
  return { graph: out, later };
}

function expand(assetId, value, path, bridges, lineage, status, common, graph, maxDepth, legs, edges, guards) {
  const node = graph[assetId];
  const outs = node?.to;
  const leaf = (v, st, p, extra = {}) => legs.push({
    ...common, path: p, underlying_id: st === "opaque" ? null : p[p.length - 1], direct: p.length === 1,
    value: v, status: st, bridges: [...bridges], lineage: [...lineage], ...extra,
  });
  if (!Array.isArray(outs) || !outs.length) { leaf(value, status, path); return; }

  if (path.length > maxDepth) {
    guards.max_depth_hit = true;
    leaf(value, value == null ? status : "opaque", [...path, "opaque"], { reason: "max_depth" });
    return;
  }

  let followed = "0";
  for (const e of [...outs].sort((a, b) => cmpStr(a.asset_id, b.asset_id))) {
    const edge = { from: assetId, to: e.asset_id, relation: node.relation ?? null, share: e.share,
      as_of: e.as_of ?? null, source: e.source ?? null, status: e.status ?? "observed", bridge_id: e.bridge_id ?? null };
    // Two relations between the same two assets (two bridges, say) are two edges.
    edges.set(canonicalJson(edge), edge);
    if (D.isDecimal(e.share) && D.cmp(e.share, "0") < 0) throw new RangeError(`a share out of ${assetId} is negative`);
    if (edge.status !== "observed" || !D.isDecimal(e.share)) continue;      // opaque remainder below
    if (path.includes(e.asset_id)) {
      guards.cycles.push([...path, e.asset_id]);
      continue;                                                            // cycle: share stays opaque
    }
    const childValue = value == null ? null : D.mul(value, e.share);
    followed = D.add(followed, e.share);
    expand(e.asset_id, childValue, [...path, e.asset_id],
      e.bridge_id ? [...bridges, e.bridge_id] : bridges,
      [...lineage, { from: assetId, to: e.asset_id, relation: edge.relation, share: e.share, as_of: edge.as_of, source: edge.source }],
      status, common, graph, maxDepth, legs, edges, guards);
  }
  // Whatever share was not followed (unavailable edge, cycle, shares < 1)
  // stays with the parent as one opaque leg carrying exactly the remainder.
  if (D.cmp(followed, "1") < 0) {
    const rest = value == null ? null : D.sub(value, D.mul(value, followed));
    if (rest == null || !D.isZero(rest)) {
      leaf(rest, value == null ? status : "opaque", [...path, "opaque"], { reason: "unresolved_share" });
    }
  } else if (D.cmp(followed, "1") > 0) {
    throw new RangeError(`shares out of ${assetId} sum to more than 1`);
  }
}

/* ---------- concentration ---------- */

/**
 * rows[] { key, label, value, share_of_valued, positions, paths } over the
 * valued legs. The denominator states valued (including opaque), opaque,
 * unpriced, unknown, unavailable and duplicate counts; opaque value is its own
 * row, never hidden. Shares round half-even to 12 dp.
 */
export function concentration(result, by, graph = {}) {
  if (!DIMENSIONS.includes(by)) throw new TypeError("unknown dimension " + JSON.stringify(by));
  const keysOf = (l) => {
    if (l.status === "opaque") return ["opaque"];
    const u = l.underlying_id;
    switch (by) {
      case "underlying": return [u];
      case "issuer": return [graph[u]?.issuer_id ?? "unknown"];
      case "custodian": return [graph[u]?.custodian_id ?? "unknown"];
      case "class": return [graph[u]?.class ?? "unknown"];
      case "chain": return [l.chain ?? "unknown"];
      case "bridge": return l.bridges.length ? uniq(l.bridges) : ["not_bridged"];
    }
  };
  const valued = result.legs.filter((l) => l.value != null);
  const total = result.totals.valued;
  const rows = new Map();
  for (const l of valued) {
    for (const k of keysOf(l)) {
      const r = rows.get(k) || { key: k, label: graph[k]?.label ?? k, value: "0", positions: new Set(), paths: [] };
      r.value = D.add(r.value, l.value);
      r.positions.add(l.position_id);
      r.paths.push(`${l.position_id}:${l.path.join(">")}`);
      rows.set(k, r);
    }
  }
  const out = [...rows.values()].map((r) => ({
    key: r.key, label: r.label, value: r.value,
    share_of_valued: D.isZero(total) ? null : D.div(r.value, total, SHARE_SCALE),
    positions: r.positions.size, paths: r.paths.sort(),
  })).sort((a, b) => D.cmp(b.value, a.value) || cmpStr(a.key, b.key));

  let index = null;
  if (by !== "bridge" && !D.isZero(total)) {
    const identified = out.filter((r) => !["opaque", "unknown"].includes(r.key));
    index = {
      name: "HHI",
      value: D.round(D.sum(identified.map((r) => D.mul(r.share_of_valued, r.share_of_valued))), SHARE_SCALE),
      formula: "sum of share_of_valued squared over identified rows; opaque and unknown rows excluded and reported",
      excluded_share: D.sum(out.filter((r) => ["opaque", "unknown"].includes(r.key)).map((r) => r.share_of_valued)),
    };
  }
  return {
    by, rows: out,
    denominator: {
      valued: total, opaque: result.totals.opaque,
      unpriced: result.totals.unpriced_count, unknown: result.totals.unknown_count,
      unavailable: result.totals.unavailable_count, duplicates: result.totals.duplicate_count,
    },
    index,
  };
}

/* ---------- helpers ---------- */

function legKey(l) { return `${l.position_id}|${l.path.join(">")}`; }
function cmpStr(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function uniq(a) { return [...new Set(a)]; }
function canonicalJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort()
    .map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}
function hex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""); }
