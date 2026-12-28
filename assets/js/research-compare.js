/* DeFi Scoring – research-compare.js
 *
 * Peer comparison at /research/compare/?ids=a,b&as_of= (#219).
 *
 * Renders DefiResearchSource.compare(): the subjects in the order given and
 * the server's comparability verdict. This file makes no comparability
 * decision: a failed check becomes a visible warning and turns off the
 * "differs" marks, exactly as the verdict says. Nothing here ranks the
 * selection or names a winner; values sit side by side.
 */
(function () {
  "use strict";
  var S = window.DefiStatus, SRC = window.DefiResearchSource;
  var view = document.getElementById("research-compare");
  if (!view || !S || !SRC) return;
  var $ = function (id) { return document.getElementById(id); };

  var BAND_LABEL = { low: "Low risk", moderate: "Moderate risk", elevated: "Elevated risk", high: "High risk", severe: "Severe risk" };
  var BAND_MARK = { low: "○", moderate: "◔", elevated: "◑", high: "◕", severe: "●" };
  var REASON = {
    subject_tombstoned: "Asset merged, migrated or removed",
    subject_excluded: "Outside what the class model covers",
    subject_model_mismatch: "The model does not cover this kind of asset",
    override_withholding: "Withheld by a reviewer while evidence is checked",
    class_model_not_ready: "No approved model for this class yet",
    below_onboarding_threshold: "Below the evidence threshold to be rated",
    required_dimension_insufficient: "A required dimension lacks evidence",
    sources_in_conflict: "Sources disagree beyond tolerance",
    input_stale: "A required input is out of date",
    missing_circulating_supply: "Circulating supply is not published",
  };

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function day(iso) { return iso ? String(iso).slice(0, 10) : ""; }
  var fmt = window.DefiTable.fmt; // the one formatter per quantity (#535)

  function readQuery() {
    var p = new URLSearchParams(location.search);
    return { ids: (p.get("ids") || "").split(",").map(function (x) { return x.trim(); }).filter(Boolean), as_of: p.get("as_of") || null };
  }
  function hrefFor(ids, asOf) {
    var p = new URLSearchParams();
    if (ids.length) p.set("ids", ids.join(","));
    if (asOf) p.set("as_of", asOf);
    var vw = new URLSearchParams(location.search).get("view"); // applied saved view (#233)
    if (vw) p.set("view", vw);
    return location.pathname + (p.toString() ? "?" + p.toString() : "");
  }
  function go(ids, asOf, focusSel) {
    history.pushState(null, "", hrefFor(ids, asOf));
    view.dispatchEvent(new CustomEvent("defi:query")); // the Views menu re-checks "modified" (#233)
    load().then(function (r) { var f = r !== false && focusSel && view.querySelector(focusSel); if (f) f.focus(); });
  }

  // ---- Cells --------------------------------------------------------------
  var NONE = function (text) { return S.badge("unavailable", { text: text || "No value" }); };
  // The one way a rating is cited (#220): subject, value or reason, band,
  // as-of, model and a link to the rating as published.
  function cite(assetId, g, name, snapAsOf, condition) {
    return window.DefiCitation ? window.DefiCitation.html({ subject_type: "asset", asset_id: assetId, snapshot_id: g.snapshot_id, value: g.value,
      band: g.band, status: g.status, withheld_reason: g.withheld_reason, as_of: g.as_of, model_version: g.model_version, horizon: g.horizon,
      snapshot_as_of: snapAsOf, critical_condition: condition }, { name: name }) : "";
  }
  function ratingCell(x, asOf) {
    var g = x.rating || {};
    var citation = cite(x.asset_id, g, x.name, x.snapshot_as_of, x.critical_condition);
    var link = '<a class="rs-sub" href="/research/asset/?id=' + esc(x.asset_id) + "&amp;as_of=" + esc(day(x.snapshot_as_of)) + (g.snapshot_id ? "&amp;snapshot=" + esc(g.snapshot_id) : "") + '">Rating details<span class="defi-sr-only"> for ' + esc(x.name) + "</span></a>";
    if (g.model_withdrawn || x.not_in_force) citation = '<span class="rs-reason" data-not-in-force>' + (g.model_withdrawn ? "Model version withdrawn, not" : "Not") + " in force now</span>" + citation;
    if (!g.snapshot_id && g.status === "not_published") return NONE("No published rating") + link;
    if (g.value == null) {
      return S.badge(g.status === "partially_assessed" ? "partial" : g.withheld_reason === "override_withholding" ? "withheld" : "insufficient",
        { text: g.status === "partially_assessed" ? "Partially assessed" : "Not scored" }) + '<span class="rs-reason">' + esc(REASON[g.withheld_reason] || g.withheld_reason || "") + "</span>" + citation + link;
    }
    return '<span class="rs-sev">' + esc(g.value) + '</span><span class="rs-sub" style="display:inline"> /100</span>' +
      '<span class="rs-band rs-band--' + esc(g.band) + '" data-mark="' + (BAND_MARK[g.band] || "") + '">' + esc(BAND_LABEL[g.band] || g.band) + "</span>" + citation + link;
  }
  // Each row: label, unit note, per-subject html, and a comparable key used
  // only to say whether the published values differ (never which is better).
  function rows(ok, dimKeys) {
    var R = [];
    R.push({ label: "Classes and peer group", cells: ok.map(function (x) {
      return esc(x.classes.join(", ")) + '<span class="rs-sub">' + (x.peer_group ? esc(x.peer_group.name) : "No peer group") + "</span>"; }) });
    // Market capitalization and value at issuer NAV are different measures, from
    // different lists (#171): when both are present each cell says which it is.
    var kinds = ok.map(function (x) { return x.measure ? x.measure.key : ""; }), one = kinds.every(function (k) { return k === kinds[0]; }), m = one ? ok[0].measure : null;
    var by = function (x) { return one ? "" : '<span class="rs-sub" data-measure>by ' + esc(x.measure ? x.measure.noun : "market capitalization") + "</span>"; };
    R.push({ label: one ? "Rank by " + (m ? m.noun : "capitalization") : "Rank in its own list", unit: one ? "in cohort" : "not one ranking", key: one ? function (x) { return x.rank; } : null, cells: ok.map(function (x) {
      return x.rank == null ? S.badge("insufficient", { text: "Unranked" }) + '<span class="rs-reason">' + esc(REASON[x.rank_reason] || x.rank_reason || "") + "</span>"
        : '<span class="num">#' + esc(x.rank) + "</span>" + (x.rank_status === "tied" ? " (tied)" : "") + by(x); }) });
    R.push({ label: one ? (m ? m.short : "Circulating cap") : "Published value", unit: one ? "USD" : "USD, different measures", key: one ? function (x) { return x.cap_usd; } : null, cells: ok.map(function (x) {
      return x.cap_usd == null ? NONE() + (x.cap_note ? '<span class="rs-reason">' + esc(x.cap_note) + "</span>" : "") : '<span class="num">' + esc(fmt(x.cap_usd, "usd")) + '</span><span class="rs-sub">as of ' + esc(day(x.cap_as_of)) + "</span>" + (x.cap_status === "stale" ? S.badge("stale") : "") + by(x); }) });
    R.push({ label: "Overall risk severity", unit: "0–100, higher = more risk", key: function (x) { return x.rating.value; }, cells: ok.map(ratingCell) });
    dimKeys.forEach(function (k) {
      var lab = ok[0].dimensions.filter(function (d) { return d.key === k; })[0].label;
      R.push({ label: lab, unit: "dimension severity 0–100", dim: k, key: function (x) { var d = dimOf(x, k); return d && d.value; }, cells: ok.map(function (x) {
        var d = dimOf(x, k);
        // #119 status words; a reviewer hold is insufficient + override_withholding.
        var st = !d ? "insufficient" : d.reason === "override_withholding" ? "withheld" : S.fromStatus(d.status);
        if (!d || d.value == null) return S.badge(st || "insufficient", { text: "No value" });
        return '<span class="num">' + esc(d.value) + "</span>" + (st ? " " + S.badge(st) : "");
      }) });
    });
    R.push({ label: "Confidence", key: function (x) { return x.rating.confidence; }, cells: ok.map(function (x) { return esc(x.rating.confidence || "n/a"); }) });
    R.push({ label: "Coverage", unit: "of required inputs", key: function (x) { return x.rating.coverage; }, cells: ok.map(function (x) { return esc(fmt(x.rating.coverage, "percent") || "n/a"); }) });
    R.push({ label: "Newest evidence", unit: "days before the snapshot", key: function (x) { return x.evidence_age_days; }, cells: ok.map(function (x) {
      return x.evidence_observed_at == null ? NONE("No evidence") : '<span class="num">' + esc(x.evidence_age_days) + " days</span>" + '<span class="rs-sub">observed <span class="num">' + esc(day(x.evidence_observed_at)) + "</span></span>"; }) });
    R.push({ label: "Model version", key: function (x) { return x.model_version; }, cells: ok.map(function (x) { return x.model_version ? '<span class="rs-id">' + esc(x.model_version) + "</span>" : NONE("No model"); }) });
    R.push({ label: "Rating as of", key: function (x) { return day(x.rating.as_of); }, cells: ok.map(function (x) {
      return !x.rating.as_of ? NONE("Not dated") : '<time datetime="' + esc(x.rating.as_of) + '">' + esc(String(x.rating.as_of).slice(0, 16).replace("T", " ")) + " UTC</time>"; }) });
    return R;
  }
  function differs(r, ok) {
    if (!r.key) return false;
    var vals = ok.map(function (x) { var v = r.key(x); return v == null ? "∅" : String(v); });
    return vals.some(function (v) { return v !== vals[0]; });
  }
  function dimOf(x, k) { return (x.dimensions || []).filter(function (d) { return d.key === k; })[0]; }

  // ---- Page -----------------------------------------------------------------
  async function picker(ids, ok, asOf) {
    var full = ids.length >= SRC.MAX_COMPARE;
    var opts = "", note = "";
    if (ok.length) {
      var pr = await SRC.peers(ok[0].asset_id, asOf);
      if (pr.ok) {
        var keep = function (x) { return ids.indexOf(x.asset_id) < 0; };
        if (pr.status === "no_peer_group") {
          note = S.block("empty", { title: "Peer group", detail: "No peer group is published for " + ok[0].name + "'s class, so there are no suggested peers. Anything added is compared across groups and the checks will say so." });
        } else {
          opts += '<optgroup label="Peers in ' + esc(pr.peer_group.name) + '">' + pr.peers.filter(keep).map(function (x) {
            return '<option value="' + esc(x.asset_id) + '">' + esc(x.name) + " (" + esc(x.symbol) + ")</option>"; }).join("") + "</optgroup>";
        }
        opts += '<optgroup label="Not peers of ' + esc(ok[0].name) + '">' + pr.others.filter(keep).map(function (x) {
          return '<option value="' + esc(x.asset_id) + '">' + esc(x.name) + " (" + esc(x.symbol) + ") — not a peer: " +
            esc(x.peer_group_name ? "in " + x.peer_group_name : "no peer group") + "</option>"; }).join("") + "</optgroup>";
      }
    } else {
      var all = await SRC.tokens(asOf);
      var list = all.ok ? all.rows : [];
      opts = list.filter(function (x) { return ids.indexOf(x.asset_id) < 0; }).map(function (x) {
        return '<option value="' + esc(x.asset_id) + '">' + esc(x.name) + " (" + esc(x.symbol) + ")</option>"; }).join("");
    }
    return note + '<form class="rc-picker" id="rc-add"><div class="rs-field"><label for="rc-pick">Add an asset</label><select id="rc-pick"' + (full ? " disabled" : "") + ">" + opts + "</select></div>" +
      '<button type="submit" class="rs-btn"' + (full ? " disabled" : "") + ">Add</button>" +
      (full ? '<span class="rs-sub" style="display:inline">At most ' + SRC.MAX_COMPARE + " assets. Remove one to add another.</span>" : "") + "</form>";
  }

  var seq = 0; // the newest load; an answer for an older address is dropped
  async function load() {
    var my = ++seq;
    var q = readQuery(), body = $("rc-body");
    // The loading block stands where the first notice will, above an empty body,
    // and everything lands in one step: nothing already on screen moves down.
    body.innerHTML = "";
    body.setAttribute("aria-busy", "true");
    S.render($("rc-banners"), "loading", { title: "Comparison", view: view });
    if (!q.ids.length) {
      var first = await picker([], [], q.as_of);
      if (my !== seq) return false; // a newer load owns the page
      S.render($("rc-banners"));
      body.removeAttribute("aria-busy");
      body.innerHTML = S.block("empty", { title: "Comparison", detail: "Choose two to four assets to compare." }) + first;
      return;
    }
    var ans = await SRC.compare(q.ids, q.as_of);
    if (my !== seq) return false; // a newer load owns the page
    if (!ans.ok) {
      S.render($("rc-banners"));
      S.render(body, "unavailable", { title: "Comparison", detail: ans.unserved ? ans.message : undefined, missing: ans.unserved ? undefined : ans.message, rely: "No values are shown rather than guessed.", view: view,
        action: ans.unserved ? undefined : { label: "Try again", href: location.href } });
      return;
    }
    var shown = ans.subjects.map(function (x) { return x.asset_id; });
    if (ans.trimmed && ans.trimmed.length) history.replaceState(null, "", hrefFor(shown, q.as_of));
    var ok = ans.subjects.filter(function (x) { return x.status === "ok"; });
    if (ok.length) view.dataset.asOf = day(ok[0].snapshot_as_of); // snapshot on screen, for pinned views (#233)
    var verdict = ans.comparability || { comparable: false, checks: [] };
    var b = [];
    if (ans.demo) b.push(S.block("demo", { title: "Comparison", detail: "Invented assets and figures, not market data." }));
    if (ans.trimmed && ans.trimmed.length) {
      b.push('<div class="rs-historical" data-banner="trimmed"><strong>Only ' + ans.max + " assets can be compared.</strong> " + ans.trimmed.length +
        " further identifier" + (ans.trimmed.length === 1 ? " was" : "s were") + " left out: " + ans.trimmed.map(esc).join(", ") + ".</div>");
    }
    if (q.as_of) b.push('<div class="rs-historical" data-banner="historical"><strong>Historical view:</strong> each asset as published on or before ' + esc(q.as_of) +
      '. <a href="' + esc(hrefFor(shown, null)) + '">Compare the most recent snapshots</a></div>');
    if (ans.currency_unknown) b.push('<div class="rs-historical" data-banner="unknown"><strong>Not checked.</strong> Whether these ratings are still in force could not be checked.</div>');
    verdict.checks.filter(function (c) { return !c.ok; }).forEach(function (c) {
      b.push(S.block("partial", { title: c.label, detail: c.detail, rely: "Values are still shown side by side; differences are not marked while this check fails." })
        .replace('data-state="partial"', 'data-state="partial" data-check="' + esc(c.key) + '"'));
    });

    var h = [];
    if (verdict.checks.length) {
      h.push('<h2 class="rs-sub" style="font-size:14px">Comparability checks</h2><ul class="rc-checks">' + verdict.checks.map(function (c) {
        return '<li data-check="' + esc(c.key) + '" data-ok="' + c.ok + '"><span class="rc-mark" aria-hidden="true">' + (c.ok ? "✓" : "✕") + "</span><strong>" +
          (c.ok ? "Passed: " : "Failed: ") + esc(c.label) + "</strong>. " + esc(c.detail) + "</li>";
      }).join("") + "</ul>");
    }
    if (ok.length === 1) h.push(S.block("empty", { title: "Comparison", detail: "Add at least one more asset to compare." }));
    var pick = await picker(shown, ok, q.as_of);
    if (my !== seq) return false; // a newer load owns the page
    h.push(pick);

    // Problem subjects (not found, tombstoned) are listed, not tabulated.
    ans.subjects.filter(function (x) { return x.status !== "ok"; }).forEach(function (x) {
      var succ = x.lifecycle && x.lifecycle.successor_id;
      h.push('<div class="rs-historical" data-subject-problem="' + esc(x.status) + '"><strong>' + (x.status === "tombstoned" ? esc(x.name) + " is a retired identifier." : "Not found: " + esc(x.asset_id) + ".") + "</strong> " +
        (x.status === "tombstoned" ? esc(x.lifecycle.reason) + "." + (succ ? ' <a href="' + esc(hrefFor(shown.map(function (i) { return i === x.asset_id ? succ : i; }), q.as_of)) + '">Compare its successor instead</a>' : "") : esc(x.message || "")) +
        ' <button type="button" class="rc-remove" data-remove="' + esc(x.asset_id) + '">Remove<span class="defi-sr-only"> ' + esc(x.asset_id) + "</span></button></div>");
    });

    if (ok.length) {
      // Common dimensions only: a class-specific one appears when every
      // selected asset has it.
      var dimKeys = ok[0].dimensions.map(function (d) { return d.key; }).filter(function (k) { return ok.every(function (x) { return dimOf(x, k); }); });
      var R = rows(ok, dimKeys);
      var mark = verdict.comparable && ok.length >= 2;
      // Transposed, through the shared table (#535): a row per measure, a column per asset.
      h.push('<div class="rc-fit" data-assets="' + ok.length + '">' + (ok.length > 1 ? '<p class="rs-sub rc-more">Scroll the table sideways to see ' + (ok.length > 2 ? "all " + ok.length : "both") + " assets.</p>" : "") + window.DefiTable.html({
        id: "rc-table", className: "rc-table", plain: true, region: { className: "rc-wrap" }, complete: true,
        caption: { text: ok.length + " asset" + (ok.length === 1 ? "" : "s") + " side by side" + (q.as_of ? " as published on or before " + q.as_of : ", most recent snapshots") +
          (mark ? ". Rows whose values differ are marked “Differs”." : ok.length >= 2 ? ". Differences are not marked because a comparability check failed." : ".") },
        rows: R.map(function (r) { return Object.assign({ differs: mark && differs(r, ok) }, r); }),
        rowAttrs: function (r) { return Object.assign({}, r.dim ? { "data-dim": r.dim } : null, r.differs ? { "data-differs": "" } : null); },
        columns: [{ key: "measure", label: "Measure", rowHeader: true, cell: function (r) {
          return esc(r.label) + (r.unit ? '<span class="rs-sub">' + esc(r.unit) + "</span>" : "") + (r.differs ? '<span class="rc-differs">Differs</span>' : "");
        } }].concat(ok.map(function (x, i) {
          return { key: x.asset_id, label: x.name, headAttrs: { "data-subject": x.asset_id }, cell: function (r) { return r.cells[i]; },
            head: '<a href="/research/asset/?id=' + esc(x.asset_id) + (q.as_of ? "&amp;as_of=" + esc(q.as_of) : "") + '">' + esc(x.name) + "</a>" +
              '<span class="rs-sub">' + esc(x.symbol) + ' · <span class="rs-id">' + esc(x.asset_id.slice(0, 8)) + "…</span></span>" +
              (window.DefiWatch ? window.DefiWatch.html({ asset_id: x.asset_id, name: x.name }) : "") +
              '<button type="button" class="rc-remove" data-remove="' + esc(x.asset_id) + '">Remove<span class="defi-sr-only"> ' + esc(x.name) + " from the comparison</span></button>" };
        })),
      }) + "</div>");
      h.push('<p class="rs-sub">Link to this comparison: <a href="' + esc(hrefFor(shown, q.as_of)) + '" data-share>' + esc(location.origin + hrefFor(shown, q.as_of)) + "</a></p>");
    }
    S.render($("rc-banners"));
    $("rc-banners").innerHTML = b.join("");
    body.removeAttribute("aria-busy");
    body.innerHTML = h.join("");
    S.announce(view, ok.length + " asset" + (ok.length === 1 ? "" : "s") + " compared. " +
      (verdict.checks.length ? (verdict.comparable ? "All comparability checks passed." : verdict.checks.filter(function (c) { return !c.ok; }).length + " comparability check(s) failed.") : ""));
  }

  view.addEventListener("submit", function (e) {
    if (e.target.id !== "rc-add") return;
    e.preventDefault();
    var v = $("rc-pick").value, q = readQuery();
    if (v && q.ids.indexOf(v) < 0) go(q.ids.concat([v]), q.as_of, "#rc-pick");
  });
  view.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-remove]");
    if (!b) return;
    var q = readQuery(), id = b.getAttribute("data-remove");
    go(q.ids.filter(function (x) { return x !== id; }), q.as_of, "#rc-pick");
  });
  window.addEventListener("popstate", function () { load().then(function (r) { if (r !== false) SRC.focusHeading(true); }); });
  if (window.DefiWatch) window.DefiWatch.wire(view);
  if (window.DefiViewsMenu) window.DefiViewsMenu.mount(view, { kind: "compare", slot: document.getElementById("vw-slot") });
  load().then(function () { SRC.focusHeading(); });
})();
