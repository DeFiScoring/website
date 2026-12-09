/* DeFi Scoring – research-source.js
 *
 * Where the public research pages (/research/, #217–#219) get their data.
 * This is the ONLY module that knows; the page scripts render whatever it
 * returns and never rank, filter or compute a quantity themselves.
 *
 * Two modes:
 *   "fixture"  (default today)  dated synthetic snapshots under
 *              /assets/fixtures/research/. This file stands in for the server:
 *              it applies the API's filter, sort and pagination to the fixture
 *              so the page code is the same in both modes. Every answer is
 *              marked demo, and the pages label it so.
 *   "live"     GET /api/v1/rankings/{cohort} (contract in #217, owned by
 *              #111/#110). Off until those ship: enable with
 *              window.DEFI_RESEARCH_LIVE = true. Nothing else changes.
 *
 * Answer shape (both modes):
 *   { ok: true, snapshot, rows, total, page, pages, cohorts, snapshots, demo }
 *   { ok: false, reason: "unavailable"|"not-found", message, lastGood? }
 */
(function (root) {
  "use strict";

  var FIXTURES = "/assets/fixtures/research/";
  var PAGE_SIZE = 25;
  var SORTS = ["rank", "-rank", "name", "-name", "severity", "-severity"];

  function live() { return root.DEFI_RESEARCH_LIVE === true; }

  async function getJson(url) {
    var res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) { var e = new Error("HTTP " + res.status); e.status = res.status; throw e; }
    return res.json();
  }

  function norm(s) { return String(s == null ? "" : s).toLowerCase(); }

  // ---- Fixture stand-in for the server ---------------------------------------

  var manifestP = null;
  function manifest() {
    if (!manifestP) manifestP = getJson(FIXTURES + "index.json").catch(function (e) { manifestP = null; throw e; });
    return manifestP;
  }

  function matches(row, q) {
    if (q.cls && row.classes.indexOf(q.cls) < 0) return false;
    if (q.band && (row.rating.band || "none") !== q.band) return false;
    if (q.status && row.rating.status !== q.status) return false;
    if (q.q) {
      var needle = norm(q.q);
      if (norm(row.name).indexOf(needle) < 0 && norm(row.symbol).indexOf(needle) < 0 && norm(row.asset_id).indexOf(needle) < 0) return false;
    }
    return true;
  }

  // Server-side sort. Rows without the sort key (unranked, withheld) go last
  // in both directions; ties keep the published order.
  function sortRows(rows, sort) {
    var desc = sort.charAt(0) === "-";
    var key = desc ? sort.slice(1) : sort;
    var val = function (r) {
      if (key === "rank") return r.rank;
      if (key === "severity") return r.rating.value;
      return norm(r.name);
    };
    return rows.map(function (r, i) { return { r: r, i: i }; }).sort(function (a, b) {
      var x = val(a.r), y = val(b.r);
      if (x == null && y == null) return a.i - b.i;
      if (x == null) return 1;
      if (y == null) return -1;
      var c = x < y ? -1 : x > y ? 1 : 0;
      return (desc ? -c : c) || a.i - b.i;
    }).map(function (o) { return o.r; });
  }

  async function fixtureRankings(q) {
    var man = await manifest();
    var cohort = man.cohorts.filter(function (c) { return c.id === q.cohort; })[0];
    if (!cohort) return { ok: false, reason: "not-found", message: "No cohort named '" + q.cohort + "'." };
    var date = q.as_of || cohort.snapshots[0];
    if (cohort.snapshots.indexOf(date) < 0) {
      return { ok: false, reason: "not-found", message: "No " + cohort.label + " snapshot dated " + date + ".", snapshots: cohort.snapshots };
    }
    var data;
    try {
      data = await getJson(FIXTURES + "rankings-" + cohort.id + "-" + date + ".json");
    } catch (e) {
      return { ok: false, reason: "unavailable", message: "The snapshot could not be loaded (" + e.message + ").",
        lastGood: cohort.snapshots.filter(function (d) { return d !== date; })[0] || null };
    }
    var all = (data.rows || []).filter(function (r) { return matches(r, q); });
    var sorted = sortRows(all, SORTS.indexOf(q.sort) >= 0 ? q.sort : "rank");
    var pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
    var page = Math.min(Math.max(1, q.page || 1), pages);
    return {
      ok: true, demo: data.snapshot.demo !== false, snapshot: data.snapshot,
      rows: sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
      total: sorted.length, unfiltered: (data.rows || []).length, page: page, pages: pages,
      latest: date === cohort.snapshots[0], snapshots: cohort.snapshots,
      cohorts: man.cohorts.map(function (c) { return { id: c.id, label: c.label }; }),
      classes: uniq((data.rows || []).reduce(function (a, r) { return a.concat(r.classes); }, [])),
    };
  }

  function uniq(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }).sort(); }

  // ---- Live API ---------------------------------------------------------------

  async function liveRankings(q) {
    var base = (root.DEFI_API_BASE || "").replace(/\/$/, "");
    var p = new URLSearchParams();
    ["as_of", "band", "status", "sort", "q"].forEach(function (k) { if (q[k]) p.set(k, q[k]); });
    if (q.cls) p.set("class", q.cls);
    if (q.page > 1) p.set("page", String(q.page));
    try {
      var j = await getJson(base + "/api/v1/rankings/" + encodeURIComponent(q.cohort) + "?" + p.toString());
      return Object.assign({ ok: true, demo: !!(j.snapshot && j.snapshot.demo) }, j);
    } catch (e) {
      return { ok: false, reason: e.status === 404 ? "not-found" : "unavailable", message: "The rankings service did not answer (" + e.message + ")." };
    }
  }

  // q: { cohort, as_of, cls, band, status, q, sort, page }
  function rankings(q) {
    q = Object.assign({ cohort: "fungible", sort: "rank", page: 1 }, q || {});
    return live() ? liveRankings(q) : fixtureRankings(q).catch(function (e) {
      return { ok: false, reason: "unavailable", message: "The demo snapshot index could not be loaded (" + e.message + ")." };
    });
  }

  root.DefiResearchSource = { rankings: rankings, mode: function () { return live() ? "live" : "fixture"; }, PAGE_SIZE: PAGE_SIZE };
})(typeof window !== "undefined" ? window : globalThis);
