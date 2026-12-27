// Risk R1 (#760): a filtered or interrupted wallet scan must not replace the
// latest complete scan. It must leave the default badge, the latest complete
// history and the rescore scheduler's watermark unchanged, and it carries its
// own scope and time. Runs the real Worker on the D1 shim with every provider
// mocked (harness copied from test/legacy-health-score.mjs). Synthetic wallets.
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";

const ORIGIN = "https://defiscoring.com";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const ETH_USD = 2500;
const WEI_PER_USD = 400000000000000n;
// mode: "empty" (every source answers "nothing"), "down" (every upstream fails),
// "snapshot-error" (empty wallet, Snapshot answers a GraphQL error body), "healthy"
let mode = "empty";
const HEALTHY_USD = 3000;
const nowSec = () => Math.floor(Date.now() / 1000);

// Alchemy for the LP cases: a healthy wallet holding lp.held position NFTs on
// Ethereum, of which the first is active. lp.fail makes slots unreadable.
const FAIL = Symbol("fail");
const NPM = "0xc36442b4a4522e871399cd717abdd847ab11fe88";
const word = (n) => BigInt(n).toString(16).padStart(64, "0");
let lp = { held: 0, fail: () => false, countFails: false };
function alchemy(r, eth) {
  if (r.method === "eth_getBalance") return "0x" + (eth ? BigInt(HEALTHY_USD) * WEI_PER_USD : 0n).toString(16);
  if (r.method === "alchemy_getTokenBalances") return { tokenBalances: [] };
  if (r.method === "alchemy_getAssetTransfers") return { transfers: [] };
  const { to = "", data = "" } = r.params?.[0] ?? {};
  if (eth && to.toLowerCase() === NPM) {
    if (data.startsWith("0x70a08231")) return lp.countFails ? FAIL : "0x" + word(lp.held);
    if (data.startsWith("0x2f745c59")) return "0x" + word(1000 + parseInt(data.slice(-64), 16));
    if (data.startsWith("0x99fbab88")) {
      const i = parseInt(data.slice(-64), 16) - 1000;
      return lp.fail(i) ? FAIL : "0x" + Array.from({ length: 12 }, (_, k) => word(k === 7 && i === 0 ? 10n ** 18n : 0)).join("");
    }
  }
  return "0x" + "0".repeat(64 * 6);
}

globalThis.fetch = async (input, init) => {
  const u = String(input?.url || input);
  let host = "";
  try { host = new URL(u).hostname; } catch { /* not a URL */ }
  const on = (d) => host === d || host.endsWith("." + d);
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (mode === "down") {
    if (on("snapshot.org") || on("etherscan.io") || on("coingecko.com") || on("llama.fi")) return J({ error: "down" }, 500);
    throw new TypeError("fetch failed");
  }
  if (u.startsWith("https://api.etherscan.io/v2/api")) {
    const q = new URL(u).searchParams;
    const action = q.get("action");
    const eth = q.get("chainid") === "1";
    if (action === "balance") {
      return J({ status: "1", message: "OK", result: mode === "healthy" && eth ? String(BigInt(HEALTHY_USD) * WEI_PER_USD) : "0" });
    }
    if (action === "txlist") {
      if (mode === "healthy" && eth) return J({ status: "1", message: "OK", result: [{ timeStamp: String(nowSec() - 86400 * 700) }] });
      return J({ status: "0", message: "No transactions found", result: [] });
    }
    if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    return J({ status: "0", message: "No records found", result: [] });
  }
  if (on("coingecko.com")) {
    const q = new URL(u).searchParams;
    const ids = (q.get("ids") || "").split(",");
    const out = {};
    if (ids.includes("ethereum")) out.ethereum = { usd: ETH_USD };
    return J(out);
  }
  if (on("llama.fi")) return J({ coins: {} });
  if (on("snapshot.org")) {
    if (mode === "snapshot-error") return J({ errors: [{ message: "Too many requests" }] });
    if (mode === "healthy") return J({ data: { votes: Array.from({ length: 4 }, (_, i) => ({ id: "v" + i, created: nowSec() - 86400 * (10 + i), space: { id: "s" + i } })) } });
    return J({ data: { votes: [] } });
  }
  if (init && typeof init.body === "string" && init.body.includes("jsonrpc")) {
    const body = JSON.parse(init.body);
    if (on("g.alchemy.com")) {
      const eth = host.startsWith("eth-mainnet");
      const ans = (r) => { const v = alchemy(r, eth); return { jsonrpc: "2.0", id: r.id, ...(v === FAIL ? { error: { code: -32000, message: "unavailable" } } : { result: v }) }; };
      return J(Array.isArray(body) ? body.map(ans) : ans(body));
    }
    const one = (r) => ({ jsonrpc: "2.0", id: r.id, result: "0x" + "0".repeat(64 * 6) });
    return J(Array.isArray(body) ? body.map(one) : one(body));
  }
  return J({});
};

const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k" };
let n = 0;
const addr = () => "0x" + (0xab000 + ++n).toString(16).padStart(40, "0");
let ip = 0;
const call = (req) => {
  req.headers.set("CF-Connecting-IP", "198.51.100." + (++ip % 250));
  return worker.fetch(req, env, { waitUntil() {} });
};

async function scan(wallet, qs = "") {
  const res = await call(new Request(ORIGIN + "/api/wallet-score?wallet=" + wallet + qs));
  return { status: res.status, json: await res.json() };
}
async function state(wallet) {
  const rows = (await env.HEALTH_DB.prepare("SELECT score, computed_at, source_json FROM health_scores WHERE wallet = ? ORDER BY computed_at").bind(wallet).all()).results || [];
  const wm = (await env.HEALTH_DB.prepare("SELECT MAX(computed_at) AS w FROM health_scores WHERE wallet = ?").bind(wallet).first()).w;
  const badge = await (await call(new Request(ORIGIN + "/badge/" + wallet + ".svg"))).text();
  const hist = await (await call(new Request(ORIGIN + "/api/health-score/" + wallet + "/history"))).json().catch(() => null);
  return { rows: rows.length, watermark: wm, badge, history: JSON.stringify(hist) };
}

mode = "healthy";
const w = addr();
const full = await scan(w);
check("a complete scan is scored and persisted", full.json.scored !== false && (await state(w)).rows === 1, full.json);
const before = await state(w);
await new Promise((r) => setTimeout(r, 5));
await env.DEFI_CACHE.m.forEach((_, k) => { if (/score|wallet|portfolio/i.test(k)) env.DEFI_CACHE.m.delete(k); });
const filtered = await scan(w, "&chains=ethereum");
const after = await state(w);
check("filtered scan: no row is added to the complete history", after.rows === before.rows, { before: before.rows, after: after.rows });
check("filtered scan: the rescore scheduler watermark is unchanged", after.watermark === before.watermark, { before: before.watermark, after: after.watermark });
check("filtered scan: the default badge is unchanged", after.badge === before.badge);
check("filtered scan: the latest complete history is unchanged", after.history === before.history);
check("filtered output carries its scope and its own time",
  filtered.json.scan_scope && filtered.json.scan_scope.complete === false && JSON.stringify(filtered.json.scan_scope.chains) === '["ethereum"]' &&
  typeof filtered.json.scan_scope.scanned_at === "string" && filtered.json.scan_scope.persisted === false, filtered.json.scan_scope);
check("a complete scan says so", full.json.scan_scope && full.json.scan_scope.complete === true && full.json.scan_scope.persisted === true, full.json.scan_scope);

// Interrupted: every source fails mid-way; nothing is persisted (#124), and the scope says why.
mode = "down";
await env.DEFI_CACHE.m.forEach((_, k) => { if (/score|wallet|portfolio/i.test(k)) env.DEFI_CACHE.m.delete(k); });
const down = await scan(w);
const afterDown = await state(w);
check("interrupted scan: history, watermark and badge unchanged", afterDown.rows === before.rows && afterDown.watermark === before.watermark && afterDown.badge === before.badge);
check("interrupted scan output is marked not persisted", down.json.scan_scope && down.json.scan_scope.persisted === false, down.json.scan_scope);
check("interrupted scan: unread position counts are named, not shown as a complete zero",
  down.json.scan_scope.positions.complete === false && down.json.scan_scope.positions.count_unread.length === down.json.scan_scope.chains.length, down.json.scan_scope.positions);

// Unread LP positions, end to end (#760): a failed read is not saved, the
// reader's own 20-position limit is.
mode = "healthy";
env.ALCHEMY_KEY = "stub";
async function lpScan(next) {
  lp = { held: 0, fail: () => false, countFails: false, ...next };
  const a = addr(), r = await scan(a);
  return { scope: r.json.scan_scope, status: r.json.status, inputs: r.json.inputs_failed, rows: (await state(a)).rows };
}
{
  const ok = await lpScan({ held: 3 });
  check("LP wallet read in full: saved, 1 active and 2 closed", ok.rows === 1 && ok.scope.complete && ok.scope.positions.active === 1 && ok.scope.positions.closed === 2, ok);
  check("…and Base, whose Uniswap contracts are not read, is the one chain named as unread", ok.scope.positions.count_unread.join() === "base" && !ok.scope.positions.complete, ok.scope.positions);
  const part = await lpScan({ held: 20, fail: (i) => i > 0 });
  check("19 of 20 positions fail to read: not saved, labelled partial, 19 unknown", part.rows === 0 && part.status === "partial" && part.scope.excluded_from_history.includes("positions_unread") && part.scope.positions.active === 1 && part.scope.positions.unknown === 19, part);
  const all = await lpScan({ held: 3, fail: () => true });
  check("every position read fails: not saved, nothing counted as active or closed", all.rows === 0 && all.scope.positions.active === 0 && all.scope.positions.closed === 0 && all.scope.positions.read_failed === 3, all);
  const over = await lpScan({ held: 25 });
  check("25 positions, 20 read: saved, with 5 reported as not attempted", over.rows === 1 && over.scope.complete && !over.scope.positions.complete && over.scope.positions.not_attempted === 5, over);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
