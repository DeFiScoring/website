#!/usr/bin/env node
// Deterministic synthetic dataset generator (#199).
//
//   node scripts/gen-dataset.mjs --write   regenerate test/datasets/ from the seeds below
//   node scripts/gen-dataset.mjs --check   exit 1 if any committed dataset differs from its regeneration
//
// Each scenario is a pure function of (seed). The same seed gives
// byte-identical files, and a different seed gives a different hash.
// Addresses, values and hashes come from a seeded PRNG and describe no
// real wallet. Requests are written as their identity (see
// test/lib/replay.mjs), built from the same URLs the worker sends, with a
// placeholder key that the identity drops.
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256, requestIdentity, SYNTHETIC_DISCLAIMER, DATASET_FORMAT_VERSION, DATASETS_DIR } from "../test/lib/replay.mjs";

const T0 = 1767225600; // 2026-01-01T00:00:00Z, the virtual "now" of every scenario
const KEY = "SYNTHETICKEY0000000000000000000000"; // dropped from every identity

// ------------------------------------------------------------- PRNG

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function rngFor(seed) {
  const r = mulberry32(seed);
  const hex = (n) => { let s = ""; while (s.length < n) s += Math.floor(r() * 16).toString(16); return s; };
  return {
    r,
    int: (lo, hi) => lo + Math.floor(r() * (hi - lo + 1)),
    hex,
    address: () => "0x" + hex(40),
    hash: () => "0x" + hex(64),
  };
}

// ---------------------------------------------------------- requests

const es = (chainid, params) => {
  const u = new URL("https://api.etherscan.io/v2/api");
  u.searchParams.set("chainid", String(chainid));
  u.searchParams.set("apikey", KEY);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  return requestIdentity("GET", u.toString());
};
const cg = (ids, fiat = "usd") => requestIdentity("GET", `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=${fiat}`);
const llama = (coins) => requestIdentity("GET", `https://coins.llama.fi/prices/current/${coins}`);
const llamaTvl = (slug) => requestIdentity("GET", `https://api.llama.fi/tvl/${slug}`);

const rpc = (result) => ({ json: { jsonrpc: "2.0", id: 1, result } });
const ok = (json) => ({ json });
const hx = (n) => "0x" + n.toString(16);
const weiOf = (g, maxEth) => (BigInt(g.int(0, maxEth * 1000)) * 10n ** 15n).toString();

function tip(g, chainid, number, timestamp) {
  const hash = g.hash();
  return {
    block: { number, hash, timestamp },
    entries: [
      { request: es(chainid, { module: "proxy", action: "eth_blockNumber" }), responses: [rpc(hx(number))] },
      { request: es(chainid, { module: "proxy", action: "eth_getBlockByNumber", tag: hx(number), boolean: "false" }),
        responses: [rpc({ number: hx(number), hash, parentHash: g.hash(), timestamp: hx(timestamp) })] },
    ],
  };
}
function subjectEntries(chainid, addr, { balance, nonce }) {
  return [
    { request: es(chainid, { module: "account", action: "balance", address: addr, tag: "latest" }), responses: [balance] },
    { request: es(chainid, { module: "proxy", action: "eth_getTransactionCount", address: addr, tag: "latest" }), responses: [nonce] },
  ];
}
const balanceOk = (wei) => ok({ status: "1", message: "OK", result: wei });

// ---------------------------------------------------------- scenarios

function cohort(n) {
  return (g) => {
    const t = tip(g, 1, g.int(21_000_000, 22_000_000), T0 - 12);
    const subjects = Array.from({ length: n }, () => g.address());
    const entries = [...t.entries];
    for (const a of subjects) entries.push(...subjectEntries(1, a, { balance: balanceOk(weiOf(g, 50)), nonce: rpc(hx(g.int(1, 4000))) }));
    entries.push({ request: cg("ethereum"), responses: [ok({ ethereum: { usd: g.int(2000, 4000) } })] });
    return { entries, subjects, expect: { status: "observed", subjects: n, block: t.block } };
  };
}

export const SCENARIOS = Object.freeze({
  "clean-cohort-25": {
    seed: 25, description: "25 subjects on chain 1, every provider answers, one block tip, one ETH price.",
    consumers: ["#111", "#197", "#198"], build: cohort(25),
  },
  "clean-cohort-100": {
    seed: 100, description: "100 subjects on chain 1, every provider answers. Sized for fairness and budget tests.",
    consumers: ["#111", "#197", "#198"], build: cohort(100),
  },
  "provider-timeout": {
    seed: 7101, description: "The explorer times out on every balance read. The price feed answers. Balances are unavailable, never zero.",
    consumers: ["#197", "#198"],
    build(g) {
      const t = tip(g, 1, g.int(21_000_000, 22_000_000), T0 - 12);
      const subjects = Array.from({ length: 5 }, () => g.address());
      const entries = [...t.entries];
      for (const a of subjects) entries.push(...subjectEntries(1, a, { balance: { fault: "timeout" }, nonce: { fault: "timeout" } }));
      entries.push({ request: cg("ethereum"), responses: [ok({ ethereum: { usd: g.int(2000, 4000) } })] });
      return { entries, subjects, expect: { status: "unavailable", reason: "timeout", fields: ["balance", "nonce"] } };
    },
  },
  "malformed-body": {
    seed: 7102, description: "The explorer answers 200 with a truncated JSON body. The read is unavailable, not an observed zero.",
    consumers: ["#197"],
    build(g) {
      const subjects = Array.from({ length: 3 }, () => g.address());
      const entries = [];
      for (const a of subjects) entries.push(...subjectEntries(1, a, { balance: { fault: "malformed", text: '{"status":"1","result":"12' }, nonce: { fault: "malformed", text: '{"jsonrpc":"2.0","res' } }));
      return { entries, subjects, expect: { status: "unavailable", reason: "malformed" } };
    },
  },
  "verified-empty": {
    seed: 7103, description: "A fresh wallet: zero balance and zero nonce, read at a block with its hash. An observed zero.",
    consumers: ["#197", "#115"],
    build(g) {
      const t = tip(g, 1, g.int(21_000_000, 22_000_000), T0 - 12);
      const subjects = [g.address()];
      const entries = [...t.entries, ...subjectEntries(1, subjects[0], { balance: balanceOk("0"), nonce: rpc("0x0") })];
      return { entries, subjects, expect: { status: "observed_zero", block: t.block } };
    },
  },
  "stale": {
    seed: 7104, description: "The block tip the explorer reports is six hours old at the scenario clock. Reads against it are stale.",
    consumers: ["#146", "#198"],
    build(g) {
      const t = tip(g, 1, g.int(21_000_000, 22_000_000), T0 - 6 * 3600);
      const subjects = [g.address()];
      const entries = [...t.entries, ...subjectEntries(1, subjects[0], { balance: balanceOk(weiOf(g, 10)), nonce: rpc(hx(g.int(1, 50))) })];
      return { entries, subjects, expect: { status: "stale", clock: T0, tip_age_seconds: 6 * 3600 } };
    },
  },
  "partial": {
    seed: 7105, description: "Ten subjects. Odd-numbered ones are rate limited (429, Retry-After 30). The cohort result is partial.",
    consumers: ["#197", "#111"],
    build(g) {
      const t = tip(g, 1, g.int(21_000_000, 22_000_000), T0 - 12);
      const subjects = Array.from({ length: 10 }, () => g.address());
      const entries = [...t.entries];
      subjects.forEach((a, i) => {
        const limited = { status: 429, headers: { "retry-after": "30" }, json: { status: "0", message: "NOTOK", result: "Max rate limit reached" } };
        entries.push(...subjectEntries(1, a, i % 2 ? { balance: limited, nonce: limited } : { balance: balanceOk(weiOf(g, 20)), nonce: rpc(hx(g.int(1, 900))) }));
      });
      return { entries, subjects, expect: { status: "partial", observed: subjects.filter((_, i) => i % 2 === 0), unavailable: subjects.filter((_, i) => i % 2 === 1) } };
    },
  },
  "conflicting-sources": {
    seed: 7106, description: "CoinGecko and DefiLlama disagree on the ETH price by 8%. Neither figure may be shown as corroborated.",
    consumers: ["#197", "#194"],
    build(g) {
      const p = g.int(2000, 4000);
      const entries = [
        { request: cg("ethereum"), responses: [ok({ ethereum: { usd: p } })] },
        { request: llama("coingecko:ethereum"), responses: [ok({ coins: { "coingecko:ethereum": { price: Math.round(p * 1.08 * 100) / 100, symbol: "ETH", timestamp: T0 - 30, confidence: 0.99 } } })] },
      ];
      return { entries, subjects: [], expect: { status: "conflicting", spread: 0.08 } };
    },
  },
  "restatement": {
    seed: 7107, description: "A protocol TVL is restated: the first read returns one value, every later read a lower one.",
    consumers: ["#197", "#198"],
    build(g) {
      const first = g.int(1_000_000, 9_000_000);
      const restated = Math.round(first * 0.95);
      const entries = [{ request: llamaTvl("synthetic-protocol"), responses: [ok(first), ok(restated)] }];
      return { entries, subjects: [], expect: { first, restated, keep_both: true } };
    },
  },
  "out-of-order-pages": {
    seed: 7108, description: "Three transfer-history pages. Page 2 contains an older block than page 1's last row, and page 3 repeats a row from page 2.",
    consumers: ["#197", "#145"],
    build(g) {
      const a = g.address();
      let b = g.int(18_000_000, 19_000_000);
      const row = () => ({ blockNumber: String((b += g.int(1, 500))), hash: g.hash(), from: g.address(), to: a, value: weiOf(g, 2) });
      const p1 = [row(), row(), row()];
      const older = { ...row(), blockNumber: String(Number(p1[0].blockNumber) - 1) };
      const p2 = [row(), older, row()];
      const p3 = [p2[2], row(), row()];
      const page = (n, rows) => ({ request: es(1, { module: "account", action: "txlist", address: a, page: n, offset: 3, sort: "asc" }), responses: [ok({ status: "1", message: "OK", result: rows })], repeat: false });
      const entries = [page(1, p1), page(2, p2), page(3, p3), { request: es(1, { module: "account", action: "txlist", address: a, page: 4, offset: 3, sort: "asc" }), responses: [ok({ status: "0", message: "No transactions found", result: [] })], repeat: false }];
      const unique = new Set([...p1, ...p2, ...p3].map((x) => x.hash));
      return { entries, subjects: [a], expect: { pages: 3, rows: 9, unique_rows: unique.size, duplicate: p2[2].hash, out_of_order: older.hash } };
    },
  },
  "reorganization": {
    seed: 7109, description: "Block N is first reported with one hash, then replaced by a block with a different hash and parent. The tip also moves back by one.",
    consumers: ["#115", "#197"],
    build(g) {
      const n = g.int(21_000_000, 22_000_000);
      const before = { number: hx(n), hash: g.hash(), parentHash: g.hash(), timestamp: hx(T0 - 24) };
      const after = { number: hx(n), hash: g.hash(), parentHash: g.hash(), timestamp: hx(T0 - 12) };
      const entries = [
        { request: es(1, { module: "proxy", action: "eth_blockNumber" }), responses: [rpc(hx(n)), rpc(hx(n - 1)), rpc(hx(n))] },
        { request: es(1, { module: "proxy", action: "eth_getBlockByNumber", tag: hx(n), boolean: "false" }), responses: [rpc(before), rpc(after)] },
      ];
      return { entries, subjects: [], expect: { reorg_at: n, replaced: before.hash, by: after.hash, tip_regressed_to: n - 1 } };
    },
  },
  "wrong-chain": {
    seed: 7110, description: "A request for chain 1 is answered by an endpoint on chain 137. The answer must be rejected, not stored as chain 1.",
    consumers: ["#115", "#197"],
    build(g) {
      const t = tip(g, 1, g.int(60_000_000, 61_000_000), T0 - 2);
      const entries = [{ request: es(1, { module: "proxy", action: "eth_chainId" }), responses: [rpc("0x89")] }, ...t.entries];
      return { entries, subjects: [], expect: { status: "rejected", reason: "wrong_chain", asked: 1, answered: 137 } };
    },
  },
});

// ------------------------------------------------------------ output

/** Build one dataset in memory: { manifest, files: { name: string } }. */
export function buildDataset(id, seed = SCENARIOS[id]?.seed) {
  const s = SCENARIOS[id];
  if (!s) throw new Error(`unknown scenario ${id}`);
  const out = s.build(rngFor(seed));
  const responses = canonicalJson({ entries: out.entries });
  const manifest = {
    format: DATASET_FORMAT_VERSION,
    id,
    version: 1,
    status: "frozen",
    description: s.description,
    provenance: "synthetic",
    licence_class: "synthetic",
    disclaimer: SYNTHETIC_DISCLAIMER,
    generator: { script: "scripts/gen-dataset.mjs", seed },
    clock: new Date(T0 * 1000).toISOString(),
    consumers: s.consumers,
    subjects: out.subjects,
    expect: out.expect,
    files: { "responses.json": sha256(Buffer.from(responses)) },
  };
  return { manifest, files: { "manifest.json": canonicalJson(manifest), "responses.json": responses } };
}

export function writeDataset(id, root = DATASETS_DIR, seed) {
  const dir = path.join(root, id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const { files } = buildDataset(id, seed);
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), body);
  return dir;
}

/** Names of committed datasets whose bytes differ from regeneration. */
export function staleDatasets(root = DATASETS_DIR) {
  const bad = [];
  for (const id of Object.keys(SCENARIOS)) {
    const { files } = buildDataset(id);
    for (const [name, body] of Object.entries(files)) {
      const fp = path.join(root, id, name);
      if (!existsSync(fp) || readFileSync(fp, "utf8") !== body) { bad.push(`${id}/${name}`); }
    }
  }
  return bad;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--write")) {
    for (const id of Object.keys(SCENARIOS)) console.log("wrote", path.relative(process.cwd(), writeDataset(id)));
  } else {
    const bad = staleDatasets();
    if (bad.length) { console.error("datasets differ from their generator; run node scripts/gen-dataset.mjs --write:\n  " + bad.join("\n  ")); process.exit(1); }
    console.log(`${Object.keys(SCENARIOS).length} datasets match their generator`);
  }
}
