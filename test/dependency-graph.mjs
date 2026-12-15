// test/dependency-graph.mjs — #517 typed dependency edges and the as-of view.
// Fixture-only: invented ids, no live registry, no production D1.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { D1 } from "./d1.mjs";
import {
  DEPENDENCIES_CONTRACT_VERSION, DEPENDENCY_KINDS, validateEdge, graphAsOf, toLookthroughGraph,
  feedsByAsset, withStoredFeeds, edgeFromRow,
} from "../worker/lib/dependency-graph.js";
import { lookThrough, concentration } from "../worker/lib/lookthrough.js";
import { runScenario } from "../worker/lib/scenarios.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- fixtures (invented) ---------- */
const STETH = "ast_steth1", WSTETH = "ast_wsteth1", ETH = "ast_eth1", USDC = "ast_sdc1", USDCB = "ast_sdcb1", LP = "ast_pa1r";
const FEED1 = "dep_feed1", FEED2 = "dep_feed2", BRIDGE = "ent_brdg1", ISSUER = "ent_ssr1", CUST = "ent_cst1", DAO = "ent_da0";
const CHAIN = "col_arb1", LEND = "prt_8nd1";
const T0 = 1_700_000_000_000, DAY = 86_400_000, T = T0 + 10 * DAY;
const prov = { source_ref: "src:fixture-register-1", observed_at: T0, recorded_at: T0 + 1, recorded_by: "steward:fixture",
  evidence_locator: "fixture://evidence/1" };
let seq = 0;
const dep = (kind, from_id, to_id, extra = {}) => ({ id: ++seq, kind, from_id, to_id, state: "current", valid_from: T0,
  valid_to: null, basis: "source_declared", ...prov, ...extra });
const rel = (kind, from_id, to_id, extra = {}) => ({ id: 1000 + ++seq, kind, from_id, to_id, ratio: null, state: "current",
  valid_from: T0, valid_to: null, ...prov, ...extra });

const DEPS = [
  dep("priced_by", WSTETH, FEED1, { basis: "observed", confidence: "high", criticality: "required", criticality_reason: "sole feed in the lending market",
    exposure: { amount: "1250000.5", unit: "USD", source_ref: "src:fixture-tvl", as_of: T0 } }),
  dep("priced_by", USDC, FEED2, { review_due_at: T - DAY }),
  dep("collateralised_by", USDC, ETH, { state: "disputed" }),
  dep("governed_by", LEND, DAO, { basis: "steward_reviewed" }),
  dep("settles_on", USDCB, CHAIN),
  dep("depends_on", USDCB, BRIDGE, { dependency_type: "bridge", inferred: true, confidence: "medium" }),
  dep("priced_by", ETH, FEED2, { state: "closed", valid_to: T0 + 5 * DAY, closed_at: T0 + 5 * DAY }),          // closed before T
  dep("priced_by", STETH, FEED1, { valid_from: T + DAY }),                                                     // not yet valid at T
];
const RELS = [
  rel("wraps", WSTETH, STETH),
  rel("issued_by", STETH, ISSUER),
  rel("bridged_from", USDCB, USDC),
  rel("custodied_by", USDC, CUST),
  rel("receipt_of", LP, ETH), rel("receipt_of", LP, USDC),                                                     // two outs, no stated split
];

/* ---------- validateEdge ---------- */
check("contract version and five dependency kinds",
  DEPENDENCIES_CONTRACT_VERSION === "1.0.0" &&
  eq(Object.keys(DEPENDENCY_KINDS).sort(), ["collateralised_by", "depends_on", "governed_by", "priced_by", "settles_on"]));
check("every fixture edge validates", DEPS.every((d) => validateEdge(d).length === 0), DEPS.map(validateEdge));
const bad = (patch, want) => {
  const p = validateEdge({ ...DEPS[0], ...patch });
  return p.some((x) => x.includes(want)) ? true : p;
};
for (const [label, patch, want] of [
  ["missing source_ref", { source_ref: "" }, "source_ref is required"],
  ["missing evidence locator", { evidence_locator: "  " }, "evidence_locator is required"],
  ["inferred stored as observed", { inferred: true, basis: "observed" }, "inferred edge cannot be stored as observed"],
  ["unknown kind", { kind: "oracle" }, "not a dependency kind"],
  ["priced_by pointing at an asset", { to_id: ETH }, "cannot point at a ast_ id"],
  ["settles_on starting at an entity", { kind: "settles_on", from_id: DAO, to_id: CHAIN }, "cannot start at a ent_ id"],
  ["depends_on without a dependency type", { kind: "depends_on", to_id: BRIDGE }, "depends_on needs dependency_type"],
  ["dependency_type on a non-depends_on edge", { dependency_type: "oracle" }, "only for depends_on"],
  ["self edge", { to_id: WSTETH }, "from_id equals to_id"],
  ["closed without valid_to", { state: "closed" }, "closed exactly when valid_to is set"],
  ["stated criticality without a reason", { criticality_reason: null }, "needs its reason"],
  ["float exposure", { exposure: { amount: 1250000.5, unit: "USD", source_ref: "x", as_of: T0 } }, "non-negative decimal string"],
  ["exposure without its own as_of", { exposure: { amount: "1", unit: "USD", source_ref: "x" } }, "own source_ref and as_of"],
  ["bad evidence hash", { evidence_hash: "abc" }, "64 hex"],
]) check(`refused: ${label}`, bad(patch, want) === true, bad(patch, want));

/* ---------- graphAsOf ---------- */
const g = graphAsOf({ relationships: RELS, dependencies: DEPS }, T);
const view = g.view;
const key = (e) => `${e.kind}:${e.from}>${e.to}`;
check("as-of view: edges valid at T only (closed-before-T and future edges absent)",
  g.ok && !view.edges.some((e) => e.from === ETH && e.kind === "priced_by") && !view.edges.some((e) => e.from === STETH && e.kind === "priced_by") &&
  view.edges.length === RELS.length + DEPS.length - 2, view.edges.map(key));
const early = graphAsOf({ relationships: RELS, dependencies: DEPS }, T0 + DAY).view;
check("as-of view: the edge closed later is present, with state closed, at an earlier time",
  early.edges.some((e) => e.from === ETH && e.kind === "priced_by" && e.state === "closed" && e.valid_to === T0 + 5 * DAY), early.edges.map(key));
check("disputed edges are returned with their state, not dropped",
  view.edges.some((e) => e.kind === "collateralised_by" && e.state === "disputed"));
check("canonical order: kind, from, to", eq(view.edges.map(key), [...view.edges.map(key)].sort((a, b) => {
  const [ka, ra] = a.split(":"), [kb, rb] = b.split(":"); return ka < kb ? -1 : ka > kb ? 1 : ra < rb ? -1 : ra > rb ? 1 : 0; })), view.edges.map(key));
const shuffled = graphAsOf({ relationships: [...RELS].reverse(), dependencies: [...DEPS].reverse() }, T).view;
check("version hash ignores input row order", shuffled.version === view.version && /^dgv_[0-9a-f]{32}$/.test(view.version), [view.version, shuffled.version]);
const changed = graphAsOf({ relationships: RELS, dependencies: DEPS.map((d, i) => i === 1 ? { ...d, confidence: "low" } : d) }, T).view;
check("version hash changes when an edge's content changes", changed.version !== view.version);
check("nodes typed by id prefix",
  view.nodes.find((n) => n.id === CHAIN)?.type === "collection" && view.nodes.find((n) => n.id === FEED1)?.type === "deployment" &&
  view.nodes.find((n) => n.id === LEND)?.type === "protocol");
check("quality counts per kind (states, missing exposure, reviews due)",
  eq(view.quality.priced_by, { current: 2, closed: 0, disputed: 0, no_exposure: 1, review_due: 1 }) &&
  eq(view.quality.collateralised_by, { current: 0, closed: 0, disputed: 1, no_exposure: 1, review_due: 0 }), view.quality);
const inf = view.edges.find((e) => e.kind === "depends_on");
check("an inferred edge keeps inferred: true and its declared basis",
  inf.inferred === true && inf.basis === "source_declared" && inf.dependency_type === "bridge");
check("an unstated criticality and confidence read 'unknown', never a default rating",
  view.edges.find((e) => e.kind === "settles_on").criticality === "unknown" && view.edges.find((e) => e.kind === "settles_on").confidence === "unknown");
check("structural view carries no score, probability or severity",
  !/"(score|probability|severity|rating)"/.test(JSON.stringify(view)));
const withBad = graphAsOf({ relationships: RELS, dependencies: [...DEPS, { ...DEPS[0], id: 99, evidence_locator: "" }] }, T).view;
check("an invalid row is refused into `refused`, the view says partial",
  withBad.state === "partial" && withBad.refused.length === 1 && withBad.refused[0].id === 99 && withBad.edges.length === view.edges.length, withBad.refused);
check("state complete when all rows are valid, empty when nothing is valid at T",
  view.state === "complete" && graphAsOf({ relationships: [], dependencies: [] }, T).view.state === "empty");
check("non-ms as_of is a 400", graphAsOf({}, "2026-01-01").http === 400);

/* ---------- toLookthroughGraph ---------- */
const lg = toLookthroughGraph(view);
check("wraps → looked through with share 1, relation wraps",
  lg[WSTETH].relation === "wraps" && eq(lg[WSTETH].to.map((t) => [t.asset_id, t.share, t.status]), [[STETH, "1", "observed"]]), lg[WSTETH]);
check("issued_by and custodied_by become issuer_id and custodian_id",
  lg[STETH].issuer_id === ISSUER && lg[USDC].custodian_id === CUST);
check("bridged_from carries the bridge from a depends_on(bridge) edge",
  lg[USDCB].relation === "bridged_from" && lg[USDCB].to[0].bridge_id === BRIDGE, lg[USDCB]);
check("receipt_of maps to lookthrough's receipt_for; two outs without a split stay unavailable",
  lg[LP].relation === "receipt_for" && lg[LP].to.every((t) => t.share === null && t.status === "unavailable"), lg[LP]);
const disputedWrap = toLookthroughGraph(graphAsOf({ relationships: [rel("wraps", WSTETH, STETH, { state: "disputed" })], dependencies: [] }, T).view);
check("a disputed representation edge is not followed", !disputedWrap[WSTETH], disputedWrap);

const POS = [
  { position_id: "pos_w", source_id: "src_a", chain: "ethereum", asset_id: WSTETH, quantity: "10", value: "1000", status: "observed" },
  { position_id: "pos_b", source_id: "src_a", chain: "arbitrum", asset_id: USDCB, quantity: "500", value: "500", status: "observed" },
  { position_id: "pos_lp", source_id: "src_a", chain: "ethereum", asset_id: LP, quantity: "1", value: "200", status: "observed" },
];
const lt = lookThrough(POS, lg);
const legOf = (pid) => lt.legs.filter((l) => l.position_id === pid);
check("lookThrough on the stored graph: wstETH value lands on stETH",
  legOf("pos_w").length === 1 && legOf("pos_w")[0].underlying_id === STETH && legOf("pos_w")[0].value === "1000", legOf("pos_w"));
check("lookThrough on the stored graph: bridged USDC lands on USDC via the bridge",
  legOf("pos_b")[0]?.underlying_id === USDC && eq(legOf("pos_b")[0]?.bridges, [BRIDGE]), legOf("pos_b"));
check("lookThrough on the stored graph: the unsplit LP stays opaque, not guessed",
  legOf("pos_lp").every((l) => l.underlying_id !== ETH && l.underlying_id !== USDC), legOf("pos_lp"));
const byIssuer = concentration(lt, "issuer", lg);
check("concentration by issuer uses stored issued_by", byIssuer.rows.some((r) => r.key === ISSUER && r.value === "1000"), byIssuer.rows);

/* ---------- stored oracle feeds for the oracle scenario ---------- */
check("feeds by asset come from current priced_by edges only",
  eq(feedsByAsset(view), { [USDC]: [FEED2], [WSTETH]: [FEED1] }), feedsByAsset(view));
const loan = { position_id: "pos_loan", source_id: "src_a", chain: "ethereum", asset_id: WSTETH, quantity: "1", value: "3000", status: "observed",
  oracle_feeds: ["feed:typed-by-caller"], lending: { collateral_value: "3000", debt_value: "2000", liquidation_threshold: "0.8" } };
const fed = withStoredFeeds([loan], view);
check("withStoredFeeds replaces caller-typed feeds with stored ones", eq(fed[0].oracle_feeds, [FEED1]) && loan.oracle_feeds[0] === "feed:typed-by-caller", fed);
const legs = lookThrough(fed, lg).legs.map((l) => ({ ...l, lending: loan.lending }));
const run = runScenario({ template_id: "oracle_interruption", template_version: 1, subject: { type: "portfolio", id: "pf_fixture" },
  as_of: new Date(T).toISOString(), parameters: { feed_id: FEED1 } }, { snapshot_ids: ["snap_a"], registry_version: view.version, legs, evidence: {} });
check("oracle scenario reaches the position through the stored priced_by edge",
  run.ok && eq(run.run.affected.map((a) => a.position_id), ["pos_loan"]), run);
const typedOnly = runScenario({ template_id: "oracle_interruption", template_version: 1, subject: { type: "portfolio", id: "pf_fixture" },
  as_of: new Date(T).toISOString(), parameters: { feed_id: "feed:typed-by-caller" } }, { snapshot_ids: ["snap_a"], registry_version: view.version, legs, evidence: {} });
check("the caller-typed feed no longer reaches it", !typedOnly.ok || typedOnly.run.affected.length === 0, typedOnly);

/* ---------- proposal SQL on the D1 shim ---------- */
const db = new D1(path.join(here, "..", "migrations"));
db.db.exec(readFileSync(path.join(here, "fixtures", "dependency-graph", "proposed-registry-dependency-edges.sql"), "utf8"));
const cols = "kind, from_id, to_id, dependency_type, state, valid_from, valid_to, closed_at, basis, inferred, criticality, criticality_reason, confidence, exposure_amount, exposure_unit, exposure_source_ref, exposure_as_of, review_due_at, source_ref, observed_at, recorded_at, recorded_by, evidence_locator, evidence_hash";
const toRow = (d) => [d.kind, d.from_id, d.to_id, d.dependency_type ?? null, d.state, d.valid_from, d.valid_to ?? null, d.closed_at ?? null,
  d.basis, d.inferred ? 1 : 0, d.criticality ?? "unknown", d.criticality_reason ?? null, d.confidence ?? "unknown",
  d.exposure?.amount ?? null, d.exposure?.unit ?? null, d.exposure?.source_ref ?? null, d.exposure?.as_of ?? null, d.review_due_at ?? null,
  d.source_ref, d.observed_at, d.recorded_at, d.recorded_by, d.evidence_locator, d.evidence_hash ?? null];
const ins = (d) => db.db.prepare(`INSERT INTO registry_dependency_edges (${cols}) VALUES (${cols.split(",").map(() => "?").join(",")})`).run(...toRow(d));
const fails = (fn) => { try { fn(); return false; } catch { return true; } };
for (const d of DEPS) ins(d);
const stored = db.db.prepare("SELECT * FROM registry_dependency_edges ORDER BY id").all().map((r) => edgeFromRow({ ...r }));
const fromDb = graphAsOf({ relationships: RELS, dependencies: stored.map((s, i) => ({ ...s, id: DEPS[i].id })) }, T).view;
check("proposal SQL: fixture edges store and read back to the same view version", fromDb.version === view.version, [fromDb.version, view.version]);
check("proposal SQL refuses an empty evidence locator", fails(() => ins({ ...DEPS[3], to_id: "ent_x1", evidence_locator: " " })));
check("proposal SQL refuses an inferred edge stored as observed", fails(() => ins({ ...DEPS[3], to_id: "ent_x2", inferred: true, basis: "observed" })));
check("proposal SQL refuses depends_on without a dependency type", fails(() => ins({ ...DEPS[5], to_id: "ent_x3", dependency_type: null })));
check("proposal SQL refuses a stated criticality without a reason", fails(() => ins({ ...DEPS[3], to_id: "ent_x4", criticality: "required", criticality_reason: null })));
check("proposal SQL refuses a second current edge of the same kind and ends", fails(() => ins({ ...DEPS[3] })));
check("proposal SQL: rows are never deleted", fails(() => db.db.exec("DELETE FROM registry_dependency_edges WHERE id = 1")));
db.db.prepare("UPDATE registry_dependency_edges SET state='closed', valid_to=?, closed_at=? WHERE kind='governed_by'").run(T, T + 1);
check("proposal SQL: an edge can be closed, then never edited again",
  fails(() => db.db.exec("UPDATE registry_dependency_edges SET confidence='high' WHERE kind='governed_by'")));
check("proposal SQL: provenance of an open edge is immutable",
  fails(() => db.db.exec("UPDATE registry_dependency_edges SET source_ref='other' WHERE kind='settles_on'")));
check("0018's registry_relationships kind CHECK is unchanged (priced_by is not a representation kind)",
  fails(() => db.db.prepare(`INSERT INTO registry_relationships (kind, from_id, to_id, valid_from, source_ref, observed_at, recorded_at, recorded_by, evidence_locator)
    VALUES ('priced_by', ?, ?, ?, 's', 1, 1, 'r', 'e')`).run(WSTETH, FEED1, T0)));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
