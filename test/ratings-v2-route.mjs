// /v2 through the real Worker entry point on real migrations (#797, #798): off by
// default, sandbox data only, existing API keys, one count per customer.
// Synthetic accounts; no network.
//   node test/ratings-v2-route.mjs
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { createApiKey } from "../worker/lib/api-keys.js";
import { TIERS } from "../worker/lib/tiers.js";
import { SANDBOX_SUBJECTS as S } from "../worker/lib/v2-sandbox.js";
import { ratingsClient } from "../docs/api/v2/client.mjs";
import { buildStore } from "./fixtures/distribution/store.mjs";
import { SANDBOX_COUNT } from "../worker/handlers/ratings-v2.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS  " : "FAIL  "}${n}${ok ? "" : "  →  " + JSON.stringify(d)}`); };
const EVIDENCE = "ev_0000000000000104", BASE = "https://defiscoring.com";
const LIMIT = TIERS.plus.limits["bulk_api.requests.day"];

const db = new D1(new URL("../migrations", import.meta.url).pathname);
const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), ALLOWED_ORIGINS: BASE, RATINGS_V2_ENABLED: "true", ASSETS: { fetch: async () => new Response("static", { status: 200 }) } };
for (const [i, [id, tier]] of [["u_plus", "plus"], ["u_other", "plus"], ["u_free", "free"], ["u_out", "plus"]].entries()) {
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('${id}', '0x${String(i + 1).repeat(40)}', 1, 1)`);
  if (tier !== "free") db.db.exec(`INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('${id}', '${tier}', 'active', 1, 1)`);
}
const key = async (user) => createApiKey(env, user, "test");
const [a, b, other, free, out] = await Promise.all([key("u_plus"), key("u_plus"), key("u_other"), key("u_free"), key("u_out")]);
const call = async (path, { raw, method = "GET", body, e = env } = {}) => {
  const res = await worker.fetch(new Request(BASE + path, { method, headers: { ...(raw ? { authorization: `Bearer ${raw}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) }), e, { waitUntil() {} });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* the static site */ }
  return { status: res.status, headers: res.headers, json, text };
};
const rating = (raw, e) => call(`/v2/ratings/asset/${S.asset}`, { raw, e });
const spent = (user, k = SANDBOX_COUNT) => db.db.prepare("SELECT used FROM tier_quotas WHERE user_id = ? AND quota_key = ?").get(user, k)?.used ?? 0;
const spend = (user, used) => db.db.prepare("UPDATE tier_quotas SET used = ? WHERE user_id = ? AND quota_key = ?").run(used, user, SANDBOX_COUNT);

for (const flag of [undefined, "", "false", "1", "TRUE"]) {
  const r = await rating(a.raw, { ...env, RATINGS_V2_ENABLED: flag });
  check(`off when the switch is ${JSON.stringify(flag)}: no rating and no count`, !r.json?.rating && !r.headers.get("x-environment") && spent("u_plus") === 0, r.text.slice(0, 80));
}

const r = await rating(a.raw);
check("a key reads the sandbox rating, and the answer says it is the sandbox", r.status === 200 && r.json.rating.value === "68.25" && r.headers.get("x-environment") === "sandbox" && r.headers.get("cache-control") === "no-store", r.json);
check("the count is stored and reported", spent("u_plus") === 1 && r.headers.get("x-quota-remaining") === String(LIMIT - 1), r.headers.get("x-quota-remaining"));
const fx = buildStore().store;
check("documented ids work: the same subjects and evidence digest as the contract fixture", fx.subjects.get(S.asset)?.kind === "asset" && fx.subjects.get(S.position)?.kind === "position"
  && (await call(`/v2/evidence/${EVIDENCE}`, { raw: a.raw })).json.digest === fx.evidence.get(EVIDENCE).digest, null);
const client = ratingsClient({ base: BASE, key: a.raw, fetchImpl: (q) => worker.fetch(q, env, { waitUntil() {} }), sleep: async () => {} });
const stressed = await client.stress(S.position, "-15"), missing = await client.rating("protocol", S.protocol);
check("the copyable client gets the stress result and a reason for the missing rating", stressed.value === "1.0625" && missing.kind === "no_value" && missing.reason === "insufficient", { stressed, missing });

const n = spent("u_plus");
check("the count stays per customer: a second key brings no allowance of its own", (await rating(b.raw)).status === 200 && spent("u_plus") === n + 1, spent("u_plus"));
check("another customer has their own count and reads their own sandbox book", (await call("/v2/stress", { raw: other.raw, method: "POST", body: { position: S.position, shock_pct: "-15" } })).json.health_factor.value === "1.0625" && spent("u_other") === 1, null);
check("sandbox calls do not use the live API allowance", spent("u_plus", "bulk_api.requests.day") === 0, null);

const before = spent("u_plus");
const refused = [await call("/v2/ratings/asset/subj_0000000000000000", { raw: a.raw }), await call("/v2/ratings/token/" + S.asset, { raw: a.raw }), await call(`/v2/ratings/asset/${S.asset}?asof=x`, { raw: a.raw }),
  await call("/v2/stress", { raw: a.raw, method: "POST", body: { position: S.position, shock_pct: "5" } }), await call("/v2/other", { raw: a.raw })];
check("a refused request is not counted", refused.map((x) => x.status).join() === "404,422,422,422,404" && spent("u_plus") === before, refused.map((x) => [x.status, x.json?.error?.code]));

spend("u_plus", LIMIT - 3);
const burst = await Promise.all(Array.from({ length: 10 }, (_, i) => rating(i % 2 ? a.raw : b.raw)));
check("ten overlapping calls with three left: three are served", burst.filter((x) => x.status === 200).length === 3 && burst.filter((x) => x.status === 429).length === 7 && spent("u_plus") === LIMIT, burst.map((x) => x.status));
const over = burst.find((x) => x.status === 429);
check("past the limit: 429 with a waiting time and no value", over.json.error.code === "quota_exhausted" && Number(over.headers.get("retry-after")) > 0 && !over.text.includes("68.25"), over.json);

const refusal = async (raw, e) => { const x = await rating(raw, e); return `${x.status} ${x.json?.error?.code}`; };
check("no key, a malformed key and an unknown key: 401", (await Promise.all([refusal(), refusal("dfs_live_x"), refusal("dfs_live_" + "0".repeat(40))])).every((x) => x === "401 unauthenticated"), null);
check("a plan without API access has no scope", await refusal(free.raw) === "403 missing_scope" && spent("u_free") === 0, await refusal(free.raw));
check("before anything happens the last key works", (await rating(out.raw)).status === 200, null);
check("using a key shows in the key list", db.db.prepare("SELECT last_used_at AS t FROM api_keys WHERE id = ?").get(out.id).t > 0, null);
db.db.exec("UPDATE users SET suspended_at = 1 WHERE id = 'u_out'");
check("a suspended account is refused at once", await refusal(out.raw) === "401 unauthenticated", null);
db.db.exec(`UPDATE users SET suspended_at = NULL WHERE id = 'u_out'; UPDATE api_keys SET revoked_at = 2 WHERE id = '${out.id}'`);
check("a revoked key is refused at once", await refusal(out.raw) === "401 unauthenticated", null);

const broken = (match) => ({ ...env, HEALTH_DB: { prepare(sql) { if (match.test(sql)) throw new Error("synthetic outage"); return db.prepare(sql); }, batch: (x) => db.batch(x) } });
const lost = await rating(other.raw, broken(/tier_quotas/));
check("a lost counter: 503 and no value", lost.status === 503 && lost.json.error.code === "quota_unavailable" && Number(lost.headers.get("retry-after")) > 0 && !lost.text.includes("68.25"), lost.json);
check("no database: 503, not a public answer", await refusal(other.raw, { ...env, HEALTH_DB: undefined }) === "503 quota_unavailable" && await refusal(other.raw, broken(/api_keys/)) === "503 quota_unavailable", null);
check("a lost last-used time does not refuse a counted call", await refusal(other.raw, broken(/UPDATE api_keys/)) === "200 undefined", null);

console.log(`ratings-v2-route: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
