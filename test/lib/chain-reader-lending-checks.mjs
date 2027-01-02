// GET /api/defi through the chain reader (NODE-04, #212): called from
// test/chain-reader.mjs. The golden bytes were recorded before the reader
// existed. The routed path is the production one: registry row, egress, the
// HTTPS adapter and the routing revision, against simulated nodes.
import fs from "node:fs";
import { handleDeFi } from "../../worker/handlers/defi.js";
import { getAllDeFiPositions } from "../../worker/lib/defi.js";
import { COMPOUND_V3_MARKETS } from "../../worker/lib/defi-protocols.js";
import { D1 } from "../d1.mjs";
import { approvedRecord, bindingOf, seedRegistry } from "./chain-reader-registry.mjs";
import { borrowLogs, contractAnswer, createWorld, fixtureChains, GOLDEN_CASES, LEGACY_ENV, PUBLIC_ONLY_ENV, stableBody, TIER1, WALLET } from "./chain-reader-world.mjs";

const read = (f) => fs.readFileSync(new URL("../../" + f, import.meta.url), "utf8");
// The market addresses are public contracts; the fixture names them by chain.
const GOLDEN = JSON.parse(read("test/fixtures/chain-reader/defi-golden.json").replace(/<market:(\w+)>/g, (_, chain) => COMPOUND_V3_MARKETS[chain][0].address));
const IDS = TIER1.map((c) => c.id);
const FLAGS = { CHAIN_READER_FAMILIES: "lending", CHAIN_READER_CHAINS: IDS.join(","), ENVIRONMENT: "production" };
const seeded = (n) => () => { n = (n + 0x6d2b79f5) | 0; let t = Math.imul(n ^ (n >>> 15), 1 | n); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
const isNode = (h) => h.host.endsWith(".node.test.invalid");

export async function lendingChecks(check) {
  const realFetch = globalThis.fetch;
  const chains = fixtureChains();
  const READS = ["latest_block", "state_at_block", "logs"];
  const db = await seedRegistry({ chains, capabilities: READS, logRow: { earliest_block: 0 } });
  const record = approvedRecord();

  /** One request. `nodes(label, chainId)` gives the behaviour of fx-a / fx-b on a chain. */
  async function ask({ env = LEGACY_ENV, mode, flags = {}, set = {}, nodes = () => ({}), options = { record }, database = db } = {}) {
    const w = createWorld({ chains }), lines = [], bindings = {};
    Object.assign(w.state, set);
    for (const id of IDS) for (const p of ["fx-a", "fx-b"]) {
      const { endpoint = {}, ...rest } = nodes(p, id);
      bindings[bindingOf(`${p}:${id}`)] = w.addNode(`${p}-${id}`, id, endpoint);
      Object.assign(w.state.node[`${p}-${id}`], rest);
    }
    globalThis.fetch = w.fetch;
    try {
      const res = await handleDeFi(new Request(`https://x.test/api/defi?tier=1&wallet=${WALLET}`),
        { ...env, ...(database ? { HEALTH_DB: database } : {}), ...bindings, ...(mode ? { ...FLAGS, CHAIN_READER_MODE: mode } : {}), ...flags }, {}, { log: (l) => lines.push(l), ...options });
      const text = stableBody(await res.text()), answered = w.hits.slice();
      // A node slower than the time limit is still being asked. Those requests must end inside this world, not in the next one.
      const slow = Math.max(...Object.values(w.state.node).map((n) => n.delayMs ?? 0));
      for (let n = -1; slow && n !== w.hits.length;) { n = w.hits.length; await new Promise((r) => setTimeout(r, slow + 200)); }
      return { status: res.status, headers: Object.fromEntries(res.headers), body: text, json: JSON.parse(text), hits: answered, lines };
    } finally { globalThis.fetch = realFetch; }
  }
  const same = (r, name) => r.status === GOLDEN[name].status && JSON.stringify(r.headers) === JSON.stringify(GOLDEN[name].headers) && r.body === GOLDEN[name].body;
  /** The answer without the fields the reader adds. */
  const numbers = (r) => { const j = structuredClone(r.json); for (const c of j.chains) { delete c.source; delete c.unverified_source; } return JSON.stringify(j); };
  const sources = (r) => r.json.chains.map((c) => c.source);

  /* ---------- off ---------- */
  {
    const out = {}, hits = {};
    const variants = {
      "no variable": {}, "mode only": { flags: { CHAIN_READER_MODE: "on" } }, "mode off": { mode: "off" }, "unknown mode": { mode: "yes" },
      "another family": { mode: "on", flags: { CHAIN_READER_FAMILIES: "wallet_score" } }, "tier-2 chains": { mode: "on", flags: { CHAIN_READER_CHAINS: "bnb,gnosis,zksync" } },
      "tables missing": { mode: "on", database: { prepare: () => ({ all: async () => { throw new Error("D1_ERROR: no such table: chains"); }, first: async () => null }) } },
    };
    for (const [name, c] of Object.entries(GOLDEN_CASES)) for (const [v, opts] of Object.entries(variants)) {
      const r = await ask({ env: c.env, set: c.set, ...opts });
      if (!same(r, c.golden ?? name)) out[`${name} / ${v}`] = r.body.slice(0, 200);
      if (r.hits.some(isNode)) hits[`${name} / ${v}`] = true;
    }
    check(`/api/defi off: the bytes equal the golden for five chains (${Object.keys(GOLDEN_CASES).join(", ")}) in ${Object.keys(variants).length} ways of being off, and no node is asked`, !Object.keys(out).length && !Object.keys(hits).length, [out, hits]);
    const g = JSON.parse(GOLDEN.managed.body);
    check("/api/defi golden: it holds debts, health factors and an LP value on the five chains, so equal bytes mean something", g.chains.map((c) => c.chain).join() === IDS.join() && g.chains.every((c) => c.protocols[0].healthFactor === 2.0625) && g.totalDebtUsd > 60000 && g.chains.some((c) => c.protocols.some((p) => p.lpValueUsd > 0)) && g.chains[0].protocols.some((p) => p.protocol === "morpho-blue" && p.healthFactor > 0));
  }

  /* ---------- shadow ---------- */
  {
    const wrongNumber = () => "0x" + "7".padStart(64, "0").repeat(6);
    const cases = {
      match: {}, mismatch: { nodes: () => ({ callAnswer: wrongNumber, borrows: () => [] }) }, down: { nodes: () => ({ down: true }) },
      slow: { nodes: () => ({ delayMs: 400 }), options: { record, limits: { shadowMs: 60 } } },
      "wrong network": { nodes: () => ({ endpoint: { wrongNetwork: true } }) },
    };
    const bad = [], logs = {};
    for (const [k, opts] of Object.entries(cases)) {
      const r = await ask({ mode: "shadow", ...opts });
      logs[k] = r.lines;
      const lastLegacy = r.hits.findLastIndex((h) => !isNode(h)), firstNode = r.hits.findIndex(isNode);
      if (!same(r, "managed") || firstNode < lastLegacy || firstNode < 0) bad.push([k, lastLegacy, firstNode, r.body.slice(0, 120)]);
    }
    check(`/api/defi shadow: the bytes equal the golden on a ${Object.keys(cases).join(", ")}, and a node is asked only after the last legacy read`, bad.length === 0, bad);
    const matches = (k) => logs[k].filter((l) => l.event === "chain_reader_shadow").map((l) => l.match);
    check("/api/defi shadow: a match and a mismatch are both logged as what they are, the rest with a reason", matches("match").some((m) => m === true) && !matches("match").includes(false) && matches("mismatch").includes(false) && !matches("mismatch").includes(true)
      && ["down", "slow", "wrong network"].every((k) => logs[k].length && !matches(k).includes(true) && !matches(k).includes(false)), logs);
    check("/api/defi shadow: no log line holds the wallet or an answer", !JSON.stringify(logs).toLowerCase().includes(WALLET.slice(2, 20)) && !/0x[0-9a-f]{9,}/i.test(JSON.stringify(logs)));
    const proposed = await ask({ mode: "on", options: {} });
    check("/api/defi on, with the committed record (proposed): it runs in shadow, so the bytes still equal the golden", same(proposed, "managed") && proposed.lines.length > 0, proposed.lines.slice(0, 3));
  }

  /* ---------- what a shadow log covers ---------- */
  {
    // A seeded generator (mulberry32), so that a run can be repeated.
    const random = seeded(212);
    const compared = (r) => r.lines.filter((l) => l.event === "chain_reader_shadow" && l.match !== null).map((l) => `${l.chain} ${l.label}`);
    const whole = new Set(compared(await ask({ mode: "shadow", options: { record, random, limits: { maxShadowReads: 1000, shadowMs: 20000 } } })));
    const seen = new Set(), sizes = [];
    for (let i = 0; i < 40; i++) { const c = compared(await ask({ mode: "shadow", options: { record, random, limits: { shadowMs: 20000 } } })); sizes.push(c.length); c.forEach((x) => seen.add(x)); }
    const never = [...whole].filter((x) => !seen.has(x));
    check(`/api/defi shadow: one request compares a sample (at most ${Math.max(...sizes)} of ${whole.size} kinds of read), and forty requests for the same wallet compare every one, health factor inputs included`,
      Math.max(...sizes) <= 24 && whole.size > 40 && never.length === 0 && ["0x374c49b4", "0x41976e09", "0x2b92a07d", "0x042e02cf"].every((s) => [...whole].some((x) => x.endsWith(s))), [whole.size, never]);
  }

  /* ---------- on ---------- */
  {
    const r = await ask({ mode: "on" });
    check("/api/defi on: the same numbers on five chains, read from the nodes", numbers(r) === GOLDEN.managed.body && sources(r).every((s, i) => JSON.stringify(s) === JSON.stringify({ requested: "chain_reader", effective: `fx-a:${IDS[i]}` })) && r.json.chains.every((c) => !("unverified_source" in c)) && r.lines.length === 0, [sources(r), r.lines]);
    check(`/api/defi on: no contract read went to a legacy provider (${r.hits.filter(isNode).length} node requests; ${r.hits.length} in all, ${(await ask()).hits.length} with the flag absent)`, !r.hits.some((h) => !isNode(h) && (h.method === "eth_call" || (h.host.includes(".public.") && h.method !== "batch:eth_getLogs"))), r.hits.filter((h) => !isNode(h)));
    const standby = await ask({ mode: "on", nodes: (p) => (p === "fx-a" ? { endpoint: { wrongNetwork: true } } : {}) });
    check("/api/defi on: a primary on another network is never used; the standby gives the same numbers", numbers(standby) === GOLDEN.managed.body && sources(standby).every((s, i) => s.effective === `fx-b:${IDS[i]}`) && !standby.hits.some((h) => h.host.startsWith("fx-a") && h.method === "eth_call"), sources(standby));

    const down = await ask({ mode: "on", nodes: () => ({ down: true }) });
    check("/api/defi on, no node answers: the legacy numbers, with the legacy source and the reason", numbers(down) === GOLDEN.managed.body && sources(down).every((s) => s.requested === "chain_reader" && s.effective === "legacy_public" && s.reason === "unavailable"), sources(down));
    const oneDown = await ask({ mode: "on", nodes: (_p, id) => (id === "base" ? { down: true } : {}) });
    check("/api/defi on, one chain's nodes are down: only that chain is served by the legacy path", numbers(oneDown) === GOLDEN.managed.body && sources(oneDown).map((s) => s.effective).join() === "fx-a:ethereum,fx-a:optimism,fx-a:arbitrum,legacy_public,fx-a:polygon", sources(oneDown));
    const empty = await ask({ mode: "on", database: new D1("./migrations") });
    check("/api/defi on, against the seeded registry with nothing enrolled: the legacy numbers, reason no_routable_endpoint, logged once per chain", numbers(empty) === GOLDEN.managed.body && sources(empty).every((s) => s.reason === "no_routable_endpoint") && empty.lines.filter((l) => l.event === "chain_reader_fallback" && l.reason === "no_routable_endpoint").length === 5, [sources(empty), empty.lines]);
    const two = await ask({ mode: "on", flags: { CHAIN_READER_CHAINS: "base" } });
    check("/api/defi on for one chain: the other rows keep their bytes and have no source", numbers(two) === GOLDEN.managed.body && two.json.chains.filter((c) => "source" in c).map((c) => c.chain).join() === "base", sources(two));

    const enrolled = await ask({ mode: "on", env: { ETHERSCAN_API_KEY: "fixture" } });
    check("/api/defi on, nodes only in the registry and none in RPC_URL_<chainId>: the same numbers, LP value included", numbers(enrolled) === GOLDEN.managed.body && sources(enrolled).every((s, i) => s.effective === `fx-a:${IDS[i]}` && !s.mixed), sources(enrolled));

    // Here the present path has no node to send a batch to, so its values come one by one from the explorer.
    const KEY_ONLY = { ETHERSCAN_API_KEY: "fixture" }, plain = await ask({ env: KEY_ONLY }), keyOnly = await ask({ mode: "on", env: KEY_ONLY, nodes: () => ({ down: true }) });
    // One field says more in `on`: the LP positions were tried on the nodes, and that failed. Without a reader they are never tried.
    const but = (json) => JSON.stringify(json, (k, v) => (k === "positionsAttempted" || k === "source" ? undefined : v));
    check("/api/defi on, no node answers and none is in RPC_URL_<chainId>: the numbers of the flag absent, the Morpho health factor included, from the explorer",
      but(keyOnly.json) === but(plain.json) && plain.json.healthSummary.complete === true && plain.json.chains[0].protocols.some((p) => p.protocol === "morpho-blue" && p.healthFactor > 0) && sources(keyOnly).every((s) => s.effective === "legacy_etherscan" && s.reason === "unavailable"),
      [sources(keyOnly), keyOnly.json.healthSummary]);
    const nobody = await ask({ mode: "on", env: KEY_ONLY, nodes: () => ({ down: true }), set: { etherscan: "down" } });
    check("…and with the explorer down as well: incomplete, and no debt is taken for none", nobody.json.chains.every((c) => c.protocols.find((p) => p.protocol === "aave-v3").readFailed) && nobody.json.healthSummary.complete === false, nobody.json.healthSummary);

    const pub = await ask({ mode: "on", env: PUBLIC_ONLY_ENV, nodes: () => ({ down: true }) });
    check("/api/defi on: values from the public RPC are named legacy_public and marked unverified_source", numbers(pub) === GOLDEN.managed.body && pub.json.chains.every((c) => c.source.effective === "legacy_public" && c.unverified_source === true), sources(pub));
  }

  /* ---------- the Morpho borrow events ---------- */
  {
    const isScan = (h) => isNode(h) && h.method === "eth_getLogs", explorer = (r) => r.hits.some((h) => h.method === "getLogs");
    const morpho = (r) => r.json.chains[0].protocols.find((p) => p.protocol === "morpho-blue");
    const eth = (r) => sources(r)[0], others = (r) => sources(r).slice(1).every((s, i) => JSON.stringify(s) === JSON.stringify({ requested: "chain_reader", effective: `fx-a:${IDS[i + 1]}` }));
    const r = await ask({ mode: "on" });
    check("Morpho on: the borrow events come from the node in one scan, and the explorer is not asked", r.hits.filter(isScan).length === 1 && !explorer(r) && morpho(r).hasPosition === true, r.hits.filter((h) => /getLogs/i.test(h.method)));

    // A node that lost its old events answers with none. That must not read as a wallet without debt.
    const none = () => ({ borrows: () => [] }), bad = [];
    for (const [k, logRow] of Object.entries({ "no first block declared": {}, "events from block 1 on": { earliest_block: 1 }, "a range that is too short": { earliest_block: 0, max_log_range: 20 } })) {
      const x = await ask({ mode: "on", nodes: none, database: await seedRegistry({ chains, capabilities: READS, logRow }) });
      if (x.hits.some(isScan) || numbers(x) !== GOLDEN.managed.body || eth(x).effective !== "legacy_etherscan" || eth(x).mixed !== true || eth(x).reason !== "no_routable_endpoint" || !others(x)) bad.push([k, eth(x)]);
    }
    check("Morpho on: a node that does not declare every event since the first block is not asked for them; the present path answers, and the contract reads stay with the node", bad.length === 0, bad);
    const wide = await ask({ mode: "on", database: await seedRegistry({ chains, capabilities: READS, logRow: { earliest_block: 0, max_log_range: 21 } }) });
    check("Morpho on: a declared range that just covers all blocks is enough", wide.hits.some(isScan) && !explorer(wide) && numbers(wide) === GOLDEN.managed.body, eth(wide));
    const second = await ask({ mode: "on", database: await seedRegistry({ chains, capabilities: READS, logRow: (p) => (p === "fx-b" ? { earliest_block: 0 } : { earliest_block: 1 }) }) });
    check("Morpho on: when only the standby has every event, only the standby is asked for them", second.hits.filter(isScan).map((h) => h.host.split(".")[0]).join() === "fx-b-ethereum" && !explorer(second) && numbers(second) === GOLDEN.managed.body, eth(second));
    const noRow = await ask({ mode: "on", database: await seedRegistry({ chains }) });
    check("Morpho on: without a route for events only that read goes to the present path", numbers(noRow) === GOLDEN.managed.body && eth(noRow).effective === "legacy_etherscan" && noRow.hits.some((h) => h.host === "fx-a-ethereum.node.test.invalid" && h.method === "eth_call") && !noRow.hits.some((h) => h.host.includes(".public.")), eth(noRow));

    const odd = { "another wallet's events": (a) => borrowLogs(a).map((l) => ({ ...l, topics: [l.topics[0], l.topics[1], "0x" + "cd".repeat(20).padStart(64, "0"), l.topics[3]] })),
      "events of another contract": (a) => borrowLogs(a).map((l) => ({ ...l, address: "0x" + "9".repeat(40) })),
      "events of a later block": (a) => borrowLogs(a).map((l) => ({ ...l, blockNumber: "0x63" })), "no list": () => null };
    const wrong = [];
    for (const [k, borrows] of Object.entries(odd)) { const x = await ask({ mode: "on", nodes: () => ({ borrows }) }); if (numbers(x) !== GOLDEN.managed.body || eth(x).effective !== "legacy_etherscan" || !explorer(x)) wrong.push([k, eth(x)]); }
    check(`Morpho on: ${Object.keys(odd).join(", ")}: refused, and the present path answers`, wrong.length === 0, wrong);

    const lost = await ask({ mode: "on", nodes: () => ({ borrows: () => null }), set: { publicRpc: "down", etherscan: "down" } });
    check("Morpho on: events that nobody could read give an unread position, never a wallet without debt", morpho(lost).readFailed === true && morpho(lost).unknown === true && lost.json.healthSummary.complete === false, morpho(lost));
    const all = { record, limits: { maxShadowReads: 1000, shadowMs: 20000 } }, line = (x) => x.lines.filter((l) => l.event === "chain_reader_shadow" && l.label.startsWith("eth_getLogs"));
    const equal = await ask({ mode: "shadow", options: all }), fewer = await ask({ mode: "shadow", nodes: none, options: all });
    check("Morpho shadow: the events are compared, a node that lost them is a mismatch, and the answer is the present one", same(equal, "managed") && same(fewer, "managed") && line(equal).length === 1 && line(equal)[0].match === true && line(fewer)[0].match === false, [line(equal), line(fewer)]);
  }

  /* ---------- two requests at once ---------- */
  {
    // Three requests in one isolate: one whose nodes stand at the newest block, one whose nodes are three blocks
    // behind, and one, for another wallet, whose nodes are on another network, which switches its chains off.
    const OTHER = "0x" + "cd".repeat(20), w = createWorld({ chains }), KINDS = { up: {}, behind: { lag: 3 }, wrong: { wrongNetwork: true } }, bound = {}, seen = [];
    for (const [k, endpoint] of Object.entries(KINDS)) for (const id of IDS) for (const p of ["fx-a", "fx-b"]) {
      (bound[k] ||= {})[bindingOf(`${p}:${id}`)] = w.addNode(`${k}-${p}-${id}`, id, endpoint); w.state.node[`${k}-${p}-${id}`].delayMs = 2;
    }
    const one = async (k) => {
      const res = await handleDeFi(new Request(`https://x.test/api/defi?tier=1&wallet=${k === "wrong" ? OTHER : WALLET}`), { ...LEGACY_ENV, ...FLAGS, CHAIN_READER_MODE: "on", HEALTH_DB: db, ...bound[k] }, {}, { record, log: (l) => seen.push([k, l.reason]) });
      return stableBody(await res.text());
    };
    const blocks = (k) => [...new Set(w.hits.filter((h) => h.host.startsWith(k + "-") && h.block).map((h) => Number(h.block)))].join();
    globalThis.fetch = w.fetch;
    try {
      const names = Object.keys(KINDS), alone = [];
      for (const k of names) alone.push(await one(k));
      const at = names.map(blocks), logged = seen.splice(0).length;
      w.hits.length = 0;
      const together = await Promise.all(names.map(one));
      const src = (t) => JSON.parse(t).chains.map((c) => c.source.effective.split(":")[0]);
      check("requests at once never share a reader or a trace: each gives the bytes it gives alone, names its own source, logs its own reasons and reads at its own block",
        together.every((t, i) => t === alone[i]) && src(together[0]).every((s) => s === "fx-a") && src(together[1]).every((s) => s === "fx-a") && src(together[2]).every((s) => s.startsWith("legacy_"))
          && names.map(blocks).join("|") === at.join("|") && Number(at[0]) === Number(at[1]) + 3 && at[2] === "" && seen.length === logged && seen.length > 0 && seen.every(([k]) => k === "wrong") && seen.some(([, why]) => why === "wrong_network"),
        [together.map(src), names.map(blocks), at, seen.slice(0, 6)]);
    } finally { globalThis.fetch = realFetch; }
  }

  {
    // In shadow the comparisons wait in a queue. It belongs to one request.
    const w = createWorld({ chains }), bound = {}, lines = { right: [], wrong: [] };
    for (const k of Object.keys(lines)) for (const id of IDS) for (const p of ["fx-a", "fx-b"]) {
      (bound[k] ||= {})[bindingOf(`${p}:${id}`)] = w.addNode(`${k}-${p}-${id}`, id); Object.assign(w.state.node[`${k}-${p}-${id}`], { delayMs: 2, ...(k === "wrong" ? { callAnswer: () => "0x" + "7".padStart(64, "0").repeat(6) } : {}) });
    }
    globalThis.fetch = w.fetch;
    try {
      await Promise.all(Object.keys(lines).map((k) => handleDeFi(new Request(`https://x.test/api/defi?tier=1&wallet=${WALLET}`), { ...LEGACY_ENV, ...FLAGS, CHAIN_READER_MODE: "shadow", HEALTH_DB: db, ...bound[k] }, {}, { record, log: (l) => lines[k].push(l) })));
      const of = (k) => lines[k].filter((l) => l.event === "chain_reader_shadow" && l.label.startsWith("eth_call") && l.match !== null).map((l) => l.match);   // null: over the limit of reads
      check("two requests at once in shadow: each compares its own reads with its own nodes", of("right").length > 5 && of("right").every((m) => m === true) && of("wrong").length > 5 && !of("wrong").includes(true), [of("right"), of("wrong")]);
    } finally { globalThis.fetch = realFetch; }
  }

  /* ---------- the shared cache of Comet's market settings (DEFI_CACHE) ---------- */
  {
    const kvStub = () => { const m = new Map(); return { m, get: async (k, type) => (m.has(k) ? (type === "json" ? JSON.parse(m.get(k)) : m.get(k)) : null), put: async (k, v) => { m.set(k, v); } }; };
    const withKv = (kv, env = LEGACY_ENV) => ({ ...env, DEFI_CACHE: kv });
    // Token prices come from the price source on every path, keyed by token, so they are shared as before.
    const isPrice = (k) => k.startsWith("px:");
    const noReader = async (kv) => { globalThis.fetch = createWorld({ chains }).fetch; try { return JSON.stringify(await getAllDeFiPositions(withKv(kv), WALLET, TIER1)); } finally { globalThis.fetch = realFetch; } };
    // A node that is on the right network and reports a tenth of the liquidation factor.
    const lowFactor = (_p, id) => ({ callAnswer: ({ params: [{ to, data }] }) => {
      const v = contractAnswer({ id, index: IDS.indexOf(id) }, to, data);
      return data.startsWith("0xc8c7fe6b") ? v.slice(0, 2 + 5 * 64) + (85n * 10n ** 15n).toString(16).padStart(64, "0") + v.slice(2 + 6 * 64) : v;
    } });

    const kv = kvStub(), wrong = await ask({ mode: "on", env: withKv(kv), nodes: lowFactor });
    const after = await ask({ env: withKv(kv) });
    check("/api/defi on, then the flag absent on the same DEFI_CACHE: the golden bytes are back, although the nodes gave another factor", numbers(wrong) !== GOLDEN.managed.body && same(after, "managed"), after.body.slice(0, 300));
    const kv2 = kvStub(); await ask({ mode: "on", env: withKv(kv2), nodes: lowFactor });
    const keys = [...kv2.m.keys()], scan = await noReader(kv2);
    check("a scan without a reader (wallet score, alerts) is the same after a request in `on`, which stores nothing it read from a contract", keys.every(isPrice) && scan === await noReader(kvStub()), [keys, scan.slice(0, 300)]);

    const old = kvStub(), first = await ask({ env: withKv(old) }), again = await ask({ env: withKv(old) });
    check("with the flag absent the cache works as before: filled by the first scan, used by the second", same(first, "managed") && same(again, "managed") && old.m.size > 0 && again.hits.length < first.hits.length, [old.m.size, first.hits.length, again.hits.length]);
    for (const [k, v] of old.m) if (k.startsWith("comet:assets:")) old.m.set(k, JSON.stringify(JSON.parse(v).map((a) => ({ ...a, liquidateCf: 0.01 }))));
    const kept = JSON.stringify([...old.m]), routed = await ask({ mode: "on", env: withKv(old) });
    check("/api/defi on: an entry cached by the present path is neither used nor changed, so the named source gave every input", numbers(routed) === GOLDEN.managed.body && sources(routed).every((s, i) => s.effective === `fx-a:${IDS[i]}` && !s.mixed) && JSON.stringify([...old.m]) === kept, sources(routed));
    const pubKv = kvStub(); await ask({ mode: "on", env: withKv(pubKv, PUBLIC_ONLY_ENV), nodes: () => ({ down: true }) });
    const pub2 = await ask({ mode: "on", env: withKv(pubKv, PUBLIC_ONLY_ENV), nodes: (p) => (p === "fx-a" ? {} : { down: true }) });
    check("/api/defi on: a value from the public RPC is not carried unmarked into the next request", [...pubKv.m.keys()].every(isPrice) && pub2.json.chains.every((c) => c.source.effective.startsWith("fx-a:") && !c.unverified_source) && !pub2.hits.some((h) => h.host.includes(".public.") && h.method !== "batch:eth_getLogs"), sources(pub2));
  }

  /* ---------- a failed read is never no debt ---------- */
  {
    const outage = { publicRpc: "down", etherscan: "down" };
    const cases = {
      "nodes down, providers down": { nodes: () => ({ down: true }), set: outage },
      "nodes revert, providers down": { nodes: () => ({ callAnswer: () => null }), set: outage },
      "nodes answer 0x, providers down": { nodes: () => ({ callAnswer: () => "0x" }), set: outage },
      "nodes answer one word, providers down": { nodes: () => ({ callAnswer: () => "0x" + "0".repeat(64) }), set: outage },
    };
    const bad = [];
    for (const mode of ["on", "shadow"]) for (const [k, opts] of Object.entries(cases)) {
      const r = await ask({ mode, ...opts }), h = r.json.healthSummary;
      const aave = r.json.chains.map((c) => c.protocols.find((p) => p.protocol === "aave-v3"));
      if (h.band !== "unknown" || h.complete !== false || h.lowestHealthFactor !== null || !aave.every((p) => p.readFailed === true && !("debtUsd" in p))) bad.push([mode, k, h, aave[0]]);
    }
    check(`/api/defi: a debt that nobody could read is shown as unread, never as zero (${Object.keys(cases).length} outages, shadow and on)`, bad.length === 0, bad);
    const saved = await ask({ mode: "on", nodes: () => ({ callAnswer: () => "0x" }) });
    check("/api/defi on: a node that answers 0x does not hide a debt the legacy path can read", numbers(saved) === GOLDEN.managed.body && sources(saved).every((s) => s.reason === "empty_answer"), sources(saved));
  }

  /* ---------- the cost the contract states ---------- */
  {
    const cost = async (opts) => {
      let statements = 0;
      const counting = { prepare(q) { statements++; return db.prepare(q); } };
      const r = await ask({ ...opts, database: counting });
      return { statements, node: r.hits.filter(isNode).length, legacy: r.hits.filter((h) => !isNode(h)).length };
    };
    const on = await cost({ mode: "on" }), off = await cost({}), random = seeded(1718), shadow = [];
    for (let i = 0; i < 30; i++) shadow.push(await cost({ mode: "shadow", options: { record, random, limits: { shadowMs: 20000 } } }));
    const top = (k) => Math.max(...shadow.map((s) => s[k]));
    const doc = read("docs/data-contracts/chain-reader.md"), row = (name) => (doc.match(new RegExp(`^\\| \`${name}\` \\|(.*)\\|$`, "m"))?.[1] ?? "").split("|").map((c) => Number(c.replace(/[^0-9]/g, "")));
    const said = { off: row("off"), shadow: row("shadow"), on: row("on") };
    check(`the contract states the measured cost of a five-chain request (on: ${on.statements} database statements and ${on.node} node requests; shadow: up to ${top("statements")} and ${top("node")})`,
      said.off.join() === [0, 0, off.legacy].join() && off.statements === 0 && said.on.join() === [on.statements, on.node, on.legacy].join()
      && said.shadow[0] === top("statements") && said.shadow[1] === top("node") && said.shadow[2] === off.legacy, [said, on, off, shadow]);
  }

  /* ---------- the wiring ---------- */
  {
    const defi = read("worker/lib/defi.js"), morpho = read("worker/lib/morpho.js");
    const direct = [defi, morpho].flatMap((s) => s.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && /https?:\/\/|\bfetch\(|scoringFetch|nodeRpc\(/.test(l)));
    check("the lending modules call no provider URL themselves", direct.length === 0, direct);
    const calls = [defi, morpho].flatMap((s) => [...s.matchAll(/(?:await |=> |\n\s+|\? |return )(ethCall|nodeRpcBatch|readMany)\((?:[^()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*\)/g)].map((m) => m[0]));
    const without = calls.filter((c) => !/\bctx\)$/.test(c) && !c.includes("eth_getLogs"));
    without.push(...(/discoverMarkets\(chain, env, wallet, ctx\)/.test(morpho) && /reader\.logs\(/.test(morpho) ? [] : ["the Morpho log scan"]));
    check(`every contract read of the lending modules is handed the reader (${calls.length} calls; and the Morpho log scan)`, calls.length >= 24 && without.length === 0, without);
    check("the route passes no reader option, so nothing but the three variables and the record can switch it on", /return handleDeFi\(request, env, corsHeadersFor\(request, env\)\);/.test(read("worker/index.js")) && !/CHAIN_READER/.test(read("wrangler.jsonc")));
  }
}
