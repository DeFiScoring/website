/* Chain, provider and RPC-override coverage inventory (#141).
 *
 * docs/coverage-inventory.json states, for every outbound read in
 * worker/lib/{providers,prices,nft}.js, which providers it tries and in what
 * order, whether an operator RPC override is honoured, and what it returns
 * when every tier fails. This suite replays each row against the real code
 * with `fetch` stubbed to fail, recording which hosts were called. It fails
 * when:
 *   - a read function or chain is added without an inventory row;
 *   - tier order, override behaviour or the total-failure result changes
 *     without the JSON changing;
 *   - docs/coverage-inventory.md was not re-rendered from the JSON;
 *   - the cron comments stop listing every configured trigger.
 *
 * No live provider is called; the addresses are synthetic.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHAINS } from "../worker/lib/chains.js";
import * as providers from "../worker/lib/providers.js";
import * as prices from "../worker/lib/prices.js";
import * as nft from "../worker/lib/nft.js";
import {
  loadInventory, render, tiersFor, defaultEnvNames, MD_PATH,
} from "../scripts/coverage-inventory.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const inv = loadInventory();
const MODULES = {
  "worker/lib/providers.js": providers,
  "worker/lib/prices.js": prices,
  "worker/lib/nft.js": nft,
};

/* ---------- every export has exactly one row ---------- */

for (const [mod, ns] of Object.entries(MODULES)) {
  const exported = Object.keys(ns).filter((k) => typeof ns[k] === "function").sort();
  const rows = inv.operations.filter((o) => o.module === mod).map((o) => o.fn).sort();
  check(`${mod}: every exported function has one inventory row`,
    JSON.stringify(exported) === JSON.stringify(rows), { exported, rows });
}

/* ---------- chain facts ---------- */

check("chain count matches inventory", CHAINS.length === inv.chains.count,
  { code: CHAINS.length, inventory: inv.chains.count });
const tier1 = CHAINS.filter((c) => c.tier === 1).map((c) => c.id);
check("tier-1 chains match inventory",
  tier1.length === inv.chains.tier1_count && JSON.stringify(tier1) === JSON.stringify(inv.chains.tier1),
  { code: tier1, inventory: inv.chains.tier1 });
const noAlchemy = CHAINS.filter((c) => !c.alchemy).map((c) => c.id);
check("chains without a hosted-RPC id match inventory",
  JSON.stringify(noAlchemy) === JSON.stringify(inv.chains.without_alchemy), { code: noAlchemy });
const noReservoir = CHAINS.map((c) => c.id).filter((id) => !inv.providers.reservoir.chains.includes(id));
check("chains without an NFT marketplace tier match inventory",
  JSON.stringify(noReservoir) === JSON.stringify(inv.chains.without_reservoir), { derived: noReservoir });
// The reservoir host table is private to nft.js; pin it by source.
const nftSrc = read("worker/lib/nft.js");
const reservoirInCode = [...nftSrc.matchAll(/^\s{2}(\w+):\s+'https:\/\/api[\w-]*\.reservoir\.tools'/gm)].map((m) => m[1]);
check("reservoir chain list matches nft.js RESERVOIR_HOSTS",
  JSON.stringify(reservoirInCode) === JSON.stringify(inv.providers.reservoir.chains), { reservoirInCode });

/* ---------- replay with a failing fetch ---------- */

const OVERRIDE_HOST = "override-rpc.invalid";
const LEGACY_ETH_HOST = "legacy-eth-rpc.invalid";

function classifyHost(host) {
  if (host.endsWith(".g.alchemy.com")) return "alchemy";
  if (host === "deep-index.moralis.io") return "moralis";
  if (host === "api.etherscan.io") return "etherscan";
  if (host === OVERRIDE_HOST || host === LEGACY_ETH_HOST || host === "ethereum-rpc.publicnode.com") return "override";
  if (host === "api.coingecko.com" || host === "pro-api.coingecko.com") return "coingecko";
  if (host === "coins.llama.fi") return "defillama";
  if (host.endsWith(".reservoir.tools")) return "reservoir";
  return `unexpected:${host}`;
}

let calls = [];
globalThis.fetch = async (input) => {
  const u = new URL(typeof input === "string" ? input : input.url);
  calls.push(u.hostname);
  return new Response("upstream unavailable", { status: 503 });
};

// A KV that never remembers, so a cached failure in one case cannot hide the
// tiers in the next.
const forgetfulKv = { get: async () => null, put: async () => {} };

function envFrom(names, chain) {
  const env = { CACHE: forgetfulKv };
  for (const n of names) {
    if (n === `RPC_URL_${chain.chainId}`) env[n] = `https://${OVERRIDE_HOST}/`;
    else if (n === "ETH_RPC_URL") env[n] = `https://${LEGACY_ETH_HOST}/`;
    else env[n] = "test-key";
  }
  return env;
}

const ADDR = "0x00000000000000000000000000000000000000a1";
const TOKEN = "0x00000000000000000000000000000000000000b2";

const INVOKE = {
  ethCall: (c, env) => providers.ethCall(c, env, TOKEN, "0x70a08231" + "0".repeat(64)),
  alchemyRpcBatch: (c, env) => providers.alchemyRpcBatch(c, env, [{ method: "eth_blockNumber", params: [] }]),
  etherscanCall: (c, env) => providers.etherscanCall(c, env, { module: "account", action: "balance", address: ADDR, tag: "latest" }),
  getNativeBalance: (c, env) => providers.getNativeBalance(c, env, ADDR),
  getErc20Balances: (c, env) => providers.getErc20Balances(c, env, ADDR),
  getFirstTxTimestamp: (c, env) => providers.getFirstTxTimestamp(c, env, ADDR),
  getFirstTxTimestamps: (c, env) => providers.getFirstTxTimestamps([c], env, ADDR).then((r) => r[0]),
  getLatestBlockNumber: (c, env) => providers.getLatestBlockNumber(c, env),
  getTransactionCount: (c, env) => providers.getTransactionCount(c, env, ADDR),
  moralisGet: (c, env) => providers.moralisGet(c, env, `/${ADDR}/erc20`),
  priceTokens: (c, env) => prices.priceTokens(c, env, [TOKEN], "USD"),
  priceNative: (c, env) => prices.priceNative(c, env, "USD"),
  priceTokensWithFallback: (c, env) => prices.priceTokensWithFallback(c, env, [{ contract: TOKEN, symbol: "SYN" }], "USD"),
  priceMultipleNatives: (c, env) => prices.priceMultipleNatives(env, "USD", [c.nativeCoingeckoId]),
  getNftCollections: (c, env) => nft.getNftCollections(c, env, ADDR),
  getAllNftCollections: (c, env) => nft.getAllNftCollections(env, ADDR, [c]).then((r) => r[0].collections),
};

function classifyResult(threw, v) {
  if (threw) return "throws";
  if (v === null) return "null";
  if (v === 0) return "zero";
  if (Array.isArray(v) && v.length === 0) return "empty-array";
  if (v && typeof v === "object" && v.ok === false) return "ok-false";
  if (v && typeof v === "object" && v.status === "unavailable") return "status-unavailable";
  if (v && typeof v === "object" && Object.keys(v).length === 0) return "empty-object";
  return `value:${JSON.stringify(v)}`;
}

async function observe(fn, chain, env) {
  calls = [];
  let threw = false, v;
  try { v = await INVOKE[fn](chain, env); } catch { threw = true; }
  const seq = calls.map(classifyHost).filter((p, i, a) => i === 0 || a[i - 1] !== p);
  return { seq, kind: classifyResult(threw, v) };
}

const ALL_KEYS = ["ALCHEMY_KEY", "MORALIS_KEY", "ETHERSCAN_API_KEY", "COINGECKO_KEY"];
const SCENARIOS = [
  { name: "all keys + per-chain override", names: (c) => [...ALL_KEYS, `RPC_URL_${c.chainId}`] },
  { name: "default deployment", names: () => defaultEnvNames(inv) },
  { name: "override only", names: (c) => [`RPC_URL_${c.chainId}`] },
];

const outbound = inv.operations.filter((o) => o.outbound);
check("every outbound row has an invoker in this suite",
  outbound.every((o) => INVOKE[o.fn]), outbound.filter((o) => !INVOKE[o.fn]).map((o) => o.fn));

const mismatches = [];
const overrideCallers = new Set();
for (const op of outbound) {
  const chains = op.per_chain ? CHAINS : [CHAINS[0]];
  for (const chain of chains) {
    for (const sc of SCENARIOS) {
      const names = sc.names(chain);
      const want = tiersFor(inv, op, chain, names);
      const got = await observe(op.fn, chain, envFrom(names, chain));
      if (got.seq.includes("override")) overrideCallers.add(op.fn);
      if (JSON.stringify(got.seq) !== JSON.stringify(want) || got.kind !== op.on_total_failure) {
        mismatches.push({ fn: op.fn, chain: chain.id, scenario: sc.name, want: { tiers: want, fail: op.on_total_failure }, got });
      }
    }
  }
}
check("tier order and total-failure result match the inventory for every chain and env",
  mismatches.length === 0, mismatches.slice(0, 5));

const declaredOverride = outbound.filter((o) => o.override !== "no").map((o) => o.fn).sort();
check("only the declared reads call the operator RPC override",
  JSON.stringify([...overrideCallers].sort()) === JSON.stringify(declaredOverride),
  { observed: [...overrideCallers], declared: declaredOverride });
check("today the override is honoured by ethCall only, after Alchemy and before the explorer",
  declaredOverride.length === 1 && declaredOverride[0] === "ethCall"
    && JSON.stringify(inv.operations.find((o) => o.fn === "ethCall").tiers) === JSON.stringify(["alchemy", "override", "etherscan"]),
  declaredOverride);

/* ---------- legacy override convention ---------- */

const indexSrc = read("worker/index.js");
for (const row of inv.legacy_reads) {
  const module = row.where.split(" ")[0];
  const src = read(module);
  for (const e of row.env) {
    check(`${module} still reads legacy ${e}`, new RegExp(`\\b${e}\\b`).test(src));
  }
}
check("providers.js reads the canonical RPC_URL_<chainId> override",
  /env\[`RPC_URL_\$\{chain\.chainId\}`\]/.test(read("worker/lib/providers.js")));
const wranglerVars = read("wrangler.jsonc");
for (const v of inv.default_env.vars_from_wrangler) {
  check(`wrangler.jsonc sets default var ${v}`, new RegExp(`"${v}"\\s*:`).test(wranglerVars));
}

/* ---------- other modules that call fetch ---------- */

function walk(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith(".js") ? [path.join(dir, d.name)] : []);
}
// The entry file's own fetch(request, env) method answers requests; it is no call.
// The budget wrapper is a transport, so inventory its callers at the source.
const fetchRe = /(?<![.\w])(?:fetch|scoringFetch)\(/;
const callers = walk("worker").filter((f) => f !== path.join("worker", "lib", "scoring-fetch.js") &&
  read(f).split("\n").some((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) &&
    !/^  async fetch\(request, env\) \{$/.test(line) && fetchRe.test(line))).sort();
const listed = [...Object.keys(MODULES), ...inv.other_outbound_modules].sort();
check("every worker file that calls fetch() is in the inventory",
  JSON.stringify(callers) === JSON.stringify(listed),
  { unlisted: callers.filter((f) => !listed.includes(f)), stale: listed.filter((f) => !callers.includes(f)) });

/* ---------- rendered Markdown is current ---------- */

const md = fs.existsSync(MD_PATH) ? fs.readFileSync(MD_PATH, "utf8") : "";
check("docs/coverage-inventory.md is rendered from the JSON (node scripts/coverage-inventory.mjs)",
  md === render(inv, CHAINS));

/* ---------- cron comments list every trigger ---------- */

const crons = JSON.parse((wranglerVars.match(/"crons"\s*:\s*(\[[^\]]*\])/) || [])[1] || "[]");
check("wrangler.jsonc configures four cron triggers (ingestion added in #144)", crons.length === 4, crons);
const wranglerHeader = wranglerVars.slice(wranglerVars.indexOf("// Cron Triggers"), wranglerVars.indexOf('"triggers"'));
const indexHeader = indexSrc.slice(indexSrc.indexOf("// Cron Trigger handler"), indexSrc.indexOf("async scheduled("));
for (const c of crons) {
  check(`wrangler.jsonc cron comment lists ${c}`, wranglerHeader.includes(`"${c}"`));
  check(`worker/index.js scheduled() comment lists ${c}`, indexHeader.includes(`"${c}"`));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} coverage-inventory checks passed`);
process.exit(failed.length ? 1 : 0);
