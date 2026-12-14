// #124 slice 2 — the six-condition matrix for the NFT surface.
//
// Each row asserts the status at every point the NFT data reaches today:
// the stored cache entry, the per-chain reader, the /api/nfts response
// (body + cache-control) and the totals. No alert rule and no export reads
// NFT data yet (see docs/data-status.md, "Propagation"), so those columns are
// asserted as absent rather than skipped silently.
//
// Before this slice, a stored entry was replayed on status + array alone: an
// unlabelled or hand-written `{status:"observed_zero", collections:[]}` with no
// source and no as_of became a confirmed "no NFTs" for the life of the store.
import { handleNfts } from "../worker/handlers/nfts.js";
import { getNftCollections, isReplayableNftEntry } from "../worker/lib/nft.js";
import { CHAINS } from "../worker/lib/chains.js";
import { findVocabularyViolations } from "../worker/lib/data-status.js";
import { readFileSync } from "node:fs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

let clock = Date.parse("2026-12-09T12:00:00Z");
Date.now = () => clock;
class TtlKV {
  constructor() { this.m = new Map(); }
  async get(k) { const e = this.m.get(k); if (!e) return null; if (e.exp != null && clock >= e.exp) { this.m.delete(k); return null; } return e.v; }
  async put(k, v, o = {}) { this.m.set(k, { v: String(v), exp: o.expirationTtl ? clock + o.expirationTtl * 1000 : null }); }
  async delete(k) { this.m.delete(k); }
}
// A store that ignores TTL (a misconfigured binding, or the shared test shim, #82).
class NoTtlKV extends TtlKV {
  async put(k, v) { this.m.set(k, { v: String(v), exp: null }); }
}

const ETH = CHAINS.find((c) => c.id === "ethereum");
const BASE = CHAINS.find((c) => c.id === "base");
const W = "0x00000000000000000000000000000000000000b2";
const KEY = (c) => `nft:v2:${c.id}:${W}`;
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const COL = { ownership: { tokenCount: "3" }, collection: { id: "0x" + "d".repeat(40), name: "Matrix Col", floorAskPrice: { amount: { decimal: 0.2 } } } };

let reservoir = () => J({ collections: [] });
globalThis.fetch = async (input) => {
  const u = String(input?.url || input);
  let host = "";
  try { host = new URL(u).hostname; } catch { /* not a URL */ }
  if (host === "reservoir.tools" || host.endsWith(".reservoir.tools")) return reservoir(host);
  throw new Error("unstubbed " + u);
};
const timeoutErr = () => { const e = new Error("aborted"); e.name = "TimeoutError"; throw e; };

async function api(env, chains = "ethereum") {
  const res = await handleNfts(new Request(`https://x/api/nfts?wallet=${W}&chains=${chains}`), env);
  return { res, body: await res.json() };
}
const stored = async (env, c = ETH) => { const v = await env.DEFI_CACHE.get(KEY(c)); return v ? JSON.parse(v) : null; };

// --- 1. verified empty -------------------------------------------------------------
{
  reservoir = () => J({ collections: [] });
  const env = { DEFI_CACHE: new TtlKV() };
  const { res, body } = await api(env);
  const s = await stored(env);
  check("1 verified empty: stored entry observed_zero with source and as_of",
    s && s.status === "observed_zero" && s.source === "reservoir" && s.as_of === new Date(clock).toISOString(), s);
  check("1 verified empty: API observed_zero, totals 0, publicly cacheable",
    body.status === "observed_zero" && body.totalNfts === 0 && body.totalFloorEth === 0 && res.headers.get("cache-control").startsWith("public"), body);
}

// --- 2. timeout ------------------------------------------------------------------------
{
  reservoir = timeoutErr;
  const env = { DEFI_CACHE: new TtlKV() };
  const { res, body } = await api(env);
  check("2 timeout: nothing stored", env.DEFI_CACHE.m.size === 0, [...env.DEFI_CACHE.m.keys()]);
  check("2 timeout: API unavailable, totals null, chain reason all_providers_failed / timeout",
    body.status === "unavailable" && body.totalNfts === null && body.totalFloorEth === null &&
    body.chains[0].reason === "all_providers_failed" && body.chains[0].tiers.some((t) => t.reason === "timeout"), body);
  check("2 timeout: no-store", res.headers.get("cache-control") === "no-store");
}

// --- 3. malformed --------------------------------------------------------------------
{
  reservoir = () => J({ collections: "nope" });
  const env = { DEFI_CACHE: new TtlKV() };
  const { body } = await api(env);
  check("3 malformed: unavailable, never zero, nothing stored",
    body.status === "unavailable" && body.totalNfts === null && env.DEFI_CACHE.m.size === 0, body);
}

// --- 4. stale (last good older than the budget) -----------------------------------------
{
  reservoir = () => J({ collections: [COL] });
  const env = { DEFI_CACHE: new NoTtlKV() };
  const first = await getNftCollections(ETH, env, W);
  check("4 stale: fresh observation is observed and stored", first.status === "observed" && (await stored(env)) !== null, first);
  clock += 299 * 1000;
  reservoir = timeoutErr;
  const within = await getNftCollections(ETH, env, W);
  check("4 stale: within the 300 s window the observation is replayed, labelled cached with its as_of",
    within.status === "observed" && within.cached === true && within.as_of === first.as_of, within);
  // S02-069: further failures inside the window neither rewrite the stored
  // entry nor move its as_of, so the 300 s budget still runs from `first`.
  const storedBefore = JSON.stringify(await stored(env));
  const again = await getNftCollections(ETH, env, W);
  check("4 stale: a second failure replays the same as_of and leaves the stored entry unchanged (S02-069)",
    again.cached === true && again.as_of === first.as_of && JSON.stringify(await stored(env)) === storedBefore, again);
  clock += 2 * 1000; // 301 s: past the budget, and this store ignored the TTL
  const { body } = await api(env);
  check("4 stale: past the budget a store that outlived its TTL is not replayed; outage is unavailable",
    body.status === "unavailable" && body.totalNfts === null && body.chains[0].cached === false, body);
  check("4 stale: never relabelled observed_zero", body.chains[0].status !== "observed_zero");
}

// --- 5. partial ------------------------------------------------------------------------
{
  reservoir = (host) => (host === "api-base.reservoir.tools" ? timeoutErr() : J({ collections: [COL] }));
  const env = { DEFI_CACHE: new TtlKV() };
  const { res, body } = await api(env, "ethereum,base");
  const failed = body.chains.find((c) => c.status !== "observed");
  check("5 partial: one chain observed, one unavailable → partial, 1 of 2",
    body.status === "partial" && body.chains_observed === 1 && body.chains_requested === 2, body);
  check("5 partial: totals cover the observed chain only; the failed chain has null totals",
    body.totalNfts === 3 && failed && failed.totalCount === null && failed.collections === null, body);
  check("5 partial: no-store; only the observed chain stored",
    res.headers.get("cache-control") === "no-store" && env.DEFI_CACHE.m.size === 1, [...env.DEFI_CACHE.m.keys()]);
}

// --- 6. conflicting ----------------------------------------------------------------------
// NFT tiers are fallbacks read in order, never two at once: the first tier that
// answers is the observation and the rest are not called, so two sources never
// meet. The rule is written down rather than a reconcile step invented.
{
  const doc = readFileSync(new URL("../docs/data-status.md", import.meta.url), "utf8");
  check("6 conflicting: the NFT rule (first answering tier, no reconcile) is documented",
    /NFT[\s\S]{0,600}first\s+answering\s+tier/i.test(doc) && /conflicting/i.test(doc));
  reservoir = () => J({ collections: [COL] });
  const env = { DEFI_CACHE: new TtlKV() };
  const r = await getNftCollections(ETH, env, W);
  check("6 conflicting: a single source labels the answer", r.source === "reservoir" && r.status === "observed", r);
}

// --- unlabelled stored entries are never a value -----------------------------------------
const HAND = {
  "no source": { status: "observed_zero", collections: [], as_of: new Date(clock).toISOString() },
  "no as_of": { status: "observed_zero", collections: [], source: "reservoir" },
  "unknown source": { status: "observed_zero", collections: [], as_of: new Date(clock).toISOString(), source: "guess" },
  "as_of in the future": { status: "observed_zero", collections: [], as_of: new Date(clock + 3600e3).toISOString(), source: "reservoir" },
  "observed with an empty list": { status: "observed", collections: [], as_of: new Date(clock).toISOString(), source: "reservoir" },
  "observed_zero with collections": { status: "observed_zero", collections: [{ id: "x" }], as_of: new Date(clock).toISOString(), source: "reservoir" },
  "unavailable": { status: "unavailable", collections: null, as_of: null, source: null },
};
for (const [name, entry] of Object.entries(HAND)) {
  check(`unlabelled (${name}): not replayable`, isReplayableNftEntry(entry, clock) === false, entry);
  reservoir = timeoutErr;
  const env = { DEFI_CACHE: new NoTtlKV() };
  await env.DEFI_CACHE.put(KEY(ETH), JSON.stringify(entry));
  const { body } = await api(env);
  check(`unlabelled (${name}): outage reads unavailable, not the stored value`,
    body.status === "unavailable" && body.totalNfts === null, body);
}
check("a labelled entry inside the window is replayable",
  isReplayableNftEntry({ status: "observed_zero", collections: [], as_of: new Date(clock - 10e3).toISOString(), source: "alchemy" }, clock));

// --- genuine zero after a nonzero reading (S02-084) -----------------------------------------
// docs/data-status.md: observed_zero is a real answer, usable as 0. After the
// cached nonzero reading expires, a verified-empty answer replaces it; a failure
// at the same point is unavailable and never becomes zero.
{
  reservoir = () => J({ collections: [COL] });
  const env = { DEFI_CACHE: new NoTtlKV() };
  const before = (await api(env)).body;
  clock += 301 * 1000;                     // past the replay window
  reservoir = () => J({ collections: [] });
  const after = (await api(env)).body;
  const s = await stored(env);
  check("zero after nonzero: 3 → verified empty is observed_zero with totals 0, a new as_of, not the old count (S02-084)",
    before.status === "observed" && before.totalNfts === 3 && after.status === "observed_zero" &&
    after.totalNfts === 0 && after.totalFloorEth === 0 && after.as_of === new Date(clock).toISOString(), { before, after });
  check("zero after nonzero: the stored entry is replaced by the observed_zero answer (S02-084)",
    s && s.status === "observed_zero" && Array.isArray(s.collections) && s.collections.length === 0, s);

  const env2 = { DEFI_CACHE: new TtlKV() };
  reservoir = () => J({ collections: [COL] });
  await api(env2);
  clock += 301 * 1000;
  reservoir = timeoutErr;
  const down = (await api(env2)).body;
  check("nonzero then outage: unavailable with null totals, never observed_zero (S02-084)",
    down.status === "unavailable" && down.totalNfts === null && down.chains[0].status !== "observed_zero", down);
}

// --- vocabulary and absent consumers --------------------------------------------------------
{
  reservoir = () => J({ collections: [COL] });
  const { body } = await api({ DEFI_CACHE: new TtlKV() }, "ethereum,base");
  check("every status in the NFT response is in the shared vocabulary", findVocabularyViolations(body).length === 0, findVocabularyViolations(body));
  const alerts = readFileSync(new URL("../worker/lib/alerts.js", import.meta.url), "utf8");
  check("no alert rule kind reads NFT data (matrix column recorded as absent)", !/nft/i.test(alerts));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
