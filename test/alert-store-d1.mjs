// D1 alert store (#221, #228): the D1 adapter passes the same repository
// contract as the in-memory store, behaves identically through the pipeline,
// writes nothing when it loses a commit, reads pre-#228 cron rows without
// claiming them, and the proposed schema upgrades a populated database
// without losing a row.
//
// Runs on the node:sqlite D1 shim with every migration on main plus the
// proposal in test/fixtures/alert-d1/. No network; invented users and rules.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { MemoryAlertStore, checkRepositoryContract } from "../worker/lib/alert-store.js";
import { D1AlertStore } from "../worker/lib/alert-store-d1.js";
import { runTick, sweep, verifyReplay, pruneObservations } from "../worker/lib/alert-pipeline.js";
import { STATUS, REASON, deliveryId } from "../worker/lib/alert-delivery.js";
import { loadDir, checkPopulatedUpgrade } from "./migrations-order.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
// The schema is migration 0040 (proposed in #623, slot allocated on #200);
// D1(MIGRATIONS) applies it with every other file.
const MIGRATION_NAME = "0040_alert_store.sql";
const PROPOSAL_PATH = new URL(`../migrations/${MIGRATION_NAME}`, import.meta.url);
const PROPOSAL = readFileSync(PROPOSAL_PATH, "utf8");
const T0 = Date.parse("2026-06-01T12:00:00Z");
const MIN = 60_000, DAY = 86400_000;

const RULES = ["r1", "rul_test_hf", "rul_test_dst", "rul_test_ret", "rul_test_fail", "rul_test_unk"];
async function freshDb() {
  const db = new D1(MIGRATIONS);
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u1', '0x00000000000000000000000000000000000000a1', 1, 1), ('usr_test_1', '0x00000000000000000000000000000000000000a2', 1, 1)`);
  for (const id of RULES) {
    db.db.exec(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, created_at, updated_at)
      VALUES ('${id}', '${id === "r1" ? "u1" : "usr_test_1"}', '0x000000000000000000000000000000000000beef', 'health_factor', '{}', 1, 1)`);
  }
  db.db.exec(`INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('chn_mail', 'usr_test_1', 'email', 'nobody@example.invalid', 1, 1)`);
  return db;
}
let tokenN = 0;
const d1Store = async (hooks) => new D1AlertStore(await freshDb(), { clock: () => T0, token: () => "tok" + (++tokenN), hooks });

/* ---------- the same contract as the memory store ---------- */
{
  const res = await checkRepositoryContract(() => d1Store());
  for (const r of res) check("D1 contract: " + r.name, r.ok, r.detail);
  check("D1 contract: all 13 checks ran", res.length === 13, res.length);
}

/* ---------- parity: one scenario, both stores, identical outcomes ---------- */
class FakeSender {
  constructor() { this.sent = []; this.failNext = 0; }
  async send(m) { if (this.failNext > 0) { this.failNext--; throw new Error("fake 503"); } this.sent.push(m.id); }
}
const RULE = (id, params = { trigger: 1.5, clear: { pct: 10 }, coverage_grace_secs: 600 }) => ({
  id, user_id: "usr_test_1", wallet_address: "0x000000000000000000000000000000000000beef",
  kind: "health_factor", is_active: 1, params_json: JSON.stringify(params),
});
const MAIL = [{ id: "chn_mail", kind: "email", verified: true }];
const NY = { timezone: "America/New_York", quiet_start: "22:00", quiet_end: "07:00" };

async function scenario(store) {
  const out = [];
  const s = new FakeSender();
  const tick = async (rule, at, status, value, extra = {}) =>
    out.push(await runTick(store, { rule, observation: { at, status, value }, now: at, channels: MAIL, sender: s, ...extra }));
  const hf = RULE("rul_test_hf");
  const seq = [[0, "observed", 2], [1, "observed", 1.4], [1, "observed", 1.4], [0, "observed", 2], [2, "unavailable", null],
    [3, "stale", 3], [4, "unavailable", null], [5, "observed", 2], [6, "observed_zero", null]];
  for (const [i, st, v] of seq) await tick(hf, T0 + i * 5 * MIN, st, v);
  // Quiet hours across the spring DST change, then the digest sweep.
  const dst = RULE("rul_test_dst");
  const q0 = Date.parse("2026-03-08T04:00:00Z");
  await tick(dst, q0, "observed", 2, { prefs: NY });
  await tick(dst, q0 + 60 * MIN, "observed", 1, { prefs: NY });
  for (const at of ["2026-03-08T10:59:00Z", "2026-03-08T11:00:00Z", "2026-03-08T11:05:00Z"]) {
    out.push(await sweep(store, { user_id: "usr_test_1", channels: MAIL, prefs: NY, now: Date.parse(at), sender: s }));
  }
  // Bounded retries.
  const fail = RULE("rul_test_fail");
  await tick(fail, T0 + DAY, "observed", 2);
  s.failNext = 10;
  await tick(fail, T0 + DAY + 5 * MIN, "observed", 1);
  for (let k = 1; k <= 6; k++) out.push(await sweep(store, { user_id: "usr_test_1", channels: MAIL, now: T0 + DAY + k * 2 * 3600_000, sender: s }));
  // Retention and replay.
  const ret = RULE("rul_test_ret");
  for (const [d, st, v] of [[0, "observed", 2], [1, "observed", 1.2], [20, "observed", 1.3], [40, "observed", 2]]) await tick(ret, T0 + 5 * DAY + d * DAY, st, v);
  out.push(await pruneObservations(store, ret, { now: T0 + 50 * DAY }));
  out.push(await verifyReplay(store, hf), await verifyReplay(store, ret));
  const rows = (await store.listDeliveries({ user_id: "usr_test_1" })).map(({ legacy, ...r }) => r);
  return { out, sent: s.sent, rows };
}
{
  const mem = await scenario(new MemoryAlertStore());
  const d1 = await scenario(await d1Store());
  const norm = (x) => JSON.stringify(x, (k, v) => (v === undefined ? null : v));
  check("parity: every tick and sweep result is identical", norm(mem.out) === norm(d1.out),
    mem.out.map((o, i) => norm(o) === norm(d1.out[i]) ? null : { i, mem: o, d1: d1.out[i] }).filter(Boolean).slice(0, 2));
  check("parity: the same messages were sent", norm(mem.sent) === norm(d1.sent), { mem: mem.sent, d1: d1.sent });
  const key = (r) => [r.id, r.status, r.reason, r.attempt, r.delivered_at].join("|");
  check("parity: the delivery ledgers match row for row", norm(mem.rows.map(key)) === norm(d1.rows.map(key)),
    { mem: mem.rows.map(key), d1: d1.rows.map(key) });
  check("scenario covers breach, gap, digest, retry exhaustion and replay",
    d1.sent.length >= 3 && d1.rows.some((r) => r.reason === REASON.MAX_ATTEMPTS) && d1.rows.some((r) => r.reason === REASON.DIGEST) &&
    d1.out.filter((o) => o.consistent === true).length === 2, { sent: d1.sent.length });
}

/* ---------- a losing commit writes nothing ---------- */
{
  const store = await d1Store();
  const db = store.db.db;
  const rule = RULE("rul_test_hf");
  await runTick(store, { rule, observation: { at: T0, status: "observed", value: 2 }, now: T0, channels: [] });
  let release; const gate = new Promise((r) => { release = r; });
  let first = true;
  store.hooks.beforeCommit = async () => { if (first) { first = false; await gate; } };
  const sender = new FakeSender();
  const pA = runTick(store, { rule, observation: { at: T0 + 5 * MIN, status: "observed", value: 1 }, now: T0 + 5 * MIN, channels: MAIL, sender });
  await new Promise((r) => setImmediate(r));
  const b = await runTick(store, { rule, observation: { at: T0 + 5 * MIN, status: "observed", value: 1 }, now: T0 + 5 * MIN, channels: MAIL, sender });
  release();
  const a = await pA;
  check("overlapping workers on D1: one commit, the other reloads to duplicate", b.committed && a.outcome === "duplicate" && a.attempts === 2, { a, b });
  check("one event row, one observation row, one send",
    db.prepare("SELECT COUNT(*) n FROM alert_events").get().n === 1 &&
    db.prepare("SELECT COUNT(*) n FROM alert_observations WHERE at = ?").get(T0 + 5 * MIN).n === 1 && sender.sent.length === 1);

  // A direct stale commit: the batch runs but its guarded inserts do not.
  const before = db.prepare("SELECT (SELECT COUNT(*) FROM alert_events) e, (SELECT COUNT(*) FROM alert_observations) o, (SELECT memory_json FROM alert_rule_state WHERE rule_id='rul_test_hf') m").get();
  const stale = await store.commitTick({ rule_id: "rul_test_hf", expected_version: 1, memory: { tampered: true },
    events: [{ id: "ast:rul_test_hf:breached:999", rule_id: "rul_test_hf", type: "breached", at: 999 }], observation: { at: 999, status: "observed", value: 0 } });
  const after = db.prepare("SELECT (SELECT COUNT(*) FROM alert_events) e, (SELECT COUNT(*) FROM alert_observations) o, (SELECT memory_json FROM alert_rule_state WHERE rule_id='rul_test_hf') m").get();
  check("a stale commit on D1 leaves events, observations and memory untouched",
    !stale.ok && stale.conflict && stale.version === 2 && JSON.stringify(before) === JSON.stringify(after), { stale, before, after });
}

/* ---------- pre-#228 cron rows ---------- */
{
  const store = await d1Store();
  const db = store.db.db;
  db.exec(`INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message, delivered_at)
           VALUES ('dlv_legacy1', 'rul_test_hf', 'chn_mail', 'usr_test_1', ${T0}, 'queued', '{"kind":"legacy"}', NULL, NULL)`);
  const [row] = await store.listDeliveries({ user_id: "usr_test_1" });
  check("a row the current cron wrote reads back with its payload, marked legacy",
    row.id === "dlv_legacy1" && row.legacy === true && row.payload.kind === "legacy" && row.attempt === 0, row);
  const s = await sweep(store, { user_id: "usr_test_1", channels: MAIL, now: T0 + DAY, sender: new FakeSender() });
  check("sweep does not pick up or resend a legacy row", s.retried.length === 0 && s.digest.length === 0 && store.get("dlv_legacy1").status === "queued", s);
  // The current cron's own writes still satisfy the widened CHECK.
  let ok = true;
  try {
    db.exec(`UPDATE alert_deliveries SET status = 'sent', delivered_at = ${T0} WHERE id = 'dlv_legacy1'`);
    db.exec(`INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES ('dlv_legacy2', 'rul_test_hf', NULL, 'usr_test_1', ${T0}, 'suppressed', '{}')`);
  } catch { ok = false; }
  check("the current cron's inserts and updates still pass the widened status CHECK", ok);
  let refused = false;
  try { db.exec(`UPDATE alert_deliveries SET status = 'bogus' WHERE id = 'dlv_legacy1'`); } catch { refused = true; }
  check("an unknown status is still refused", refused);
}

/* ---------- the proposal on a populated database ---------- */
{
  const files = [...loadDir(MIGRATIONS)];
  const name = MIGRATION_NAME;
  check("the alert store schema is in migrations/ as " + name, files.some((f) => f.name === name));
  const r = checkPopulatedUpgrade(files);
  const mine = r.steps.find((s) => s.name === name);
  check("populated upgrade: 0040 applies after every earlier migration without losing a row or breaking an old-Worker probe",
    mine && mine.ok && !r.errors.some((e) => e.startsWith(name)), { mine, errors: r.errors.filter((e) => e.startsWith(name)) });
  check("populated upgrade: the rest of main is unaffected", r.errors.filter((e) => !e.startsWith(name)).length === 0, r.errors);
}

/* ---------- get() reflects this instance's latest view ---------- */
{
  const store = await d1Store();
  await store.insertDeliveries([{ id: "dlv_x", event_id: "e", rule_id: "rul_test_hf", user_id: "usr_test_1", status: "queued", attempt: 0, fired_at: 1, payload: { a: 1 }, note: "kept" }]);
  check("non-column fields round-trip through row_json", store.get("dlv_x").note === "kept" && store.get("dlv_x").payload.a === 1);
  await store.claim(["dlv_x"], 5);
  await store.finish(["dlv_x"], { status: STATUS.RETRY_SCHEDULED, attempt: 1, next_at: 100, reason: REASON.SEND_ERROR, error: "fake 503" });
  const g = store.get("dlv_x");
  check("after claim and finish, get() shows the stored row", g.status === STATUS.RETRY_SCHEDULED && g.attempt === 1 && g.next_at === 100 && g.error === "fake 503" && g.note === "kept", g);
  const id = deliveryId("ast:x:breached:1", "chn_mail");
  check("delivery ids are the contract's dlv_ ids", /^dlv_[0-9a-f]{32}$/.test(id));
}

/* ---------- durable outcomes across a restart (#228) ---------- */
// A fresh D1AlertStore on the same database stands for a new Worker
// invocation: no cache, only what D1 holds. The fake sender counts sends.
{
  const db = await freshDb();
  let tok = 0;
  const open = (hooks) => new D1AlertStore(db, { clock: () => T0, token: () => "dur" + (++tok), hooks });
  const rule = RULE("rul_test_unk");
  const sender = new FakeSender();
  const t = (store, i, v) => runTick(store, { rule, observation: { at: T0 + i * 5 * MIN, status: "observed", value: v }, now: T0 + i * 5 * MIN, channels: MAIL, sender });
  const a = open({ failFinish: () => true });
  await t(a, 0, 2);
  const b = await t(a, 1, 1);
  check("durable: send ok + failed bookkeeping is reported sent_unrecorded", b.dispatch?.[0]?.outcome === "sent_unrecorded", b.dispatch);
  const id = deliveryId(b.events[0], "chn_mail");
  const raw = () => db.db.prepare("SELECT status, reason FROM alert_deliveries WHERE id = ?").get(id);
  check("durable: the row stays sending in D1 (not queued, so not claimable again)", raw().status === "sending", raw());
  // Restart before the lease: a sweep must neither resend nor fail it yet.
  const s1 = await sweep(open(), { user_id: "usr_test_1", channels: MAIL, now: T0 + 5 * MIN + 2 * MIN, sender });
  check("durable: inside the lease a restarted sweep leaves it sending and sends nothing", raw().status === "sending" && sender.sent.length === 1, { s1, row: raw() });
  // Restart after the lease: recorded as failed outcome_unknown, never resent.
  const s2 = await sweep(open(), { user_id: "usr_test_1", channels: MAIL, now: T0 + 5 * MIN + 11 * MIN, sender });
  check("durable: after the lease it becomes failed: outcome_unknown", raw().status === STATUS.FAILED && raw().reason === REASON.OUTCOME_UNKNOWN, { s2, row: raw() });
  for (let k = 1; k <= 3; k++) await sweep(open(), { user_id: "usr_test_1", channels: MAIL, now: T0 + k * DAY, sender });
  check("durable: later sweeps on fresh instances never resend it", sender.sent.length === 1, sender.sent);
  // The same transition replayed by an overlapping worker maps to the same row.
  const again = await runTick(open(), { rule, observation: { at: T0 + 5 * MIN, status: "observed", value: 1 }, now: T0 + 6 * MIN, channels: MAIL, sender });
  check("durable: a replayed tick of the same observation sends nothing", sender.sent.length === 1 &&
    db.db.prepare("SELECT COUNT(*) n FROM alert_deliveries WHERE rule_id = 'rul_test_unk'").get().n === 1, again);
}
{
  // A failed send schedules a retry that survives a restart and is sent once.
  const db = await freshDb();
  let tok = 0;
  const open = () => new D1AlertStore(db, { clock: () => T0, token: () => "rty" + (++tok) });
  const rule = RULE("rul_test_fail");
  const sender = new FakeSender();
  await runTick(open(), { rule, observation: { at: T0, status: "observed", value: 2 }, now: T0, channels: MAIL, sender });
  sender.failNext = 1;
  const b = await runTick(open(), { rule, observation: { at: T0 + 5 * MIN, status: "observed", value: 1 }, now: T0 + 5 * MIN, channels: MAIL, sender });
  const id = deliveryId(b.events[0], "chn_mail");
  const row = () => db.db.prepare("SELECT status, attempt, next_at FROM alert_deliveries WHERE id = ?").get(id);
  check("durable retry: a failed send is retry_scheduled with attempt 1 and a due time", row().status === STATUS.RETRY_SCHEDULED && row().attempt === 1 && row().next_at > T0 + 5 * MIN, row());
  await sweep(open(), { user_id: "usr_test_1", channels: MAIL, now: T0 + 5 * MIN + 1000, sender });
  check("durable retry: not retried before it is due", sender.sent.length === 0, row());
  await sweep(open(), { user_id: "usr_test_1", channels: MAIL, now: T0 + 2 * 3600_000, sender });
  await sweep(open(), { user_id: "usr_test_1", channels: MAIL, now: T0 + 3 * 3600_000, sender });
  check("durable retry: sent exactly once after restarts", sender.sent.length === 1 && row().status === STATUS.SENT, { sent: sender.sent, row: row() });
}
/* ---------- large batches stay under D1's 100-bound-parameter limit (#228) ---------- */
{
  // A digest over a long quiet window claims every deferred row for a channel at once. With
  // one parameter per id, claim() failed at 48 ids, and finish(), getEvents(), listDeliveries()
  // and the refresh after insertDeliveries() failed above 100. The shim refuses >100 binds, as D1 does.
  const N = 150;
  const rows = Array.from({ length: N }, (_, i) => ({ id: `dlv_big_${String(i).padStart(3, "0")}`, event_id: `evt_big_${i}`, rule_id: "rul_test_hf",
    user_id: "usr_test_1", channel_id: "chn_mail", status: "queued", attempt: 0, fired_at: 1, payload: { i } }));
  const ids = rows.map((r) => r.id);
  const d1 = await d1Store(), mem = new MemoryAlertStore();
  const run = async (store) => {
    const out = {};
    try { out.insert = await store.insertDeliveries(structuredClone(rows)); } catch (e) { out.insert = "throws: " + e.message; }
    try { out.claim = await store.claim(ids, 5); } catch (e) { out.claim = "throws: " + e.message; }
    try { out.reclaim = await store.claim(ids.slice(0, 60), 6); } catch (e) { out.reclaim = "throws: " + e.message; }
    try { await store.finish(ids, { status: STATUS.SENT, delivered_at: 7 }); out.finish = "ok"; } catch (e) { out.finish = "throws: " + e.message; }
    try { out.list = (await store.listDeliveries({ event_ids: rows.map((r) => r.event_id) })).map((r) => r.status); } catch (e) { out.list = "throws: " + e.message; }
    try { out.events = (await store.getEvents(rows.map((r) => r.event_id))).length; } catch (e) { out.events = "throws: " + e.message; }
    return out;
  };
  const a = await run(d1), b = await run(mem);
  check(`insertDeliveries(${N}) reports every row inserted and refreshes without a bind error`, a.insert.inserted?.length === N && a.insert.existing.length === 0, a.insert);
  check(`claim(${N}) is one atomic statement and succeeds (it failed at 48 ids)`, a.claim === true, a.claim);
  check("a re-claim of already-sending rows is refused as a whole", a.reclaim === false, a.reclaim);
  check(`finish(${N}) updates every row`, a.finish === "ok" && ids.every((id) => d1.get(id).status === STATUS.SENT), a.finish);
  check(`listDeliveries over ${N} event ids returns every row`, Array.isArray(a.list) && a.list.length === N && a.list.every((s) => s === STATUS.SENT), typeof a.list === "string" ? a.list : a.list.length);
  check(`getEvents over ${N} ids does not exceed the bind limit`, a.events === 0, a.events);
  check("the D1 store and the memory store agree on the large batch", JSON.stringify({ ...a, insert: a.insert.inserted?.length }) === JSON.stringify({ ...b, insert: b.insert.inserted?.length }), { a, b });
  const partial = await d1Store();
  await partial.insertDeliveries(structuredClone(rows.slice(0, 120)));
  await partial.claim(["dlv_big_005"], 5);
  check("a large claim with one row not claimable changes no row (all or none)", (await partial.claim(ids.slice(0, 120), 6)) === false &&
    ids.slice(0, 120).filter((id) => id !== "dlv_big_005").every((id) => partial.get(id).status === "queued"));
  check("a claim listing one id twice behaves as the memory store does", (await (await d1Store()).insertDeliveries(structuredClone(rows.slice(0, 1))), true) &&
    (await (async () => { const s = await d1Store(); await s.insertDeliveries(structuredClone(rows.slice(0, 1))); return s.claim(["dlv_big_000", "dlv_big_000"], 5); })()) ===
    (await (async () => { const s = new MemoryAlertStore(); await s.insertDeliveries(structuredClone(rows.slice(0, 1))); return s.claim(["dlv_big_000", "dlv_big_000"], 5); })()));
  const src = readFileSync(new URL("../worker/lib/alert-store-d1.js", import.meta.url), "utf8");
  check("no statement spreads a variable-length id list into bound parameters", !/marks\((ids|event_ids|statuses)\.length\)/.test(src) && !/\.\.\.(ids|event_ids|statuses)\b/.test(src));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
