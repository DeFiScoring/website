/* DeFi Scoring – asset-watchlist.js
 *
 * What the watchlist page and the Watch button share: the request, the words
 * for one item and the items an older widget left in this browser. The page
 * itself is asset-watchlist-page.js, so the other research pages do not load it.
 *
 * Asset watchlists page at /research/watchlists/ (#226). Signed-in and
 * personal: every list lives on the server (contract in #226,
 * /api/v1/watchlists/assets…). This script never writes a list to the
 * browser. Until those endpoints exist the page says so ("unavailable"); it
 * does not fall back to local storage.
 *
 * States: signed-out (explains, offers sign-in, creates nothing), loading,
 * no lists, empty list, loaded, item withheld / unranked / stale / coverage
 * lost / tombstoned (successor shown, item kept), quota reached, import
 * preview with unmatched items, legacy browser list found, save failed
 * (inline retry), unavailable.
 *
 * Items show the rating through DefiCitation and the change since added and
 * since the last visit as two dated values, or as one when both compare with
 * the same published rating; nothing is computed beyond the difference of two
 * published numbers.
 */
(function (root) {
  "use strict";

  function usd(v) {
    if (window.DefiTable && window.DefiTable.fmt) return window.DefiTable.fmt(v, "usd");
    var parts = String(v).split("."), int = parts[0], out = "";
    while (int.length > 3) { out = "," + int.slice(-3) + out; int = int.slice(0, -3); }
    return "$" + int + out + (parts[1] ? "." + parts[1] : "");
  }

  var BAND = { low: "Low risk", moderate: "Moderate risk", elevated: "Elevated risk", high: "High risk", severe: "Severe risk" };
  var RANK_REASON = { tombstoned: "identifier retired", below_onboarding_threshold: "below the evidence threshold", missing_circulating_supply: "no circulating supply", "not-in-a-published-snapshot": "not in a published ranking" };

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function day(iso) { return iso ? String(iso).slice(0, 10) : "date not recorded"; }
  function base() { return (root.DEFI_API_BASE || "").replace(/\/$/, ""); }

  // One request to the #226 contract. Resolves { ok, status, body } and never
  // throws, so every caller renders a state.
  async function api(method, path, body) {
    try {
      var res = await root.fetch(base() + "/api/v1/watchlists/assets" + (path || ""), {
        method: method, credentials: "include",
        headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
      var j = null;
      try { j = await res.json(); } catch (e) { j = null; }
      if (!j && res.ok && res.status !== 204) throw new Error("unreadable answer");
      return { ok: res.ok, status: res.status, body: j || {} };
    } catch (e) {
      return { ok: false, status: 0, body: { error: "network", message: e.message } };
    }
  }

  // "27 → 35 (+8) since added 2026-11-24". Both values are published ratings;
  // a missing or unscored side says so instead of inventing a change.
  function sinceText(from, to, label) {
    if (!from) return label + ": no earlier rating recorded";
    var when = " since " + label + " " + day(from.as_of);
    // Not scored now (withheld, partial, insufficient): no earlier number is
    // printed beside it, as on the asset page; the rating record keeps history.
    if (!to || to.value == null) return "not scored now; " + (from.value == null ? "also not scored" : "rated") + " at " + label + " " + day(from.as_of);
    if (from.value == null) return "not scored → " + to.value + "/100" + when;
    var d = to.value - from.value;
    return from.value + " → " + to.value + " (" + (d > 0 ? "+" : d < 0 ? "−" : "±") + Math.abs(d) + ")" + when +
      (from.band !== to.band ? "; band " + (BAND[from.band] || from.band) + " → " + (BAND[to.band] || to.band) : "") +
      (from.model_version && to.model_version && from.model_version !== to.model_version ? "; the model changed too" + (d ? ", so part of this may be the method" : "") : "") +
      (from.corrected ? "; the earlier figure was corrected later" : "");
  }

  // The same day, figure and band: two sentences would say one thing twice.
  function sameRating(a, b) { return !!a && !!b && day(a.as_of) === day(b.as_of) && a.value === b.value && a.band === b.band; }

  // What the row shows, as data, so it can be tested without a browser.
  function itemView(it) {
    var g = it.rating || null, flags = [];
    var tomb = it.lifecycle && it.lifecycle.status === "tombstoned";
    if (tomb) flags.push({ state: "withheld", text: "Identifier retired" });
    if (g && g.withheld_reason === "model_withdrawn") flags.push({ state: "withheld", text: "Model version withdrawn" });
    else if (g && g.value == null) flags.push({ state: g.withheld_reason === "override_withholding" || g.status === "withheld" ? "withheld" : g.status === "partially_assessed" ? "partial" : "insufficient",
      text: g.status === "partially_assessed" ? "Partially assessed" : "Not scored" });
    if (it.cap_status === "stale") flags.push({ state: "stale", text: "Cap stale" });
    if (it.coverage_state === "lost") flags.push({ state: "unavailable", text: "Coverage lost since " + day(it.coverage_since) });
    // A field the service left out could not be read; null means there is none.
    var noRating = it.rating_unavailable || it.rating === undefined;
    var unread = [noRating && "rating", it.rank_status === undefined && "rank"].filter(Boolean);
    if (unread.length && !tomb) flags.push({ state: "unavailable", text: (unread.length === 2 ? "Rating and rank" : unread[0] === "rank" ? "Rank" : "Rating") + " not loaded" });
    if (it.rank_status !== undefined && it.rank_status !== "ranked" && it.rank_status !== "tied" && !tomb) flags.push({ state: "insufficient", text: "Unranked" });
    return {
      tombstoned: tomb,
      successor: tomb && it.lifecycle.successor_id ? { id: it.lifecycle.successor_id, name: it.lifecycle.successor_name || it.lifecycle.successor_id } : null,
      name: it.name || it.symbol || it.asset_id, symbol: it.name && it.symbol !== it.name ? it.symbol || "" : "",
      rank: it.rank_status === undefined ? "Rank not loaded" : it.rank_status === "ranked" || it.rank_status === "tied" ? "#" + it.rank + (it.rank_status === "tied" ? " (tied)" : "") : "Unranked" + (it.rank_reason ? ": " + (RANK_REASON[it.rank_reason] || String(it.rank_reason).replace(/[-_]/g, " ")) : ""),
      // One formatter per quantity (#535): the shared module keeps every digit
      // of the API's decimal string, as the index and comparison do.
      cap: it.cap_usd != null && it.cap_status !== "unavailable" ? usd(it.cap_usd) : it.rank_status === undefined ? "Cap not loaded" : "No cap published",
      capAsOf: it.cap_as_of,
      sinceAdded: !noRating && it.rating_at_added !== undefined && (g || it.rating_at_added) ? sinceText(it.rating_at_added, g, "added") : null,
      sinceVisit: it.rating_at_last_visit ? sinceText(it.rating_at_last_visit, g, "last visit") : null,
      sinceBoth: sameRating(it.rating_at_added, it.rating_at_last_visit) ? sinceText(it.rating_at_added, g, "added and last visit") : null,
      flags: flags,
    };
  }

  // Items the legacy widget (assets/js/watchlist.js) left in this browser.
  // Read-only: offered for import, never written or removed here.
  function legacyItems(storage) {
    var out = [];
    if (!storage) return out;
    for (var i = 0; i < storage.length; i++) {
      var k = storage.key(i);
      if (!/^defi\.watchlist\./.test(k)) continue;
      try {
        var v = JSON.parse(storage.getItem(k));
        (Array.isArray(v) ? v : (v && v.items) || []).forEach(function (x) { if (x && x.item) out.push({ item: String(x.item), kind: x.kind || null, label: x.label || null }); });
      } catch (e) { /* not JSON: ignore */ }
    }
    return out;
  }

  root.DefiWatchlist = { BAND: BAND, api: api, sinceText: sinceText, itemView: itemView, legacyItems: legacyItems };
})(typeof window !== "undefined" ? window : globalThis);
