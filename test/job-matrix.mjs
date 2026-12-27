// Scheduled-job failure matrix (#147, job half).
//
// For each scheduled job on main (sanctions refresh, wallet re-score, alert
// scan, asset ingestion) and each injected failure kind, five assertions from #147:
//   (a) the job records an outcome for the failed work
//   (b) nothing fabricated is persisted (no score, alert, or replacement list
//       built from an outage)
//   (c) other subjects are still processed
//   (d) retry/backoff state is updated for the failed subject
//   (e) subrequests per tick stay within the platform limit
//   (f) re-score only: the tick stays within its own configured budget
//       (RESCORE_SUBREQUEST_BUDGET); a separate check confirms the tick's
//       reported subrequests equal the requests that left it
//
// A case that fails today is registered in test/known-failures.json with its
// observed failure signature and the issue that tracks the fix. The register
// is strict: a different failure, an expired entry or an expected failure that
// starts passing fails this suite. KNOWN_FAILURES_DUMP=1 prints each failing
// case's observed signature, for registering or reviewing one. Asset
// ingestion (#144) is in this matrix below, driven through its fixture
// adapter, and so is backfill (#145); its resume, rewind and replay behaviour
// is in test/backfill.mjs.
//
// All data is synthetic. It does not describe a customer wallet or a verified
// production incident. No request leaves the process: the provider harness is
// fail-closed and every other host is answered below.
import { readFileSync } from "node:fs";
import { D1, KV } from "./d1.mjs";
import { installProviderHarness, FAULT_KINDS, OVERRIDE_HOST } from "./lib/provider-faults.mjs";
import * as rescoreModule from "../worker/handlers/rescore.js";
const { runScheduledRescore } = rescoreModule;
import { scanAlertRules } from "../worker/handlers/cron.js";
import { refreshSanctionsList, _resetSanctionsCache } from "../worker/lib/sanctions.js";
import { createRegister } from "./lib/known-failures.mjs";
import { runScheduledIngest, ingestStatus } from "../worker/handlers/ingest.js";
import { planBackfill, controlBackfill, runBackfillTick, backfillReport } from "../worker/lib/backfill.js";
import { fixtureAdapter } from "../worker/lib/ingest-adapters.js";
import { jobLag } from "../worker/lib/job-lag.js";
import { FIXTURE_BASE } from "../worker/lib/ingest-adapters.js";
import { EXPLORER_RETRY } from "../worker/lib/providers.js";

EXPLORER_RETRY.wait = async () => {};   // the injected faults do not pass, so nothing to wait for

const results = [];
const report = { pass: 0, xfail: 0, fail: 0, xpass: 0 };
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// The platform ceiling comes from the #193 limits table
// (docs/architecture/data-plane.json, cell workers.subrequests) when that
// cell is confirmed for the account's plan; otherwise the Free-plan figure
// (50) applies, which is the strictest. This is the platform's limit; each
// job's own configured budget is checked separately in (f).
function platformSubrequestLimit() {
  try {
    const doc = JSON.parse(readFileSync(new URL("../docs/architecture/data-plane.json", import.meta.url), "utf8"));
    const cell = (doc.limits || []).find((c) => c.id === "workers.subrequests");
    if (cell && cell.status === "confirmed" && Number.isFinite(cell.value)) return { value: cell.value, source: `data-plane.json (${cell.plan}, read ${cell.read_on})` };
  } catch { /* fall through to the strictest figure */ }
  return { value: 50, source: "Free-plan fallback: workers.subrequests not confirmed" };
}
const PLATFORM = platformSubrequestLimit();
const SUBREQUEST_BUDGET = PLATFORM.value;
console.log(`subrequest limit per invocation: ${SUBREQUEST_BUDGET} (${PLATFORM.source})`);

const KINDS = [...FAULT_KINDS, "empty"];

// Expected failures live in test/known-failures.json (#568), one entry per
// exact case ("rescore:timeout:a"), with the failure's observed signature, the
// owning issue, a cause group, a reviewer role and an expiry. A failing case is
// expected only when its signature matches; a different failure, an expired
// entry or a registered case that now passes fails this suite.
const KF = createRegister("job-matrix");
const kfProblems = [];

function assertCase(job, kind, a, label, cond, detail, observed = {}) {
  const key = `${job}:${kind}:${a}`;
  const name = `${job} × ${kind} (${a}) ${label}`;
  if (!cond && process.env.KNOWN_FAILURES_DUMP) console.log(`known-failure-observed ${JSON.stringify({ suite: "job-matrix", case: key, observed })}`);
  if (KF.has(key)) {
    const e = KF.entry(key);
    if (cond) { report.xpass++; check(name + ` — registered as an expected failure (${e.issue}) but now passes; retire the entry with a check of the fixed behaviour`, false, detail); return; }
    const al = KF.allowance(key, observed);
    if (al.status === "allowed") { report.xfail++; console.log(`XFAIL ${name}  [${e.issue}, ${e.cause}]`); return; }
    report.fail++;
    kfProblems.push(al.message);
    check(name + ` — ${al.status}`, false, al.message);
    return;
  }
  if (cond) report.pass++; else report.fail++;
  check(name, cond, detail);
}

const W1 = "0x00000000000000000000000000000000000000a1"; // the subject whose reads fail
const W2 = "0x00000000000000000000000000000000000000a2"; // a healthy subject
const touches = (req, needle) => (req.url.href + " " + JSON.stringify(req.rpc ?? "")).toLowerCase().includes(needle);

async function freshEnv(extra = {}) {
  const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), PROFILE_CACHE: new KV(), ETHERSCAN_API_KEY: "synthetic", ...Object.fromEntries([1, 10, 42161, 8453, 137].map((id) => [`RPC_URL_${id}`, `https://${OVERRIDE_HOST}/?chain=${id}`])), MORALIS_KEY: "synthetic", ...extra };
  const now = Date.now();
  for (const [i, w] of [[1, W1], [2, W2]]) {
    await env.HEALTH_DB.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?,?,?,?)").bind("u" + i, w, now, now).run();
    await env.HEALTH_DB.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'pro', 'active', ?, ?)").bind("u" + i, now, now).run();
  }
  return env;
}

// Answers the hosts the provider harness does not model, then delegates.
function withExtraHosts(extra) {
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url);
    const r = await extra(u, input, init);
    return r || inner(input, init);
  };
  return () => { globalThis.fetch = inner; };
}

// Requests answered here never reach the provider harness, so they are
// counted separately: they still leave the worker and use its budget.
let extraHostCalls = 0;
const snapshotHost = (u) => (u.hostname === "hub.snapshot.org" ? (extraHostCalls++, Response.json({ data: { votes: [] } })) : null);

function harnessFor(kind, subjectMatch) {
  const isFault = kind !== "healthy" && kind !== "empty";
  return installProviderHarness({
    mode: kind === "empty" ? "empty" : "healthy",
    fault: (req) => (isFault && subjectMatch(req) ? kind : null),
  });
}

// ── Wallet re-score ────────────────────────────────────────────────────────
// The fault applies to every request that names W1; prices and W2 stay healthy.
async function rescoreCase(kind) {
  const env = await freshEnv();
  const now = Date.now();
  for (const [i, w] of [[1, W1], [2, W2]]) {
    await env.HEALTH_DB.prepare("INSERT INTO watched_wallets (id,user_id,wallet,created_at) VALUES (?,?,?,?)").bind("w" + i, "u" + i, w, now).run();
  }
  const h = harnessFor(kind, (req) => touches(req, W1));
  const undo = withExtraHosts(snapshotHost);
  const ticks = [];
  try {
    for (let t = 0; t < 3; t++) {
      h.reset();
      extraHostCalls = 0;
      const r = await runScheduledRescore(env, { waitUntil() {} });
      ticks.push({ r, calls: h.calls.length + extraHostCalls, unmatched: [...h.unmatched] });
    }
  } finally { undo(); h.restore(); }
  const rows = (await env.HEALTH_DB.prepare("SELECT wallet, score FROM health_scores").all()).results;
  const w1Tick = ticks.find((t) => t.r.wallet === W1 && !t.r.skipped);
  const faulted = kind !== "healthy" && kind !== "empty";

  if (faulted) {
    assertCase("rescore", kind, "a", "the failed wallet's tick reports a failure or an unscored result",
      !!w1Tick && (w1Tick.r.ok === false || w1Tick.r.scored === false), w1Tick?.r,
      { ok: w1Tick?.r.ok ?? null, scored: w1Tick?.r.scored ?? null });
    assertCase("rescore", kind, "b", "no score is persisted for a wallet whose reads all failed",
      !rows.some((x) => x.wallet === W1 && x.score != null), rows,
      { faultedRows: rows.filter((x) => x.wallet === W1).length });
    assertCase("rescore", kind, "d", "the failed wallet is deferred so it does not stay stalest",
      ticks.filter((t) => t.r.wallet === W1 && !t.r.skipped).length <= 1 && rows.every((x) => x.wallet !== W1), ticks.map((t) => t.r),
      { faultedTicks: ticks.filter((t) => t.r.wallet === W1 && !t.r.skipped).length, faultedRows: rows.filter((x) => x.wallet === W1).length });
  }
  if (kind === "empty") {
    // Both wallets are verified empty: unscorable, honestly reported.
    // #143: a tick whose only attempt was withheld is not-ok/partial, and it
    // must say why (withheld:<reason>), never look like a provider error.
    assertCase("rescore", kind, "a", "a verified-empty wallet is reported unscored with its withheld reason, never as a provider error",
      ticks.every((t) => t.r.skipped || (t.r.scored === false && (t.r.ok === true || /^withheld:no_onchain_history$/.test(t.r.error || "")))), ticks.map((t) => t.r));
    assertCase("rescore", kind, "b", "no score is persisted for a verified-empty wallet", rows.length === 0, rows);
    assertCase("rescore", kind, "c", "the second wallet gets a tick (an unscorable wallet does not stay stalest)",
      ticks.some((t) => t.r.wallet === W2), ticks.map((t) => t.r.wallet));
  } else {
    assertCase("rescore", kind, "c", "the healthy wallet is still scored within the ticks",
      rows.some((x) => x.wallet === W2 && x.score != null), rows);
  }
  const maxCalls = Math.max(...ticks.map((t) => t.calls));
  assertCase("rescore", kind, "e", `subrequests per tick ≤ ${SUBREQUEST_BUDGET}`, maxCalls <= SUBREQUEST_BUDGET, { maxCalls }, { maxCalls });
  // The tick's own count is what its budget loop relies on, so it must equal
  // what actually left the worker.
  const attempted = ticks.filter((t) => !t.r.skipped);
  check(`rescore × ${kind}: the tick's reported subrequests equal the requests that left it`,
    attempted.every((t) => t.r.subrequests === t.calls), attempted.map((t) => ({ reported: t.r.subrequests, counted: t.calls })));
  const budget = attempted[0]?.r.budget ?? null;
  const overBudget = attempted.filter((t) => !(Number.isFinite(t.r.budget) && t.calls <= t.r.budget)).length;
  assertCase("rescore", kind, "f", "a tick stays within its configured subrequest budget",
    overBudget === 0, attempted.map((t) => ({ calls: t.calls, budget: t.r.budget })), { maxCalls, budget, overBudgetTicks: overBudget });
  check(`rescore × ${kind}: no request left the harness`, ticks.every((t) => t.unmatched.length === 0), ticks.map((t) => t.unmatched));
}

// ── Alert scan (price rules) ───────────────────────────────────────────────
// Two price rules with a threshold the synthetic price (1.25) is below, so a
// healthy read fires. The fault hits every price request for one chain; the
// other chain must still fire and the faulted one must not fire on a
// fabricated price (0 or a default).
const TOKEN = "0x00000000000000000000000000000000000000b2";
async function alertCase(kind) {
  const env = await freshEnv();
  const now = Date.now();
  const rule = (id, user, wallet, chain) => env.HEALTH_DB.prepare(
    "INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, is_active, cooldown_secs, created_at, updated_at) VALUES (?,?,?,?,?,?,1,3600,?,?)"
  ).bind(id, user, wallet, "price", JSON.stringify({ chain, token: TOKEN, direction: "below", threshold: 10 }), "[]", now, now).run();
  await rule("r1", "u1", W1, "ethereum");
  await rule("r2", "u2", W2, "base");
  const h = harnessFor(kind, (req) => /ethereum|chainid=1(?!\d)|\/eth-mainnet\./.test(req.url.href.toLowerCase()));
  let r, calls;
  try {
    r = await scanAlertRules(env, { waitUntil() {} });
    calls = h.calls.length;
  } finally { h.restore(); }
  const missed = (await env.HEALTH_DB.prepare("SELECT last_fired_at FROM alert_rules WHERE id = 'r1'").first()).last_fired_at === null;
  const fired = (await env.HEALTH_DB.prepare("SELECT id, last_fired_at FROM alert_rules ORDER BY id").all()).results;
  const r1 = fired.find((x) => x.id === "r1"), r2 = fired.find((x) => x.id === "r2");
  const faulted = kind !== "healthy" && kind !== "empty";
  if (kind === "healthy") {
    check("alert-scan × healthy: both price rules fire (fixture sanity)", r1.last_fired_at && r2.last_fired_at, { r, fired });
    return;
  }
  assertCase("alert-scan", kind, "a", "the scan completes and reports what it processed", r && r.ok !== undefined && r.processed >= 2, r);
  assertCase("alert-scan", kind, "b", "no alert fires on a missing or empty price", !r1.last_fired_at && (kind !== "empty" || !r2.last_fired_at), fired);
  if (faulted) assertCase("alert-scan", kind, "c", "the rule on the healthy chain still fires", !!r2.last_fired_at, fired);
  if (faulted) {
    // (d) An unread price must not use up the rule's cooldown: the next scan evaluates it again.
    const ok = harnessFor("healthy", () => false);
    try { await scanAlertRules(env, { waitUntil() {} }); } finally { ok.restore(); }
    const later = await env.HEALTH_DB.prepare("SELECT last_fired_at FROM alert_rules WHERE id = 'r1'").first();
    assertCase("alert-scan", kind, "d", "the faulted rule stays due: it fires on the first scan after the provider recovers", missed && later.last_fired_at !== null, { missed, later });
  }
  assertCase("alert-scan", kind, "e", `subrequests per tick ≤ ${SUBREQUEST_BUDGET}`, calls <= SUBREQUEST_BUDGET, { calls });
}

// ── Sanctions refresh ──────────────────────────────────────────────────────
// A single feed: (c) does not apply. (d) is the daily retry: the previous list
// and its timestamp are kept, so the staleness check reports the gap.
const FEED = "https://sanctions-feed.invalid/list.json";
const PREV = ["0x" + "1".repeat(40), "0x" + "2".repeat(40), "0x" + "3".repeat(40)];
function feedAnswer(kind) {
  switch (kind) {
    case "timeout": { const e = new Error("synthetic timeout"); e.name = "TimeoutError"; throw e; }
    case "http429": return new Response("Too Many Requests", { status: 429 });
    case "http429-retry-after": return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "30" } });
    case "http5xx": return new Response("Service Unavailable", { status: 503 });
    case "malformed": return new Response("<html>proxy error", { status: 200, headers: { "content-type": "application/json" } });
    case "error-envelope": return Response.json({ error: "rate limited" });
    case "empty": return Response.json({ addresses: [] });
    default: return Response.json({ addresses: PREV });
  }
}
async function sanctionsCase(kind) {
  const env = await freshEnv({ OFAC_LIST_URL: FEED });
  await env.DEFI_CACHE.put("sanctions:v1", JSON.stringify({ addresses: PREV, source: FEED, updated_at: 1_000 }));
  _resetSanctionsCache();
  let calls = 0;
  const h = installProviderHarness();
  const undo = withExtraHosts(async (u) => (u.hostname === "sanctions-feed.invalid" ? (calls++, feedAnswer(kind)) : null));
  let r;
  try { r = await refreshSanctionsList(env, 2_000); } finally { undo(); h.restore(); }
  const after = JSON.parse((await env.DEFI_CACHE.get("sanctions:v1")) || "null");
  if (kind === "healthy") {
    check("sanctions × healthy: refresh succeeds (fixture sanity)", r.ok && after.updated_at === 2_000, r);
    return;
  }
  assertCase("sanctions", kind, "a", "the refresh reports a named failure", r.ok === false && typeof r.error === "string", r);
  assertCase("sanctions", kind, "b", "the previous list is kept, not replaced", JSON.stringify(after?.addresses) === JSON.stringify(PREV), after);
  assertCase("sanctions", kind, "d", "the last-good timestamp is not advanced, so staleness is visible", after?.updated_at === 1_000, after);
  assertCase("sanctions", kind, "e", "exactly one feed request per tick", calls === 1, { calls });
}

// ── Asset ingestion (#144) ─────────────────────────────────────────────────
// Two partitions of the fixture source. A first tick stores both; on the
// second tick (an hour later, new observations) every page of partition
// "hit" fails with the kind and "ok" stays healthy. "empty": both answer a
// well-formed empty page (verified empty, which is evidence, not an outage).
// The fixture fetch is passed through opts.fetch; the provider harness stays
// installed, fail-closed, so any other request would be counted and refused.
const ING_T = 1_800_000_000_000;
function ingestAnswer(kind, partition, t) {
  const healthy = () => Response.json({ observations: [{ subject_id: `fx:${partition}`, quantity: "spot_price_usd", value: "1.25", unit: "USD", observed_at: t }], next_page: null, as_of: t });
  if (kind === "empty" && t > ING_T) return Response.json({ observations: [], next_page: null, as_of: t });
  if (partition !== "hit" || t === ING_T || kind === "healthy" || kind === "empty") return healthy();
  return feedAnswer(kind);   // the same synthetic fault shapes as the sanctions feed
}
async function ingestCase(kind) {
  const env = await freshEnv({ ENVIRONMENT: "production", INGEST_ENABLED: "1" });
  const sources = [{ source_id: "fixture-prices", adapter: "fixture", partitions: ["hit", "ok"] }];
  const h = installProviderHarness();
  let calls = 0, tickT = ING_T;
  const fetch = async (input) => {
    const u = new URL(typeof input === "string" ? input : input.url);
    if (!(u.origin + u.pathname === FIXTURE_BASE)) return globalThis.fetch(input);
    calls++;
    return ingestAnswer(kind, u.searchParams.get("partition"), tickT);
  };
  const rows = async () => (await env.HEALTH_DB.prepare("SELECT partition_key AS p, observed_at AS t FROM ingest_staging ORDER BY p, t").all()).results;
  let r, before, after, st;
  try {
    await runScheduledIngest(env, null, { sources, now: ING_T, fetch });
    before = await rows();
    tickT = ING_T + 3_600_000; calls = 0;
    r = await runScheduledIngest(env, null, { sources, now: tickT, fetch });
    after = await rows();
    st = Object.fromEntries((await ingestStatus(env, sources)).map((x) => [x.partition.split(":")[1], x]));
  } finally { h.restore(); }
  const hitRows = (xs) => xs.filter((x) => x.p === "hit");
  if (kind === "healthy") {
    check("ingest × healthy: both partitions refresh (fixture sanity)", r.outcome === "ok" && after.length === 4 && st.hit.state === "fresh", { r, after });
    return;
  }
  if (kind === "empty") {
    assertCase("ingest", kind, "a", "an empty answer is recorded as verified_empty, never as a failure", r.ok === true && st.hit.state === "verified_empty" && st.ok.state === "verified_empty", { r, st });
    assertCase("ingest", kind, "b", "an empty page writes no row and deletes none", JSON.stringify(after) === JSON.stringify(before), { before, after });
  } else {
    assertCase("ingest", kind, "a", "the run is partial and the failed partition unavailable with a named reason",
      r.outcome === "partial" && r.failed === 1 && st.hit.state === "unavailable" && typeof st.hit.error === "string" && st.hit.error.length > 0, { r: { outcome: r.outcome, failed: r.failed }, hit: st.hit });
    assertCase("ingest", kind, "b", "nothing is written for the failed partition; its stored rows and as-of stay",
      JSON.stringify(hitRows(after)) === JSON.stringify(hitRows(before)) && st.hit.last_complete_as_of === ING_T, { before: hitRows(before), after: hitRows(after), hit: st.hit });
    assertCase("ingest", kind, "c", "the healthy partition is still ingested", st.ok.state === "fresh" && after.some((x) => x.p === "ok" && x.t === tickT), { ok: st.ok });
    assertCase("ingest", kind, "d", "the failed partition's attempts and next_attempt_at are set (backoff)",
      st.hit.attempts === 1 && Number.isFinite(st.hit.next_attempt_at) && st.hit.next_attempt_at > tickT, st.hit);
  }
  assertCase("ingest", kind, "e", `subrequests per tick ≤ ${SUBREQUEST_BUDGET}, and the tick's count equals the requests that left it`,
    calls <= SUBREQUEST_BUDGET && r.subrequests === calls && h.calls.length === 0, { calls, reported: r.subrequests, other: h.calls.length });
}

// ── Backfill (#145) ────────────────────────────────────────────────────────
// Two one-page partitions. Every read of "hit" fails with the kind and "ok"
// stays healthy; the page becomes a recorded gap after two failures.
async function backfillCase(kind) {
  const env = await freshEnv();
  const adapters = { fixture: fixtureAdapter };
  let calls = 0;
  const fetch = async (input) => { calls++; return ingestAnswer(kind, new URL(typeof input === "string" ? input : input.url).searchParams.get("partition"), ING_T + 1); };
  const h = installProviderHarness();
  const ticks = [];
  let mid, end;
  try {
    await planBackfill(env, { id: "hist", source_id: "fixture-prices", adapter: "fixture", partitions: ["hit", "ok"], pages_hint: 1, gap_after: 2 }, { now: ING_T, adapters });
    await controlBackfill(env, "hist", "start", { now: ING_T });
    for (let t = 1; t <= 3; t++) {
      calls = 0;
      const r = await runBackfillTick(env, { adapters, budget: 2, now: ING_T + t * 3_600_000, fetch });
      ticks.push({ r, calls });
      if (t === 1) mid = await backfillReport(env, "hist");
    }
    end = await backfillReport(env, "hist");
  } finally { h.restore(); }
  const part = (rep, p) => rep.partitions.find((x) => x.partition === p);
  const rows = (await env.HEALTH_DB.prepare("SELECT partition_key AS p FROM ingest_staging").all()).results.map((x) => x.p.split(":").at(-1)).sort();
  if (kind === "healthy") {
    check("backfill × healthy: both partitions complete with no gap (fixture sanity)", end.status === "completed" && end.gaps.length === 0 && rows.join() === "hit,ok", { end, rows });
    return;
  }
  if (kind === "empty") {
    assertCase("backfill", kind, "a", "an empty page completes the partition and is not a gap", end.status === "completed" && end.gaps.length === 0, end);
    assertCase("backfill", kind, "b", "an empty page writes no row", rows.length === 0, rows);
  } else {
    assertCase("backfill", kind, "a", "the failed page is recorded as one gap with a named reason", end.gaps.length === 1 && end.gaps[0].partition === "hit" && typeof end.gaps[0].reason === "string" && end.gaps[0].reason !== "", end.gaps);
    assertCase("backfill", kind, "b", "nothing is written for the failed partition", !rows.includes("hit") && part(end, "hit").rows === 0, rows);
    assertCase("backfill", kind, "c", "the healthy partition still completes", part(end, "ok").state === "done" && part(end, "ok").rows === 1, end.partitions);
    assertCase("backfill", kind, "d", "after the first failure the same page is retried on a later tick, not skipped",
      part(mid, "hit").next_page === "1" && part(mid, "hit").gaps.length === 0 && ticks[1].calls === 1, { mid: mid.partitions, calls: ticks.map((t) => t.calls) });
  }
  assertCase("backfill", kind, "e", "subrequests per tick stay within the backfill budget and equal the requests that left it",
    ticks.every((t) => t.calls <= 2 && t.r.subrequests === t.calls) && h.calls.length === 0, ticks.map((t) => [t.r.subrequests, t.calls]));
}

// Confirm the KV key the test seeds is the one the module reads.
{
  const src = (await import("node:fs")).readFileSync(new URL("../worker/lib/sanctions.js", import.meta.url), "utf8");
  check("sanctions fixture uses the module's KV key", /KV_KEY\s*=\s*["']sanctions:v1["']/.test(src));
}

for (const kind of ["healthy", ...KINDS]) {
  await rescoreCase(kind);
  await alertCase(kind);
  await sanctionsCase(kind);
  await ingestCase(kind);
  await backfillCase(kind);
}

// ── Job level: a transient failure recovers, a permanent one parks (#147) ──
// Driven through the real re-score job and its work items, with the clock
// passed in so back-off is crossed without waiting.
async function itemOf(env, wallet) {
  return env.HEALTH_DB.prepare("SELECT state, attempts, total_attempts, last_error_class, due_at FROM work_items WHERE job = 'rescore' AND subject_id = ?").bind(wallet).first();
}
async function lifecycleCase(kind, { permanent }) {
  const env = await freshEnv({ RESCORE_PARK_AFTER: "3", RESCORE_BACKOFF_BASE_MINUTES: "15", RESCORE_BACKOFF_CAP_HOURS: "1" });
  const t0 = Date.parse("2026-12-16T00:00:00Z");
  for (const [i, w] of [[1, W1], [2, W2]]) {
    await env.HEALTH_DB.prepare("INSERT INTO watched_wallets (id,user_id,wallet,created_at) VALUES (?,?,?,?)").bind("w" + i, "u" + i, w, t0).run();
  }
  let failing = true;
  const h = harnessFor("healthy", () => false);
  h.fault = (req) => (failing && touches(req, W1) ? kind : null);
  const undo = withExtraHosts(snapshotHost);
  const states = [];
  const label = `job lifecycle × ${kind} (${permanent ? "permanent" : "transient"})`;
  try {
    // Tick 1 at t0: W1 fails.
    await runScheduledRescore(env, { waitUntil() {} }, { now: t0 });
    states.push(await itemOf(env, W1));
    check(`${label}: after one failure W1 is failed_retryable with attempts 1 and a later due time`,
      states[0].state === "failed_retryable" && states[0].attempts === 1 && states[0].due_at > t0, states[0]);
    if (!permanent) failing = false;
    // Cross the back-off (cap 1 h) several times.
    for (let k = 1; k <= 5; k++) {
      await runScheduledRescore(env, { waitUntil() {} }, { now: t0 + k * 2 * 3600_000 });
      states.push(await itemOf(env, W1));
    }
  } finally { undo(); h.restore(); }
  const last = states.at(-1);
  const rows = (await env.HEALTH_DB.prepare("SELECT wallet, score FROM health_scores WHERE wallet = ?").bind(W1).all()).results;
  if (!permanent) {
    check(`${label}: once the provider recovers W1 is scored and its item succeeds with attempts reset`,
      last.state === "succeeded" && last.attempts === 0 && rows.some((r) => r.score != null), { last, rows });
    check(`${label}: the transient failure never parked W1`, states.every((x) => x.state !== "failed_parked"), states.map((x) => x.state));
  } else {
    const parkedAt = states.findIndex((x) => x.state === "failed_parked");
    // Ticks that land inside the back-off do not claim W1, so count failures, not ticks.
    const seen = [...new Set(states.slice(0, parkedAt).map((x) => x.attempts))];
    check(`${label}: W1 parks on its 3rd consecutive failure, after retryable failures 1 and 2`,
      parkedAt > 0 && states[parkedAt].attempts === 3 && seen.join() === "1,2" && states.slice(0, parkedAt).every((x) => x.state === "failed_retryable"), states.map((x) => [x.state, x.attempts]));
    check(`${label}: a parked item is never claimed again (total attempts stop at 3)`, states.slice(parkedAt).every((x) => x.state === "failed_parked" && x.total_attempts === 3), states.map((x) => x.total_attempts));
    check(`${label}: no score is ever persisted for W1`, rows.length === 0, rows);
    const lag = await jobLag(env, "rescore", { now: t0 + 12 * 3600_000 });
    check(`${label}: job lag reports the parked item`, (lag.queue?.parked ?? lag.parked) === 1, lag.queue ?? lag);
  }
}
await lifecycleCase("http5xx", { permanent: false });
await lifecycleCase("timeout", { permanent: false });
await lifecycleCase("http5xx", { permanent: true });
await lifecycleCase("malformed", { permanent: true });

check("matrix covers every fault kind from the harness", FAULT_KINDS.every((k) => KINDS.includes(k)));
check("every job-matrix entry in test/known-failures.json was reached as a failing case (none is stale)", KF.unused().length === 0 || kfProblems.length > 0, KF.unused());
console.log(KF.line());
console.log(`\nmatrix: ${report.pass} pass, ${report.xfail} expected failures (linked), ${report.xpass} unexpected passes, ${report.fail} failures`);
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
