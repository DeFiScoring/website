/* DeFi Scoring – defi-onchain.js
 * On-chain reads for the dashboard. No mocks, no fabrications.
 * Exposes window.DefiOnchain.
 *
 * These reads USED to go straight from the browser to public RPCs
 * (eth.llamarpc.com, polygon-rpc.com) and to CoinGecko. That was rate limited
 * per visitor IP and CORS-fragile, so a wallet loaded on a busy network simply
 * showed zeros — indistinguishable from an empty wallet. They now go through
 * the worker's tiered provider stack via /api/onchain/snapshot, which also
 * distinguishes "we could not read this chain" from "this chain is empty".
 */
(function () {
  function workerBase() {
    var b = (typeof window !== "undefined" && window.DEFI_RISK_WORKER_URL) || "";
    return String(b).replace(/\/$/, "");
  }

  // Kept so callers that iterate chains for labels still work. The worker is
  // the authority on which chains are actually read.
  const CHAINS = [
    { id: "ethereum", name: "Ethereum", symbol: "ETH",   explorer: "https://etherscan.io" },
    { id: "arbitrum", name: "Arbitrum", symbol: "ETH",   explorer: "https://arbiscan.io" },
    { id: "polygon",  name: "Polygon",  symbol: "MATIC", explorer: "https://polygonscan.com" },
  ];

  async function getSnapshotFromWorker(address) {
    const res = await fetch(
      workerBase() + "/api/onchain/snapshot?wallet=" + encodeURIComponent(address),
      { credentials: "omit" }
    );
    if (!res.ok) { const e = new Error("snapshot " + res.status); e.status = res.status; throw e; }
    const j = await res.json();
    if (!j.success) throw new Error(j.error || "snapshot failed");
    return j;
  }

  async function getEtherscanHistory(address) {
    const base = workerBase();
    try {
      const res = await fetch(base + "/onchain/" + address);
      if (!res.ok) throw new Error("worker " + res.status);
      const j = await res.json();
      if (!j.success) throw new Error(j.error || "history fetch failed");
      return j.data; // { wallet, chains: { ethereum: {...}, arbitrum: {...}, polygon: {...} } }
    } catch (e) {
      console.warn("Etherscan history unavailable:", e.message);
      return null;
    }
  }

  async function getWalletSnapshot(address) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("Invalid address");

    const [snap, history] = await Promise.all([
      getSnapshotFromWorker(address).catch((e) => {
        // A refusal is the caller's to show, never an empty wallet (#1043).
        if (e.status === 401 || e.status === 403) throw e;
        console.warn("snapshot unavailable:", e.message);
        return { snapshots: [], positions: [], partial: true };
      }),
      getEtherscanHistory(address),
    ]);

    const snapshots = snap.snapshots || [];
    if (history && history.chains) {
      snapshots.forEach((s) => {
        const h = history.chains[s.chain];
        if (h && !h.error) {
          s.uniqueContracts = h.unique_contracts;
          s.uniqueTokens = h.unique_tokens;
          s.walletAgeDays = h.wallet_age_days;
          s.firstTxAt = h.first_tx_at;
          s.lastTxAt = h.last_tx_at;
          s.tokens = Array.isArray(h.tokens) ? h.tokens : [];
        }
      });
    }

    // Native-coin positions, already priced server-side. We surface dust
    // balances too (any > 0) so users see "we did look here"; the heatmap
    // sorts by USD value so dust naturally sinks to the bottom.
    const nativePositions = snap.positions || [];
    // ERC-20 positions discovered server-side via Etherscan tokentx + eth_call.
    // Without these, multi-chain wallets that only hold ERC-20s (RENDER, GRT,
    // USDC, MATIC-as-ERC20, POL, etc.) appear empty in the dashboard.
    const tokenPositions = [];
    snapshots.forEach((s) => {
      (s.tokens || []).forEach((t) => {
        tokenPositions.push({
          name: (t.symbol || t.name || "Token"),
          chain: s.chainName,
          chainId: s.chain,
          amount: t.balance,
          symbol: t.symbol || "",
          price_usd: t.price_usd || 0,
          value_usd: t.value_usd || 0,
          contract: t.contract,
          source: "etherscan",
        });
      });
    });
    const positions = nativePositions.concat(tokenPositions);
    const totalUsd = positions.reduce((a, p) => a + p.value_usd, 0);
    const totalTx = snapshots.reduce((a, s) => a + (s.txCount || 0), 0);
    const totalUniqueContracts = snapshots.reduce((a, s) => a + (s.uniqueContracts || 0), 0);
    const totalUniqueTokens = snapshots.reduce((a, s) => a + (s.uniqueTokens || 0), 0);
    const oldestFirstTx = snapshots
      .map((s) => s.firstTxAt).filter(Boolean).sort((a, b) => a - b)[0] || null;
    // null: not known. Never 0, which would be a wallet of today.
    const walletAgeDays = oldestFirstTx ? Math.floor((Date.now() - oldestFirstTx) / 86400000) : null;
    return {
      wallet: address,
      fetched_at: new Date().toISOString(),
      chains: snapshots,
      positions,
      total_native_value_usd: totalUsd,
      total_tx_count: totalTx,
      total_unique_contracts: totalUniqueContracts,
      total_unique_tokens: totalUniqueTokens,
      wallet_age_days: walletAgeDays,
      has_history: !!(history && history.chains),
      // A worker snapshot that failed is partial, not an empty wallet (#138).
      partial: !!snap.partial,
    };
  }

  // S21 (owner decision 2026-12-18): the browser no longer scores a wallet.
  // preliminaryScore() mapped an unregistered six- or three-factor composite
  // onto the 300–850 wallet scale under the wallet band names. When the
  // scoring service is down, dashboard.js now shows the score as unavailable
  // (docs/models/inventory-reconciliation.md). getWalletSnapshot stays: the
  // portfolio views read balances and activity from it.

  window.DefiOnchain = {
    chains: CHAINS,
    getWalletSnapshot,
  };
})();
