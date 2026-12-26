/* DeFi Scoring – rating-citation.js
 *
 * The one way a rating is cited (#220). Wherever a rating appears, it carries
 * its subject type, its value or the reason there is none, its band, its
 * as-of date, the model version that produced it, a link to the rating as
 * published and a link to the methodology that produced it.
 * test/rating-citation.mjs keeps an explicit list of rating renderers and
 * fails any that shows a rating without this citation (or, outside the
 * research pages, without an as-of and a /methodology/ link).
 *
 *   html(r, opts)  → a <details> whose summary reads "subject · band · date"
 *                    (the 390px form); the full citation is one activation
 *                    away and the record link is always visible beside it.
 *   text(r, opts)  → the same citation as one line, for exports and copy.
 *   href(r)        → the rating permalink.
 *   methodology(r) → the methodology link: r.methodology_url when given, else
 *                    the methodology section for the subject type.
 *
 * r: { subject_type, asset_id, snapshot_id, value|null, band|null, status,
 *      withheld_reason|null, as_of, model_version|null, horizon,
 *      snapshot_as_of (optional, to flag a rating older than its snapshot),
 *      methodology_url (optional),
 *      critical_condition (optional, #525: { state, codes, text } as the item
 *      API serves it). A recorded condition is shown outside the <details>,
 *      whatever the rating's status; absence is quoted with its date in the
 *      full citation. A record that does not carry the field says nothing. }
 * opts: { name, budgetHours (default 24), record: false where the rating has no
 *      page of its own to link to }
 *
 * The permalink is /research/rating/?id=…&snapshot=… until #216 settles the
 * final route (/assets/{id}/ratings/{snapshot_id}/ in #220).
 */
(function (root) {
  "use strict";

  var BAND = { low: "Low risk", moderate: "Moderate risk", elevated: "Elevated risk", high: "High risk", severe: "Severe risk" };
  // Every reason code of worker/lib/asset-bands.js, in words (test/rating-citation.mjs).
  var REASON = {
    override_withholding: "withheld by a reviewer",
    subject_tombstoned: "merged, migrated or removed",
    subject_excluded: "outside what the class model covers",
    subject_model_mismatch: "the model does not cover this kind of asset",
    class_model_not_ready: "no approved model for this class yet",
    below_onboarding_threshold: "below the evidence threshold",
    required_dimension_insufficient: "a required dimension lacks evidence",
    sources_in_conflict: "sources disagree beyond tolerance",
    input_stale: "a required input is out of date",
    missing_circulating_supply: "circulating supply not published",
  };
  // A code without words is for the console: a citation is read and copied.
  var unnamed = {};
  function reason(code) {
    if (!code) return "no reason recorded";
    if (Object.prototype.hasOwnProperty.call(REASON, code)) return REASON[code];
    if (!unnamed[code] && root.console) { unnamed[code] = true; root.console.warn("[rating-citation] no words for reason:", code); }
    return "the recorded reason has no description yet";
  }
  function horizon(h) { var m = /^P(\d+)D$/.exec(h || ""); return m ? "; " + m[1] + "-day horizon" : ""; }
  // Methodology section per subject type (methodology.md anchors). Asset
  // ratings have no per-version anchor yet; section 7 describes the model.
  var METHOD = { asset: "/methodology/#asset-risk" };

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function day(iso) { return iso ? String(iso).slice(0, 10) : "date not recorded"; }
  function href(r) {
    return "/research/rating/?id=" + encodeURIComponent(r.asset_id) + "&snapshot=" + encodeURIComponent(r.snapshot_id);
  }
  function methodology(r) {
    var u = r && r.methodology_url;
    return typeof u === "string" && /^\/methodology\//.test(u) ? u : METHOD[(r && r.subject_type) || "asset"] || "/methodology/";
  }
  function outcome(r) {
    if (r.value != null) return r.value + "/100 severity, " + (BAND[r.band] || r.band);
    if (r.status === "partially_assessed") return "partially assessed, no overall rating";
    return "not scored: " + reason(r.withheld_reason);
  }
  function stale(r, opts) {
    if (!r.snapshot_as_of || !r.as_of) return false;
    var h = (opts && opts.budgetHours) || 24;
    return Date.parse(r.snapshot_as_of) - Date.parse(r.as_of) > h * 3600e3;
  }
  // Pre-lineage rows have no model version; say so rather than guess (#220).
  function model(r) { return r.model_version ? "model " + r.model_version : "model version not recorded"; }

  // #525: a condition named on a reviewed override in force for this subject.
  function condition(r) {
    var c = r.critical_condition;
    if (!c) return "";
    if (c.codes && c.codes.length) {
      return "critical condition recorded: " + c.codes.map(function (x) { return String(x).replace(/_/g, " "); }).join(", ") +
        (c.state === "review_overdue" ? " (review overdue)" : "");
    }
    return c.state === "none_recorded" && c.text ? String(c.text) : "";
  }
  function hasCondition(r) { return !!(r.critical_condition && r.critical_condition.codes && r.critical_condition.codes.length); }

  // The citation is a sentence of its own, on screen and when copied.
  function kind(r) { var t = String(r.subject_type || "asset").replace(/_/g, " ").replace(/^nft\b/, "NFT"); return t.charAt(0).toUpperCase() + t.slice(1); }
  function text(r, opts) {
    return kind(r) + " rating" + (opts && opts.name ? " of " + opts.name : "") + ": " + outcome(r) +
      "; as of " + day(r.as_of) + (stale(r, opts) ? " (older than its snapshot)" : "") + "; " + model(r) +
      horizon(r.horizon) + (condition(r) ? "; " + condition(r) : "") + "; " + href(r) + "; methodology " + methodology(r);
  }

  function html(r, opts) {
    opts = opts || {};
    var S = root.DefiStatus;
    var short = r.value != null ? (BAND[r.band] || r.band) : r.status === "partially_assessed" ? "Partially assessed" : "Not scored";
    var old = stale(r, opts);
    return '<span class="defi-cite" data-citation data-subject="' + esc(r.subject_type || "asset") + '" data-as-of="' + esc(r.as_of || "") +
      '" data-model="' + esc(r.model_version || "") + '">' +
      '<details class="defi-cite__d"><summary><span class="defi-cite__subject">' + esc(r.subject_type || "asset") + "</span> · " + esc(short) +
      " · <time datetime=\"" + esc(r.as_of || "") + '">' + esc(day(r.as_of)) + "</time>" +
      (old && S ? " " + S.badge("stale", { text: "Older than snapshot" }) : "") +
      '<span class="defi-sr-only">. Show the full citation' + (opts.name ? " for " + esc(opts.name) : "") + "</span></summary>" +
      '<span class="defi-cite__full">' + esc(text(r, opts).replace(/; \/research\/rating\/.*$/, "")) + "</span></details> " +
      (hasCondition(r) ? '<strong class="defi-cite__condition" data-critical-condition="' + esc(r.critical_condition.codes.join(" ")) + '">' +
        esc(condition(r).charAt(0).toUpperCase() + condition(r).slice(1)) + "</strong> " : "") +
      // The two links move to the next line together, and the dot goes with the
      // link after it: a line never ends on a separator.
      '<span class="defi-cite__links">' + (opts.record === false ? "" : '<a class="defi-cite__link" href="' + esc(href(r)) + '">Rating record<span class="defi-sr-only">' + (opts.name ? " for " + esc(opts.name) : "") +
      ", " + esc(day(r.as_of)) + "</span></a> ") +
      '<span class="defi-cite__tail">' + (opts.record === false ? "" : "· ") + '<a class="defi-cite__method" data-methodology href="' + esc(methodology(r)) + '">Methodology<span class="defi-sr-only"> behind this rating' +
      (opts.name ? " of " + esc(opts.name) : "") + "</span></a></span></span></span>";
  }

  root.DefiCitation = { html: html, text: text, href: href, methodology: methodology };
})(typeof window !== "undefined" ? window : globalThis);
