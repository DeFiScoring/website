// Wallet addresses stay out of Worker logs (S17).
// 1. Static: no console.* call in worker/ passes a wallet or address value,
//    except through walletRef() or redactAddresses().
// 2. Helpers: references are stable, short and never contain the address.
// 3. Runtime: the alert scan's two wallet warnings, driven on a local D1,
//    log a reference and redact an address echoed in an exception message.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import { walletRef, redactAddresses } from "../worker/lib/log-redact.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}

// ── 1. static scan ─────────────────────────────────────────────────────────
const SENSITIVE = /\b[\w.]*(wallet|address|addr)\w*\b/i;
const WRAPPED = /\b(walletRef|redactAddresses)\(/;

// The argument text of each console call, with string text removed but
// template interpolations kept, and walletRef()/redactAddresses() calls cut.
function callArgs(src) {
  const out = [];
  const re = /console\.(log|warn|error|info|debug)\(/g;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[0].length;
    let i = start, depth = 1, code = "", quote = null, tdepth = [];
    while (i < src.length && depth) {
      const c = src[i];
      if (quote) {
        if (c === "\\") { i += 2; continue; }
        if (quote === "`" && c === "$" && src[i + 1] === "{") { tdepth.push(depth); depth++; quote = null; code += " "; i += 2; continue; }
        if (c === quote) quote = null;
        i++; continue;
      }
      if (c === "'" || c === '"' || c === "`") { quote = c; code += " "; i++; continue; }
      if (c === "(" || c === "{") depth++;
      else if (c === ")" || c === "}") {
        depth--;
        if (c === "}" && tdepth.length && tdepth[tdepth.length - 1] === depth) { tdepth.pop(); quote = "`"; i++; continue; }
      }
      if (depth) code += c;
      i++;
    }
    out.push({ line: src.slice(0, m.index).split("\n").length, code: cutWrapped(code) });
  }
  return out;
}
function cutWrapped(code) {
  let s = code, m;
  while ((m = WRAPPED.exec(s))) {
    let i = m.index + m[0].length, depth = 1;
    while (i < s.length && depth) { if (s[i] === "(") depth++; else if (s[i] === ")") depth--; i++; }
    s = s.slice(0, m.index) + " " + s.slice(i);
  }
  return s;
}
export function violations(src, file = "<src>") {
  return callArgs(src).filter((c) => SENSITIVE.test(c.code)).map((c) => `${file}:${c.line} ${c.code.trim().slice(0, 120)}`);
}
function walk(d) {
  return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(d, e.name)) : /\.m?js$/.test(e.name) ? [path.join(d, e.name)] : []);
}
const files = walk(path.join(root, "worker"));
const found = files.flatMap((f) => violations(fs.readFileSync(f, "utf8"), path.relative(root, f)));
check(`no console call in worker/ logs a wallet or address value (${files.length} files)`, found.length === 0, found);

// Negative controls: the scanner sees what it is meant to see.
check("control: template interpolation of a wallet is caught",
  violations("console.warn(`[x] failed for ${wallet}:`, e.message);").length === 1);
check("control: a row.wallet_address argument is caught",
  violations("console.log('[x]', row.wallet_address);").length === 1);
check("control: an address in a nested call is caught",
  violations("console.error('[x]', JSON.stringify({ a: user.primary_wallet }));").length === 1);
check("control: the word wallet inside a string is not caught",
  violations("console.warn('[wallet-score] persist failed:', e.message);").length === 0);
check("control: walletRef() and redactAddresses() are allowed",
  violations("console.warn(`[x] ${walletRef(wallet)}`, redactAddresses(e.message), `${walletRef(row.wallet_address)}`);").length === 0);
check("control: a wallet after a wrapped call is still caught",
  violations("console.warn(`${walletRef(a)} ${wallet}`);").length === 1);
let before = null;
try { before = execFileSync("git", ["show", "12e853ac:worker/handlers/cron.js"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch {}
if (before != null) {
  const v = violations(before, "cron.js@12e853ac");
  check("control: the scanner finds both wallet logs in cron.js before the fix", v.length === 2, v);
} else {
  console.log("NOTE  12e853ac not in this clone; before-fix control skipped (shallow history)");
}

// ── 2. helpers ─────────────────────────────────────────────────────────────
const W = "0x00000000000000000000000000000000005e17a1";
const WU = "0x00000000000000000000000000000000005E17A1";
check("walletRef: same wallet, any case, same reference", walletRef(W) === walletRef(WU));
check("walletRef: short prefixed reference", /^wal_[0-9a-f]{16}$/.test(walletRef(W)), walletRef(W));
check("walletRef: never contains the address", !walletRef(W).toLowerCase().includes(W.slice(2)));
check("walletRef: different wallets differ", walletRef(W) !== walletRef("0x00000000000000000000000000000000005e17a2"));
const msg = `D1_ERROR: no such row for ${WU} at https://rpc.example/${W}?x=1`;
const red = redactAddresses(msg);
check("redactAddresses: every address replaced by its reference", !/0x[0-9a-f]{40}/i.test(red) && red.split(walletRef(W)).length === 3, red);
check("redactAddresses: other text kept", red.startsWith("D1_ERROR: no such row for wal_") && red.includes("?x=1"), red);
check("redactAddresses: a 32-byte hash is not cut into an address", redactAddresses("0x" + "ab".repeat(32)) === "0x" + "ab".repeat(32));
check("redactAddresses: null and undefined give empty text", redactAddresses(undefined) === "" && redactAddresses(null) === "");

// ── 3. runtime: the alert scan's warnings ──────────────────────────────────
const { scanAlertRules } = await import("../worker/handlers/cron.js");
const WALLET = "0x00000000000000000000000000000000000c0ffe";
const NOW = Date.now();

async function scan({ failState }) {
  const db = new D1(path.join(root, "migrations"));
  await db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)").bind("u1", WALLET, NOW, NOW).run();
  await db.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u1', 'pro', 'active', ?, ?)").bind(NOW, NOW).run();
  await db.prepare(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, cooldown_secs, created_at, updated_at)
    VALUES ('r1', 'u1', ?, 'health_factor', ?, '[]', 60, ?, ?)`).bind(WALLET, JSON.stringify({ threshold: 1.2 }), NOW, NOW).run();
  await db.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)")
    .bind(WALLET, 690, JSON.stringify({ health_factor: 1.05 }), NOW - 60000).run();
  const realPrepare = db.prepare.bind(db);
  if (failState) {
    db.prepare = (sql) => /FROM health_scores/.test(sql) && /WHERE wallet = \?/.test(sql)
      ? { bind: (w) => ({ first: async () => { throw new Error(`D1_ERROR: lookup failed for wallet ${w}`); } }) }
      : realPrepare(sql);
  }
  const lines = [];
  const real = { warn: console.warn, error: console.error, log: console.log };
  const capture = (...a) => lines.push(a.map(String).join(" "));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => { throw new Error(`no network in this test (${String(u)}/${WALLET})`); };
  console.warn = capture; console.error = capture; console.log = capture;
  try { await scanAlertRules({ HEALTH_DB: db, DEFI_CACHE: new KV() }, { waitUntil() {} }); }
  finally { Object.assign(console, real); globalThis.fetch = realFetch; }
  return lines;
}

const hf = await scan({ failState: false });
const hfLine = hf.find((l) => l.includes("live HF unavailable"));
check("runtime: live-HF warning is logged", !!hfLine, hf);
check("runtime: live-HF warning names the wallet by reference", hfLine && hfLine.includes(walletRef(WALLET)), hfLine);
check("runtime: no log line from the scan contains the wallet address", hf.every((l) => !l.toLowerCase().includes(WALLET.slice(2))), hf);

const st = await scan({ failState: true });
const stLine = st.find((l) => l.includes("state fetch failed"));
check("runtime: state-fetch warning is logged", !!stLine, st);
check("runtime: state-fetch warning names the wallet by reference", stLine && stLine.includes(walletRef(WALLET)), stLine);
check("runtime: the address echoed in the exception message is redacted", stLine && stLine.includes("lookup failed for wallet " + walletRef(WALLET)), stLine);
check("runtime: no log line contains the wallet address", st.every((l) => !l.toLowerCase().includes(WALLET.slice(2))), st);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
