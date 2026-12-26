// worker/lib/lookthrough-read.js
// ----------------------------------------------------------------------------
// The read shapes of #230, as /api/v1 envelopes (worker/lib/read-envelope.js):
//
//   GET /api/v1/portfolios/{id}/lookthrough?as_of=&depth=
//     → nodes[] {id, type, label, asset_id|null}, edges[] {from, to, relation,
//       share, as_of, source, status}, legs[], guards {max_depth_hit, cycles[]},
//       inputs {registry_version, price_snapshot_id}, flags[]
//   GET /api/v1/portfolios/{id}/concentration?by=&as_of=
//     → rows[] {key, label, value, share_of_valued, positions, paths, metric_id},
//       denominator {valued, opaque, unpriced, unknown, unavailable, duplicates,
//       opaque_share}, index {name, value, formula, formula_url, excluded_share,
//       metric_id} | null
//
// Pure: no D1, no fetch, no clock (the caller passes `now`). Not routed: the
// routes are requested from session 03 (#200). Contract:
// docs/data-contracts/lookthrough.md, section "Read API".
//
// Rules:
//   - Every figure keeps its denominator. Opaque, unpriced, unknown and
//     unavailable are stated next to it, never folded into a smaller total.
//   - A `bridged_from` step with no bridge id is "unknown" in the bridge view,
//     not "not_bridged" (lookthrough.js files it under not_bridged).
//   - Each concentration row and index carries a metric id for #227.
//   - Privacy: as lookthrough.js. Position nodes are labelled with their id;
//     raw references, holder references and file labels never appear.
//   - No demo or sample rows: an empty portfolio is `empty` with no rows.
// ----------------------------------------------------------------------------

import * as D from "./decimal.js";
import { concentration, DIMENSIONS, DEFAULT_MAX_DEPTH } from "./lookthrough.js";
import { envelope, errorBody, parseAsOf } from "./read-envelope.js";

export const LOOKTHROUGH_READ_VERSION = "1.0.0";
export const MAX_DEPTH_LIMIT = 8;
/** Relationship edges older than this, relative to the as-of, are stale. */
export const DEFAULT_RELATIONSHIP_MAX_AGE_MS = 90 * 24 * 3600_000;
export const HHI_FORMULA_URL = "/docs/data-contracts/lookthrough/#concentration";
const SHARE_SCALE = 12;

/** #227 metric ids. Keys are canonical ids or the words opaque, unknown, not_bridged. */
export const metricId = (by, key) => `portfolio.concentration.${by}.share.${key}`;
export const indexMetricId = (by) => `portfolio.concentration.${by}.hhi`;

/** The #230 states a computed look-through can be in, besides empty and unavailable. */
export const FLAGS = Object.freeze([
  "all_direct", "opaque_present", "depth_limit_hit", "cycle_detected", "relationships_unavailable",
  "stale_relationships", "issuer_unknown", "bridge_unknown", "custodian_unknown", "historical",
  "unpriced_present", "unknown_present", "unavailable_present",
]);
const PARTIAL_FLAGS = new Set(["opaque_present", "depth_limit_hit", "cycle_detected", "relationships_unavailable",
  "unpriced_present", "unknown_present", "unavailable_present"]);

/* ---------- query ---------- */

/**
 * Parse ?as_of=, ?depth=, ?run= and (for concentration) ?by=. `run` names one
 * stored run (lkt_…), read as it was stored, so it takes no date or depth. Returns
 * { ok: true, as_of: {ms, explicit, clamped}, depth, by, run } or
 * { ok: false, code, field } with a read-envelope error code.
 */
export function parseLookthroughQuery(params, { now, kind = "lookthrough" } = {}) {
  const get = (k) => (params && typeof params.get === "function" ? params.get(k) : params?.[k]) ?? null;
  const run = get("run");
  if (run != null) {
    if (!/^lkt_[0-9a-f]{32}$/.test(run)) return { ok: false, code: "invalid_parameter", field: "run" };
    const extra = ["as_of", "depth"].find((k) => get(k) != null);
    if (extra) return { ok: false, code: "invalid_parameter", field: extra };
  }
  const asOf = parseAsOf(get("as_of"), now);
  if (!asOf.ok) return { ok: false, code: "invalid_as_of", field: "as_of" };
  let depth = DEFAULT_MAX_DEPTH;
  const d = get("depth");
  if (d != null && d !== "") {
    if (!/^[1-9][0-9]?$/.test(d) || Number(d) > MAX_DEPTH_LIMIT) return { ok: false, code: "invalid_parameter", field: "depth" };
    depth = Number(d);
  }
  let by = null;
  if (kind === "concentration") {
    by = get("by") ?? "underlying";
    if (!DIMENSIONS.includes(by)) return { ok: false, code: "invalid_parameter", field: "by" };
  }
  return { ok: true, as_of: asOf, depth, by, run };
}

/* ---------- helpers ---------- */

/** Legs with an unidentified bridge get the key "unknown" in their bridges. */
export function withUnknownBridges(result) {
  return {
    ...result,
    legs: result.legs.map((l) => {
      const bridged = (l.lineage || []).filter((e) => e.relation === "bridged_from").length;
      return bridged > (l.bridges || []).length ? { ...l, bridges: [...(l.bridges || []), "unknown"] } : l;
    }),
  };
}

const ageMs = (asOfMs, t) => { const x = Date.parse(t); return Number.isFinite(x) ? asOfMs - x : null; };

/**
 * State words for a computed look-through. opts: { graph, as_of: {ms,
 * explicit, clamped}, now, relationship_max_age_ms }.
 */
export function lookthroughFlags(result, { graph = {}, as_of = null, now = null, relationship_max_age_ms = DEFAULT_RELATIONSHIP_MAX_AGE_MS } = {}) {
  const f = new Set();
  const legs = result.legs || [];
  const t = result.totals || {};
  const identified = legs.filter((l) => l.value != null && l.status !== "opaque" && l.underlying_id);
  if (legs.length && !(result.edges || []).length && legs.every((l) => l.direct) && D.isZero(t.opaque ?? "0")) f.add("all_direct");
  if (!D.isZero(t.opaque ?? "0")) f.add("opaque_present");
  if (result.guards?.max_depth_hit) f.add("depth_limit_hit");
  if ((result.guards?.cycles || []).length) f.add("cycle_detected");
  const asOfMs = as_of?.ms ?? null;
  for (const e of result.edges || []) {
    if (e.status === "stale") f.add("stale_relationships");
    else if (e.status !== "observed") f.add("relationships_unavailable");
    if (asOfMs != null && e.as_of) {
      const a = ageMs(asOfMs, e.as_of);
      if (a != null && a > relationship_max_age_ms) f.add("stale_relationships");
    }
  }
  if (identified.some((l) => !graph[l.underlying_id]?.issuer_id)) f.add("issuer_unknown");
  if (identified.some((l) => !graph[l.underlying_id]?.custodian_id)) f.add("custodian_unknown");
  if (withUnknownBridges(result).legs.some((l) => (l.bridges || []).includes("unknown"))) f.add("bridge_unknown");
  if (as_of?.explicit && !as_of.clamped && now != null && as_of.ms < now) f.add("historical");
  if (t.unpriced_count) f.add("unpriced_present");
  if (t.unknown_count) f.add("unknown_present");
  if (t.unavailable_count) f.add("unavailable_present");
  return FLAGS.filter((x) => f.has(x));
}

/** Response-level status (read-envelope LIST_STATUS). */
export function lookthroughStatus(result, flags) {
  const legs = result.legs || [];
  if (!legs.length) return "empty";
  if (!legs.some((l) => l.value != null) && (result.totals?.unavailable_count ?? 0) > 0) return "unavailable";
  if (flags.some((x) => PARTIAL_FLAGS.has(x))) return "partial";
  if (flags.includes("stale_relationships")) return "stale";
  return "populated";
}

function coverage(result) {
  const t = result.totals || {};
  const valued = t.valued ?? "0";
  return {
    scope: "portfolio_lookthrough",
    valued, opaque: t.opaque ?? "0",
    opaque_share: D.isZero(valued) ? null : D.div(t.opaque ?? "0", valued, SHARE_SCALE),
    unpriced: t.unpriced_count ?? 0, unknown: t.unknown_count ?? 0,
    unavailable: t.unavailable_count ?? 0, duplicates: t.duplicate_count ?? 0,
  };
}

/* ---------- look-through ---------- */

/**
 * The data block of GET …/lookthrough. `result` is lookThrough() output
 * (or a stored run loaded by portfolio-store-d1.js).
 */
export function lookthroughData(result, { portfolio_id, graph = {}, depth = DEFAULT_MAX_DEPTH, flags = [] } = {}) {
  const r = withUnknownBridges(result);
  const nodes = new Map();
  const edges = new Map();
  const node = (id, type, label, asset_id = null) => { if (!nodes.has(id)) nodes.set(id, { id, type, label, asset_id }); };
  const edge = (e) => { const k = `${e.from}>${e.to}>${e.relation}`; if (!edges.has(k)) edges.set(k, e); };

  for (const l of r.legs) {
    node(l.position_id, "position", l.position_id, null);
    const head = l.path[0];
    if (head !== "unresolved") {
      node(head, "asset", graph[head]?.label ?? head, head);
      edge({ from: l.position_id, to: head, relation: "holds", share: "1", as_of: null, source: l.source_id,
        status: l.status === "opaque" ? "observed" : l.status });
    } else {
      // Unknown asset: the position itself is opaque; its value (if any) is not looked through.
      const o = `opaque:${l.position_id}`;
      node(o, "opaque", "Unrecognised asset", null);
      edge({ from: l.position_id, to: o, relation: "unresolved", share: null, as_of: null, source: l.source_id, status: l.status });
      continue;
    }
    for (const x of l.path) {
      if (x === "opaque" || x === "unresolved") continue;
      node(x, "asset", graph[x]?.label ?? x, x);
    }
    if (l.status === "opaque") {
      const parent = l.path[l.path.length - 2];
      const o = `opaque:${parent}`;
      node(o, "opaque", "Cannot look through", null);
      edge({ from: parent, to: o, relation: "opaque_remainder", share: null, as_of: null, source: null, status: l.reason ?? "opaque" });
    }
    for (const b of l.bridges || []) {
      node(b, "bridge", b === "unknown" ? "Bridge unknown" : graph[b]?.label ?? b, null);
    }
  }
  for (const e of r.edges || []) {
    edge({ from: e.from, to: e.to, relation: e.relation, share: e.share, as_of: e.as_of, source: e.source, status: e.status });
    if (e.relation === "bridged_from") {
      const b = e.bridge_id ?? "unknown";
      node(b, "bridge", b === "unknown" ? "Bridge unknown" : graph[b]?.label ?? b, null);
      edge({ from: e.from, to: b, relation: "via_bridge", share: null, as_of: e.as_of, source: e.source, status: e.bridge_id ? e.status : "unknown" });
    }
  }
  // Issuer and custodian of each underlying asset that carries value.
  for (const l of r.legs) {
    if (l.status === "opaque" || !l.underlying_id) continue;
    const g = graph[l.underlying_id] || {};
    if (g.issuer_id) {
      node(g.issuer_id, "issuer", graph[g.issuer_id]?.label ?? g.issuer_id, null);
      edge({ from: l.underlying_id, to: g.issuer_id, relation: "issued_by", share: null, as_of: null, source: "registry", status: "observed" });
    }
    if (g.custodian_id) {
      node(g.custodian_id, "custodian", graph[g.custodian_id]?.label ?? g.custodian_id, null);
      edge({ from: l.underlying_id, to: g.custodian_id, relation: "custodied_by", share: null, as_of: null, source: "registry", status: "observed" });
    }
  }
  const order = { position: 0, asset: 1, issuer: 2, bridge: 3, custodian: 4, opaque: 5 };
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    portfolio_id: portfolio_id ?? null,
    lookthrough_id: r.lookthrough_id,
    contract_version: LOOKTHROUGH_READ_VERSION,
    depth,
    nodes: [...nodes.values()].sort((a, b) => (order[a.type] - order[b.type]) || cmp(a.id, b.id)),
    edges: [...edges.values()].sort((a, b) => cmp(`${a.from}>${a.to}>${a.relation}`, `${b.from}>${b.to}>${b.relation}`)),
    legs: r.legs.map((l) => ({
      position_id: l.position_id, source_id: l.source_id, chain: l.chain ?? null, path: [...l.path],
      underlying_id: l.underlying_id, direct: l.direct, value: l.value, status: l.status,
      bridges: [...(l.bridges || [])], reason: l.reason ?? null,
      // A loan is one leg, kept whole. A reader has to know that, and what a price move acts on.
      ...(l.lending ? { lending: { collateral_value: l.lending.collateral_value ?? null, debt_value: l.lending.debt_value ?? null } } : {}),
    })),
    guards: { max_depth_hit: !!r.guards?.max_depth_hit, cycles: (r.guards?.cycles || []).map((c) => [...c]) },
    duplicates: (r.duplicates || []).map((d) => ({ ...d })),
    totals: (({ scope, ...rest }) => rest)(coverage(r)),
    inputs: { registry_version: r.inputs?.registry_version ?? null, price_snapshot_id: r.inputs?.price_snapshot_id ?? null },
    flags: [...flags],
  };
}

/* ---------- concentration ---------- */

/** The data block of GET …/concentration?by=. */
export function concentrationData(result, by, { portfolio_id, graph = {}, flags = [] } = {}) {
  const r = by === "bridge" ? withUnknownBridges(result) : result;
  const c = concentration(r, by, { ...graph, unknown: { label: unknownLabel(by) }, opaque: { label: "Cannot look through" } });
  const valued = c.denominator.valued;
  return {
    portfolio_id: portfolio_id ?? null,
    lookthrough_id: result.lookthrough_id,
    contract_version: LOOKTHROUGH_READ_VERSION,
    by,
    rows: c.rows.map((x) => ({ ...x, label: x.key === "not_bridged" ? "Not bridged" : x.label, metric_id: metricId(by, x.key) })),
    denominator: {
      ...c.denominator,
      opaque_share: D.isZero(valued) ? null : D.div(c.denominator.opaque, valued, SHARE_SCALE),
    },
    index: c.index ? { ...c.index, formula_url: HHI_FORMULA_URL, metric_id: indexMetricId(by) } : null,
    inputs: { registry_version: result.inputs?.registry_version ?? null, price_snapshot_id: result.inputs?.price_snapshot_id ?? null },
    flags: [...flags],
  };
}

function unknownLabel(by) {
  return { issuer: "Issuer unknown", bridge: "Bridge unknown", custodian: "Custodian unknown", class: "Class unknown", chain: "Chain unknown", underlying: "Unknown" }[by];
}

/* ---------- envelopes ---------- */

/**
 * Build the v1 envelope for either read. args: { kind: "lookthrough" |
 * "concentration", result | null, portfolio_id, graph, query (from
 * parseLookthroughQuery), now, known_at?, self, relationship_max_age_ms? }.
 * `result: null` means the look-through could not be computed or loaded.
 */
export function lookthroughEnvelope({ kind = "lookthrough", result, portfolio_id, graph = {}, query, now, known_at = null, self, relationship_max_age_ms } = {}) {
  if (!query?.ok) throw new TypeError("query must be a parsed, valid query");
  if (result == null) {
    return envelope({
      data: { portfolio_id: portfolio_id ?? null, reason: "the look-through could not be computed or loaded; no figure is shown" },
      status: "unavailable", asOf: query.as_of.ms, knownAt: known_at, now, self,
    });
  }
  const flags = lookthroughFlags(result, { graph, as_of: query.as_of, now, relationship_max_age_ms });
  const status = lookthroughStatus(result, flags);
  const data = kind === "concentration"
    ? concentrationData(result, query.by, { portfolio_id, graph, flags })
    : lookthroughData(result, { portfolio_id, graph, depth: query.depth, flags });
  if (status === "empty") {
    // No sample or demo rows, ever.
    if (kind === "concentration") { data.rows = []; data.index = null; }
    else { data.nodes = []; data.edges = []; data.legs = []; }
  }
  return envelope({ data, status, asOf: query.as_of.ms, knownAt: known_at ?? query.as_of.ms, now, self, coverage: coverage(result) });
}

/** Error envelope for a refused query (400) or a portfolio that is not the caller's (404). */
export function lookthroughError(code, { now, self, field = null } = {}) {
  const body = errorBody(code, code === "not_found" ? (field === "run" ? "this run is not stored for this portfolio" : "no portfolio with this id on your account") : `invalid ${field ?? "parameter"}`, { now, self });
  if (field) body.data.error.field = field;
  return body;
}
