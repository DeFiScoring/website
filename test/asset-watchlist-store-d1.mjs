// Asset-watchlist persistence on D1 (#226): owner scoping, canonical ids,
// tombstoned items kept, a quota key of its own (filling it does not touch
// watched wallets and the reverse), the two-step import (1 imported, 2
// unmatched), atomic quota under concurrency, json_each binds, export and
// deletion, and migration 0060 on top of every earlier migration.
//
// node:sqlite D1 shim. Every user and asset is synthetic; asset ids come from
// the research fixtures the client suite uses (test/fixtures/asset-watchlists).
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { D1, D1_MAX_BOUND_PARAMS } from "./d1.mjs";
import { D1AssetWatchlistStore, QUOTA_KEY, matchLegacyItem } from "../worker/lib/asset-watchlist-store-d1.js";
import { TIERS } from "../worker/lib/tiers.js";
import { WALLET_COUNT_SQL } from "../worker/lib/wallet-capacity.js";

const require = createRequire(import.meta.url);
const { build } = require("./fixtures/asset-watchlists/build.cjs");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const MIGRATION = readFileSync(new URL("../migrations/0060_asset_watchlists_alert_preferences.sql", import.meta.url), "utf8")
  .replace(/--[^\n]*/g, "");   // statements only; the header names the legacy tables it leaves alone
const RESEARCH = fileURLToPath(new URL("../assets/fixtures/research", import.meta.url));
const F = build(RESEARCH);

/* ---------- resolver over the research fixtures (+ two synthetic USDX twins) ---------- */
const ASSETS = readdirSync(`${RESEARCH}/assets`).filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(`${RESEARCH}/assets/${f}`, "utf8")).asset)
  .map((a) => ({ asset_id: a.asset_id, name: a.name, symbol: a.symbol, lifecycle: a.lifecycle || { status: "active" } }));
const USDX = [
  { asset_id: "ast_usdxa000000000000000000001", name: "USDX (synthetic A)", symbol: "USDX", lifecycle: { status: "active" } },
  { asset_id: "ast_usdxb000000000000000000002", name: "USDX (synthetic B)", symbol: "USDX", lifecycle: { status: "active" } },
];
const ALL = [...ASSETS, ...USDX];
const resolver = {
  byId: (id) => ALL.find((a) => a.asset_id === id) ?? null,
  bySymbol: (s) => ALL.filter((a) => a.symbol === s),
  bySlug: (slug) => ALL.filter((a) => a.name.toLowerCase() === slug && a.lifecycle.status !== "tombstoned"),
  byContract: () => null,
};

let seed = 0;
const random = () => { const b = new Uint8Array(16); seed++; for (let i = 0; i < 16; i++) b[i] = (seed * 41 + i * 13) & 255; return b; };
let now = 1_780_000_000_000;
function fresh() {
  const db = new D1(MIGRATIONS);
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES
    ('usr_a', '0x00000000000000000000000000000000000000a1', 1, 1), ('usr_b', '0x00000000000000000000000000000000000000b2', 1, 1)`);
  return { db, store: new D1AssetWatchlistStore(db, { resolver, clock: () => now, random }) };
}
const count = (db, t, where = "1") => db.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${where}`).get().n;
const LIMIT = 50;   // test value only; no value is approved for asset_watchlist.size (#223)

/* ---------- schema ---------- */
{
  const { db } = fresh();
  const cols = (t) => db.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name).join(",");
  check("migration 0060 creates the asset-watchlist tables on top of every earlier migration", cols("asset_watchlists") === "id,user_id,name,created_at,updated_at" &&
    cols("asset_watchlist_items") === "list_id,asset_id,note,added_at,added_snapshot_id", { l: cols("asset_watchlists"), i: cols("asset_watchlist_items") });
  check("0060 touches neither the legacy `watchlists` nor `watched_wallets`, and only adds", !/\b(watchlists|watched_wallets)\b\s*\(/.test(MIGRATION.replace(/asset_watchlists/g, "")) &&
    !/ALTER|DROP/i.test(MIGRATION));
  let threw = false;
  try { db.db.exec(`INSERT INTO asset_watchlists VALUES ('awl_x','usr_a','L',1,1)`); db.db.exec(`INSERT INTO asset_watchlist_items VALUES ('awl_x','USDX',NULL,1,NULL)`); } catch { threw = true; }
  check("the schema refuses a non-canonical item id (a ticker)", threw);
}

/* ---------- lists: create, rename, delete, owner scoping ---------- */
const { db, store } = fresh();
const core = (await store.createList("usr_a", { name: "Core holdings" })).list;
const watch = (await store.createList("usr_a", { name: "Under review" })).list;
{
  check("list created with an awl_ id", /^awl_[0-9a-hjkmnp-tv-z]{26}$/.test(core.list_id) && core.name === "Core holdings", core);
  check("empty and over-long names → 400", (await store.createList("usr_a", { name: "  " })).http === 400 && (await store.createList("usr_a", { name: "x".repeat(101) })).http === 400);
  check("a second list with the same name → 409 duplicate", (await store.createList("usr_a", { name: "Core holdings" })).http === 409);
  check("another user may use the same name", (await store.createList("usr_b", { name: "Core holdings" })).ok);
  const ren = await store.renameList("usr_a", watch.list_id, { name: "Review" });
  check("rename persists", ren.ok && ren.list.name === "Review" && (await store.listLists("usr_a")).find((l) => l.list_id === watch.list_id).name === "Review", ren);
  check("rename onto an existing name → 409", (await store.renameList("usr_a", watch.list_id, { name: "Core holdings" })).http === 409);
  check("a second user cannot rename, delete or read the first user's list (404, as missing)",
    (await store.renameList("usr_b", core.list_id, { name: "x" })).http === 404 && (await store.deleteList("usr_b", core.list_id)).http === 404 &&
    !(await store.listLists("usr_b")).some((l) => l.list_id === core.list_id));
}

/* ---------- items: canonical ids, notes, tombstones ---------- */
{
  const put = (list, id, o = {}) => store.putItem("usr_a", list, id, { limit: LIMIT, snapshot_id: "ds-demo-2026-11-24", ...o });
  const a = await put(core.list_id, F.ids.AUR, { note: "Reference asset" });
  check("PUT adds an item by canonical id, with the snapshot current when added", a.ok && a.created && a.item.asset_id === F.ids.AUR && a.item.added_snapshot_id === "ds-demo-2026-11-24" && a.item.note === "Reference asset", a);
  const again = await put(core.list_id, F.ids.AUR, { note: "Changed note" });
  check("PUT again is idempotent: no second row, the note is updated", again.ok && !again.created && again.item.note === "Changed note" && count(db, "asset_watchlist_items") === 1, again);
  check("a ticker, a slug or a contract is not an id → 404 unknown_asset", (await put(core.list_id, "AUR")).error === "unknown_asset" &&
    (await put(core.list_id, "ethereum:0x000000000000000000000000000000000000dead")).http === 404);
  check("an id the registry does not know → 404 unknown_asset", (await put(core.list_id, "ast_zzzzzzzzzzzzzzzzzzzzzzzzzz")).error === "unknown_asset");
  check("a note over 500 characters → 400", (await put(core.list_id, F.ids.TWC, { note: "n".repeat(501) })).http === 400);
  { const r = await put(core.list_id, F.ids.KELOLD);
    check("adding a retired (tombstoned) id is refused with its successor", r.error === "asset_retired" && r.successor_id === resolver.byId(F.ids.KELOLD).lifecycle.successor_id, r); }
  // An item added before its asset was retired stays on the list.
  db.db.prepare(`INSERT INTO asset_watchlist_items VALUES (?, ?, NULL, ?, 'ds-demo-2026-11-24')`).run(core.list_id, F.ids.KELOLD, now);
  const listed = (await store.listLists("usr_a")).find((l) => l.list_id === core.list_id).items.find((i) => i.asset_id === F.ids.KELOLD);
  check("a tombstoned item is listed (not dropped) with its successor", listed && listed.lifecycle.status === "tombstoned" && listed.lifecycle.successor_id === resolver.byId(F.ids.KELOLD).lifecycle.successor_id, listed);
  check("another user cannot add to, or remove from, this list", (await store.putItem("usr_b", core.list_id, F.ids.TWC, { limit: LIMIT })).http === 404 &&
    (await store.removeItem("usr_b", core.list_id, F.ids.AUR)).http === 404 && count(db, "asset_watchlist_items", `asset_id = '${F.ids.AUR}'`) === 1);
  check("the owner removes an item", (await store.removeItem("usr_a", core.list_id, F.ids.KELOLD)).ok && count(db, "asset_watchlist_items", `asset_id = '${F.ids.KELOLD}'`) === 0);
  check("removing it again → 404", (await store.removeItem("usr_a", core.list_id, F.ids.KELOLD)).http === 404);
}

/* ---------- quota: its own key, independent of watched wallets ---------- */
{
  const { db: q, store: s } = fresh();
  const L = (await s.createList("usr_a", { name: "L" })).list.list_id;
  const ids = ASSETS.filter((a) => a.lifecycle.status !== "tombstoned").map((a) => a.asset_id);
  check("no finite limit → refused as quota_not_configured (never allowed by default)",
    (await s.putItem("usr_a", L, ids[0], {})).error === "quota_not_configured" && count(q, "asset_watchlist_items") === 0);
  // Fill watched wallets to the Pro cap: asset items still go in.
  const walletCap = TIERS.pro.limits["watchlist.size"];
  for (let i = 0; i < walletCap; i++) q.db.prepare(`INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES (?, 'usr_a', ?, 1)`).run(`ww_${i}`, "0x" + String(i).padStart(40, "0"));
  const r1 = await s.putItem("usr_a", L, ids[0], { limit: 3 });
  check(`watched wallets at their cap (${walletCap}) do not block an asset item`, r1.ok && r1.created, r1);
  await s.putItem("usr_a", L, ids[1], { limit: 3 }); await s.putItem("usr_a", L, ids[2], { limit: 3 });
  const over = await s.putItem("usr_a", L, ids[3], { limit: 3 });
  check("the fourth item at limit 3 → 402 limit_reached naming asset_watchlist.size", over.http === 402 && over.error === "limit_reached" && over.quota_key === QUOTA_KEY && over.used === 3 && over.limit === 3, over);
  const walletUsed = q.db.prepare("SELECT COUNT(*) AS n FROM watched_wallets WHERE user_id = ?").get("usr_a").n;   // worker/handlers/quota.js CARDINALITY_SQL["watchlist.size"]
  check("…and the wallet count the quota endpoint reads is unchanged by asset items", walletUsed === walletCap);
  const quotaSrc = readFileSync(new URL("../worker/handlers/quota.js", import.meta.url), "utf8");
  check("watchlist.size counts watched_wallets only (worker/handlers/quota.js, through wallet-capacity.js)",
    WALLET_COUNT_SQL["watchlist.size"] === "SELECT COUNT(*) AS n FROM watched_wallets WHERE user_id = ?" && /CARDINALITY_SQL = \{\s*\.\.\.WALLET_COUNT_SQL,/.test(quotaSrc) && !/"watchlist\.size":\s*"/.test(quotaSrc));
  const qq = await s.quota("usr_a", 3);
  check("quota() reports { key, used, limit, remaining, status } in the GET /api/quota shape", qq.key === QUOTA_KEY && qq.used === 3 && qq.remaining === 0 && qq.status === "known", qq);
  check("quota() with no configured value is unknown, not 0 used / null left", (await s.quota("usr_a", undefined)).status === "unknown");
  check("a re-PUT of an existing item at the limit is not refused (it adds nothing)", (await s.putItem("usr_a", L, ids[0], { limit: 3, note: "n" })).ok);
  // Concurrency: two adds racing for the last slot.
  const { db: c, store: cs } = fresh();
  const CL = (await cs.createList("usr_a", { name: "C" })).list.list_id;
  await cs.putItem("usr_a", CL, ids[0], { limit: 2 });
  const race = await Promise.all([cs.putItem("usr_a", CL, ids[1], { limit: 2 }), cs.putItem("usr_a", CL, ids[2], { limit: 2 })]);
  check("two concurrent adds for the last slot: exactly one wins", race.filter((r) => r.ok).length === 1 && race.filter((r) => r.http === 402).length === 1 && count(c, "asset_watchlist_items") === 2, race);
}

/* ---------- import: preview, then confirm ---------- */
{
  const { db: i, store: s } = fresh();
  const L = (await s.createList("usr_a", { name: "Imported" })).list.list_id;
  const items = F.legacyLocal.items;
  const preview = await s.importItems("usr_a", { source: "local", items, dry_run: true });
  check("dry run: 1 imported, 2 unmatched with reasons, and nothing written",
    preview.ok && preview.dry_run && preview.imported.length === 1 && preview.imported[0].asset_id === F.ids.AUR &&
    preview.unmatched.map((u) => u.reason).join() === "ambiguous,unknown_asset" && count(i, "asset_watchlist_items") === 0, preview);
  check("the dry-run answer has the shape the client fixture uses", JSON.stringify(preview.imported.map((x) => x.source_item)) === JSON.stringify(F.importPreview.imported.map((x) => x.source_item)) &&
    JSON.stringify(preview.unmatched.map((x) => [x.source_item, x.reason])) === JSON.stringify(F.importPreview.unmatched.map((x) => [x.source_item, x.reason])));
  check("an import with no dry_run flag is a preview (nothing is imported without confirming)", (await s.importItems("usr_a", { source: "local", items })).dry_run === true && count(i, "asset_watchlist_items") === 0);
  check("confirm into another user's list → 404, nothing written", (await s.importItems("usr_b", { source: "local", items, dry_run: false, list_id: L, limit: LIMIT })).http === 404 && count(i, "asset_watchlist_items") === 0);
  const done = await s.importItems("usr_a", { source: "local", items, dry_run: false, list_id: L, limit: LIMIT });
  check("confirm writes exactly the matched item", done.ok && done.imported.length === 1 && count(i, "asset_watchlist_items") === 1 && done.unmatched.length === 2, done);
  const again = await s.importItems("usr_a", { source: "local", items, dry_run: false, list_id: L, limit: LIMIT });
  check("confirming again writes nothing more (already_present)", again.ok && again.imported.length === 0 && again.already_present.length === 1 && count(i, "asset_watchlist_items") === 1, again);
  const L2 = (await s.createList("usr_a", { name: "Tight" })).list.list_id;
  const many = ASSETS.filter((a) => a.lifecycle.status !== "tombstoned").slice(0, 5).map((a) => ({ item: a.asset_id, kind: null }));
  const capped = await s.importItems("usr_a", { source: "local", items: many, dry_run: false, list_id: L2, limit: 3 });
  check("an import that would pass the limit is refused as a whole (402), not half-written", capped.http === 402 && count(i, "asset_watchlist_items", `list_id = '${L2}'`) === 0, capped);
  check("unknown source → 400", (await s.importItems("usr_a", { source: "cloud", items })).http === 400);
  check("a retired id in an import is unmatched with its successor named", (() => {
    const m = matchLegacyItem({ item: F.ids.KELOLD }, resolver); return m.status === "matched" && m.asset.lifecycle.status === "tombstoned"; })() &&
    (await s.importItems("usr_a", { source: "local", items: [{ item: F.ids.KELOLD }] })).unmatched[0].detail.includes("successor"));
}

/* ---------- large batches stay under D1's bind limit ---------- */
{
  const { db: b, store: s } = fresh();
  const L = (await s.createList("usr_a", { name: "Big" })).list.list_id;
  const big = Array.from({ length: 150 }, (_, k) => `ast_${String(k).padStart(26, "0")}`);
  const many = { ...resolver, byId: (id) => /^ast_\d{26}$/.test(id) ? { asset_id: id, name: id, symbol: "S" + id.slice(-3), lifecycle: { status: "active" } } : resolver.byId(id) };
  const s2 = new D1AssetWatchlistStore(b, { resolver: many, clock: () => now, random });
  const r = await s2.importItems("usr_a", { source: "local", items: big.map((id) => ({ item: id })), dry_run: false, list_id: L, limit: 1000 });
  check(`an import of 150 ids binds one JSON parameter, not 150 (D1 allows ${D1_MAX_BOUND_PARAMS})`, r.ok && count(b, "asset_watchlist_items") === 150, r.error ?? r.imported?.length);
  const src = readFileSync(new URL("../worker/lib/asset-watchlist-store-d1.js", import.meta.url), "utf8");
  check("no statement spreads a variable-length list into bound parameters", !/\.\.\.(ids|assetIds|items)\b/.test(src) && !/\.map\(\(\) => "\?"\)/.test(src));
}

/* ---------- visits, export, deletion ---------- */
{
  const v1 = await store.recordVisit("usr_a");
  now += 3600_000;
  const v2 = await store.recordVisit("usr_a");
  check("first visit has no previous; the next returns the earlier time", v1.last_visit_at === null && v2.last_visit_at === now - 3600_000, { v1, v2 });
  const ex = await store.exportForUser("usr_a");
  check("account export lists every list and item with named columns only", ex.length === 2 && ex.every((l) => Object.keys(l).join() === "name,created_at,items") &&
    ex[0].items.every((it) => Object.keys(it).join() === "asset_id,note,added_at"), ex);
  check("export of the second user does not include the first user's lists", !(await store.exportForUser("usr_b")).some((l) => l.name === "Review"));
  const del = await store.deleteForUser("usr_a");
  check("deletion removes every list, item and visit row of the user, and only theirs",
    del.ok && count(db, "asset_watchlists", "user_id = 'usr_a'") === 0 && count(db, "asset_watchlist_items") === 0 &&
    count(db, "asset_watchlist_visits", "user_id = 'usr_a'") === 0 && count(db, "asset_watchlists", "user_id = 'usr_b'") === 1, del);
  const { db: d, store: s } = fresh();
  const L = (await s.createList("usr_b", { name: "B" })).list.list_id;
  await s.putItem("usr_b", L, F.ids.AUR, { limit: LIMIT });
  d.db.exec("DELETE FROM users WHERE id = 'usr_b'");
  check("deleting the account cascades to lists and items", count(d, "asset_watchlists") === 0 && count(d, "asset_watchlist_items") === 0);
  {
    // With foreign keys off (the delete handler's contract does not rely on
    // them), deleteForUser still leaves no orphaned item.
    const { db: e, store: t } = fresh();
    const M = (await t.createList("usr_a", { name: "A" })).list.list_id;
    await t.putItem("usr_a", M, F.ids.AUR, { limit: LIMIT });
    e.db.exec("PRAGMA foreign_keys = OFF");
    await t.deleteForUser("usr_a");
    check("deleteForUser removes items explicitly, even with foreign keys off", count(e, "asset_watchlist_items") === 0 && count(e, "asset_watchlists") === 0);
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
