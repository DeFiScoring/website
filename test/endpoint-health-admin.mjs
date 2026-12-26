// Stored endpoint health (#209): migration 0089, the guarded snapshot writer,
// the admin node routes that serve it, how the page words it, and the routing
// gate. D1 on the node:sqlite shim, and the store and read again on workerd.
// The recorder itself is tested by endpoint-health.mjs. Offline, synthetic.
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { consoleWorld } from "./lib/console-world.mjs";
import { sample } from "./lib/health-samples.mjs";
import * as H from "../scripts/workerd-harness.mjs";
import { D1 } from "./d1.mjs";
import { createHealthRecorder, healthGate, DEFAULTS, LATENCY_CLASSES, REASON_CODES } from "../worker/lib/chain/health.js";
import { createD1HealthStore, recordHealthSnapshot, HEALTH_TABLE, dayOf } from "../worker/lib/chain/health-store-d1.js";
import { storedHealthView, servedHealth } from "../worker/lib/chain/health-view.js";
import { ERROR_CODES } from "../worker/lib/chain/interface.js";
import { fromEnrollmentList, fromEnrollmentDetail, withStoredHealth, renderFleet, renderNodeDetail, healthFacts } from "../assets/js/admin-nodes-view.js";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 900)));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const logged = [];
for (const k of ["warn", "error", "info", "debug"]) console[k] = (...a) => logged.push(a.map(String).join(" "));
const MIN = 60_000, DAY = 86_400_000, T = Date.UTC(2026, 11, 20, 12);
const LEAK = /:\/\/|bind:|FIXTURE_NODE|node\.example|10\.0\.0\.8|localhost|no such table|SELECT/i;
const ID = "ep_fx_eth", OTHER = "ep_fx_base";
const list = async (w, who = "infra_operator") => w.call(who, "/api/admin/nodes");
const detail = async (w, id = ID) => w.call("infra_operator", "/api/admin/nodes/" + id);
const of = (r, id = ID) => r.body.health.rows.find((h) => h.endpoint_id === id);
const raw = (w, set, ...b) => w.db.db.exec("PRAGMA ignore_check_constraints = ON") ?? w.run(`UPDATE ${HEALTH_TABLE} SET ${set}`, ...b);

/* ---- the routes ---- */
{
  const w = consoleWorld(), now = Date.now(), row = sample(ID, now);
  const bare = await list(w);
  check("nothing stored: not_recorded, and every endpoint reads unknown", bare.body.health.status === "not_recorded" && bare.body.health.rows.length === bare.body.endpoints.length && bare.body.health.rows.every((h) => h.health === "unknown" && h.metrics === null), bare.body.health);
  await createD1HealthStore(w.db).recordSnapshot([row], now);
  const l = await list(w), d = await detail(w), m = of(l).metrics, x = row.metrics;
  check("list: health and all seven metric groups come back as recorded", l.status === 200 && of(l).health === "healthy" && ["last_verified", "head_lag_blocks", "finalized_lag_blocks", "reorg_depth", "latency", "errors", "divergence", "fallback"].every((k) => isDeepStrictEqual(m[k], x[k])), of(l));
  check("detail: the same row for that endpoint only", d.status === 200 && d.body.health.rows.length === 1 && same({ ...of(d), age_ms: 0 }, { ...of(l), age_ms: 0 }), d.body.health);
  check("list: an endpoint with no row stays unknown beside a healthy one", of(l, OTHER).health === "unknown" && of(l, OTHER).reasons[0] === "not_recorded", of(l, OTHER));
  const without = ({ health, ...b }) => b;
  check("the rest of the answer is what it was without health", same(without(l.body), without(bare.body)));
  check("the permission is the same: no role 403, signed out 401, without health", (await Promise.all([["plain", 403], [null, 401]].map(async ([who, s]) => { const r = await list(w, who); return r.status === s && !/health/.test(r.text); }))).every(Boolean));
  const plan = w.db.db.prepare(`EXPLAIN QUERY PLAN SELECT h.day FROM provider_endpoints e LEFT JOIN ${HEALTH_TABLE} h ON h.endpoint_id = e.id AND h.day = (SELECT MAX(d.day) FROM ${HEALTH_TABLE} d WHERE d.endpoint_id = e.id AND d.day <= '2026-12-20')`).all().map((r) => r.detail);
  check("the read finds the newest day by key: stored days are never scanned", plan.some((p) => /SEARCH h /.test(p)) && plan.some((p) => /SEARCH d /.test(p)) && !plan.some((p) => /SCAN (h|d)\b/.test(p)), plan);

  w.db.db.exec(`DROP TABLE ${HEALTH_TABLE}`);
  const before = logged.length, gone = await list(w), goneD = await detail(w);
  check("table missing (production today): both routes answer 200, health is unavailable, never healthy", gone.status === 200 && goneD.status === 200 && [gone, goneD].every((r) => r.body.health.status === "unavailable" && !r.body.health.rows.length) && same(without(gone.body), without(bare.body)) && goneD.body.history.length === 1, [gone.text, goneD.text]);
  check("table missing: expected, so nothing is logged on every read", logged.length === before, logged);
  w.db.db.exec(`CREATE TABLE ${HEALTH_TABLE} (endpoint_id TEXT)`);
  const broken = await list(w);
  check("read failure: 200, unavailable, and the log line names no table, query or host", broken.status === 200 && broken.body.health.status === "unavailable" && logged.length > before && !LEAK.test(logged.join("\n")) && !LEAK.test(broken.text), [broken.text, logged]);
  check("an unknown node is still 404, with no health", await detail(w, "none").then((r) => r.status === 404 && !/"health"/.test(r.text)));
}

/* ---- staleness ---- */
{
  const w = consoleWorld(), store = createD1HealthStore(w.db), view = (now) => storedHealthView(w.db, { endpointId: ID, now, probeIntervalMs: MIN }).then((v) => v.rows[0]);
  await store.recordSnapshot([sample(ID, T)], T);
  const on = await view(T + MIN), late = await view(T + MIN + 1), ahead = await view(T - MIN - 1), next = await view(T + 40 * DAY);
  check("a probe exactly one interval old is still current", on.health === "healthy" && on.age_ms === MIN, on);
  check("older than the interval: unknown, and no current value is served", late.health === "unknown" && late.reasons[0] === "stale_or_never_probed" && same(Object.keys(late.metrics), ["last_verified", "probed_at", "probe_ok"]) && late.metrics.last_verified.at === T, late);
  check("weeks later: still unknown, with the dated last block", next.health === "unknown" && next.metrics.last_verified.number === 1200);
  check("a probe dated in the future is unknown, not fresh", ahead.health === "unknown", ahead);
  await store.recordSnapshot([sample(ID, T + 3 * DAY)], T + 3 * DAY);
  check("a row for a day that has not come does not hide today's", (await view(T + 1)).health === "healthy");
  const w2 = consoleWorld(), s2 = createD1HealthStore(w2.db);
  await s2.recordSnapshot([sample(ID, T - 5 * MIN)], T);
  check("a fresh write of an old probe is still old: age is the probe's, not the write's", (await storedHealthView(w2.db, { endpointId: ID, now: T, probeIntervalMs: MIN })).rows[0].health === "unknown");
  await s2.recordSnapshot([sample(ID, T + 1, { probed_at: null, health: "unknown", reasons: ["stale_or_never_probed"] })], T + 1);
  check("never probed: unknown", (await storedHealthView(w2.db, { endpointId: ID, now: T + 1 })).rows[0].health === "unknown");
}

/* ---- malformed and hostile stored values ---- */
{
  const w = consoleWorld(), store = createD1HealthStore(w.db), now = Date.now();
  const put = async () => { w.run(`DELETE FROM ${HEALTH_TABLE}`); await store.recordSnapshot([sample(ID, now), { ...sample(OTHER, now), chain_id: "base" }], now); };
  for (const [what, set] of [["broken JSON", "latency_json = '{'"], ["a list where an object belongs", "error_by_code_json = '[]'"], ["reasons that are not a list", "reasons_json = '{}'"], ["null reasons", "reasons_json = 'null'"],
    ["an unknown state", "health = 'fine'"], ["healthy after a failed probe", "probe_ok = 0"], ["healthy with a reason against it", `reasons_json = '["divergence"]'`], ["text for a divergence", "divergence_latest_json = '\"x\"'"]]) {
    await put(); raw(w, `${set} WHERE endpoint_id = '${ID}'`);
    const r = await list(w);
    check(`${what}: that row is unknown, the other endpoint and the route are unaffected`, r.status === 200 && of(r).health === "unknown" && of(r).reasons[0] === "record_unreadable" && of(r, OTHER).health === "healthy", [r.status, of(r), of(r, OTHER)]);
  }
  await put();
  raw(w, "health = 'unhealthy', last_verified_hash = ?1, reasons_json = json_array('probe_failed:node.example.invalid', 'node.example.invalid', ?1), fallback_state = ?1, head_lag_blocks = ?1, latency_json = json_object(?1, 1, 'head', json_object('p95_ms', ?1)), error_by_code_json = json_object(?1, 1), divergence_latest_json = json_object('block', ?1, 'endpoint_hash', ?1, 'reference_endpoint', ?1, 'url', ?1)", "https://user:key@node.example.invalid/10.0.0.8");
  for (const [n, r] of [["list", await list(w)], ["detail", await detail(w)]]) check(`${n}: a location in any stored column is dropped, not served`, r.status === 200 && of(r).health === "unhealthy" && !LEAK.test(r.text), r.text);
}

/* ---- the schema and the store refuse locations ---- */
{
  const db = new D1("./migrations"), store = createD1HealthStore(db), URLS = ["https://node.example.invalid/rpc", "10.0.0.8", "localhost", "bind:NODE_KEY", "a/b"];
  await store.recordSnapshot([sample(ID, T)], T);
  const refused = (sql, ...b) => { try { db.db.prepare(sql).run(...b); return false; } catch (e) { return /constraint/i.test(e.message); } };
  const open = (cols) => cols.filter((c) => !refused(`UPDATE ${HEALTH_TABLE} SET ${c} = ?`, c.endsWith("_json") ? JSON.stringify({ x: URLS[0] }) : URLS[0]));
  const cols = db.db.prepare(`PRAGMA table_info(${HEALTH_TABLE})`).all().map((c) => c.name);
  check(`schema: a URL is refused in every one of the ${cols.length} columns`, cols.length === 29 && !open(cols).length, open(cols));
  check("schema: an endpoint id shaped like a host, IP, path or credential is refused", URLS.every((u) => refused(`UPDATE ${HEALTH_TABLE} SET endpoint_id = ?`, u)));
  check("schema: seeded ids with a colon are accepted", !refused(`UPDATE ${HEALTH_TABLE} SET endpoint_id = 'alchemy:ethereum'`));
  check("schema: no text column can grow without limit", ["reasons_json", "latency_json", "max_p95_json", "error_by_code_json", "divergence_latest_json"].every((c) => refused(`UPDATE ${HEALTH_TABLE} SET ${c} = ?`, JSON.stringify(["x".repeat(5000)]))));
  const code = async (r) => { try { await store.recordSnapshot([r], T); return "stored"; } catch (e) { return e.code; } };
  const bad = [];
  for (const u of URLS) for (const [f, r] of Object.entries({
    id: sample(u, T), chain: { ...sample(ID, T), chain_id: u }, reason: sample(ID, T, { health: "unhealthy", reasons: ["probe_failed:" + u] }),
    hash: sample(ID, T, { last_verified: { number: 1, hash: u + "/", at: T } }), latency: sample(ID, T, { latency: { [u]: { p95_ms: 1, samples: 1 } } }),
    errors: sample(ID, T, { errors: { total: 1, requests: 1, rate: 1, by_code: { [u]: 1 } } }), divergence: sample(ID, T, { divergence: { count: 1, latest: { block: 1, reference_endpoint: u } } }),
  })) { const c = await code(r); if (!/^(location_shaped_|value_invalid)/.test(c)) bad.push([f, u, c]); }
  check("store: a location in any field is refused before the write", !bad.length, bad);
  check("store: a host name in a reason is refused", await code(sample(ID, T, { reasons: ["probe_failed:node.example.invalid"] })) === "location_shaped_reason");
}

/* ---- the snapshot writer ---- */
{
  const db = new D1("./migrations"), store = createD1HealthStore(db), sleeps = [], sleep = async (ms) => { sleeps.push(ms); };
  const recorder = createHealthRecorder({ clock: () => T });
  recorder.observeHeads("a", "x", { latest: { number: 9, hash: "h9" }, finalized: { number: 7, hash: "h7" } }, T);
  recorder.observeHeads("https://node.example.invalid", "x", { latest: { number: 9, hash: "h9" } }, T);
  const ends = [{ id: "a", provider_id: "p", chain_id: "x" }, { id: "https://node.example.invalid", provider_id: "p", chain_id: "x" }];
  const go = (o = {}) => recordHealthSnapshot({ recorder, endpoints: ends.slice(0, 1), store, now: T, sleep, ...o });
  const ok = await go();
  check("writer: one snapshot from the recorder to the table", ok.ok && ok.written === 1 && ok.attempts === 1 && (await store.latest("a")).metrics.last_verified.number === 9, ok);
  const part = await go({ endpoints: ends, now: T + 1 });
  check("writer: a refused row is left out by index, the others are written, and the result is not ok", !part.ok && part.written === 1 && same(part.refused, [{ index: 1, code: "location_shaped_id" }]) && part.error === null && !LEAK.test(JSON.stringify(part)), part);
  const failing = (n, message = "D1_ERROR: network lost at https://node.example.invalid") => { let k = 0; return { calls: () => k, recordSnapshot: async (...a) => { if (k++ < n) throw new Error(message); return store.recordSnapshot(...a); } }; };
  const twice = failing(2), r2 = await go({ store: twice, now: T + 2 });
  check("writer: two failures, then written on the third try, waiting longer each time", r2.ok && r2.attempts === 3 && r2.error === null && same(sleeps, [100, 200]), [r2, sleeps]);
  const dead = failing(99), r3 = await go({ store: dead });
  check("writer: a store that keeps failing gives a named failure after 3 tries, without the database's text", !r3.ok && r3.error === "write_failed" && dead.calls() === 3 && r3.written === 0 && !LEAK.test(JSON.stringify(r3)), r3);
  const many = failing(99); await go({ store: many, attempts: 1e9 });
  check("writer: the number of tries is capped", many.calls() === 5, many.calls());
  const con = failing(99, "D1_ERROR: CHECK constraint failed: health"), r4 = await go({ store: con });
  check("writer: a value the schema refuses is not retried", r4.error === "write_refused" && con.calls() === 1, r4);
  const none = new D1("./migrations"); none.db.exec(`DROP TABLE ${HEALTH_TABLE}`);
  const r5 = await go({ store: createD1HealthStore(none) });
  check("writer: table missing is named and not retried", r5.error === "table_missing" && r5.attempts === 1, r5);
  const thrown = [];
  for (const o of [{ recorder: null }, { endpoints: null }, { now: NaN }, { store: null }, { thresholdsFor: () => { throw new Error("x"); } }, { store: failing(9), sleep: async () => { throw new Error("x"); } }]) {
    try { const r = await go(o); if (r.ok || !r.error) thrown.push([Object.keys(o), r]); } catch (e) { thrown.push([Object.keys(o), e.message]); }
  }
  try { await recordHealthSnapshot(); } catch (e) { thrown.push(["no arguments", e.message]); }
  check("writer: broken arguments give a failure, never an exception", !thrown.length, thrown);
  check("writer: nothing of this was logged", !LEAK.test(logged.join("\n")));
}

/* ---- folding, growth and retention: the shim and workerd's own D1 ---- */
async function scenario(db) {
  const store = createD1HealthStore(db), out = {}, lag = (now, n, o = {}) => sample("a", now, { head_lag_blocks: n, ...o });
  await store.recordSnapshot([lag(T, 5)], T);
  await store.recordSnapshot([lag(T, 5)], T);
  out.replayed = (await store.latest("a")).snapshots;
  await store.recordSnapshot([lag(T - MIN, 90, { health: "unhealthy", reasons: ["head_lag"] })], T - MIN);
  const late = await store.latest("a");
  out.late = [late.metrics.head_lag_blocks, late.health, late.observed_at === T, late.day_max.head_lag_blocks, late.worst_health];
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.recordSnapshot([lag(T + 1 + i, i, { latency: { state: { p95_ms: i, samples: 1 } } })], T + 1 + i)));
  const c = await store.latest("a");
  out.concurrent = [c.snapshots, c.metrics.head_lag_blocks, c.day_max.p95_ms];
  let refused = false; try { await store.recordSnapshot([sample("b", T), { ...sample("c", T), metrics: { ...sample("c", T).metrics, head_lag_blocks: -1 } }], T); } catch { refused = true; }
  out.batch = [refused, await store.footprint("b")];
  const ends = ["a", "b", "c"], heavy = Object.fromEntries(LATENCY_CLASSES.map((k) => [k, { p95_ms: 12345.678901234567, samples: 256 }]));
  for (let d = 1; d <= 4; d++) for (let i = 0; i < 30; i++) {
    const now = T + d * DAY + i * MIN;
    await store.recordSnapshot(ends.map((id) => sample(id, now, { health: "unhealthy", reasons: REASON_CODES.filter((r) => r !== "p95").concat(LATENCY_CLASSES.map((k) => "p95:" + k)), latency: heavy, errors: { total: 9e15, requests: 9e15, rate: 1, by_code: Object.fromEntries(ERROR_CODES.map((k) => [k, 9e15])) } })), now);
  }
  out.rows = (await db.prepare(`SELECT endpoint_id, COUNT(*) AS n FROM ${HEALTH_TABLE} GROUP BY endpoint_id ORDER BY endpoint_id`).all()).results.map((r) => r.n);
  out.bytes = (await db.prepare(`SELECT MAX(length(reasons_json) + length(latency_json) + length(max_p95_json) + length(error_by_code_json) + length(divergence_latest_json)) AS n FROM ${HEALTH_TABLE}`).first()).n;
  await store.recordSnapshot([lag(T, 1)], T);
  out.oldDay = (await store.latest("a")).day;
  const p = await store.prune({ retentionDays: 2, now: T + 4 * DAY });
  out.prune = [p, await store.footprint("a"), (await store.prune({ retentionDays: 2, now: T + 4 * DAY })).deleted];
  await db.prepare("INSERT INTO providers (id, name, kind, owner_class, status, created_at, updated_at) VALUES ('fx', 'Fixture', 'simulator', 'designated_owner', 'active', 1, 1)").run();
  for (const id of ["a", "z"]) await db.prepare("INSERT INTO provider_endpoints (id, provider_id, chain_id, created_at, updated_at) VALUES (?, 'fx', ?, 1, 1)").bind(id, id === "a" ? "ethereum" : "base").run();
  const now = T + 4 * DAY + 29 * MIN;
  out.view = (await storedHealthView(db, { now })).rows.filter((r) => ["a", "z"].includes(r.endpoint_id));
  await db.prepare(`DROP TABLE ${HEALTH_TABLE}`).run();
  out.gone = [(await storedHealthView(db, { now })).status, (await recordHealthSnapshot({ recorder: createHealthRecorder({ clock: () => T }), endpoints: [{ id: "a" }], store, now: T })).error];
  return out;
}
const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
const mf = new Miniflare(convertV4MiniflareOptions({
  cf: false, name: "endpoint-health", modules: true, script: "export default { fetch() { return new Response('endpoint-health'); } };",
  compatibilityDate: H.readProdConfig().compatibility_date, d1Databases: { HEALTH_DB: "endpoint-health" },
  outboundService: () => new Response("outbound disabled", { status: 503 }),
}));
let workerd;
try {
  await mf.ready;
  const db = await mf.getD1Database("HEALTH_DB"), m = await H.applyMigrations(db, H.migrationFiles());
  check(`workerd: every migration applies (${m.applied.length}), 0089 with them`, !m.failedAt && m.applied.includes("0089_endpoint_health.sql"), m);
  workerd = await scenario(db);
} finally { await mf.dispose(); }
const shim = await scenario(new D1("./migrations"));
for (const [where, r] of [["workerd", workerd], ["shim", shim]]) {
  check(`${where}: writing the newest snapshot again does not count twice`, r.replayed === 1, r.replayed);
  check(`${where}: a late snapshot leaves the latest values and adds to the day's highest and worst`, same(r.late, [5, "healthy", true, 90, "unhealthy"]), r.late);
  check(`${where}: 20 snapshots at once all fold, and the newest one's values stay`, same(r.concurrent, [22, 19, { head: 41, state: 87.5 }]), r.concurrent);
  check(`${where}: a refused row undoes its whole batch`, same(r.batch, [true, 0]), r.batch);
  check(`${where}: growth is one row per endpoint per day, 30 snapshots a day`, same(r.rows, [5, 4, 4]), r.rows);
  check(`${where}: the fullest row the recorder can produce keeps under 2 KB of text`, r.bytes > 500 && r.bytes < 2048, r.bytes);
  check(`${where}: a late write to an old day does not become the latest`, r.oldDay === dayOf(T + 4 * DAY), r.oldDay);
  check(`${where}: prune keeps exactly the days asked for, and again deletes nothing`, same(r.prune, [{ deleted: 7, kept_from: dayOf(T + 3 * DAY) }, 2, 0]), r.prune);
  check(`${where}: the read serves the stored endpoint and an unknown one`, r.view.length === 2 && r.view.find((v) => v.endpoint_id === "a").health === "unhealthy" && r.view.find((v) => v.endpoint_id === "z").health === "unknown", r.view);
  check(`${where}: with the table gone the read is unavailable and the write names it`, same(r.gone, ["unavailable", "table_missing"]), r.gone);
}
check("the shim and workerd give the same results", same(shim, workerd));

/* ---- how the page words it ---- */
{
  const now = T, ep = { id: ID, provider_id: "fx-sim", owner_class: "third_party", state: "registered" };
  const wrap = (h, status = "ok") => ({ status, rows: h ? [h] : [] });
  const served = (o, at = now) => { const row = sample(ID, now, o); const c = row.metrics; return servedHealth(ID, {
    observed_at: now, probed_at: c.probed_at, probe_ok: c.probe_ok == null ? null : +c.probe_ok, health: row.health, reasons_json: JSON.stringify(row.reasons),
    last_verified_number: c.last_verified?.number, last_verified_hash: c.last_verified?.hash, last_verified_at: c.last_verified?.at, head_lag_blocks: c.head_lag_blocks, finalized_lag_blocks: c.finalized_lag_blocks,
    reorg_depth_latest: c.reorg_depth.latest, reorg_depth_max: c.reorg_depth.max, latency_json: JSON.stringify(c.latency), errors_total: c.errors.total, requests: c.errors.requests, error_rate: c.errors.rate, error_by_code_json: JSON.stringify(c.errors.by_code),
    divergence_count: c.divergence.count, divergence_latest_json: JSON.stringify(c.divergence.latest), fallback_state: c.fallback.state, last_switch_at: c.fallback.last_switch_at }, at); };
  const fleet = (h, s) => renderFleet(withStoredHealth(fromEnrollmentList({ endpoints: [ep] }), wrap(h, s)));
  const node = (h, s) => renderNodeDetail(withStoredHealth(fromEnrollmentDetail({ endpoint: ep }), wrap(h, s)));
  const SEVEN = ["Block 1200", "0xabababab", "Head: 0 blocks", "Finalized: 1 block", "Highest: 3 blocks", "State 88 ms", "3 of 60 calls (5%)", "timeout 2", "1 found", "Latest at block 1100, against ep_fx_base", "serving", "Last switch 2026-12-20T11:59:00Z"];
  for (const [n, html] of [["list", fleet(served())], ["detail", node(served())]]) {
    check(`page ${n}: all seven metric groups are worded`, SEVEN.every((t) => html.includes(t)) && html.includes("pill--healthy"), SEVEN.filter((t) => !html.includes(t)));
    check(`page ${n}: no control`, !/<(button|form|input|select|a)\b/i.test(html));
  }
  for (const [n, render] of [["list", fleet], ["detail", node]]) {
    const old = render(served({}, now + DEFAULTS.probeIntervalMs + 1)), gone = render(null, "unavailable"), empty = render(servedHealth(ID, null, now), "not_recorded");
    check(`page ${n}: an old measurement reads Unknown, never healthy, connected or 0 blocks behind`, /pill--unknown/.test(old) && !/pill--(healthy|connected)|0 blocks|Last switch/.test(old) && old.includes("Not probed recently") && old.includes("Block 1200"), old);
    check(`page ${n}: unavailable is said, and nothing reads healthy`, gone.includes('data-health="unavailable"') && gone.includes("Unknown") && !/pill--healthy/.test(gone), gone);
    check(`page ${n}: nothing stored is said`, empty.includes('data-health="not_recorded"') && !/pill--healthy/.test(empty), empty);
  }
  check("page: an answer without a health part reads as unavailable", renderFleet(withStoredHealth(fromEnrollmentList({ endpoints: [ep] }), undefined)).includes('data-health="unavailable"'));
  const evil = "<img src=x onerror=1>", bad = fleet({ endpoint_id: ID, health: evil, reasons: [evil], metrics: { ...sample(ID, now).metrics, last_verified: { number: evil, hash: evil, at: evil }, fallback: { state: evil }, divergence: { count: 1, latest: { block: evil, reference_endpoint: evil } } } });
  check("page: every value is escaped", !bad.includes("<img") && bad.includes("&lt;img"));
  const zero = healthFacts(sample(ID, now, { errors: { total: 0, requests: 0, rate: null, by_code: {} }, latency: {}, reorg_depth: { latest: null, max: null }, head_lag_blocks: null }));
  check("page: nothing measured is told apart from zero", zero[1][0] === "Head: Unknown" && zero[2][0] === "None observed" && zero[3][0] === "No calls measured" && zero[4][0] === "No calls recorded", zero);
  check("page: no health at all is Unknown in all seven groups", healthFacts(null).length === 7 && healthFacts(null).every((x) => x[0] === "Unknown"));
}

/* ---- the routing gate ---- */
{
  const rows = [["ok", "healthy"], ["slow", "degraded"], ["bad", "unhealthy"], ["old", "unknown"]].map(([endpoint_id, health]) => ({ endpoint_id, health })), ids = rows.map((r) => r.endpoint_id).concat("new");
  const pass = (g) => ids.filter(g.isHealthy).join();
  check("gate: off by default, and only true switches it on", [undefined, {}, { enabled: false }, { enabled: "true", unknown: "refuse" }, { enabled: 1, unknown: "refuse" }].every((o) => pass(healthGate(rows, o)) === ids.join()));
  const allow = healthGate(rows, { enabled: true, unknown: "allow" }), refuse = healthGate(rows, { enabled: true, unknown: "refuse" });
  check("gate on: unhealthy is refused, degraded kept, unknown as chosen", pass(allow) === "ok,slow,old,new" && pass(refuse) === "ok,slow" && same(allow.refused, ["bad"]) && same(allow.unmeasured, ["old"]), [pass(allow), pass(refuse)]);
  let threw = false; try { healthGate(rows, { enabled: true }); } catch { threw = true; }
  check("gate on: what to do with unknown has no default", threw);
}
check("no location, credential or database text was logged by the whole suite", !LEAK.test(logged.join("\n")), logged);

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
