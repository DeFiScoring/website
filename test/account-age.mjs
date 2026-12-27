/* The wallet's age (pillar `account_age`): who is asked for the first transaction and how often, what a
 * chain that was not read does to the date and its sentence, and which scans are stored.
 *
 * The real worker code. Only `fetch` is a stand-in: it answers as the explorer, as the node and, for a
 * whole scan, as the other sources. The pauses run on a clock of their own. The refusals are the texts of
 * the explorer's documentation. Synthetic dates; nothing reaches the network.
 */
import fs from "node:fs";
import vm from "node:vm";
import { D1, KV } from "./d1.mjs";
import { CHAINS } from "../worker/lib/chains.js";
import { explorerRefusal, getFirstTxTimestamp, getFirstTxTimestamps, EXPLORER_RETRY } from "../worker/lib/providers.js";
import { computeWalletScore, pillarAccountAge } from "../worker/lib/score.js";
import { failedInputs } from "../worker/lib/score-inputs.js";
import { withScoringBudget } from "../worker/lib/scoring-fetch.js";
import { scoreAndPersistWallet } from "../worker/handlers/wallet-score.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const eq = (name, got, want) => check(name, same(got, want), { got, want });
let unhandled = 0;
process.on("unhandledRejection", () => { unhandled++; });

const W = "0x" + "11".repeat(20), ORIGIN = "https://defiscoring.com";
const TIER1 = CHAINS.filter((c) => c.tier === 1), IDS = TIER1.map((c) => c.id);
const [ETH, OP, ARB, BASE, POL] = IDS, GNOSIS = CHAINS.find((c) => c.id === "gnosis");
const secondsAgo = (days) => Math.floor(Date.now() / 1000) - days * 86400;

const TEXT = {
  busy: "Max rate limit reached",
  spent: "Max daily rate limit reached. 100000 (100%) of 100000 day/limit",
  plan: "Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage.",
  other: "Invalid API Key",
};

/* ---------- the stand-in ---------- */

// What a chain answers. The explorer: the days since the first transaction, null for a chain without one, a
// key of TEXT, { http } or { result }, and a list for one answer per try (the last one stays). The node: the
// same for `from` and `to`, or { http }. "hangs" never answers, { after, then } answers late. A chain not
// named has no transactions. `unread` names the chains whose balances or lending positions give no answer.
let explorer, node, holds, others, noBalances, noLending, noVotes, sent, clock, waits;
const realWait = EXPLORER_RETRY.wait;
EXPLORER_RETRY.wait = async (ms) => { waits.push(ms); clock += ms; };

function world(w = {}) {
  ({ explorer = {}, node = null, holds = true, others = "up" } = w);
  ({ balances: noBalances = [], lending: noLending = [], votes: noVotes = false } = w.unread || {});
  sent = []; waits = []; clock = 0;
  return { ETHERSCAN_API_KEY: "synthetic", ...(node ? { ALCHEMY_KEY: "synthetic" } : {}), DEFI_CACHE: w.cache || new KV() };
}

const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
// Node does not wait for a timeout signal alone, so the open request keeps it running.
const hang = (init) => new Promise((_, fail) => {
  const open = setInterval(() => {}, 1000);
  init.signal.addEventListener("abort", () => { clearInterval(open); fail(init.signal.reason); });
});

function explorerSays(a, init) {
  if (a === null) return J({ status: "0", message: "No transactions found", result: [] });
  if (typeof a === "number") return J({ status: "1", message: "OK", result: [{ timeStamp: String(secondsAgo(a)) }] });
  if (a === "hangs") return hang(init);
  if (a.after) return new Promise((go) => { setTimeout(go, a.after); }).then(() => explorerSays(a.then, init));
  if (a.http) return new Response("", { status: a.http });
  if (a.result) return J({ status: "1", message: "OK", result: a.result });
  if (!TEXT[a]) throw new Error("no such answer: " + JSON.stringify(a));
  return J({ status: "0", message: "NOTOK", result: TEXT[a] });
}
function nodeSays(a) {
  if (a == null) return { result: { transfers: [] } };
  if (typeof a === "number") return { result: { transfers: [{ metadata: { blockTimestamp: new Date(secondsAgo(a) * 1000).toISOString() } }] } };
  return a;
}

const ZEROS = "0x" + "0".repeat(64 * 6);   // enough words for every contract read of a scan: no position
// The worker takes any error for a failed read, so a mistake in here is written down as well.
const mistakes = [];
globalThis.fetch = (input, init = {}) => answer(input, init).catch((e) => {
  if (e?.name !== "TimeoutError" && e?.name !== "AbortError") mistakes.push(String(e));
  throw e;
});
async function answer(input, init) {
  const url = new URL(String(input?.url || input)), q = url.searchParams, host = url.hostname;
  const rpc = typeof init.body === "string" && host.endsWith(".g.alchemy.com") ? JSON.parse(init.body) : null;
  if (host === "api.etherscan.io" && q.get("action") === "txlist") {
    const chain = CHAINS.find((c) => String(c.chainId) === q.get("chainid")).id;
    const script = [explorer[chain] ?? null].flat(), tries = sent.filter((s) => s.to === "explorer" && s.chain === chain).length;
    sent.push({ to: "explorer", chain, at: clock });
    return explorerSays(script[Math.min(tries, script.length - 1)], init);
  }
  if (Array.isArray(rpc) && rpc[0].method === "alchemy_getAssetTransfers") {
    const chain = CHAINS.find((c) => host === `${c.alchemy}.g.alchemy.com`).id, says = node[chain] ?? {};
    sent.push({ to: "node", chain, at: clock, rpc });
    if (says === "hangs") return hang(init);
    if (says.http) return new Response("", { status: says.http });
    return J(rpc.map((c) => ({ jsonrpc: "2.0", id: c.id, ...nodeSays(c.params[0].fromAddress ? says.from : says.to) })));
  }
  sent.push({ to: "other" });
  if (others === "down") return new Response("", { status: 503 });
  const at = CHAINS.find((c) => (host === "api.etherscan.io" ? String(c.chainId) === q.get("chainid") : host === `${c.alchemy}.g.alchemy.com`))?.id;
  const kind = [rpc].flat()[0]?.method || q.get("action");
  if (at && ({ balance: noBalances, tokentx: noBalances, eth_getBalance: noBalances, alchemy_getTokenBalances: noBalances, eth_call: noLending }[kind] || []).includes(at)) return new Response("", { status: 503 });
  if (noVotes && host === "hub.snapshot.org") return new Response("", { status: 503 });
  if (rpc) {
    const answers = { eth_getBalance: holds && host.startsWith("eth-") ? "0xde0b6b3a7640000" : "0x0",
      alchemy_getTokenBalances: { tokenBalances: [] }, eth_call: ZEROS, eth_getLogs: [] };
    const one = (c) => ({ jsonrpc: "2.0", id: c.id, result: answers[c.method] });
    return J(Array.isArray(rpc) ? rpc.map(one) : one(rpc));
  }
  if (host === "api.etherscan.io") {
    if (q.get("action") === "balance") return J({ status: "1", message: "OK", result: holds && q.get("chainid") === "1" ? "1000000000000000000" : "0" });
    if (q.get("action") === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: ZEROS });
    return J({ status: "0", message: "No records found", result: [] });
  }
  if (host === "api.coingecko.com" && url.pathname.endsWith("/simple/price")) return J({ ethereum: { [q.get("vs_currencies") || "usd"]: 3000 } });
  if (host === "hub.snapshot.org") return J({ data: { votes: [] } });
  return J({});
}

const asked = (to) => sent.filter((s) => s.to === to).map((s) => s.chain);
const daysOf = (r) => (r.firstTxAt == null ? null : Math.floor((Date.now() - r.firstTxAt) / 86400000));
const read = (list) => list.map((r) => (r.ok ? daysOf(r) : `not read: ${r.refusal}`));   // one word per chain, in order

/* ---------- which refusal it is ---------- */

for (const [answer, want] of [
  ["Max rate limit reached", "busy"],
  ["Max rate limit reached, please use API Key for higher rate limit", "busy"],
  ["Max calls per sec rate limit reached (5/sec)", "busy"],
  [{ http: 429 }, "busy"],
  ["Max daily rate limit reached. 100000 (100%) of 100000 day/limit", "spent"],
  ["Community Free API limit reached. The limit resets at 00:00 UTC", "spent"],
  ["Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage. Synthetic remainder.", "plan"],
  ["Invalid API Key", null],
  ["Query Timeout occured. Please select a smaller result dataset", null],
  [{ http: 503 }, null],
]) {
  TEXT.now = answer;
  const env = world({ explorer: { [ETH]: answer.http ? answer : "now" } });
  const r = await getFirstTxTimestamp(TIER1[0], env, W);
  check(`explorer says ${answer.http ? "HTTP " + answer.http : `"${answer}"`}: ${want || "none of the three"}`,
    r.ok === false && r.firstTxAt === null && typeof r.error === "string" && r.refusal === want, r);
}
eq("the same text for a contract read is the same refusal", explorerRefusal(new Error("etherscan-rpc: " + TEXT.busy)), "busy");
eq("a refusal by another provider, or no error at all, is none of them",
  [new Error("alchemy http 429"), new Error("alchemy: " + TEXT.busy), new Error("subrequest_budget_exhausted"), undefined].map(explorerRefusal), [null, null, null, null]);
const inDays = (days) => String(secondsAgo(-days));
for (const [name, result] of [["a text instead of the list", "synthetic"], ["a transaction without its time", [{ hash: "0x1" }]], ["a time of zero", [{ timeStamp: "0" }]],
  ["a time ten days ahead", [{ timeStamp: inDays(10) }]], ["a time in milliseconds", [{ timeStamp: secondsAgo(400) + "000" }]], ["a time in microseconds", [{ timeStamp: secondsAgo(400) + "000000" }]]]) {
  const r = await getFirstTxTimestamp(TIER1[0], world({ explorer: { [ETH]: { result } } }), W);
  check(`${name} is a failed read, not "no history"`, r.ok === false && r.refusal === null, r);
}

/* ---------- several chains: who is asked, how often and when ---------- */
{
  let env = world({ explorer: { [ETH]: 900, [BASE]: 20 } });
  let r = await getFirstTxTimestamps(TIER1, env, W);
  eq("nothing refused: the dates in the order asked for", [r.map((x) => x.chain.id), read(r)], [IDS, [900, null, null, 20, null]]);
  eq("nothing refused: one request per chain, all at once, and no pause", [asked("explorer"), sent.every((s) => s.at === 0), waits], [IDS, true, []]);

  env = world({ explorer: { [ETH]: ["busy", 900], [BASE]: [{ http: 429 }, null] } });
  r = await getFirstTxTimestamps(TIER1, env, W);
  eq("busy, then an answer in the next second", read(r), [900, null, null, null, null]);
  eq("only the refused chains are asked again, one after the other", sent.slice(5), [{ to: "explorer", chain: ETH, at: 1100 }, { to: "explorer", chain: BASE, at: 1450 }]);

  env = world({ explorer: { [ETH]: ["busy", "busy", 900], [OP]: ["busy", null], [ARB]: ["busy", "plan"] } });
  r = await getFirstTxTimestamps(TIER1, env, W);
  eq("the second time only what is still busy is asked", [read(r), asked("explorer").slice(5)], [[900, null, "not read: plan", null, null], [ETH, OP, ARB, ETH]]);

  env = world({ explorer: Object.fromEntries(IDS.map((id) => [id, "busy"])) });
  r = await getFirstTxTimestamps(TIER1, env, W);
  eq("busy all the time: no chain is read, and each says so", read(r), IDS.map(() => "not read: busy"));
  eq("busy all the time: three rounds and no more", asked("explorer"), [...IDS, ...IDS, ...IDS]);
  const again = sent.slice(5).map((s) => s.at);
  check("a try after a refusal falls into a later second, and no second gets more than three of them",
    again[0] >= 1000 && again.every((t) => again.filter((u) => u >= t && u < t + 1000).length <= 3), again);
  check("the pauses of the longest case stay inside the limit for the whole lookup",
    waits.reduce((a, b) => a + b, 0) === 5000 && EXPLORER_RETRY.limitMs === 6000, { waits, limit: EXPLORER_RETRY.limitMs });

  for (const answer of ["spent", "plan", "other", { http: 503 }, { result: "synthetic" }]) {
    env = world({ explorer: { [ETH]: answer, [OP]: 20 } });
    r = await getFirstTxTimestamps(TIER1, env, W);
    check(`${JSON.stringify(answer)} is not asked again: the next second would change nothing`,
      !r[0].ok && r[1].ok && same(asked("explorer"), IDS) && !waits.length, { r: read(r), sent, waits });
  }
}

/* ---------- the node as second source ---------- */
{
  const both = { from: 300, to: 900 };
  for (const answer of ["busy", "spent", "plan", { http: 503 }]) {
    const env = world({ explorer: { [ETH]: answer, [OP]: 20 }, node: { [ETH]: both } });
    const r = await getFirstTxTimestamps(TIER1, env, W);
    check(`explorer ${JSON.stringify(answer)}: the node is asked at once, for that chain only, and nothing waits`,
      same(read(r), [900, 20, null, null, null]) && same(asked("node"), [ETH]) && same(asked("explorer"), IDS) && !waits.length, { r: read(r), sent, waits });
  }
  const env = world({ explorer: { [ETH]: "busy" }, node: { [ETH]: both } });
  await getFirstTxTimestamps([TIER1[0]], env, W);
  const common = { fromBlock: "0x0", toBlock: "latest", category: ["external"], order: "asc", maxCount: "0x1", excludeZeroValue: false, withMetadata: true };
  eq("one batch of two calls: the oldest external transfer from the address and the oldest one to it",
    sent.find((s) => s.to === "node")?.rpc.map((c) => [c.method, c.params]),
    [["alchemy_getAssetTransfers", [{ ...common, fromAddress: W }]], ["alchemy_getAssetTransfers", [{ ...common, toAddress: W }]]]);

  for (const [name, says, want] of [
    ["the older direction counts, sent", { from: 900, to: 300 }, 900],
    ["the older direction counts, received", { from: 300, to: 900 }, 900],
    ["one direction empty: the date of the other", { from: null, to: 300 }, 300],
    ["both directions empty: no history", {}, null],
    ["one direction failed", { from: 900, to: { error: { code: -32000, message: "synthetic" } } }, "not read: busy"],
    ["no list of transfers", { from: 900, to: { result: {} } }, "not read: busy"],
    ["a transfer without its time", { from: 900, to: { result: { transfers: [{ hash: "0x1" }] } } }, "not read: busy"],
    ["a time that is no date", { from: { result: { transfers: [{ metadata: { blockTimestamp: "soon" } }] } } }, "not read: busy"],
    ["a time ten days ahead", { from: -10, to: 900 }, "not read: busy"],
    ["an error status", { http: 500 }, "not read: busy"],
  ]) {
    const env = world({ explorer: { [ETH]: "busy" }, node: { [ETH]: says } });
    eq(`the node: ${name}`, read(await getFirstTxTimestamps([TIER1[0]], env, W)), [want]);
  }
  eq("node and explorer both failed: only the busy explorer is asked again, the node once", [asked("explorer"), asked("node"), waits], [[ETH, ETH, ETH], [ETH], [1100, 1100]]);

  const left = await getFirstTxTimestamps([TIER1[1]], world({ explorer: { [OP]: "plan" }, node: { [OP]: { http: 500 } } }), W);
  check("left out by the plan, and the node failed: a failed read, not a chain nobody can read", !left[0].ok && left[0].refusal === null && !waits.length, left);
  for (const [name, says] of [["HTTP 403", { http: 403 }], ["no such method", { from: { error: { code: -32601, message: "synthetic" } }, to: { error: { code: -32601, message: "synthetic" } } }]]) {
    const both = await getFirstTxTimestamps([TIER1[1]], world({ explorer: { [OP]: "plan" }, node: { [OP]: says } }), W);
    check(`left out by the plan, and by the node as well (${name}): nobody here can read it`, !both[0].ok && both[0].refusal === "plan" && !waits.length, both);
    const busy = await getFirstTxTimestamps([TIER1[1]], world({ explorer: { [OP]: "busy" }, node: { [OP]: says } }), W);
    check(`...but a busy explorer stays a failed read (${name})`, busy[0].refusal === "busy", busy);
  }
  const none = await getFirstTxTimestamps([GNOSIS], world({ explorer: { gnosis: "plan" }, node: {} }), W);
  check("a chain the node does not serve is not asked there", none[0].refusal === "plan" && !asked("node").length, { none, sent });
}

/* ---------- the limits: the scheduled run's requests, and the time ---------- */
{
  const busy = Object.fromEntries(IDS.map((id) => [id, "busy"]));
  let budget = { limit: 3, used: 0 };
  let r = await withScoringBudget(budget, () => getFirstTxTimestamps(TIER1, world({ explorer: busy, node: {} }), W));
  check("the run's requests used up in the first round: no node, no pause, nothing more",
    r.every((x) => !x.ok) && sent.length === 3 && !asked("node").length && !waits.length, { r: read(r), sent, waits });
  budget = { limit: 6, used: 0 };
  r = await withScoringBudget(budget, () => getFirstTxTimestamps(TIER1, world({ explorer: busy }), W));
  check("used up while asking again: the lookup stops there", r.every((x) => !x.ok) && sent.length === 6 && budget.used === 6 && waits.length < 4, { r: read(r), sent, waits });

  const { wait, limitMs } = EXPLORER_RETRY;
  Object.assign(EXPLORER_RETRY, { wait: realWait, limitMs: 1000 });   // two thirds of a second for the node, also on a slow machine
  r = await getFirstTxTimestamps(TIER1, world({ explorer: { [ETH]: "hangs", [OP]: 20 }, node: { [ETH]: { to: 900 } } }), W);
  eq("an explorer that hangs leaves the node time to answer", read(r), [900, 20, null, null, null]);
  // One chain that hangs or is slow, and another one that was only busy. The pauses are the stand-in's.
  Object.assign(EXPLORER_RETRY, { wait, limitMs: 1500 });
  r = await getFirstTxTimestamps(TIER1, world({ explorer: { [ETH]: ["busy", 2294], [BASE]: "hangs", [POL]: 200 } }), W);
  eq("a chain that hangs does not keep the busy one from its next try", [read(r), asked("explorer").slice(5)], [[2294, null, null, "not read: null", 200], [ETH]]);
  r = await getFirstTxTimestamps(TIER1, world({ explorer: { [ETH]: ["busy", 2294], [BASE]: { after: 800, then: 3000 } } }), W);
  eq("a slow chain keeps its request until the limit", [read(r), asked("explorer").slice(5)], [[2294, null, null, 3000, null], [ETH]]);
  r = await getFirstTxTimestamps(TIER1, world({ explorer: { [ETH]: ["busy", 2294] }, node: { [ETH]: "hangs" } }), W);
  eq("a node that hangs does not keep the busy explorer from its next try", [read(r)[0], asked("explorer").slice(5)], [2294, [ETH]]);
  const t1 = performance.now();
  r = await getFirstTxTimestamps(TIER1, world({ explorer: { [ETH]: "hangs" }, node: { [ETH]: { to: 900 } } }), W);
  check("everything read: the lookup ends, and the request still open is given up", read(r)[0] === 900 && performance.now() - t1 < 1400, { r: read(r), took: performance.now() - t1 });
  Object.assign(EXPLORER_RETRY, { wait: realWait, limitMs: 100 });
  r = await getFirstTxTimestamps(TIER1, world({ explorer: { [ETH]: "hangs", [OP]: 20 } }), W);
  eq("without a node a chain that hangs is not read; the others keep their answers", read(r), ["not read: null", 20, null, null, null]);
  r = await getFirstTxTimestamps(TIER1, world({ explorer: { [ETH]: "hangs", [OP]: 20 }, node: { [ETH]: "hangs" } }), W);
  eq("a node that hangs as well ends with the limit", read(r), ["not read: null", 20, null, null, null]);
  const t0 = performance.now();
  r = await getFirstTxTimestamps(TIER1, world({ explorer: { [ETH]: "busy" } }), W);
  const took = performance.now() - t0;
  check("the limit ends a pause as well: 0.1 seconds, not 1.1", read(r)[0] === "not read: busy" && took < 1000, { took, r: read(r) });
  Object.assign(EXPLORER_RETRY, { wait, limitMs });
}

/* ---------- a whole scan: the date, the sentence, the failed inputs and what is stored ---------- */

const db = new D1("./migrations");
const rows = async () => (await db.prepare("SELECT account_age, score, source_json FROM health_scores WHERE wallet = ? ORDER BY rowid").bind(W).all()).results;
async function scan(env) {
  const before = (await rows()).length;
  const { result, persisted } = await scoreAndPersistWallet({ ...env, HEALTH_DB: db }, ORIGIN, W);
  const after = await rows(), age = result.pillars.account_age;
  return { result, age, stored: persisted === true && after.length === before + 1, row: after.at(-1), untouched: !persisted && after.length === before,
    failed: (result.inputs_failed || []).map((f) => (f.input === "account_age" && f.source === "first_tx" ? f.chain : f)) };
}
const unread = (reason, ...ids) => ids.map((chain) => ({ chain, reason }));
const UNKNOWN = "The age is unknown — neutral score.";

for (const [name, says, want, failed] of [
  ["every chain answered", { [ETH]: 400, [BASE]: 20 },
    { real: true, value: 85, chainsAnswered: 5, rationale: "400 days since first transaction (oldest on Ethereum)." }, []],
  ["no chain has a transaction", {},
    { real: true, value: 20, chainsAnswered: 5, rationale: "No transaction history found on any Tier-1 chain." }, []],
  ["no chain answered", Object.fromEntries(IDS.map((id) => [id, "busy"])),
    { real: false, value: 50, rationale: `No chain gave this wallet's transaction history. ${UNKNOWN}` }, [null]],
  ["one chain refused, a date from another", { [ETH]: "busy", [OP]: 20 },
    { real: true, value: 25, chainsAnswered: 4, chainsUnread: unread("read_failed", ETH),
      rationale: "At least 20 days since first transaction (oldest on Optimism). No answer from Ethereum." }, [ETH]],
  ["three chains without an answer", { [ETH]: 40, [OP]: { http: 503 }, [ARB]: "spent", [POL]: "busy" },
    { real: true, value: 50, chainsAnswered: 2, chainsUnread: unread("read_failed", OP, ARB, POL),
      rationale: "At least 40 days since first transaction (oldest on Ethereum). No answer from Optimism, Arbitrum One and Polygon." }, [OP, ARB, POL]],
  ["two chains the plan leaves out", { [ETH]: 120, [OP]: "plan", [BASE]: "plan" },
    { real: true, value: 50, chainsAnswered: 3, chainsUnread: unread("chain_not_scanned", OP, BASE),
      rationale: "At least 120 days since first transaction (oldest on Ethereum). Optimism and Base are not checked." }, []],
  ["one refused and one left out, on the second day", { [ETH]: "spent", [ARB]: 1, [BASE]: "plan" },
    { real: true, value: 25, chainsAnswered: 3, chainsUnread: [...unread("read_failed", ETH), ...unread("chain_not_scanned", BASE)],
      rationale: "At least 1 day since first transaction (oldest on Arbitrum One). No answer from Ethereum. Base is not checked." }, [ETH]],
  ["the top of the ladder, one chain refused and one left out", { [ETH]: "busy", [BASE]: "plan", [POL]: 1095 },
    { real: true, value: 100, chainsAnswered: 3, chainsUnread: [...unread("read_failed", ETH), ...unread("chain_not_scanned", BASE)],
      rationale: "At least 1095 days since first transaction (oldest on Polygon). No answer from Ethereum. Base is not checked." }, []],
  ["one day below the top, one chain refused", { [ETH]: "busy", [POL]: 1094 },
    { real: true, value: 85, chainsAnswered: 4, chainsUnread: unread("read_failed", ETH),
      rationale: "At least 1094 days since first transaction (oldest on Polygon). No answer from Ethereum." }, [ETH]],
  ["no date, two chains the plan leaves out", { [OP]: "plan", [BASE]: "plan" },
    { real: false, value: 50, chainsAnswered: 3, chainsUnread: unread("chain_not_scanned", OP, BASE),
      rationale: `No transactions found on Ethereum, Arbitrum One and Polygon. Optimism and Base are not checked. ${UNKNOWN}` }, [OP, BASE]],
  ["no date, one chain answered", { [ETH]: "busy", [OP]: "plan", [ARB]: "spent", [POL]: "other" },
    { real: false, value: 50, chainsAnswered: 1, chainsUnread: [...unread("read_failed", ETH), ...unread("chain_not_scanned", OP), ...unread("read_failed", ARB, POL)],
      rationale: `No transactions found on Base. No answer from Ethereum, Arbitrum One and Polygon. Optimism is not checked. ${UNKNOWN}` }, [ETH, OP, ARB, POL]],
]) {
  const s = await scan(world({ explorer: says })), a = s.age;
  const got = { real: a.real, value: a.value, ...(a.chainsAnswered === undefined ? {} : { chainsAnswered: a.chainsAnswered }),
    ...("chainsUnread" in a ? { chainsUnread: a.chainsUnread } : {}), rationale: a.rationale };
  eq(`scan, ${name}: value, chains and sentence`, [a.chainsQueried, got], [5, want]);
  check(`scan, ${name}: ${failed.length ? "partial and not stored" : "observed and stored"}`,
    same(s.failed, failed) && s.result.status === (failed.length ? "partial" : "observed") && (failed.length ? s.untouched : s.stored && s.row.account_age === want.value),
    { failed: s.failed, status: s.result.status, stored: s.stored });
}

{
  const left = await scan(world({ explorer: { [ETH]: 120, [OP]: "plan", [BASE]: "plan" } }));
  const full = await scan(world({ explorer: { [ETH]: 120 } }));
  const number = (s) => [s.result.score, s.result.coverage, s.result.score_band, s.age.value, s.age.ageDays, s.age.firstTxChain];
  eq("chains the plan leaves out do not move the score of a wallet with a known date", number(left), number(full));
  eq("a complete reading has the fields it always had, and no others", Object.keys(full.age),
    ["weight", "real", "value", "ageDays", "firstTxAt", "firstTxChain", "cached", "chainsQueried", "chainsAnswered", "rationale"]);

  // Every lookup refused, a node for all chains: the case that used to leave the history and the badge empty.
  const s = await scan(world({ explorer: Object.fromEntries(IDS.map((id) => [id, "busy"])), node: { [ETH]: { from: 2294, to: 2290 }, [OP]: { to: 20 } } }));
  check("scan, explorer busy, the node answers: the true age, complete and stored, without a pause",
    s.age.rationale === "2294 days since first transaction (oldest on Ethereum)." && !("chainsUnread" in s.age) && !s.failed.length && s.stored && !waits.length,
    { age: s.age, failed: s.failed, stored: s.stored, waits });
}

/* ---------- the kept record ---------- */
{
  const cache = new KV(), key = "age:v2:" + W, kept = async () => (await cache.get(key, "json")) || {};
  await cache.put("age:v1:" + W, JSON.stringify({ firstTxAt: secondsAgo(5) * 1000, chain: "Optimism" }));
  let a = await pillarAccountAge(world({ cache, explorer: { [ETH]: { http: 503 }, [OP]: 20, [BASE]: "plan" } }), W);
  check("an entry of the old kind may be a partial answer: it is not read, every chain is asked", same(asked("explorer"), IDS) && a.ageDays === 20 && a.cached === false, { a, sent });
  let k = await kept();
  eq("kept: the oldest date, its chain and the chains that answered", [daysOf(k), k.chain, k.chains], [20, "Optimism", [OP, ARB, POL]]);
  check("kept for 30 days", Math.abs(cache.exp.get(key) - Date.now() - 30 * 86400000) < 60000, cache.exp.get(key));

  cache.exp.set(key, Date.now() + 3600000);
  a = await pillarAccountAge(world({ cache, explorer: { [ETH]: "busy", [BASE]: "busy" } }), W);
  eq("next scan: only the chain without an answer is asked, not the one that the plan leaves out", [asked("explorer"), a.chainsQueried, a.chainsAnswered], [[ETH, ETH, ETH], 1, 0]);
  eq("still without them: the kept date, as a lower bound", [a.cached, a.rationale],
    [true, "At least 20 days since first transaction (oldest on Optimism). No answer from Ethereum. Base is not checked."]);
  eq("a scan without a new answer leaves the record as it was", await kept(), k);
  check("...and does not start its 30 days again", cache.exp.get(key) - Date.now() <= 3600000, cache.exp.get(key));

  a = await pillarAccountAge(world({ cache, explorer: { [ETH]: null, [BASE]: "plan" } }), W);
  eq("a chain that answers without a transaction completes the date and does not move it", [a.cached, a.chainsAnswered, a.rationale, (await kept()).chains],
    [true, 1, "At least 20 days since first transaction (oldest on Optimism). Base is not checked.", [ETH, OP, ARB, POL]]);

  await cache.delete("age:left-out:v1");
  a = await pillarAccountAge(world({ cache, explorer: { [BASE]: 2294 } }), W);
  k = await kept();
  eq("an older transaction on the last chain: the true age, and the record is complete", [asked("explorer"), a.cached, a.rationale, daysOf(k), k.chain, k.chains],
    [[BASE], false, "2294 days since first transaction (oldest on Base).", 2294, "Base", IDS]);
  a = await pillarAccountAge(world({ cache }), W);
  eq("a complete record: nothing is asked", [sent.length, a.cached, a.chainsQueried, a.chainsAnswered, a.rationale],
    [0, true, 0, 0, "2294 days since first transaction (oldest on Base)."]);

  await cache.put(key, JSON.stringify({ firstTxAt: secondsAgo(200) * 1000, chain: "Polygon" }));
  a = await pillarAccountAge(world({ cache }), W);
  eq("a record without the list of chains is complete", [sent.length, a.rationale], [0, "200 days since first transaction (oldest on Polygon)."]);

  for (const says of [{}, { [BASE]: "plan" }]) {
    const empty = new KV();
    await pillarAccountAge(world({ cache: empty, explorer: says }), W);
    check(`${says[BASE] ? "one chain left out" : "every chain answered"}, no transaction: nothing is kept about the wallet`, ![...empty.m.keys()].some((k) => k.includes(W)), [...empty.m]);
  }

  // A record that holds no possible date is not used. Its 30 days would otherwise be 30 days of a wrong age.
  for (const [name, at] of [["zero", 0], ["ten days ahead", secondsAgo(-10) * 1000], ["microseconds", secondsAgo(400) * 1e9]]) {
    const odd = new KV();
    await odd.put(key, JSON.stringify({ firstTxAt: at, chain: "Ethereum", chains: IDS }));
    a = await pillarAccountAge(world({ cache: odd, explorer: { [ETH]: 400 } }), W);
    eq(`a kept date that cannot be one (${name}) is not used`, [asked("explorer"), a.ageDays], [IDS, 400]);
  }
  a = await pillarAccountAge(world({ explorer: { [ETH]: { result: [{ timeStamp: String(secondsAgo(0) + 60) }] } } }), W);
  eq("a first transaction a minute ahead of our clock is 0 days old, not -1", [a.ageDays, a.value], [0, 25]);
}

/* ---------- the chains that the plan leaves out ---------- */
{
  const cache = new KV(), says = { [ETH]: 120, [OP]: "plan", [BASE]: "plan" }, W2 = "0x" + "22".repeat(20);
  await pillarAccountAge(world({ cache, explorer: says }), W);
  check("remembered for a day, for all wallets", Math.abs(cache.exp.get("age:left-out:v1") - Date.now() - 86400000) < 60000, [...cache.exp]);
  let a = await pillarAccountAge(world({ cache, explorer: { ...says, [OP]: "busy", [BASE]: "busy" } }), W2);
  eq("the next wallet does not ask them, so a busy explorer cannot turn them into failed reads",
    [asked("explorer"), a.chainsQueried, a.chainsUnread, a.rationale, waits],
    [[ETH, ARB, POL], 3, unread("chain_not_scanned", OP, BASE), "At least 120 days since first transaction (oldest on Ethereum). Optimism and Base are not checked.", []]);
  a = await pillarAccountAge(world({ cache, explorer: says, node: { [OP]: { to: 900 } } }), W);
  eq("with a node set up they are asked at once, and the age is complete", [asked("explorer"), asked("node"), a.rationale],
    [[OP, BASE], [OP, BASE], "900 days since first transaction (oldest on Optimism)."]);
}

/* ---------- a wallet with nothing to score ---------- */
{
  const empty = await scan(world({ holds: false }));
  check("empty wallet, every chain answered: no history, the sentence it always had", empty.result.scored === false && empty.result.reason === "no_onchain_history" &&
    empty.result.explanation.startsWith("This wallet has no on-chain footprint yet") && empty.untouched, empty.result);
  const NONE = "No on-chain footprint was found for this wallet — no ", MAYBE = "So the wallet may have been used all the same. A score would be meaningless; ";
  const LATER = "re-scan later, or after using the wallet.", ALL_KINDS = "transactions, balances, DeFi positions, or governance votes";
  for (const [name, w, sentence] of [
    ["Ethereum busy", { explorer: { [ETH]: "busy" } }, `${ALL_KINDS}. Not read: its transaction history on Ethereum. ${MAYBE}${LATER}`],
    ["two chains the plan leaves out: a later scan does not read them either", { explorer: { [OP]: "plan", [BASE]: "plan" } },
      `${ALL_KINDS}. Not read: its transaction history on Optimism and Base. ${MAYBE}use the wallet and re-scan.`],
    ["one chain answered", { explorer: { [ETH]: "spent", [OP]: "busy", [ARB]: "other", [POL]: "busy" } },
      `${ALL_KINDS}. Not read: its transaction history on Ethereum, Optimism, Arbitrum One and Polygon. ${MAYBE}${LATER}`],
    ["the balances on one chain unread", { unread: { balances: [BASE] } }, `${ALL_KINDS}. Not read: its balances on Base. ${MAYBE}${LATER}`],
    ["the balances on one chain, all positions, the votes and one history unread", { explorer: { [OP]: "plan" }, unread: { balances: [BASE], lending: IDS, votes: true } },
      `transactions or balances. Not read: its transaction history on Optimism; its balances on Base; its DeFi positions; its governance votes. ${MAYBE}${LATER}`],
  ]) {
    const { result, untouched } = await scan(world({ holds: false, ...w }));
    check(`empty wallet, ${name}: still no history, and the sentence says what was not read`,
      result.scored === false && result.reason === "no_onchain_history" && untouched && result.explanation === NONE + sentence, result);
  }
  // A wallet can hold tokens that it never sent, so without its balances nobody can call it empty.
  for (const alchemy of [null, {}]) {
    const { result, untouched } = await scan(world({ explorer: { [OP]: "plan", [BASE]: "plan" }, node: alchemy && { [OP]: { http: 403 }, [BASE]: { http: 403 } }, unread: { balances: IDS, lending: IDS } }));
    check(`no balance could be read${alchemy ? ", with a node" : ""}, and some chains answer "no transactions": unavailable, and it says why`,
      result.scored === false && result.reason === "data_unavailable" && untouched && result.explanation === "Too little could be read for this wallet, so no score can be computed right now. " +
        "Not read: its transaction history on Optimism and Base; its balances; its DeFi positions. Try again shortly.", result);
  }
  const nobody = Object.fromEntries(IDS.map((id) => [id, "busy"]));
  check("no chain answered and nothing else either: the sources failed, not the wallet",
    same((({ reason, explanation }) => [reason, explanation])((await scan(world({ holds: false, others: "down", explorer: nobody }))).result),
      ["data_unavailable", "None of our data sources responded for this wallet, so no score can be computed right now. Try again shortly."]));

  // A kept date is a memory. While nobody answers it must not carry a score (#551); a chain that answers now may.
  const cache = new KV();
  await pillarAccountAge(world({ cache, explorer: { [ETH]: "spent", [OP]: 20 } }), W);
  const outage = await scan(world({ cache, others: "down", explorer: nobody }));
  check("a kept date, and nobody answers now: no score", outage.result.reason === "data_unavailable" && outage.age.real === true && outage.untouched, outage.result);
  const back = await scan(world({ cache, others: "down", explorer: { ...nobody, [ETH]: null } }));
  check("a kept date, and the missing chain answers now: a partial score, not stored", back.result.scored === true && back.result.status === "partial" && back.untouched, back.result);
}

/* ---------- who starts the lookup ---------- */
{
  const env = world({ explorer: { [ETH]: 400 } });
  await scan(env);
  const first = sent.findIndex((s) => s.to === "explorer"), last = sent.findLastIndex((s) => s.to === "other");
  check("a scan starts the lookup with the other reads, not after them", first < last && asked("explorer").length === 5, sent.map((s) => s.to));

  const given = { real: true, value: 100, ageDays: 2000, firstTxAt: "2020-01-01T00:00:00.000Z", firstTxChain: "Ethereum", cached: false, chainsQueried: 5, chainsAnswered: 5, rationale: "synthetic" };
  world({});
  const passed = await computeWalletScore(env, W, { portfolio: {}, defiByChain: [], accountAge: given });
  check("an age handed over is used, and no chain is asked", passed.pillars.account_age.rationale === "synthetic" && !asked("explorer").length, passed.pillars.account_age);
  const own = await computeWalletScore(world({ explorer: { [ETH]: 400 } }), W, { portfolio: {}, defiByChain: [] });
  check("without one the score asks itself", own.pillars.account_age.ageDays === 400 && same(asked("explorer"), IDS), own.pillars.account_age);
  const keyless = await pillarAccountAge({ DEFI_CACHE: new KV() }, W);
  eq("without an explorer key: neutral, as before", keyless, { real: false, value: 50, rationale: "No Etherscan key — neutral score." });
}

/* ---------- what the score page says beside the sentence ---------- */
{
  const box = { console, URL, setTimeout, clearTimeout, CustomEvent: class {}, addEventListener() {}, dispatchEvent() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { addEventListener() {}, dispatchEvent: () => true, getElementById: () => null, querySelectorAll: () => [], readyState: "complete" } };
  box.window = box;
  vm.createContext(box);
  for (const f of ["score-bands", "defi-onchain", "dashboard", "score-breakdown", "score-credential"]) vm.runInContext(fs.readFileSync(new URL(`../assets/js/${f}.js`, import.meta.url), "utf8"), box);
  const page = async (explorer) => {
    const { result } = await scan(world({ explorer }));
    box.fetch = async () => J(result);
    const f = (await box.DefiAPI.getScore(W)).factors.at(-1);
    return { f, rationale: result.pillars.account_age.rationale, next: box.DefiScoreBreakdown.improveFor(f.name, f.real, f.value != null, f.failed, f.bound), html: box.DefiCredential.contributionHtml([f]) };
  };
  const OLDER = "Nothing on your side — an older transaction on a chain that was not read would raise this. It also rises on its own with time.";
  for (const [name, explorer, next] of [
    ["every chain answered", { [ETH]: 400 }, "Nothing to do — this rises on its own with time and reaches the top 3 years after the first transaction."],
    ["one chain gave no answer", { [ETH]: "busy", [OP]: 20 }, OLDER + " Scan again later."],
    ["two chains left out by the plan: a later scan would not read them", { [ETH]: 120, [OP]: "plan", [BASE]: "plan" }, OLDER],
    ["the top of the ladder: an older transaction would not raise it", { [ETH]: "busy", [POL]: 1095 }, "Nothing to do — this rises on its own with time and reaches the top 3 years after the first transaction."],
    ["no date", { [ETH]: "busy", [OP]: "plan" }, "Nothing on your side — no first transaction was found, and not every chain was read. That is not an age of zero."],
  ]) {
    const p = await page(explorer);
    check(`page, ${name}: the finding is shown, without the words that repeat the note`,
      p.f.detail.startsWith(p.rationale.replace(/ — neutral score\.$/, "")) && !p.f.detail.includes("neutral score"), [p.f.detail, p.rationale]);
    check(`page, ${name}: the advice fits`, p.next === next && p.html.includes(`data-factor-bound="${p.f.bound || ""}"`), p);
  }
}

/* ---------- the rule for failed inputs, on its own ---------- */
{
  const rule = (account_age) => failedInputs({ pillars: { account_age } }).map((f) => f.chain);
  const both = [...unread("read_failed", ETH), ...unread("chain_not_scanned", BASE)];
  eq("a date is known: the refused chain counts, the one left out does not", rule({ real: true, value: 85, chainsUnread: both }), [ETH]);
  eq("the top of the ladder: neither could change the value", rule({ real: true, value: 100, chainsUnread: both }), []);
  eq("no date: both count", rule({ real: false, value: 50, chainsQueried: 5, chainsAnswered: 3, chainsUnread: both }), [ETH, BASE]);
  eq("no chain answered: one entry without a chain", rule({ real: false, value: 50, chainsQueried: 5 }), [null]);
  eq("no explorer key: nothing was asked, so nothing failed", rule({ real: false, value: 50 }), []);
}

await new Promise((done) => setImmediate(done));
check("no promise was left rejecting", unhandled === 0, unhandled);
check("the stand-in had an answer for every request", mistakes.length === 0, mistakes);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
