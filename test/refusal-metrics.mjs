// Refusal counts by reason for operations (#223). Offline, synthetic users; no network.
// Checks the Worker-side classifier against the client reader (assets/js/access-state.js)
// on every alias word and every fixture envelope, then counts real Worker refusals.
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/refusal-metrics.mjs
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import * as M from "../worker/lib/refusal-metrics.js";

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)); }
}
globalThis.fetch = async () => { throw new Error("network disabled in test"); };
const ctx = { globalThis: {}, location: { origin: "https://defiscoring.com", pathname: "/", search: "", hash: "" }, URL };
ctx.window = ctx.globalThis;
const src = readFileSync(new URL("../assets/js/access-state.js", import.meta.url), "utf8");
vm.runInNewContext(src, ctx);
const A = ctx.globalThis.DefiAccess;
const fx = JSON.parse(readFileSync(new URL("../assets/fixtures/access/refusals.json", import.meta.url), "utf8"));
const asClient = (r) => (r === M.UNTYPED ? "unknown" : r);

// ── one vocabulary with the client ──
check("REASONS equal DefiAccess.REASONS in order", JSON.stringify(M.REASONS) === JSON.stringify(Array.from(A.REASONS)));
{
  const m = src.match(/var ALIAS = (\{[\s\S]*?\});/);
  const clientAlias = m && vm.runInNewContext("(" + m[1].replace(/\/\/.*$/gm, "") + ")");
  check("ALIAS mirrors the client's alias table exactly", clientAlias && JSON.stringify(Object.entries(clientAlias).sort()) === JSON.stringify(Object.entries(M.ALIAS).sort()), clientAlias);
}
check("every fixture envelope classifies to its declared reason, as the client reads it",
  fx.envelopes.every((e) => M.classifyRefusal({ status: e.http, body: e.body }) === e.reason && A.reason({ status: e.http, body: e.body }) === e.reason),
  fx.envelopes.map((e) => [e.reason, M.classifyRefusal({ status: e.http, body: e.body })]));
{
  const words = [...Object.keys(M.ALIAS), ...M.REASONS, "unauthorized", "something_new"];
  const statuses = [401, 402, 403, 429];
  const diff = [];
  for (const w of words) for (const s of statuses) {
    const ours = M.classifyRefusal({ status: s, body: { error: w } }), theirs = A.reason({ status: s, body: { error: w } });
    if (ours !== null && asClient(ours) !== theirs) diff.push([w, s, ours, theirs]);
  }
  check("on every word × refusal status, the counted reason is the reason the user saw", diff.length === 0, diff);
}
check("2xx, 3xx, 400, 404 and a 503 outage are not counted as refusals",
  [200, 204, 304, 400, 404, 503].every((s) => M.classifyRefusal({ status: s, body: { error: "x" } }) === null));
check("a 503 billing_unavailable is counted (it is an access answer, not an outage)", M.classifyRefusal({ status: 503, body: { error: "billing_unavailable" } }) === "billing_unavailable");
check("401 unauthorized with the session key unset is untyped, not sign_in_required",
  M.classifyRefusal({ status: 401, body: { error: "unauthorized", reason: "session_hmac_key_unset" } }) === M.UNTYPED);
check("a refusal the client cannot type is kept in the untyped bucket, not dropped", M.classifyRefusal({ status: 403, body: { error: "new_word" } }) === M.UNTYPED);

// ── counting, coverage and zero against unknown ──
const H = (h) => `2026-12-01T${String(h).padStart(2, "0")}:00:00Z`;
{
  const c = new M.RefusalCounter().covered(H(0), H(2));
  const evs = [
    { at: "2026-12-01T00:05:00Z", access_class: "signed_in", status: 401, body: { error: "unauthorized" }, user_id: "u-1", ip: "198.51.100.7" },
    { at: "2026-12-01T00:06:00Z", access_class: "signed_in", status: 401, body: { error: "unauthorized" }, user_id: "u-2" },
    { at: "2026-12-01T00:30:00Z", access_class: "paid", status: 402, body: { error: "upgrade_required" }, api_key: "dsk_fixture" },
    { at: "2026-12-01T01:10:00Z", access_class: "paid", status: 429, body: { error: "api_quota_exceeded" } },
    { at: "2026-12-01T01:20:00Z", access_class: "public", status: 429, body: { _text: "Too many requests" } },
    { at: "2026-12-01T01:40:00Z", access_class: "signed_in", status: 200, body: { success: true } },
    { at: "2026-12-01T01:50:00Z", access_class: "/api/watched-wallets/0xabc", status: 403, body: { error: "forbidden" } },
  ];
  const got = evs.map((e) => c.record(e));
  check("record returns the typed reason, or null for a success", JSON.stringify(got) === JSON.stringify(["sign_in_required", "sign_in_required", "tier_required", "quota_exhausted", "rate_limited", null, "not_permitted"]), got);
  const s = c.snapshot({ from: H(0), to: H(2) });
  check("a fully covered range gives exact counts with true zeros",
    s.status === "complete" && s.counts.sign_in_required === 2 && s.counts.tier_required === 1 && s.counts.quota_exhausted === 1
    && s.counts.rate_limited === 1 && s.counts.not_permitted === 1 && s.counts.subscription_lapsed === 0 && s.counts.untyped === 0, s.counts);
  check("counts split by access class; a raw path is never stored as a class",
    s.by_access_class.signed_in.sign_in_required === 2 && s.by_access_class.unclassified_route.not_permitted === 1 && !JSON.stringify(s).includes("watched-wallets"));
  check("no user, session, key, IP or wallet survives into the snapshot or rows",
    !/u-1|u-2|198\.51|dsk_|0xabc|user|ip"/.test(JSON.stringify(s) + JSON.stringify(c.rows())));
  check("rows carry only window, class, reason and count", c.rows().every((r) => JSON.stringify(Object.keys(r)) === '["window_start","access_class","reason","count"]'));
  const p = c.snapshot({ from: H(1), to: H(3) });
  check("an uncovered window makes the range partial: counts are null (unknown), seen counts are a lower bound",
    p.status === "partial" && p.counts.sign_in_required === null && p.observed_at_least.quota_exhausted === 1 && p.by_access_class === null);
  const u = c.snapshot({ from: H(5), to: H(6) });
  check("a range the counter never covered is unknown, never zero", u.status === "unknown" && Object.values(u.counts).every((v) => v === null));
  let threw = false; try { c.snapshot({ from: "2026-12-01T00:30:00Z", to: H(2) }); } catch { threw = true; }
  check("a snapshot that does not align to whole windows is refused", threw);
  const c2 = new M.RefusalCounter().covered(H(0), "2026-12-01T00:30:00Z").covered("2026-12-01T00:30:00Z", H(1));
  check("adjacent coverage intervals join", c2.snapshot({ from: H(0), to: H(1) }).status === "complete");
  const c3 = new M.RefusalCounter().covered(H(0), "2026-12-01T00:30:00Z").covered("2026-12-01T00:31:00Z", H(1));
  check("a one-minute gap in coverage makes the window unknown", c3.snapshot({ from: H(0), to: H(1) }).status === "unknown");
}

// ── proposed storage ──
{
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("./fixtures/refusal-metrics/proposed-refusal-counts.sql", import.meta.url), "utf8"));
  const cols = db.prepare("PRAGMA table_info(refusal_counts)").all().map((r) => r.name);
  check("the proposed table has no identity column", !cols.some((n) => /user|session|key|ip|wallet|route|path/.test(n)), cols);
  let bad = false; try { db.prepare("INSERT INTO refusal_counts VALUES (?,?,?,?,?)").run(H(0), 3600, "signed_in", "made_up", 1); } catch { bad = true; }
  check("the proposed table refuses an untyped reason word", bad);
  const ins = db.prepare("INSERT INTO refusal_counts VALUES (?,?,?,?,?)");
  ins.run(H(0), 3600, "signed_in", "sign_in_required", 2);
  let dup = false; try { ins.run(H(0), 3600, "signed_in", "sign_in_required", 1); } catch { dup = true; }
  check("one row per window, class and reason", dup);
}

// ── real Worker refusals ──
{
  const ORIGIN = "https://defiscoring.com";
  const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key", ALLOWED_ORIGINS: ORIGIN };
  let ip = 0;
  async function call(method, path, extra = {}) {
    const headers = { origin: ORIGIN, "cf-connecting-ip": "198.51.100." + (++ip), ...(extra.headers || {}) };
    const res = await worker.fetch(new Request(ORIGIN + path, { method, headers }), extra.env || env, { waitUntil() {}, passThroughOnException() {} });
    const text = await res.text(); let body = {}; try { body = JSON.parse(text); } catch { body = { _text: text.slice(0, 60) }; }
    return { status: res.status, body };
  }
  const c = new M.RefusalCounter().covered(H(0), H(1));
  const out = [];
  out.push(await call("GET", "/api/watched-wallets"));
  out.push(await call("GET", "/api/watched-wallets", { headers: { cookie: "ds_session=forged.value" } }));
  out.push(await call("GET", "/api/watched-wallets", { env: { ...env, SESSION_HMAC_KEY: "" } }));
  const reasons = out.map((r, i) => c.record({ at: `2026-12-01T00:0${i}:00Z`, access_class: "signed_in", ...r }));
  check("real Worker: signed-out and forged sessions count as sign_in_required, the unset key as untyped",
    JSON.stringify(reasons) === '["sign_in_required","sign_in_required","untyped"]', out.map((r) => [r.status, r.body.error]));
  check("real Worker: each counted reason equals what DefiAccess shows the user", out.every((r, i) => asClient(reasons[i]) === A.reason(r)));
  const s = c.snapshot({ from: H(0), to: H(1) });
  check("real Worker: the hour reads 2 sign_in_required, 1 untyped and true zeros elsewhere",
    s.counts.sign_in_required === 2 && s.counts.untyped === 1 && s.counts.quota_exhausted === 0, s.counts);
}

console.log(`\n${pass}/${pass + fail} refusal-metrics checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "refusal-metrics", passed: pass, failed: fail, total: pass + fail }));
process.exit(fail ? 1 : 0);
