// assets/js/pro/coverage-ledger.js
// ----------------------------------------------------------------------------
// Wallet coverage ledger (#812). A typed interval ledger per address and
// market says what was checked, when, and with what result. Unknown is not
// zero: a market nobody scanned is "unknown", a scanned market with nothing
// in it is "observed_zero". First seen is the earliest observation we hold,
// never "wallet creation". Allowances are read-only facts.
//
//   SUPPORTED_MARKETS
//   createLedger(address, { monitored_only })
//     .record({ kind, market, from, to, result, at })     kind ∈ LEDGER_KINDS
//     .setContext({ context, at, version })                eoa | delegated | smart_account | unknown
//     .marketCoverage(markets)                             assessed / excluded / unknown / observed_zero + last success
//     .summary()                                           counts and omission reasons (shared with the Pro preview)
//     .comparable(fromIso, toIso)                          false across an execution-context change, or while it is unknown
// ----------------------------------------------------------------------------

export const LEDGER_KINDS = Object.freeze(["transfers", "first_seen", "borrowing", "repayment", "liquidation", "lp", "governance", "allowance", "execution_model"]);
export const CONTEXTS = Object.freeze(["eoa", "delegated", "smart_account", "unknown"]);
export const SUPPORTED_MARKETS = Object.freeze({
  "aave-v3:ethereum": { protocol: "aave-v3", supported: true },
  "compound-v3:ethereum": { protocol: "compound-v3", supported: true },
  "spark:ethereum": { protocol: "spark", supported: true },
  "morpho-blue:ethereum": { protocol: "morpho-blue", supported: true },
  "aave-v3:base": { protocol: "aave-v3", supported: false, reason: "deployment_not_admitted" },
});

export function createLedger(address, { monitored_only = true } = {}) {
  const entries = [];
  const contexts = [];
  const lp = new Map(); // position id → "active" | "closed" | "unchecked"

  function record(e) {
    if (!LEDGER_KINDS.includes(e.kind)) throw new TypeError(`unknown ledger kind ${e.kind}`);
    if (!["observed", "observed_zero", "partial", "failed"].includes(e.result)) throw new TypeError(`unknown result ${e.result}`);
    entries.push({ ...e });
  }
  function setContext({ context, at, version = null }) {
    if (!CONTEXTS.includes(context)) throw new TypeError(`unknown context ${context}`);
    const prev = contexts[contexts.length - 1];
    // A delegation version change is recorded as context history only; wallet state is untouched.
    if (prev && prev.context === context && prev.version === version) return;
    contexts.push({ context, at, version });
  }
  function setLp(id, state) { lp.set(id, state); }

  function marketCoverage(markets = Object.keys(SUPPORTED_MARKETS)) {
    return markets.map((m) => {
      const meta = SUPPORTED_MARKETS[m];
      if (!meta || !meta.supported) return { market: m, state: "unknown", reason: meta?.reason || "market_not_supported", health_factor: null, badge: null };
      const rows = entries.filter((e) => e.market === m && ["borrowing", "repayment", "liquidation"].includes(e.kind));
      const ok = rows.filter((r) => r.result === "observed" || r.result === "observed_zero");
      if (!rows.length) return { market: m, state: "unknown", reason: "not_scanned", last_success: null };
      if (rows.some((r) => r.result === "partial") && !ok.length) return { market: m, state: "unknown", reason: "partial_scan", last_success: null };
      if (!ok.length) return { market: m, state: "unknown", reason: "scan_failed", last_success: null };
      // The newest complete read of each kind. Finding none of one kind (no
      // liquidations) says nothing about another (borrowing).
      const newest = new Map();
      for (const r of ok) if (!newest.has(r.kind) || r.at >= newest.get(r.kind).at) newest.set(r.kind, r);
      const found = [...newest.values()].some((r) => r.result === "observed");
      if (!found && !newest.has("borrowing")) return { market: m, state: "unknown", reason: "borrowing_not_scanned", last_success: null };
      const last = found ? [...newest.values()].reduce((a, r) => (r.at > a.at ? r : a)) : newest.get("borrowing");
      const later = rows.filter((r) => !ok.includes(r) && r.at > last.at).reduce((a, r) => (!a || r.at > a.at ? r : a), null);
      return { market: m, state: found ? "assessed" : "observed_zero", last_success: last.at, interval: { from: last.from, to: last.to },
        ...(later ? { reason: `later_read_${later.result}` } : {}) };
    });
  }

  function summary() {
    const lpStates = [...lp.values()];
    const firstSeen = entries.filter((e) => e.kind === "first_seen" && e.result === "observed").sort((a, b) => (a.from < b.from ? -1 : 1))[0];
    return {
      address_kind: monitored_only ? "monitored_address" : "verified_linked",
      first_seen: firstSeen ? { at: firstSeen.from, label: "Earliest observation we hold (not wallet creation)" } : { at: null, label: "Not observed" },
      lp: { known_active: lpStates.filter((s) => s === "active").length, unknown: lpStates.filter((s) => s === "unchecked").length,
        label: `${lpStates.filter((s) => s === "active").length} known active, ${lpStates.filter((s) => s === "unchecked").length} unknown` },
      allowances: entries.filter((e) => e.kind === "allowance").map((e) => ({ ...e, read_only: true })),
      contexts: contexts.slice(),
      omissions: marketCoverage().filter((m) => m.state === "unknown").map((m) => ({ market: m.market, reason: m.reason })),
      history_complete: false, // a ledger never claims complete wallet history
    };
  }

  function comparable(fromIso, toIso) {
    const at = contexts.filter((c) => c.at <= fromIso).pop();
    const inside = contexts.filter((c) => c.at > fromIso && c.at <= toIso);
    if (!at || [at, ...inside].some((c) => c.context === "unknown")) return { ok: false, reason: "execution_context_unknown" };
    const changes = contexts.filter((c, i) => i > 0 && c.at > fromIso && c.at <= toIso && c.context !== contexts[i - 1].context);
    return changes.length ? { ok: false, reason: "execution_context_changed", changes } : { ok: true };
  }

  return { record, setContext, setLp, marketCoverage, summary, comparable, address };
}
