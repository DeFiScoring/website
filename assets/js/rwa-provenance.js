/* DeFiScoring – rwa-provenance.js
 *
 * Every RWA research module renders numbers that were hand-compiled, not read
 * from a live feed. This module states that on the page, so a reader can never
 * mistake a curated dossier for a live verification.
 *
 * Usage — one line in the page, no change to the module's own JS:
 *   <div data-rwa-provenance="custody-por"></div>
 *
 * Provenance text lives in assets/data/rwa-provenance.json so updating a review
 * date is a data change, not a code change.
 *
 * A page whose figures come from research records also declares
 * data-usable-records="" on that node. The page's module reports how many of
 * its records carry a review date and a source (setUsableRecords), because a
 * review date above a page with no dated record would contradict the page:
 *   ""   not reported      -> "Review date unavailable"
 *   "0"  nothing published -> "No dated record published"
 *   "n"  n records shown   -> "Last reviewed <date>"
 *
 * FAIL-CLOSED: if the manifest cannot be fetched we still render a banner, and
 * the fallback wording is the most cautious of the set. A disclosure that
 * disappears when a fetch fails is worse than no disclosure at all, because the
 * page then looks authoritative precisely when we know least.
 */
(function () {
  if (window.DefiRwaProvenance) return;

  var MANIFEST_URL = "/assets/data/rwa-provenance.json";

  // Used when the manifest is unreachable or a module key is missing from it.
  var FAILSAFE = {
    summary: "Curated research dossier — not a live feed.",
    detail: "Figures on this page are hand-compiled from published issuer and " +
            "custodian disclosures. They are not read live from an oracle, " +
            "attestation endpoint or chain, and they can go stale. The review " +
            "date for this dossier could not be loaded — treat the figures as " +
            "indicative and confirm against the issuer before relying on them.",
    reviewed_at: null,
    sources: [],
  };

  var manifestPromise = null;

  function loadManifest() {
    if (manifestPromise) return manifestPromise;
    manifestPromise = fetch(MANIFEST_URL, { credentials: "omit" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; });
    return manifestPromise;
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // "2026-08-01" -> "1 August 2026". Returns null for anything unparseable so
  // the caller falls back to the unknown-date wording rather than printing junk.
  function formatDate(iso) {
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
    var d = new Date(iso + "T00:00:00Z");
    if (isNaN(d.getTime())) return null;
    return d.toLocaleDateString("en-GB", {
      day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
    });
  }

  function entryFor(manifest, key) {
    if (!manifest || !manifest.modules || !manifest.modules[key]) return null;
    var base = manifest.default || {};
    var mod = manifest.modules[key];
    return {
      summary: mod.summary || base.summary || FAILSAFE.summary,
      // Used, like the detail below, while no record is published.
      summary_without_records: mod.summary_without_records || null,
      detail: mod.detail || base.detail || FAILSAFE.detail,
      // Used while no record is published: the normal text describes figures the page would then not show.
      detail_without_records: mod.detail_without_records || base.detail_without_records || null,
      reviewed_at: mod.reviewed_at || base.reviewed_at || null,
      sources: mod.sources && mod.sources.length ? mod.sources : (base.sources || []),
      dataset_version: manifest.dataset_version || null,
    };
  }

  // usable: the number of dated records the page's module reported, null when
  // it has not reported, undefined when the banner does not depend on records.
  function bannerHtml(e, usable) {
    var none = usable === 0;
    var when = usable === null ? null : formatDate(e.reviewed_at);
    var meta = none
      ? "No dated record published"
      : when
        ? "Last reviewed " + esc(when)
        : "Review date unavailable";
    if (!none && e.dataset_version) meta += " · dataset " + esc(e.dataset_version);
    var detail = (none && e.detail_without_records) || e.detail;
    var summary = (none && e.summary_without_records) || e.summary;

    var sources = e.sources && e.sources.length
      ? '<div class="defi-provenance__sources"><span>Sources:</span> ' +
        e.sources.map(function (s) { return esc(s); }).join(" · ") + "</div>"
      : "";

    return (
      '<aside class="defi-provenance" role="note" aria-label="Data provenance">' +
        '<i class="defi-provenance__icon" data-lucide="book-open" aria-hidden="true"></i>' +
        '<div class="defi-provenance__body">' +
          '<p class="defi-provenance__summary">' + esc(summary) + "</p>" +
          '<p class="defi-provenance__detail">' + esc(detail) + "</p>" +
          sources +
        "</div>" +
        '<span class="defi-provenance__meta">' + meta + "</span>" +
      "</aside>"
    );
  }

  function usableOf(node) {
    var v = node.getAttribute("data-usable-records");
    if (v === null) return undefined;
    return /^\d+$/.test(v) ? Number(v) : null;
  }

  function mountAll() {
    var nodes = document.querySelectorAll("[data-rwa-provenance]");
    if (!nodes.length) return Promise.resolve();
    return loadManifest().then(function (manifest) {
      Array.prototype.forEach.call(nodes, function (node) {
        var key = node.getAttribute("data-rwa-provenance");
        var entry = entryFor(manifest, key) || FAILSAFE;
        node.innerHTML = bannerHtml(entry, usableOf(node));
      });
      if (window.lucide && typeof window.lucide.createIcons === "function") {
        window.lucide.createIcons();
      }
    });
  }

  var counts = {};   // page key -> what its module reported

  // Called by a research module with the number of its records that may be shown
  // (null: they could not be read). Only the banner of that page changes: the
  // same modules also run hidden on the export and advisor pages.
  function setUsableRecords(key, count) {
    var changed = false;
    counts[key] = count == null ? null : count;
    Array.prototype.forEach.call(document.querySelectorAll("[data-rwa-provenance]"), function (node) {
      if (node.getAttribute("data-rwa-provenance") !== key) return;
      var next = count == null ? "" : String(count);
      if (node.getAttribute("data-usable-records") === next) return;
      node.setAttribute("data-usable-records", next);
      changed = true;
    });
    if (changed) mountAll();
  }

  // undefined until that page's module has reported.
  function usableRecords(key) { return counts[key]; }

  window.DefiRwaProvenance = { mountAll: mountAll, setUsableRecords: setUsableRecords, usableRecords: usableRecords,
    _entryFor: entryFor, _bannerHtml: bannerHtml };

  // A banner that depends on records is written once the page's module has
  // reported, or when the page is ready at the latest: written earlier it would
  // show a date that the count then takes back.
  if (document.readyState === "complete" ||
      (document.readyState !== "loading" && !document.querySelector("[data-usable-records]"))) {
    mountAll();
  } else {
    if (document.readyState !== "loading") loadManifest();
    document.addEventListener("DOMContentLoaded", mountAll);
  }
})();
