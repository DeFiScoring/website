// Read-only address and wallet-reference sources for a portfolio (#229):
// worker/lib/portfolio-sources.js and D1PortfolioStore.refreshSource().
//
// Chain reads come from a recorded adapter (test/fixtures/portfolio-sources/
// recorded-reads.json); nothing here touches a network, a wallet provider or
// a signature. Every address, contract and asset is invented.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { readAddressSource, resolveWalletRef, scaleRaw } from "../worker/lib/portfolio-sources.js";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { normalizePosition } from "../worker/lib/lookthrough.js";
import { analyzePortfolio } from "../worker/lib/portfolio-analysis.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
// The schema is migration 0041. The proposal file moved there when the slot
// was allocated; statements are unchanged and CREATE is idempotent.
const PROPOSAL = readFileSync(new URL("../migrations/0041_portfolios.sql", import.meta.url), "utf8");
const REC = JSON.parse(readFileSync(new URL("./fixtures/portfolio-sources/recorded-reads.json", import.meta.url), "utf8"));

// The recorded adapter replays one answer per (address, chain): a read, a
// recorded failure ({ok:false}), a thrown timeout, or malformed data.
function recordedAdapter(rec = REC.reads, calls = []) {
  return {
    async readChain(chain, address) {
      calls.push(`${address}@${chain}`);
      const r = rec[address]?.[chain];
      if (r === undefined) return { ok: false, reason: "not_recorded" };
      if (r.throw === "timeout") { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
      if (r.throw) throw new Error(r.throw);
      return JSON.parse(JSON.stringify(r));
    },
  };
}
const resolver = async ({ chain, contract, native }) =>
  (native ? REC.natives[chain] : REC.contracts[`${chain}:${contract}`]) ?? null;
const CHAINS = ["ethereum", "arbitrum"];
const W = REC.addresses;

/* ---------- exact quantities ---------- */
check("raw balances scale exactly by string arithmetic",
  scaleRaw("1500000", 6) === "1.5" && scaleRaw("1", 18) === "0.000000000000000001" && scaleRaw("0", 18) === "0" &&
    scaleRaw("123456789123456789123456789", 18) === "123456789.123456789123456789" && scaleRaw("42", 0) === "42");
check("a non-integer or negative raw balance is refused", ["1.5", "-1", "1e18", "", "01"].every((r) => { try { scaleRaw(r, 6); return false; } catch { return true; } }));

/* ---------- pure reader ---------- */
{
  const r = await readAddressSource({ source_id: "src_a", address: W.priced, chains: CHAINS, adapter: recordedAdapter(), resolver, as_of: "2026-06-01T00:00:00Z" });
  const ids = r.positions.map((p) => `${p.chain}:${p.raw_ref}:${p.asset_id}:${p.quantity}`);
  check("address with two known tokens, one unknown and native: every holding listed with its exact quantity", r.ok && r.source_status === "observed" && eq(ids, REC.expect.priced), ids);
  check("an unknown contract is kept as unknown_asset, never dropped or matched by symbol",
    r.positions.some((p) => p.asset_id === null && p.read === "ok" && normalizePosition({ ...p, value: null }).status === "unknown_asset"));
  check("a zero token balance is not listed; a read zero native balance is observed_zero",
    !r.positions.some((p) => p.raw_ref === REC.zero_token) && normalizePosition({ ...r.positions.find((p) => p.raw_ref === "native:arbitrum"), value: null }).status === "observed_zero", r.positions);
  check("high-precision balance stays exact", r.positions.some((p) => p.quantity === "123456789.123456789123456789"));
  check("positions carry source, chain and holder, and no label or wallet name", r.positions.every((p) => p.source_id === "src_a" && p.holder_ref === W.priced && p.chain && !("label" in p)));

  const f = await readAddressSource({ source_id: "src_f", address: W.token_read_fails, chains: CHAINS, adapter: recordedAdapter(), resolver });
  const failed = f.positions.filter((p) => p.read === "failed");
  check("a chain whose read fails is unavailable with its reason, one failed marker, and no zero position",
    f.ok && f.source_status === "partial" && eq(f.chains.find((c) => c.chain === "ethereum"), { chain: "ethereum", status: "unavailable", reason: "rpc_error" }) &&
      failed.length === 1 && failed[0].quantity === null && failed[0].value === null &&
      !f.positions.some((p) => p.chain === "ethereum" && p.read === "ok"), f);
  check("the failed marker normalises to unavailable in the look-through, never observed_zero",
    normalizePosition(failed[0]).status === "unavailable" && normalizePosition(failed[0]).quantity === null);

  const all = await readAddressSource({ source_id: "src_x", address: W.all_fail, chains: CHAINS, adapter: recordedAdapter(), resolver });
  check("every chain failing (timeout, malformed): source unavailable, no holding, no zero",
    all.source_status === "unavailable" && all.positions.every((p) => p.read === "failed") &&
      eq(all.chains.map((c) => c.reason), ["malformed", "timeout"]), all.chains);

  const empty = await readAddressSource({ source_id: "src_e", address: W.empty, chains: CHAINS, adapter: recordedAdapter(), resolver });
  check("an empty address that read successfully is observed_zero, distinct from a failed read",
    empty.source_status === "observed_zero" && empty.positions.length === 2 && empty.positions.every((p) => p.read === "ok" && p.quantity === "0"), empty);

  const a = await readAddressSource({ source_id: "src_a", address: W.priced, chains: ["arbitrum", "ethereum", "arbitrum"], adapter: recordedAdapter(), resolver });
  const b = await readAddressSource({ source_id: "src_a", address: W.priced.toUpperCase().replace("0X", "0x"), chains: CHAINS, adapter: recordedAdapter(), resolver });
  check("chain order, repeats and address case do not change the result", eq(a, b) && a.chains.length === 2);
  const shuffled = JSON.parse(JSON.stringify(REC.reads));
  shuffled[W.priced].ethereum.tokens.reverse();
  const c = await readAddressSource({ source_id: "src_a", address: W.priced, chains: CHAINS, adapter: recordedAdapter(shuffled), resolver });
  check("token order in the answer does not change the result", eq(a, c));

  check("malformed address → 400", (await readAddressSource({ source_id: "s", address: "0x12", chains: CHAINS, adapter: recordedAdapter(), resolver })).http === 400);
  check("no chain → 422 unsupported_chain", (await readAddressSource({ source_id: "s", address: W.priced, chains: [], adapter: recordedAdapter(), resolver })).http === 422);
}

/* ---------- wallet references ---------- */
{
  const mine = { wal_mine: { address: W.priced.toUpperCase().replace("0X", "0x") } };
  const lookup = async (ref) => mine[ref] ?? null;
  const ok = await resolveWalletRef("wal_mine", lookup);
  check("a wallet reference resolves through the user's own wallets, lowercased", ok.ok && ok.address === W.priced, ok);
  check("someone else's or a missing reference → 404 not_found, the same answer", (await resolveWalletRef("wal_theirs", lookup)).http === 404);
  check("a reference whose wallet has no valid address → 404", (await resolveWalletRef("wal_bad", async () => ({ address: "nope" }))).http === 404);
}

/* ---------- store: refreshSource ---------- */
let seed = 0;
const random = () => { const b = new Uint8Array(16); seed++; for (let i = 0; i < 16; i++) b[i] = (seed * 37 + i * 11) & 255; return b; };
async function fresh(hooks) {
  const db = new D1(MIGRATIONS);
  await db.exec(PROPOSAL);
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES
    ('usr_a', '0x00000000000000000000000000000000000000a1', 1, 1), ('usr_b', '0x00000000000000000000000000000000000000b2', 1, 1)`);
  return { db, store: new D1PortfolioStore(db, { clock: () => 1_780_000_000_000, random, hooks }) };
}
const count = (db, t, where = "1") => db.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${where}`).get().n;
const opts = (extra = {}) => ({ adapter: recordedAdapter(), resolver, chains: CHAINS, as_of: "2026-06-01T00:00:00Z", ...extra });
{
  const { db, store } = await fresh();
  const p = (await store.createPortfolio("usr_a", { name: "Watch" })).portfolio;
  const src = (await store.addSource("usr_a", p.portfolio_id, { type: "address", ref: W.priced })).source;
  const r1 = await store.refreshSource("usr_a", src.id, opts({ run_key: "tick_1" }));
  check("refresh writes the read positions under a run derived from the run key",
    r1.ok && !r1.already_confirmed && /^run_[0-9a-f]{26}$/.test(r1.run_id) && count(db, "portfolio_positions") === REC.expect.priced.length, r1);
  const again = await store.refreshSource("usr_a", src.id, opts({ run_key: "tick_1" }));
  check("the same run key again writes nothing and returns the stored result",
    again.ok && again.already_confirmed && again.run_id === r1.run_id && eq(again.written, r1.written) && count(db, "portfolio_positions") === REC.expect.priced.length, again);
  const rows = await store.listPositions("usr_a", p.portfolio_id);
  check("quantities are stored as TEXT byte for byte", rows.some((r) => r.quantity === "123456789.123456789123456789") &&
    db.db.prepare("SELECT COUNT(*) n FROM portfolio_positions WHERE typeof(quantity) != 'text'").get().n === 0);

  // The next tick: the ethereum read fails. Its earlier holdings are not carried forward as observed.
  const failing = JSON.parse(JSON.stringify(REC.reads));
  failing[W.priced].ethereum = { ok: false, reason: "rpc_error" };
  const r2 = await store.refreshSource("usr_a", src.id, opts({ run_key: "tick_2", adapter: recordedAdapter(failing) }));
  const after = await store.listPositions("usr_a", p.portfolio_id);
  const eth = after.filter((x) => x.chain === "ethereum");
  check("a later failed chain read replaces that chain's holdings with one unavailable marker, quantity null",
    r2.ok && r2.source_status === "partial" && eth.length === 1 && eth[0].read === "failed" && eth[0].quantity === null, eth);
  const ex = await store.exportPositions("usr_a", p.portfolio_id);
  check("export lists holdings only and counts the unavailable marker", ex.ok && ex.unavailable_markers === 1 && !/rpc_error|chain:ethereum/.test(ex.csv), ex);

  const reader = store.reader("usr_a", { prices: () => REC.prices, graph: () => ({ registry_version: "reg_1", graph: {} }) });
  const an = await analyzePortfolio(reader, { portfolio_id: p.portfolio_id, as_of: "2026-06-02T00:00:00Z", price_snapshot_id: REC.prices.snapshot_id, registry_version: "reg_1" });
  check("analysis counts the failed chain as unavailable, values only what was read",
    an.ok && an.analysis.totals.unavailable_count === 1 && an.analysis.totals.valued === REC.expect.valued_after_eth_failure, an.analysis?.totals ?? an);

  // Every chain fails: no holding, and the analysis does not present a zero as the portfolio's value.
  const src2 = (await store.addSource("usr_a", p.portfolio_id, { type: "address", ref: W.all_fail })).source;
  const p2 = (await store.createPortfolio("usr_a", { name: "Down" })).portfolio;
  const down = (await store.addSource("usr_a", p2.portfolio_id, { type: "address", ref: W.all_fail })).source;
  await store.refreshSource("usr_a", down.id, opts({ run_key: "tick_1" }));
  const anDown = await analyzePortfolio(store.reader("usr_a", { prices: () => REC.prices, graph: () => ({ registry_version: "reg_1", graph: {} }) }),
    { portfolio_id: p2.portfolio_id, as_of: "2026-06-02T00:00:00Z", price_snapshot_id: REC.prices.snapshot_id, registry_version: "reg_1" });
  check("a portfolio whose only source failed everywhere: no position valued, every read counted unavailable",
    anDown.ok && anDown.analysis.totals.unavailable_count === 2 && (await store.listPositions("usr_a", p2.portfolio_id)).every((x) => x.read === "failed"), anDown.analysis?.totals ?? anDown);
  check("…and its valued total is null with valued_status unavailable, never \"0\" (analysis contract 1.1.0)",
    anDown.ok && anDown.analysis.totals.valued === null && anDown.analysis.totals.valued_status === "unavailable" && anDown.analysis.totals.valued_reason, anDown.analysis?.totals);
  check("…and the analysis says so: an unavailable_reads note with no value and no zero",
    anDown.ok && JSON.stringify(anDown.analysis).includes("unavailable_reads") && JSON.stringify(anDown.analysis).includes("no value and no zero"));

  // Ownership and source types.
  check("another user's source → 404, nothing read", (await store.refreshSource("usr_b", src.id, opts({ run_key: "x" }))).http === 404);
  const file = (await store.addSource("usr_a", p.portfolio_id, { type: "file", ref: "h.csv" })).source;
  check("a file source cannot be refreshed from a chain → 400", (await store.refreshSource("usr_a", file.id, opts({ run_key: "x" }))).http === 400);
  check("a missing run key → 400", (await store.refreshSource("usr_a", src.id, opts({ run_key: "" }))).http === 400);
  void src2;

  // Wallet reference source: resolved through the user's own wallets only.
  const ref = (await store.addSource("usr_a", p.portfolio_id, { type: "wallet_ref", ref: "wal_mine" })).source;
  const own = async (r) => (r === "wal_mine" ? { address: W.empty } : null);
  const wr = await store.refreshSource("usr_a", ref.id, opts({ run_key: "tick_1", walletLookup: own }));
  check("a wallet reference reads its wallet's address with no signature", wr.ok && wr.source_status === "observed_zero", wr);
  const ref2 = (await store.addSource("usr_a", p.portfolio_id, { type: "wallet_ref", ref: "wal_theirs" })).source;
  const before = count(db, "portfolio_positions");
  const wr2 = await store.refreshSource("usr_a", ref2.id, opts({ run_key: "tick_1", walletLookup: own }));
  check("a reference outside the user's wallets → 404 and nothing written", wr2.http === 404 && count(db, "portfolio_positions") === before, wr2);

  // Delete cascades to the refresh runs and markers too.
  await store.deletePortfolio("usr_a", p.portfolio_id);
  check("deleting the portfolio removes its address runs, positions and markers",
    count(db, "portfolio_positions", `portfolio_id = '${p.portfolio_id}'`) === 0 && count(db, "portfolio_import_runs", `portfolio_id = '${p.portfolio_id}'`) === 0);
  db.db.exec("DELETE FROM users WHERE id = 'usr_a'");
  check("deleting the user removes the rest", count(db, "portfolios") === 0 && count(db, "portfolio_positions") === 0 && count(db, "portfolio_import_runs") === 0);
}

/* ---------- concurrent refreshes with one run key: one writes ---------- */
{
  let release;
  const gate = new Promise((r) => { release = r; });
  let first = true;
  const { db, store } = await fresh({ beforeRefresh: async () => { if (first) { first = false; await gate; } } });
  const p = (await store.createPortfolio("usr_a", { name: "Race" })).portfolio;
  const src = (await store.addSource("usr_a", p.portfolio_id, { type: "address", ref: W.priced })).source;
  const slow = store.refreshSource("usr_a", src.id, opts({ run_key: "tick_9" }));
  await new Promise((r) => setTimeout(r, 0));
  const fast = await store.refreshSource("usr_a", src.id, opts({ run_key: "tick_9" }));
  release();
  const lost = await slow;
  check("two refreshes of one tick: one writes, the other returns the stored result and writes nothing",
    fast.ok && !fast.already_confirmed && lost.ok && lost.already_confirmed && eq(lost.written, fast.written) &&
      count(db, "portfolio_positions") === REC.expect.priced.length && count(db, "portfolio_import_runs") === 1, { fast, lost });
}

const failedN = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failedN}/${results.length} passed`);
process.exit(failedN ? 1 : 0);
