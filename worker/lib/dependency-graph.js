/**
 * worker/lib/dependency-graph.js — typed dependency edges and the as-of graph
 * view (#517). Pure: no D1, fetch or clock. The caller passes registry rows.
 *
 * Contract: docs/data-contracts/dependencies.md. Tests: test/dependency-graph.mjs.
 *
 * Two row sources, one view:
 *   - registry_relationships (migrations/0018_registry.sql): how one asset
 *     represents another (wraps, receipt_of, bridged_from, issued_by,
 *     custodied_by, …). Unchanged.
 *   - registry_dependency_edges (proposed side table, see the contract): what a
 *     subject relies on — priced_by, collateralised_by, governed_by,
 *     settles_on, depends_on. A side table, so the existing CHECK on
 *     registry_relationships.kind and its rows are untouched.
 *
 * Rules (each pinned by test/dependency-graph.mjs):
 *   - Every edge carries a source reference and an evidence locator; an edge
 *     without either is refused here as it is by the table's constraints.
 *   - An inferred edge is never stored as observed: basis "observed" with
 *     inferred: true is refused.
 *   - The as-of view at time T returns the edges valid at T (valid_from ≤ T,
 *     valid_to null or > T). Closed and disputed edges valid at T are returned
 *     with their state, never dropped; only current edges are followed.
 *   - The view is in canonical order with a version hash over its content, so
 *     identical inputs give the identical hash whatever the row order.
 *   - Structural edges are not risk ratings: the view carries no score,
 *     probability or severity.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import * as D from "./decimal.js";
import { DEPENDENCY_TYPES } from "./common-dimensions.js";

export const DEPENDENCIES_CONTRACT_VERSION = "1.0.0";

// Direction is always from the subject that relies to what it relies on.
export const DEPENDENCY_KINDS = Object.freeze({
  priced_by:         { from: ["ast", "dep"], to: ["dep", "ent"], meaning: "the subject's price or valuation is read from the target (an oracle feed deployment or its provider)" },
  collateralised_by: { from: ["ast", "dep"], to: ["ast"],        meaning: "the subject is backed by the target asset" },
  governed_by:       { from: ["ast", "dep", "prt"], to: ["ent", "dep"], meaning: "the target can change the subject's rules or code" },
  settles_on:        { from: ["ast", "dep"], to: ["col"],        meaning: "the subject settles on the target chain or network (collection of deployments)" },
  depends_on:        { from: ["ast", "dep", "prt"], to: ["ast", "dep", "ent", "prt", "col"], meaning: "a typed operational dependency (dependency_type)", typed: true },
});
// The registry's representation kinds the view also reads (0018, unchanged).
export const REPRESENTATION_KINDS = Object.freeze(["issued_by", "underlying_of", "wraps", "bridged_from", "receipt_of",
  "migrated_to", "redenominated_to", "merged_into", "split_into", "custodied_by"]);
export const EDGE_STATES = Object.freeze(["current", "closed", "disputed"]);
export const CRITICALITY = Object.freeze(["required", "substitutable", "unknown"]);
export const CONFIDENCE = Object.freeze(["high", "medium", "low", "unknown"]);
export const BASIS = Object.freeze(["observed", "source_declared", "steward_reviewed"]);

const ID_RE = /^(ast|col|dep|ent|prt)_[0-9a-hjkmnp-tv-z]{1,26}$/;
const prefix = (id) => id.slice(0, 3);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const isMs = (x) => Number.isSafeInteger(x) && x >= 0;

/**
 * Problems with one dependency edge row (empty array = valid).
 * row: { id, kind, from_id, to_id, dependency_type?, state, valid_from, valid_to?, closed_at?,
 *        basis, inferred?, criticality?, criticality_reason?, confidence?,
 *        exposure? { amount, unit, source_ref, as_of }, review_due_at?,
 *        source_ref, observed_at, recorded_at, recorded_by, evidence_locator, evidence_hash? }
 */
export function validateEdge(row) {
  const p = [];
  if (!row || typeof row !== "object") return ["not an object"];
  const k = DEPENDENCY_KINDS[row.kind];
  if (!k) p.push(`kind ${JSON.stringify(row.kind)} is not a dependency kind`);
  for (const f of ["from_id", "to_id"]) if (typeof row[f] !== "string" || !ID_RE.test(row[f])) p.push(`${f} is not a canonical id`);
  if (row.from_id && row.from_id === row.to_id) p.push("from_id equals to_id");
  if (k && ID_RE.test(row.from_id || "") && !k.from.includes(prefix(row.from_id))) p.push(`${row.kind} cannot start at a ${prefix(row.from_id)}_ id`);
  if (k && ID_RE.test(row.to_id || "") && !k.to.includes(prefix(row.to_id))) p.push(`${row.kind} cannot point at a ${prefix(row.to_id)}_ id`);
  if (k?.typed ? !DEPENDENCY_TYPES.includes(row.dependency_type) : row.dependency_type != null) {
    p.push(k?.typed ? `depends_on needs dependency_type in ${DEPENDENCY_TYPES.join(", ")}` : "dependency_type is only for depends_on");
  }
  if (!EDGE_STATES.includes(row.state)) p.push("state must be current, closed or disputed");
  if (!isMs(row.valid_from)) p.push("valid_from must be unix ms");
  if (row.valid_to != null && (!isMs(row.valid_to) || row.valid_to < row.valid_from)) p.push("valid_to must be unix ms ≥ valid_from");
  if ((row.state === "closed") !== (row.valid_to != null)) p.push("closed exactly when valid_to is set");
  if (!BASIS.includes(row.basis)) p.push(`basis must be one of ${BASIS.join(", ")}`);
  if (row.inferred === true && row.basis === "observed") p.push("an inferred edge cannot be stored as observed");
  if (row.criticality != null && !CRITICALITY.includes(row.criticality)) p.push("criticality must be required, substitutable or unknown");
  if (row.criticality != null && row.criticality !== "unknown" && !row.criticality_reason) p.push("a stated criticality needs its reason");
  if (row.confidence != null && !CONFIDENCE.includes(row.confidence)) p.push("confidence must be high, medium, low or unknown");
  if (row.exposure != null) {
    const e = row.exposure;
    if (!D.isDecimal(e.amount) || D.cmp(e.amount, "0") < 0) p.push("exposure.amount must be a non-negative decimal string");
    if (typeof e.unit !== "string" || !e.unit) p.push("exposure.unit is required");
    if (typeof e.source_ref !== "string" || !e.source_ref || !isMs(e.as_of)) p.push("exposure needs its own source_ref and as_of");
  }
  for (const f of ["source_ref", "evidence_locator", "recorded_by"]) if (typeof row[f] !== "string" || !row[f].trim()) p.push(`${f} is required`);
  for (const f of ["observed_at", "recorded_at"]) if (!isMs(row[f])) p.push(`${f} must be unix ms`);
  if (row.evidence_hash != null && !/^[0-9a-f]{64}$/.test(row.evidence_hash)) p.push("evidence_hash must be 64 hex characters");
  return p;
}

const validAt = (r, t) => r.valid_from <= t && (r.valid_to == null || r.valid_to > t);

/**
 * The graph valid at time T (unix ms).
 * Returns { ok, view: { version, as_of, state, nodes[], edges[], quality{}, refused[] } }.
 * `refused` lists dependency rows that failed validateEdge (by id, with problems);
 * they are not in the view. state: complete | partial (something refused) | empty.
 */
export function graphAsOf({ relationships = [], dependencies = [] }, t, { reviewNow = t } = {}) {
  if (!isMs(t)) return { ok: false, error: "invalid_request", http: 400, field: "as_of" };
  const refused = [];
  const edges = [];
  for (const r of relationships) {
    if (!REPRESENTATION_KINDS.includes(r.kind) || !validAt(r, t)) continue;
    edges.push({ family: "representation", kind: r.kind, from: r.from_id, to: r.to_id, ratio: r.ratio ?? null, state: r.state,
      valid_from: r.valid_from, valid_to: r.valid_to ?? null, source_ref: r.source_ref, evidence_locator: r.evidence_locator, observed_at: r.observed_at });
  }
  for (const r of dependencies) {
    const problems = validateEdge(r);
    if (problems.length) { refused.push({ id: r?.id ?? null, problems }); continue; }
    if (!validAt(r, t)) continue;
    edges.push({ family: "dependency", kind: r.kind, from: r.from_id, to: r.to_id, dependency_type: r.dependency_type ?? null,
      state: r.state, valid_from: r.valid_from, valid_to: r.valid_to ?? null,
      basis: r.basis, inferred: r.inferred === true, criticality: r.criticality ?? "unknown", criticality_reason: r.criticality_reason ?? null,
      confidence: r.confidence ?? "unknown", exposure: r.exposure ? { ...r.exposure } : null,
      review: r.review_due_at == null ? "none" : r.review_due_at <= reviewNow ? "due" : "not_due",
      source_ref: r.source_ref, evidence_locator: r.evidence_locator, observed_at: r.observed_at });
  }
  edges.sort((a, b) => cmpStr(a.kind, b.kind) || cmpStr(a.from, b.from) || cmpStr(a.to, b.to) || a.valid_from - b.valid_from);
  refused.sort((a, b) => cmpStr(String(a.id), String(b.id)));
  const nodes = [...new Set(edges.flatMap((e) => [e.from, e.to]))].sort().map((id) => ({ id, type: { ast: "asset", col: "collection", dep: "deployment", ent: "entity", prt: "protocol" }[prefix(id)] }));
  const quality = {};
  for (const e of edges.filter((x) => x.family === "dependency")) {
    const q = (quality[e.kind] ??= { current: 0, closed: 0, disputed: 0, no_exposure: 0, review_due: 0 });
    q[e.state]++;
    if (!e.exposure) q.no_exposure++;
    if (e.review === "due") q.review_due++;
  }
  const view = {
    contract_version: DEPENDENCIES_CONTRACT_VERSION, as_of: t,
    state: refused.length ? "partial" : edges.length ? "complete" : "empty",
    nodes, edges, quality, refused,
  };
  view.version = "dgv_" + hex(sha256(new TextEncoder().encode(canonicalJson({ as_of: t, edges, refused })))).slice(0, 32);
  return { ok: true, view };
}

/**
 * The view in the shape worker/lib/lookthrough.js consumes:
 * { [asset_id]: { relation, to: [{ asset_id, share, as_of, source, status, bridge_id? }], issuer_id?, custodian_id? } }.
 *
 * Mapping (current edges only; closed or disputed ones are not followed):
 *   - wraps / receipt_of / bridged_from from A to B: A is looked through to B
 *     (relation wraps / receipt_for / bridged_from in lookthrough's vocabulary).
 *     One such current edge carries the whole value (share "1"). Two or more
 *     from one asset have no stated split, so they are emitted with status
 *     "unavailable" and the value stays opaque (lookthrough's own rule).
 *   - issued_by A → ent: issuer_id; custodied_by A → ent: custodian_id.
 *   - depends_on A → ent with dependency_type "bridge" on a bridged_from asset:
 *     the bridge_id on that edge.
 */
const REL_TO_LOOKTHROUGH = Object.freeze({ wraps: "wraps", receipt_of: "receipt_for", bridged_from: "bridged_from" });

export function toLookthroughGraph(view) {
  const cur = view.edges.filter((e) => e.state === "current");
  const g = {};
  const node = (id) => (g[id] ??= {});
  const through = cur.filter((e) => ["wraps", "receipt_of", "bridged_from"].includes(e.kind));
  const byFrom = new Map();
  for (const e of through) byFrom.set(e.from, [...(byFrom.get(e.from) || []), e]);
  for (const [from, outs] of [...byFrom.entries()].sort((a, b) => cmpStr(a[0], b[0]))) {
    const n = node(from);
    const relations = [...new Set(outs.map((e) => REL_TO_LOOKTHROUGH[e.kind]))];
    n.relation = relations.length === 1 ? relations[0] : null;   // mixed kinds: no single relation
    const bridge = cur.find((e) => e.kind === "depends_on" && e.dependency_type === "bridge" && e.from === from);
    n.to = outs.map((e) => ({
      asset_id: e.to, share: outs.length === 1 ? "1" : null, as_of: new Date(e.observed_at).toISOString(), source: e.source_ref,
      status: outs.length === 1 ? "observed" : "unavailable",
      ...(e.kind === "bridged_from" && bridge ? { bridge_id: bridge.to } : {}),
    })).sort((a, b) => cmpStr(a.asset_id, b.asset_id));
  }
  for (const e of cur) {
    if (e.kind === "issued_by") node(e.from).issuer_id = e.to;
    if (e.kind === "custodied_by") node(e.from).custodian_id = e.to;
  }
  return g;
}

/**
 * Oracle feeds per asset from stored priced_by edges (current, at the view's
 * time), for the oracle-interruption scenario: no caller-typed oracle_feeds.
 * Returns { [asset_id]: [feed_id, …] } sorted.
 */
export function feedsByAsset(view) {
  const out = {};
  for (const e of view.edges) {
    if (e.kind !== "priced_by" || e.state !== "current" || prefix(e.to) !== "dep") continue;
    (out[e.from] ??= []).push(e.to);
  }
  for (const k of Object.keys(out)) out[k] = [...new Set(out[k])].sort();
  return out;
}

/** Copy of positions with oracle_feeds set from stored edges (caller's own values are replaced, not merged). */
export function withStoredFeeds(positions, view) {
  const feeds = feedsByAsset(view);
  return positions.map((p) => {
    const { oracle_feeds: _caller, ...rest } = p;
    const f = p.asset_id ? feeds[p.asset_id] : null;
    return f?.length ? { ...rest, oracle_feeds: [...f] } : rest;
  });
}

function canonicalJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}

/** A registry_dependency_edges row (proposal SQL) in the shape validateEdge and graphAsOf take. */
export function edgeFromRow(r) {
  return {
    id: r.id, kind: r.kind, from_id: r.from_id, to_id: r.to_id, dependency_type: r.dependency_type ?? null,
    state: r.state, valid_from: r.valid_from, valid_to: r.valid_to ?? null, closed_at: r.closed_at ?? null,
    basis: r.basis, inferred: r.inferred === 1, criticality: r.criticality, criticality_reason: r.criticality_reason ?? null,
    confidence: r.confidence,
    exposure: r.exposure_amount == null ? null
      : { amount: r.exposure_amount, unit: r.exposure_unit, source_ref: r.exposure_source_ref, as_of: r.exposure_as_of },
    review_due_at: r.review_due_at ?? null,
    source_ref: r.source_ref, observed_at: r.observed_at, recorded_at: r.recorded_at, recorded_by: r.recorded_by,
    evidence_locator: r.evidence_locator, evidence_hash: r.evidence_hash ?? null,
  };
}
