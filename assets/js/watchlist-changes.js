/* DeFi Scoring – watchlist-changes.js
 *
 * The "since your last visit" summary on /research/watchlists/ (#719, #226).
 * Kept apart from asset-watchlist.js, which the asset, index and comparison
 * pages also load for the Watch button and do not need this.
 */
(function (root) {
  "use strict";

  // What happened to each asset since the last visit, counted once per asset.
  // Null when there is no earlier visit. An asset without both figures is
  // counted as not comparable, never as unchanged.
  function changes(lists, lastVisit) {
    if (lastVisit == null) return null;
    var seen = {}, n = { total: 0, higher: 0, lower: 0, same: 0, lost: 0, back: 0, unknown: 0 };
    (lists || []).forEach(function (l) {
      l.items.forEach(function (it) {
        if (seen[it.asset_id] || (it.lifecycle && it.lifecycle.status === "tombstoned")) return;
        seen[it.asset_id] = true; n.total++;
        var was = it.rating_at_last_visit, is = it.rating;
        if (it.rating_unavailable || !was || (was.value == null && (!is || is.value == null))) n.unknown++;
        else if (!is || is.value == null) n.lost++;
        else if (was.value == null) n.back++;
        else n[is.value > was.value ? "higher" : is.value < was.value ? "lower" : "same"]++;
      });
    });
    return n;
  }
  function changesText(n, lastVisit) {
    var one = function (k, text) { return n[k] ? [n[k] + " " + text] : []; };
    var parts = [].concat(one("higher", "with a higher risk severity"), one("lower", "with a lower risk severity"), one("lost", "no longer scored"), one("back", "scored again"),
      one("same", "unchanged"), one("unknown", "that cannot be compared"));
    var t = typeof lastVisit === "number" ? new Date(lastVisit).toISOString() : String(lastVisit);
    return "Since your last visit (" + t.slice(0, 16).replace("T", " ") + " UTC): " + parts.join(", ") + ".";
  }

  root.DefiWatchlistChanges = { changes: changes, changesText: changesText };
})(typeof window !== "undefined" ? window : globalThis);
