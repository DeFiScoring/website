/**
 * worker/lib/asset-registry-resolver.js — a synchronous resolver for the
 * asset-watchlist store (#226), prefetched from the canonical registry.
 *
 * D1AssetWatchlistStore calls resolver.byId / bySymbol synchronously. The
 * registry (worker/lib/registry-lifecycle.js) is async D1, so the handler
 * first calls prefetchAssetResolver() with every id and ticker the request
 * can touch, then hands the returned object to the store.
 *
 * What it resolves:
 *   - byId(ast_…): resolveAsset. A tombstoned asset comes back with
 *     lifecycle { status: "tombstoned", successor_id }; an id the registry does
 *     not hold is null (`unknown_asset`).
 *   - bySymbol(ticker): resolveTicker. Several current holders give several
 *     assets, which the store reports as `ambiguous`; none is chosen.
 *   - byContract(chain, 0x…): resolveContract, only for contracts the caller
 *     lists with a chain id (portfolio file imports, #229).
 *   - bySlug is not offered: the registry has no slug key. A legacy
 *     "chain:0x…" watchlist item is not listed as a contract either, so it is
 *     reported `unknown_asset`, never guessed.
 *
 * If the registry tables are absent, prefetch returns { available: false }
 * and the handler answers 503 `registry_unavailable`; no item is treated as
 * matched or as absent.
 */

import { resolveAsset, resolveContract, resolveTicker, nameAt } from "./registry-lifecycle.js";
import { registryAvailable } from "./registry.js";

const ASSET_RE = /^ast_[0-9a-z]{26}$/;

/** Name and ticker as the registry records them; null where it records none. */
async function named(db, id, opts) {
  const symbol = await nameAt(db, id, "ticker", opts);
  return { asset_id: id, name: (await nameAt(db, id, "display_name", opts)) ?? symbol, symbol };
}

async function assetRecord(db, id, opts) {
  const r = await resolveAsset(db, id, opts);
  if (r.status === "tombstoned") {
    const successor = r.tombstone?.successor ?? r.tombstone?.successors?.[0] ?? null;
    const at = r.tombstone?.effective_at ?? null;
    // Its names ended when it was retired: show the last ones it had.
    return { ...(await named(db, id, at == null ? opts : { ...opts, asOf: at - 1 })),
      lifecycle: { status: "tombstoned", successor_id: successor, successor_name: successor ? (await named(db, successor, opts)).name : null, date: at == null ? null : new Date(at).toISOString() } };
  }
  if (r.status === "resolved" || r.status === "resolved-historical") {
    return { ...(await named(db, id, opts)), lifecycle: { status: r.lifecycle === "active" ? "active" : r.lifecycle || "active" } };
  }
  return null;
}

/**
 * ids: canonical asset ids to resolve. tickers: symbols an import names.
 * contracts: [{ chain, chain_id, contract }] for ERC-20 rows of a file import.
 * Returns { available: false } or { available: true, byId, bySymbol, byContract }.
 */
export async function prefetchAssetResolver(db, { ids = [], tickers = [], contracts = [] } = {}, opts = {}) {
  if (!db || !(await registryAvailable(db))) return { available: false };
  const byId = new Map();
  const bySym = new Map();
  const want = new Set(ids.filter((x) => typeof x === "string" && ASSET_RE.test(x)));
  for (const t of new Set(tickers.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()))) {
    const r = await resolveTicker(db, t, opts);
    const cands = r.status === "resolved" || r.status === "ambiguous" ? r.candidates : [];
    bySym.set(t.toLowerCase(), cands);
    cands.forEach((c) => want.add(c));
  }
  const byCon = new Map();
  for (const c of contracts) {
    const key = `${c.chain}|${String(c.contract).toLowerCase()}`;
    if (byCon.has(key)) continue;
    const r = await resolveContract(db, { chainNamespace: "eip155", chainReference: String(c.chain_id), assetNamespace: "erc20", assetReference: String(c.contract).toLowerCase() }, opts);
    const found = r.status === "resolved" || r.status === "resolved-historical";
    byCon.set(key, found ? { asset_id: r.assetId, chain: c.chain } : null);
    if (found) want.add(r.assetId);   // its name, for the preview
  }
  for (const id of want) byId.set(id, await assetRecord(db, id, opts));
  return {
    available: true,
    byId: (id) => byId.get(id) ?? null,
    byContract: (chain, contract) => byCon.get(`${chain}|${String(contract).toLowerCase()}`) ?? null,
    bySymbol: (s) => (bySym.get(String(s).trim().toLowerCase()) || []).map((id) => byId.get(id)).filter(Boolean),
  };
}
