// #123 — NFT reader: provider exhaustion is `unavailable`, never zero, never cached.
//
// Before: every tier failing (HTTP 503, network error, malformed 200) returned
// `[]`, was written to KV as `[]` for 300 s and replayed after the provider
// recovered; the handler answered success with totalCount 0 and totalFloorEth
// 0 under `cache-control: public, max-age=120`; an unknown floor was 0.
// Only provider HTTP is stubbed. The KV shim honours TTL against a test clock
// (the shared test/d1.mjs shim ignores TTL, #82).
import { handleNfts } from "../worker/handlers/nfts.js";
import { getNftCollections, getAllNftCollections } from "../worker/lib/nft.js";
import { CHAINS } from "../worker/lib/chains.js";
import { findVocabularyViolations } from "../worker/lib/data-status.js";
import worker from "../worker/index.js";
import { D1 } from "./d1.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

let clock = Date.parse("2026-12-09T12:00:00Z");
const realNow = Date.now;
Date.now = () => clock;
class TtlKV {
  constructor() { this.m = new Map(); }
  async get(k) { const e = this.m.get(k); if (!e) return null; if (e.exp != null && clock >= e.exp) { this.m.delete(k); return null; } return e.v; }
  async put(k, v, o = {}) { this.m.set(k, { v: String(v), exp: o.expirationTtl ? clock + o.expirationTtl * 1000 : null }); }
  async delete(k) { this.m.delete(k); }
  async list() { return { keys: [...this.m.keys()].map((name) => ({ name })) }; }
}

const chain = (id) => CHAINS.find((c) => c.id === id);
const ETH = chain("ethereum"), BASE = chain("base"), AVAX = chain("avalanche");
const W = "0x00000000000000000000000000000000000000a1";
const COL = (over = {}) => ({ ownership: { tokenCount: "2" }, collection: { id: "0x" + "c".repeat(40), name: "Fixture Col",
  floorAskPrice: { amount: { decimal: 0.5 } }, ...over } });

// behaviour[host-substring] = function returning a Response or throwing
const behaviour = {};
const calls = [];
globalThis.fetch = async (input) => {
  const u = String(input?.url || input);
  calls.push(u);
  for (const [k, fn] of Object.entries(behaviour)) if (u.includes(k)) return fn(u);
  throw new Error("unstubbed " + u);
};
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const timeoutErr = () => { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; };
const freshEnv = (extra = {}) => ({ DEFI_CACHE: new TtlKV(), ...extra });
const reset = () => { for (const k of Object.keys(behaviour)) delete behaviour[k]; };

// --- per-tier fixtures (keyless: Reservoir is the only tier) -----------------------
const TIER_FAILURES = {
  "HTTP 503": [() => J({ error: "down" }, 503), "http_503"],
  "network error": [() => { throw new TypeError("fetch failed"); }, "network_error"],
  "timeout": [timeoutErr, "timeout"],
  "200 with {}": [() => J({}), "malformed"],
  "200 with wrong types": [() => J({ collections: "nope" }), "malformed"],
  "200 non-JSON": [() => new Response("<html>", { status: 200 }), "malformed"],
};
for (const [name, [fn, reason]] of Object.entries(TIER_FAILURES)) {
  reset();
  behaviour["api.reservoir.tools"] = fn;
  const env = freshEnv();
  const r = await getNftCollections(ETH, env, W);
  check(`${name}: unavailable, collections null (was [])`, r.status === "unavailable" && r.collections === null, r);
  check(`${name}: reservoir tier reason ${reason}; keyed tiers not_configured`,
    JSON.stringify(r.tiers) === JSON.stringify([{ source: "alchemy", reason: "not_configured" }, { source: "moralis", reason: "not_configured" }, { source: "reservoir", reason }]), r.tiers);
  check(`${name}: nothing cached`, env.DEFI_CACHE.m.size === 0, [...env.DEFI_CACHE.m.keys()]);
}
// S02-066: a collection whose count is missing or unreadable stays listed with count null and is
// counted in no total; it never becomes 0, NaN or "no NFTs".
{
  reset();
  const bad = (id, tokenCount) => ({ ownership: tokenCount === undefined ? {} : { tokenCount },
    collection: { id: "0x" + id.repeat(40), name: "Col " + id, floorAskPrice: { amount: { decimal: 0.5 } } } });
  behaviour["api.reservoir.tools"] = () => J({ collections: [bad("a", "abc"), bad("b", undefined), bad("c", "3")] });
  const { res, body } = await nfts(`wallet=${W}&chains=ethereum`, freshEnv());
  const ch = body.chains[0];
  check("unreadable counts: all three collections listed, unknown counts null (was: two silently dropped)",
    ch.collections.length === 3 && ch.collections.filter((c) => c.count === null).length === 2, ch.collections);
  check("unreadable counts: totals over the readable one only (3 NFTs, 1.5 ETH), excluded count stated",
    body.totalNfts === 3 && body.totalFloorEth === 1.5 && body.count_excluded === 2 && ch.count_excluded === 2 &&
    Number.isFinite(body.totalFloorEth), body);
  reset();
  behaviour["api.reservoir.tools"] = () => J({ collections: [bad("d", "NaN")] });
  const only = (await nfts(`wallet=${W}&chains=ethereum`, freshEnv())).body;
  check("a wallet whose only collection has an unreadable count is not 'no NFTs' (was observed_zero): partial, coverage 0",
    only.status === "partial" && only.reason === "some_counts_unreadable" && only.coverage === 0 &&
    only.chains[0].collections.length === 1 && only.count_excluded === 1, only);
  check("unreadable counts: response partial with coverage 1/3 and reason some_counts_unreadable",
    body.status === "partial" && body.coverage === 0.3333 && body.reason === "some_counts_unreadable", body);
}
{
  reset();
  behaviour["api.reservoir.tools"] = () => J({ collections: [] });
  const env = freshEnv();
  const r = await getNftCollections(ETH, env, W);
  check("200 with an empty list: observed_zero from reservoir, with as_of", r.status === "observed_zero" &&
    Array.isArray(r.collections) && r.collections.length === 0 && r.source === "reservoir" && !!r.as_of, r);
  check("observed_zero is cached under nft:v2:", env.DEFI_CACHE.m.has("nft:v2:ethereum:" + W));
}
{
  reset();
  behaviour["api.reservoir.tools"] = () => J({ collections: [COL(), COL({ id: "0x" + "d".repeat(40), floorAskPrice: null })] });
  const [row] = await getAllNftCollections(freshEnv(), W, [ETH]);
  const noFloor = row.collections.find((c) => c.contract.startsWith("0xddd"));
  check("collection lacking a floor: floorEth null (was 0)", noFloor.floorEth === null, noFloor);
  check("floor-implied total excludes it and counts the exclusion", row.totalFloorEth === 1 && row.floor_excluded === 1 && row.totalCount === 4, row);
}

// --- combinations ---------------------------------------------------------------------
{
  reset();
  behaviour["alchemy.com"] = () => J({ error: "x" }, 500);
  behaviour["api.reservoir.tools"] = () => J({ collections: [] });
  const r = await getNftCollections(ETH, freshEnv({ ALCHEMY_KEY: "secret-alchemy-key" }), W);
  check("tier 1 fails, tier 3 answers empty → observed_zero from reservoir", r.status === "observed_zero" && r.source === "reservoir", r);
}
{
  reset();
  behaviour["alchemy.com"] = () => J({ error: "x" }, 401);
  behaviour["api.reservoir.tools"] = () => J({}, 503);
  const r = await getNftCollections(ETH, freshEnv({ ALCHEMY_KEY: "secret-alchemy-key" }), W);
  check("reasons carry no credential or URL", !JSON.stringify(r).includes("secret-alchemy-key") && !/https?:/.test(JSON.stringify(r)) &&
    r.reason === "all_providers_failed", r);
}
{
  reset();
  const r = await getNftCollections(AVAX, freshEnv(), W);
  check("no keys and chain unsupported by the keyless tier → unavailable, no_provider_for_chain",
    r.status === "unavailable" && r.reason === "no_provider_for_chain" && r.tiers[2].reason === "unsupported_chain", r);
}
{
  reset();
  let down = true;
  behaviour["api.reservoir.tools"] = () => (down ? J({}, 503) : J({ collections: [COL()] }));
  const env = freshEnv();
  const first = await getNftCollections(ETH, env, W);
  clock += 30 * 1000; // well inside the old 300 s window
  down = false;
  const second = await getNftCollections(ETH, env, W);
  check("failure then recovery inside the cache window returns the real collections",
    first.status === "unavailable" && second.status === "observed" && second.collections.length === 1, { first, second });
  clock += 60 * 1000;
  down = true;
  const third = await getNftCollections(ETH, env, W);
  check("an observed answer is replayed from cache within 300 s, labelled cached", third.status === "observed" && third.cached === true, third);
  clock += 301 * 1000;
  const fourth = await getNftCollections(ETH, env, W);
  check("after 300 s the cache expires and the outage is unavailable again", fourth.status === "unavailable", fourth);
}
{
  const env = freshEnv();
  env.DEFI_CACHE.m.set("nft:ethereum:" + W, { v: "[]", exp: null });
  reset();
  behaviour["api.reservoir.tools"] = () => J({ collections: [COL()] });
  const r = await getNftCollections(ETH, env, W);
  check("a pre-#123 cached [] (nft: prefix) is never served", r.status === "observed" && r.collections.length === 1, r);
}

// --- handler ---------------------------------------------------------------------------------
async function nfts(qs, env) {
  const res = await handleNfts(new Request("https://defiscoring.com/api/nfts?" + qs), env, {});
  return { res, body: await res.json() };
}
{
  reset();
  behaviour["reservoir.tools"] = () => J({}, 503);
  const { res, body } = await nfts(`wallet=${W}&chains=ethereum`, freshEnv());
  check("handler, exhaustion: status unavailable, totals null (was 0, 0, 0)", body.status === "unavailable" &&
    body.totalCollections === null && body.totalNfts === null && body.totalFloorEth === null && body.chains_observed === 0, body);
  check("handler, exhaustion: chain row collections null, totals null", body.chains[0].collections === null &&
    body.chains[0].totalCount === null && body.chains[0].totalFloorEth === null, body.chains[0]);
  check("handler, exhaustion: not publicly cacheable", res.headers.get("cache-control") === "no-store", res.headers.get("cache-control"));
  check("handler, exhaustion: the response carries its reason, coverage 0, no as_of (#119 value object)",
    body.reason === "all_providers_failed" && body.coverage === 0 && body.as_of === null && body.source === null, body);
  check("handler: every status is in the vocabulary", findVocabularyViolations(body).length === 0, findVocabularyViolations(body));
}
{
  reset();
  behaviour["api.reservoir.tools"] = () => J({ collections: [COL()] });
  behaviour["api-base.reservoir.tools"] = () => J({}, 503);
  const { res, body } = await nfts(`wallet=${W}&chains=ethereum,base`, freshEnv());
  check("one chain answers, one fails: partial, coverage 1 of 2", body.status === "partial" &&
    body.chains_requested === 2 && body.chains_observed === 1, body);
  check("partial: totals cover the observed chain only; failed chain marked", body.totalNfts === 2 && body.totalFloorEth === 1 &&
    body.chains.find((c) => c.chain === "base").status === "unavailable" && body.chains.find((c) => c.chain === "base").collections === null, body);
  check("partial: not publicly cacheable", res.headers.get("cache-control") === "no-store");
  check("partial: coverage 0.5, reason some_chains_unavailable, as_of and source of the answering chain",
    body.coverage === 0.5 && body.reason === "some_chains_unavailable" &&
    body.as_of === body.chains.find((c) => c.chain === "ethereum").as_of && body.source === "reservoir", body);
}
{
  reset();
  behaviour["api.reservoir.tools"] = () => J({ collections: [] });
  const { res, body } = await nfts(`wallet=${W}&chains=ethereum`, freshEnv());
  check("affirmative empty: observed_zero with totals 0 and public cache", body.status === "observed_zero" &&
    body.totalNfts === 0 && body.totalCollections === 0 && res.headers.get("cache-control") === "public, max-age=120", body);
  check("status_version exposed", body.status_version === "1");
  check("affirmative empty: an observed zero names its as_of and source, coverage 1, no reason",
    typeof body.as_of === "string" && body.source === "reservoir" && body.coverage === 1 && !("reason" in body), body);
}
{
  const { res } = await nfts("wallet=0x123", freshEnv());
  check("request error unchanged: invalid address 400", res.status === 400);
}
{
  // Through the real router once.
  reset();
  behaviour["reservoir.tools"] = () => J({}, 503);
  behaviour["etherscan"] = () => J({ status: "1", result: [] });
  const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new TtlKV(), ALLOWED_ORIGINS: "https://defiscoring.com", SESSION_HMAC_KEY: "k" };
  const res = await worker.fetch(new Request(`https://defiscoring.com/api/nfts?wallet=${W}&chains=ethereum`), env, { waitUntil() {} });
  const body = await res.json();
  check("route /api/nfts: exhaustion is unavailable end to end", res.status === 200 && body.status === "unavailable" && body.totalNfts === null, body);
}

Date.now = realNow;
// --- evidence type beside each source (#194) ------------------------------------------
{
  reset(); clock += 3600e3;
  const env = freshEnv();
  behaviour["reservoir.tools"] = () => J({ collections: [COL(), COL({ id: "0x" + "d".repeat(40), floorAskPrice: null })] });
  const [first] = await getAllNftCollections(env, W, [ETH]);
  const types = (r) => JSON.stringify([r.evidence_type, r.collections.map((c) => [c.source, c.evidence_type, c.floorEth, c.floor_evidence_type, c.floor_sub_kind])]);
  check("each NFT row says who holds it comes from an index, and a known floor is a marketplace ask",
    types(first) === JSON.stringify(["chain_index", [["reservoir", "chain_index", 0.5, "marketplace", "listed_ask"], ["reservoir", "chain_index", null, null, null]]]), types(first));
  const stored = JSON.parse([...env.DEFI_CACHE.m.values()][0].v);
  const [again] = await getAllNftCollections(env, W, [ETH]);
  check("an entry cached without the field gets it when served", again.cached === true && types(again) === types(first) && !("evidence_type" in stored.collections[0]), [again.cached, types(again)]);
  reset();
  const [none] = await getAllNftCollections(freshEnv(), W, [ETH]);
  check("an unavailable chain has no evidence type", none.status === "unavailable" && none.evidence_type === null && none.collections === null, none);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
