// GET /api/quota: a count the server could not confirm is reported as unknown,
// never as zero used (#463). A genuine observed zero stays zero.
//
// Runs the real route in worker/index.js over the D1 shim with the real
// migrations. Failures are injected by wrapping the shim: a statement whose
// SQL matches a pattern throws, or returns a malformed row. Synthetic users
// only; no network.
// Standalone: node test/quota-api.mjs
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { createSession, signSessionToken } from "../worker/lib/auth.js";
import { TIERS } from "../worker/lib/tiers.js";
import { walletCapacityChecks } from "./lib/wallet-capacity-checks.mjs";

const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)));
}
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

// The research UI's reading of a quota snapshot (#223, S06-054).
const ctx = { globalThis: {} };
ctx.window = ctx.globalThis;
vm.runInNewContext(readFileSync(new URL("../assets/js/access-state.js", import.meta.url), "utf8"), ctx);
const Access = ctx.globalThis.DefiAccess;

const ORIGIN = "https://defiscoring.com";
const db = new D1("./migrations");
const sql = (q, ...a) => db.db.prepare(q).run(...a);
const NOW = Date.now();

// Fault injection: { match: RegExp, mode: "throw" | rows }.
let faults = [];
const faulty = new Proxy(db, {
  get(target, prop) {
    if (prop !== "prepare") { const v = target[prop]; return typeof v === "function" ? v.bind(target) : v; }
    return (q) => {
      const f = faults.find((x) => x.match.test(q));
      const real = target.prepare(q);
      if (!f) return real;
      const fake = {
        bind: () => fake,
        first: async () => { if (f.mode === "throw") throw new Error("D1_ERROR: injected"); return f.first ?? null; },
        all: async () => { if (f.mode === "throw") throw new Error("D1_ERROR: injected"); return { results: f.rows || [] }; },
        run: async () => { if (f.mode === "throw") throw new Error("D1_ERROR: injected"); return { meta: { changes: 0 } }; },
      };
      return fake;
    };
  },
});
const env = { HEALTH_DB: faulty, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key", ALLOWED_ORIGINS: ORIGIN };

async function user(id, tier = null) {
  sql("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)", id, "0x" + id.padStart(40, "0"), NOW, NOW);
  if (tier) sql("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)", id, tier, NOW, NOW);
  return (await createSession({ ...env, HEALTH_DB: db }, { userId: id, walletAddress: null, request: new Request(ORIGIN + "/") })).id;
}
async function quota(sessionId) {
  const headers = { origin: ORIGIN };
  if (sessionId) headers.cookie = "ds_session=" + signSessionToken(sessionId, env.SESSION_HMAC_KEY);
  const res = await worker.fetch(new Request(ORIGIN + "/api/quota", { headers }), env, { waitUntil() {}, passThroughOnException() {} });
  return { status: res.status, body: await res.json() };
}
const unknownShape = (q) => q.status === "unknown" && q.used === null && q.remaining === null && typeof q.reason === "string";

// ---- signed out -------------------------------------------------------------------------
{
  const r = await quota(null);
  check("signed out: 401, no quota data", r.status === 401 && !r.body.quotas, r);
}

// ---- genuine zero ----------------------------------------------------------------------
const free = await user("u-free");
{
  const r = await quota(free);
  const q = r.body.quotas || {};
  check("free user with nothing used: 200 and complete", r.status === 200 && r.body.complete === true, Object.entries(q).filter(([, v]) => v.status === "unknown"));
  check("a COUNT of 0 is a known zero (wallets.linked, watchlist.size)",
    q["wallets.linked"].status === "known" && q["wallets.linked"].used === 0 && q["watchlist.size"].used === 0 && q["watchlist.size"].remaining === TIERS.free.limits["watchlist.size"], q);
  check("no rolling row in the window is a known zero", q["ai.explain.day"].status === "known" && q["ai.explain.day"].used === 0 && q["ai.explain.day"].reset_at === null, q["ai.explain.day"]);
  check("entitlements keep their shape (limit only)", JSON.stringify(q["history.days"]) === JSON.stringify({ kind: "entitlement", limit: TIERS.free.limits["history.days"] }), q["history.days"]);
  check("the research UI reads a known zero as available, not unknown", Access.quota(q["watchlist.size"]).state === "available", Access.quota(q["watchlist.size"]));
}

// ---- at the limit ----------------------------------------------------------------------
for (let i = 0; i < 5; i++) sql("INSERT INTO watched_wallets (user_id, wallet, created_at) VALUES (?, ?, ?)", "u-free", "0x" + String(i).padStart(40, "a"), NOW);
{
  const q = (await quota(free)).body.quotas;
  check("5 of 5 watched: used 5, remaining 0, known", q["watchlist.size"].used === 5 && q["watchlist.size"].remaining === 0 && q["watchlist.size"].status === "known", q["watchlist.size"]);
  check("the research UI reads it as exhausted", Access.quota(q["watchlist.size"]).state === "exhausted");
}

// ---- #463: a failed count is unknown, never zero ------------------------------------------
{
  faults = [{ match: /FROM watched_wallets/, mode: "throw" }];
  const r = await quota(free);
  const q = r.body.quotas;
  check("#463: a failed COUNT is unknown (used and remaining null), not 0 used / 5 left", unknownShape(q["watchlist.size"]) && q["watchlist.size"].reason === "count_failed", q["watchlist.size"]);
  check("#463: the limit is still reported", q["watchlist.size"].limit === TIERS.free.limits["watchlist.size"]);
  check("#463: other keys stay known; the snapshot says it is incomplete", q["wallets.linked"].status === "known" && r.status === 200 && r.body.complete === false, r.body);
  check("#463: the research UI reads it as unknown (no number, nothing disabled)", Access.quota(q["watchlist.size"]).state === "unknown");
  faults = [];
}
{
  faults = [{ match: /FROM wallet_connections/, mode: "rows", first: { n: null } }];
  const q = (await quota(free)).body.quotas;
  check("a malformed COUNT row is unknown (count_malformed)", unknownShape(q["wallets.linked"]) && q["wallets.linked"].reason === "count_malformed", q["wallets.linked"]);
  faults = [{ match: /FROM wallet_connections/, mode: "rows", first: null }];
  const q2 = (await quota(free)).body.quotas;
  check("a missing COUNT row is unknown, not zero", unknownShape(q2["wallets.linked"]), q2["wallets.linked"]);
  faults = [];
}

// ---- rolling windows ---------------------------------------------------------------------
const pro = await user("u-pro", "pro");
sql("INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES (?, 'ai.explain.day', 7, ?, ?)", "u-pro", NOW - 1000, NOW + 3_600_000);
sql("INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES (?, 'simulator.runs.day', 9, ?, ?)", "u-pro", NOW - 90_000_000, NOW - 1000);
{
  const q = (await quota(pro)).body.quotas;
  check("live window: used 7 of 20, reset_at is the window end", q["ai.explain.day"].used === 7 && q["ai.explain.day"].remaining === 13 && q["ai.explain.day"].reset_at === NOW + 3_600_000, q["ai.explain.day"]);
  check("an ended window is a genuine zero (reset)", q["simulator.runs.day"].status === "known" && q["simulator.runs.day"].used === 0, q["simulator.runs.day"]);
}
{
  faults = [{ match: /FROM tier_quotas/, mode: "throw" }];
  const r = await quota(pro);
  const q = r.body.quotas;
  const rolling = ["ai.explain.day", "simulator.runs.day", "bulk_api.requests.day"];
  check("#463: a failed rolling read makes every rolling key unknown, and the endpoint still answers",
    r.status === 200 && rolling.every((k) => unknownShape(q[k]) && q[k].reason === "count_failed"), rolling.map((k) => q[k]));
  check("#463: cardinality keys are unaffected by a rolling failure", q["watchlist.size"].status === "known");
  faults = [];
}
{
  faults = [{ match: /FROM tier_quotas/, mode: "rows", rows: [{ quota_key: "ai.explain.day", used: "lots", window_end: NOW + 1000 }] }];
  const q = (await quota(pro)).body.quotas;
  check("a non-numeric rolling count is unknown (count_malformed)", unknownShape(q["ai.explain.day"]) && q["ai.explain.day"].reason === "count_malformed", q["ai.explain.day"]);
  faults = [];
}

// ---- the display counts what the refusal counts ------------------------------------------
{
  for (const [i, kind] of ["health_factor", "price"].entries())
    sql("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, created_at, updated_at) VALUES (?, 'u-pro', ?, ?, '{}', ?, ?)", "r" + i, "0x" + "b".repeat(40), kind, NOW, NOW);
  sql("INSERT INTO alert_channels (id, user_id, kind, destination, created_at) VALUES ('c1', 'u-pro', 'email', 'synthetic@example.invalid', ?)", NOW);
  const r = await quota(pro);
  const q = r.body.quotas;
  const enforced = (table) => db.db.prepare(`SELECT COUNT(*) as count FROM ${table} WHERE user_id = ?`).get("u-pro").count;  // worker/handlers/alerts.js before it refuses
  check("alerts.rules is counted on the real schema (was a failing query shown as 0 used)", q["alerts.rules"].status === "known" && q["alerts.rules"].used === 2, q["alerts.rules"]);
  check("alerts.channels is counted on the real schema", q["alerts.channels"].status === "known" && q["alerts.channels"].used === 1, q["alerts.channels"]);
  check("the display's count equals the count the write path refuses on", q["alerts.rules"].used === enforced("alert_rules") && q["alerts.channels"].used === enforced("alert_channels"));
  check("a clean migrated database answers every key (complete)", r.body.complete === true, r.body);
}

// ---- features that are off by default -----------------------------------------------------
{
  const FEATURES = { "asset_watchlist.size": "ACCOUNT_RISK_API_ENABLED", "saved_views.count": "SAVED_VIEWS_API_ENABLED" };
  faults = [{ match: /asset_watchlist_items|saved_views/, mode: "throw" }];
  const off = await quota(pro);
  check("a switched-off feature is not listed, and its missing table does not make the answer incomplete",
    off.body.complete === true && Object.keys(FEATURES).every((k) => !(k in off.body.quotas)), off.body);
  faults = [];
  for (const v of Object.values(FEATURES)) env[v] = "true";
  sql("INSERT INTO saved_views (id, user_id, kind, name, params_json, params_schema_version, pin_mode, created_at, updated_at) VALUES ('v1', 'u-pro', 'index', 'One', '{}', 2, 'live', ?, ?)", NOW, NOW);
  const on = (await quota(pro)).body;
  check("a switched-on feature is counted against the plan's own limit", on.complete === true && on.quotas["saved_views.count"].used === 1 && on.quotas["saved_views.count"].limit === 50 &&
    on.quotas["asset_watchlist.size"].used === 0 && on.quotas["asset_watchlist.size"].limit === 50 && on.quotas["asset_watchlist.size"].status === "known", on.quotas);
  for (const v of Object.values(FEATURES)) delete env[v];
}

// ---- the plan itself is unknown ------------------------------------------------------------
{
  faults = [{ match: /FROM subscriptions/, mode: "throw" }];
  const r = await quota(pro);
  check("a failed subscription lookup is a typed 503 quota_unavailable with no quotas (not free-tier limits)",
    r.status === 503 && r.body.error === "quota_unavailable" && r.body.reason === "subscription_lookup_failed" && !("quotas" in r.body), r);
  faults = [];
}

// ---- invariant over every response above --------------------------------------------------
{
  faults = [{ match: /FROM (watched_wallets|tier_quotas)/, mode: "throw" }];
  const q = (await quota(pro)).body.quotas;
  const entries = Object.values(q).filter((x) => x.kind !== "entitlement");
  check("no unknown entry carries a number for used or remaining", entries.filter((x) => x.status === "unknown").every((x) => x.used === null && x.remaining === null), entries);
  check("every known entry has an integer used and a consistent remaining", entries.filter((x) => x.status === "known").every((x) => Number.isInteger(x.used) && x.remaining === Math.max(0, x.limit - x.used)), entries);
  faults = [];
}

// ---- portfolios use the same count (#1024) ------------------------------------------------
await walletCapacityChecks(check);

const failed = results.filter((r) => !r).length;
console.log(`\nquota-api: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
