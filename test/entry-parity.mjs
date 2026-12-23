/* Byte parity of the routes moved out of worker/index.js (#532).
 *
 * Drives the real Worker entry for the legacy watchlist, community votes,
 * issue reports and the anonymous telemetry routes. For each request it
 * compares the status, the headers, the body bytes, the outgoing GitHub call
 * and the table rows left behind with test/fixtures/entry-parity.json.
 *
 * The fixture was recorded on main before the handlers moved. Record it again
 * only for an intended change to one of these routes:
 *   node test/entry-parity.mjs --record
 *
 * The site-wide security headers are left out: the entry file adds them to every
 * response, and test/ covers them elsewhere.
 *
 * Synthetic data. The clock and the event ids are fixed; nothing reaches the
 * network.
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { SECURITY_HEADERS } from "../worker/lib/edge-headers.js";

const FIXTURE = new URL("./fixtures/entry-parity.json", import.meta.url);
const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const ORIGIN = "https://defiscoring.com";
const W1 = "0x" + "a1".repeat(20), W2 = "0x" + "B2".repeat(20);
const HASH = createHash("sha256").update("synthetic wallet").digest("hex");
const ADMIN = "synthetic-admin-token";

const RealDate = globalThis.Date, realFetch = globalThis.fetch, realUuid = crypto.randomUUID, realWarn = console.warn, realError = console.error;
globalThis.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [NOW])); }
  static now() { return NOW; }
};
let ids = 0;
crypto.randomUUID = () => "00000000-0000-4000-8000-" + String(++ids).padStart(12, "0");
console.warn = console.error = () => {};
let github = { status: 201, body: { number: 7, html_url: "https://github.com/example-owner/example-repo/issues/7" } };
let sent = [];
globalThis.fetch = async (url, init = {}) => {
  sent.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
  return new Response(JSON.stringify(github.body), { status: github.status });
};

const db = new D1(new URL("../migrations", import.meta.url).pathname);
const brokenDb = { prepare() { throw new Error("synthetic D1 failure"); }, batch() { throw new Error("synthetic D1 failure"); } };
const base = { HEALTH_DB: db, ALLOWED_ORIGINS: ORIGIN, GITHUB_TOKEN: "synthetic", GITHUB_REPO_OWNER: "example-owner", GITHUB_REPO_NAME: "example-repo", INTEL_SALT: "synthetic-salt", ADMIN_TOKEN: ADMIN };
const TABLES = { watchlists: "wallet, item", community_votes: "wallet, protocol_slug", intel_events: "id", intel_daily_aggregates: "date, chain" };

const SITE_WIDE = new Set(Object.keys(SECURITY_HEADERS).map((k) => k.toLowerCase()));

const out = [];
async function hit(name, method, path, { body, env = {}, headers = {}, rows } = {}) {
  sent = [];
  const init = { method, headers: { origin: ORIGIN, ...headers } };
  if (body !== undefined) { init.body = typeof body === "string" ? body : JSON.stringify(body); init.headers["content-type"] = "application/json"; }
  // A fresh limiter store per request, so no case depends on the one before it.
  const res = await worker.fetch(new Request(ORIGIN + path, init), { ...base, DEFI_CACHE: new KV(), ...env }, { waitUntil() {} });
  const rec = { name, request: `${method} ${path}`, status: res.status, headers: Object.fromEntries([...res.headers].filter(([k]) => !SITE_WIDE.has(k)).sort()), body: await res.text() };
  if (sent.length) rec.sent = sent;
  if (rows) rec.rows = (await db.prepare(`SELECT * FROM ${rows} ORDER BY ${TABLES[rows]}`).all()).results;
  out.push(rec);
}

try {
  // Watchlist
  const wl = "/api/watchlist/", item = { item: "aave-v3", kind: "protocol", label: "Aave", alert_threshold: 60 };
  await hit("watchlist: empty list", "GET", wl + W1);
  await hit("watchlist: replace, with clipped and defaulted fields", "PUT", wl + W2 + "/", { body: { items: [item, { item: "0xtoken", kind: "token", label: "L".repeat(130), added_at: 5 }] }, rows: "watchlists" });
  await hit("watchlist: read back, newest first", "GET", wl + W2);
  await hit("watchlist: bad address", "GET", wl + "nope");
  await hit("watchlist: bad address on write", "PUT", wl + "nope", { body: { items: [] } });
  await hit("watchlist: bad address on delete", "DELETE", wl + "nope");
  await hit("watchlist: not JSON", "PUT", wl + W1, { body: "{" });
  await hit("watchlist: no items array", "PUT", wl + W1, { body: {} });
  await hit("watchlist: more than 100 items", "PUT", wl + W1, { body: { items: Array(101).fill(item) } });
  await hit("watchlist: item without a name", "PUT", wl + W1, { body: { items: [{ kind: "token" }] } });
  await hit("watchlist: unknown kind", "PUT", wl + W1, { body: { items: [{ item: "x", kind: "nft" }] } });
  await hit("watchlist: delete", "DELETE", wl + W2, { rows: "watchlists" });
  await hit("watchlist: other method falls through", "POST", wl + W1, { body: {} });
  for (const m of ["GET", "PUT", "DELETE"]) {
    const o = m === "PUT" ? { body: { items: [] } } : {};
    await hit(`watchlist: ${m} without a database`, m, wl + W1, { ...o, env: { HEALTH_DB: undefined } });
    await hit(`watchlist: ${m} database failure`, m, wl + W1, { ...o, env: { HEALTH_DB: brokenDb } });
  }

  // Votes
  const v = "/api/votes/aave-v3";
  await hit("votes: none yet", "GET", v);
  await hit("votes: up, with a trimmed comment", "POST", v, { body: { wallet: W1, vote: 1, comment: "  " + "c".repeat(300) }, rows: "community_votes" });
  await hit("votes: down from a second wallet", "POST", v, { body: { wallet: W2, vote: -1 } });
  await hit("votes: change of mind updates the row", "POST", v, { body: { wallet: W2, vote: "1" }, rows: "community_votes" });
  await hit("votes: with my vote", "GET", v + "/?wallet=" + W1);
  await hit("votes: an invalid wallet is ignored on read", "GET", v + "?wallet=nope");
  const seed = db.prepare("INSERT INTO community_votes (wallet, protocol_slug, vote, comment, created_at, updated_at) VALUES (?, 'quorum', ?, NULL, 1, 1)");
  for (let i = 0; i < 25; i++) await seed.bind("0x" + String(i).padStart(40, "0"), i < 18 ? 1 : -1).run();
  await hit("votes: 25 votes at 72% are verified", "GET", "/api/votes/quorum");
  await hit("votes: retract", "DELETE", v + "?wallet=" + W1);
  for (const [m, o] of [["GET", {}], ["POST", { body: { wallet: W1, vote: 1 } }], ["DELETE", {}]]) {
    await hit(`votes: ${m} bad slug`, m, "/api/votes/Bad_Slug", o);
    await hit(`votes: ${m} without a database`, m, v + "?wallet=" + W1, { ...o, env: { HEALTH_DB: undefined } });
    await hit(`votes: ${m} database failure`, m, v + "?wallet=" + W1, { ...o, env: { HEALTH_DB: brokenDb } });
  }
  await hit("votes: not JSON", "POST", v, { body: "{" });
  await hit("votes: no wallet", "POST", v, { body: { vote: 1 } });
  await hit("votes: vote out of range", "POST", v, { body: { wallet: W1, vote: 2 } });
  await hit("votes: retract without a wallet", "DELETE", v);
  await hit("votes: other method falls through", "PUT", v, { body: {} });

  // Issue reports
  const ri = "/api/report-issue", report = { title: "Bug", body: "ping @octocat", labels: ["bug", "P1"], page: ORIGIN + "/dashboard/?q=1" };
  await hit("report: created", "POST", ri, { body: report, headers: { "user-agent": "Synthetic/1.0" } });
  await hit("report: empty title", "POST", ri, { body: { body: "x" } });
  await hit("report: not JSON", "POST", ri, { body: "{" });
  await hit("report: token not configured", "POST", ri, { body: report, env: { GITHUB_TOKEN: undefined } });
  await hit("report: repository not configured", "POST", ri, { body: report, env: { GITHUB_REPO_NAME: undefined } });
  github = { status: 403, body: { message: "upstream detail" } };
  await hit("report: GitHub refuses", "POST", ri, { body: report });

  // Telemetry
  const ev = "/api/intel/event", event = { eventType: "score_render", hashedWallet: HASH, deFiScore: 700.4, riskProfile: "Moderate", chain: "Base", metadata: { unlimitedApprovals: 3 } };
  const auth = { authorization: "Bearer " + ADMIN };
  await hit("telemetry: event stored under the keyed hash", "POST", ev, { body: event, rows: "intel_events" });
  await hit("telemetry: same wallet again, out-of-range score and unknown profile dropped", "POST", ev, { body: { ...event, deFiScore: 9000, riskProfile: "Reckless", metadata: [1] }, rows: "intel_events" });
  await hit("telemetry: second chain, oversized metadata dropped", "POST", ev, { body: { eventType: "approvals_scan", hashedWallet: HASH.toUpperCase(), riskProfile: "Aggressive", metadata: { x: "y".repeat(2100) } }, rows: "intel_daily_aggregates" });
  await hit("telemetry: unknown event", "POST", ev, { body: { ...event, eventType: "click" } });
  await hit("telemetry: not a hash", "POST", ev, { body: { ...event, hashedWallet: "abc" } });
  await hit("telemetry: not JSON", "POST", ev, { body: "{" });
  await hit("telemetry: no salt", "POST", ev, { body: event, env: { INTEL_SALT: undefined } });
  await hit("telemetry: no database", "POST", ev, { body: event, env: { HEALTH_DB: undefined } });
  await hit("telemetry: database failure", "POST", ev, { body: event, env: { HEALTH_DB: brokenDb } });
  for (const p of ["/api/intel/summary", "/api/intel/export"]) {
    await hit(`${p}: with the token`, "GET", p, { headers: auth });
    await hit(`${p}: one day`, "GET", p + "?days=1", { headers: auth });
    await hit(`${p}: window clamped`, "GET", p + "?days=9999", { headers: auth });
    await hit(`${p}: no token`, "GET", p);
    await hit(`${p}: wrong token, same length`, "GET", p, { headers: { authorization: "Bearer " + "x".repeat(ADMIN.length) } });
    await hit(`${p}: wrong length`, "GET", p, { headers: { authorization: "Bearer x" } });
    await hit(`${p}: token not configured`, "GET", p, { headers: auth, env: { ADMIN_TOKEN: undefined } });
    await hit(`${p}: no database`, "GET", p, { headers: auth, env: { HEALTH_DB: undefined } });
    await hit(`${p}: other method`, "POST", p, { headers: auth, body: {} });
  }
} finally {
  globalThis.Date = RealDate; globalThis.fetch = realFetch; crypto.randomUUID = realUuid; console.warn = realWarn; console.error = realError;
}

const text = "[\n" + out.map((r) => JSON.stringify(r)).join(",\n") + "\n]\n";
if (process.argv.includes("--record")) {
  fs.writeFileSync(FIXTURE, text);
  console.log(`recorded ${out.length} answers`);
  process.exit(0);
}
const golden = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + String(detail).slice(0, 600))); };
check("the fixture has one answer per request, in order", golden.map((g) => g.name).join("|") === out.map((r) => r.name).join("|"), `${golden.length} recorded, ${out.length} sent`);
out.forEach((r, i) => check(r.name, JSON.stringify(r) === JSON.stringify(golden[i]), `now ${JSON.stringify(r)}\nrecorded ${JSON.stringify(golden[i])}`));
console.log(`${out.length + 1 - failed}/${out.length + 1} passed`);
if (failed) process.exit(1);
