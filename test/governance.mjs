// A provider error must not be read as an observed answer.
//
// pillarGovernance did `const votes = j?.data?.votes || []`. Snapshot's GraphQL
// endpoint answers HTTP 200 with an `errors` array and no `data` when a query
// fails, so that line turned an outage into "this wallet has cast 0 votes":
// real=true, value 30. Two consequences, both wrong:
//   - the wallet was PENALISED for the provider failing (30, not the neutral 50)
//   - the pillar's 10% weight counted as OBSERVED, so `coverage` overstated
//     how much of the score rested on real data
// A verified empty answer is a real 30; an error is unknown, and unknown is 50
// with real=false. This suite pins the difference for every shape of answer.
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { pillarGovernance } from "../worker/lib/score.js";

const ORIGIN = "https://defiscoring.com";
const W = "0x00000000000000000000000000000000000000c7";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const J = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const votesOf = (n, daos = n) =>
  Array.from({ length: n }, (_, i) => ({ id: "v" + i, space: { id: "dao" + (i % Math.max(daos, 1)) } }));

// What Snapshot answers, per scenario. Everything else the score needs is
// answered generically and identically across scenarios.
let snapshot = () => J({ data: { votes: [] } });

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = String(input?.url || input);
  if (new URL(u).hostname === "hub.snapshot.org") return snapshot();
  if (new URL(u).origin === "https://api.etherscan.io" && new URL(u).pathname === "/v2/api") {
    const q = new URL(u).searchParams;
    const action = q.get("action");
    if (action === "balance") return J({ status: "1", message: "OK", result: q.get("chainid") === "1" ? "400000000000000000" : "0" });
    if (action === "txlist" && q.get("chainid") === "1")
      return J({ status: "1", message: "OK", result: [{ timeStamp: String(Math.floor(Date.now() / 1000) - 86400 * 400) }] });
    if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    return J({ status: "0", message: "No records found", result: [] });
  }
  if (new Set(["api.coingecko.com", "pro-api.coingecko.com"]).has(new URL(u).hostname)) return J({ ethereum: { usd: 2500 } });
  if (new Set(["api.llama.fi", "coins.llama.fi"]).has(new URL(u).hostname)) return J({ coins: { "coingecko:ethereum": { price: 2500 } } });
  if (init && typeof init.body === "string" && init.body.includes("jsonrpc")) {
    const body = JSON.parse(init.body);
    const one = (r) => ({ jsonrpc: "2.0", id: r.id, result: "0x" + "0".repeat(64 * 6) });
    return J(Array.isArray(body) ? body.map(one) : one(body));
  }
  return J({});
};

const env = {
  HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(),
  ETHERSCAN_API_KEY: "stub", ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k",
};

async function gov(answer) { snapshot = answer; return pillarGovernance(env, W); }

(async () => {
  // ---- answers that ARE observations
  let g = await gov(() => J({ data: { votes: [] } }));
  check("a verified empty answer is observed: real, 30, zero votes",
    g.real === true && g.value === 30 && g.voteCount === 0, g);

  g = await gov(() => J({ data: { votes: votesOf(7, 3) } }));
  check("7 votes across 3 DAOs is observed and banded 75",
    g.real === true && g.value === 75 && g.voteCount === 7 && g.uniqueDaos === 3, g);

  // ---- answers that are NOT observations: neutral 50, real=false, and say why
  const unobserved = [
    ["HTTP 502", () => new Response("bad gateway", { status: 502 })],
    ["HTTP 200 with a GraphQL errors array and no data",
      () => J({ errors: [{ message: "rate limited" }] })],
    ["HTTP 200 with errors and data: null",
      () => J({ data: null, errors: [{ message: "internal" }] })],
    ["partial: errors alongside a vote list (the list may be incomplete)",
      () => J({ data: { votes: votesOf(2) }, errors: [{ message: "timeout on page 2" }] })],
    ["data present but votes missing", () => J({ data: {} })],
    ["votes is not a list", () => J({ data: { votes: "nope" } })],
    ["an empty body", () => J({})],
    ["a body that is not JSON", () => new Response("<html>oops</html>", { status: 200 })],
  ];
  for (const [label, answer] of unobserved) {
    g = await gov(answer);
    check(`${label} → unknown, not "0 votes" (real=false, neutral 50)`,
      g.real === false && g.value === 50, g);
    check(`${label} → the explanation says the data was unavailable`,
      typeof g.rationale === "string" && !/^\d+ Snapshot votes/.test(g.rationale) &&
        /unavailable|could not|failed|incomplete|unreadable/i.test(g.rationale), g.rationale);
  }

  // ---- a capped page is a floor, and is described as one
  g = await gov(() => J({ data: { votes: votesOf(1000, 40) } }));
  check("a full 1,000-vote page is still observed and banded 100",
    g.real === true && g.value === 100, g);
  check("and the explanation says it is at least that many, not exactly",
    /1,?000\+|at least 1,?000/i.test(g.rationale), g.rationale);

  // ---- end to end: coverage and the returned score
  const scoreWith = async (answer) => {
    snapshot = answer;
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/wallet-score?wallet=${W}`, { headers: { origin: ORIGIN } }),
      env, { waitUntil() {} });
    return res.json();
  };
  const verified = await scoreWith(() => J({ data: { votes: [] } }));
  const errored  = await scoreWith(() => J({ errors: [{ message: "rate limited" }] }));
  check("both end-to-end requests succeed", verified.success && errored.success,
    { verified: verified.error, errored: errored.error });
  check("a GraphQL error leaves governance out of coverage (10% less observed weight)",
    Math.abs((verified.coverage - errored.coverage) - 0.10) < 1e-9,
    { verified: verified.coverage, errored: errored.coverage });
  check("the returned governance pillar is marked unobserved",
    errored.pillars?.governance?.real === false, errored.pillars?.governance);
  check("and the wallet is not penalised for it: the error scores at least as high as verified-empty",
    errored.score >= verified.score, { verified: verified.score, errored: errored.score });

  globalThis.fetch = realFetch;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
})().catch((e) => { console.error("HARNESS ERROR", e); process.exitCode = 2; });
