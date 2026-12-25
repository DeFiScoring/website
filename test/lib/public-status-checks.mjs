/* Public service status and held scores (#820), over the real migrations and
 * the real Worker: worker/lib/public-status.js, GET /api/v1/status, the badge,
 * the share card and page, and the two score answers. Synthetic rows only.
 * Called from test/job-lag.mjs. Contract: docs/data-contracts/public-status.md.
 */
import { D1, KV } from "../d1.mjs";
import worker from "../../worker/index.js";
import { publicHealth, holdFrom } from "../../worker/lib/public-status.js";
import { heldScore } from "../../worker/handlers/wallet-score.js";
import { FEED_PLAN } from "../../worker/handlers/feed-monitor.js";
import { recordProbeResults } from "../../worker/lib/source-probe-results-d1.js";
import { healthFromStatus, publicStatus } from "../../assets/js/pro/trust.js";

const MIN = 60_000, HOUR = 60 * MIN, BASE = "https://defiscoring.com";
const W = "0x" + "ab".repeat(20);
const iso = (t) => new Date(t).toISOString();

const run = (db, startedAt, outcome, { finished = startedAt + 1000, detail = null } = {}) => db.prepare(
  "INSERT INTO job_runs (job, started_at, lease_expires_at, finished_at, outcome, detail) VALUES ('rescore', ?, ?, ?, ?, ?)",
).bind(startedAt, startedAt + MIN, finished, outcome, detail).run();
const probe = (source_id, at, ok) => ({
  source_id, probe_id: "p", request: "GET api.example.test/x", at: iso(at), ok, attempts: 1, latency_ms: 20, http_status: ok ? 200 : 500,
  error: ok ? null : "http_error", drift: null, value: null, data_as_of: null, retry_after_s: null, freshness_dataset: null,
});
const PLAN = {
  sources: [{ source_id: "secret-price-a", component: "price_feeds", daily_budget: 100 }, { source_id: "secret-price-b", component: "price_feeds", daily_budget: 100 },
    { source_id: "secret-rpc", component: "chain_reads", daily_budget: 100 }],
  probes: ["secret-price-a", "secret-price-b", "secret-rpc"].map((source_id) => ({ source_id, probe_id: "p", interval_ms: 30 * MIN })),
};

export async function publicStatusChecks(check) {
  const now = Date.now();
  const world = (extra = {}) => ({ HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ALLOWED_ORIGINS: BASE, ...extra });
  const ON = { PUBLIC_STATUS_ENABLED: "true" };
  const get = async (env, path, init) => {
    const res = await worker.fetch(new Request(BASE + path, init), env, { waitUntil() {} });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  const score = (db) => db.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, 742, ?, ?)")
    .bind(W, JSON.stringify({ model: "2026.11", coverage: 1 }), Date.UTC(2026, 11, 1)).run();
  const surfaces = (env) => Promise.all([`/badge/${W}.svg`, `/card/${W}.svg`, `/share/${W}`].map((p) => get(env, p)));

  /* ---- scoring evidence ---- */
  const scoring = async (rows, extra) => { const env = world(extra); for (const [ago, ...r] of rows) await run(env.HEALTH_DB, now - ago, ...r); return (await publicHealth(env, { now })).scoring; };
  check("#820 no run recorded: scoring has no state (unknown), never ok", (await scoring([])) === undefined);
  const good = await scoring([[5 * MIN, "ok"]]);
  check("#820 a recent finished run: ok, with its own time", good.state === "ok" && good.last_verified_at === iso(now - 5 * MIN + 1000), good);
  check("#820 runs that had nothing due show the job working, though none is a success", (await scoring([[20 * MIN, "skipped"], [5 * MIN, "skipped"]]))?.state === "ok");
  const late = await scoring([[5 * HOUR, "ok"]]);
  check("#820 no run for longer than three schedules: stopped, last verified at the last success", late.state === "stopped" && late.last_verified_at === iso(now - 5 * HOUR + 1000) && late.checked_at === iso(now), late);
  check("#820 two failures after a recent success: degraded", (await scoring([[25 * MIN, "ok"], [15 * MIN, "failed"], [5 * MIN, "failed"]])).state === "degraded");
  check("#820 failing for longer than three schedules: stopped", (await scoring([[3 * HOUR, "ok"], [15 * MIN, "failed"], [5 * MIN, "failed"]])).state === "stopped");
  const never = await scoring([[15 * MIN, "failed"], [5 * MIN, "failed"]]);
  check("#820 only failures on record: stopped, and the last verified time is null, not invented", never.state === "stopped" && never.last_verified_at === null, never);
  check("#820 scoring switched off by the operator: stopped", (await scoring([[5 * MIN, "ok"]], { DISABLED_JOBS: "rescore=secret reason" })).state === "stopped");

  /* ---- feed evidence ---- */
  const feeds = async (rows, flag = "1") => {
    const env = world({ FEED_MONITOR_ENABLED: flag });
    const saved = await recordProbeResults(env.HEALTH_DB, rows.map(([id, ago, ok]) => probe(id, now - ago, ok)));
    if (saved.error || saved.refused.length) throw new Error("fixture not stored: " + JSON.stringify(saved));
    return publicHealth(env, { now, plan: PLAN });
  };
  const ticks = (id, oks, last = MIN) => oks.map((ok, i) => [id, last + (oks.length - 1 - i) * 30 * MIN, ok]);
  const up = [true, true, true, true], down = [true, false, false, false];
  let h = await feeds([...ticks("secret-price-a", up), ...ticks("secret-price-b", up), ...ticks("secret-rpc", up)]);
  check("#820 every source answering: price feeds and chain reads ok", h.price_feeds.state === "ok" && h.chain_reads.state === "ok", h);
  h = await feeds([...ticks("secret-price-a", up), ...ticks("secret-price-b", down), ...ticks("secret-rpc", up)]);
  check("#820 one of two price sources down: degraded, chain reads unaffected, no score held", h.price_feeds.state === "degraded" && h.chain_reads.state === "ok" && holdFrom(h) === null, h);
  h = await feeds([...ticks("secret-price-a", down), ...ticks("secret-price-b", down), ...ticks("secret-rpc", up)]);
  check("#820 every price source down: stopped, last verified at the last good answer", h.price_feeds.state === "stopped" && h.price_feeds.last_verified_at === iso(now - 91 * MIN) && holdFrom(h).last_verified_at === iso(now - 91 * MIN), h);
  const gone = [false, false, false, false];
  h = await feeds([...ticks("secret-price-a", gone), ...ticks("secret-price-b", gone)]);
  check("#820 a stop that outlives the stored history still holds scores, with no time claimed", h.price_feeds.state === "stopped" && holdFrom(h)?.last_verified_at === null && !h.chain_reads, h);
  h = await feeds([...ticks("secret-price-a", down, 5 * HOUR), ...ticks("secret-price-b", down, 5 * HOUR)]);
  check("#820 the monitor itself is late: unknown, not stopped", !h.price_feeds, h);
  check("#820 the monitor is off: old results are not evidence", !(await feeds([...ticks("secret-price-a", down), ...ticks("secret-price-b", down)], "0")).price_feeds);
  check("#820 a score computed on request is held for a stopped price feed, not for stopped scheduled scoring",
    holdFrom({ scoring: { state: "stopped", last_verified_at: null } }, { live: true }) === null && holdFrom({ price_feeds: { state: "stopped", last_verified_at: null } }, { live: true }) !== null);
  check("#820 no database, or one that cannot be read: no evidence and no throw", JSON.stringify(await publicHealth({})) === "{}" &&
    JSON.stringify(await publicHealth({ HEALTH_DB: { prepare() { throw new Error("synthetic"); } }, FEED_MONITOR_ENABLED: "1" }, { plan: PLAN })) === "{}");

  /* ---- the route ---- */
  for (const flag of [undefined, "1", "TRUE"]) {
    const env = world({ PUBLIC_STATUS_ENABLED: flag });
    await score(env.HEALTH_DB); await run(env.HEALTH_DB, now - 5 * HOUR, "ok");
    const r = await get(env, "/api/v1/status"), s = await surfaces(env);
    check(`#820 PUBLIC_STATUS_ENABLED=${flag}: the route is a typed 404 and scores are drawn as before`,
      r.status === 404 && JSON.parse(r.text).data.error.code === "not_found" && s.every((x) => /742/.test(x.text) && x.headers.get("x-defiscoring-data-status") === null));
  }
  const env = world(ON);
  await score(env.HEALTH_DB); await run(env.HEALTH_DB, now - 5 * HOUR, "ok", { detail: "secret detail" });
  const r = await get(env, "/api/v1/status"), body = JSON.parse(r.text);
  check("#820 GET /api/v1/status: 200, never cached, unknown parts are listed as unknown, the hold is stated",
    r.status === 200 && r.headers.get("cache-control") === "no-store" && body.status === "partial" && body.data.current_scores_held === true &&
    body.data.components.map((c) => `${c.component}:${c.state}`).join() === "price_feeds:unknown,chain_reads:unknown,scoring:stopped", body);
  check("#820 the status names no job, source, count, detail or wallet", !/secret|rescore|depth|parked|0xab/i.test(r.text), r.text);
  check("#820 status is read-only", (await get(env, "/api/v1/status", { method: "POST", body: "{}" })).status === 405);
  const ui = publicStatus(healthFromStatus(body), { now: iso(now) });
  check("#820 the trust page reads that answer as an interruption, with the last verified time", ui.cause === "interrupted" && ui.banner.includes(iso(now - 5 * HOUR + 1000)), ui);

  /* ---- badge, card, share page ---- */
  const held = await surfaces(env);
  check("#820 held: badge, card and share page show no score, say paused, give its date", held.every((x) => x.status === 200 && !/742/.test(x.text) && /paused/i.test(x.text) && /2026-12-01/.test(x.text)), held.map((x) => x.text.slice(0, 160)));
  check("#820 held: not cached, and marked stale for an embedder", held.every((x) => x.headers.get("cache-control") === "no-store" && x.headers.get("x-defiscoring-data-status") === "stale"));
  const other = (await get(env, `/badge/0x${"cd".repeat(20)}.svg`)).text;
  check("#820 held: a wallet with no scan still says so", /no scan yet/.test(other) && !/paused/i.test(other));
  const back = world(ON);
  await score(back.HEALTH_DB); await run(back.HEALTH_DB, now - MIN, "ok");
  check("#820 scoring running: the score is drawn and cacheable", (await surfaces(back)).every((x) => /742/.test(x.text) && /public/.test(x.headers.get("cache-control"))));

  /* ---- the two score answers, with a stopped price feed ---- */
  const live = world({ ...ON, FEED_MONITOR_ENABLED: "1" });
  await recordProbeResults(live.HEALTH_DB, [...ticks("secret-price-a", down), ...ticks("secret-price-b", down)].map(([id, ago, ok]) => probe(id, now - ago, ok)));
  await live.DEFI_CACHE.put("health:v2:" + W, JSON.stringify({ success: true, scored: true, score: 742, wallet: W }));
  const post = () => get(live, "/api/health-score", { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ wallet: W }) });
  // The built-in plan is empty until an owner fills it; its lists are filled here and emptied again.
  FEED_PLAN.sources.push(...PLAN.sources.slice(0, 2)); FEED_PLAN.probes.push(...PLAN.probes.slice(0, 2));
  try {
    const p = JSON.parse((await post()).text);
    check("#820 POST /api/health-score, cached score: the answer carries the hold", p.score === 742 && p.current_score_hold?.reason === "price_feed_stopped" && p.current_score_hold.last_verified_at === iso(now - 91 * MIN), p);
    check("#820 the hold is not written to the cache", !/current_score_hold/.test(JSON.stringify(await live.DEFI_CACHE.get("health:v2:" + W, "json"))));
    check("#820 an unscored answer gets no hold, and nothing is added while the feature is off", JSON.stringify([await heldScore(live, { scored: false }), await heldScore({ ...live, PUBLIC_STATUS_ENABLED: "" }, { scored: true })]) === "[{},{}]");
  } finally { FEED_PLAN.sources.length = 0; FEED_PLAN.probes.length = 0; }
}
