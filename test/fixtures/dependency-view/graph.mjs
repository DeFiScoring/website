// Synthetic dependency graph for #518 (invented ids). Shared by test/dependency-explorer.mjs,
// which writes the answers the browser test serves (answers.golden.json).
import { graphAsOf } from "../../../worker/lib/dependency-graph.js";

export const IDS = {
  A1: "ast_a1", A2: "ast_a2", FEED: "dep_feed1", AB: "ast_brdgd1", AC: "ast_can0n1", BRIDGE: "ent_brdg1",
  C1: "ast_c1", C2: "ast_c2", C3: "ast_c3", ISS: "ent_ssr1", Y1: "prt_y1", Y2: "prt_y2", NONE: "ast_n0n3",
};
export const T0 = Date.parse("2026-11-01T00:00:00Z");
export const T = Date.parse("2026-12-01T00:00:00Z");
export const NOW = Date.parse("2026-12-15T00:00:00Z");
const { A1, A2, FEED, AB, AC, BRIDGE, C1, C2, C3, ISS, Y1, Y2 } = IDS;
let n = 0;
const prov = () => { n++; return { source_ref: `src:fixture-${n}`, observed_at: T0 + n * 1000, recorded_at: T0 + n * 1000 + 1, recorded_by: "steward:fixture", evidence_locator: `fixture://ev/${n}` }; };
const dep = (kind, from_id, to_id, extra = {}) => ({ id: n + 1, kind, from_id, to_id, state: "current", valid_from: T0, valid_to: null, basis: "source_declared", ...prov(), ...extra });
const rel = (kind, from_id, to_id, extra = {}) => ({ id: 500 + n + 1, kind, from_id, to_id, ratio: null, state: "current", valid_from: T0, valid_to: null, ...prov(), ...extra });
export const DEPS = [
  dep("priced_by", A1, FEED, { criticality: "required", criticality_reason: "only feed on the lending market",
    exposure: { amount: "1250000.5", unit: "USD", source_ref: "src:fixture-tvl", as_of: T0 } }),
  dep("priced_by", A2, FEED),
  dep("collateralised_by", A2, C3, { state: "disputed" }),
  dep("depends_on", AB, BRIDGE, { dependency_type: "bridge" }),
  dep("depends_on", Y1, Y2, { dependency_type: "upstream_protocol" }),
  dep("depends_on", Y2, Y1, { dependency_type: "upstream_protocol" }),
];
export const RELS = [rel("bridged_from", AB, AC), rel("wraps", C1, C2), rel("receipt_of", C2, C3), rel("issued_by", C3, ISS)];
export const KNOWN = new Set([...Object.values(IDS)]);
export const buildView = (t) => graphAsOf({ relationships: RELS, dependencies: DEPS }, t).view;
