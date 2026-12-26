/* DeFi Scoring – research-rating.js
 *
 * Rating permalink at /research/rating/?id=ast_…&snapshot=ds-… (#220).
 * Shows one rating exactly as published in one snapshot. It never shows a
 * later value in place of this one: a newer snapshot is announced with a link
 * forward, and a correction is listed with what it changed, not applied over
 * the published record.
 *
 * What a reader copies (the link and the citation) carries the full address;
 * DefiCitation itself keeps site paths, for links inside the site.
 *
 * States: loading, current, superseded, corrected, withheld (no number
 * anywhere, including the title), choose (no snapshot named) and not found
 * (both list the snapshots that do exist), unavailable. Tested in
 * test/research-rating-a11y.cjs.
 */
(function () {
  "use strict";
  var S = window.DefiStatus, SRC = window.DefiResearchSource, C = window.DefiCitation;
  var view = document.getElementById("research-rating");
  if (!view || !S || !SRC || !C) return;
  var $ = function (id) { return document.getElementById(id); };
  var body = $("rr-body");

  var BAND = { low: "Low risk", moderate: "Moderate risk", elevated: "Elevated risk", high: "High risk", severe: "Severe risk" };
  function horizon(h) { var m = /^P(\d+)D$/.exec(h || ""); return m ? m[1] + " days" : h ? String(h).replace(/_/g, " ") : "not recorded"; }
  var STATUS = { rated: "Rated", partially_assessed: "Partially assessed", withheld: "Withheld", pending_review: "Pending review", not_applicable: "Not applicable" };
  var WHY = { override_withholding: "by a reviewer while evidence is checked", subject_tombstoned: "asset merged, migrated or removed",
    subject_excluded: "outside what the class model covers", subject_model_mismatch: "the model does not cover this kind of asset",
    class_model_not_ready: "no approved model for this class yet", below_onboarding_threshold: "below the evidence threshold to be rated",
    required_dimension_insufficient: "a required dimension lacks evidence", sources_in_conflict: "sources disagree beyond tolerance",
    input_stale: "a required input is out of date" };
  // A word this page has no label for is for the console, never for the reader.
  function label(map, code, general) {
    if (Object.prototype.hasOwnProperty.call(map, code)) return map[code];
    console.warn("[research-rating] no words for:", code);
    return general;
  }
  var CL_TYPE = { model: "Model", "data-source": "Data source", coverage: "Coverage", policy: "Policy", correction: "Correction" };

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function day(iso) { return iso ? String(iso).slice(0, 10) : "date not recorded"; }
  function t(iso) { return '<time class="num" datetime="' + esc(iso || "") + '">' + esc(day(iso)) + "</time>"; }
  // What a rating said, in the words of its citation: "18/100 severity, Low risk" or "not scored: …".
  function outcomeText(r) { return C.text(r).split("; ")[0].replace(/^.*?: /, ""); }
  // The citation as it is copied: outside this site its two links have to work,
  // and nothing else there says that the figures are a demo.
  function citationText(ans) {
    var cite = citationOf(ans);
    return [C.href(cite), C.methodology(cite)].reduce(function (s, path) { return s.split(path).join(location.origin + path); }, C.text(cite, { name: ans.asset.name })) +
      (ended(ans) ? "; no longer in force" : "") + (ans.demo ? "; demo data, not market data" : "");
  }
  function copier(what) {
    return '<span class="rr-copier"><button type="button" class="rs-btn rs-btn--small rs-btn--ghost" data-copy="' + what + '">Copy ' + what + '</button><span role="status" data-copied="' + what + '"></span></span>';
  }
  // The day it was published, or, where the source does not carry that, its own date.
  function issued(s) { return s.published_at ? t(s.published_at) : "dated " + t(s.as_of); }
  function params() { var q = new URLSearchParams(location.search); return { id: q.get("id") || "", snapshot: q.get("snapshot") || "" }; }

  function citationOf(ans) {
    var g = ans.snapshot.rating || {};
    return { subject_type: "asset", asset_id: ans.asset.asset_id, snapshot_id: ans.snapshot.snapshot_id, value: g.value, band: g.band,
      status: g.status, withheld_reason: g.withheld_reason, as_of: g.as_of, model_version: g.model_version || ans.snapshot.model_version,
      horizon: g.horizon, snapshot_as_of: ans.snapshot.as_of, critical_condition: ans.snapshot.critical_condition };
  }

  function ended(ans) {
    return [ans.snapshot.model_withdrawn && "The model version behind this rating was withdrawn.", ans.not_in_force === "none" && "No rating of this asset is in force.",
      ans.not_in_force === "other" && "The current rating was set back to an earlier one."].filter(Boolean).join(" ");
  }
  function demoNote(asOf) {
    return S.block("demo", { title: "Rating record", since: asOf, detail: "Invented asset and figures, not market data." });
  }
  function banners(ans) {
    var b = [];
    if (ans.demo) b.push(demoNote(ans.snapshot.as_of));
    if (ans.superseded_by) {
      var s = ans.superseded_by;
      // Either record can withhold the rating, so neither is called a rating here.
      b.push('<div class="rs-historical" data-banner="superseded"><strong>Superseded.</strong> This record is ' + (ans.snapshot.published_at ? "as published on " : "") + issued(ans.snapshot) +
        ". A newer record, dated " + t(s.as_of) + ', has replaced it. <a href="' + esc(C.href({ asset_id: ans.asset.asset_id, snapshot_id: s.snapshot_id })) +
        '" data-forward>Go to the record of <span class="num">' + esc(day(s.as_of)) + "</span></a></div>");
    }
    if (ended(ans)) b.push('<div class="rs-historical" data-banner="not-in-force"><strong>Not in force now.</strong> ' + ended(ans) + " The record below is as published.</div>");
    if (!ans.superseded_by && ans.currency_unknown) b.push('<div class="rs-historical" data-banner="unknown"><strong>Not checked.</strong> Whether a newer rating has been published could not be checked. The record below is as published.</div>');
    if (ans.corrections_unknown) b.push('<div class="rs-historical" data-banner="corrections-unknown"><strong>Not checked.</strong> Corrections to this asset could not be loaded, so none are listed here.</div>');
    if (ans.corrections && ans.corrections.length) {
      b.push('<div class="rs-historical" data-banner="corrected"><strong>Corrected after publication.</strong> The record below is unchanged; ' +
        (ans.corrections.length === 1 ? "the correction is" : ans.corrections.length + " corrections are") + ' listed under <a href="#rr-corr-h">Corrections</a>.</div>');
    }
    return b.join("");
  }

  function record(ans) {
    var g = ans.snapshot.rating || {}, cite = citationOf(ans), why = outcomeText(cite).split("not scored: ")[1];
    var outcome = g.value != null
      ? '<p class="rr-score"><span class="rs-sev">' + esc(g.value) + '</span><span class="rs-sub" style="display:inline">/100 severity, higher means more risk</span> · ' + esc(BAND[g.band] || g.band) + "</p>"
      : '<div data-outcome="no-rating">' + S.block(g.withheld_reason === "override_withholding" ? "withheld" : "insufficient", {
          title: "Rating", detail: g.status === "partially_assessed" ? "Partially assessed: no overall rating was published in this snapshot." : "No rating was published in this snapshot.",
          missing: "The overall rating" + (why ? " (" + why + ")" : ""), rely: "The dated record and its model version below." }) + "</div>";
    var dl = [
      ["Subject", "Asset · " + esc(ans.asset.name) + (ans.asset.symbol && ans.asset.symbol !== ans.asset.name ? " (" + esc(ans.asset.symbol) + ")" : "")],
      ["Published in", esc(ans.snapshot.snapshot_id) + " · " + issued(ans.snapshot)],
      ["Rating as of", t(g.as_of)],
      ["Model version", esc(cite.model_version || "not recorded") + ' · <a href="' + esc(C.methodology ? C.methodology(cite) : "/methodology/") + '" data-methodology>Methodology</a>'],
      ["Horizon", esc(horizon(g.horizon))],
      ["Status", esc(g.status ? label(STATUS, g.status, "Not described here") : "Not recorded") + (g.withheld_reason ? " · " + esc(label(WHY, g.withheld_reason, "the recorded reason has no description yet")) : "")],
      ["Permalink", '<a href="' + esc(C.href(cite)) + '" data-self>' + esc(location.origin + C.href(cite)) + "</a>" + copier("link")],
    ];
    return '<section aria-labelledby="rr-rec-h" data-section="record"><h2 id="rr-rec-h">As published</h2>' + outcome +
      '<dl class="rr-meta">' + dl.map(function (r) { return "<dt>" + r[0] + "</dt><dd>" + r[1] + "</dd>"; }).join("") + "</dl>" +
      '<p><label for="rr-copy">Citation text</label><br><textarea id="rr-copy" class="rr-copy" readonly>' + esc(citationText(ans)) + "</textarea>" + copier("citation") + "</p>" +
      '<p><a href="/research/asset/?id=' + esc(ans.asset.asset_id) + "&amp;as_of=" + esc(day(ans.snapshot.as_of)) + "&amp;snapshot=" + esc(ans.snapshot.snapshot_id) + '" data-detail>Drivers and evidence for this snapshot</a></p></section>';
  }

  function corrections(ans) {
    if (!ans.corrections || !ans.corrections.length) return "";
    return '<section aria-labelledby="rr-corr-h" data-section="corrections"><h2 id="rr-corr-h">Corrections</h2><ul class="rl-list">' +
      ans.corrections.map(function (e) {
        return '<li data-correction="' + esc(e.id || "") + '">' + t(e.occurred_at) + " · " + esc(e.summary || "Correction") +
          '<span class="rs-sub">Recorded ' + esc(day(e.recorded_at)) + (e.amends ? "; amends an earlier entry, and both are kept" : "") + "</span></li>";
      }).join("") + "</ul></section>";
  }

  function changes(ans) {
    var h = '<section aria-labelledby="rr-cl-h" data-section="changelog"><h2 id="rr-cl-h">Methodology changes behind this rating</h2>';
    if (!ans.changelog_ok) return h + S.block("unavailable", { title: "Changelog", detail: ans.changelog_unserved, missing: ans.changelog_unserved ? undefined : "The changelog could not be loaded.", rely: "The record above." }) + "</section>";
    if (!ans.changelog.length) return h + S.block("empty", { title: "Changelog", detail: "No changelog entry names this model version or asset." }) +
      '<p><a href="/research/changelog/">Full changelog</a></p></section>';
    return h + '<ul class="rl-list">' + ans.changelog.map(function (e) {
      return '<li><span class="rl-type">' + esc(CL_TYPE[e.type] || e.type) + "</span>" + t(e.date) + ' · <a href="' + esc(e.url) + '">' + esc(e.title) + "</a></li>";
    }).join("") + '</ul><p><a href="/research/changelog/">Full changelog</a></p></section>';
  }

  // The breadcrumb's way back to the asset, once an answer names one.
  function trail(asset, asOf, snapshotId) {
    var a = $("rr-parent");
    if (!asset) { a.nextElementSibling.remove(); a.remove(); return; }
    a.textContent = asset.name;
    a.href = "/research/asset/?id=" + encodeURIComponent(asset.asset_id) + (asOf ? "&as_of=" + asOf + "&snapshot=" + encodeURIComponent(snapshotId) : "");
  }

  function notFound(ans, p) {
    $("rr-title").textContent = ans.reason === "choose" ? "Choose a rating" : "Rating not found";
    var h = ans.reason === "choose" ? '<p data-choose>' + esc(ans.message) + "</p>" : S.block("empty", { title: "Rating record", detail: ans.message });
    if (ans.snapshots && ans.snapshots.length) {
      h += '<section aria-labelledby="rr-nf-h"><h2 id="rr-nf-h">Ratings of ' + esc(ans.asset.name) + ' that were published</h2><ul class="rl-list">' +
        ans.snapshots.map(function (s) {
          // Two ratings of one day differ only in their snapshot. A source that does not carry the outcome says nothing about it.
          var twin = ans.snapshots.some(function (o) { return o !== s && day(o.as_of) === day(s.as_of); }), said = s.status ? outcomeText(s) : "";
          return '<li><a href="' + esc(C.href({ asset_id: p.id, snapshot_id: s.snapshot_id })) + '">' + t(s.as_of) + (said && " · " + esc(said.charAt(0).toUpperCase() + said.slice(1))) + "</a>" +
            (twin ? '<span class="rs-sub">Snapshot ' + esc(s.snapshot_id) + "</span>" : "") + "</li>";
        }).join("") + "</ul></section>";
    } else {
      h += '<p><a href="/research/">Browse the asset index</a></p>';
    }
    return h;
  }

  async function load() {
    var p = params();
    if (p.id) trail({ name: "Asset", asset_id: p.id });
    body.setAttribute("aria-busy", "true");
    S.render(body, "loading", { title: "Rating record", view: view });
    var ans = await SRC.rating(p.id, p.snapshot);
    body.removeAttribute("aria-busy");
    if (!ans.ok) {
      var known = ans.reason === "not-found" || ans.reason === "choose";
      $("rr-banners").innerHTML = known && ans.demo && ans.snapshots.length ? demoNote() : "";
      body.innerHTML = known ? notFound(ans, p)
        : S.block("unavailable", { title: "Rating record", missing: ans.message, action: { label: "Try again", href: location.href } });
      if (known) trail(ans.asset);
      document.title = (ans.reason === "choose" ? "Choose a rating · " + ans.asset.name + (ans.demo ? " (demo)" : "") : known ? "Rating not found" : "Rating record unavailable") + " · DeFi Scoring";
      S.announce(view, ans.reason === "choose" ? "Choose a published rating." : known ? "Rating not found." : "Rating record unavailable.");
      return;
    }
    // The title names the asset and date, never the number (#218 rule).
    var name = ans.asset.name + " rating, " + day(ans.snapshot.as_of);
    var dated = '<span class="num">' + esc(day(ans.snapshot.as_of)) + "</span>"; // a date never breaks over two lines
    $("rr-title").innerHTML = esc(ans.asset.name) + " rating, " + dated;
    trail(ans.asset, day(ans.snapshot.as_of), ans.snapshot.snapshot_id);
    $("rr-crumb").innerHTML = "Rating of " + dated;
    $("rr-crumb").parentNode.setAttribute("data-as-of", day(ans.snapshot.as_of)); // the URL names a snapshot, not a date (#536)
    document.title = name + (ans.demo ? " (demo)" : "") + " · DeFi Scoring";
    $("rr-banners").innerHTML = banners(ans);
    body.innerHTML = record(ans) + corrections(ans) + changes(ans);
    var field = $("rr-copy");
    field.style.height = field.scrollHeight + 2 + "px"; // the whole citation in view
    S.announce(view, name + " loaded" + (ans.superseded_by ? "; superseded" : ended(ans) ? "; not in force now" : "") + ".");
  }

  body.addEventListener("click", async function (e) {
    var b = e.target.closest("[data-copy]");
    if (!b) return;
    var what = b.dataset.copy, link = what === "link" && body.querySelector("[data-self]"), field = $("rr-copy");
    var out = body.querySelector('[data-copied="' + what + '"]');
    // An earlier message is no longer true: the clipboard and the selection hold one thing.
    body.querySelectorAll("[data-copied]").forEach(function (o) { o.textContent = ""; });
    try {
      await navigator.clipboard.writeText(link ? link.href : field.value);
      out.textContent = link ? "Link copied." : "Citation copied.";
    } catch (err) {
      // No clipboard here, or no permission: leave the text selected.
      if (link) getSelection().selectAllChildren(link); else { field.focus(); field.select(); }
      out.textContent = "Not copied. The " + what + " is selected, so you can copy it yourself.";
    }
  });

  load().then(function () { SRC.focusHeading(); });
})();
