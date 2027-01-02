// Capability router over the registry (#205, interface slice).
//
// Fixture registry (synthetic chain `fixture-evm`, providers `fx-*`) with
// stub adapters per endpoint. Checks that the router only selects endpoints
// verified for the operation's capability, in registry order; falls back on
// transient errors only and only to endpoints verified for the same
// capability; reports wrong-network answers; records the answering endpoint
// and every attempt; and never serves a simulator in production.
//
// Also a ratchet for "no module outside worker/lib/chain/ constructs a
// provider URL": the modules that still do are listed; any new one fails.
import fs from "node:fs";
import path from "node:path";
import { D1 } from "./d1.mjs";
import { loadRegistry } from "../worker/lib/provider-registry.js";
import { defineAdapter, ChainError } from "../worker/lib/chain/interface.js";
import { createRouter } from "../worker/lib/chain/router.js";
import { healthGate } from "../worker/lib/chain/health.js";
import { runConformance } from "./chain-conformance.mjs";
import { explorerUrl, moralisUrl } from "../worker/lib/chain/managed-urls.js";
import { ownNodeChecks } from "./lib/own-node-checks.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const G = "0x" + "11".repeat(32);
const db = new D1("./migrations");
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();

await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at)
           VALUES ('fixture-evm','evm','eip155:999999001',?,'FIX',0,0)`, G);
const provider = (id, kind = "https_rpc") => run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, ?, 'designated_owner', 0, 0)`, id, id, kind);
const endpoint = (id, prov, priority, state = "serving") => run(
  `INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
   VALUES (?, ?, 'fixture-evm', ?, ?, ?, 'eip155:999999001', ?, 'pass', 0, 0)`, id, prov, priority, state, state === "shadow" ? 0 : 10000, G);
const cap = (ep, c, state = "verified") => run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES (?, ?, ?)`, ep, c, state);

for (const p of ["fx-a", "fx-b", "fx-c", "fx-shadow"]) await provider(p);
await provider("fx-sim", "simulator");
await endpoint("A", "fx-a", 10); await endpoint("B", "fx-b", 20); await endpoint("C", "fx-c", 30);
await endpoint("S", "fx-shadow", 1, "shadow"); await endpoint("SIM", "fx-sim", 0);
for (const e of ["A", "B", "C", "S", "SIM"]) { await cap(e, "latest_block"); await cap(e, "state_at_block"); }
await cap("B", "finalized_block"); await cap("C", "finalized_block");
await cap("A", "finalized_block", "declared");       // declared, not verified: must never serve finalized
await cap("C", "archive"); await run("UPDATE provider_endpoint_capabilities SET earliest_block = 0 WHERE endpoint_id='C' AND capability='archive'");

const registry = await loadRegistry(db);
const H = (n) => "h" + n;
const calls = [];
function stub(id, behaviour = {}) {
  return defineAdapter({ id, operations: {
    async identifyNetwork() { return { value: { networkId: "eip155:999999001", genesisHash: G } }; },
    async getHead({ tag }) {
      calls.push(id + ":getHead:" + tag);
      if (behaviour.head) behaviour.head();
      const n = tag === "finalized" ? 90 : 100;
      return { value: { number: n, hash: H(n) }, block: { number: n, hash: H(n) }, finality: tag };
    },
    async getBalanceAt(r) {
      calls.push(id + ":getBalanceAt");
      if (behaviour.balance) behaviour.balance();
      return { value: "42", block: { number: r.block, hash: H(r.block) }, finality: "at_block" };
    },
  } });
}
const fail = (code) => () => { throw new ChainError(code, "stub"); };

(async () => {
  // Conformance kit runs unchanged on a router-facing stub too.
  for (const r of await runConformance({ name: "router stub A", adapter: stub("A"), fixture: {
    network: { networkId: "eip155:999999001", genesisHash: G }, head: { number: 100, hash: H(100) }, finalized: { number: 90, hash: H(90) },
    block: { number: 1, hash: "n/a", parentHash: "n/a" },
  } })) if (!/getBlock/.test(r.name)) check(r.name, r.ok, r.detail);

  calls.length = 0;   // the conformance run above used its own stub
  const adapters = { A: stub("A"), B: stub("B"), C: stub("C"), S: stub("S"), SIM: stub("SIM") };
  const router = createRouter({ registry, adapters });

  const latest = await router.read("fixture-evm", "getHead", { tag: "latest" });
  check("primary: latest head served by the highest-priority verified endpoint (A), not shadow or simulator",
    latest.ok && latest.endpointId === "A" && latest.routing.outcome === "served_by_primary", latest.routing);
  check("result records the answering endpoint and the attempt", latest.routing.attempts.length === 1 && latest.routing.attempts[0].endpointId === "A" && latest.attemptId, latest.routing);

  const fin = await router.read("fixture-evm", "getHead", { tag: "finalized" });
  check("capability: finalized read skips A (finalized only declared) and is served by B",
    fin.ok && fin.endpointId === "B" && fin.finality === "finalized" && fin.routing.capability === "finalized_block", fin.routing);
  check("capability: A was never asked for a finalized head", !calls.includes("A:getHead:finalized"), calls);

  const archive = await router.read("fixture-evm", "getBalanceAt", { address: "acct", block: 5, archive: true });
  check("capability: an archive read goes only to the archive-verified endpoint (C)", archive.ok && archive.endpointId === "C", archive.routing);

  // Fallback on transient errors, to the next endpoint verified for the same capability.
  const flaky = createRouter({ registry, adapters: { ...adapters, A: stub("A", { head: fail("timeout") }) } });
  const fb = await flaky.read("fixture-evm", "getHead", { tag: "latest" });
  check("fallback: A times out → served by B, outcome served_by_fallback",
    fb.ok && fb.endpointId === "B" && fb.routing.outcome === "served_by_fallback" && fb.routing.attempts.map((a) => a.code).join() === "timeout,", fb.routing);
  const finFlaky = createRouter({ registry, adapters: { ...adapters, B: stub("B", { head: fail("rate_limited") }) } });
  const ff = await finFlaky.read("fixture-evm", "getHead", { tag: "finalized" });
  check("fallback for finalized: B rate-limited → C (verified finalized), never A (declared only)",
    ff.ok && ff.endpointId === "C" && ff.routing.attempts.every((a) => a.endpointId !== "A"), ff.routing);

  // No fallback on non-transient errors.
  const broken = createRouter({ registry, adapters: { ...adapters, A: stub("A", { head: fail("malformed") }) } });
  const nb = await broken.read("fixture-evm", "getHead", { tag: "latest" });
  check("no fallback on malformed: the error is returned, not papered over", !nb.ok && nb.error.code === "malformed" && nb.routing.attempts.length === 1, nb.routing);
  calls.length = 0;
  const unsup = createRouter({ registry, adapters: { ...adapters, A: stub("A", { head: fail("unsupported") }) } });
  const nu = await unsup.read("fixture-evm", "getHead", { tag: "latest" });
  check("no fallback on unsupported: fails closed with the error, and B is never asked",
    !nu.ok && nu.error.code === "unsupported" && nu.routing.outcome === "all_failed" && nu.routing.attempts.length === 1 && !("value" in nu) && !calls.some((c) => c.startsWith("B:")),
    [nu.routing, calls]);
  // A finalized read with no endpoint verified for finalized_block is unavailable; it is never served as a latest head.
  const latestOnly = createRouter({ registry, adapters: { A: adapters.A } });
  const nf = await latestOnly.read("fixture-evm", "getHead", { tag: "finalized" });
  check("finalized read with only a finalized-declared endpoint → no_eligible_endpoint, never a latest head in its place",
    !nf.ok && nf.routing.outcome === "no_eligible_endpoint" && nf.routing.capability === "finalized_block" && !("value" in nf), nf.routing);

  // Wrong network is reported and skipped.
  const reported = [];
  const wrong = createRouter({ registry, adapters: { ...adapters, A: stub("A", { head: fail("wrong_network") }) }, onWrongNetwork: (id) => reported.push(id) });
  const wn = await wrong.read("fixture-evm", "getHead", { tag: "latest" });
  check("wrong network: reported for quarantine and the read continues on B", wn.ok && wn.endpointId === "B" && reported.join() === "A", [wn.routing, reported]);

  // All fail.
  const dead = createRouter({ registry, adapters: { A: stub("A", { head: fail("unavailable") }), B: stub("B", { head: fail("timeout") }), C: stub("C", { head: fail("unavailable") }) } });
  const nd = await dead.read("fixture-evm", "getHead", { tag: "latest" });
  check("all eligible endpoints fail → all_failed with every attempt, never a value",
    !nd.ok && nd.routing.outcome === "all_failed" && nd.routing.attempts.length === 3 && !("value" in nd), nd.routing);

  // Health and eligibility.
  const healthy = createRouter({ registry, adapters, isHealthy: (id) => id !== "A" });
  check("health: an unhealthy endpoint is skipped", (await healthy.read("fixture-evm", "getHead", { tag: "latest" })).endpointId === "B", null);
  const sick = [{ endpoint_id: "A", health: "unhealthy" }], head = async (o) => (await createRouter({ registry, adapters, isHealthy: healthGate(sick, o).isHealthy }).read("fixture-evm", "getHead", { tag: "latest" })).endpointId;
  check("health gate (#209): off by default the order is unchanged (A); switched on, unhealthy A is skipped (B)", await head() === "A" && await head({ enabled: true, unknown: "allow" }) === "B");
  {
    const t = (c) => "0x" + c.repeat(64), log = (topics) => ({ blockNumber: 1, blockHash: t("b"), logIndex: 0, topics });
    let given = [], asked = 0;
    const a = defineAdapter({ id: "fx-logs", operations: { getLogs: async () => { asked++; return { value: given, block: { number: 2, hash: t("d") } }; } } });
    const ask = (topics, logs) => { given = logs; return a.getLogs({ fromBlock: 1, toBlock: 2, topics }); };
    const good = await ask([t("1"), null, t("2")], [log([t("1"), t("9"), t("2").toUpperCase().replace("0X", "0x")])]), empty = await ask([t("1")], []);
    const ignored = await Promise.all([[t("1"), t("9"), t("3")], [t("4"), t("9"), t("2")], [t("1")], undefined].map((x) => ask([t("1"), null, t("2")], [log(x)])));
    check("getLogs with topics: matching events and none at all are answers; an event that does not match is refused from any adapter", good.ok && empty.ok && ignored.every((r) => !r.ok && r.error.code === "malformed" && r.error.detail === "log_outside_request"), [good, empty, ignored]);
    const anyOf = [[t("1"), t("2")]], either = await ask(anyOf, [log([t("1")]), log([t("2"), t("9")])]), neither = await ask(anyOf, [log([t("1")]), log([t("3")])]);
    check("getLogs with a list of topics: any of them matches, another one is refused", either.ok && either.value.length === 2 && !neither.ok && neither.error.detail === "log_outside_request", { either, neither });
    const before = asked, bad = await Promise.all([[], "0x1", [""], [7], [t("1"), undefined], [1, 2, 3, 4, 5].map(() => null), [[]], [[t("1"), null]]].map((x) => ask(x, [])));
    check("getLogs with a malformed topic filter is not sent", asked === before && bad.every((r) => !r.ok), bad);
    const count = asked, strange = [];
    for (const extra of [{ topic: t("1") }, { blockHash: t("d") }, { address: "" }, { address: [t("1")] }, { address: 7 }]) strange.push(await a.getLogs({ fromBlock: 1, toBlock: 2, ...extra }));
    given = [];
    const unset = await a.getLogs({ fromBlock: 1, toBlock: 2, address: undefined, topics: undefined });
    check("getLogs with a field nobody applies, or an address that is none, is not sent; a field left undefined is no filter", strange.every((r) => !r.ok && r.error.code === "malformed") && unset.ok && asked === count + 1, { strange, unset });
  }
  const none = await router.read("fixture-evm", "getLogs", { fromBlock: 1, toBlock: 2 });
  check("no endpoint verified for logs → no_eligible_endpoint (unavailable, not empty)",
    !none.ok && none.routing.outcome === "no_eligible_endpoint" && none.error.code === "unavailable", none.routing);
  const testProfile = createRouter({ registry, adapters, profile: "test" });
  check("simulator: excluded in production, eligible in the test profile",
    latest.endpointId !== "SIM" && (await testProfile.read("fixture-evm", "getHead", { tag: "latest" })).endpointId === "SIM", null);
  check("unknown chain → no_eligible_endpoint", (await router.read("nope", "getHead", { tag: "latest" })).routing.outcome === "no_eligible_endpoint", null);
  let threw = false; try { await router.read("fixture-evm", "sendRawTransaction", {}); } catch { threw = true; }
  check("router refuses a non-read operation", threw, null);

  // Ratchet: provider URLs are built only under worker/lib/chain/. providers.js left the list with #1722.
  // The three that remain: chains.js holds explorer API constants; etherscan-legacy.js (moved out of index.js,
  // #532) and nft.js call Etherscan and Moralis directly. The list may only shrink.
  const KNOWN = new Set(["worker/lib/chains.js", "worker/lib/etherscan-legacy.js", "worker/lib/nft.js"]);
  const offenders = [];
  const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (p.endsWith(".js")) {
    const s = fs.readFileSync(p, "utf8");
    if (/https:\/\/\$\{[^}]*alchemy|\.g\.alchemy\.com|deep-index\.moralis\.io|api\.etherscan\.io\/v2/.test(s) && !p.startsWith("worker/lib/chain/")) offenders.push(p);
  } } };
  walk("worker");
  const unexpected = offenders.filter((p) => !KNOWN.has(p));
  check("ratchet: no new module outside worker/lib/chain/ builds a provider URL", unexpected.length === 0, offenders);
  console.log(`  (known legacy URL builders pending the compatibility layer: ${offenders.filter((p) => KNOWN.has(p)).join(", ") || "none"})`);

  {
    // The addresses as providers.js built them before they moved (#1722).
    const eth = { chainId: 1, moralis: "eth" };
    check("managed URLs: the same bytes as before, with and without a query, and with a value that needs escaping",
      moralisUrl(eth, "/0xab/erc20") === "https://deep-index.moralis.io/api/v2.2/0xab/erc20?chain=eth" && moralisUrl(eth, "/0xab/erc20?limit=5") === "https://deep-index.moralis.io/api/v2.2/0xab/erc20?limit=5&chain=eth"
      && explorerUrl({ chainId: 8453 }, "k&y", { module: "account", page: 1, tag: "a b" }) === "https://api.etherscan.io/v2/api?chainid=8453&apikey=k%26y&module=account&page=1&tag=a+b", null);
  }

  await ownNodeChecks(check);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
