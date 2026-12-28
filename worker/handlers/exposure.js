import { STATUS, isLabelledEntry, isUsable } from "../lib/data-status.js";
import { errorBody } from "../lib/error-body.js";
import { CHAIN_IDS, etherscanCall } from "../lib/etherscan-legacy.js";
import { exposureScanStatus } from "../lib/exposure-status.js";
import { json } from "../lib/json-response.js";
import { sha256 } from "../lib/sha256-hex.js";
import { PROTOCOL_SCORE_KEY, handleProtocolScore } from "./protocol-score.js";

/* ------------------------- Wallet exposure scanner ------------------------- */

const HISTORY_LIMIT = 100; // newest transactions, and newest token transfers, read on each chain

async function loadProtocolCatalog(env) {
  const url = env.PROTOCOL_CATALOG_URL;
  if (!url) throw new Error("PROTOCOL_CATALOG_URL not configured");
  const cacheKey = "catalog:v1:" + (await sha256(url));
  if (env.DEFI_CACHE) {
    const hit = await env.DEFI_CACHE.get(cacheKey, "json");
    if (hit) return hit;
  }
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error("Catalog fetch HTTP " + res.status);
  const data = await res.json();
  if (!data || !Array.isArray(data.protocols)) throw new Error("Catalog malformed");
  if (env.DEFI_CACHE) {
    const ttl = Number(env.PROTOCOL_CATALOG_TTL_SECONDS || "3600");
    await env.DEFI_CACHE.put(cacheKey, JSON.stringify(data), { expirationTtl: ttl });
  }
  return data;
}

function buildContractIndex(catalog) {
  // chain_id -> Map(addressLower -> {slug, name, category, label, chain_id})
  const idx = {};
  catalog.protocols.forEach((p) => {
    (p.contracts || []).forEach((c) => {
      const cid = c.chain_id;
      const addr = (c.address || "").toLowerCase();
      if (!cid || !addr) return;
      if (!idx[cid]) idx[cid] = new Map();
      idx[cid].set(addr, { slug: p.slug, name: p.name, category: p.category, label: c.label, chain_id: cid });
    });
  });
  return idx;
}

// What the exposure index keeps from a protocol score (#124): the number only
// with its status, reason, coverage and date — never a bare score or band.
function exposureScoreOf(body) {
  const usable = isUsable(body.status) && typeof body.score === "number";
  return {
    score: usable ? body.score : null,
    band: usable ? (body.band || null) : null,
    status: body.status,
    reason: body.reason || null,
    coverage: typeof body.coverage === "number" ? body.coverage : null,
    as_of: body.as_of || null,
    source: body.source || null,
    age_seconds: typeof body.age_seconds === "number" ? body.age_seconds : null,
  };
}

async function getCachedScore(env, slug) {
  if (!env.DEFI_CACHE) return null;
  const hit = await env.DEFI_CACHE.get(PROTOCOL_SCORE_KEY + slug.toLowerCase(), "json");
  // An unlabelled entry is not a value: fall through to a fresh read.
  return hit && hit.success && isLabelledEntry(hit) ? exposureScoreOf(hit) : null;
}

async function fetchAndCacheScore(env, slug) {
  // Re-uses handleProtocolScore so the cached payload structure stays in sync.
  const res = await handleProtocolScore(slug, env);
  try {
    const body = await res.json();
    if (res.status === 404) {
      return { score: null, band: null, status: STATUS.UNAVAILABLE, reason: "protocol_not_found", coverage: null, as_of: null, source: null, age_seconds: null };
    }
    if (body && (body.success || body.status)) return exposureScoreOf(body);
  } catch {}
  return { score: null, band: null, status: STATUS.UNAVAILABLE, reason: "score_unreadable", coverage: null, as_of: null, source: null, age_seconds: null };
}

export async function handleExposure(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: "Invalid JSON" }, 400); }

  const wallet = body && body.wallet;
  if (!wallet || !/^0x[a-fA-F0-9]{40}$/.test(wallet)) {
    return json({ success: false, error: "Valid wallet address required" }, 400);
  }
  const walletLower = wallet.toLowerCase();

  // Per-wallet exposure cache (10 min) so rescans don't re-hit Etherscan/DeFiLlama.
  const exposureKey = "exposure:v3:" + walletLower; // v2 did not say when a chain scan failed
  if (env.DEFI_CACHE) {
    const hit = await env.DEFI_CACHE.get(exposureKey, "json");
    if (isLabelledEntry(hit)) return json({ ...hit, cached: true });
  }

  let catalog, index;
  try {
    catalog = await loadProtocolCatalog(env);
    index = buildContractIndex(catalog);
  } catch (e) {
    return json(errorBody("exposure", e, "Catalog unavailable"), 502);
  }

  // Pull the last HISTORY_LIMIT native txs and token txs per chain. A full page may have older ones behind it,
  // so that chain is listed in limited_chains and the scan is partial. Match `to` and `contractAddress`
  // against the catalog index.
  const interactions = new Map(); // key: chain_id|addr  -> { ...meta, lastSeen }
  const chainErrors = {}, limitedChains = [];
  await Promise.all(Object.entries(CHAIN_IDS).map(async ([_, chainId]) => {
    try {
      const [txs, tokenTxs] = await Promise.all([
        etherscanCall(env, chainId, { module: "account", action: "txlist", address: wallet, page: 1, offset: HISTORY_LIMIT, sort: "desc" }),
        etherscanCall(env, chainId, { module: "account", action: "tokentx", address: wallet, page: 1, offset: HISTORY_LIMIT, sort: "desc" }),
      ]);
      if ([txs, tokenTxs].some((list) => Array.isArray(list) && list.length >= HISTORY_LIMIT)) limitedChains.push(chainId);
      const idx = index[chainId];
      if (!idx) return;
      const consider = (addr, tsSec) => {
        if (!addr) return;
        const lower = addr.toLowerCase();
        const meta = idx.get(lower);
        if (!meta) return;
        const key = chainId + "|" + lower;
        const ts = Number(tsSec) * 1000;
        const existing = interactions.get(key);
        if (!existing || ts > existing.lastSeen) {
          interactions.set(key, { ...meta, address: lower, lastSeen: ts || (existing && existing.lastSeen) || 0 });
        }
      };
      (Array.isArray(txs) ? txs : []).forEach((t) => consider(t.to, t.timeStamp));
      (Array.isArray(tokenTxs) ? tokenTxs : []).forEach((t) => consider(t.contractAddress, t.timeStamp));
    } catch (e) {
      chainErrors[chainId] = e.message;
    }
  }));

  // Group hits by protocol slug; one row per (slug, chain_id) pair.
  const grouped = new Map();
  interactions.forEach((meta) => {
    const key = meta.slug + "|" + meta.chain_id;
    const existing = grouped.get(key);
    if (!existing || meta.lastSeen > existing.lastSeen) grouped.set(key, meta);
  });

  // Resolve scores. Prefer KV cache; fall back to live scoring with a small
  // per-request concurrency cap so we don't fan out to DeFiLlama too hard.
  const slugs = Array.from(new Set(Array.from(grouped.values()).map((m) => m.slug)));
  const scoreBySlug = {};
  for (const slug of slugs) {
    let s = await getCachedScore(env, slug);
    if (!s) s = await fetchAndCacheScore(env, slug);
    if (s) scoreBySlug[slug] = s;
  }

  const exposures = Array.from(grouped.values()).map((m) => {
    const sc = scoreBySlug[m.slug] || { status: STATUS.UNAVAILABLE, reason: "score_unreadable" };
    return {
      slug: m.slug,
      name: m.name,
      category: m.category,
      chain_id: m.chain_id,
      contract: m.address,
      contract_label: m.label,
      last_interaction_at: m.lastSeen || null,
      score: typeof sc.score === "number" ? sc.score : null,
      band: typeof sc.score === "number" ? (sc.band || null) : null,
      // #124: a withheld or unavailable score is "not scored" with its reason,
      // never a default band; a stale one keeps its number and its age.
      status: sc.status,
      reason: sc.reason || null,
      coverage: sc.coverage ?? null,
      as_of: sc.as_of || null,
      source: sc.source || null,   // #119: an observed or stale value names its source
      age_seconds: sc.age_seconds ?? null,
      high_risk: typeof sc.score === "number" && sc.score < 60,
    };
  }).sort((a, b) => {
    // Highest risk first, then by recency
    const scoreA = a.score == null ? 100 : a.score;
    const scoreB = b.score == null ? 100 : b.score;
    if (scoreA !== scoreB) return scoreA - scoreB;
    return (b.last_interaction_at || 0) - (a.last_interaction_at || 0);
  });

  const summary = {
    total: exposures.length,
    high_risk: exposures.filter((e) => e.high_risk).length,
    unscored: exposures.filter((e) => e.score == null).length,
    by_status: exposures.reduce((m, e) => { m[e.status] = (m[e.status] || 0) + 1; return m; }, {}),
    catalog_size: catalog.protocols.length,
    chain_errors: Object.keys(chainErrors).length ? chainErrors : null,
    ...(limitedChains.length ? { history_limit: HISTORY_LIMIT, limited_chains: limitedChains.sort((a, b) => a - b) } : {}),
  };
  const now = new Date().toISOString();
  const payload = {
    success: true,
    wallet: walletLower,
    exposures,
    summary,
    ...exposureScanStatus(Object.values(CHAIN_IDS), chainErrors, now, limitedChains),
    cached: false, timestamp: now,
  };
  if (env.DEFI_CACHE && (payload.status === STATUS.OBSERVED || payload.reason === "history_limit_reached")) { // #124: a scan with a failed chain is not replayed
    const ttl = Number(env.EXPOSURE_CACHE_TTL_SECONDS || "600");
    await env.DEFI_CACHE.put(exposureKey, JSON.stringify(payload), { expirationTtl: ttl });
  }
  return json(payload);
}
