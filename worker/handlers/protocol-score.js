import { withScoreEvidenceTypes } from "../lib/evidence-labels.js";
import { STATUS, STATUS_VERSION, isLabelledEntry } from "../lib/data-status.js";
import { etherscanCall } from "../lib/etherscan-legacy.js";
import { freshness, withholdSeconds } from "../lib/freshness.js";
import { json } from "../lib/json-response.js";
import { cacheProtocolAbstention, readProtocolAbstention } from "../lib/protocol-abstention.js";
import { readLlamaInputs, contractInputs, composeProtocolScore } from "../lib/protocol-score.js";

const DEFILLAMA = "https://api.llama.fi";
const CHAIN_NAME_TO_ID = {
  Ethereum: 1, Arbitrum: 42161, Polygon: 137, "Polygon zkEVM": 1101,
  Optimism: 10, Base: 8453, BSC: 56, Avalanche: 43114, Fantom: 250,
};

/* --------------------- DeFiLlama + Etherscan score ------------------------- */

async function getContractAgeDays(env, chainId, address) {
  try {
    // Get the very first tx from this contract. Etherscan returns oldest first when sort=asc, page=1, offset=1.
    const txs = await etherscanCall(env, chainId, {
      module: "account", action: "txlist", address, page: 1, offset: 1, sort: "asc",
      startblock: 0, endblock: 99999999,
    });
    if (!Array.isArray(txs) || !txs.length) return null;
    const first = Number(txs[0].timeStamp) * 1000;
    return Math.floor((Date.now() - first) / 86400000);
  } catch (e) {
    console.warn("contract age fetch failed:", e.message);
    return null;
  }
}

async function getSourceVerified(env, chainId, address) {
  try {
    const r = await etherscanCall(env, chainId, { module: "contract", action: "getsourcecode", address });
    if (!Array.isArray(r) || !r.length) return null;
    const item = r[0];
    return {
      verified: !!(item.SourceCode && item.SourceCode.length > 0),
      proxy: item.Proxy === "1",
      implementation: item.Implementation || null,
      contractName: item.ContractName || null,
    };
  } catch (e) {
    console.warn("source code fetch failed:", e.message);
    return null;
  }
}

function pickPrimaryContract(llamaProtocol) {
  // DeFiLlama returns either a top-level `address` ("ethereum:0x...") or per-chain addresses.
  if (llamaProtocol.address && typeof llamaProtocol.address === "string") {
    const [chain, addr] = llamaProtocol.address.split(":");
    if (chain && addr && /^0x[a-fA-F0-9]{40}$/.test(addr)) {
      const chainKey = chain.charAt(0).toUpperCase() + chain.slice(1).toLowerCase();
      const chainId = CHAIN_NAME_TO_ID[chainKey] || CHAIN_NAME_TO_ID[chain] || null;
      if (chainId) return { chainId, address: addr };
    }
  }
  return null;
}

// Protocol score model: worker/lib/protocol-score.js (pure, unit-tested).
// The handler only fetches, classifies and caches. Data statuses come from
// worker/lib/data-status.js (#119); a missing input earns no points.
export const PROTOCOL_SCORE_KEY = "score:v2:"; // v1 payloads had no status: never replay them
// Last observed score per protocol (#124). Served as `stale` — with its age —
// when the feed fails, within the protocol_catalog withhold budget of the
// freshness registry (worker/lib/freshness.js, #146: 3 days), never longer.
const PROTOCOL_LASTGOOD_KEY = "score:lastgood:v2:";

// Every scored or withheld answer names its evidence types (#194), also one replayed from the cache.
const served = (body, status = 200) => json(withScoreEvidenceTypes(body), status);

function protocolUnavailable(reason, error) {
  return json({
    success: false, error, score: null, status: STATUS.UNAVAILABLE, reason,
    status_version: STATUS_VERSION,
  }, 502);
}

/**
 * The feed failed. If a labelled last-observed score exists within the stale
 * budget, serve it as `stale` (its own as_of, its age, the failure reason);
 * otherwise answer `unavailable`. Never a zero, never a default band.
 */
async function protocolUnavailableOrStale(env, slug, reason, error) {
  if (env.DEFI_CACHE) {
    const lg = await env.DEFI_CACHE.get(PROTOCOL_LASTGOOD_KEY + slug.toLowerCase(), "json").catch(() => null);
    // The registry decides how old a last-good score may be (#146): past its
    // withhold budget, or with an unreadable or future as_of, it is withheld.
    const f = freshness("protocol_catalog", lg && lg.as_of, Date.now());
    const budget = withholdSeconds("protocol_catalog");
    const age = f.age_ms == null ? null : Math.floor(f.age_ms / 1000);
    if (isLabelledEntry(lg) && typeof lg.score === "number" && f.usable) {
      return served({
        ...lg,
        status: STATUS.STALE,
        observed_status: lg.status,
        reason,
        age_seconds: age,
        stale_budget_seconds: budget,
        cached: true,
      });
    }
  }
  const response = protocolUnavailable(reason, error);
  await cacheProtocolAbstention(env, slug, await response.clone().json(), response.status);
  return response;
}

// Does the stored labelled entry describe a later observation than `t` (ms)?
async function newerStored(env, key, t) {
  const cur = await env.DEFI_CACHE.get(key, "json").catch(() => null);
  const at = cur && isLabelledEntry(cur) ? Date.parse(cur.as_of) : NaN;
  return Number.isFinite(at) && at > t;
}

export async function handleProtocolScore(slug, env) {
  if (!/^[a-z0-9-]+$/i.test(slug)) {
    return json({ success: false, error: "Invalid protocol slug" }, 400);
  }
  const cacheKey = PROTOCOL_SCORE_KEY + slug.toLowerCase();
  if (env.DEFI_CACHE) {
    const hit = await env.DEFI_CACHE.get(cacheKey, "json").catch(() => null);
    // An entry without status / as_of / source / coverage is not read as a
    // value (#124): it is ignored and the score is recomputed.
    if (hit && isLabelledEntry(hit)) return served({ ...hit, cached: true });
  }
  const abstention = await readProtocolAbstention(env, slug);
  if (abstention) return served({ ...abstention.body, cached: true }, abstention.http_status);

  let llama;
  try {
    const res = await fetch(DEFILLAMA + "/protocol/" + encodeURIComponent(slug));
    if (!res.ok) {
      if (res.status === 404) return json({ success: false, error: "Protocol not found on DeFiLlama" }, 404);
      return protocolUnavailableOrStale(env, slug, "upstream_http_" + res.status, "DeFiLlama fetch failed: DeFiLlama HTTP " + res.status);
    }
    try { llama = await res.json(); }
    catch (e) { return protocolUnavailableOrStale(env, slug, "upstream_non_json", "DeFiLlama fetch failed: " + e.message); }
  } catch (e) {
    return protocolUnavailableOrStale(env, slug, "upstream_unreachable", "DeFiLlama fetch failed: " + e.message);
  }

  const read = readLlamaInputs(llama);
  if (!read.ok) return protocolUnavailableOrStale(env, slug, read.reason, "DeFiLlama fetch failed: unreadable protocol body");
  // as_of is when the feed answered, not when this handler finished: the
  // Etherscan calls below can take a while, and a slow request must not
  // carry a later time than the data it holds (S02-028).
  const observedAt = Date.now();

  // Resolve a primary contract for age + source-code checks.
  const primary = pickPrimaryContract(llama);
  let ageDays = null;
  let source = null;
  if (primary) {
    [ageDays, source] = await Promise.all([
      getContractAgeDays(env, primary.chainId, primary.address),
      getSourceVerified(env, primary.chainId, primary.address),
    ]);
  }
  const inputs = { ...read.inputs, ...contractInputs({ primary, ageDays, source }) };
  const result = composeProtocolScore(inputs);
  const P = result.pillars, C = (p, k) => P[p].components[k].points;
  const tvl = inputs.tvl_usd.value, mcap = inputs.mcap_usd.value;
  const src = inputs.contract_source.value;

  const payload = {
    success: true,
    protocol: {
      slug,
      name: llama.name || slug,
      category: llama.category || null,
      url: llama.url || null,
      logo: llama.logo || null,
      contract: primary,
    },
    score: result.score,
    band: result.band,
    status: result.status,
    ...(result.reason ? { reason: result.reason } : {}),
    status_version: STATUS_VERSION,
    coverage: result.coverage,
    min_coverage: result.min_coverage,
    pillars: {
      // Legacy breakdown keys are kept for existing integrators; each is null
      // when its input was not observed. `components` carries the statuses.
      trust: {
        ...P.trust,
        age_days: inputs.contract_age_days.value, age_component: C("trust", "age"),
        audit_count: inputs.audit_count.value, audit_component: C("trust", "audits"),
      },
      liveness: {
        ...P.liveness,
        tvl_usd: tvl, mcap_usd: mcap,
        tvl_mcap_ratio: tvl != null && mcap ? +(tvl / mcap).toFixed(3) : null,
        tvl_change_7d_pct: inputs.tvl_change_7d_pct.value,
        ratio_component: C("liveness", "tvl_ratio"), stability_component: C("liveness", "tvl_stability"),
      },
      security: {
        ...P.security,
        real: !!src,
        ...(src
          ? { source_verified: src.verified, is_proxy: src.proxy,
              verified: C("security", "source_verified"), non_proxy: C("security", "non_proxy") }
          : { detail: "Source code unavailable" }),
      },
    },
    inputs,
    methodology: "S = 0.4*Trust + 0.3*Liveness + 0.3*Security; unobserved components earn no points; " +
      "score withheld below " + Math.round(result.min_coverage * 100) + "% coverage",
    sources: ["defillama", primary ? "etherscan" : null].filter(Boolean),
    // Labels every stored copy carries (#124): status (above), as_of, source, coverage.
    source: ["defillama", primary ? "etherscan" : null].filter(Boolean).join("+"),
    cached: false,
    timestamp: new Date().toISOString(),
  };
  payload.as_of = new Date(observedAt).toISOString(); // Date.now so a test clock governs age

  // A number is cached as a score (6h, a partial one 120s, #551). A withheld
  // score is not a score or a last-good copy; it is a brief numeric-free
  // abstention so the labelled answer can be replayed. Last-good is unchanged.
  if (result.score === null) await cacheProtocolAbstention(env, slug, payload, 200);
  if (env.DEFI_CACHE && result.score != null) {
    const ttl = Number(result.status === "partial" ? env.PARTIAL_CACHE_TTL_SECONDS || "120" : env.SCORE_CACHE_TTL_SECONDS || "21600");
    // An older observation never replaces a newer stored one: two refreshes
    // that overlap finish in any order (S02-028).
    if (!(await newerStored(env, cacheKey, observedAt))) {
      await env.DEFI_CACHE.put(cacheKey, JSON.stringify(payload), { expirationTtl: ttl }).catch(() => {});
    }
    const lgKey = PROTOCOL_LASTGOOD_KEY + slug.toLowerCase();
    // A partial score does not take the place of a complete last-good one that may still be used (docs/data-status.md).
    const kept = result.status === "partial" ? await env.DEFI_CACHE.get(lgKey, "json").catch(() => null) : null;
    const keep = isLabelledEntry(kept) && kept.status !== "partial" && freshness("protocol_catalog", kept.as_of, observedAt).usable;
    if (!keep && !(await newerStored(env, lgKey, observedAt))) {
      await env.DEFI_CACHE.put(lgKey, JSON.stringify(payload), { expirationTtl: withholdSeconds("protocol_catalog") }).catch(() => {});
    }
  }
  return served(payload);
}
