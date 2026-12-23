// consumeQuota counts and refuses in one statement (worker/lib/tiers.js).
// Real D1 answers over a network, so two requests can both read a count before
// either writes it. The wrapper below waits a turn before each statement, as
// that does. Standalone: node --import ./test/lib/net-guard.mjs test/quota-race.mjs
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { consumeQuota, tierLimit } from "../worker/lib/tiers.js";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const KEY = "simulator.runs.day", DAY = 86_400_000;
const d1 = new D1(fileURLToPath(new URL("../migrations", import.meta.url)));
d1.db.exec("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('usr_a', '0x" + "a1".repeat(20) + "', 1, 1), ('usr_b', '0x" + "b2".repeat(20) + "', 1, 1)");
const late = (st) => new Proxy(st, { get: (t, k) => {
  if (k === "bind") return (...a) => late(t.bind(...a));
  if (["first", "all", "run"].includes(k)) return async (...a) => { await new Promise((r) => setTimeout(r, 1)); return t[k](...a); };
  return t[k];
} });
const env = { HEALTH_DB: { prepare: (q) => late(d1.prepare(q)) } };
const row = (u = "usr_a") => d1.db.prepare("SELECT used, window_start, window_end FROM tier_quotas WHERE user_id = ? AND quota_key = ?").get(u, KEY);
const set = (used, end) => d1.db.prepare("INSERT OR REPLACE INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES ('usr_a', ?, ?, ?, ?)").run(KEY, used, end - DAY, end);
const burst = (n, amount = 1) => Promise.all(Array.from({ length: n }, () => consumeQuota(env, "usr_a", "pro", KEY, amount)));

const limit = tierLimit("pro", KEY);
{
  const r = await burst(limit + 10), ok = r.filter((x) => x.ok);
  check("a burst from nothing: exactly the limit is granted", ok.length === limit && row().used === limit, { granted: ok.length, limit, row: row() });
  check("each grant reports its own count", ok.map((x) => x.used).sort((a, b) => a - b).join() === Array.from({ length: limit }, (_, i) => i + 1).join(), ok.map((x) => x.used));
  const no = r.find((x) => !x.ok);
  check("a refusal reports the count, the limit and when to retry", no.used === limit && no.limit === limit && no.retry_at === row().window_end, no);
}
{
  const end = Date.now() + 1000;
  set(limit - 1, end);
  const r = await burst(8);
  check("one left: one of eight is granted, and the window does not move", r.filter((x) => x.ok).length === 1 && row().used === limit && row().window_end === end, row());
}
{
  set(limit, Date.now() - 1);
  const r = await burst(limit + 5);
  check("an expired window starts again once, not once per request", r.filter((x) => x.ok).length === limit && row().used === limit && row().window_end > Date.now() + DAY - 60_000, { granted: r.filter((x) => x.ok).length, row: row() });
}
{
  set(limit - 1, Date.now() + DAY);
  const r = await consumeQuota(env, "usr_a", "pro", KEY, 2);
  check("a request for more than is left takes nothing", !r.ok && r.used === limit - 1 && row().used === limit - 1, r);
  set(limit, Date.now() - 1);
  check("nor does one larger than the whole limit, on a fresh window", !(await consumeQuota(env, "usr_a", "pro", KEY, limit + 1)).ok && row().used === limit);
  check("a first request larger than the limit writes no row", !(await consumeQuota(env, "usr_b", "pro", KEY, limit + 1)).ok && row("usr_b") === undefined);
  check("a tier without the feature is refused with limit 0", (await consumeQuota(env, "usr_b", "free", KEY)).limit === 0);
}
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
