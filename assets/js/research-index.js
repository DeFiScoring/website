/* DeFi Scoring – research-index.js
 *
 * The public asset index at /research/ (#217). Renders what
 * DefiResearchSource.rankings() returns, in the order it returns it.
 *
 * This file never ranks, re-orders, filters or computes a capitalization: the
 * source (the API, or its fixture stand-in) does that, and the page shows the
 * answer. test/research-index-a11y.cjs checks the order and greps this file
 * for arithmetic on cap fields.
 *
 * URL state: ?cohort=&as_of=&class=&band=&status=&q=&sort=&page= so a view is
 * linkable and reproducible. Sort headers follow the rank-table contract in
 * docs/chart-tables.md (buttons, aria-sort on the active column, announced).
 */
(function () {
  "use strict";
  var S = window.DefiStatus, SRC = window.DefiResearchSource;
  var view = document.getElementById("research-index");
  if (!view || !S || !SRC) return;
  var $ = function (id) { return document.getElementById(id); };

  // `view` marks an applied saved view (#233); it is kept while filters change.
  var FIELDS = ["cohort", "as_of", "class", "chain", "band", "status", "q", "sort", "page", "compare", "view"];
  var BAND_LABEL = { low: "Low risk", moderate: "Moderate risk", elevated: "Elevated risk", high: "High risk", severe: "Severe risk" };
  // Symbol per band, so a band never depends on colour alone.
  var BAND_MARK = { low: "○", moderate: "◔", elevated: "◑", high: "◕", severe: "●" };
  var STATUS_LABEL = { rated: "Rated", partially_assessed: "Partially assessed", withheld: "Withheld", pending_review: "Pending review", not_applicable: "Not applicable", not_listed: "Not in this list", not_published: "Not scored" };
  // Abstention codes (#178) in words.
  var REASON = {
    subject_tombstoned: "Asset merged, migrated or removed",
    subject_excluded: "Excluded by the class model card",
    subject_model_mismatch: "The model does not cover this asset type",
    override_withholding: "Withheld by a reviewer while evidence is checked",
    class_model_not_ready: "No approved model for this class yet",
    below_onboarding_threshold: "Below the evidence threshold to be rated",
    required_dimension_insufficient: "A required dimension lacks evidence",
    sources_in_conflict: "Sources disagree beyond tolerance",
    input_stale: "A required input is out of date",
    missing_circulating_supply: "Circulating supply is not published, so there is no capitalization to rank by",
  };
  var WITHDRAWN = "Model version withdrawn";
  var CONF = { high: "High", medium: "Medium", low: "Low" };

  var label = SRC.label;

  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function day(iso) { return iso ? String(iso).slice(0, 10) : ""; }
  function shortId(id) { return id ? id.slice(0, 8) + "…" + id.slice(-4) : ""; }
  // Decimal strings are grouped as text, never parsed into a float: a
  // capitalization is shown exactly as published.
  var fmt = window.DefiTable.fmt; // the one formatter per quantity (#535)
  function detailHref(row, snap) {
    // From the live current list, open the asset as it is now: its rating can be newer than the ranking.
    return "/research/asset/?id=" + encodeURIComponent(row.asset_id) + (snap.current ? "" : "&as_of=" + encodeURIComponent(day(snap.as_of)));
  }

  // ---- URL state ----------------------------------------------------------
  function readQuery() {
    var p = new URLSearchParams(location.search), q = {};
    FIELDS.forEach(function (k) { var v = p.get(k); if (v) q[k] = v; });
    q.page = Math.max(1, parseInt(q.page, 10) || 1);
    return q;
  }
  function writeQuery(q, push) {
    var p = new URLSearchParams();
    FIELDS.forEach(function (k) {
      if (k === "page" && q.page <= 1) return;
      if (k === "sort" && q.sort === "rank") return;
      if (q[k]) p.set(k, q[k]);
    });
    var url = location.pathname + (p.toString() ? "?" + p.toString() : "");
    // The same view again is not a step to go back over.
    history[push && url !== location.pathname + location.search ? "pushState" : "replaceState"](null, "", url);
    remember();
    view.dispatchEvent(new CustomEvent("defi:query")); // the Views menu re-checks "modified" (#233)
  }

  // ---- Rendering ------------------------------------------------------------
  // Which list this is, in one line. How it was made opens under it.
  function strip(ans) {
    var s = ans.snapshot, c = s.coverage || {}, fixes = s.corrections || [], models = s.model_version ? [s.model_version] : s.rating_models;
    var id = function (v) { return '<span class="rs-id">' + esc(v) + "</span>"; };
    var item = function (k, v) { return v ? "<dt>" + esc(k) + "</dt><dd>" + v + "</dd>" : ""; };
    var line = ['Snapshot <time datetime="' + esc(s.as_of) + '">' + esc(day(s.as_of)) + "</time>", esc(s.universe_count) + " assets ranked"];
    if (c.entities_rated != null) line.push(esc(c.entities_rated) + " of " + esc(c.entities_total) + " rated, " + esc(fmt(c.cap_weighted, "percent") || "n/a") + " of cohort " + (ans.measure ? "value" : "capitalization"));
    line.push(!models ? "ratings are not part of this list" : !models.length ? "no asset here is rated" : (models.length > 1 ? "models " : "model ") + models.map(id).join(", "));
    if (fixes.length) line.push(fixes.length + (fixes.length === 1 ? " correction" : " corrections"));
    $("rs-strip").innerHTML = '<summary><span class="defi-line__text">' + line.join(" · ") + ' <span class="defi-line__more">Details</span></span></summary><dl class="rr-meta">' +
      item("Assets", esc(s.universe_note)) + item("Coverage", esc(c.note)) +
      item("Ties", esc(s.tie_policy) + (s.tie_policy_url ? ' <a href="' + esc(s.tie_policy_url) + '">Tie policy</a>' : "")) +
      fixes.map(function (k) { return item("Correction " + k.date, esc(k.note)); }).join("") +
      item("Cohorts", 'There is no rating across cohorts and no "safest" asset.') +
      (ans.demo ? "" : item("Snapshot ID", id(s.id))) + "</dl>";
    $("rs-strip").hidden = false;
  }

  function banners(ans) {
    var s = ans.snapshot, out = [];
    if (ans.demo) {
      out.push(S.line("demo", { detail: "Invented assets and figures, not market data. Nothing here is a live rating.",
        more: "This is a sample data set dated " + day(s.as_of) + ". The layout, labels and states are the ones live data will use." }));
    }
    if (ans.newer_than_current) {
      out.push('<div class="rs-historical" data-banner="set-back"><strong>Earlier snapshot in use.</strong> A snapshot dated ' + esc(ans.newer_than_current) +
        ' was published, and the current list has been set back to this one. <a href="' + esc(hrefWith({ as_of: ans.newer_than_current, page: null })) + '">View the later snapshot</a></div>');
    }
    if (!ans.latest && ans.current && day(s.as_of) > ans.current) {
      out.push('<div class="rs-historical" data-banner="not-current"><strong>Not the current snapshot.</strong> It is dated <time datetime="' + esc(s.as_of) + '">' + esc(day(s.as_of)) +
        "</time>, and the current list has been set back to an earlier one. " + '<a href="' + esc(hrefWith({ as_of: null, page: null })) + '">Go to the current snapshot</a></div>');
    } else if (!ans.latest) {
      // Not a degraded state: a deliberate view of the past. No "latest" wording.
      out.push('<div class="rs-historical" data-banner="historical"><strong>Historical snapshot</strong> dated <time datetime="' + esc(s.as_of) + '">' +
        esc(day(s.as_of)) + "</time>" + (ans.requested_as_of ? ", the one in force on " + esc(ans.requested_as_of) : "") + ". Ranks and ratings are as published on that date. " +
        '<a href="' + esc(hrefWith({ as_of: null, page: null })) + '">Go to the most recent snapshot</a></div>');
    } else if (!ans.demo && ans.status === "stale") {
      // The API holds the freshness budget; without its verdict the date stands alone.
      out.push(S.line("stale", { detail: "No newer snapshot has been published in time.", rely: "Every figure below is as of " + day(s.as_of) + "." }));
    }
    var c = s.coverage || {};
    if (c.entities_total && c.entities_rated < c.entities_total) {
      var gap = c.entities_total - c.entities_rated;
      out.push(S.line("partial", { detail: gap + " of " + c.entities_total + " assets " + (gap === 1 ? "has" : "have") + " no overall rating.",
        more: "They stay listed, each with its reason. Ranks go by size, so they are unaffected." }));
    }
    (ans.notices || []).forEach(function (n) {
      out.push(S.line("partial", { title: n.title, rely: n.rely, detail: [n.detail, n.missing && n.missing.replace(/\.$/, "") + "."].filter(Boolean).join(" ") }));
    });
    $("rs-banners").innerHTML = out.join("");
  }

  function hrefWith(changes) {
    var q = Object.assign(readQuery(), changes);
    var p = new URLSearchParams();
    FIELDS.forEach(function (k) { if (q[k] && !(k === "page" && q[k] <= 1)) p.set(k, q[k]); });
    return location.pathname + (p.toString() ? "?" + p.toString() : "");
  }

  function rankCell(r) {
    if (r.rank == null) {
      return S.badge("insufficient", { text: "Unranked" }) + '<span class="rs-reason">' + esc(REASON[r.rank_reason] || r.rank_reason || "No capitalization") + "</span>";
    }
    return esc(r.rank) + (r.rank_status === "tied" ? '<span class="rs-reason">tied</span>' : "");
  }

  var paged = true; // false when the assets of the list have no page to open
  var measure = null; // set when the cohort is not ordered by capitalization (#172)
  function capCell(r) {
    if (r.cap_usd == null) return S.badge("unavailable", { text: "No value" });
    return (measure ? '<span class="rs-sub" data-indicative>' + esc(measure.note) + "</span>" : "") + esc(fmt(r.cap_usd, "usd")) + '<span class="rs-sub">as of <time datetime="' + esc(r.cap_as_of) + '">' + esc(day(r.cap_as_of)) + "</time></span>" +
      (r.cap_status === "stale" ? S.badge("stale") : "");
  }

  // The one way a rating is cited (#220): subject, value or reason, band,
  // as-of, model and a link to the rating as published.
  function cite(assetId, g, name, snapAsOf, condition) {
    if (g.status === "not_listed" || g.status === "not_published") return ""; // no rating here to cite
    return window.DefiCitation ? window.DefiCitation.html({ subject_type: "asset", asset_id: assetId, snapshot_id: g.snapshot_id, value: g.value,
      band: g.band, status: g.status, withheld_reason: g.withheld_reason, as_of: g.as_of, model_version: g.model_version, horizon: g.horizon,
      snapshot_as_of: snapAsOf, critical_condition: condition }, { name: name, record: paged }) : "";
  }
  function ratingCell(r, snap) {
    var g = r.rating || {};
    var dated = cite(r.asset_id, g, r.name, snap.as_of, r.critical_condition);
    if (g.value == null) {
      var st = g.status === "partially_assessed" ? "partial" : g.status === "pending_review" || g.withheld_reason === "override_withholding" ? "withheld" : "insufficient";
      return S.badge(st, { text: g.status === "partially_assessed" ? "Partially assessed" : STATUS_LABEL[/^not_(listed|published)$/.test(g.status) ? g.status : ""] || "Not scored" }) +
        '<span class="rs-reason">' + esc(g.withheld_reason ? label(REASON, g.withheld_reason, "The recorded reason has no description yet") : "") + "</span>" + dated;
    }
    return '<span class="rs-sev">' + esc(g.value) + '</span><span class="rs-of">/100</span>' +
      '<span class="rs-band rs-band--' + esc(g.band) + '" data-mark="' + (BAND_MARK[g.band] || "") + '">' + esc(label(BAND_LABEL, g.band, "Band not described here")) + "</span>" +
      (g.model_withdrawn ? '<span class="rs-reason" data-withdrawn>' + WITHDRAWN + ", not in force</span>" : "") + dated;
  }

  function secondary(r) {
    var g = r.rating || {};
    return {
      classes: SRC.classes(r.classes) || "Not recorded",
      confidence: g.confidence ? label(CONF, g.confidence, "Not described here") : "n/a",
      coverage: fmt(g.coverage, "percent") || "n/a",
      status: g.model_withdrawn ? WITHDRAWN : g.status ? label(STATUS_LABEL, g.status, "Not described here") : "",
    };
  }

  function assetCell(r, s, shared) {
    var x = secondary(r);
    return (paged ? '<a href="' + esc(detailHref(r, s)) + '">' + esc(r.name) + "</a>" : esc(r.name)) +
      '<span class="rs-sub">' + esc(r.symbol) + ' · <span class="rs-id" title="' + esc(r.asset_id) + '">' + esc(shortId(r.asset_id)) + "</span></span>" +
      (shared ? '<span class="rs-dup">Ticker ' + esc(r.symbol) + " is shared by another asset; identifiers differ</span>" : "") +
      (paged ? pickBox(r) + (window.DefiWatch ? window.DefiWatch.html({ asset_id: r.asset_id, name: r.name }) : "") : '<span class="rs-sub" data-no-page>Collections have no page of their own yet.</span>') +
      '<details class="rs-more"><summary>More<span class="defi-sr-only"> about ' + esc(r.name) + "</span></summary><dl>" +
      "<dt>Classes</dt><dd>" + esc(x.classes) + "</dd><dt>Confidence</dt><dd>" + esc(x.confidence) + "</dd><dt>Inputs covered</dt><dd>" + esc(x.coverage) + ((r.rating || {}).coverage == null ? "" : " of the model's inputs") +
      "</dd><dt>Status</dt><dd>" + esc(x.status) + "</dd><dt>Identifier</dt><dd class=\"rs-id\">" + esc(r.asset_id) + "</dd></dl></details>";
  }

  function cohortLabel(ans) {
    var id = ans.snapshot.cohort;
    return (ans.cohorts.filter(function (c) { return c.id === id; })[0] || {}).label || id;
  }
  // Through the shared table (#535). This is one page of a larger answer, so
  // nothing is ordered here: rank, name and severity ask the source to sort.
  function sortBy(key, dir) {
    return go({ sort: (dir === "descending" ? "-" : "") + key, page: 1 });
  }
  function table(ans, q) {
    var s = ans.snapshot, sort = q.sort || "rank", dupes = {};
    measure = ans.measure || null;
    paged = !ans.no_pages;
    ans.rows.forEach(function (r) { dupes[r.symbol] = (dupes[r.symbol] || 0) + 1; });
    dupes[""] = 0; // no recorded ticker is not a shared ticker
    var ordered = function (key, type) { return { sort: type, serverSort: key, headAttrs: { "data-key": key } }; };
    var extra = function (key, label, more) { return Object.assign({ key: key, label: label, className: "rs-secondary", cell: function (r) { return esc(secondary(r)[key]); } }, more); };
    // Two columns whose names do not explain themselves. A narrow screen has them under "More" instead.
    return '<p class="rs-legend">Confidence is how sure the model is of a rating. Inputs covered is the share of the model\'s inputs that were observed for the asset. <a href="/methodology/#asset-risk">How ratings work</a></p>' + window.DefiTable.html({
      id: "rs-table", className: "rs-table", plain: true, region: false, complete: false, sortClass: "rs-sort",
      caption: { text: cohortLabel(ans) + " ranked by " + (measure ? measure.noun : "circulating cap") + ", " + day(s.as_of) },
      sort: { key: sort.replace(/^-/, ""), dir: sort.charAt(0) === "-" ? "descending" : "ascending", onSort: sortBy },
      rows: ans.rows, rowAttrs: function (r) { return { "data-asset": r.asset_id }; },
      columns: [
        Object.assign({ key: "rank", label: "Rank", className: "num", cell: rankCell }, ordered("rank", "number")),
        Object.assign({ key: "name", label: "Asset", rowHeader: true, cell: function (r) { return assetCell(r, s, dupes[r.symbol] > 1); } }, ordered("name", "text")),
        extra("classes", "Classes"),
        { key: "cap_usd", label: measure ? measure.label : "Circulating cap (USD)", dataLabel: measure ? measure.short : "Circulating cap", quantity: "usd", cell: capCell },
        // What the number means is said once, in the header. A narrow screen shows the
        // sort button without it (.rs-scale): the intro above says the same.
        Object.assign({ key: "severity", label: "Risk severity (0–100, higher = more risk)", dataLabel: "Risk severity",
          head: '<span>Risk severity <span class="rs-scale">(0–100, higher = more risk)</span></span>', value: function (r) { return (r.rating || {}).value; }, cell: function (r) { return ratingCell(r, s); } }, (ans.unsupported || []).indexOf("severity") >= 0 ? {} : ordered("severity", "number")),
        extra("confidence", "Confidence"), extra("coverage", "Inputs covered", { className: "rs-secondary num" }), extra("status", "Status"),
      ],
    });
  }

  // ---- Compare tray (#219) ------------------------------------------------
  // Up to SRC.MAX_COMPARE assets picked from any page, kept in ?compare= so
  // paging, sorting and reload keep the selection. Order is the order picked.
  var names = {};
  function picked() { return (readQuery().compare || "").split(",").filter(Boolean); }
  function pickBox(r) {
    names[r.asset_id] = r.name;
    var sel = picked(), on = sel.indexOf(r.asset_id) >= 0, full = !on && sel.length >= SRC.MAX_COMPARE;
    return '<label class="rs-pick"><input type="checkbox" data-compare="' + esc(r.asset_id) + '"' + (on ? " checked" : "") + (full ? " disabled" : "") +
      ' aria-describedby="rs-tray-note"> Compare<span class="defi-sr-only"> ' + esc(r.name) + "</span></label>";
  }
  function tray() {
    var el = $("rs-tray"), sel = picked(), q = readQuery();
    if (!sel.length) { el.hidden = true; el.innerHTML = '<p id="rs-tray-note" hidden></p>'; document.documentElement.style.scrollPaddingBottom = ""; return; }
    var href = "/research/compare/?ids=" + sel.map(encodeURIComponent).join("%2C") + (q.as_of ? "&as_of=" + encodeURIComponent(q.as_of) : "");
    el.hidden = false;
    el.innerHTML = '<h2 class="rs-tray-h">Compare</h2><ul>' + sel.map(function (id) {
      return '<li data-picked="' + esc(id) + '">' + esc(names[id] || shortId(id)) + ' <button type="button" class="rc-remove" data-unpick="' + esc(id) + '">Remove<span class="defi-sr-only"> ' +
        esc(names[id] || id) + " from the comparison</span></button></li>"; }).join("") + "</ul>" +
      (sel.length >= 2 ? '<a class="rs-btn rs-tray-go" href="' + esc(href) + '">Compare ' + sel.length + " assets</a>" : "") +
      '<p id="rs-tray-note" class="rs-sub">' + (sel.length < 2 ? "Select at least one more asset to compare." :
        sel.length >= SRC.MAX_COMPARE ? "At most " + SRC.MAX_COMPARE + " assets can be compared. Remove one to pick another." : "Up to " + SRC.MAX_COMPARE + " assets.") + "</p>";
    // The tray is sticky: keep focused rows from scrolling underneath it.
    document.documentElement.style.scrollPaddingBottom = (el.offsetHeight + 16) + "px";
  }
  function setPicked(sel, focusSel, msg) {
    var q = readQuery();
    q.compare = sel.join(",");
    writeQuery(q, false);
    view.querySelectorAll("input[data-compare]").forEach(function (b) {
      var id = b.getAttribute("data-compare"), on = sel.indexOf(id) >= 0;
      b.checked = on;
      b.disabled = !on && sel.length >= SRC.MAX_COMPARE;
    });
    tray();
    S.announce(view, msg + " " + sel.length + " of " + SRC.MAX_COMPARE + " selected for comparison.");
    var f = focusSel && view.querySelector(focusSel);
    if (f) f.focus();
  }

  function pager(ans) {
    var nav = $("rs-pager");
    if (ans.pages <= 1) { nav.hidden = true; nav.innerHTML = ""; return; }
    nav.hidden = false;
    nav.innerHTML =
      (ans.page > 1 ? '<a href="' + esc(hrefWith({ page: ans.page - 1 })) + '" data-page="' + (ans.page - 1) + '">Previous page</a>' : "") +
      "<span>Page " + ans.page + " of " + ans.pages + "</span>" +
      (ans.page < ans.pages ? '<a href="' + esc(hrefWith({ page: ans.page + 1 })) + '" data-page="' + (ans.page + 1) + '">Next page</a>' : "");
  }

  var datesOf = null; // the cohort whose dates the Snapshot list holds
  // Also after an answer with no list: the cohorts it names can be picked, and the
  // filters in the link stay set for the next one.
  function fillControls(ans, q) {
    var opt = function (v, label, sel) { return '<option value="' + esc(v) + '"' + (sel ? " selected" : "") + ">" + esc(label) + "</option>"; };
    var s = ans.snapshot, cohort = s ? s.cohort : q.cohort || "fungible", days = ans.snapshots;
    if (ans.cohorts) $("rs-cohort").innerHTML = ans.cohorts.map(function (c) { return opt(c.id, c.label, c.id === cohort); }).join("");
    // Select the snapshot on screen: an as_of between snapshots resolves to the one in force.
    // With no list on screen, what was asked for leads. Another cohort's dates never stay:
    // the next choice would send one along.
    if (s || days || cohort !== datesOf) {
      $("rs-asof").innerHTML = (s ? "" : opt(q.as_of || "", q.as_of || (days && !days.length && ans.cohorts ? "None published" : "Most recent"), true)) + (days || []).map(function (d, i) {
        var now = d === (ans.current || days[0]); // the API's current snapshot is not always the newest
        return opt(now ? "" : d, d + (!now ? "" : ans.newer_than_current || (ans.current && i > 0) ? " (current)" : " (most recent)"), !!s && day(s.as_of) === d);
      }).join("");
      datesOf = cohort;
    }
    // A class or chain in the link that no asset here has stays selected, so the
    // empty list is explained by a filter the reader can see and clear.
    var fill = function (k, all, values, words) {
      values = (values || []).slice();
      if (q[k] && values.indexOf(q[k]) < 0) values.push(q[k]);
      $("rs-" + k).innerHTML = opt("", all, !q[k]) + values.map(function (v) { return opt(v, Object.prototype.hasOwnProperty.call(words, v) ? words[v] : v, q[k] === v); }).join("");
    };
    fill("class", "All classes", ans.classes, SRC.CLASS);
    fill("chain", "All chains", ans.chains, SRC.CHAIN);
    ["chain", "band", "status"].forEach(function (k) {
      var off = (ans.unsupported || []).indexOf(k) >= 0;
      $("rs-" + k).disabled = off;
      $("rs-" + k).value = off ? "" : q[k] || ""; // a filter that was not applied is not shown as set
      if ($("rs-" + k).selectedIndex < 0) $("rs-" + k).value = ""; // a word the list does not have: missText names it
    });
    var on = ["class", "chain", "band", "status"].filter(function (k) { return $("rs-" + k).value; }).length;
    $("rs-fold").textContent = "Filters" + (on ? " (" + on + " on)" : "");
    $("rs-clear").classList.toggle("rs-clear--idle", !on && !q.q && !strangers(ans, q).length);
  }
  // Words in the link that the two fixed lists do not have, a typing mistake for example.
  function strangers(ans, q) {
    return [["band", "severity band"], ["status", "rating status"]].filter(function (x) {
      return q[x[0]] && (ans.unsupported || []).indexOf(x[0]) < 0 && ![].some.call($("rs-" + x[0]).options, function (o) { return o.value === q[x[0]]; });
    }).map(function (x) { var w = String(q[x[0]]); return x[1] + ' "' + (w.length > 40 ? w.slice(0, 40) + "…" : w) + '"'; });
  }
  // What the reader has chosen and typed, whether or not it has been applied. A
  // control that is off or still empty says nothing: the link keeps its value.
  function controls() {
    var q = { q: $("rs-q").value.trim(), page: 1 };
    ["cohort", "as_of", "class", "chain", "band", "status"].forEach(function (k) {
      var el = $("rs-" + k.replace("_", ""));
      if (el.options.length && !el.disabled) q[k] = el.value;
    });
    return q;
  }
  // A miss says what was looked for and where, so it does not read as "there is no such asset".
  function missText(ans, q) {
    var s = ans.snapshot, where = " in " + cohortLabel(ans) + ", snapshot " + day(s.as_of) + ".";
    var filtered = ["class", "chain", "band", "status"].some(function (k) { return q[k] && (ans.unsupported || []).indexOf(k) < 0; });
    var odd = strangers(ans, q);
    return (odd.length ? "There is no " + odd.join(" and no ") + ". " : "") + (!q.q ? "No asset matches the filters" : 'No asset matches "' + q.q + '"' + (filtered ? " and the other filters" : "")) + where +
      (q.q ? " Search covers name, ticker and " + (s.cohort === "nft" ? "col_" : "ast_") + " identifier, not contract addresses." : "");
  }

  var seq = 0;
  // This tab's index view, so the breadcrumb on the next pages can bring the
  // reader back to it (_includes/research-crumbs.html, #536). Public filters only.
  function remember() {
    try { sessionStorage.setItem("defi.research.index", location.search.slice(1)); } catch (e) { /* storage blocked: the link opens the default view */ }
  }

  // "cohort" or "snapshot" from the change of either until its list is here.
  var moved = null;
  async function load(how, note) {
    var q = readQuery();
    remember();
    $("rs-q").value = q.q || ""; // known now: text typed while the list loads is kept
    var my = ++seq;
    var results = $("rs-results");
    results.setAttribute("aria-busy", "true");
    // The first answer fills the page from the top: its loading block stands where
    // the first notice will, so nothing on screen moves when it lands (#537).
    ($("rs-bar").hidden ? $("rs-banners") : results).innerHTML = S.block("loading", { title: "Asset index" });
    // With the list gone, the pager would jump up into view, and down again after it.
    $("rs-count").hidden = $("rs-pager").hidden = true;
    if ($("rs-export")) {
      $("rs-export").hidden = true;
      var failure = $("rs-export").querySelector(".defi-state");
      if (failure) failure.remove(); // about the list that was here before
    }
    var ans = await SRC.rankings({ cohort: q.cohort || "fungible", as_of: q.as_of, cls: q.class, chain: q.chain, band: q.band, status: q.status, q: q.q, sort: q.sort || "rank", page: q.page });
    if (my !== seq) return; // a newer request owns the page
    // Another cohort or date: a class or chain that no asset there has would only
    // empty the list, so it is dropped, and the count line says so.
    if (ans.ok && moved) {
      var gone = [["class", ans.classes], ["chain", ans.chains]].filter(function (f) { return q[f[0]] && (f[1] || []).indexOf(q[f[0]]) < 0; }).map(function (f) { return f[0]; });
      var here = moved;
      moved = null;
      if (gone.length) {
        gone.forEach(function (k) { q[k] = null; });
        writeQuery(q, false);
        return load(how, (gone.length > 1 ? "Class and chain filters" : gone[0] === "class" ? "Class filter" : "Chain filter") + " cleared: not available in this " + here + ".");
      }
    }
    results.removeAttribute("aria-busy");
    // The filters arrive with the first answer (#537): their cohort and snapshot
    // options come from it, and showing them earlier meant the banners and strip
    // pushed them down the screen when the data landed.
    // With no list and no cohort to pick instead there is nothing to filter.
    $("rs-filters").hidden = !ans.ok && !ans.cohorts && !$("rs-cohort").options.length;
    $("rs-bar").hidden = false;

    if (!ans.ok) {
      $("rs-strip").hidden = true;
      $("rs-banners").innerHTML = "";
      fillControls(ans, q);
      var action = ans.lastGood ? { label: "Open the last complete snapshot (" + ans.lastGood + ")", href: hrefWith({ as_of: ans.lastGood, page: null }) }
        : ans.reason === "not-found" && ans.cohorts && !(ans.snapshots || []).length ? (q.cohort && q.cohort !== "fungible" ? { label: "Open the fungible tokens list", href: location.pathname } : { label: "Try again", href: location.href })
        : ans.reason === "not-found" ? { label: "Go to the most recent snapshot", href: hrefWith({ as_of: null, page: null }) } : { label: "Try again", href: location.href };
      // The source answered: a date with no snapshot is "nothing here", not an outage.
      if (ans.reason === "not-found") {
        S.render(results, "empty", { title: "Asset index", detail: ans.message, view: view, action: action });
        return;
      }
      S.render(results, "unavailable", { title: "Asset index", missing: ans.message, view: view,
        rely: ans.lastGood ? "The last complete snapshot is still available, labelled with its date." : "No ranks or ratings are shown rather than guessed.",
        action: action });
      // The block takes one action; an outage always also offers a retry.
      var blk = results.querySelector('[data-state="unavailable"]');
      if (ans.lastGood && blk) {
        var p = document.createElement("p"), a = document.createElement("a");
        p.className = "defi-state__action"; a.href = location.href; a.textContent = "Try again";
        p.appendChild(a); blk.appendChild(p);
      }
      return;
    }
    fillControls(ans, q);
    view.dataset.asOf = day(ans.snapshot.as_of); // snapshot on screen, for pinned views (#233)
    strip(ans);
    banners(ans);
    var count = $("rs-count"), tail = note ? " " + note : "";
    count.textContent = note || "";
    count.hidden = !note;
    if (!ans.unfiltered) {
      S.render(results, "empty", { title: "Asset index", detail: "This snapshot has no assets in the cohort.", view: view });
      S.announce(view, "No assets in this snapshot." + tail);
      return;
    }
    if (!ans.total) {
      S.render(results, "empty", { title: "No matches", detail: missText(ans, q), view: view,
        action: { label: "Clear filters", href: hrefWith({ class: null, chain: null, band: null, status: null, q: null, page: null }) } });
      S.announce(view, "0 assets match." + tail);
      return;
    }
    results.innerHTML = table(ans, q);
    tray();
    pager(ans);
    var from = (ans.page - 1) * SRC.PAGE_SIZE + 1, to = from + ans.rows.length - 1;
    count.textContent = (ans.total === ans.unfiltered ? ans.total + " assets" : ans.total + " of " + ans.unfiltered + " assets match") +
      (ans.pages > 1 ? ", showing " + from + "–" + to + " (page " + ans.page + " of " + ans.pages + ")" : "") + "." + tail;
    count.hidden = false;
    if ($("rs-export")) $("rs-export").hidden = false;
    S.announce(view, count.textContent);
    if (how === "focus") { var t = $("rs-table"); if (t) { t.setAttribute("tabindex", "-1"); t.focus(); } }
  }

  // ---- Events -----------------------------------------------------------------
  function go(changes, how) {
    var q = Object.assign(readQuery(), changes);
    writeQuery(q, true);
    return load(how);
  }
  // Every select applies as soon as it changes; the button is for the typed text.
  $("rs-filters").addEventListener("submit", function (e) { e.preventDefault(); go(controls()); });
  $("rs-filters").addEventListener("change", function (e) {
    var id = e.target.id, q = controls();
    if (id === "rs-q") return; // Enter or Search
    if (id === "rs-cohort") q.as_of = null; // another cohort has its own dates
    moved = id === "rs-cohort" ? "cohort" : id === "rs-asof" ? "snapshot" : moved;
    go(q);
  });
  // A narrow screen keeps the search field and folds the rest away, so that the
  // list starts on the first screen. On a wide one there is no fold (research-index.css).
  $("rs-fold").addEventListener("click", function () {
    this.setAttribute("aria-expanded", String($("rs-picks").classList.toggle("rs-picks--open")));
  });
  $("rs-clear").addEventListener("click", function () {
    go({ class: null, chain: null, band: null, status: null, q: null, page: 1 }).then(function () {
      if (!$("rs-clear").offsetParent) $("rs-fold").focus(); // a narrow screen shows Clear only while there is something to clear
    });
  });
  $("rs-results").addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest(".rs-sort");
    if (!b) return;
    var th = b.closest("th"), key = th.getAttribute("data-key");
    var cur = th.getAttribute("aria-sort");
    var dir = cur === "ascending" ? "descending" : "ascending";
    var label = b.textContent.replace(/ \(.*/, "");
    sortBy(key, dir).then(function () {
      S.announce(view, "Sorted by " + label + ", " + dir + ".");
      var nb = document.querySelector('#rs-table th[data-key="' + key + '"] .rs-sort');
      if (nb) nb.focus();
    });
  });
  $("rs-pager").addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("a[data-page]");
    if (!a) return;
    e.preventDefault();
    go({ page: parseInt(a.getAttribute("data-page"), 10) }, "focus");
  });
  view.addEventListener("change", function (e) {
    var id = e.target && e.target.getAttribute && e.target.getAttribute("data-compare");
    if (!id) return;
    var sel = picked().filter(function (x) { return x !== id; });
    if (e.target.checked) sel.push(id);
    setPicked(sel.slice(0, SRC.MAX_COMPARE), null, (names[id] || id) + (e.target.checked ? " added." : " removed."));
  });
  $("rs-tray").addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-unpick]");
    if (!b) return;
    var id = b.getAttribute("data-unpick");
    var sel = picked().filter(function (x) { return x !== id; });
    // Focus the row's checkbox if it is on this page, else the tray.
    setPicked(sel, view.querySelector('input[data-compare="' + id + '"]') ? 'input[data-compare="' + id + '"]' : sel.length ? "#rs-tray [data-unpick]" : "#rs-q", (names[id] || id) + " removed.");
  });
  // ---- Cohort export (#222 scope 3) -------------------------------------------
  // Every row the index shows for this snapshot and these filters (all pages,
  // in the source's order), with the snapshot id and as-of on each row. Built
  // by research-export.js, so CSV cells are formula-safe there as on the asset page.
  var exportBox = $("rs-export");
  async function exportList(X, fmt) {
    var q = readQuery();
    var base = { cohort: q.cohort || "fungible", as_of: q.as_of, cls: q.class, chain: q.chain, band: q.band, status: q.status, q: q.q, sort: q.sort || "rank", page: 1 };
    var first = await SRC.rankings(base);
    if (!first.ok) return { failed: first.message };
    var sid = function (a) { return a.snapshot.id || a.snapshot.snapshot_id; };
    var rows = first.rows.slice();
    for (var pg = 2; pg <= first.pages; pg++) {
      var a = await SRC.rankings(Object.assign({}, base, { page: pg }));
      // Every page must come from the same snapshot, or nothing is exported.
      if (!a.ok) return { failed: "page " + pg + " of the list could not be loaded" };
      if (sid(a) !== sid(first)) return { failed: "the snapshot changed while the file was being prepared" };
      rows = rows.concat(a.rows);
    }
    var filters = { class: q.class || null, chain: q.chain || null, band: q.band || null, status: q.status || null, q: q.q || null, sort: base.sort };
    if (fmt === "csv") X.download(X.cohortFileName(first, "csv"), "text/csv;charset=utf-8", X.cohortCSV(first, rows));
    else X.download(X.cohortFileName(first, "json"), "application/json", X.cohortJSON(first, rows, filters));
    return { done: "Exported " + rows.length + " rows of snapshot " + day(first.snapshot.as_of) + " as " + fmt.toUpperCase() + "." };
  }
  if (exportBox) exportBox.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-cohort-export]");
    if (b) SRC.saveFile(view, b, function (X) { return exportList(X, b.getAttribute("data-cohort-export")); });
  });
  window.addEventListener("popstate", function () { moved = null; load().then(function () { SRC.focusHeading(true); }); });
  if (window.DefiWatch) window.DefiWatch.wire(view);
  if (window.DefiViewsMenu) window.DefiViewsMenu.mount(view, { kind: "index", slot: document.getElementById("vw-slot") });
  load().then(function () { SRC.focusHeading(); });
})();
