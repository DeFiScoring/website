/* The feed monitor's scheduled tick (#201), worker/handlers/feed-monitor.js.
 * Run from test/source-monitor.mjs. D1 is test/d1.mjs over the real
 * migrations; every upstream answer is synthetic and nothing is requested.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "../d1.mjs";
import { FEED_PLAN, runFeedMonitor, feedMonitorStatus } from "../../worker/handlers/feed-monitor.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIN = 60_000, HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-01T00:00:00Z");

const probe = (source_id, extra = {}) => ({
  source_id, probe_id: "value", interval_ms: 15 * MIN, retries: 0,
  request: { url: `https://${source_id}.invalid/v` }, shape: { value: "number" }, value_path: "value", ...extra,
});
const planOf = (...ids) => ({ sources: ids.map((source_id) => ({ source_id, daily_budget: 500, licence_class: "display_only" })), probes: ids.map((id) => probe(id)) });
const answer = (body, status = 200, headers = {}) => async () => new Response(JSON.stringify(body), { status, headers });
const GOOD = answer({ value: 100 }), DOWN = answer({}, 500);

/** One database, one movable clock, one switchable upstream. */
function world(plan, extraEnv = {}) {
  const w = { db: new D1(path.join(root, "migrations")), t: T0, up: GOOD, calls: [] };
  w.env = { HEALTH_DB: w.db, FEED_MONITOR_ENABLED: "1", ...extraEnv };
  w.tick = () => runFeedMonitor(w.env, { plan, clock: () => w.t, fetch: async (url, init) => { w.calls.push(String(url)); return w.up(url, init); } });
  w.after = async (ms, up) => { w.t += ms; if (up) w.up = up; return w.tick(); };
  w.state = async () => (await feedMonitorStatus(w.env, { plan, now: w.t })).sources;
  return w;
}
const stored = async (db) => (await db.prepare("SELECT COUNT(*) AS n FROM source_probe_results").first()).n;

export async function feedMonitorChecks(check) {
  /* ---------- off by default ---------- */
  for (const flag of [undefined, "0", "true", "1 "]) {
    const w = world(planOf("a"), { FEED_MONITOR_ENABLED: flag });
    const r = await w.tick();
    check(`tick: FEED_MONITOR_ENABLED=${JSON.stringify(flag)} sends and stores nothing`, r.outcome === "skipped" && r.reason === "disabled" && w.calls.length === 0 && (await stored(w.db)) === 0, r);
  }
  {
    const w = world(FEED_PLAN);
    const r = await w.tick();
    check("tick: the built-in plan is empty, so the flag alone sends nothing", r.reason === "no_probes" && w.calls.length === 0, r);
  }

  /* ---------- each state reaches the stored status ---------- */
  for (const [label, up, ticks, state] of [
    ["healthy", GOOD, 1, "ok"],
    ["timeout", async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); }, 3, "failing"],
    ["HTTP error", DOWN, 3, "failing"],
    ["rate limit", answer({}, 429), 3, "rate-limited"],
    ["renamed field", answer({ amount: 100 }), 1, "schema-drift"],
  ]) {
    const w = world(planOf("a"));
    w.up = up;
    await w.tick();
    for (let i = 1; i < ticks; i++) await w.after(15 * MIN);
    const [row] = await w.state();
    check(`status: ${label} reads ${state}`, row.state === state, row);
  }
  {
    const plan = planOf("a", "b");
    plan.sources[0].corroborated_by = "b";
    const w = world(plan);
    w.up = async (url) => new Response(JSON.stringify({ value: String(url).includes("//a.") ? 100 : 110 }));
    const r = await w.tick();
    const rows = await w.state();
    check("status: two sources that disagree read diverging, on the primary only", rows[0].state === "diverging" && rows[1].state === "ok" && r.notify.length === 1 && r.notify[0].source_id === "a", { rows, r });
  }
  {
    const w = world(planOf("a"));
    const never = await w.state();
    await w.tick();
    w.t += 31 * MIN;
    const late = await w.state();
    check("status: unknown before the first run, and unknown again once the monitor stops running", never[0].state === "unknown" && late[0].state === "unknown" && late[0].reasons.includes("monitor_not_run_recently"), { never, late });
  }

  /* ---------- one notice per incident ---------- */
  {
    const w = world(planOf("a", "b"));
    const notices = [];
    const step = async (up) => { const r = await w.after(15 * MIN, up); notices.push(r.notify.map((n) => `${n.source_id}:${n.kind}:${n.state}`)); };
    await step(GOOD);
    const aDown = async (url) => (String(url).includes("//a.") ? DOWN() : GOOD());
    for (let i = 0; i < 6; i++) await step(aDown);
    await step(GOOD); await step(GOOD);
    check("notify: nothing on the first good run; opened once at the third failure; resolved once",
      JSON.stringify(notices) === JSON.stringify([[], [], [], ["a:opened:failing"], [], [], [], ["a:resolved:ok"], []]), notices);
  }
  {
    // The monitor itself was down: that is not each source's incident.
    const w = world(planOf("a"));
    await w.tick();
    const r = await w.after(5 * HOUR);
    check("notify: a gap in the monitor's own runs opens no source incident", r.notify.length === 0, r.notify);
  }

  {
    const plan = planOf("a", "b");
    const [b] = plan.sources.splice(1), [pb] = plan.probes.splice(1);
    const w = world(plan);
    await w.tick();
    plan.sources.push(b); plan.probes.push(pb);
    const r = await w.after(15 * MIN);
    check("notify: a source added later and healthy gives no notice", r.probed === 2 && r.notify.length === 0, r.notify);
  }

  /* ---------- when a probe is due ---------- */
  {
    const w = world(planOf("a"));
    await w.tick();
    const same = await w.tick();
    const early = await w.after(15 * MIN - 5_000);
    check("due: a repeated tick asks nothing; a trigger five seconds early still runs", same.probed === 0 && same.skipped[0].reason === "not_due" && early.probed === 1, { same, early });
  }
  {
    const w = world(planOf("a"));
    w.up = answer({}, 429, { "retry-after": "3600" });
    await w.tick();
    const soon = await w.after(15 * MIN), later = await w.after(46 * MIN);
    check("due: Retry-After is honoured across ticks", soon.probed === 0 && soon.skipped[0].reason === "retry_after" && later.probed === 1, { soon, later });
  }

  /* ---------- request budget ---------- */
  {
    const plan = planOf("a");
    plan.sources[0].daily_budget = 5;
    plan.probes[0].retries = 2;
    const w = world(plan);
    w.up = DOWN;
    const r1 = await w.tick(), r2 = await w.after(15 * MIN), r3 = await w.after(15 * MIN);
    check("budget: retries count, the last probe gets only what is left, then none is sent",
      r1.requests === 3 && r2.requests === 2 && r3.requests === 0 && r3.skipped[0].reason === "budget_spent" && w.calls.length === 5, { r1, r2, r3 });
    const next = await w.after(24 * HOUR);
    check("budget: it is a rolling 24 hours", next.requests === 3, next);
    delete plan.sources[0].daily_budget;
    const none = await w.after(15 * MIN);
    check("budget: a source without one is not probed", none.probed === 0 && none.skipped[0].reason === "no_budget", none);
  }

  /* ---------- the monitor's own credentials ---------- */
  {
    const key = "fx" + "k".repeat(30);
    const plan = planOf("a");
    plan.sources[0].credential = "FEED_MONITOR_A_KEY";
    plan.probes[0].request = (k) => ({ url: `https://a.invalid/v?apikey=${k}` });
    const w = world(plan, { FEED_MONITOR_A_KEY: key });
    await w.tick();
    const rows = JSON.stringify((await w.db.prepare("SELECT * FROM source_probe_results").all()).results);
    check("credential: the monitor's key is sent and never stored", w.calls[0].includes(key) && !rows.includes(key) && rows.includes("a.invalid"), rows);
    delete w.env.FEED_MONITOR_A_KEY;
    w.env.A_KEY = key;
    const r = await w.after(15 * MIN);
    check("credential: once revoked nothing is sent, whatever other keys exist", r.probed === 0 && r.skipped[0].reason === "credential_missing" && (await w.state())[0].state === "not-configured", r);
    plan.sources[0].credential = "A_KEY";
    const other = await w.after(15 * MIN);
    check("credential: a product key is refused", other.probed === 0 && other.skipped[0].reason === "credential_not_monitor_owned", other);
  }

  /* ---------- storage failures ---------- */
  {
    const w = world(planOf("a"));
    w.env.HEALTH_DB = { prepare() { throw new Error("D1 down"); } };
    const r = await w.tick();
    check("storage: unreadable results stop the tick before any request", r.outcome === "failed" && r.reason === "results_unreadable" && w.calls.length === 0, r);
  }
  {
    const w = world(planOf("a"));
    w.up = answer({ amount: 1 });
    w.env.HEALTH_DB = { prepare: (sql) => w.db.prepare(sql), batch: async () => { throw new Error("D1 down"); } };
    const lost = await w.tick();
    w.env.HEALTH_DB = w.db;
    const next = await w.after(15 * MIN);
    check("storage: a tick that cannot store gives no notice; the next one gives it once", lost.outcome === "failed" && lost.notify.length === 0 && next.notify.length === 1, { lost, next });
  }

  /* ---------- writes one table, imports no writer ---------- */
  {
    const w = world(planOf("a"));
    const tables = (await w.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'source_probe_results' ORDER BY name").all()).results.map((r) => r.name);
    const hash = async () => {
      const h = createHash("sha256");
      for (const t of tables) h.update(t + JSON.stringify((await w.db.prepare(`SELECT * FROM "${t}"`).all()).results));
      return h.digest("hex");
    };
    const h0 = await hash();
    await w.tick();
    w.up = DOWN;
    for (let i = 0; i < 4; i++) await w.after(15 * MIN);
    check(`isolation: ${tables.length} other tables are unchanged after five ticks`, tables.length > 50 && h0 === (await hash()) && (await stored(w.db)) === 5, tables.length);
    const src = readFileSync(path.join(root, "worker/handlers/feed-monitor.js"), "utf8");
    const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    check("isolation: the handler imports only the monitor and its result store", JSON.stringify(imports) === JSON.stringify(["../lib/source-monitor.js", "../lib/source-probe-results-d1.js"]) && !/\bimport\(/.test(src), imports);
  }
}
