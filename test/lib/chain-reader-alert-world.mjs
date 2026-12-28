// Alert scans over simulated chains (#1720): the lending world of chain-reader-world.mjs with approval logs
// that belong to one block, so that a replaced block takes its logs with it. Etherscan and the fixture nodes
// read the same chains. Synthetic only; no message leaves the process.
import { D1, KV } from "../d1.mjs";
import { createChain, createClock } from "../sim/chain.mjs";
import { APPROVAL_TOPIC } from "../../worker/lib/approvals.js";
import { createWorld, LEGACY_ENV, TIER1, WALLET } from "./chain-reader-world.mjs";

export { TIER1, WALLET };
export const TOKEN = "0x" + "a1".repeat(20), HOOK = "https://hooks.example.com/alerts";
export const spender = (n) => "0x" + String(n).padStart(2, "0").repeat(20);
const word = (a) => "0x" + "0".repeat(24) + a.slice(2), hex = (n) => "0x" + n.toString(16);
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

/** Five chains of 200 blocks whose newest block is about now. Block 150 is final. */
export function alertChains() {
  return new Map(TIER1.map((c) => {
    const chain = createChain({ seed: "chain-reader-" + c.id, networkId: "eip155:" + c.chainId, clock: createClock(Math.floor(Date.now() / 1000) - 2400) });
    chain.advance(200); chain.finalize(150);
    return [c.id, chain];
  }));
}

export function createAlertWorld() {
  const w = createWorld({ chains: alertChains() }), { state, hits } = w, byBlock = new Map(), sent = [], ranges = [];
  const logsIn = (chainId, from, to) => {
    const out = [];
    for (let n = from; n <= Math.min(to, w.chains.get(chainId).head.number); n++) {
      const b = w.chains.get(chainId).blockByNumber(n);
      for (const [i, g] of (byBlock.get(b.hash) || []).entries()) out.push({ address: TOKEN, topics: [APPROVAL_TOPIC, word(WALLET), word(spender(g.to))], data: "0x" + "f".repeat(64), blockNumber: hex(n), blockHash: b.hash, logIndex: hex(i + g.shift), transactionHash: "0x" + g.tx.repeat(32), removed: false });
    }
    return out;
  };
  /** An approval in the block that has this height now. */
  function grant(chainId, block, { to = 1, tx = "7a", shift = 0 } = {}) {
    const h = w.chains.get(chainId).blockByNumber(block).hash;
    byBlock.set(h, [...(byBlock.get(h) || []), { to, tx, shift }]);
  }
  async function fetch(input, init) {
    const u = new URL(String(input?.url ?? input)), q = u.searchParams;
    if (u.href.startsWith(HOOK)) { sent.push(JSON.parse(init.body)); return J({ ok: true }); }
    const body = init?.body ? JSON.parse(init.body) : null;
    if (u.hostname === "api.etherscan.io" && state.etherscan !== "down") {
      const chainId = TIER1.find((c) => String(c.chainId) === q.get("chainid")).id;
      if (q.get("action") === "eth_blockNumber") { hits.push({ host: u.hostname, method: "eth_blockNumber" }); return J({ jsonrpc: "2.0", id: 1, result: hex(w.chains.get(chainId).head.number) }); }
      if (q.get("topic0") === APPROVAL_TOPIC) {
        hits.push({ host: u.hostname, method: "getLogs" }); ranges.push(["etherscan", chainId, Number(q.get("fromBlock")), Number(q.get("toBlock"))]);
        if (state.logs === "down") return J({ status: "0", message: "NOTOK", result: "Max rate limit reached" });
        return J({ status: "1", message: "OK", result: logsIn(chainId, Number(q.get("fromBlock")), Number(q.get("toBlock"))) });
      }
    }
    const own = u.hostname.match(/^([\w-]+)\.node\.test\.invalid$/), node = own && state.node[own[1]];
    if (node && !node.down && body?.method === "eth_getLogs") {
      const [f] = body.params, from = Number(f.fromBlock), to = Number(f.toBlock);
      hits.push({ host: u.hostname, method: body.method }); ranges.push(["node", node.chain.id, from, to]);
      if (node.logs === "down") return J({}, 503);
      if (f.topics?.[0] !== APPROVAL_TOPIC || f.topics[1] !== word(WALLET)) throw new Error("a log request without the filter of this wallet");
      return J({ jsonrpc: "2.0", id: body.id, result: node.logs === "unfiltered" ? [{ ...logsIn(node.chain.id, from, to)[0], topics: [APPROVAL_TOPIC, word(spender(9)), word(spender(1))] }] : logsIn(node.chain.id, from, to) });
    }
    return w.fetch(input, init);
  }
  return { ...w, fetch, grant, sent, ranges };
}

/** A member with one webhook and the given rules on WALLET. */
export async function alertDatabase(db = new D1("./migrations"), rules = [["r-app", "approval_change", {}], ["r-hf", "health_factor", { threshold: 3, direction: "below" }]]) {
  const now = Date.now(), run = (sql, ...b) => db.prepare(sql).bind(...b).run();
  await run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u1', ?, ?, ?)", WALLET, now, now);
  await run("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u1', 'plus', 'active', ?, ?)", now, now);
  await run("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('ch', 'u1', 'webhook', ?, 1, ?)", HOOK, now);
  await run("UPDATE alert_channels SET secret = 'synthetic-signing-secret' WHERE id = 'ch'");
  for (const [id, kind, params, cooldown = 0] of rules) await addRule(db, id, kind, params, cooldown);
  return db;
}
export const addRule = (db, id, kind, params = {}, cooldown = 0) => db.prepare(
  "INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, cooldown_secs, created_at, updated_at) VALUES (?, 'u1', ?, ?, ?, '[\"webhook\"]', ?, ?, ?)",
).bind(id, WALLET, kind, JSON.stringify(params), cooldown || 1, Date.now(), Date.now()).run();

/** One tick. The cooldown of a rule that waits less than a minute is over by the next one. */
export async function tick(scan, world, env, opts) {
  const real = globalThis.fetch;
  globalThis.fetch = world.fetch;
  try {
    await env.HEALTH_DB.prepare("UPDATE alert_rules SET last_fired_at = NULL WHERE cooldown_secs < 60").run();
    return await scan(env, { waitUntil() {} }, opts);
  } finally { globalThis.fetch = real; }
}
export const alertEnv = (db, more = {}) => ({ ...LEGACY_ENV, HEALTH_DB: db, DEFI_CACHE: new KV(), ...more });
const rows = async (db, sql) => (await db.prepare(sql).all()).results;
export const cursors = async (db, job = "approval-scan") => Object.fromEntries((await rows(db, `SELECT partition_key, cursor FROM job_checkpoints WHERE job = '${job}' ORDER BY partition_key`)).map((r) => [r.partition_key.split(":")[0], r.cursor]));
export const references = async (db) => Object.fromEntries((await rows(db, "SELECT id, last_value FROM alert_rules ORDER BY id")).map((r) => [r.id, r.last_value]));

/** What a scan does today: a first look, two approvals, a quiet tick, a failed log scan and its retry, no source at all. */
export async function presentStory(scan, { env = {}, db = null, options, nodes = () => {} } = {}) {
  const world = createAlertWorld(), d = await alertDatabase(db ?? undefined), e = alertEnv(d, env), out = [];
  nodes(world, e);
  const plain = (text) => text && text.replace(/\b1[789]\d{11}\b|\d{4}-\d\d-\d\dT[\d:.]+Z|(?:alc|dlv|evt)_[\w-]+/g, "<v>");
  const step = async (name, before = () => {}) => {
    await before(); world.hits.length = world.ranges.length = world.sent.length = 0;
    const r = await tick(scan, world, e, options);
    out.push({ name, fired: r.fired, processed: r.processed, outcome: r.outcome, live_read_refused: r.live_read_refused,
      requests: world.hits.filter((h) => !h.host.endsWith(".node.test.invalid")).map((h) => `${h.host} ${h.method}`), ranges: world.ranges.filter((x) => x[0] === "etherscan"),
      sent: world.sent.map((m) => plain(JSON.stringify(m))), cursors: await cursors(d), references: Object.fromEntries(Object.entries(await references(d)).map(([k, v]) => [k, plain(v)])) });
  };
  const eth = world.chains.get("ethereum"), base = world.chains.get("base");
  await step("first look");
  await step("two approvals", () => { eth.advance(10); base.advance(10); world.grant("ethereum", 205); world.grant("base", 207, { to: 2, tx: "7b" }); });
  await step("quiet", () => eth.advance(3));
  await step("log scan fails", () => { eth.advance(5); world.grant("ethereum", 216, { to: 3, tx: "7c" }); world.state.logs = "down"; });
  await step("and is read again", () => { world.state.logs = "ok"; });
  await step("no source", () => { world.state.etherscan = world.state.publicRpc = "down"; });
  return out;
}
