// Scheduled-job failure matrix (#147, job half).
//
// For each scheduled job on main (sanctions refresh, wallet re-score, alert
// scan) and each injected failure kind, five assertions from #147:
//   (a) the job records an outcome for the failed work
//   (b) nothing fabricated is persisted (no score, alert, or replacement list
//       built from an outage)
//   (c) other subjects are still processed
//   (d) retry/backoff state is updated for the failed subject
//   (e) subrequests per tick stay within the platform limit
//   (f) re-score only: the tick counts its own subrequests correctly and
//       stays within its configured budget (RESCORE_SUBREQUEST_BUDGET)
//
// A case that fails today is listed in EXPECTED with the issue that tracks
// the fix. The listing is strict: an expected failure that starts passing
// fails this suite, so the table cannot drift from the code. Ingestion and
// backfill have their own matrices in test/ingest.mjs and test/backfill.mjs
// (#144, #145) and are not on main yet.
//
// All data is synthetic. It does not describe a customer wallet or a verified
// production incident. No request leaves the process: the provider harness is
// fail-closed and every other host is answered below.
import { readFileSync } from "node:fs";
import { D1, KV } from "./d1.mjs";
import { installProviderHarness, FAULT_KINDS } from "./lib/provider-faults.mjs";
import * as rescoreModule from "../worker/handlers/rescore.js";
const { runScheduledRescore } = rescoreModule;
// The #143 queue (#330: claimDue/completeItem, attempt tracking, backoff)
// exports rescoreConfig. Its presence changes which findings still hold.
const RESCORE_QUEUED = typeof rescoreModule.rescoreConfig === "function";
import { scanAlertRules } from "../worker/handlers/cron.js";
import { refreshSanctionsList, _resetSanctionsCache } from "../worker/lib/sanctions.js";

const results = [];
const report = { pass: 0, xfail: 0, fail: 0, xpass: 0 };
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// The platform ceiling comes from the #193 limits table
// (docs/architecture/data-plane.json, cell workers.subrequests) once that cell
// is confirmed for the account's plan. Until then the Free-plan figure (50)
// applies, which is the strictest. This limit is the platform's; each job's
// own configured budget is checked separately in (f).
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

// job:kind:assertion → tracking issue. "*" matches any kind.
const EXPECTED = {
  // An outage on every wallet-level read is still reported as a successful
  // score by the tick (#106). The score itself is no longer persisted (#124),
  // so (b) holds. The failed wallet then stays stalest and blocks the healthy
  // one until the #143 queue defers it, which is (c) and (d).
  "rescore:*:a": "#106",
  "rescore:*:c": RESCORE_QUEUED ? null : "#143",
  // One wallet per tick, stalest first, no failure memory: a wallet that keeps
  // failing blocks the rest until #143 records the failure and backs off.
  "rescore:*:d": "#143",
  // Before the Workers Paid limit was confirmed (#193), (e) compared against
  // the Free-plan 50 and failed. On Paid (10,000) a tick fits; (e) only fails
  // again if the limits table reverts to an unconfirmed cell.
  "rescore:*:e": SUBREQUEST_BUDGET < 100 ? "#143" : null,
  "rescore:healthy:e": SUBREQUEST_BUDGET < 100 ? "#143" : null,
  // A single wallet scan costs more subrequests than the default scan cost
  // and budget (45) assume, so the first claim overruns the configured
  // budget. Both are configuration until a recorded baseline sets them
  // (#143, #203); a synthetic harness count is not that baseline.
  "rescore:*:f": "#143",
  "rescore:healthy:f": "#143",
  // A verified-empty wallet needs far fewer reads and fits the budget, and is
  // honestly unscored — but it is never persisted, so it stays the stalest
  // wallet and is picked on every tick: head-of-line blocking in practice.
  "rescore:empty:a": null,
  "rescore:empty:b": null,
  "rescore:empty:e": null,
  "rescore:empty:f": null,
  // Fixed by the #143 queue (#330): a withheld wallet backs off, so the next
  // wallet gets the following tick. Expected to fail only without it.
  "rescore:empty:c": RESCORE_QUEUED ? null : "#143",
};

function expectedFor(job, kind, a) {
  const exact = `${job}:${kind}:${a}`;
  if (exact in EXPECTED) return EXPECTED[exact];
  return EXPECTED[`${job}:*:${a}`] || null;
}

function assertCase(job, kind, a, label, cond, detail) {
  const issue = kind === "healthy" ? EXPECTED[`${job}:healthy:${a}`] || null : expectedFor(job, kind, a);
  const name = `${job} × ${kind} (${a}) ${label}`;
  if (issue) {
    if (cond) { report.xpass++; check(name + ` — listed as expected failure ${issue} but now passes; remove it from EXPECTED`, false, detail); }
    else { report.xfail++; console.log(`XFAIL ${name}  [${issue}]`); }
    return;
  }
  if (cond) report.pass++; else report.fail++;
  check(name, cond, detail);
}

const W1 = "0x00000000000000000000000000000000000000a1"; // the subject whose reads fail
const W2 = "0x00000000000000000000000000000000000000a2"; // a healthy subject
const touches = (req, needle) => (req.url.href + " " + JSON.stringify(req.rpc ?? "")).toLowerCase().includes(needle);

async function freshEnv(extra = {}) {
  const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), PROFILE_CACHE: new KV(), ETHERSCAN_API_KEY: "synthetic", ALCHEMY_KEY: "synthetic", ...extra };
  const now = Date.now();
  for (const [i, w] of [[1, W1], [2, W2]]) {
    await env.HEALTH_DB.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?,?,?,?)").bind("u" + i, w, now, now).run();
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
      !!w1Tick && (w1Tick.r.ok === false || w1Tick.r.scored === false), w1Tick?.r);
    assertCase("rescore", kind, "b", "no score is persisted for a wallet whose reads all failed",
      !rows.some((x) => x.wallet === W1 && x.score != null), rows);
    assertCase("rescore", kind, "d", "the failed wallet is deferred so it does not stay stalest",
      ticks.filter((t) => t.r.wallet === W1 && !t.r.skipped).length <= 1 && rows.every((x) => x.wallet !== W1), ticks.map((t) => t.r));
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
  assertCase("rescore", kind, "e", `subrequests per tick ≤ ${SUBREQUEST_BUDGET}`, maxCalls <= SUBREQUEST_BUDGET, { maxCalls });
  // The tick's own count is what its budget loop relies on, so it must match
  // what actually left the worker. A skipped tick reports 0 or omits it.
  const attempted = ticks.filter((t) => !t.r.skipped);
  check(`rescore × ${kind}: the tick's reported subrequests equal the requests that left it`,
    attempted.every((t) => t.r.subrequests === t.calls), attempted.map((t) => ({ reported: t.r.subrequests, counted: t.calls })));
  assertCase("rescore", kind, "f", "a tick stays within its configured subrequest budget",
    attempted.every((t) => Number.isFinite(t.r.budget) && t.calls <= t.r.budget), attempted.map((t) => ({ calls: t.calls, budget: t.r.budget })));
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

// Confirm the KV key the test seeds is the one the module reads.
{
  const src = (await import("node:fs")).readFileSync(new URL("../worker/lib/sanctions.js", import.meta.url), "utf8");
  check("sanctions fixture uses the module's KV key", /KV_KEY\s*=\s*["']sanctions:v1["']/.test(src));
}

for (const kind of ["healthy", ...KINDS]) {
  await rescoreCase(kind);
  await alertCase(kind);
  await sanctionsCase(kind);
}

check("matrix covers every fault kind from the harness", FAULT_KINDS.every((k) => KINDS.includes(k)));
console.log(`\nmatrix: ${report.pass} pass, ${report.xfail} expected failures (linked), ${report.xpass} unexpected passes, ${report.fail} failures`);
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
