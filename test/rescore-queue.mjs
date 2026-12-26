// Wallet re-score queue (#143): one failing wallet must not block the others.
//
// Real runScheduledRescore + real handleWalletScore on the node:sqlite D1
// shim with migrations through 0016; only third-party HTTP is stubbed, per
// wallet. Ticks are simulated with the `now` option, 15 minutes apart.
// Synthetic addresses only: this does not describe a customer wallet or a
// verified production incident.
import { D1, KV } from "./d1.mjs";
import { runScheduledRescore } from "../worker/handlers/rescore.js";
import { FIRST_TX_RETRY } from "../worker/lib/providers.js";

FIRST_TX_RETRY.wait = async () => {};   // the explorer stays busy here; nothing to wait for

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const addr = (n) => "0x" + n.toString(16).padStart(40, "0");
const BAD = addr(0x01);          // sorts first: the worst case for the old selector
const WITHHELD = addr(0x02);
const TICK = 15 * 60_000;

// Per-wallet provider behaviour: "ok", "rate_limited" (every explorer call
// fails, so the gate withholds the score), "empty" (no on-chain footprint:
// withheld as no_onchain_history). With only the explorer down and Snapshot
// answering zero votes, the gate reports data_unavailable: a governance-only
// answer is not evidence that the chain holds no history (#119, #124).
const behaviour = new Map();
globalThis.fetch = async (input) => {
  const u = new URL(String(input?.url || input));
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (u.host === "api.etherscan.io") {
    const wallet = (u.searchParams.get("address") || "").toLowerCase();
    const mode = behaviour.get(wallet) || "ok";
    if (mode === "rate_limited") return J({ status: "0", message: "NOTOK", result: "Max rate limit reached" });
    const action = u.searchParams.get("action");
    if (action === "balance") return J({ status: "1", message: "OK", result: mode === "empty" ? "0" : "2000000000000000000" });
    if (action === "tokentx") return J({ status: "0", message: "No token transfers found", result: [] });
    if (action === "txlist") {
      return mode === "empty"
        ? J({ status: "0", message: "No transactions found", result: [] })
        : J({ status: "1", message: "OK", result: [{ timeStamp: String(Math.floor(Date.now() / 1000) - 86400 * 900) }] });
    }
    if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    if (action === "eth_getTransactionCount") return J({ jsonrpc: "2.0", id: 1, result: mode === "empty" ? "0x0" : "0x10" });
    if (action === "getLogs") return J({ status: "0", message: "No records found", result: [] });   // Morpho discovery answers: no borrow
    return J({ status: "0", message: "NOTOK", result: "unsupported" });
  }
  if (u.host === "coins.llama.fi") {
    const keys = decodeURIComponent(u.pathname.split("/current/")[1] || "").split(",");
    const coins = {};
    for (const k of keys) if (k.startsWith("coingecko:")) coins[k] = { price: 3000, symbol: "ETH" };
    return J({ coins });
  }
  if (u.hostname === "hub.snapshot.org") return J({ data: { votes: [] } });
  return J({});
};

let userSeq = 0;
async function watch(env, account, wallet) {
  const uid = `user-${account}`;
  await env.HEALTH_DB.prepare(
    "INSERT OR IGNORE INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)",
  ).bind(uid, addr(0xf0000 + ++userSeq)).run();
  await env.HEALTH_DB.prepare(
    "INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES (?, ?, ?, 1)",
  ).bind(`w-${account}-${wallet}`, uid, wallet).run();
}
const freshEnv = (extra = {}) => ({ HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ETHERSCAN_API_KEY: "stub", ...extra });
const scores = async (env, wallet) =>
  (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM health_scores WHERE wallet = ?").bind(wallet).first()).n;
const item = (env, wallet) => env.HEALTH_DB.prepare("SELECT * FROM work_items WHERE job = 'rescore' AND subject_id = ?").bind(wallet).first();
const quiet = async (fn) => {
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, { log, warn, error }); }
};

const T0 = Date.now();

/* ---- the #143 reproduction: BAD always rate limited, two healthy wallets ---- */
{
  const env = freshEnv();
  const G1 = addr(0x10), G2 = addr(0x11);
  behaviour.set(BAD, "rate_limited");
  await watch(env, "a", BAD); await watch(env, "b", G1); await watch(env, "c", G2);
  const picks = [], outs = [];
  for (let t = 0; t < 6; t++) {
    const r = await quiet(() => runScheduledRescore(env, {}, { now: T0 + t * TICK }));
    picks.push(r.wallet || "-"); outs.push(r.outcome);
  }
  check("starvation fixture: both healthy wallets are scored within 3 ticks",
    (await scores(env, G1)) === 1 && (await scores(env, G2)) === 1 && picks.slice(0, 3).includes(G1) && picks.slice(0, 3).includes(G2), picks);
  const consecutive = picks.some((p, i) => i > 0 && p === BAD && picks[i - 1] === BAD && picks.slice(i).some((x) => x === G1 || x === G2));
  check("the failing wallet is never selected on consecutive ticks while another is due", !consecutive, picks);
  check("a tick whose only attempt failed reports ok:false / outcome 'failed', not ok:true",
    outs[0] === "failed" && picks[0] === BAD, { picks, outs });
  const bad = await item(env, BAD);
  check("each attempt is recorded and a failure moves the next attempt later",
    bad.attempts >= 1 && bad.state === "failed_retryable" && /^withheld:/.test(bad.last_error_class) && bad.due_at > T0, bad);
  check("explorer down + Snapshot zero votes is withheld as data_unavailable, not no_onchain_history (#119, #124)",
    bad.last_error_class === "withheld:data_unavailable", bad.last_error_class);
}

/* ---- legacy selector (rollback) still reproduces the defect ---- */
{
  const env = freshEnv({ RESCORE_SELECTOR: "legacy" });
  const G1 = addr(0x20);
  await watch(env, "a", BAD); await watch(env, "b", G1);
  const picks = [];
  for (let t = 0; t < 3; t++) picks.push((await quiet(() => runScheduledRescore(env, {}))).wallet);
  check("RESCORE_SELECTOR=legacy restores the old LIMIT 1 selector (head-of-line blocking documented)",
    picks.every((p) => p === BAD) && (await scores(env, G1)) === 0, picks);
}

/* ---- back-off grows to the cap; parked after N; success resets ---- */
{
  const env = freshEnv({ RESCORE_PARK_AFTER: "4", RESCORE_BACKOFF_CAP_HOURS: "1" });
  const FLAKY = addr(0x30);
  behaviour.set(FLAKY, "rate_limited");
  await watch(env, "a", FLAKY);
  let now = T0;
  const delays = [];
  for (let i = 0; i < 4; i++) {
    await quiet(() => runScheduledRescore(env, {}, { now }));
    const it = await item(env, FLAKY);
    delays.push(it.due_at - now);
    now = it.due_at + 1;
  }
  const parked = await item(env, FLAKY);
  check("each failure pushes the next attempt later (15 → 30 → 60 min), never past the cap",
    delays[1] > delays[0] && delays[2] > delays[1] && delays.every((d) => d <= 3600_000) && delays[0] <= 15 * 60_000, delays);
  check("parked after the configured consecutive failures, with a visible reason",
    parked.state === "failed_parked" && parked.attempts === 4 && /4 consecutive failures; last: withheld:/.test(parked.parked_reason), parked);
  const later = await quiet(() => runScheduledRescore(env, {}, { now: now + 30 * 86400_000 }));
  check("a parked wallet is not retried by later ticks", later.attempted === 0 && later.skipped === "all_fresh", later);

  const env2 = freshEnv();
  const HEAL = addr(0x31);
  behaviour.set(HEAL, "rate_limited");
  await watch(env2, "a", HEAL);
  let n2 = T0;
  for (let i = 0; i < 2; i++) { await quiet(() => runScheduledRescore(env2, {}, { now: n2 })); n2 = (await item(env2, HEAL)).due_at + 1; }
  behaviour.set(HEAL, "ok");
  const healed = await quiet(() => runScheduledRescore(env2, {}, { now: n2 }));
  const h = await item(env2, HEAL);
  check("provider recovers: the wallet is scored and the back-off resets",
    healed.ok && healed.scored && h.state === "succeeded" && h.attempts === 0 && h.total_attempts === 3 && h.due_at >= n2 + 19 * 3600_000, { healed, h });
}

/* ---- fairness across accounts ---- */
{
  const env = freshEnv();
  for (let i = 0; i < 20; i++) await watch(env, "big", addr(0x400 + i));
  const SOLO = addr(0x500);
  await watch(env, "solo", SOLO);
  const picks = [];
  for (let t = 0; t < 2; t++) picks.push((await quiet(() => runScheduledRescore(env, {}, { now: T0 + t * TICK }))).wallet);
  check("two accounts, 20 due vs 1: the single wallet is served within the first fairness cycle",
    picks.includes(SOLO), picks);
}

/* ---- overlapping invocations ---- */
{
  const env = freshEnv();
  const A = addr(0x600), B = addr(0x601);
  await watch(env, "a", A); await watch(env, "b", B);
  const [r1, r2] = await quiet(() => Promise.all([
    runScheduledRescore(env, {}, { now: T0 }),
    runScheduledRescore(env, {}, { now: T0 }),
  ]));
  check("two overlapping invocations never score the same wallet twice",
    r1.wallet !== r2.wallet && (await scores(env, A)) === 1 && (await scores(env, B)) === 1, { r1: r1.wallet, r2: r2.wallet });
}

/* ---- withheld scores are not a refresh ---- */
{
  const env = freshEnv();
  behaviour.set(WITHHELD, "empty");
  await watch(env, "a", WITHHELD);
  const r = await quiet(() => runScheduledRescore(env, {}, { now: T0 }));
  const it = await item(env, WITHHELD);
  check("a withheld (unscored) result is recorded as a failed attempt, not ok:true",
    r.ok === false && r.outcome === "failed" && r.error === "withheld:no_onchain_history" && it.last_error_class === r.error && (await scores(env, WITHHELD)) === 0, { r, it });
}

/* ---- budget, logging and configuration ---- */
{
  const env = freshEnv({ RESCORE_SUBREQUEST_BUDGET: "200", RESCORE_SCAN_COST: "45" });
  for (let i = 0; i < 6; i++) await watch(env, `acct${i}`, addr(0x700 + i));
  const r = await quiet(() => runScheduledRescore(env, {}, { now: T0 }));
  // The reserve controls admission. The fetch guard enforces the limit.
  check("a larger budget scans a bounded batch and never exceeds the subrequest budget",
    r.attempted >= 4 && r.attempted <= 6 && r.subrequests <= 200 && r.attempts.every((a) => a.subrequests > 0), { attempted: r.attempted, subrequests: r.subrequests });
  const env1 = freshEnv();
  await watch(env1, "a", addr(0x800)); await watch(env1, "b", addr(0x801));
  const lines = [];
  const { log } = console;
  console.log = (...a) => lines.push(a.join(" "));
  const d = await runScheduledRescore(env1, {}, { now: T0 });
  console.log = log;
  check("the default budget keeps today's one scan per tick, and subrequest use is logged",
    d.attempted === 1 && lines.some((l) => /\[rescore\] tick: attempted=1 .*subrequests=\d+\/80/.test(l)), { attempted: d.attempted, lines });
}

{
  const env = freshEnv({ RESCORE_SUBREQUEST_BUDGET: "2" });
  const wallet = addr(0x810);
  await watch(env, "a", wallet);
  const tick = await quiet(() => runScheduledRescore(env, {}, { now: T0 }));
  const saved = await item(env, wallet);
  check("an exhausted request budget stops outbound calls, withholds the score and backs off the wallet",
    tick.subrequests === 2 && tick.error === "subrequest_budget_exhausted" &&
    tick.attempts[0]?.recorded && saved.due_at > T0 && (await scores(env, wallet)) === 0, { tick, saved });
}

/* ---- unwatching removes the wallet; manual scans postpone it ---- */
{
  const env = freshEnv();
  const X = addr(0x900), Y = addr(0x901);
  await watch(env, "a", X); await watch(env, "b", Y);
  await env.HEALTH_DB.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, 600, '{}', ?)").bind(Y, T0 - 60_000).run();
  await env.HEALTH_DB.prepare("DELETE FROM watched_wallets WHERE wallet = ?").bind(X).run();
  const r = await quiet(() => runScheduledRescore(env, {}, { now: T0 }));
  check("an unwatched wallet leaves the queue and a freshly scanned one is not rescanned",
    r.skipped === "all_fresh" && !(await item(env, X)) && (await item(env, Y)).due_at === T0 - 60_000 + 20 * 3600_000, r);
}

/* ---- migration 0016 not applied: legacy selector, still works ---- */
{
  const env = freshEnv();
  await env.HEALTH_DB.exec("DROP TABLE work_items");
  const G = addr(0xa00);
  await watch(env, "a", G);
  const r = await quiet(() => runScheduledRescore(env, {}));
  check("without the job-state tables the legacy selector runs instead of failing", r.ok && r.wallet === G && r.scored, r);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} rescore-queue checks passed`);
process.exit(failed.length ? 1 : 0);
