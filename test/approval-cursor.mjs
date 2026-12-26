/* The approval-scan cursor is durable in D1 (#145).
 *
 * Before: KV held the only copy, so a lost key re-bootstrapped the wallet at
 * the chain tip and silently skipped every approval since the last scan.
 * Now:
 *   - D1 job_checkpoints is the authority and KV a write-through cache;
 *   - a legacy KV-only cursor migrates to D1 once;
 *   - a KV loss resumes from D1;
 *   - two writers from the same read cannot both advance;
 *   - without the job-state tables the old KV path still works.
 * The end-to-end scan path is covered by test/alerts.mjs; the last block
 * below also runs scanAlertRules across a KV loss.
 */
import { D1, KV } from "./d1.mjs";
import { readApprovalCursor, writeApprovalCursor, APPROVAL_CURSOR_JOB, scanAlertRules } from "../worker/handlers/cron.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const W = "0x" + "AB".repeat(20);
const kvKey = `apprcur:v1:ethereum:${W.toLowerCase()}`;

{
  const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV() };
  await env.DEFI_CACHE.put(kvKey, "1000");
  const a = await readApprovalCursor(env, "ethereum", W);
  const row = await env.HEALTH_DB.prepare("SELECT cursor FROM job_checkpoints WHERE job = ? AND partition_key = ?").bind(APPROVAL_CURSOR_JOB, `ethereum:${W.toLowerCase()}`).first();
  check("a legacy KV-only cursor is migrated to D1 once", a.value === 1000 && a.source === "kv_migrated" && row?.cursor === "1000", { a, row });

  await writeApprovalCursor(env, "ethereum", W, 1200, a);
  check("an advance writes D1 and mirrors KV", (await readApprovalCursor(env, "ethereum", W)).value === 1200 && await env.DEFI_CACHE.get(kvKey) === "1200");

  env.DEFI_CACHE = new KV(); // KV namespace lost or evicted
  const b = await readApprovalCursor(env, "ethereum", W);
  check("after a KV loss the cursor resumes from D1, not from the chain tip", b.value === 1200 && b.source === "d1", b);

  await env.DEFI_CACHE.put(kvKey, "5"); // a stale cache value
  check("D1 wins over a stale KV copy", (await readApprovalCursor(env, "ethereum", W)).value === 1200);

  const r1 = await writeApprovalCursor(env, "ethereum", W, 1300, b);
  const r2 = await writeApprovalCursor(env, "ethereum", W, 1250, b);
  check("two writers from the same read: one advances, the other keeps its hands off", r1 === true && r2 === false && (await readApprovalCursor(env, "ethereum", W)).value === 1300, { r1, r2 });
  check("the loser does not overwrite the KV mirror either", await env.DEFI_CACHE.get(kvKey) === "1300");

  const fresh = await readApprovalCursor(env, "ethereum", "0x" + "cd".repeat(20));
  check("a wallet never seen has no cursor (the caller bootstraps at the tip)", Number.isNaN(fresh.value) && fresh.durable === true, fresh);
}

{
  const env = { HEALTH_DB: { prepare() { throw new Error("no such table: job_checkpoints"); } }, DEFI_CACHE: new KV() };
  const orig = console.error; console.error = () => {};
  await env.DEFI_CACHE.put(kvKey, "777");
  const c = await readApprovalCursor(env, "ethereum", W);
  await writeApprovalCursor(env, "ethereum", W, 800, c);
  console.error = orig;
  check("without the job-state tables the old KV-only path still works", c.value === 777 && c.source === "kv" && await env.DEFI_CACHE.get(kvKey) === "800", c);
}

/* End to end through scanAlertRules: the KV copy is lost between ticks, and
 * the next scan reads its range from the D1 cursor, not the chain tip. */
{
  const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ETHERSCAN_API_KEY: "stub" };
  const wallet = "0x" + "ef".repeat(20);
  const now = Date.now();
  await env.HEALTH_DB.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u-e2e', ?, ?, ?)").bind(wallet, now, now).run();
  await env.HEALTH_DB.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u-e2e', 'pro', 'active', ?, ?)").bind(now, now).run();
  await env.HEALTH_DB.prepare(
    "INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, created_at, updated_at) VALUES ('r-e2e','u-e2e',?,'approval_change','{}','[]',?,?)",
  ).bind(wallet, now, now).run();
  let tip = 0x200000;
  const ranges = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = new URL(String(input?.url || input));
    const J = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
    if (u.hostname !== "api.etherscan.io") return new Response("offline fixture", { status: 503 });
    const q = u.searchParams;
    if (q.get("action") === "eth_blockNumber") return J({ jsonrpc: "2.0", id: 1, result: "0x" + tip.toString(16) });
    if (q.get("module") === "logs") {
      if (q.get("chainid") === "1") ranges.push([Number(q.get("fromBlock")), Number(q.get("toBlock"))]);
      return J({ status: "1", message: "OK", result: [] });
    }
    return J({ status: "0", message: "No records found", result: [] });
  };
  const quiet = async (fn) => { const { log, warn, error } = console; console.log = console.warn = console.error = () => {}; try { return await fn(); } finally { Object.assign(console, { log, warn, error }); } };
  try {
    await quiet(() => scanAlertRules(env, { waitUntil() {} }));          // bootstrap at the tip
    const boot = tip;
    tip += 10;
    await quiet(() => scanAlertRules(env, { waitUntil() {} }));          // scans (boot, boot+10]
    const advanced = tip;
    env.DEFI_CACHE = new KV();                                             // KV lost between ticks
    tip += 25;
    await quiet(() => scanAlertRules(env, { waitUntil() {} }));
    const last = ranges.at(-1);
    check("scanAlertRules: the first scan after bootstrap reads (bootstrap, tip]", ranges[0] && ranges[0][0] === boot + 1 && ranges[0][1] === advanced, ranges);
    check("scanAlertRules: after a KV loss the next scan starts at the D1 cursor + 1, not at the chain tip", last && last[0] === advanced + 1 && last[1] === tip, { ranges, advanced, tip });
    const row = await env.HEALTH_DB.prepare("SELECT cursor FROM job_checkpoints WHERE job = ? AND partition_key = ?").bind(APPROVAL_CURSOR_JOB, `ethereum:${wallet.toLowerCase()}`).first();
    check("scanAlertRules: the D1 cursor advanced to the scanned tip and KV is re-mirrored",
      row?.cursor === String(tip) && await env.DEFI_CACHE.get(`apprcur:v1:ethereum:${wallet.toLowerCase()}`) === String(tip), row);

    // Nothing answers, and an approval of the last reading still waits to be sent.
    const held = { approvals: ["ethereum:a:b"], waiting: [{ chain: "ethereum", token: "0x" + "11".repeat(20), spender: "0x" + "22".repeat(20), blockNumber: 7 }], told: [], at: 5 };
    await env.HEALTH_DB.prepare("UPDATE alert_rules SET last_value = ?, last_fired_at = NULL WHERE id = 'r-e2e'").bind(JSON.stringify(held)).run();
    globalThis.fetch = async () => new Response("offline fixture", { status: 503 });
    const run = await quiet(() => scanAlertRules(env, { waitUntil() {} }));
    const kept = JSON.parse((await env.HEALTH_DB.prepare("SELECT last_value FROM alert_rules WHERE id = 'r-e2e'").first()).last_value);
    check("scanAlertRules: with no chain read, a waiting approval is told and the reading keeps the time it was made", run.fired === 1 && kept.new?.length === 1 && kept.at === 5, { run, kept });
  } finally { globalThis.fetch = realFetch; }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} approval-cursor checks passed`);
process.exit(failed.length ? 1 : 0);
