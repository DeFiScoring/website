// Portfolio position status, look-through and concentration (#229 / #230).
//
// Pure module, no worker or D1. The graph, ids, holders and values are
// invented. They describe no real asset, issuer, bridge or wallet.
import * as D from "../worker/lib/decimal.js";
import {
  POSITION_STATUS, normalizePosition, dedupePositions, lookThrough, concentration,
} from "../worker/lib/lookthrough.js";
import { runScenario } from "../worker/lib/scenarios.js";
import { hhi as libHhi } from "../worker/lib/concentration.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throws = (fn, T = TypeError) => { try { fn(); return false; } catch (e) { return e instanceof T; } };

/* ---------- synthetic graph ---------- */
const S = "ast_s1", W = "ast_w1", T = "ast_t1", SB = "ast_sb1", R = "ast_r1", N = "ast_n1", P = "ast_p1";
const C1 = "ast_c1", C2 = "ast_c2";
const DEEP = ["ast_d1", "ast_d2", "ast_d3", "ast_d4", "ast_d5", "ast_d6"];
const ISSUER = "ent_e1", BRIDGE = "ent_b2";
const edge = (asset_id, share, extra = {}) => ({ asset_id, share, as_of: "2026-01-01", source: "fixture", status: "observed", ...extra });

const GRAPH = {
  [S]: { issuer_id: ISSUER, class: "stablecoin", custodian_id: "ent_k1", label: "Synthetic stable" },
  [T]: { issuer_id: ISSUER, class: "tokenized_fund" },
  [N]: {},
  [W]: { relation: "wraps", to: [edge(S, "1")] },
  [SB]: { relation: "bridged_from", to: [edge(S, "1", { bridge_id: BRIDGE })] },
  [R]: { relation: "receipt_for", to: [edge(S, "0.6"), edge(T, "0.4")] },
  [P]: { relation: "lp_of", to: [edge(S, "0.5"), edge(T, "0.5", { status: "unavailable" })] },
  [C1]: { relation: "wraps", to: [edge(C2, "1")] },
  [C2]: { relation: "wraps", to: [edge(C1, "1")] },
};
for (let i = 0; i < DEEP.length - 1; i++) GRAPH[DEEP[i]] = { relation: "wraps", to: [edge(DEEP[i + 1], "1")] };

const HOLDER = "h:alpha-opaque";
const ADDRESS = "0xdeadbeef00000000000000000000000000c0ffee";
const row = (position_id, asset_id, quantity, value, extra = {}) => ({
  position_id, source_id: "src_addr", holder_ref: HOLDER, chain: "eip155:1", asset_id, quantity, value,
  raw_ref: `${ADDRESS}:${asset_id}`, label: "My savings", read: "ok", ...extra,
});
const ROWS = [
  row("p01", S, "1000", "1000"),
  row("p02", W, "500", "500.5"),
  row("p03", T, "25", "250"),
  row("p04", SB, "300", "300", { chain: "eip155:10" }),
  row("p05", R, "10", "1000"),
  row("p06", C1, "1", "100"),
  row("p07", DEEP[0], "7", "70"),
  row("p08", N, "3", "30"),
  row("p09", S, "5", null, { holder_ref: "h:beta" }),       // unpriced
  row("p10", null, "12", null, { raw_ref: `${ADDRESS}:unknown-contract` }), // unknown asset
  row("p11", S, null, null, { read: "failed", source_id: "src_wallet", holder_ref: "h:gamma" }), // read failed
  row("p12", S, "1000", "1000", { source_id: "src_wallet" }),              // same holding via a wallet ref
  row("p13", P, "2", "200"),
  row("p14", T, "0", null, { holder_ref: "h:beta" }),       // observed zero
];
const INPUTS = { registry_version: "reg-fixture-1", price_snapshot_id: "snap_prices_a" };
const lt = lookThrough(ROWS, GRAPH, { inputs: INPUTS });
const legsOf = (pos) => lt.legs.filter((l) => l.position_id === pos);
const row_ = (c, k) => c.rows.find((r) => r.key === k);

/* ---------- position status (#229) ---------- */
{
  const st = Object.fromEntries(ROWS.map((r) => [r.position_id, normalizePosition(r).status]));
  check("typed statuses: observed, unpriced, unknown_asset, unavailable, observed_zero",
    st.p01 === "observed" && st.p09 === "unpriced" && st.p10 === "unknown_asset" && st.p11 === "unavailable" && st.p14 === "observed_zero", st);
  const failed = normalizePosition(ROWS[10]);
  check("a failed read is unavailable: never a zero quantity or a zero value",
    failed.quantity === null && failed.value === null, failed);
  const big = normalizePosition(row("px", S, "123456789012345678901234.000000000000000001", "1"));
  check("quantities beyond double precision round-trip exactly as strings",
    big.quantity === "123456789012345678901234.000000000000000001", big.quantity);
  check("stale prices keep their value with status stale",
    normalizePosition(row("py", S, "1", "1", { stale: true })).status === POSITION_STATUS.STALE);
  check("a negative quantity is refused", throws(() => normalizePosition(row("pz", S, "-1", "1"))));
  check("a float quantity or value is refused", throws(() => normalizePosition(row("pz", S, 1, "1"))) &&
    throws(() => normalizePosition(row("pz", S, "1", 1))));
  check("a ticker in place of a canonical id is refused", throws(() => normalizePosition(row("pz", "USDC", "1", "1"))));
}

/* ---------- duplicates ---------- */
{
  check("the same holding via two sources is counted once (p12 duplicate of p01)",
    eq(lt.duplicates, [{ position_id: "p12", source_id: "src_wallet", duplicate_of: "p01" }]) &&
    legsOf("p12").length === 0 && lt.totals.duplicate_count === 1, lt.duplicates);
  const other = dedupePositions([normalizePosition(row("q1", S, "1", "1")), normalizePosition(row("q2", S, "1", "1", { holder_ref: "h:beta" }))]);
  const better = dedupePositions([normalizePosition(row("a1", S, null, null, { read: "failed" })), normalizePosition(row("b2", S, "1", "1"))]);
  check("a failed read never displaces a good read of the same holding",
    eq(better.kept.map((p) => p.position_id), ["b2"]) && better.duplicates[0].duplicate_of === "b2", better);
  // Two loans on one asset and a plain holding of it, from one source; then the same loans from a second source.
  const loan = (id, value, collateral_value, debt_value, extra = {}) => normalizePosition(row(id, S, "1", value, { lending: { collateral_value, debt_value, liquidation_threshold: "0.8" }, ...extra }));
  const mine = [loan("l1", "100", "200", "100"), loan("l2", "10", "100", "90"), normalizePosition(row("h1", S, "5", "500"))];
  const kept = (rows) => dedupePositions(rows).kept.map((p) => p.position_id).join();
  check("a loan is never dropped for another loan on the same asset, nor for a holding of it", kept(mine) === "h1,l1,l2" && kept([mine[0], loan("l3", "100", "200", "100")]) === "l1,l3", dedupePositions(mine));
  check("the same loan from a second source counts once; one with other figures stays", kept([...mine, loan("m1", "100", "200.0", "100", { source_id: "src_wallet" })]) === "h1,l1,l2" && kept([...mine, loan("m2", "50", "200", "150", { source_id: "src_wallet" })]) === "h1,l1,l2,m2", null);
  const two = { [S]: { relation: "bridged_from", to: ["ent_x1", "ent_x2"].map((bridge_id) => ({ asset_id: "ast_z9", share: "0.5", status: "observed", bridge_id })) } };
  check("two bridges between the same assets stay two edges", lookThrough([row("p", S, "1", "100")], two).edges.length === 2, null);
  check("a negative share is refused", throws(() => lookThrough([row("p", S, "1", "100")], { [S]: { relation: "wraps", to: [{ asset_id: "ast_z8", share: "1.5", status: "observed" }, { asset_id: "ast_z9", share: "-0.5", status: "observed" }] } }), RangeError), null);
  check("different holders of one asset are not duplicates", other.duplicates.length === 0 && other.kept.length === 2);
}

/* ---------- look-through (#230 acceptance fixtures) ---------- */
{
  const u = concentration(lt, "underlying", GRAPH);
  check("wrapper: exposure to the underlying counts direct + wrapped + bridged + receipt + LP once each (2500.5)",
    row_(u, S).value === "2500.5" && row_(u, S).positions === 5, row_(u, S));
  check("wrapper: the wrapper itself is not a row (no double count)", !row_(u, W) && !row_(u, SB) && !row_(u, R));
  check("conservation: look-through total equals valued positions exactly (3450.5)",
    lt.totals.valued === "3450.5" && lt.totals.positions_valued === "3450.5" &&
    D.sum(u.rows.map((r) => r.value)) === "3450.5", lt.totals);
  const iss = concentration(lt, "issuer", GRAPH);
  check("shared issuer: one row combining both tokens (2500.5 + 650) with paths to each",
    row_(iss, ISSUER).value === "3150.5" && row_(iss, ISSUER).paths.includes(`p03:${T}`) &&
    row_(iss, ISSUER).paths.includes(`p01:${S}`), row_(iss, ISSUER));
  const br = concentration(lt, "bridge", GRAPH);
  check("bridged: under the canonical asset in 'underlying' and under the bridge in 'bridge'",
    row_(u, S).paths.includes(`p04:${SB}>${S}`) && row_(br, BRIDGE).value === "300" &&
    row_(br, "not_bridged").value === "2880.5" && br.index === null, br.rows);
  check("receipt whose reserve includes another held asset: split 600 / 400 exactly",
    eq(legsOf("p05").map((l) => [l.underlying_id, l.value]), [[S, "600"], [T, "400"]]), legsOf("p05"));
  check("cycle: terminates, flagged, value kept as opaque",
    eq(lt.guards.cycles, [[C1, C2, C1]]) && eq(legsOf("p06").map((l) => [l.status, l.value]), [["opaque", "100"]]), legsOf("p06"));
  check("depth: a five-level chain stops at max depth 4, flagged, value kept as opaque",
    lt.guards.max_depth_hit && legsOf("p07").length === 1 && legsOf("p07")[0].status === "opaque" &&
    legsOf("p07")[0].value === "70" && legsOf("p07")[0].reason === "max_depth", legsOf("p07"));
  check("an unavailable edge keeps its share opaque (LP: 100 to S, 100 opaque)",
    eq(legsOf("p13").map((l) => [l.path.at(-1), l.status, l.value]), [[S, "observed", "100"], ["opaque", "opaque", "100"]]), legsOf("p13"));
  check("an asset with no relationships is its own underlying", eq(legsOf("p08").map((l) => [l.underlying_id, l.direct]), [[N, true]]));
  check("lineage: each look-through leg records its edges with share, as-of and source",
    legsOf("p04")[0].lineage.length === 1 && legsOf("p04")[0].lineage[0].share === "1" &&
    legsOf("p04")[0].lineage[0].as_of === "2026-01-01" && legsOf("p04")[0].bridges[0] === BRIDGE, legsOf("p04"));
  check("unpriced leg: listed, never valued", legsOf("p09").length === 1 && legsOf("p09")[0].value === null &&
    legsOf("p09")[0].status === "unpriced");
  check("unknown asset and failed read are listed with no value",
    legsOf("p10")[0].status === "unknown_asset" && legsOf("p10")[0].value === null &&
    legsOf("p11")[0].status === "unavailable" && legsOf("p11")[0].value === null);
  check("shares summing to more than 1 are refused",
    throws(() => lookThrough([row("z", "ast_z1", "1", "1")], { ast_z1: { to: [edge(S, "0.6"), edge(T, "0.6")] } }), RangeError));
}

/* ---------- concentration denominator and index ---------- */
{
  for (const by of ["underlying", "issuer", "bridge", "custodian", "chain", "class"]) {
    const c = concentration(lt, by, GRAPH);
    const ok = c.denominator.valued === "3450.5" && c.denominator.opaque === "270" &&
      c.denominator.unpriced === 1 && c.denominator.unknown === 1 && c.denominator.unavailable === 1 &&
      c.denominator.duplicates === 1 && D.sum(c.rows.map((r) => r.value)) === "3450.5";
    check(`${by}: denominator states valued, opaque, unpriced, unknown, unavailable; rows sum to it`, ok, c.denominator);
  }
  const iss = concentration(lt, "issuer", GRAPH);
  check("opaque value is its own row with its share", row_(iss, "opaque").value === "270" &&
    row_(iss, "opaque").share_of_valued === D.div("270", "3450.5", 12), row_(iss, "opaque"));
  check("HHI states formula and excluded share; computed over identified rows only",
    iss.index.name === "HHI" && iss.index.formula.includes("excluded") &&
    iss.index.value === D.round(D.mul(row_(iss, ISSUER).share_of_valued, row_(iss, ISSUER).share_of_valued), 12) &&
    iss.index.excluded_share === D.add(row_(iss, "opaque").share_of_valued, row_(iss, "unknown").share_of_valued), iss.index);
  const ch = concentration(lt, "chain", GRAPH);
  check("chain concentration (eip155:10 holds the bridged 300)", row_(ch, "eip155:10").value === "300", ch.rows);
  check("an unknown dimension is refused", throws(() => concentration(lt, "country", GRAPH)));
}

/* ---------- empty, privacy, determinism ---------- */
{
  const empty = lookThrough([], GRAPH);
  const c = concentration(empty, "issuer", GRAPH);
  check("empty portfolio: no rows, zero valued, no index, no demo holdings substituted",
    empty.legs.length === 0 && c.rows.length === 0 && c.denominator.valued === "0" && c.index === null, c);
  const text = JSON.stringify(lt) + JSON.stringify(["underlying", "issuer", "bridge", "chain"].map((b) => concentration(lt, b, GRAPH)));
  check("privacy: no address, holder reference or user label appears in any output",
    !text.includes(ADDRESS) && !text.includes("deadbeef") && !text.includes(HOLDER) && !text.includes("h:beta") && !text.includes("h:gamma") && !text.includes("My savings"),
    [ADDRESS, HOLDER, "My savings"].filter((s) => text.includes(s)));
  const again = lookThrough([...ROWS].reverse(), GRAPH, { inputs: INPUTS });
  check("reproducible: reordered input gives identical legs and lookthrough_id",
    eq(again, lt) && /^lkt_[0-9a-f]{32}$/.test(lt.lookthrough_id), again.lookthrough_id);
  check("inputs are recorded", eq(lt.inputs, INPUTS));
  const otherSnap = lookThrough(ROWS, GRAPH, { inputs: { ...INPUTS, price_snapshot_id: "snap_prices_b" } });
  check("a different price snapshot gives a different lookthrough_id", otherSnap.lookthrough_id !== lt.lookthrough_id);
}

/* ---------- plugs into the #231 scenario engine ---------- */
{
  const r = runScenario({
    template_id: "peg_loss", template_version: 1, subject: { type: "portfolio", id: "pf_fixture" },
    as_of: "2026-01-01T00:00:00Z", parameters: { asset_id: S },
  }, { snapshot_ids: [INPUTS.price_snapshot_id], registry_version: INPUTS.registry_version, legs: lt.legs });
  const m = (k) => r.run.results.find((x) => x.metric === k);
  check("peg loss on the look-through: each path to S once (2500.5), unpriced excluded, run partial",
    r.ok && m("affected_exposure").value === "2500.5" && r.run.affected.length === 5 &&
    r.run.excluded.some((e) => e.position_id === "p09") && r.run.status === "partial", r);
  check("peg loss share uses the full valued denominator including opaque (2500.5 / 3450.5)",
    m("concentration_share_before").value === D.div("2500.5", "3450.5", 12), m("concentration_share_before"));
}

/* ---------- shared concentration library equivalence (#513) ---------- */
{
  // concentration() keeps exact decimal strings and is not delegated (docs/data-contracts/attribution.md).
  // The library's float HHI over the same identified shares, rounded to the same 12 places, gives the same value.
  const dims = ["underlying", "issuer", "custodian", "chain", "class"];
  const pairs = dims.map((by) => {
    const c = concentration(lt, by, GRAPH);
    const ids = c.rows.filter((r) => !["opaque", "unknown"].includes(r.key)).map((r) => Number(r.share_of_valued));
    return { by, helper: c.index.value, lib: Math.round(libHhi(ids, 1) * 1e12) / 1e12 };
  });
  check("#513 equivalence: look-through HHI equals the shared library's HHI (12 places) for every non-bridge dimension",
    pairs.every((p) => Number(p.helper) === p.lib), pairs);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
