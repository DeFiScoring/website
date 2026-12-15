// Portfolio persistence on D1 (#229) and the D1 reader for analyzePortfolio
// (#426): preview writes nothing, every ticker row needs an explicit choice,
// lots merge exactly, confirm is idempotent and race-safe, re-import
// replaces a source, owner scoping, export round trip, cascade delete, and a
// populated upgrade of the proposed schema.
//
// node:sqlite D1 shim; every user, address, asset and price is invented.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { analyzePortfolio } from "../worker/lib/portfolio-analysis.js";
import { loadDir, checkPopulatedUpgrade } from "./migrations-order.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
// The schema is migration 0041 (proposed in #624, slot allocated on #200);
// D1(MIGRATIONS) applies it with every other file.
const MIGRATION_NAME = "0041_portfolios.sql";
const PROPOSAL = readFileSync(new URL(`../migrations/${MIGRATION_NAME}`, import.meta.url), "utf8");

/* ---------- fixtures (same universe as test/portfolio-adapter.mjs) ---------- */
const A = { STAB: "ast_stab1", WSTAB: "ast_wstab1", STABB: "ast_stabb1", GOV: "ast_gvt1" };
const ADDR = (n) => "0x" + String(n).repeat(40).slice(0, 40);
const ASSETS = [
  { asset_id: A.STAB, chain: "ethereum", contract: ADDR("a1"), symbol: "STB" },
  { asset_id: A.WSTAB, chain: "ethereum", contract: ADDR("b2"), symbol: "wSTB" },
  { asset_id: A.STABB, chain: "arbitrum", contract: ADDR("c3"), symbol: "STB" },
  { asset_id: A.GOV, chain: "ethereum", contract: ADDR("d4"), symbol: "GOV" },
];
const resolver = {
  byId: (id) => ASSETS.find((a) => a.asset_id === id) ?? null,
  byContract: (chain, c) => ASSETS.find((a) => a.chain === chain && a.contract === c) ?? null,
  bySymbol: (s) => ASSETS.filter((a) => a.symbol === s),
};
const CHAINS = ["ethereum", "arbitrum"];
const HIGH = "123456789.123456789123456789";
const CSV = [
  "asset_id,chain,contract,symbol,quantity,label",
  `${A.STAB},,,,600,cold`,
  `,ethereum,${ADDR("a1")},,400,`,          // second lot of STAB → merged to 1000
  `,ethereum,${ADDR("b2")},,500,`,
  `,,,STB,250.5,`,                         // ticker only: user picks the bridged one
  `${A.GOV},,,,${HIGH},`,
  `,ethereum,${ADDR("ff")},,7,`,            // unknown, kept
].join("\n") + "\n";
const GRAPH = {
  [A.WSTAB]: { relation: "wraps", issuer_id: "ent_ssr1", to: [{ asset_id: A.STAB, share: "1", as_of: "2026-06-01T00:00:00Z", source: "registry", status: "observed" }] },
  [A.STABB]: { relation: "bridged_from", issuer_id: "ent_ssr1", to: [{ asset_id: A.STAB, share: "1", as_of: "2026-06-01T00:00:00Z", source: "registry", status: "observed", bridge_id: "ent_brg1" }] },
  [A.STAB]: { issuer_id: "ent_ssr1" }, [A.GOV]: { issuer_id: "ent_ssr2" },
};
const PRICES = { snap_1: { snapshot_id: "snap_1", as_of: "2026-06-01T23:00:00Z", prices: {
  [A.STAB]: { price: "1", as_of: "2026-06-01T23:00:00Z", source: "fixture" },
  [A.WSTAB]: { price: "1.02", as_of: "2026-06-01T23:00:00Z", source: "fixture" },
  [A.STABB]: { price: "0.999", as_of: "2026-06-01T23:00:00Z", source: "fixture" },
} } };

let seed = 0;
const random = () => { const b = new Uint8Array(16); seed++; for (let i = 0; i < 16; i++) b[i] = (seed * 37 + i * 11) & 255; return b; };
async function fresh(hooks) {
  const db = new D1(MIGRATIONS);
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES
    ('usr_a', '0x00000000000000000000000000000000000000a1', 1, 1), ('usr_b', '0x00000000000000000000000000000000000000b2', 1, 1)`);
  return { db, store: new D1PortfolioStore(db, { clock: () => 1_780_000_000_000, random, hooks }) };
}
const count = (db, t, where = "1") => db.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${where}`).get().n;

/* ---------- portfolios and sources ---------- */
const { db, store } = await fresh();
const p = (await store.createPortfolio("usr_a", { name: "Treasury" })).portfolio;
{
  check("portfolio created with a prt_ id", /^prt_[0-9a-hjkmnp-tv-z]{26}$/.test(p.portfolio_id) && p.base_currency === "USD", p);
  check("empty name → 400", (await store.createPortfolio("usr_a", { name: " " })).http === 400);
  check("bad currency → 400", (await store.createPortfolio("usr_a", { name: "x", base_currency: "usd" })).http === 400);
  const addr = await store.addSource("usr_a", p.portfolio_id, { type: "address", ref: "0x" + "AB".repeat(20) });
  check("address source is watch-only and lowercased", addr.ok && addr.source.ref === "0x" + "ab".repeat(20));
  check("malformed address → 400", (await store.addSource("usr_a", p.portfolio_id, { type: "address", ref: "0x12" })).http === 400);
  check("another user's portfolio → 404", (await store.addSource("usr_b", p.portfolio_id, { type: "file", ref: "x.csv" })).http === 404);
}
const file = (await store.addSource("usr_a", p.portfolio_id, { type: "file", ref: "holdings.csv" })).source;

/* ---------- preview writes nothing ---------- */
const prev = await store.previewImport("usr_a", file.id, { text: CSV, format: "csv", resolver, chains: CHAINS });
{
  check("preview stored as a run", prev.ok && /^run_/.test(prev.run_id) && count(db, "portfolio_import_runs", "status='preview'") === 1, prev);
  check("preview writes no position", count(db, "portfolio_positions") === 0);
  check("preview lists the ticker row with its candidates", prev.preview.needs_choice.length === 1 && prev.preview.needs_choice[0].candidates.length === 2);
  check("preview flags the two STAB rows as lots", prev.preview.warnings.some((w) => w.code === "duplicate_asset"));
  const bad = await store.previewImport("usr_a", file.id, { text: "asset_id,quantity\nast_stab1,-1\n", format: "csv", resolver, chains: CHAINS });
  check("an invalid file → 400 invalid_row and no run stored", bad.http === 400 && bad.error === "invalid_row" && count(db, "portfolio_import_runs") === 1, bad);
  check("preview on another user's source → 404", (await store.previewImport("usr_b", file.id, { text: CSV, format: "csv", resolver, chains: CHAINS })).http === 404);
}

/* ---------- confirm: choices required, lots merged, exact quantities ---------- */
{
  const none = await store.confirmImport("usr_a", prev.run_id, {});
  check("no choice for the ticker row → 422 choice_required, nothing written",
    none.http === 422 && none.rows[0].code === "choice_required" && count(db, "portfolio_positions") === 0, none);
  const foreign = await store.confirmImport("usr_a", prev.run_id, { choices: { 4: A.GOV } });
  check("a choice outside the candidates → 422 invalid_choice", foreign.http === 422 && foreign.rows[0].code === "invalid_choice", foreign);
  check("confirming another user's run → 404", (await store.confirmImport("usr_b", prev.run_id, { choices: { 4: A.STABB } })).http === 404);
  const ok = await store.confirmImport("usr_a", prev.run_id, { choices: { 4: A.STABB } });
  check("confirm writes five positions (two lots merged into one)", ok.ok && !ok.already_confirmed && ok.written.length === 5 && ok.merged === 1, ok);
  const rows = await store.listPositions("usr_a", p.portfolio_id);
  const stab = rows.find((r) => r.asset_id === A.STAB);
  check("merged lot is the exact sum and keeps both rows in provenance", stab.quantity === "1000" && JSON.stringify(stab.provenance.rows) === "[1,2]", stab);
  check("high-precision quantity is stored byte for byte", rows.find((r) => r.asset_id === A.GOV).quantity === HIGH);
  check("the chosen ticker row records that it came from a symbol",
    rows.find((r) => r.asset_id === A.STABB).provenance.chosen_from_symbol === true);
  check("unknown contract kept with asset_id null", rows.some((r) => r.asset_id === null && r.quantity === "7"));
  check("SQLite stored quantities as TEXT", db.db.prepare("SELECT COUNT(*) n FROM portfolio_positions WHERE typeof(quantity) != 'text'").get().n === 0);

  const again = await store.confirmImport("usr_a", prev.run_id, { choices: { 4: A.STABB } });
  check("confirming again is idempotent: same result, no new rows",
    again.ok && again.already_confirmed && JSON.stringify(again.written) === JSON.stringify(ok.written) && count(db, "portfolio_positions") === 5, again);
}

/* ---------- the D1 reader feeds analyzePortfolio ---------- */
{
  const reader = store.reader("usr_a", { prices: (id) => PRICES[id] ?? null, graph: (v) => (v === "reg_1" ? { registry_version: v, graph: GRAPH } : null) });
  const res = await analyzePortfolio(reader, { portfolio_id: p.portfolio_id, as_of: "2026-06-02T00:00:00Z", price_snapshot_id: "snap_1", registry_version: "reg_1",
    scenario: { template_id: "peg_loss", template_version: 1, parameters: { asset_id: A.STAB } } });
  // 1000×1 + 500×1.02 + 250.5×0.999 = 1760.2495, the same figure as the #426 golden.
  check("analysis over D1 rows gives the hand-computed valued total", res.ok && res.analysis.totals.valued === "1760.2495", res.analysis?.totals ?? res);
  check("…with the gov token unpriced and the unknown asset counted",
    res.analysis.totals.unpriced_count === 1 && res.analysis.totals.unknown_count === 1, res.analysis.totals);
  check("every leg traces back to its run and file row",
    res.analysis.lookthrough.legs.every((l) => res.analysis.provenance[l.position_id]?.run_id === prev.run_id));
  const other = store.reader("usr_b", { prices: () => PRICES.snap_1, graph: () => ({ registry_version: "reg_1", graph: GRAPH }) });
  const denied = await analyzePortfolio(other, { portfolio_id: p.portfolio_id, as_of: "2026-06-02T00:00:00Z", price_snapshot_id: "snap_1", registry_version: "reg_1" });
  check("another user's reader gets 404 for the same portfolio", denied.http === 404, denied);
}

/* ---------- export round trip ---------- */
{
  const ex = await store.exportPositions("usr_a", p.portfolio_id);
  const back = await store.previewImport("usr_a", file.id, { text: ex.csv, format: "csv", resolver, chains: CHAINS });
  const q = (list) => list.map((x) => x.quantity).sort().join();
  check("export → preview gives back every quantity exactly",
    back.ok && q(back.preview.positions) === q(await store.listPositions("usr_a", p.portfolio_id)), { csv: ex.csv });
  check("export of another user's portfolio → 404", (await store.exportPositions("usr_b", p.portfolio_id)).http === 404);
  check("another user cannot discard the preview",
    (await store.discardPreview("usr_b", back.run_id)).http === 404 && count(db, "portfolio_import_runs", `id='${back.run_id}' AND status='preview'`) === 1);
  await store.discardPreview("usr_a", back.run_id);
  check("a discarded preview cannot be confirmed", (await store.confirmImport("usr_a", back.run_id, {})).http === 409);
}

/* ---------- a new confirmed import replaces only that source ---------- */
{
  const file2 = (await store.addSource("usr_a", p.portfolio_id, { type: "file", ref: "second.csv" })).source;
  const pv2 = await store.previewImport("usr_a", file2.id, { text: `asset_id,quantity\n${A.GOV},1\n`, format: "csv", resolver, chains: CHAINS });
  await store.confirmImport("usr_a", pv2.run_id, {});
  const pv3 = await store.previewImport("usr_a", file.id, { text: `asset_id,quantity\n${A.STAB},5\n`, format: "csv", resolver, chains: CHAINS });
  const c3 = await store.confirmImport("usr_a", pv3.run_id, {});
  check("re-import replaces the five rows from the earlier run of that source", c3.ok && c3.replaced === 5, c3);
  check("…and leaves the other source's rows alone",
    count(db, "portfolio_positions", `source_id='${file.id}'`) === 1 && count(db, "portfolio_positions", `source_id='${file2.id}'`) === 1);
}

/* ---------- concurrent confirms ---------- */
{
  let release; const gate = new Promise((r) => { release = r; });
  let first = true;
  const { db: db2, store: s2 } = await fresh({ beforeConfirm: async () => { if (first) { first = false; await gate; } } });
  const pf = (await s2.createPortfolio("usr_a", { name: "Race" })).portfolio;
  const src = (await s2.addSource("usr_a", pf.portfolio_id, { type: "file", ref: "r.csv" })).source;
  const pv = await s2.previewImport("usr_a", src.id, { text: `asset_id,quantity\n${A.STAB},1\n${A.GOV},2\n`, format: "csv", resolver, chains: CHAINS });
  const pA = s2.confirmImport("usr_a", pv.run_id, {});
  await new Promise((r) => setImmediate(r));
  const b = await s2.confirmImport("usr_a", pv.run_id, {});
  release();
  const a = await pA;
  check("two confirms of one run: one writes, the other reports already_confirmed",
    b.ok && !b.already_confirmed && a.ok && a.already_confirmed, { a, b });
  check("…and the positions are written once", count(db2, "portfolio_positions") === 2);
}

/* ---------- a run discarded mid-confirm writes nothing ---------- */
{
  let s4;
  const { db: db4, store } = await fresh({ beforeConfirm: async (runId) => { await s4.discardPreview("usr_a", runId); } });
  s4 = store;
  const pf = (await s4.createPortfolio("usr_a", { name: "Stale" })).portfolio;
  const src = (await s4.addSource("usr_a", pf.portfolio_id, { type: "file", ref: "s.csv" })).source;
  // An earlier confirmed run whose rows must survive the stale confirm.
  const s4hooks = s4.hooks; s4.hooks = {};
  const pv1 = await s4.previewImport("usr_a", src.id, { text: `asset_id,quantity\n${A.GOV},3\n`, format: "csv", resolver, chains: CHAINS });
  await s4.confirmImport("usr_a", pv1.run_id, {});
  s4.hooks = s4hooks;
  const pv = await s4.previewImport("usr_a", src.id, { text: `asset_id,quantity\n${A.STAB},1\n`, format: "csv", resolver, chains: CHAINS });
  const r = await s4.confirmImport("usr_a", pv.run_id, {});
  check("a run discarded between read and write → 409, no position written or deleted",
    r.http === 409 && count(db4, "portfolio_positions") === 1 && count(db4, "portfolio_positions", `run_id='${pv1.run_id}'`) === 1, r);
}

/* ---------- delete cascades ---------- */
{
  check("another user cannot delete it", (await store.deletePortfolio("usr_b", p.portfolio_id)).http === 404 && count(db, "portfolios") === 1);
  const d = await store.deletePortfolio("usr_a", p.portfolio_id);
  check("delete removes the portfolio, its sources, runs and positions",
    d.ok && ["portfolios", "portfolio_sources", "portfolio_import_runs", "portfolio_positions"].every((t) => count(db, t) === 0));
  const { db: db3, store: s3 } = await fresh();
  const q = (await s3.createPortfolio("usr_b", { name: "B" })).portfolio;
  await s3.addSource("usr_b", q.portfolio_id, { type: "file", ref: "b.csv" });
  db3.db.exec("DELETE FROM users WHERE id = 'usr_b'");
  check("deleting the user removes their portfolios and sources", count(db3, "portfolios") === 0 && count(db3, "portfolio_sources") === 0);
}

/* ---------- the proposal on a populated database ---------- */
{
  const files = loadDir(MIGRATIONS);
  const name = MIGRATION_NAME;
  check("the portfolio schema is in migrations/ as " + name, files.some((f) => f.name === name));
  const r = checkPopulatedUpgrade(files);
  const mine = r.steps.find((s) => s.name === name);
  check("populated upgrade: 0041 applies after main's earlier migrations with no lost row or changed probe",
    mine?.ok && !r.errors.length, { mine, errors: r.errors });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
