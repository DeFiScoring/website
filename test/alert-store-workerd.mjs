/* The json_each(?) id-list paths on workerd's own D1 (#228, #226).
 *
 * #706 replaced one-parameter-per-id IN lists in worker/lib/alert-store-d1.js
 * with one bound JSON array read through json_each, so a 150-row digest no
 * longer passes D1's 100-parameter limit. test/alert-store-d1.mjs proves it
 * on the node:sqlite shim; this suite runs the same calls on workerd's D1
 * (Miniflare, local, offline) with every migration applied the way wrangler
 * applies them, and checks the shim answers identically:
 *   insertDeliveries(150), claim(150) as one atomic statement, a refused
 *   re-claim, finish(150), listDeliveries over 150 event ids, getEvents(150),
 *   and an all-or-none claim with one row not claimable.
 * The proposed asset-watchlist store (#226) uses the same pattern for its
 * quota-guarded insert; its 150-id import runs here too.
 *
 * Standalone, so no shared file changes: test/workerd-runtime.mjs (group M)
 * is not edited. Synthetic rows only; nothing leaves the machine.
 */
import fs from "node:fs";
import path from "node:path";
import * as H from "../scripts/workerd-harness.mjs";
import { D1 } from "./d1.mjs";
import { D1AlertStore } from "../worker/lib/alert-store-d1.js";
import { D1AssetWatchlistStore } from "../worker/lib/asset-watchlist-store-d1.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const PROPOSAL = path.join(H.ROOT, "test/fixtures/asset-watchlists/proposed-asset-watchlists.sql");
const SEED = [
  "INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('usr_test_1', '0x00000000000000000000000000000000000000a2', 1, 1)",
  "INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, created_at, updated_at) VALUES ('rul_test_hf', 'usr_test_1', '0x000000000000000000000000000000000000beef', 'health_factor', '{}', 1, 1)",
  "INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('chn_mail', 'usr_test_1', 'email', 'nobody@example.invalid', 1, 1)",
];
const N = 150;
const rows = Array.from({ length: N }, (_, i) => ({ id: `dlv_big_${String(i).padStart(3, "0")}`, event_id: `evt_big_${i}`, rule_id: "rul_test_hf",
  user_id: "usr_test_1", channel_id: "chn_mail", status: "queued", attempt: 0, fired_at: 1, payload: { i } }));
const ids = rows.map((r) => r.id);

async function scenario(db) {
  for (const s of SEED) await db.prepare(s).run();
  let token = 0;
  const store = new D1AlertStore(db, { clock: () => 1_780_000_000_000, token: () => "tok" + (++token) });
  const out = {};
  const t = async (k, fn) => { try { out[k] = await fn(); } catch (e) { out[k] = "throws: " + (e.cause?.message || e.message); } };
  await t("insert", async () => { const r = await store.insertDeliveries(structuredClone(rows)); return { inserted: r.inserted.length, existing: r.existing.length }; });
  await t("claim", () => store.claim(ids, 5));
  await t("reclaim", () => store.claim(ids.slice(0, 60), 6));
  await t("finish", async () => { await store.finish(ids, { status: "sent", delivered_at: 7 }); return "ok"; });
  await t("sent", async () => ids.filter((id) => store.get(id)?.status === "sent").length);
  await t("list", async () => (await store.listDeliveries({ event_ids: rows.map((r) => r.event_id) })).filter((r) => r.status === "sent").length);
  await t("events", async () => (await store.getEvents(rows.map((r) => r.event_id))).length);
  // All or none: one row already sending makes the whole 120-row claim fail and change nothing.
  await t("partial", async () => {
    const more = rows.slice(0, 120).map((r) => ({ ...r, id: r.id.replace("big", "par"), event_id: r.event_id.replace("big", "par") }));
    await store.insertDeliveries(structuredClone(more));
    await store.claim([more[5].id], 8);
    const ok = await store.claim(more.map((r) => r.id), 9);
    const still = (await db.prepare("SELECT COUNT(*) AS n FROM alert_deliveries WHERE id LIKE 'dlv_par_%' AND status = 'queued'").first()).n;
    return { claimed: ok, still_queued: still };
  });
  // Asset watchlists (#226, proposed schema): a 150-id import is one quota-guarded statement.
  await t("watchlist", async () => {
    const asset = (id) => /^ast_\d{26}$/.test(id) ? { asset_id: id, name: id, symbol: "S", lifecycle: { status: "active" } } : null;
    const s = new D1AssetWatchlistStore(db, { resolver: { byId: asset }, clock: () => 1, random: () => new Uint8Array(16).fill(7) });
    const list = (await s.createList("usr_test_1", { name: "Big" })).list.list_id;
    const items = Array.from({ length: N }, (_, k) => ({ item: `ast_${String(k).padStart(26, "0")}` }));
    const over = await s.importItems("usr_test_1", { source: "local", items, dry_run: false, list_id: list, limit: 149 });
    const afterOver = await s.used("usr_test_1");
    const ok = await s.importItems("usr_test_1", { source: "local", items, dry_run: false, list_id: list, limit: 150 });
    return { over: over.error ?? "ok", after_over: afterOver, imported: ok.imported?.length ?? ok.error, used: await s.used("usr_test_1") };
  });
  return out;
}

const want = {
  insert: { inserted: N, existing: 0 }, claim: true, reclaim: false, finish: "ok", sent: N, list: N, events: 0,
  partial: { claimed: false, still_queued: 119 },
  watchlist: { over: "limit_reached", after_over: 0, imported: N, used: N },
};

// workerd D1 through Miniflare: no persistence, no network.
const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
const mf = new Miniflare(convertV4MiniflareOptions({
  cf: false, name: "alert-store-workerd", modules: true,
  script: "export default { fetch() { return new Response('alert-store-workerd'); } };",
  compatibilityDate: H.readProdConfig().compatibility_date,
  d1Databases: { HEALTH_DB: "alert-store-workerd" },
  outboundService: () => new Response("outbound disabled", { status: 503 }),
}));
let workerd;
try {
  await mf.ready;
  const db = await mf.getD1Database("HEALTH_DB");
  const m = await H.applyMigrations(db, H.migrationFiles());
  check(`every migration applies on workerd D1 (${m.applied.length})`, !m.failedAt, m);
  await H.execSqlFile(db, PROPOSAL);
  workerd = await scenario(db);
} finally {
  await mf.dispose();
}
const shimDb = new D1(path.join(H.ROOT, "migrations"));
shimDb.db.exec(fs.readFileSync(PROPOSAL, "utf8"));
const shim = await scenario(shimDb);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
check(`workerd: insertDeliveries(${N}) reports every row inserted (the refresh binds one JSON parameter)`, same(workerd.insert, want.insert), workerd.insert);
check(`workerd: claim(${N}) is one atomic statement and succeeds (one parameter per id failed at 48)`, workerd.claim === true, workerd.claim);
check("workerd: a re-claim of rows already sending is refused as a whole", workerd.reclaim === false, workerd.reclaim);
check(`workerd: finish(${N}) marks every row sent`, workerd.finish === "ok" && workerd.sent === N, { finish: workerd.finish, sent: workerd.sent });
check(`workerd: listDeliveries over ${N} event ids returns every row`, workerd.list === N, workerd.list);
check(`workerd: getEvents over ${N} ids stays under the bind limit`, workerd.events === 0, workerd.events);
check("workerd: a 120-row claim with one row not claimable changes no row (all or none)", same(workerd.partial, want.partial), workerd.partial);
check(`workerd: the asset-watchlist import of ${N} ids is all or none against the quota (149 refused, 150 accepted)`, same(workerd.watchlist, want.watchlist), workerd.watchlist);
check("the node:sqlite shim answers every call exactly as workerd does", same(shim, workerd), { shim, workerd });

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
