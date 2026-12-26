/* DeFi Scoring – registry-record.js
 *
 * Registry and market record on the asset page (/research/asset/?id=), read
 * from the public Read API v1 (#157 directory, PR #378; #166 capitalization,
 * PR #394; coverage #167, PR #397). Contract: docs/data-contracts/
 * read-api-v1.md on those branches, schema_version 1.0.0-beta. It renders;
 * the API computes. Field rules kept here:
 * - Absent values are null with a reason, never 0. "licence" reads
 *   "Withheld under a source licence", and the field is still listed.
 * - A tombstoned or delisted id is a 200 with successor links, which stay
 *   on this site and keep the page's as_of.
 * - A 503 is "unavailable", never an empty record. "none-yet" is its own
 *   state.
 * - FDV and TVL are separate measures, never the circulating market cap.
 *
 * Off by default. It calls the API only when window.DEFI_REGISTRY_LIVE ===
 * true (the same build-flag pattern as DEFI_RESEARCH_LIVE). Otherwise the
 * panel stays hidden, as the page's shell ships it, and says nothing: the
 * demo fixtures carry no registry record, and none is invented.
 */
(function (root) {
  "use strict";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function day(iso) { return iso ? String(iso).slice(0, 10) : ""; }
  var NULL_REASON = {
    "not-recorded": "Not recorded",
    licence: "Withheld under a source licence",
    "not-applicable": "Not applicable",
    "not-available": "Not available yet",
    unknown: "Unknown",
    "not-assessed": "Not assessed",
    "not-in-a-published-snapshot": "Not in a published snapshot"
  };
  function why(r) { return NULL_REASON[r] || (r ? String(r).replace(/-/g, " ") : "No value"); }
  function absent(reason) { return '<span class="rg-null" data-null="' + esc(reason || "none") + '">' + esc(why(reason)) + "</span>"; }
  function val(v, reasons, key) { return v == null || v === "" ? absent((reasons || {})[key] || "not-recorded") : esc(v); }
  var FACET = { issuer_control: "Issuer control", freeze: "Freeze", upgrade: "Upgrade", custody: "Custody" };
  var DECISION = { included: "Included", unranked: "Catalogued, not ranked", excluded: "Excluded", pending: "Decision pending" };
  var TOMB = { redenominated: "redenominated", merged: "merged into another id", retired: "retired", delisted: "delisted", migrated: "migrated" };

  // Exact decimal string with thousands separators, 2 places for money.
  function money(s, unit) {
    if (!/^-?\d+(\.\d+)?$/.test(String(s))) return null;
    var p = String(s).split("."), i = p[0], f = (p[1] || "") + "000";
    var cents = BigInt(i.replace("-", "") + f.slice(0, 2)) + (Number(f[2]) >= 5 ? BigInt(1) : BigInt(0));
    var t = cents.toString().padStart(3, "0");
    var out = t.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + t.slice(-2);
    return (i[0] === "-" ? "−" : "") + (unit === "USD" ? "$" + out : out + " " + unit);
  }
  function assetHref(id, asOf) { return "/research/asset/?id=" + encodeURIComponent(id) + (asOf ? "&as_of=" + encodeURIComponent(asOf) : ""); }

  // /api/v1/assets/{id} envelope → html.
  function recordView(env, asOf) {
    var d = (env && env.data) || {}, m = (env && env.meta) || {}, nr = d.null_reasons || {};
    var h = "";
    if (d.status === "tombstoned" || d.status === "delisted") {
      var t = d.tombstone || {};
      h += '<div class="rs-historical" data-banner="tombstoned"><strong>This registry id was ' + esc(TOMB[t.reason] || t.reason || d.status) +
        (t.effective_at ? " on " + esc(day(t.effective_at)) : "") + ".</strong> " +
        ((t.successors || []).length ? "Continued as " + t.successors.map(function (s) { return '<a data-successor href="' + esc(assetHref(s, asOf)) + '">' + esc(s) + "</a>"; }).join(", ") + "." : "No successor is recorded.") + "</div>";
      return h + meta(m);
    }
    h += '<dl class="rg-facts">' +
      "<div><dt>Ticker</dt><dd>" + val(d.ticker, nr, "ticker") + "</dd></div>" +
      "<div><dt>Name</dt><dd>" + val(d.display_name, nr, "display_name") + "</dd></div>" +
      "<div><dt>Legal name</dt><dd>" + val(d.legal_name, nr, "legal_name") + "</dd></div>" +
      "<div><dt>Class</dt><dd>" + (d.class ? esc(d.class.replace(/_/g, " ")) : absent(nr["class"] || "not-recorded")) +
        (d.classification_status && d.classification_status !== "classified" ? ' <span class="rg-note">(' + esc(d.classification_status) + ")</span>" : "") + "</dd></div>" +
      "<div><dt>Issuer</dt><dd>" + (d.issuer && d.issuer.id ? "<code>" + esc(d.issuer.id) + "</code>" : absent(nr.issuer || "not-recorded")) + "</dd></div>" +
      "<div><dt>Status</dt><dd>" + esc(d.lifecycle || d.status) + "</dd></div></dl>";
    var inc = d.inclusion;
    if (inc) {
      h += '<p data-inclusion="' + esc(inc.decision) + '">Inclusion: <strong>' + esc(DECISION[inc.decision] || inc.decision) + "</strong>" +
        (inc.decided_at ? ", decided " + esc(day(inc.decided_at)) : "") + (inc.policy_version ? " under policy " + esc(inc.policy_version) : "") +
        ((inc.reasons || []).length ? " (" + esc(inc.reasons.map(function (r) { return String(r.code || r).replace(/_/g, " "); }).join("; ")) + ")" : "") +
        (inc.policy_url ? '. <a href="' + esc(inc.policy_url) + '">Inclusion policy</a>' : "") + ".</p>";
    }
    var deps = d.deployments || [];
    h += '<h3 class="rg-h3">Deployments</h3>' + (deps.length
      ? '<ul class="rg-list">' + deps.map(function (x) {
          var r = x.null_reasons || {};
          return "<li><code>" + esc(x.chain || x.caip2 || "") + "</code> " + (x.address ? "<code>" + esc(x.address) + "</code>" : absent(r.address)) +
            " · decimals " + (x.decimals == null ? absent(r.decimals || nr["deployments.decimals"]) : esc(x.decimals)) + "</li>";
        }).join("") + "</ul>"
      : "<p>" + absent(nr.deployments || "not-recorded") + (nr["deployments.decimals"] === "licence" ? " · decimals " + absent("licence") : "") + "</p>");
    var f = d.control_facets || [];
    if (f.length) {
      h += '<h3 class="rg-h3">Control</h3><ul class="rg-list">' + f.map(function (x) {
        return '<li data-facet="' + esc(x.facet) + '">' + esc(FACET[x.facet] || x.facet) + ": " +
          (x.value_state === "known" || x.value != null ? esc(String(x.value)) + (x.as_of ? ' <span class="rg-note">as of ' + esc(day(x.as_of)) + "</span>" : "") : absent(x.reason || "unknown")) + "</li>";
      }).join("") + "</ul>";
    }
    if (d.corrections) {
      h += '<p data-corrections="' + esc(d.corrections.marker) + '">Corrections: ' + (d.corrections.marker === "none" ? "none recorded" : esc(d.corrections.marker)) +
        (d.corrections.policy_url ? '. <a href="' + esc(d.corrections.policy_url) + '">Corrections policy</a>' : "") + ".</p>";
    }
    if ((d.provenance || []).length) {
      h += '<details class="rg-prov"><summary>Where each field comes from</summary><ul class="rg-list">' + d.provenance.map(function (p) {
        return "<li>" + esc(p.field) + ": " + esc(p.source_ref) + ", observed " + esc(day(p.observed_at)) + ", recorded " + esc(day(p.recorded_at)) + "</li>";
      }).join("") + "</ul></details>";
    }
    return h + meta(m);
  }

  // /api/v1/assets/{id}/capitalization envelope → html.
  function capView(env) {
    var d = (env && env.data) || {}, st = env && env.status, nr = d.null_reasons || {};
    var cap = d.circulating_market_cap || {};
    var h = '<h3 class="rg-h3">Circulating market capitalisation</h3>';
    if (st === "none-yet" || cap.value == null) {
      h += '<p data-cap="none">' + absent(cap.reason || (st === "none-yet" ? "not-in-a-published-snapshot" : "not-available")) + ".</p>";
    } else {
      h += '<p data-cap="' + esc(cap.value) + '"><strong>' + esc(money(cap.value, cap.unit) || cap.value) + "</strong>" +
        (d.rank != null ? " · rank " + esc(d.rank) + " in the snapshot" : d.rank_status ? " · " + esc(d.rank_status) : "") +
        (d.effective_at ? ' <span class="rg-note">snapshot ' + esc(day(d.effective_at)) + "</span>" : "") + "</p>";
    }
    function obsLine(label, o, key) {
      if (o == null) return "<li>" + label + ": " + absent(nr[key] || "not-recorded") + "</li>";
      var r = o.null_reasons || {};
      return '<li data-input="' + key + '">' + label + ": " + (o.value == null ? absent(r.value || "not-recorded") : esc(o.value) + (o.quote_currency ? " " + esc(o.quote_currency) : "")) +
        ' <span class="rg-note">observed ' + esc(day(o.observed_at)) + ", " + esc(o.source_id) + "</span></li>";
    }
    if (d.price !== undefined || d.supply !== undefined) {
      h += '<ul class="rg-list">' + obsLine("Price", d.price, "price") + obsLine("Supply (base units)", d.supply, "supply") + "</ul>";
    }
    h += '<p data-separate>Measured separately: fully diluted valuation ' + (d.fully_diluted_valuation == null ? absent(nr.fully_diluted_valuation || "not-available") : esc(money(d.fully_diluted_valuation.value || d.fully_diluted_valuation, "USD"))) +
      "; protocol TVL " + (d.protocol_tvl == null ? absent(nr.protocol_tvl || "not-available") : esc(String(d.protocol_tvl.value || d.protocol_tvl))) + ".</p>";
    if (d.divergent_definitions && d.divergent_definitions.alternatives > 1) {
      h += '<p data-divergent>' + esc(d.divergent_definitions.alternatives) + " supply definitions disagree; the methodology lists them rather than picking one.</p>";
    }
    return h;
  }
  function meta(m) {
    return '<p class="rg-meta">As of ' + esc(day(m.as_of)) + (m.known_at ? ", as known on " + esc(day(m.known_at)) : "") +
      " · schema " + esc(m.schema_version) + (m.license_notice ? '</p><p class="rg-meta" data-licence>' + esc(m.license_notice) : "") + "</p>";
  }
  function coverageText(m) {
    var c = m && m.coverage;
    if (!c) return "";
    return c.wording || (c.catalogued != null ? c.catalogued + " catalogued subjects; " + c.included + " included, " + c.unranked + " unranked, " + c.excluded + " excluded, " + c.pending + " pending." : "");
  }

  function notFound(r) {
    var e = r && r.status === 404 && r.body && r.body.data && r.body.data.error;
    return !!e && e.code === "not_found";
  }

  root.DefiRegistry = { notFound: notFound, recordView: recordView, capView: capView, coverageText: coverageText, money: money, why: why };

  /* ---------------- page ---------------- */
  var doc = root.document;
  var panel = doc && doc.getElementById("rg-panel");
  if (!panel) return;
  var body = doc.getElementById("rg-body");
  var q = new URLSearchParams(root.location.search);
  var id = q.get("id") || "", asOf = /^\d{4}-\d{2}-\d{2}$/.test(q.get("as_of") || "") ? q.get("as_of") : "";

  // A page that names no asset (a ticker with several matches, a bare URL) has
  // no record to look up either.
  panel.hidden = root.DEFI_REGISTRY_LIVE !== true || !/^(ast|col)_/.test(id);
  if (panel.hidden) return;
  // Reads go through the shared client (#538, assets/js/api-client.js): one
  // timeout, one envelope check, one error vocabulary. Its answer is mapped
  // back to { status, body } so the panel's own rules stay as they were: only
  // the v1 not_found envelope means "not in the registry". The client is fetched
  // here, so that the page does not carry it while the registry is off. If it
  // does not load, the registry did not answer.
  var api = null;
  async function client() {
    try {
      if (!root.DefiApi) await root.DefiResearchSource.script("/assets/js/api-client.js");
      api = root.DefiApi.create({ mode: "live", base: root.DEFI_API_BASE || "" });
    } catch (e) { console.warn("[registry]", e.message); }
  }
  function asEnvelope(r) {
    if (r.ok) return { status: r.httpStatus, body: { status: r.status, data: r.data, meta: r.meta, links: r.links } };
    var e = r.error || {};
    if (e.kind === "not_found") return { status: 404, body: { data: { error: { code: "not_found", message: e.message } } } };
    return { status: e.httpStatus || 0, body: null };
  }
  async function get(call) {
    if (!api) return { status: 0, body: null };
    try { return asEnvelope(await call()); } catch (e) { return { status: 0, body: null }; }
  }
  (async function () {
    body.setAttribute("aria-busy", "true");
    await client();
    var q2 = asOf ? { as_of: asOf } : {};
    var parts = await Promise.all([get(function () { return api.asset(id, q2); }), get(function () { return api.capitalization(id, q2); })]);
    var rec = parts[0], cap = parts[1];
    body.removeAttribute("aria-busy");
    // Not found only as the v1 envelope says so (#458: data.error.code). Any
    // other 404 (no dispatcher on this build, an HTML page, a stub) is the
    // service not answering, never "this id does not exist".
    if (notFound(rec)) {
      body.innerHTML = '<p data-registry="not-found">This id is not in the public registry' + (asOf ? " as of " + esc(asOf) : "") + ".</p>";
      return;
    }
    if (rec.status !== 200 || !rec.body || !rec.body.data) {
      body.innerHTML = '<p data-registry="unavailable">The registry did not answer' + (rec.status ? " (" + rec.status + ")" : "") + ". This is not an empty record; the rating above is unaffected.</p>";
      return;
    }
    var h = '<div data-registry="' + esc(rec.body.status) + '">' + recordView(rec.body, asOf);
    var retired = rec.body.data.status === "tombstoned" || rec.body.data.status === "delisted";
    if (retired) { /* a retired id has no current capitalisation */ }
    else if (cap.status === 200 && cap.body) h += capView(cap.body);
    else h += '<h3 class="rg-h3">Circulating market capitalisation</h3><p data-cap="unavailable">Capitalisation did not answer' + (cap.status ? " (" + cap.status + ")" : "") + "; no figure is shown.</p>";
    body.innerHTML = h + "</div>";
  })();
})(typeof window !== "undefined" ? window : globalThis);
