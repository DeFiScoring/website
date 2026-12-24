// Look-through read shapes (#230) as /api/v1 envelopes, and stored
// look-through runs on the D1 shim with the PROPOSED tables
// (test/fixtures/portfolio-d1/proposed-portfolios.sql).
//
// Fixtures follow #230's list, all invented: a direct holding plus its
// wrapper; two tokens with one issuer; a bridged representation on a second
// chain; a receipt whose reserve includes another held asset; a two-node
// cycle; a five-level chain past the depth limit; an asset with no
// relationships; one unpriced leg. Plus: a bridge with no id, a stale and an
// unavailable relationship, an all-direct portfolio, an empty one.
//
// Standalone: node --import ./test/lib/net-guard.mjs test/lookthrough-read.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { lookThrough } from "../worker/lib/lookthrough.js";
import {
  parseLookthroughQuery, lookthroughEnvelope, lookthroughData, concentrationData, lookthroughFlags,
  lookthroughError, metricId, indexMetricId, MAX_DEPTH_LIMIT, FLAGS,
} from "../worker/lib/lookthrough-read.js";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { canonicalJson } from "../worker/lib/scenarios.js";
import { loadDir, checkPopulatedUpgrade } from "./migrations-order.mjs";
import * as D from "../worker/lib/decimal.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => canonicalJson(a) === canonicalJson(b);

/* ---------- fixture graph and portfolio ---------- */
const T = "2026-06-01T00:00:00Z";
const A = {
  STB: "ast_stb", WSTB: "ast_wstb", STBB: "ast_stbb", STC: "ast_stc", GVT: "ast_gvt", RCPT: "ast_rcpt",
  CYA: "ast_cyca", CYB: "ast_cycb", C1: "ast_ch1", C2: "ast_ch2", C3: "ast_ch3", C4: "ast_ch4", C5: "ast_ch5", C6: "ast_ch6",
};
const edge = (asset_id, share = "1", extra = {}) => ({ asset_id, share, as_of: T, source: "registry", status: "observed", ...extra });
const GRAPH = {
  [A.STB]: { issuer_id: "ent_ssr1", custodian_id: "ent_cst1", class: "stablecoin", label: "Stable One" },
  [A.STC]: { issuer_id: "ent_ssr1", class: "stablecoin", label: "Stable Two" },
  [A.GVT]: { issuer_id: "ent_ssr2", class: "governance", label: "Gov Token" },
  [A.WSTB]: { relation: "wraps", to: [edge(A.STB)] },
  [A.STBB]: { relation: "bridged_from", to: [edge(A.STB, "1", { bridge_id: "ent_brg1" })] },
  [A.RCPT]: { relation: "receipt_for", to: [edge(A.STB, "0.5"), edge(A.GVT, "0.5")] },
  [A.CYA]: { relation: "wraps", to: [edge(A.CYB)] },
  [A.CYB]: { relation: "wraps", to: [edge(A.CYA)] },
  [A.C1]: { relation: "wraps", to: [edge(A.C2)] }, [A.C2]: { relation: "wraps", to: [edge(A.C3)] },
  [A.C3]: { relation: "wraps", to: [edge(A.C4)] }, [A.C4]: { relation: "wraps", to: [edge(A.C5)] },
  [A.C5]: { relation: "wraps", to: [edge(A.C6)] },
  ent_ssr1: { label: "Issuer One" }, ent_ssr2: { label: "Issuer Two" }, ent_brg1: { label: "Bridge One" }, ent_cst1: { label: "Custodian One" },
};
const SECRET = { raw: "SECRET-RAW-REF", holder: "0x" + "ab".repeat(20), label: "my cold wallet" };
const row = (position_id, asset_id, value, extra = {}) => ({
  position_id, source_id: "src_file1", holder_ref: SECRET.holder, chain: "ethereum", asset_id,
  quantity: value ?? "5", value, read: "ok", raw_ref: SECRET.raw, label: SECRET.label, price_as_of: T, ...extra,
});
const ROWS = [
  row("pos_1direct", A.STB, "1000"),
  row("pos_2wrap", A.WSTB, "500.5"),
  row("pos_3bridged", A.STBB, "250.25", { chain: "arbitrum" }),
  row("pos_4gov", A.GVT, "300"),
  row("pos_5receipt", A.RCPT, "200"),
  row("pos_6cycle", A.CYA, "100"),
  row("pos_7deep", A.C1, "50"),
  row("pos_8unpriced", A.GVT, null, { holder_ref: "0x" + "cd".repeat(20) }),
  row("pos_9stc", A.STC, "99.25"),
];
const INPUTS = { registry_version: "reg_fixture_1", price_snapshot_id: "snap_fixture_1" };
const LT = lookThrough(ROWS, GRAPH, { inputs: INPUTS });
const NOW = Date.parse("2026-06-02T00:00:00Z");
const q = (o = {}, kind) => parseLookthroughQuery(new URLSearchParams(o), { now: NOW, kind });

/* ---------- query parsing ---------- */
{
  const d = q();
  check("query defaults: as_of now (not explicit), depth 4", d.ok && d.as_of.ms === NOW && !d.as_of.explicit && d.depth === 4 && d.by === null);
  check("query: by defaults to underlying for concentration", q({}, "concentration").by === "underlying");
  check("query: depth outside 1..8 or not an integer → invalid_parameter",
    ["0", String(MAX_DEPTH_LIMIT + 1), "abc", "2.5", "-1"].every((x) => q({ depth: x }).code === "invalid_parameter"));
  check("query: unknown dimension → invalid_parameter on by", q({ by: "sector" }, "concentration").field === "by");
  check("query: bad as_of → invalid_as_of", q({ as_of: "yesterday" }).code === "invalid_as_of");
  const e = lookthroughError("invalid_parameter", { now: NOW, self: "/x", field: "depth" });
  check("error envelope names the field", e.status === "error" && e.data.error.code === "invalid_parameter" && e.data.error.field === "depth");
  check("not_found envelope for another user's portfolio", lookthroughError("not_found", { now: NOW, self: "/x" }).data.error.code === "not_found");
}

/* ---------- look-through read ---------- */
const env = lookthroughEnvelope({ kind: "lookthrough", result: LT, portfolio_id: "prt_fx1", graph: GRAPH, query: q(), now: NOW, self: "/api/v1/portfolios/prt_fx1/lookthrough" });
const data = env.data;
{
  check("envelope: v1 shape (data, meta, status, links)", env.meta.schema_version && env.links.self.endsWith("/lookthrough") && "known_at" in env.meta);
  check("status partial: opaque, depth, cycle and unpriced present", env.status === "partial", env.status);
  check("flags name each #230 state present",
    ["opaque_present", "depth_limit_hit", "cycle_detected", "unpriced_present", "custodian_unknown"].every((f) => data.flags.includes(f)) &&
    !data.flags.includes("historical") && !data.flags.includes("all_direct") && !data.flags.includes("bridge_unknown"), data.flags);
  check("inputs carry registry version and price snapshot", eq(data.inputs, INPUTS));
  check("guards: depth hit and the two-node cycle", data.guards.max_depth_hit && eq(data.guards.cycles, [[A.CYA, A.CYB, A.CYA]]), data.guards);
  const types = new Set(data.nodes.map((n) => n.type));
  check("nodes: position, asset, issuer, bridge, custodian and opaque", ["position", "asset", "issuer", "bridge", "custodian", "opaque"].every((t) => types.has(t)), [...types]);
  const has = (from, to, rel) => data.edges.some((e) => e.from === from && e.to === to && e.relation === rel);
  check("edges: holds, wraps, bridged_from + via_bridge, receipt shares, issued_by, custodied_by, opaque remainder",
    has("pos_2wrap", A.WSTB, "holds") && has(A.WSTB, A.STB, "wraps") && has(A.STBB, A.STB, "bridged_from") && has(A.STBB, "ent_brg1", "via_bridge") &&
    data.edges.find((e) => e.from === A.RCPT && e.to === A.GVT).share === "0.5" && has(A.STB, "ent_ssr1", "issued_by") &&
    has(A.STB, "ent_cst1", "custodied_by") && has(A.C5, "opaque:" + A.C5, "opaque_remainder"));
  check("every edge has from, to, relation, share, as_of, source, status",
    data.edges.every((e) => ["from", "to", "relation", "share", "as_of", "source", "status"].every((k) => k in e)));
  const legSum = D.sum(data.legs.filter((l) => l.value != null).map((l) => l.value));
  check("conservation: legs sum exactly to the valued total (2500)", D.cmp(legSum, "2500") === 0 && D.cmp(data.totals.valued, "2500") === 0, legSum);
  check("totals: opaque 150 and its share 0.06, unpriced 1", D.cmp(data.totals.opaque, "150") === 0 && D.cmp(data.totals.opaque_share, "0.06") === 0 && data.totals.unpriced === 1, data.totals);
  check("coverage in meta matches", D.cmp(env.meta.coverage.opaque_share, "0.06") === 0 && env.meta.coverage.scope === "portfolio_lookthrough");
  const out = JSON.stringify(env);
  check("privacy: no raw ref, holder ref or label in the read", !out.includes(SECRET.raw) && !out.includes(SECRET.holder) && !out.includes(SECRET.label));
  check("position nodes are labelled by id only", data.nodes.filter((n) => n.type === "position").every((n) => n.label === n.id));
  check("deterministic: the same inputs give byte-identical data",
    canonicalJson(lookthroughData(lookThrough([...ROWS].reverse(), GRAPH, { inputs: INPUTS }), { portfolio_id: "prt_fx1", graph: GRAPH, flags: data.flags })) === canonicalJson(data));
}

/* ---------- concentration read ---------- */
const conc = (by, result = LT, graph = GRAPH, o = {}) =>
  lookthroughEnvelope({ kind: "concentration", result, portfolio_id: "prt_fx1", graph, query: q({ by, ...o }, "concentration"), now: NOW, self: "/c" });
{
  const iss = conc("issuer").data;
  const ssr1 = iss.rows.find((r) => r.key === "ent_ssr1");
  check("shared issuer: one row for both tokens, with a path to each",
    D.cmp(ssr1.value, "1950") === 0 && ssr1.paths.some((p) => p.startsWith("pos_9stc:")) && ssr1.paths.some((p) => p.startsWith("pos_2wrap:")), ssr1);
  check("issuer shares: 0.78, 0.16, opaque 0.06", D.cmp(ssr1.share_of_valued, "0.78") === 0 &&
    D.cmp(iss.rows.find((r) => r.key === "ent_ssr2").share_of_valued, "0.16") === 0 && D.cmp(iss.rows.find((r) => r.key === "opaque").share_of_valued, "0.06") === 0);
  check("HHI 0.634 with formula url and metric id", D.cmp(iss.index.value, "0.634") === 0 && iss.index.formula_url && iss.index.metric_id === indexMetricId("issuer"), iss.index);
  check("every row carries its #227 metric id", iss.rows.every((r) => r.metric_id === metricId("issuer", r.key)) && ssr1.metric_id === "portfolio.concentration.issuer.share.ent_ssr1");
  const und = conc("underlying").data;
  const stb = und.rows.find((r) => r.key === A.STB);
  check("wrapper + bridged + receipt: underlying counted once (1000 + 500.5 + 250.25 + 100)", D.cmp(stb.value, "1850.75") === 0 && stb.positions === 4, stb);
  const br = conc("bridge").data;
  check("bridged: under the bridge in the bridge view", D.cmp(br.rows.find((r) => r.key === "ent_brg1").value, "250.25") === 0 && br.index === null);
  check("'not_bridged' reads as Not bridged", br.rows.find((r) => r.key === "not_bridged").label === "Not bridged");
  const cst = conc("custodian").data;
  check("custodian unknown is its own labelled row, excluded from the index", cst.rows.find((r) => r.key === "unknown").label === "Custodian unknown" &&
    D.cmp(cst.index.excluded_share, D.div("649.25", "2500", 12)) === 0, cst.rows);
  for (const by of ["underlying", "issuer", "bridge", "custodian", "chain", "class"]) {
    const c = conc(by).data;
    const sum = D.sum(c.rows.map((r) => r.value));
    check(`${by}: rows sum to the denominator; opaque row and counts stated`,
      D.cmp(sum, c.denominator.valued) === 0 && c.rows.some((r) => r.key === "opaque") && c.denominator.unpriced === 1 && D.cmp(c.denominator.opaque_share, "0.06") === 0, { sum, d: c.denominator });
  }
}

/* ---------- the other states ---------- */
{
  // Bridge with no id: not "not_bridged" but "unknown".
  const g = { ...GRAPH, [A.STBB]: { relation: "bridged_from", to: [edge(A.STB)] } };
  const r = lookThrough([row("pos_b", A.STBB, "10", { chain: "arbitrum" })], g, { inputs: INPUTS });
  const c = conc("bridge", r, g);
  check("bridge unknown: filed under unknown with that label, flagged", c.data.rows.length === 1 && c.data.rows[0].key === "unknown" &&
    c.data.rows[0].label === "Bridge unknown" && c.data.flags.includes("bridge_unknown"), c.data.rows);
  const n = lookthroughData(r, { graph: g }).nodes;
  check("bridge unknown: an unknown bridge node, never a guessed one", n.some((x) => x.type === "bridge" && x.id === "unknown" && x.label === "Bridge unknown"));

  // All direct.
  const direct = lookThrough([row("pos_a", A.STB, "10"), row("pos_c", A.GVT, "5")], GRAPH, { inputs: INPUTS });
  const de = lookthroughEnvelope({ result: direct, graph: GRAPH, query: q(), now: NOW, self: "/x" });
  check("all direct: populated, flagged, nothing to look through", de.status === "populated" && de.data.flags.includes("all_direct"), [de.status, de.data.flags]);

  // Stale and unavailable relationships.
  const gs = { ...GRAPH, [A.WSTB]: { relation: "wraps", to: [edge(A.STB, "1", { as_of: "2025-01-01T00:00:00Z" })] } };
  const se = lookthroughEnvelope({ result: lookThrough([row("pos_w", A.WSTB, "10")], gs, { inputs: INPUTS }), graph: gs, query: q(), now: NOW, self: "/x" });
  check("stale relationship (older than the budget): status stale, flagged", se.status === "stale" && se.data.flags.includes("stale_relationships"), [se.status, se.data.flags]);
  const gu = { ...GRAPH, [A.WSTB]: { relation: "wraps", to: [edge(A.STB, "1", { status: "unavailable" })] } };
  const ue = lookthroughEnvelope({ result: lookThrough([row("pos_w", A.WSTB, "10")], gu, { inputs: INPUTS }), graph: gu, query: q(), now: NOW, self: "/x" });
  check("unavailable relationship: partial, its value opaque, nothing dropped", ue.status === "partial" && ue.data.flags.includes("relationships_unavailable") &&
    D.cmp(ue.data.totals.opaque, "10") === 0, [ue.status, ue.data.totals]);

  // Issuer unknown.
  const gi = { [A.STB]: { label: "Stable One" } };
  const ie = lookthroughEnvelope({ kind: "concentration", result: lookThrough([row("pos_a", A.STB, "10")], gi, { inputs: INPUTS }), graph: gi, query: q({ by: "issuer" }, "concentration"), now: NOW, self: "/x" });
  check("issuer unknown: one 'Issuer unknown' row, no index value over it", ie.data.flags.includes("issuer_unknown") && ie.data.rows[0].label === "Issuer unknown" &&
    D.cmp(ie.data.index.value, "0") === 0 && D.cmp(ie.data.index.excluded_share, "1") === 0, ie.data);

  // Historical as-of.
  const h = lookthroughEnvelope({ result: LT, graph: GRAPH, query: q({ as_of: "2026-05-01T00:00:00Z" }), now: NOW, self: "/x" });
  check("historical as-of: flagged, meta.as_of is the requested time", h.data.flags.includes("historical") && h.meta.as_of === "2026-05-01T00:00:00.000Z");
  const fut = lookthroughEnvelope({ result: LT, graph: GRAPH, query: q({ as_of: "2030-01-01T00:00:00Z" }), now: NOW, self: "/x" });
  check("a future as-of is clamped to now and not historical", !fut.data.flags.includes("historical") && fut.meta.as_of === new Date(NOW).toISOString());

  // Empty, unavailable, all reads failed.
  const empty = lookThrough([], GRAPH, { inputs: INPUTS });
  const ee = lookthroughEnvelope({ kind: "concentration", result: empty, graph: GRAPH, query: q({ by: "issuer" }, "concentration"), now: NOW, self: "/x" });
  check("empty portfolio: status empty, no rows, no index, no sample", ee.status === "empty" && ee.data.rows.length === 0 && ee.data.index === null);
  const ne = lookthroughEnvelope({ result: null, portfolio_id: "prt_fx1", query: q(), now: NOW, self: "/x" });
  check("not computed: status unavailable with a reason, no figure", ne.status === "unavailable" && ne.data.reason && !("nodes" in ne.data));
  const failed = lookThrough([{ ...row("pos_f", A.STB, null), read: "failed", quantity: null }], GRAPH, { inputs: INPUTS });
  const fe = lookthroughEnvelope({ result: failed, graph: GRAPH, query: q(), now: NOW, self: "/x" });
  check("every read failed: status unavailable, valued total is not shown as a holding", fe.status === "unavailable" && fe.data.legs[0].value === null, fe.status);
  const fl = lookthroughFlags(LT, { graph: GRAPH });
  check("flags are words of the published vocabulary, in its order", fl.every((f, i) => FLAGS.includes(f) && (i === 0 || FLAGS.indexOf(fl[i - 1]) < FLAGS.indexOf(f))), fl);
}

/* ---------- stored runs (proposed tables) ---------- */
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const PROPOSED = readFileSync(new URL("./fixtures/portfolio-d1/proposed-portfolios.sql", import.meta.url), "utf8");
let seed = 0;
const random = () => { const b = new Uint8Array(16); seed++; for (let i = 0; i < 16; i++) b[i] = (seed * 41 + i * 7) & 255; return b; };
function fresh() {
  const db = new D1(MIGRATIONS);
  db.db.exec(PROPOSED);
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES
    ('usr_a', '0x00000000000000000000000000000000000000a1', 1, 1), ('usr_b', '0x00000000000000000000000000000000000000b2', 1, 1)`);
  return { db, store: new D1PortfolioStore(db, { clock: () => 1_780_000_000_000, random }) };
}
const count = (db, t, where = "1") => db.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${where}`).get().n;
{
  const { db, store } = fresh();
  const p = (await store.createPortfolio("usr_a", { name: "Fixture" })).portfolio;
  const G = { registry_version: INPUTS.registry_version, graph: GRAPH };
  const args = { rows: ROWS, graph: G, price_snapshot_id: INPUTS.price_snapshot_id, as_of: "2026-06-01T23:00:00Z" };
  const s1 = await store.saveLookthroughRun("usr_a", p.portfolio_id, args);
  check("save: a run with one exposure row per leg", s1.ok && /^lkr_[0-9a-f]{26}$/.test(s1.run_id) && !s1.already_stored &&
    count(db, "portfolio_exposures") === s1.result.legs.length && s1.lookthrough_id === LT.lookthrough_id, s1.ok ? s1.run_id : s1);
  const legsBefore = count(db, "portfolio_exposures");
  const s2 = await store.saveLookthroughRun("usr_a", p.portfolio_id, { ...args, rows: [...ROWS].reverse() });
  check("save again (any row order): same run id, nothing more written", s2.run_id === s1.run_id && s2.already_stored &&
    count(db, "portfolio_lookthrough_runs") === 1 && count(db, "portfolio_exposures") === legsBefore);
  const ld = await store.loadLookthroughRun("usr_a", s1.run_id);
  check("load: legs identical to the computed run, exact decimals as TEXT", ld.ok && eq(ld.result.legs, LT.legs) && eq(ld.result.totals, LT.totals));
  check("load → concentration read identical to the live one (reproducible rows)",
    ["issuer", "underlying", "bridge"].every((by) => canonicalJson(concentrationData(ld.result, by, { graph: GRAPH })) === canonicalJson(concentrationData(LT, by, { graph: GRAPH }))));
  const rc = await store.recomputeLookthroughRun("usr_a", s1.run_id, { graph: async (v) => (v === G.registry_version ? G : null) });
  check("recompute from stored inputs: identical rows and lookthrough_id", rc.ok && rc.identical && rc.differing_legs === 0 && rc.lookthrough_id === s1.lookthrough_id, rc);
  const changed = { ...GRAPH, [A.RCPT]: { relation: "receipt_for", to: [edge(A.STB, "0.6"), edge(A.GVT, "0.4")] } };
  const rc2 = await store.recomputeLookthroughRun("usr_a", s1.run_id, { graph: async () => ({ registry_version: G.registry_version, graph: changed }) });
  check("recompute under a changed graph is reported as not identical", rc2.ok && !rc2.identical && rc2.differing_legs > 0, rc2);
  check("recompute without the registry: 422 insufficient_inputs", (await store.recomputeLookthroughRun("usr_a", s1.run_id, { graph: async () => null })).http === 422);
  check("owner scoping: another user gets 404 on load, recompute, save and latest",
    (await store.loadLookthroughRun("usr_b", s1.run_id)).http === 404 && (await store.recomputeLookthroughRun("usr_b", s1.run_id, { graph: async () => G })).http === 404 &&
    (await store.saveLookthroughRun("usr_b", p.portfolio_id, args)).http === 404 && (await store.latestLookthroughRun("usr_b", p.portfolio_id)).http === 404);
  const dump = JSON.stringify([db.db.prepare("SELECT * FROM portfolio_lookthrough_runs").all(), db.db.prepare("SELECT * FROM portfolio_exposures").all()]);
  check("stored privacy: no raw ref, label or plain holder ref in either table", !dump.includes(SECRET.raw) && !dump.includes(SECRET.label) && !dump.includes(SECRET.holder));
  const s3 = await store.saveLookthroughRun("usr_a", p.portfolio_id, { ...args, as_of: "2026-06-03T00:00:00Z" });
  const lt1 = await store.latestLookthroughRun("usr_a", p.portfolio_id, { as_of: "2026-06-02T00:00:00Z" });
  const lt2 = await store.latestLookthroughRun("usr_a", p.portfolio_id, {});
  const lt0 = await store.latestLookthroughRun("usr_a", p.portfolio_id, { as_of: "2026-01-01T00:00:00Z" });
  check("latest run at or before as-of (historical read)", lt1.run.run_id === s1.run_id && lt2.run.run_id === s3.run_id && lt0.ok && lt0.run === null);
  check("bad inputs refused: as_of, rows, registry", (await store.saveLookthroughRun("usr_a", p.portfolio_id, { ...args, as_of: "x" })).http === 400 &&
    (await store.saveLookthroughRun("usr_a", p.portfolio_id, { ...args, rows: null })).http === 400 &&
    (await store.saveLookthroughRun("usr_a", p.portfolio_id, { ...args, graph: null })).http === 422);
  const lateG = { registry_version: "reg_late", graph: { ...GRAPH, [A.WSTB]: { ...GRAPH[A.WSTB], to: GRAPH[A.WSTB].to.map((e) => ({ ...e, as_of: "2026-06-02T00:00:00Z" })) } } };
  const before = await store.saveLookthroughRun("usr_a", p.portfolio_id, { ...args, graph: lateG });
  const after = await store.saveLookthroughRun("usr_a", p.portfolio_id, { ...args, graph: lateG, as_of: "2026-06-02T00:00:00Z" });
  const wrapped = (r) => r.result.legs.filter((l) => l.path[0] === A.WSTB && l.value != null);
  check("a link recorded after the run's as_of is not followed: its value stays opaque and the total holds",
    wrapped(before).every((l) => l.status === "opaque") && wrapped(after).some((l) => l.underlying_id === A.STB) && before.result.totals.valued === after.result.totals.valued, before.result?.totals);
  check("…and recomputing that run gives the same rows", (await store.recomputeLookthroughRun("usr_a", before.run_id, { graph: async () => lateG })).identical);
  const d = await store.deletePortfolio("usr_a", p.portfolio_id);
  check("delete portfolio removes its runs and exposures", d.ok && count(db, "portfolio_lookthrough_runs") === 0 && count(db, "portfolio_exposures") === 0);
  const q2 = (await store.createPortfolio("usr_b", { name: "B" })).portfolio;
  await store.saveLookthroughRun("usr_b", q2.portfolio_id, args);
  db.db.exec("DELETE FROM users WHERE id = 'usr_b'");
  check("deleting the user removes their runs and exposures", count(db, "portfolio_lookthrough_runs") === 0 && count(db, "portfolio_exposures") === 0);
}
{
  const files = [...loadDir(MIGRATIONS), { name: "9999_proposed-portfolios.sql", sql: PROPOSED }];
  const r = checkPopulatedUpgrade(files);
  const mine = r.steps.find((s) => s.name === "9999_proposed-portfolios.sql");
  check("populated upgrade: the proposal applies after every migration on main with no lost row or changed probe", mine?.ok && !r.errors.length, { mine, errors: r.errors });
}

const failedChecks = results.filter((r) => !r.ok);
console.log(`\n${results.length - failedChecks.length}/${results.length} passed`);
if (failedChecks.length) process.exit(1);
