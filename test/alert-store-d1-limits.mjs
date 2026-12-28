// D1 bound-parameter limits for the alert store (#228).
//
// D1 refuses a statement with more than 100 bound parameters. A digest
// claims every deferred delivery of a channel in one call, and a quiet
// window can hold far more than 47, so the adapter must not bind one
// parameter per id. This runs the same probes on:
//   - the node:sqlite shim (test/d1.mjs), which enforces the 100 limit (#631);
//   - with --workerd, D1 inside workerd (the lockfile's Miniflare), local and
//     offline: no account, no remote call, outbound fetch disabled.
// and requires identical outcomes on both.
//
// Tables: every migration on main, including 0040_alert_store.sql.
// Probes: claim of 47, 48 and 150 ids (all-or-nothing: one unclaimable id in
// a 150-id claim leaves every row untouched), finish of 150 ids, getEvents of
// 101 ids, listDeliveries of 101 event ids, insertDeliveries of 101 rows
// followed by a refresh that sees every committed row.
//
//   node test/alert-store-d1-limits.mjs            # shim only (npm test speed)
//   node test/alert-store-d1-limits.mjs --workerd  # shim and workerd, compared
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { D1AlertStore } from "../worker/lib/alert-store-d1.js";
import { runTick, sweep } from "../worker/lib/alert-pipeline.js";
import { DEFAULT_POLICY, STATUS } from "../worker/lib/alert-delivery.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = path.join(ROOT, "migrations");
const T0 = Date.parse("2026-06-01T12:00:00Z");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const SEED = [
  "INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('usr_test_1', '0x00000000000000000000000000000000000000a2', 1, 1)",
  "INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, created_at, updated_at) VALUES ('rul_test_big', 'usr_test_1', '0x000000000000000000000000000000000000beef', 'health_factor', '{}', 1, 1)",
  "INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('chn_mail', 'usr_test_1', 'email', 'nobody@example.invalid', 1, 1)",
];

const pad = (n) => String(n).padStart(4, "0");
const row = (i, extra = {}) => ({
  id: `dlv_${pad(i)}`, rule_id: "rul_test_big", channel_id: "chn_mail", user_id: "usr_test_1",
  fired_at: T0 + i, status: "queued", event_id: `ast:rul_test_big:breach:${T0 + i}`, reason: null, attempt: 0,
  payload: { n: i }, ...extra,
});
const ids = (a, b) => Array.from({ length: b - a }, (_, k) => `dlv_${pad(a + k)}`);
const err = (e) => { const m = String(e?.message || e); return /too many SQL variables/.test(m) ? "too_many_sql_variables" : "error:" + m.slice(0, 120); };
async function attempt(fn) { try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, error: err(e) }; } }

/** Every probe, on one fresh database. Returns a plain, comparable object. */
async function probes(db) {
  const store = new D1AlertStore(db, { clock: () => T0, token: () => "tok" });
  const out = {};
  // insert 101 rows (batch of 101 single-row statements), then the refresh.
  const ins = await attempt(() => store.insertDeliveries(Array.from({ length: 101 }, (_, i) => row(i))));
  out.insert_101 = ins.ok ? { inserted: ins.value.inserted.length, existing: ins.value.existing.length } : ins;
  const counted = (await db.prepare("SELECT COUNT(*) AS n FROM alert_deliveries").first()).n;
  out.insert_101_rows_in_table = counted;
  out.insert_101_cache_sees_all = ids(0, 101).every((id) => store.get(id)?.id === id);
  // A second insert of the same 101: all existing, no error.
  const again = await attempt(() => store.insertDeliveries(Array.from({ length: 101 }, (_, i) => row(i))));
  out.insert_101_again = again.ok ? { inserted: again.value.inserted.length, existing: again.value.existing.length } : again;
  // Seed more rows for the claims: 101..399.
  for (let a = 101; a < 400; a += 50) await store.insertDeliveries(Array.from({ length: Math.min(50, 400 - a) }, (_, k) => row(a + k)));

  const claim = async (list) => attempt(() => store.claim(list, T0 + 1));
  out.claim_47 = await claim(ids(0, 47));
  out.claim_48 = await claim(ids(47, 95));
  // All-or-nothing: 150 ids where the last is already sending → nothing claimed.
  const mixed = [...ids(100, 249), "dlv_0000"];
  out.claim_150_one_unclaimable = await claim(mixed);
  out.claim_150_one_unclaimable_untouched = (await db.prepare(
    "SELECT COUNT(*) AS n FROM alert_deliveries WHERE id >= 'dlv_0100' AND id < 'dlv_0249' AND status = 'queued'").first()).n;
  // Unknown id in the list → refused, nothing claimed.
  out.claim_with_unknown_id = await claim([...ids(250, 300), "dlv_missing"]);
  out.claim_with_unknown_id_untouched = (await db.prepare(
    "SELECT COUNT(*) AS n FROM alert_deliveries WHERE id >= 'dlv_0250' AND id < 'dlv_0300' AND status = 'queued'").first()).n;
  out.claim_150 = await claim(ids(100, 250));
  out.claim_150_cache_sending = ids(100, 250).every((id) => store.get(id)?.status === "sending");
  // A duplicate id in a claim list does not let a short list pass as complete.
  out.claim_duplicate_ids = await claim(["dlv_0300", "dlv_0300", "dlv_0301"]);
  out.claim_duplicate_ids_state = (await db.prepare(
    "SELECT status FROM alert_deliveries WHERE id IN ('dlv_0300','dlv_0301') ORDER BY id").all()).results.map((r) => r.status);
  // finish 150 ids
  const fin = await attempt(() => store.finish(ids(100, 250), { status: "sent", delivered_at: T0 + 2, message_id: "m-1" }));
  out.finish_150 = fin.ok ? "ok" : fin;
  out.finish_150_rows_sent = (await db.prepare("SELECT COUNT(*) AS n FROM alert_deliveries WHERE status = 'sent'").first()).n;
  out.finish_150_cache_sent = ids(100, 250).every((id) => store.get(id)?.status === "sent");

  // Events: commit 101 events in one tick, read them back by id.
  const evs = Array.from({ length: 101 }, (_, i) => ({ id: `ast:rul_test_big:breach:${T0 + i}`, rule_id: "rul_test_big", type: "breach", at: T0 + i }));
  const ct = await attempt(() => store.commitTick({ rule_id: "rul_test_big", expected_version: 0, memory: { s: 1 }, events: evs }));
  out.commit_101_events = ct.ok ? { ok: ct.value.ok, inserted: ct.value.inserted_event_ids?.length } : ct;
  const ge = await attempt(() => store.getEvents([...evs.map((e) => e.id).reverse(), "ast:missing"]));
  out.get_events_101 = ge.ok ? { n: ge.value.length, order_kept: ge.value[0]?.id === evs[100].id && ge.value[100]?.id === evs[0].id } : ge;
  const ld = await attempt(() => store.listDeliveries({ event_ids: evs.map((e) => e.id) }));
  out.list_deliveries_101_event_ids = ld.ok ? { n: ld.value.length } : ld;
  const ls = await attempt(() => store.listDeliveries({ event_ids: evs.map((e) => e.id), statuses: ["sent", "sending"], user_id: "usr_test_1", since: 0 }));
  out.list_deliveries_101_filtered = ls.ok ? { n: ls.value.length } : ls;
  return out;
}

/** The same database, counting each call that reaches it. */
function counting(db) {
  const c = { calls: 0 };
  const wrap = (st) => ({ st, bind: (...a) => wrap(st.bind(...a)),
    ...Object.fromEntries(["run", "all", "first"].map((k) => [k, (...a) => { c.calls++; return st[k](...a); }])) });
  return Object.assign(c, { prepare: (sql) => wrap(db.prepare(sql)), batch: (list) => { c.calls += list.length; return db.batch(list.map((x) => x.st)); } });
}

/** End to end: 120 rules breach in one quiet night; the digest sweep sends each once. */
const BIG_RULES = Array.from({ length: 120 }, (_, i) => `rul_test_q${pad(i)}`);
async function pipelineProbe(real, digestMax, budget) {
  const db = counting(real);
  for (const id of BIG_RULES) await db.prepare(`INSERT OR IGNORE INTO alert_rules (id, user_id, wallet_address, kind, params_json, created_at, updated_at)
    VALUES (?, 'usr_test_1', '0x000000000000000000000000000000000000beef', 'health_factor', '{}', 1, 1)`).bind(id).run();
  let tokN = 0;
  const store = new D1AlertStore(db, { clock: () => T0, token: () => `tq${digestMax}-${++tokN}` });
  const sent = [];
  const sender = { async send(m) { sent.push(m); } };
  const NY = { timezone: "America/New_York", quiet_start: "22:00", quiet_end: "07:00" };
  const MAIL = [{ id: "chn_mail", kind: "email", verified: true }];
  const policy = { ...DEFAULT_POLICY, digest_max_items: digestMax, rate_ceiling_per_hour: 1000 };
  const q0 = Date.parse("2026-03-08T04:00:00Z");
  for (const [i, id] of BIG_RULES.entries()) {
    const rule = { id, user_id: "usr_test_1", wallet_address: "0x000000000000000000000000000000000000beef", kind: "health_factor",
      is_active: 1, params_json: JSON.stringify({ trigger: 1.5, clear: { pct: 10 }, coverage_grace_secs: 600 }) };
    for (const [k, v] of [[0, 2], [1, 1]]) {
      const at = q0 + i * 1000 + k * 60_000;
      await runTick(store, { rule, observation: { at, status: "observed", value: v }, now: at, channels: MAIL, sender, prefs: NY, policy });
    }
  }
  const before = sent.length;
  const end = Date.parse("2026-03-08T11:00:00Z");
  const run = (now) => attempt(() => sweep(store, { user_id: "usr_test_1", channels: MAIL, prefs: NY, now, sender, policy, d1_budget: budget }));
  const runs = [];
  let rep;
  for (let k = 0; k < (budget ? 20 : 1); k++) {
    const from = sent.length;
    db.calls = 0;
    rep = await run(end + k * 60_000);
    runs.push({ calls: db.calls, waiting: rep.value?.waiting, oldest: rep.value?.oldest_waiting_at, times: sent.slice(from).flatMap((m) => m.items.map((it) => it.occurred_at)) });
    if (!rep.ok || !rep.value.waiting) break;
  }
  const rows = (await db.prepare("SELECT status, COUNT(*) AS n FROM alert_deliveries WHERE rule_id LIKE 'rul_test_q%' GROUP BY status").all()).results;
  const items = sent.flatMap((m) => m.items.map((it) => it.event_id));
  return {
    sent_during_quiet: before, sweep: rep.ok ? "ok" : rep, messages: sent.length,
    largest_message: Math.max(0, ...sent.map((m) => m.items.length)),
    items_sent: items.length, distinct_items: new Set(items).size,
    statuses: Object.fromEntries(rows.map((r) => [r.status, r.n])),
    ...(budget ? {
      runs: runs.length, within_budget: runs.every((r) => r.calls <= budget), waiting: runs.map((r) => r.waiting),
      oldest_waiting_said: runs.every((r) => (r.waiting ? r.oldest === end : r.oldest === null)),
      oldest_first: runs.every((r, i) => !i || Math.max(...runs[i - 1].times) <= Math.min(...r.times)),
    } : {}),
  };
}

async function shimDb() {
  const db = new D1(MIGRATIONS);   // includes 0040_alert_store.sql
  for (const s of SEED) await db.prepare(s).run();
  return db;
}

async function workerdDb() {
  const { Miniflare, convertV4MiniflareOptions } = await import(path.join(ROOT, "node_modules/miniflare/dist/src/index.js"));
  const { applyMigrations, migrationFiles } = await import("../scripts/workerd-harness.mjs");
  const persist = fs.mkdtempSync(path.join(os.tmpdir(), "alert-d1-limits-"));
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, compatibilityDate: "2025-01-01",
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "alert-limits-local" }, d1Persist: persist,
    outboundService: () => new Response("outbound disabled", { status: 503 }),
  }));
  await mf.ready;
  const db = await mf.getD1Database("DB");
  const m = await applyMigrations(db, migrationFiles());
  if (m.failedAt) throw new Error("migration failed: " + m.failedAt + " " + m.error);
  for (const s of SEED) await db.prepare(s).run();
  return { db, dispose: async () => { await mf.dispose(); fs.rmSync(persist, { recursive: true, force: true }); } };
}

const EXPECT = {
  insert_101: { inserted: 101, existing: 0 },
  insert_101_rows_in_table: 101,
  insert_101_cache_sees_all: true,
  insert_101_again: { inserted: 0, existing: 101 },
  claim_47: { ok: true, value: true },
  claim_48: { ok: true, value: true },
  claim_150_one_unclaimable: { ok: true, value: false },
  claim_150_one_unclaimable_untouched: 149,
  claim_with_unknown_id: { ok: true, value: false },
  claim_with_unknown_id_untouched: 50,
  claim_150: { ok: true, value: true },
  claim_150_cache_sending: true,
  claim_duplicate_ids: { ok: true, value: true },
  claim_duplicate_ids_state: ["sending", "sending"],
  finish_150: "ok",
  finish_150_rows_sent: 150,
  finish_150_cache_sent: true,
  commit_101_events: { ok: true, inserted: 101 },
  get_events_101: { n: 101, order_kept: true },
  list_deliveries_101_event_ids: { n: 101 },
  list_deliveries_101_filtered: { n: 96 }, // 0..94 sending (claims of 47 + 48) and 100 sent
};

const PIPE_EXPECT = {
  // one claim of 120 ids in a single statement (cap above the backlog)
  1000: { sent_during_quiet: 0, sweep: "ok", messages: 1, largest_message: 120, items_sent: 120, distinct_items: 120, statuses: { [STATUS.SENT]: 120 } },
  // the default cap: three digests
  50: { sent_during_quiet: 0, sweep: "ok", messages: 3, largest_message: 50, items_sent: 120, distinct_items: 120, statuses: { [STATUS.SENT]: 120 } },
};
// The same night with room for only some of it in each run (#757): 60 calls, digests of at most 10.
PIPE_EXPECT.budget_60 = { sent_during_quiet: 0, sweep: "ok", messages: 16, largest_message: 10, items_sent: 120, distinct_items: 120, statuses: { [STATUS.SENT]: 120 },
  runs: 6, within_budget: true, waiting: [98, 76, 54, 32, 10, 0], oldest_waiting_said: true, oldest_first: true };
// Room for the reads and not for one alert: nothing is sent or written, and all of it is still said to wait.
PIPE_EXPECT.budget_9 = { sent_during_quiet: 0, sweep: "ok", messages: 0, largest_message: 0, items_sent: 0, distinct_items: 0, statuses: { [STATUS.DEFERRED]: 120 },
  runs: 20, within_budget: true, waiting: Array(20).fill(120), oldest_waiting_said: true, oldest_first: true };
async function all(db) {
  const out = await probes(db);
  for (const cap of Object.keys(PIPE_EXPECT)) {
    await db.prepare("DELETE FROM alert_deliveries WHERE rule_id LIKE 'rul_test_q%'").run();
    await db.prepare("DELETE FROM alert_events WHERE rule_id LIKE 'rul_test_q%'").run();
    await db.prepare("DELETE FROM alert_observations WHERE rule_id LIKE 'rul_test_q%'").run();
    await db.prepare("DELETE FROM alert_rule_state WHERE rule_id LIKE 'rul_test_q%'").run();
    out[`pipeline_digest_cap_${cap}`] = await (cap.startsWith("budget_") ? pipelineProbe(db, 10, Number(cap.slice(7))) : pipelineProbe(db, Number(cap)));
  }
  return out;
}
for (const cap of Object.keys(PIPE_EXPECT)) EXPECT[`pipeline_digest_cap_${cap}`] = PIPE_EXPECT[cap];

const runs = { shim: await all(await shimDb()) };
if (process.argv.includes("--workerd")) {
  const w = await workerdDb();
  try { runs.workerd = await all(w.db); } finally { await w.dispose(); }
}
for (const [where, got] of Object.entries(runs)) {
  for (const [k, want] of Object.entries(EXPECT)) check(`${where}: ${k}`, JSON.stringify(got[k]) === JSON.stringify(want), got[k]);
}
if (runs.workerd) {
  const diff = Object.keys(runs.shim).filter((k) => JSON.stringify(runs.shim[k]) !== JSON.stringify(runs.workerd[k]));
  check("shim and workerd agree on every probe", diff.length === 0, diff.map((k) => ({ k, shim: runs.shim[k], workerd: runs.workerd[k] })));
}
if (process.argv.includes("--json")) console.log(JSON.stringify(runs, null, 1));
const passed = results.filter((r) => r.ok).length;
console.log(`\nalert-store-d1-limits: ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
