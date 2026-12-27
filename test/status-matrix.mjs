// #124 — data status carried through cache, API, exposure index, badge and
// alerts, tested against six recorded feed conditions (protocol surface).
//
// Boots the real worker; only DeFiLlama, Etherscan and the protocol catalog
// are stubbed. The KV honours expirationTtl against a controllable clock (the
// shared test/d1.mjs KV ignores TTL, #82), and Date.now follows the same clock
// so "stale" ages are deterministic.
//
// Rows: 1 verified empty · 2 timeout · 3 malformed · 4 stale · 5 partial ·
//       6 conflicting. Each row asserts the status at every point it reaches.
import fs from "node:fs";
import vm from "node:vm";
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import { reconcile, isLabelledEntry, findVocabularyViolations } from "../worker/lib/data-status.js";
import { evaluateRule } from "../worker/lib/alerts.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 500)));
}

// ---- clock, TTL-aware KV -----------------------------------------------------------
let clock = Date.parse("2026-12-09T12:00:00Z");
const realNow = Date.now;
Date.now = () => clock;
class TtlKV {
  constructor() { this.m = new Map(); }
  async get(k, type) {
    const e = this.m.get(k);
    if (!e) return null;
    if (e.exp != null && clock >= e.exp) { this.m.delete(k); return null; }
    return type === "json" ? JSON.parse(e.v) : e.v;
  }
  async put(k, v, opts = {}) { this.m.set(k, { v: String(v), exp: opts.expirationTtl ? clock + opts.expirationTtl * 1000 : null }); }
  async delete(k) { this.m.delete(k); }
  async list() { return { keys: [...this.m.keys()].map((name) => ({ name })) }; }
}

// ---- recorded feeds ------------------------------------------------------------------
const DAY = 86400;
const sec = () => Math.floor(clock / 1000);
const hist = (vals) => vals.map((v, i) => ({ date: sec() - (vals.length - 1 - i) * DAY, totalLiquidityUSD: v }));
const contractOf = (n) => "0x" + n.toString(16).padStart(40, "0");
const HEALTHY = (name, n) => ({
  name, category: "Lending", address: "ethereum:" + contractOf(n), audits: "2", mcap: 750_000_000,
  currentChainTvls: { Ethereum: 1_500_000_000 }, tvl: hist([1.4e9, 1.4e9, 1.42e9, 1.43e9, 1.45e9, 1.46e9, 1.48e9, 1.5e9]),
});
const FEEDS = {
  "m-empty":     { n: 0xe1, body: () => ({ name: "Fixture Empty", audits: "0", address: "ethereum:" + contractOf(0xe1),
                   currentChainTvls: { Ethereum: 0 }, tvl: hist([0, 0, 0, 0, 0, 0, 0, 0]) }) },
  "m-timeout":   { n: 0xe2, throws: true },
  "m-malformed": { n: 0xe3, raw: "null" },
  "m-stale":     { n: 0xe4, body: () => HEALTHY("Fixture Stale", 0xe4) },
  "m-partial":   { n: 0xe5, body: () => { const b = HEALTHY("Fixture Partial", 0xe5); delete b.audits; return b; } },
  "m-unlabelled":{ n: 0xe6, body: () => HEALTHY("Fixture Relabel", 0xe6) },
  "m-race":      { n: 0xe7, body: () => HEALTHY("Fixture Race", 0xe7) },
  // S02-16: DeFiLlama knows the protocol only by name (no address, TVL or audits).
  "m-nameonly":  { n: 0xe8, body: () => ({ name: "Fixture Name Only" }) },
};
// S02-028: hold the first source-code read of one contract until released, so two
// refreshes of the same protocol can finish out of order.
let raceGate = null;
const down = new Set();
const WALLET_FOR = {};
Object.keys(FEEDS).forEach((slug, i) => { WALLET_FOR[slug] = "0x" + (0xaa00 + i).toString(16).padStart(40, "0"); });

globalThis.fetch = async (input) => {
  const u = String(input?.url || input);
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (u === "https://catalog.test/protocols.json") {
    return J({ protocols: Object.entries(FEEDS).map(([slug, f]) => ({ slug, name: slug, category: "Lending",
      contracts: [{ chain_id: 1, address: contractOf(f.n), label: "main" }] })) });
  }
  if (u.startsWith("https://api.llama.fi/protocol/")) {
    const slug = decodeURIComponent(u.split("/protocol/")[1]);
    const f = FEEDS[slug];
    if (!f) return J({ message: "Protocol not found" }, 404);
    if (f.throws || down.has(slug)) {
      if (down.has(slug)) return J({ error: "down" }, 503);
      throw new Error("The operation was aborted due to timeout");
    }
    if (f.raw != null) return new Response(f.raw, { status: 200, headers: { "content-type": "application/json" } });
    return J(f.body());
  }
  if (u.startsWith("https://api.etherscan.io/v2/api")) {
    const q = new URL(u).searchParams;
    const action = q.get("action"), addr = (q.get("address") || "").toLowerCase();
    if (chainsDown.has(q.get("chainid"))) return J({ error: "down" }, 503);
    const slug = Object.keys(WALLET_FOR).find((s) => WALLET_FOR[s] === addr);
    if (slug) {   // the exposure scan of a wallet: one tx to its protocol's contract, on Ethereum only
      if (action === "txlist" && q.get("chainid") === "1") {
        const tx = { to: contractOf(FEEDS[slug].n), timeStamp: String(sec() - 3600) };
        return J({ status: "1", message: "OK", result: [tx, ...Array.from({ length: olderTxs }, () => ({ to: "0x" + "9".repeat(40), timeStamp: String(sec() - 7200) }))] });
      }
      return J({ status: "0", message: "No transactions found", result: [] });
    }
    if (action === "txlist") return J({ status: "1", message: "OK", result: [{ timeStamp: String(sec() - 1000 * DAY) }] });
    if (action === "getsourcecode" && raceGate && addr === contractOf(0xe7)) { const g = raceGate; raceGate = null; await g.promise; }
    if (action === "getsourcecode") return J({ status: "1", message: "OK", result: [{ SourceCode: "contract X {}", Proxy: "0", ContractName: "X" }] });
    return J({ status: "0", message: "No records found", result: [] });
  }
  return J({});
};

let olderTxs = 0;               // more transactions behind the one to the protocol
const chainsDown = new Set();   // Etherscan chain ids answering 503
const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new TtlKV(), ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: "https://defiscoring.com", SESSION_HMAC_KEY: "k", PROTOCOL_CATALOG_URL: "https://catalog.test/protocols.json" };
let ip = 0;
const ctx = { waitUntil() {}, passThroughOnException() {} };
async function call(req) {
  req.headers.set("CF-Connecting-IP", "203.0.113." + (++ip % 250));
  const res = await worker.fetch(req, env, ctx);
  let body = null; try { body = await res.json(); } catch {}
  return { status: res.status, body };
}
const api = (slug) => call(new Request("https://defiscoring.com/api/score/" + slug));
async function exposure(slug) {
  await env.DEFI_CACHE.delete("exposure:v3:" + WALLET_FOR[slug]);
  const r = await call(new Request("https://defiscoring.com/api/exposure", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ wallet: WALLET_FOR[slug] }) }));
  return { ...r, row: r.body && r.body.exposures ? r.body.exposures.find((e) => e.slug === slug) : null };
}
const cacheEntry = async (slug) => env.DEFI_CACHE.get("score:v2:" + slug, "json");

// ---- badge (assets/js/risk-badge.js under vm) -------------------------------------------
const BADGE = fs.readFileSync(new URL("../assets/js/risk-badge.js", import.meta.url), "utf8");
async function badge(apiResult) {
  const el = { attrs: { "data-protocol": "x" }, className: "", innerHTML: "", title: "",
    getAttribute(k) { return this.attrs[k]; }, setAttribute(k, v) { this.attrs[k] = v; }, hasAttribute() { return true; } };
  const document = { readyState: "complete", head: { appendChild() {} }, body: {},
    createElement() { return {}; }, getElementById() { return null; }, querySelectorAll() { return [el]; } };
  const sandbox = { document, fetch: async () => ({ status: apiResult.status, json: async () => apiResult.body }) };
  sandbox.window = sandbox;
  vm.runInNewContext(BADGE, sandbox);
  await new Promise((r) => setTimeout(r, 5));
  return { text: el.innerHTML.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim(), cls: el.className,
    aria: el.attrs["aria-label"] || "", state: el.attrs["data-status"] };
}
const NUM_RE = /\b\d{1,3}\b/;

// ===== Row 1 · verified empty: the source affirms zero TVL =====================================
{
  const a = await api("m-empty");
  const e = await exposure("m-empty");
  const c = await cacheEntry("m-empty");
  const b = await badge(a);
  check("1 verified empty · API: TVL is observed_zero, not unavailable", a.body.inputs.tvl_usd.status === "observed_zero" &&
    a.body.status !== "unavailable", { status: a.body.status, tvl: a.body.inputs.tvl_usd });
  check("1 verified empty · cache entry is labelled and matches the API status", isLabelledEntry(c) && c.status === a.body.status, c && c.status);
  check("1 verified empty · exposure row carries the same status and reason", e.row && e.row.status === a.body.status &&
    (e.row.reason || null) === (a.body.reason || null), e.row);
  check("1 verified empty · badge state matches, never 'Unavailable'", b.state === a.body.status && !/Unavailable/.test(b.text), b);
}
// ===== Row 2 · timeout =========================================================================
{
  const a = await api("m-timeout");
  const e = await exposure("m-timeout");
  const b = await badge(a);
  check("2 timeout · API: 502 unavailable, upstream_unreachable, no score", a.status === 502 && a.body.status === "unavailable" &&
    a.body.reason === "upstream_unreachable" && a.body.score === null, a.body);
  check("2 timeout · nothing cached as a value", (await cacheEntry("m-timeout")) === null &&
    (await env.DEFI_CACHE.get("score:lastgood:v2:m-timeout")) === null);
  check("2 timeout · exposure row: not scored, status unavailable with reason, no band", e.row && e.row.score === null &&
    e.row.band === null && e.row.status === "unavailable" && e.row.reason === "upstream_unreachable" && !e.row.high_risk, e.row);
  check("2 timeout · badge 'Unavailable' with reason in aria-label, no number", /^Unavailable$/.test(b.text) &&
    b.state === "unavailable" && /upstream_unreachable/.test(b.aria) && !NUM_RE.test(b.text), b);
}
// ===== Row 3 · malformed =======================================================================
{
  const a = await api("m-malformed");
  const e = await exposure("m-malformed");
  const b = await badge(a);
  check("3 malformed · API: unavailable with an upstream_* reason", a.status === 502 && a.body.status === "unavailable" &&
    /^upstream_/.test(a.body.reason), a.body);
  check("3 malformed · exposure row unavailable, not a zero or a band", e.row && e.row.status === "unavailable" &&
    e.row.score === null && e.row.band === null, e.row);
  check("3 malformed · badge 'Unavailable'", b.state === "unavailable" && !NUM_RE.test(b.text), b);
}
// ===== Row 4 · stale: last good older than the cache budget =====================================
{
  const first = await api("m-stale");
  check("4 stale · first read observed and stored as last-good", first.body.status === "observed" &&
    isLabelledEntry(await env.DEFI_CACHE.get("score:lastgood:v2:m-stale", "json")), first.body.status);
  down.add("m-stale");
  clock += 7 * 3600 * 1000;   // past the 6h score cache, inside the 7-day stale budget
  const a = await api("m-stale");
  const e = await exposure("m-stale");
  const b = await badge(a);
  check("4 stale · API: status stale, last score, age 7h, failure reason, original as_of", a.status === 200 &&
    a.body.status === "stale" && typeof a.body.score === "number" && a.body.age_seconds === 7 * 3600 &&
    a.body.reason === "upstream_http_503" && a.body.as_of === first.body.as_of, a.body);
  check("4 stale · exposure row keeps the number with status stale and its age", e.row && e.row.status === "stale" &&
    e.row.score === a.body.score && e.row.age_seconds === 7 * 3600, e.row);
  check("4 stale · exposure row names the source and as_of of the stale score (#119: observed/stale carry both)",
    e.row && !!e.row.source && e.row.source === a.body.source && e.row.as_of === a.body.as_of, e.row);
  check("4 stale · badge says 'Stale · 7h' and the aria-label gives as_of and the failure", /Stale · 7h/.test(b.text) &&
    b.state === "stale" && /as of 2026-12-09T12:00:00.000Z/.test(b.aria) && /upstream_http_503/.test(b.aria), b);
  check("4 stale · the badge names the original source of the score it still shows (S02-23)",
    !!a.body.source && b.aria.includes("last observed score from " + a.body.source + ", 7h old"), { source: a.body.source, aria: b.aria });
  // S02-069: repeated failures never refresh the last-good observation time,
  // so the withhold deadline stays anchored to the original as_of.
  const t0 = Date.parse(first.body.as_of);
  const storedBefore = await env.DEFI_CACHE.get("score:lastgood:v2:m-stale");
  const ages = [];
  for (const d of [1, 2]) {
    clock = t0 + d * DAY * 1000 + 7 * 3600 * 1000;
    const r = await api("m-stale");
    ages.push(r.body.status === "stale" && r.body.as_of === first.body.as_of ? r.body.age_seconds : null);
  }
  check("4 stale · repeated failures (day 1, day 2) replay the original as_of and the age keeps growing (S02-069)",
    ages[0] === DAY + 7 * 3600 && ages[1] === 2 * DAY + 7 * 3600, ages);
  check("4 stale · repeated failures leave the stored last-good byte-identical (S02-069)",
    (await env.DEFI_CACHE.get("score:lastgood:v2:m-stale")) === storedBefore);
  clock = t0 + 3 * DAY * 1000 - 1000;   // one second inside the 3-day budget (S02-N27)
  const edge = await api("m-stale");
  check("4 stale · one second inside the budget it is still served as stale with the original as_of (S02-N27)",
    edge.status === 200 && edge.body.status === "stale" && edge.body.as_of === first.body.as_of &&
    edge.body.age_seconds === 3 * DAY - 1, edge.body);
  clock = t0 + 3 * DAY * 1000 + 1000;   // one second past the 3-day budget from the ORIGINAL as_of
  const due = await api("m-stale");
  check("4 stale · withheld one second past the budget from the original as_of; failures did not extend it (S02-069)",
    due.status === 502 && due.body.status === "unavailable" && due.body.score === null, due.body);
  clock += 8 * DAY * 1000;    // beyond the budget
  const gone = await api("m-stale");
  check("4 stale · beyond the stale budget: unavailable, no score", gone.status === 502 && gone.body.status === "unavailable" &&
    gone.body.score === null, gone.body);
  down.delete("m-stale");
  clock += 301 * 1000; // #551: recovery follows the brief unavailable-cache TTL.
  // S02-N22: a valid later observation moves stale back to fresh. It is dated now, the last-good copy
  // advances to it, and the next outage replays this newer observation, not the original one.
  const lgBefore = await env.DEFI_CACHE.get("score:lastgood:v2:m-stale", "json");
  const back = await api("m-stale");
  const lgAfter = await env.DEFI_CACHE.get("score:lastgood:v2:m-stale", "json");
  check("4 stale → fresh · a valid later read is observed, dated now, with no stale age or failure reason (S02-N22)",
    back.status === 200 && back.body.status === "observed" && back.body.as_of === new Date(clock).toISOString() &&
    back.body.age_seconds == null && !/upstream_/.test(back.body.reason || ""), back.body);
  check("4 stale → fresh · the expired last-good copy was gone (not kept past its budget); the new one is dated by the new read",
    lgBefore === null && lgAfter && lgAfter.as_of === back.body.as_of && Date.parse(lgAfter.as_of) > Date.parse(first.body.as_of),
    { before: lgBefore && lgBefore.as_of, after: lgAfter && lgAfter.as_of });
  down.add("m-stale");
  clock += 7 * 3600 * 1000;
  const again = await api("m-stale");
  check("4 stale → fresh · the next outage replays the newer observation, aged from it (7h), not from the first",
    again.body.status === "stale" && again.body.as_of === back.body.as_of && again.body.age_seconds === 7 * 3600, again.body);
  down.delete("m-stale");
}
// ===== Row 5 · partial: some inputs missing ==================================================
{
  const a = await api("m-partial");
  const e = await exposure("m-partial");
  const b = await badge(a);
  check("5 partial · API: partial with coverage < 1 and a score", a.body.status === "partial" && a.body.coverage < 1 &&
    typeof a.body.score === "number", { s: a.body.status, c: a.body.coverage });
  check("5 partial · cache entry labelled partial", (await cacheEntry("m-partial")).status === "partial");
  check("5 partial · exposure row partial with coverage", e.row && e.row.status === "partial" && e.row.coverage === a.body.coverage, e.row);
  check("5 partial · badge state partial, tooltip says partial data", b.state === "partial" && /partial data/.test(b.aria), b);
}
// ===== Row 6 · conflicting: two sources disagree beyond tolerance ================================
{
  const obs = [{ value: 1.0e9, source: "a", as_of: "2026-12-09" }, { value: 1.3e9, source: "b", as_of: "2026-12-08" }];
  const r = reconcile(obs, { tolerance: 0.05 });
  check("6 conflicting · beyond tolerance: conflicting, value null (abstain), no source wins", r.status === "conflicting" &&
    r.value === null && r.reason === "sources_disagree" && r.sources.join() === "a,b", r);
  check("6 conflicting · each source's reading is kept, labelled, in observations (S02-015, #416 ruling)",
    r.observations.length === 2 && r.observations[0].value === 1.0e9 && r.observations[0].source === "a" &&
    r.observations[1].value === 1.3e9 && r.observations[1].as_of === "2026-12-08", r.observations);
  const ok = reconcile([{ value: 1.0e9, source: "a" }, { value: 1.02e9, source: "b" }], { tolerance: 0.05 });
  check("6 conflicting · within tolerance: observed, median", ok.status === "observed" && ok.value === 1.01e9, ok);
  let threw = false;
  try { reconcile(obs, {}); } catch { threw = true; }
  check("6 conflicting · the tolerance is never defaulted (set after baseline measurement)", threw);
  const b = await badge({ status: 200, body: { success: true, status: "conflicting", score: null, reason: "sources_disagree" } });
  check("6 conflicting · badge 'Sources disagree', no number or band", /Sources disagree/.test(b.text) &&
    b.state === "conflicting" && !NUM_RE.test(b.text) && !/--(green|yellow|red)/.test(b.cls), b);
}

// ===== Readers treat unlabelled entries as unavailable ===========================================
{
  await env.DEFI_CACHE.put("score:v2:m-unlabelled", JSON.stringify({ success: true, score: 99, band: "green" }));
  const a = await api("m-unlabelled");
  check("an unlabelled cache entry is not replayed as a value (recomputed)", a.body.cached === false &&
    a.body.status === "observed" && a.body.as_of && a.body.source, a.body);
  await env.DEFI_CACHE.put("score:lastgood:v2:m-unlabelled", JSON.stringify({ success: true, score: 99, band: "green" }));
  await env.DEFI_CACHE.delete("score:v2:m-unlabelled");
  down.add("m-unlabelled");
  const s = await api("m-unlabelled");
  check("an unlabelled last-good entry is never served as stale", s.status === 502 && s.body.status === "unavailable", s.body);
  down.delete("m-unlabelled");
}
// ===== Badge: not found, missing band ===================================================
{
  const nf = await badge(await api("not-a-protocol"));
  check("badge: not found is its own state", /Not found/.test(nf.text) && nf.state === "not_found", nf);
  const nb = await badge({ status: 200, body: { success: true, status: "observed", score: 71, band: null, pillars: {} } });
  check("badge: a missing band is a neutral 'Score', never 'Medium'", /Score 71/.test(nb.text) && !/Medium/.test(nb.text) &&
    /--unbanded/.test(nb.cls), nb);
}
// ===== Name-only protocol through the legacy consumers (S02-16) =================================
{
  const a = await api("m-nameonly");
  check("name-only · /api/score withholds: 200, score and band null, status insufficient, with a reason",
    a.status === 200 && a.body.score === null && a.body.band === null && a.body.status === "insufficient" && !!a.body.reason, a.body);
  const e = await exposure("m-nameonly");
  check("name-only · exposure row is unscored: score and band null, status insufficient, reason kept, not high-risk",
    e.row && e.row.score === null && e.row.band === null && e.row.status === "insufficient" && e.row.reason === a.body.reason &&
    e.row.high_risk === false, e.row);
  check("name-only · exposure summary counts it as unscored and by its status, never as high risk",
    e.body.summary.unscored >= 1 && e.body.summary.by_status.insufficient >= 1 && e.body.summary.high_risk === 0, e.body.summary);
  const b = await badge(a);
  check("name-only · the badge shows no number and no band colour", !/\b\d{1,3}\b/.test(b.text) && !/--(green|amber|red)\b/.test(b.cls) && /Not scored/.test(b.text), b);
}

// ===== Exposure scan with chains down, and the scanner page (#124) =================================
const SCANNER = fs.readFileSync(new URL("../assets/js/risk-scanner.js", import.meta.url), "utf8");
/** What the scanner page shows for one /api/exposure answer: verdict kind and text, and the rows' text. */
async function scanner(body) {
  const els = {};
  let wallet;
  const el = () => ({ className: "", innerHTML: "", textContent: "", hidden: true, kids: [], appendChild(k) { this.kids.push(k); }, addEventListener() {}, setAttribute() {}, focus() {} });
  const document = { readyState: "complete", head: el(), createElement: el, getElementById: (id) => (els[id] ??= el()), addEventListener() {} };
  const sandbox = { document, fetch: async () => ({ status: 200, json: async () => body }), DEFI_RISK_WORKER_URL: "", setInterval() {}, console, DefiWallet: { onPageWallet: (f) => { wallet = f; } } };
  sandbox.window = sandbox;
  vm.runInNewContext(SCANNER, sandbox);
  wallet({ status: "wallet", wallet: "0x" + "1".repeat(40), signedIn: true });
  await new Promise((r) => setTimeout(r, 5));
  const text = (x) => x.innerHTML.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return { kind: (els["defi-scanner-verdict"].className.match(/verdict--(\w+)/) || [])[1], text: text(els["defi-scanner-verdict"]), rows: els["defi-scanner-rows"]?.kids.map(text) || [] };
}
{
  const NEVER = /safety verified|\ball\b/i;
  const ok = await exposure("m-stale");
  check("scan complete · status observed with as_of, source and coverage 1", ok.body.status === "observed" && ok.body.coverage === 1 && !!ok.body.as_of && ok.body.source === "etherscan", ok.body);
  olderTxs = 98;
  check("99 transactions · the whole history was read: still observed", (await exposure("m-stale")).body.status === "observed", null);
  olderTxs = 99;
  const lim = await exposure("m-stale"), limUi = await scanner(lim.body);
  check("100 transactions · older ones may exist: status partial with the chain named, never observed", lim.body.status === "partial" && lim.body.reason === "history_limit_reached" &&
    lim.body.summary.limited_chains.join() === "1" && lim.body.summary.history_limit === 100 && lim.body.coverage < 1 && !!lim.row, lim.body);
  check("100 transactions · the page says older ones were not checked and never says all", /On Ethereum we checked only the latest 100/.test(limUi.text) && limUi.kind !== "safe" && !NEVER.test(limUi.text), limUi);
  chainsDown.add("137");
  const both = await exposure("m-stale"), bothUi = await scanner(both.body);
  check("100 transactions and one chain down · the failed chain is the reason, both are said", both.body.reason === "chain_scan_incomplete" && /Polygon could not be read/.test(bothUi.text) && /latest 100/.test(bothUi.text), [both.body, bothUi]);
  chainsDown.clear(); olderTxs = 0;
  chainsDown.add("137");
  const part = await exposure("m-stale"), partUi = await scanner(part.body);
  check("one chain down · status partial, coverage 2/3, reason stated, the found row kept", part.body.status === "partial" && part.body.reason === "chain_scan_incomplete" &&
    Math.abs(part.body.coverage - 2 / 3) < 1e-9 && !!part.row, part.body);
  check("one chain down · the page names the chain and never says all or verified", /Polygon could not be read/.test(partUi.text) && partUi.kind !== "safe" && !NEVER.test(partUi.text), partUi);
  chainsDown.add("1").add("42161");
  const down3 = await exposure("m-stale"), downUi = await scanner(down3.body);
  check("every chain down · status unavailable, no as_of, coverage 0", down3.body.status === "unavailable" && down3.body.reason === "chain_scan_failed" && down3.body.as_of === null && down3.body.coverage === 0, down3.body);
  check("every chain down · the page says nothing was checked, not 'no interactions'", /nothing was checked/.test(downUi.text) && !/No interactions/.test(downUi.text), downUi);
  chainsDown.clear();
  const again = await call(new Request("https://defiscoring.com/api/exposure", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ wallet: WALLET_FOR["m-stale"] }) }));
  check("chains back · the failed scan was not cached: the next scan is complete", again.body.status === "observed" && again.body.cached === false && again.body.exposures.length === 1, again.body);
  const un = await exposure("m-timeout"), unUi = await scanner(un.body);
  check("only protocol unscored · the page is not a safe verdict and the row says why", unUi.kind === "info" && /could not score it/.test(unUi.text) && !NEVER.test(unUi.text) && /Not scored Data unavailable/.test(unUi.rows[0]), unUi);
  const row = (score) => ({ slug: "x", name: "X", chain_id: 1, score, band: score == null ? null : score < 60 ? "yellow" : "green", high_risk: score != null && score < 60, status: score == null ? "insufficient" : "observed", reason: score == null ? "coverage_below_minimum" : null });
  const page = (rows) => scanner({ success: true, status: "observed", exposures: rows, summary: { chain_errors: null } });
  const safe = await page([row(80), row(70)]), mixed = await page([row(80), row(null)]), warn = await page([row(40), row(null)]), none = await page([]);
  check("every row scored 60 or above, every chain read · the safe verdict", safe.kind === "safe" && /^All 2 /.test(safe.text), safe);
  const named = await page([row(80), row(50)]);
  check("a scored row names its band by colour word, and says of what", /80 \/ 100 ?Green band$/.test(named.rows[0]) && /50 \/ 100 ?Yellow band/.test(named.rows[1]), named.rows);
  check("one scored, one not · no safe verdict; the unscored count is stated", mixed.kind === "info" && /1 of 2 could not be scored/.test(mixed.text) && /Too little data to score/.test(mixed.rows[1]), mixed);
  check("one below 60, one unscored · a warning that also states the unscored count", warn.kind === "warn" && /1 of 2 could not be scored/.test(warn.text), warn);
  check("every chain read, nothing found · the page says no interactions and names the chains", none.kind === "info" && /^No interactions .* Ethereum, Polygon and Arbitrum\./.test(none.text), none);
}

// ===== Vocabulary on every payload ==================================================
{
  const payloads = [];
  for (const slug of Object.keys(FEEDS)) { payloads.push((await api(slug)).body, (await exposure(slug)).body); }
  const bad = payloads.flatMap((p) => findVocabularyViolations(p));
  check("every API and exposure payload uses only vocabulary words", bad.length === 0, bad.slice(0, 3));
}

// ===== Alerts: a move to or from unavailable never fires ========================================
function run(kind, params, states) {
  let last = null; const fired = [];
  for (const st of states) {
    const res = evaluateRule({ kind, params, last_value: last }, st);
    last = JSON.stringify(res.snapshot || null);
    fired.push(res.fire ? res.snapshot : null);
  }
  return fired;
}
const hf = (v) => ({ health: v == null ? null : { healthFactor: v }, prices: {} });
const px = (v) => ({ prices: v == null ? {} : { "ethereum:0xtok": v } });
const sc = (v) => ({ score: v == null ? null : { value: v } });
{
  const a = run("health_factor", { threshold: 1.5, direction: "below" }, [hf(1.2), hf(null), hf(1.2)]);
  check("alerts · health_factor: breach → unavailable → same breach fires once, not again on recovery",
    a.filter(Boolean).length === 1 && a[0] && !a[2], a);
  const b = run("price", { chain: "ethereum", token: "0xtok", threshold: 100, direction: "below" }, [px(90), px(null), px(90)]);
  check("alerts · price: below → missing → below fires once", b.filter(Boolean).length === 1 && b[0], b);
  const c = run("price", { chain: "ethereum", token: "0xtok", threshold: 100, direction: "below" }, [px(120), px(null), px(90)]);
  check("alerts · price: a real crossing after an outage fires, carrying the observed price (never 0)",
    !c[0] && !c[1] && c[2] && c[2].price === 90, c);
  const d = run("score_change", { delta: 50, direction: "down" }, [sc(700), sc(null), sc(600)]);
  check("alerts · score_change: recovery compares against the last observed score (700 → 600 fires)",
    d.filter(Boolean).length === 1 && d[2] && d[2].previous === 700 && d[2].delta === -100, d);
  const e = run("score_change", { delta: 50, direction: "down" }, [sc(700), sc(null), sc(null), sc(700)]);
  check("alerts · score_change: withheld ticks never fire and recovery to the same score is silent", e.every((x) => !x), e);
  const f = run("liquidation_risk", { threshold: 1.1 }, [hf(null), hf(null)]);
  check("alerts · liquidation_risk: an unavailable health factor never fires", f.every((x) => !x), f);
  const g = evaluateRule({ kind: "price", params: { chain: "ethereum", token: "0xtok", threshold: 100, direction: "below" },
    last_value: JSON.stringify({ price: 90 }) }, px(null));
  check("alerts · a not-ready tick keeps the last observed snapshot (held)", g.held === true && g.snapshot.price === 90 && !g.fire, g);
  // The Alerts page shows `threshold ?? lt ?? 1.5` and `delta ?? drop ?? 50`: a rule fires at what is shown.
  const at = (params, v) => evaluateRule({ kind: "health_factor", params }, hf(v)).fire;
  check("alerts · health_factor: a rule stored as { lt: 1.3 } fires below 1.3, not below the default 1.5",
    !at({ lt: 1.3 }, 1.4) && at({ lt: 1.3 }, 1.29) && at({ threshold: 1.2, lt: 1.4 }, 1.19) && !at({ threshold: 1.2, lt: 1.4 }, 1.3), [1.4, 1.29].map((v) => at({ lt: 1.3 }, v)));
  check("alerts · health_factor: a setting without a value counts as left out", at({ threshold: null }, 1.4) && !at({ threshold: null }, 1.6), at({ threshold: null }, 1.4));
  const drop = (params, to) => run("score_change", params, [sc(700), sc(to)])[1];
  check("alerts · score_change: a rule stored as { drop: 30 } fires on a fall of 30, not on a rise and not only at 50",
    drop({ drop: 30 }, 665) && !drop({ drop: 30 }, 680) && !drop({ drop: 30 }, 740) && drop({ delta: 60, drop: 30 }, 640) && !drop({ delta: 60, drop: 30 }, 665), [665, 680, 740].map((v) => drop({ drop: 30 }, v)));
}

// ===== Overlapping refreshes, cache-hit labels, stale model version (S02-028/024/086) ===========
{
  // The exposure rows above already scored every catalogued protocol: start m-race cold.
  for (const k of [...env.DEFI_CACHE.m.keys()]) if (/m-race|0{38}e7/.test(k)) env.DEFI_CACHE.m.delete(k);
  let release; raceGate = { promise: new Promise((r) => { release = r; }) };
  const tA = clock;
  const slow = api("m-race");                       // reads DeFiLlama at tA, then waits on Etherscan
  await new Promise((r) => setTimeout(r, 20));
  clock += 60e3;                                    // a second refresh one minute later finishes first
  const fast = await api("m-race");
  release();
  const late = await slow;
  const lg = await env.DEFI_CACHE.get("score:lastgood:v2:m-race", "json");
  const sc = await cacheEntry("m-race");
  check("overlap · the slow refresh is dated when its feed answered, not when it finished",
    late.body.as_of === new Date(tA).toISOString() && fast.body.as_of === new Date(tA + 60e3).toISOString(), { late: late.body.as_of, fast: fast.body.as_of });
  check("overlap · the older observation does not replace the newer last-good copy or score cache",
    lg.as_of === fast.body.as_of && sc.as_of === fast.body.as_of, { lg: lg.as_of, sc: sc.as_of });
  const hit = await api("m-race");
  check("cache hit · keeps the original source and as_of (S02-024)",
    hit.body.cached === true && hit.body.as_of === fast.body.as_of && hit.body.source === fast.body.source, hit.body);
  clock += 7 * 3600e3; down.add("m-race");
  const st = await api("m-race");
  // The handler's payload takes no `model` key; the route adds the registered legacy
  // descriptor at serve time (#180, worker/lib/legacy-additive.js), so "the original
  // model" is the same descriptor on both answers, plus what the payload states: the
  // methodology text and the minimum coverage. The replay must keep all of them.
  check("stale · the replay carries the original methodology, minimum coverage, as_of and the same registered model (S02-086)",
    st.body.status === "stale" && JSON.stringify(st.body.model) === JSON.stringify(fast.body.model) &&
    st.body.model?.family_id === "protocol-safety" && st.body.model?.version === "legacy-2026" &&
    typeof st.body.methodology === "string" && st.body.methodology === fast.body.methodology &&
    typeof st.body.min_coverage === "number" && st.body.min_coverage === fast.body.min_coverage &&
    st.body.as_of === fast.body.as_of,
    { model: st.body.model, methodology: st.body.methodology, min_coverage: st.body.min_coverage, as_of: st.body.as_of });
  down.delete("m-race");
}

// ===== A late valid response after an unavailable one (S02-21) ===================================
{
  for (const k of [...env.DEFI_CACHE.m.keys()]) if (/m-race|0{38}e7/.test(k)) env.DEFI_CACHE.m.delete(k);
  let release; raceGate = { promise: new Promise((r) => { release = r; }) };
  const tA = clock;
  const slow = api("m-race");                       // the feed answers at tA; Etherscan is held
  await new Promise((r) => setTimeout(r, 20));
  clock += 60e3; down.add("m-race");                // one minute later the feed is down
  const tB = clock;
  const outage = await api("m-race");
  release();
  const late = await slow;                          // the slow refresh finishes after the outage report
  check("late valid · the read during the outage is unavailable with no number (nothing older to serve)",
    outage.status === 502 && outage.body.status === "unavailable" && outage.body.score === null, outage.body);
  check("late valid · the late answer is observed and dated tA, before the outage report at tB, not its finish time",
    late.body.status === "observed" && late.body.as_of === new Date(tA).toISOString() && Date.parse(late.body.as_of) < tB, late.body.as_of);
  const lg = await env.DEFI_CACHE.get("score:lastgood:v2:m-race", "json");
  const sc = await cacheEntry("m-race");
  check("late valid · the stored score and last-good copy are dated tA", lg && sc && lg.as_of === late.body.as_of && sc.as_of === late.body.as_of,
    { lg: lg && lg.as_of, sc: sc && sc.as_of });
  const hit = await api("m-race");
  check("late valid · a read while the feed is still down is a labelled cache hit dated tA, never 'now'",
    hit.body.cached === true && hit.body.as_of === late.body.as_of, hit.body);
  clock = tA + 7 * 3600e3;
  const st = await api("m-race");
  check("late valid · past the score cache, the stale replay's age is measured from tA (exactly 7h)",
    st.body.status === "stale" && st.body.as_of === late.body.as_of && st.body.age_seconds === 7 * 3600, { as_of: st.body.as_of, age: st.body.age_seconds });
  down.delete("m-race");
}

Date.now = realNow;
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
