// Exception text in responses (CWE-209), S17.
//
//   node test/error-exposure.mjs
//
// 1. A ratchet over worker/: every place that puts exception text (e.message,
//    String(e)) into a response body is listed in
//    test/fixtures/security/error-exposure.json with who can receive it. A new
//    place, or more of them in one function, fails; a listed place that has
//    been fixed fails until it is removed from the list, so the list only
//    shrinks. S12 recorded the top-level catch (criterion 48, #944); this
//    extends that to every handler.
// 2. Billing checkout and portal, driven through the router with a stubbed
//    Stripe: Stripe's error message (which, for a rejected key, quotes the key
//    in masked form) reaches neither the signed-in caller nor the logs.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

/* ---------- 1. ratchet ---------- */

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "function"]);
// Same enclosing-function rule as test/evidence-types.mjs, so keys read the same.
const fnRe = /^\s*(?:export\s+)?(?:async\s+)?function\s+([\w$]+)|^\s*(?:export\s+)?(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>|^\s{2}(?:async\s+)?([\w$]+)\s*\([^)]*\)\s*\{/;
export const EXCEPTION_TEXT = /\b(e|err|error|ex)\??\.message\b(?!\s*===)|String\(\s*(e|err|error|ex)\s*\)/;
export const RESPONSE_BUILD = /\bjson\(|new Response\(|JSON\.stringify\(|\bfail\(/;

export function scan(files, read) {
  const out = {};
  for (const f of files) {
    let cur = "<module>";
    for (const line of read(f).split("\n")) {
      const m = line.match(fnRe);
      const name = m && (m[1] || m[2] || m[3]);
      if (name && !KEYWORDS.has(name)) cur = name;
      if (/^\s*(\/\/|\*|\/\*)/.test(line) || /console\.|\bthrow\b/.test(line)) continue;
      if (RESPONSE_BUILD.test(line) && EXCEPTION_TEXT.test(line)) out[`${f}#${cur}`] = (out[`${f}#${cur}`] || 0) + 1;
    }
  }
  return out;
}
export function compare(found, baseline) {
  const problems = [];
  for (const [site, n] of Object.entries(found)) {
    const b = baseline[site];
    if (!b) problems.push(`new: ${site} puts exception text in a response (${n}); return a fixed error code and log the detail server side`);
    else if (n > b.count) problems.push(`more: ${site} now has ${n}, baseline ${b.count}`);
  }
  for (const [site, b] of Object.entries(baseline)) {
    const n = found[site] || 0;
    if (n < b.count) problems.push(`fixed: ${site} has ${n}, baseline ${b.count}; lower or remove the baseline entry`);
  }
  return problems;
}

function walk(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(path.join(dir, d.name)) : /\.m?js$/.test(d.name) ? [path.join(dir, d.name).split(path.sep).join("/")] : []);
}
const baselineFile = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/security/error-exposure.json"), "utf8"));
const baseline = baselineFile.sites;
const found = scan(walk("worker"), (f) => fs.readFileSync(path.join(root, f), "utf8"));
const problems = compare(found, baseline);
check("no new place puts exception text in a response, and fixed places are removed from the baseline", problems.length === 0, problems);
check("every baseline entry names an audience and an owner",
  Object.values(baseline).every((b) => ["public", "signed-in", "admin", "stripe", "internal"].includes(b.audience) && b.owner && b.note), null);
{
  const pub = Object.entries(baseline).filter(([, b]) => b.audience === "public" && !/Safe;/.test(b.note));
  console.log(`      ${pub.length} public site(s) still return exception text: ${pub.map(([s]) => s.split("#")[1]).join(", ")}`);
}

// Negative controls for the scanner.
{
  const src = {
    "a.js": "export async function handleThing(req, env) {\n  try { x(); } catch (e) { return json({ error: \"failed: \" + e.message }, 500); }\n}\n",
    "b.js": "function ok() {\n  if (error.message === \"code\") return json({ error: \"code\" });\n  console.warn(\"x\", e.message);\n  throw new Error(JSON.stringify(e.message));\n}\n",
    "c.js": "function h() {\n  return new Response(String(err), { status: 500 });\n}\n",
  };
  const f = scan(Object.keys(src), (k) => src[k]);
  check("negative control: the scan finds a json() and a Response() carrying exception text",
    f["a.js#handleThing"] === 1 && f["c.js#h"] === 1, f);
  check("negative control: a code comparison, a log line and a throw are not counted", !f["b.js#ok"], f);
  check("negative control: compare() reports a new site, a higher count and a fixed site",
    compare({ "x#a": 1, "y#b": 3 }, { "y#b": { count: 2 }, "z#c": { count: 1 } }).length === 3, null);
}
check("billing checkout and portal no longer return Stripe's message",
  !found["worker/handlers/billing.js#handleBillingCheckout"] && !found["worker/handlers/billing.js#handleBillingPortal"], found);

/* ---------- 2. billing, through the router ---------- */

const { default: worker } = await import("../worker/index.js");
const { createIdentityCookie } = await import("../worker/handlers/account-session.js");
const origin = "https://example.test";
const db = new D1("./migrations");
const env = {
  HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "unit-test",
  ACCOUNT_API_ORIGIN: origin, ACCOUNT_APP_ORIGIN: origin,
  STRIPE_SECRET_KEY: "unit-test-not-a-key", STRIPE_PRICE_ID_PRO: "price_fixture_pro",
};
// What Stripe answers for a rejected key: the message quotes the key masked.
const MASKED = "sk_live_********************1a2b";
const STRIPE_ANSWERS = [
  { status: 401, error: { type: "invalid_request_error", message: `Invalid API Key provided: ${MASKED}` } },
  { status: 400, error: { type: "invalid_request_error", code: "resource_missing", message: "No such customer: 'cus_FixtureSecret01'" } },
];
const cookie = (await createIdentityCookie(env, new Request(origin), "google", "s17-error-exposure")).split(";")[0];
const me = await (await worker.fetch(new Request(origin + "/api/auth/me", { headers: { origin, cookie } }), env)).json();
await db.prepare("INSERT INTO subscriptions (user_id, tier, status, stripe_customer_id) VALUES (?, 'pro', 'active', 'cus_FixtureSecret01')")
  .bind(me.user.id).run().catch(async () => {
    await db.prepare("UPDATE subscriptions SET stripe_customer_id = 'cus_FixtureSecret01' WHERE user_id = ?").bind(me.user.id).run();
  });

const realFetch = globalThis.fetch;
const realWarn = console.warn;
for (const answer of STRIPE_ANSWERS) {
  for (const [route, body] of [["/api/billing/checkout", { tier: "pro" }], ["/api/billing/portal", {}]]) {
    const logs = [];
    let stripeCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).startsWith("https://api.stripe.com/")) { stripeCalls++; return Response.json({ error: answer.error }, { status: answer.status }); }
      throw new Error("unexpected fetch " + url);
    };
    console.warn = (...a) => logs.push(a.map(String).join(" "));
    let res, text;
    try {
      res = await worker.fetch(new Request(origin + route, {
        method: "POST", headers: { origin, cookie, "content-type": "application/json", "cf-connecting-ip": "192.0.2.17" }, body: JSON.stringify(body),
      }), env);
      text = await res.text();
    } finally { globalThis.fetch = realFetch; console.warn = realWarn; }
    const leaked = (s) => s.includes(MASKED) || s.includes("Invalid API Key") || s.includes("cus_FixtureSecret01") || s.includes("No such customer");
    const label = `${route} with Stripe ${answer.status}`;
    check(`${label}: answers 502 with a code only`, stripeCalls === 1 && res.status === 502 && /"error":"stripe_(checkout|portal)_failed"/.test(text), { status: res.status, text, stripeCalls });
    check(`${label}: Stripe's message is not in the response`, !leaked(text), text);
    check(`${label}: Stripe's message is not in the logs; status and code are`, logs.length === 1 && !leaked(logs[0]) && logs[0].includes(`status=${answer.status}`), logs);
  }
}

/* ---------- 3. storage failures on public routes, through the router ---------- */

{
  const DRIVER = "D1_ERROR: no such table: s17_secret_table: SQLITE_ERROR";
  const broken = { prepare() { const f = { bind: () => f, all: async () => { throw new Error(DRIVER); }, first: async () => { throw new Error(DRIVER); }, run: async () => { throw new Error(DRIVER); } }; return f; } };
  const benv = { HEALTH_DB: broken, SESSION_HMAC_KEY: "unit-test", ACCOUNT_API_ORIGIN: origin, ACCOUNT_APP_ORIGIN: origin };
  const W = "0x" + "cd".repeat(20);
  const cases = [
    ["GET /api/watchlist/<wallet>", "GET", `/api/watchlist/${W}`, null, 500, "DB read failed"],
    ["DELETE /api/watchlist/<wallet>", "DELETE", `/api/watchlist/${W}?item=aave`, null, 500, "DB delete failed"],
    ["GET /api/votes/<slug>", "GET", "/api/votes/aave", null, 500, "DB read failed"],
    ["GET /api/auth/me with a signed session (top-level catch)", "GET", "/api/auth/me", cookie, 500, "internal_error"],
  ];
  for (const [label, method, p, cookie, status, code] of cases) {
    const logs = [];
    const realError = console.error;
    console.error = (...a) => logs.push(a.map(String).join(" "));
    let res, text;
    try {
      res = await worker.fetch(new Request(origin + p, { method, headers: { origin, "cf-connecting-ip": "192.0.2.48", ...(cookie ? { cookie } : {}) } }), benv);
      text = await res.text();
    } finally { console.error = realError; }
    check(`${label}: the database error text is not in the response`, !/s17_secret_table|SQLITE_ERROR|D1_ERROR/.test(text), text);
    check(`${label}: answers ${status} with the fixed message "${code}"`, res.status === status && JSON.parse(text).error === code, { status: res.status, text });
    check(`${label}: the database error text is in the server log`, logs.some((l) => l.includes("s17_secret_table")), logs);
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
