// Portfolio import validation and the read-only analysis adapter (#229, #230,
// #231): exact decimal quantities, no ticker resolution, provenance per row,
// no look-ahead pricing, no double count, frozen output with explicit
// uncertainty, and one golden scenario output.
//
// Every asset, address, file and price is invented. No network, no D1.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as D from "../worker/lib/decimal.js";
import { parseImportFile, validateImport, mergeConfirmedLots, exportCsv, DEFAULT_LIMITS } from "../worker/lib/portfolio-import.js";
import { analyzePortfolio, readOnly, ReadOnlyViolation } from "../worker/lib/portfolio-analysis.js";
import { SCENARIO_DISCLAIMER } from "../worker/lib/scenarios.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const GOLDEN = fileURLToPath(new URL("./fixtures/portfolio-analysis/peg-loss.golden.json", import.meta.url));

/* ---------- fixtures ---------- */
const A = {
  STAB: "ast_stab1", WSTAB: "ast_wstab1", STABB: "ast_stabb1", GOV: "ast_gvt1", OTHER: "ast_stab2",
};
const ADDR = (n) => "0x" + String(n).repeat(40).slice(0, 40);
const ASSETS = [
  { asset_id: A.STAB, chain: "ethereum", contract: ADDR("a1"), symbol: "STB", label: "Stable One" },
  { asset_id: A.WSTAB, chain: "ethereum", contract: ADDR("b2"), symbol: "wSTB", label: "Wrapped Stable One" },
  { asset_id: A.STABB, chain: "arbitrum", contract: ADDR("c3"), symbol: "STB", label: "Stable One (bridged)" },
  { asset_id: A.GOV, chain: "ethereum", contract: ADDR("d4"), symbol: "GOV", label: "Gov token" },
  { asset_id: A.OTHER, chain: "ethereum", contract: ADDR("e5"), symbol: "STB2", label: "Stable Two" },
];
const resolver = {
  byId: (id) => ASSETS.find((a) => a.asset_id === id) ?? null,
  byContract: (chain, c) => ASSETS.find((a) => a.chain === chain && a.contract === c) ?? null,
  bySymbol: (s) => ASSETS.filter((a) => a.symbol === s),
};
const CTX = { source_id: "src_file1", chains: ["ethereum", "arbitrum"], resolver };
const HIGH = "123456789.123456789123456789";

const CSV = [
  "asset_id,chain,contract,symbol,quantity,label,as_of",
  `${A.STAB},,,,1000,"Treasury, cold",2026-06-01`,
  `,ethereum,${ADDR("b2")},,500,,`,
  `,arbitrum,${ADDR("c3")},,250.5,,`,
  `${A.GOV},,,,${HIGH},,`,
  `,ethereum,${ADDR("ff")},,7,,`,
].join("\n") + "\n";

/* ---------- parsing ---------- */
{
  const p = parseImportFile("﻿" + CSV, { format: "csv" });
  check("CSV parses with BOM and a quoted comma", p.ok && p.rows.length === 5 && p.rows[0].label === "Treasury, cold", p);
  check("file hash is recorded", /^[0-9a-f]{64}$/.test(p.file_sha256));
  check("unknown column is refused", parseImportFile("ticker,quantity\nX,1\n", { format: "csv" }).error === "invalid_format");
  check("missing quantity column is refused", parseImportFile("asset_id\nast_stab1\n", { format: "csv" }).reason === "quantity_column_required");
  check("unterminated quote is refused", parseImportFile('quantity,label\n1,"abc\n', { format: "csv" }).reason === "unterminated_quote");
  const big = parseImportFile("x".repeat(DEFAULT_LIMITS.max_bytes + 1), { format: "csv" });
  check("oversized file → 413 file_too_large", big.error === "file_too_large" && big.http === 413, big);
  const many = parseImportFile("quantity\n" + "1\n".repeat(11), { format: "csv", limits: { max_bytes: 1e6, max_rows: 10 } });
  check("too many rows → 413", many.error === "file_too_large" && many.max_rows === 10, many);
  const j = parseImportFile(JSON.stringify([{ asset_id: A.STAB, quantity: 1.5 }]), { format: "json" });
  const jv = validateImport(j.rows, CTX);
  check("JSON number quantity is refused (already rounded by JSON.parse)",
    !jv.ok && jv.rows[0].code === "must_be_string", jv);
}

/* ---------- validation ---------- */
const parsed = parseImportFile(CSV, { format: "csv" });
const imported = validateImport(parsed.rows, { ...CTX, file_sha256: parsed.file_sha256 });
{
  check("valid file imports five positions", imported.ok && imported.positions.length === 5, imported);
  const gov = imported.positions.find((p) => p.asset_id === A.GOV);
  check("high-precision quantity kept byte for byte", gov.quantity === HIGH, gov.quantity);
  const unk = imported.positions.find((p) => p.provenance.row === 5);
  check("unresolved contract kept as unknown (asset_id null), not dropped", unk.asset_id === null && unk.raw_ref === `ethereum:${ADDR("ff")}`, unk);
  check("…and warned", imported.warnings.some((w) => w.code === "unknown_asset" && w.row === 5));
  check("every position carries source, row, raw ref and file hash",
    imported.positions.every((p) => p.provenance.source_id === "src_file1" && p.provenance.row >= 1 && p.provenance.file_sha256 === parsed.file_sha256));
  const again = validateImport(parseImportFile(CSV, { format: "csv" }).rows, CTX);
  check("position ids are deterministic (re-import writes the same ids)", eq(again.positions.map((p) => p.position_id), imported.positions.map((p) => p.position_id)));

  const out = exportCsv(imported.positions);
  const back = validateImport(parseImportFile(out, { format: "csv" }).rows, CTX);
  check("import → export → import round-trips every quantity exactly",
    back.ok && eq(back.positions.map((p) => p.quantity), imported.positions.map((p) => p.quantity)), out);

  const bad = validateImport(parseImportFile([
    "asset_id,chain,contract,quantity",
    `${A.STAB},,,-5`,
    `${A.STAB},,,1e3`,
    `,,,4`,
    `,ethereum,0x12,1`,
    `${A.STAB},,,2`,
  ].join("\n"), { format: "csv" }).rows, CTX);
  check("bad rows → 400 invalid_row with row numbers; nothing imported",
    !bad.ok && bad.http === 400 && bad.error === "invalid_row" && !bad.positions &&
    eq(bad.rows.map((r) => [r.row, r.code]), [[1, "negative"], [2, "not_decimal"], [3, "identifier_required"], [4, "not_an_address"]]), bad);

  const chainOnly = validateImport(parseImportFile(`chain,contract,quantity\nsolana,${ADDR("a1")},1\n`, { format: "csv" }).rows, CTX);
  check("only unsupported chain → 422 unsupported_chain", chainOnly.http === 422 && chainOnly.error === "unsupported_chain", chainOnly);
  const badDate = validateImport([{ row: 1, asset_id: A.STAB, quantity: "1", as_of: "June 1st" }], CTX);
  check("non-ISO as_of is a row error", !badDate.ok && badDate.rows[0].code === "not_iso8601");
}

/* ---------- never resolve by ticker; duplicates need confirmation ---------- */
{
  const two = validateImport([{ row: 1, symbol: "STB", quantity: "3" }], CTX);
  check("symbol with two matches needs a choice and lists both", two.ok && two.positions.length === 0 &&
    eq(two.needs_choice[0].candidates.map((c) => c.asset_id), [A.STAB, A.STABB]) && two.requires_confirmation, two);
  const one = validateImport([{ row: 1, symbol: "GOV", quantity: "3" }], CTX);
  check("symbol with one match is still not auto-resolved", one.positions.length === 0 && one.needs_choice[0].candidates.length === 1, one);
  const dup = validateImport([
    { row: 1, asset_id: A.STAB, quantity: "10.5" },
    { row: 2, chain: "ethereum", contract: ADDR("a1"), quantity: "0.25" },
  ], CTX);
  check("two rows for one asset are both kept and flagged", dup.positions.length === 2 &&
    dup.warnings.some((w) => w.code === "duplicate_asset" && eq(w.rows, [1, 2])) && dup.requires_confirmation, dup);
  const merged = mergeConfirmedLots(dup.positions);
  check("confirmed lots merge to the exact sum with both rows in provenance",
    merged.length === 1 && merged[0].quantity === "10.75" && eq(merged[0].provenance.rows, [1, 2]), merged);
  check("a clean file needs no confirmation", imported.requires_confirmation === false);
}

/* ---------- read-only reader fixture ---------- */
const GRAPH = {
  [A.WSTAB]: { relation: "wraps", issuer_id: "ent_ssr1", label: "Wrapped Stable One",
    to: [{ asset_id: A.STAB, share: "1", as_of: "2026-06-01T00:00:00Z", source: "registry", status: "observed" }] },
  [A.STABB]: { relation: "bridged_from", issuer_id: "ent_ssr1", label: "Stable One (bridged)",
    to: [{ asset_id: A.STAB, share: "1", as_of: "2026-06-01T00:00:00Z", source: "registry", status: "observed", bridge_id: "ent_brg1" }] },
  [A.STAB]: { issuer_id: "ent_ssr1", label: "Stable One", class: "stablecoin" },
  [A.GOV]: { issuer_id: "ent_ssr2", label: "Gov token", class: "governance" },
  ent_ssr1: { label: "Issuer One" }, ent_brg1: { label: "Bridge One" },
};
const AS_OF = "2026-06-02T00:00:00Z";
const PRICES = {
  snap_1: { snapshot_id: "snap_1", as_of: "2026-06-01T23:00:00Z", prices: {
    [A.STAB]: { price: "1", as_of: "2026-06-01T23:00:00Z", source: "fixture" },
    [A.WSTAB]: { price: "1.02", as_of: "2026-06-01T23:00:00Z", source: "fixture" },
    [A.STABB]: { price: "0.999", as_of: "2026-06-01T23:00:00Z", source: "fixture" },
  } },
  snap_late: { snapshot_id: "snap_late", as_of: "2026-06-02T01:00:00Z", prices: {
    [A.STAB]: { price: "1", as_of: "2026-06-02T01:00:00Z", source: "fixture" },
    [A.WSTAB]: { price: "1.02", as_of: "2026-05-30T00:00:00Z", source: "fixture" },
  } },
};
// An address source whose read failed: never a zero, never a value.
const FAILED = { position_id: "pos_addrfail", source_id: "src_addr1", holder_ref: "0xholder", chain: "ethereum",
  asset_id: A.STAB, quantity: "0", read: "failed", provenance: { source_id: "src_addr1", raw_ref: "address-scan" } };

class Reader {
  constructor() {
    this.positions = [...imported.positions, FAILED];
    this.writes = 0;
  }
  async getPortfolio(id) { return id === "prt_fixture1" ? { portfolio_id: id, base_currency: "USD", name: "Fixture" } : null; }
  async listPositions() { return this.positions; }
  async getPrices(id) { return PRICES[id] ?? null; }
  async getGraph(v) { return v === "reg_2026_06_01" ? { registry_version: v, graph: GRAPH } : null; }
  // Write methods a D1-backed object would also have: the adapter must never reach them.
  async insertPosition() { this.writes++; }
  async run() { this.writes++; }
}
const OPTS = { portfolio_id: "prt_fixture1", as_of: AS_OF, price_snapshot_id: "snap_1", registry_version: "reg_2026_06_01" };
const PEG = { template_id: "peg_loss", template_version: 1, parameters: { asset_id: A.STAB } };

{
  const reader = new Reader();
  const before = JSON.stringify(reader.positions);
  const res = await analyzePortfolio(reader, { ...OPTS, scenario: PEG });
  check("analysis runs", res.ok, res);
  const a = res.analysis;
  check("no write method was reached", reader.writes === 0);
  check("source data unchanged after analysis", JSON.stringify(reader.positions) === before);
  let blocked = false;
  try { await readOnly(reader).insertPosition({}); } catch (e) { blocked = e instanceof ReadOnlyViolation; }
  check("the guard refuses a write method", blocked);
  let setBlocked = false;
  try { readOnly(reader).positions = []; } catch (e) { setBlocked = e instanceof ReadOnlyViolation; }
  check("the guard refuses assignment", setBlocked);

  // Hand computation: 1000×1 + 500×1.02 + 250.5×0.999 = 1000 + 510 + 250.2495
  check("valued total is exact (gov token unpriced, unknown and failed excluded)", a.totals.valued === "1760.2495", a.totals);
  check("unpriced, unknown and unavailable are counted",
    a.totals.unpriced_count === 1 && a.totals.unknown_count === 1 && a.totals.unavailable_count === 1, a.totals);
  const failedLeg = a.lookthrough.legs.find((l) => l.position_id === "pos_addrfail");
  check("failed read is unavailable with null value, never zero", failedLeg.status === "unavailable" && failedLeg.value === null, failedLeg);
  const codes = a.uncertainty.map((u) => u.code);
  check("uncertainty lists unpriced, unknown and unavailable",
    ["unpriced_positions", "unknown_assets", "unavailable_reads"].every((c) => codes.includes(c)), codes);

  const under = a.concentration.underlying.rows.find((r) => r.key === A.STAB);
  check("underlying: direct + wrapped + bridged counted once each, in one row",
    under.value === "1760.2495" && under.positions === 3 && under.paths.length === 3, under);
  const sumRows = D.sum(a.concentration.underlying.rows.map((r) => r.value));
  check("conservation: underlying rows sum to the valued total", sumRows === a.totals.valued, sumRows);
  const bridge = a.concentration.bridge.rows.find((r) => r.key === "ent_brg1");
  check("bridged holding appears under its bridge", bridge && bridge.value === "250.2495", a.concentration.bridge.rows);
  const iss = a.concentration.issuer.rows.find((r) => r.key === "ent_ssr1");
  check("shared issuer is one row with paths to each token", iss.positions === 3 && iss.share_of_valued === "1", iss);
  check("concentration denominators state unpriced and unknown",
    a.concentration.chain.denominator.unpriced === 1 && a.concentration.chain.denominator.unknown === 1);

  check("every leg traces to its file row or source", a.lookthrough.legs.every((l) => a.provenance[l.position_id]?.source_id));
  const wrapped = a.lookthrough.legs.find((l) => l.path.length === 2 && l.path[0] === A.WSTAB);
  check("wrapped leg keeps its lineage edge with as_of and source",
    wrapped.lineage[0].relation === "wraps" && wrapped.lineage[0].as_of && wrapped.lineage[0].source === "registry", wrapped);
  check("inputs: snapshot, registry, as_of and positions hash are attached",
    a.inputs.price_snapshot.id === "snap_1" && a.inputs.registry_version === "reg_2026_06_01" &&
    a.inputs.as_of === AS_OF && /^[0-9a-f]{64}$/.test(a.inputs.positions_sha256), a.inputs);

  // Scenario: 5% peg loss on the underlying, range 2%–10%.
  const s = a.scenario;
  const val = (m) => s.results.find((r) => r.metric === m);
  check("peg loss: affected exposure includes wrapped and bridged paths once",
    val("affected_exposure").value === "1760.2495" && s.affected.length === 3, s.results);
  const loss = val("value_change");
  check("peg loss: value change = −1760.2495 × 0.05, range from the 0.1 and 0.02 bounds",
    loss && loss.value === "-88.012475" && loss.low === "-176.02495" && loss.high === "-35.20499" && /0\.02–0\.1/.test(loss.range_basis), loss);
  check("every scenario result has a range or 'range not available'",
    s.results.every((r) => (r.low != null && r.high != null && r.range_basis) || r.status === "range_not_available"), s.results);
  check("scenario carries the disclaimer, inputs and not_modelled",
    s.disclaimer === SCENARIO_DISCLAIMER && s.inputs.snapshot_ids[0] === "snap_1" && s.not_modelled.length > 0, s);
  check("scenario subject is the portfolio", s.subject.type === "portfolio" && s.subject.id === "prt_fixture1");

  let frozen = false;
  try { a.totals.valued = "0"; } catch { frozen = true; }
  check("output is deeply frozen", frozen && Object.isFrozen(a.lookthrough.legs[0]) && Object.isFrozen(a.scenario.results[0]));

  const res2 = await analyzePortfolio(new Reader(), { ...OPTS, scenario: PEG });
  check("same inputs → identical output and analysis_id", JSON.stringify(res2.analysis) === JSON.stringify(a) && /^pfa_[0-9a-f]{32}$/.test(a.analysis_id));

  // Golden: the one frozen scenario output.
  const text = JSON.stringify(a, null, 2) + "\n";
  if (process.env.UPDATE_GOLDEN === "1") { mkdirSync(dirname(GOLDEN), { recursive: true }); writeFileSync(GOLDEN, text); }
  let golden = null;
  try { golden = readFileSync(GOLDEN, "utf8"); } catch {}
  check("output matches the committed golden file byte for byte", golden === text,
    golden == null ? "golden missing: run with UPDATE_GOLDEN=1" : "differs");
}

/* ---------- no look-ahead, staleness ---------- */
{
  const res = await analyzePortfolio(new Reader(), { ...OPTS, price_snapshot_id: "snap_late" });
  const a = res.analysis;
  const ahead = a.uncertainty.find((u) => u.code === "price_after_as_of");
  check("a price observed after as_of is not used", ahead && ahead.positions.some((p) => p.asset_id === A.STAB), a.uncertainty);
  const stab = a.lookthrough.legs.find((l) => l.position_id === imported.positions[0].position_id);
  check("…the position is unpriced, not valued", stab.status === "unpriced" && stab.value === null, stab);
  const st = a.uncertainty.find((u) => u.code === "stale_prices");
  check("a price older than the budget marks the position stale", st && st.positions[0].asset_id === A.WSTAB, a.uncertainty);
  check("a different snapshot gives a different analysis_id",
    a.analysis_id !== (await analyzePortfolio(new Reader(), OPTS)).analysis.analysis_id);
}

/* ---------- refusals ---------- */
{
  const r = new Reader();
  check("unknown portfolio → 404", (await analyzePortfolio(r, { ...OPTS, portfolio_id: "prt_none" })).http === 404);
  const ns = await analyzePortfolio(r, { ...OPTS, price_snapshot_id: "snap_missing" });
  check("missing price snapshot → 422 insufficient_inputs", ns.http === 422 && ns.missing[0].input === "price_snapshot", ns);
  const nr = await analyzePortfolio(r, { ...OPTS, registry_version: "reg_missing" });
  check("missing registry → 422 insufficient_inputs", nr.http === 422 && nr.missing[0].input === "registry", nr);
  check("bad as_of → 400", (await analyzePortfolio(r, { ...OPTS, as_of: "yesterday" })).http === 400);
  const liq = await analyzePortfolio(r, { ...OPTS, scenario: { template_id: "liquidity_withdrawal", template_version: 1, parameters: { asset_id: A.STAB } } });
  check("liquidity withdrawal without depth evidence → 422 with nothing numeric",
    !liq.ok && liq.http === 422 && liq.error === "insufficient_inputs" && !liq.analysis, liq);
  const oob = await analyzePortfolio(r, { ...OPTS, scenario: { ...PEG, parameters: { asset_id: A.STAB, discount: "1.5" } } });
  check("out-of-bounds parameter → 400", oob.http === 400 && oob.error === "parameter_out_of_bounds", oob);
  const none = await analyzePortfolio(r, { ...OPTS, scenario: { ...PEG, parameters: { asset_id: A.OTHER } } });
  check("no affected holdings → not_applicable with zero affected, not an error",
    none.ok && none.analysis.scenario.status === "not_applicable", none.analysis?.scenario?.status);
  const badPrice = { ...new Reader(), getPortfolio: Reader.prototype.getPortfolio, listPositions: Reader.prototype.listPositions,
    getGraph: Reader.prototype.getGraph, positions: [...imported.positions],
    getPrices: async () => ({ snapshot_id: "snap_bad", as_of: AS_OF, prices: { [A.STAB]: { price: 1, as_of: AS_OF } } }) };
  let refused = false;
  try { await analyzePortfolio(badPrice, OPTS); } catch (e) { refused = /decimal string/.test(e.message); }
  check("a JS number price is refused", refused);
}

/* ---------- currency and relationship cutoff (contract 1.2.0) ---------- */
{
  const eur = new Reader();
  eur.getPortfolio = async (id) => ({ portfolio_id: id, base_currency: "EUR", name: "Fixture" });
  const run = async (fx, o = {}) => (await analyzePortfolio(eur, { ...OPTS, scenario: PEG, ...(fx ? { fx } : {}), ...o })).analysis;
  const usd = (await analyzePortfolio(new Reader(), { ...OPTS, scenario: PEG })).analysis;
  const plain = await run();
  check("USD prices are never labelled EUR: amounts stay in USD and say so", plain.inputs.base_currency === "USD" && plain.inputs.requested_currency === "EUR"
    && plain.totals.valued === "1760.2495" && plain.converted.valued === null && plain.converted.reason === "no_fx_rate", plain.inputs);
  check("…and the missing conversion is listed as an uncertainty", plain.uncertainty.some((u) => u.code === "base_currency_not_converted" && u.amounts_in === "USD"));
  check("a portfolio in the price currency has no converted block", !("converted" in usd) && !("requested_currency" in usd.inputs));
  const fx = { pair: "USD/EUR", rate: "0.92", as_of: "2026-06-01T23:00:00Z", source: "fixture", version: "fx_test_1" };
  const conv = await run(fx);
  // Hand computation: 1760.2495 × 0.92 = 1619.42954
  check("a dated rate converts the total exactly, beside the USD figure", conv.converted.valued === "1619.42954" && conv.totals.valued === "1760.2495" && conv.converted.fx.version === "fx_test_1", conv.converted);
  check("conversion changes no share, leg or scenario figure", JSON.stringify([conv.concentration, conv.lookthrough, conv.scenario.results]) === JSON.stringify([usd.concentration, usd.lookthrough, usd.scenario.results]));
  check("the rate is part of the analysis id", conv.analysis_id !== plain.analysis_id && conv.analysis_id !== (await run({ ...fx, rate: "0.93" })).analysis_id);
  const reason = async (o) => (await run({ ...fx, ...o })).converted.reason;
  check("a rate dated after as_of is not used; one dated exactly at as_of is", await reason({ as_of: "2026-06-02T00:00:01Z" }) === "fx_rate_after_as_of" && (await run({ ...fx, as_of: AS_OF })).converted.valued === "1619.42954");
  check("a rate at the age limit is used, one second older is stale", (await run({ ...fx, as_of: "2026-06-01T00:00:00Z" })).converted.valued === "1619.42954" && await reason({ as_of: "2026-05-31T23:59:59Z" }) === "stale_fx_rate");
  check("a reversed pair, a zero rate, a number and an unsourced rate are refused", await reason({ pair: "EUR/USD" }) === "fx_pair_mismatch"
    && await reason({ rate: "0" }) === "invalid_fx_rate" && await reason({ rate: 0.92 }) === "invalid_fx_rate" && await reason({ source: "" }) === "fx_rate_undated_or_unsourced");
  const none = new Reader();
  none.positions = [FAILED]; none.getPortfolio = eur.getPortfolio;
  const unread = (await analyzePortfolio(none, { ...OPTS, fx })).analysis;
  check("when nothing was read, the converted total is null too, never 0", unread.totals.valued === null && unread.converted.valued === null && unread.converted.reason === "nothing_was_read");

  const dated = (as_of) => { const r = new Reader(); r.getGraph = async (v) => ({ registry_version: v, graph: { ...GRAPH, [A.WSTAB]: { ...GRAPH[A.WSTAB], to: [{ ...GRAPH[A.WSTAB].to[0], as_of }] } } }); return r; };
  const later = (await analyzePortfolio(dated("2026-06-02T00:00:01Z"), OPTS)).analysis;
  const at = (await analyzePortfolio(dated(AS_OF), OPTS)).analysis;
  check("a wrapper link recorded after as_of is not used: its 510 stays opaque and the total holds", later.totals.opaque === "510" && later.totals.valued === "1760.2495", later.totals);
  check("…and the later link is listed", later.uncertainty.find((u) => u.code === "relationship_after_as_of")?.relationships[0].from === A.WSTAB);
  check("a link recorded exactly at as_of is used", at.totals.opaque === "0");
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
