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
 *   "live"     the public read API, through research-live.js and
 *              api-client.js, which are loaded only in this mode. Off by
 *              default: enable with window.DEFI_RESEARCH_LIVE = true. The two
 *              modes never mix: live mode reads no fixture.
 *
 * Answer shape (both modes):
 *   { ok: true, snapshot, rows, total, page, pages, cohorts, snapshots, demo }
 *   { ok: false, reason: "unavailable"|"not-found", message, lastGood? }
 * A live answer can add notices (what this view cannot show) and unsupported
 * (filters the source cannot apply).
 */
(function (root) {
  "use strict";

  var FIXTURES = "/assets/fixtures/research/";
  var PAGE_SIZE = 25;
  var DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  var SORTS = ["rank", "-rank", "name", "-name", "severity", "-severity"];

  function live() { return root.DEFI_RESEARCH_LIVE === true; }

  // What could not be read, in words. The raw reason is for the console only.
  function unread(what, e, more) {
    console.warn("[research] " + what + " could not be loaded: " + e.message);
    return Object.assign({ ok: false, reason: "unavailable", message: what + " could not be loaded." }, more);
  }
  async function getJson(url) {
    var res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) { var e = new Error("HTTP " + res.status); e.status = res.status; throw e; }
    // #139: the Pages SPA fallback answers a missing fixture with the home
    // page and HTTP 200. A fixture that is not JSON does not exist: not-found,
    // never "unavailable".
    var type = (res.headers && res.headers.get && res.headers.get("content-type")) || "";
    if (url.indexOf(FIXTURES) === 0 && type && !/json/i.test(type)) {
      var nf = new Error("HTTP 404 (served " + type.split(";")[0] + ")"); nf.status = 404; throw nf;
    }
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
    if (q.chain && (row.chains || []).indexOf(q.chain) < 0) return false;
    if (q.band && (row.rating.band || "none") !== q.band) return false;
    if (q.status && row.rating.status !== q.status) return false;
    if (q.q) {
      var needle = norm(q.q).trim();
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
    var cohorts = man.cohorts.map(function (c) { return { id: c.id, label: c.label }; }); // to pick another one from, also after a miss
    if (!cohort) return { ok: false, reason: "not-found", message: "No cohort named '" + q.cohort + "'.", cohorts: cohorts };
    // as_of is an observation date: the snapshot in force then is the latest
    // published on or before it, as on the asset and compare pages.
    if (q.as_of && !DAY_RE.test(q.as_of)) {
      return { ok: false, reason: "not-found", message: "'" + q.as_of + "' is not a date (YYYY-MM-DD).", snapshots: cohort.snapshots, cohorts: cohorts };
    }
    var date = q.as_of ? cohort.snapshots.filter(function (d) { return d <= q.as_of; }).sort().reverse()[0] : cohort.snapshots[0];
    if (!date) {
      return { ok: false, reason: "not-found", message: "No " + cohort.label + " snapshot was published on or before " + q.as_of + ".", snapshots: cohort.snapshots, cohorts: cohorts };
    }
    var data;
    try {
      var file = FIXTURES + "rankings-" + cohort.id + "-" + date + ".json";
      // q.memo (peers only): one fetch per file for the pages of one call (#537:
      // peers fetched the same rankings file once per page). Nothing outlives
      // the call, so a later failure is still reported as unavailable.
      data = await (q.memo ? (q.memo[file] = q.memo[file] || getJson(file)) : getJson(file));
    } catch (e) {
      return unread("The snapshot", e, { lastGood: cohort.snapshots.filter(function (d) { return d !== date; })[0] || null });
    }
    return Object.assign(pageOf(data.rows || [], q), {
      ok: true, demo: data.snapshot.demo !== false, snapshot: data.snapshot,
      latest: date === cohort.snapshots[0], snapshots: cohort.snapshots, measure: data.snapshot.measure || null,
      no_pages: cohort.id === "nft", // the sample has no record of a collection, so nothing may link to one
      requested_as_of: q.as_of && q.as_of !== date ? q.as_of : null,
      cohorts: cohorts,
      classes: uniq((data.rows || []).reduce(function (a, r) { return a.concat(r.classes); }, [])),
      chains: uniq((data.rows || []).reduce(function (a, r) { return a.concat(r.chains || []); }, [])),
    });
  }

  // One page of a complete snapshot, filtered and sorted. Both modes use it,
  // and only on every row of the snapshot, never on one page of a longer list.
  // asPublished: the rows already are in rank order, so rank keeps that order.
  function pageOf(rows, q, asPublished) {
    var sort = SORTS.indexOf(q.sort) >= 0 ? q.sort : "rank", kept = rows.filter(function (r) { return matches(r, q); });
    var sorted = asPublished && sort === "rank" ? kept : sortRows(kept, sort);
    var pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
    var page = Math.min(Math.max(1, q.page || 1), pages);
    return { rows: sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total: sorted.length, unfiltered: rows.length, page: page, pages: pages };
  }

  function uniq(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }).sort(); }

  // ---- The data's codes in words ------------------------------------------------

  // Asset classes, named as their model cards are: the demo's, then the API's
  // (worker/lib/classification.js).
  var CLASS = { native: "Native crypto asset", stablecoin: "Stablecoin", bridged: "Bridged", rwa: "Real-world asset", nft: "NFT collection",
    "defi-token": "DeFi token", "liquid-staking": "Liquid staking", "exchange-token": "Exchange token",
    native_crypto: "Native crypto asset", protocol_token: "Protocol token", receipt: "Receipt token", nft_collection: "NFT collection", unclassified: "Not classified" };
  // CAIP-2 chain ids. An id that is not here is shown as it is.
  var CHAIN = { "eip155:1": "Ethereum", "eip155:10": "Optimism", "eip155:42161": "Arbitrum One", "eip155:8453": "Base", "eip155:137": "Polygon", "eip155:56": "BNB Chain",
    "eip155:43114": "Avalanche", "eip155:100": "Gnosis", "eip155:59144": "Linea", "eip155:534352": "Scroll", "eip155:324": "zkSync Era",
    "eip155:990001": "Demo chain 990001", "eip155:990002": "Demo chain 990002" };
  // A code without words is for the console, never for the reader.
  function label(map, code, general) {
    if (Object.prototype.hasOwnProperty.call(map, code)) return map[code];
    console.warn("[research] no words for:", code);
    return general;
  }
  function classes(list) { return (list || []).map(function (c) { return label(CLASS, c, "Other"); }).join(", "); }

  // ---- Live API ---------------------------------------------------------------

  // research-live.js and the API client are fetched on the first live read, so
  // the demo build does not carry them. If they do not load, the answer is
  // "unavailable", never a fixture.
  var liveP = null;
  function script(src) {
    return new Promise(function (resolve, reject) {
      var el = document.createElement("script");
      el.src = src; el.onload = resolve;
      el.onerror = function () { el.remove(); reject(new Error(src.split("/").pop() + " did not load")); };
      document.head.appendChild(el);
    });
  }
  // The export builder, fetched on the first export so a page view does not
  // carry it. Null when it does not load; the next press tries again.
  function exporter() {
    return (root.DefiResearchExport ? Promise.resolve() : script("/assets/js/research-export.js"))
      .then(function () { return root.DefiResearchExport || null; }, function () { return null; });
  }
  // A press on a download button of the index or the asset page. job(X) saves the
  // file and answers { done: what to announce } or { failed: the reason }. The
  // reason is also shown beside the buttons: the live region cannot be seen, and
  // a button that does nothing looks broken.
  async function saveFile(view, button, job) {
    var S = root.DefiStatus, box = button.parentNode, label = button.firstChild, name = label.data, old = box.querySelector(".defi-state"), r;
    if (button.hasAttribute("aria-busy")) return;
    if (old) old.remove();
    button.setAttribute("aria-busy", "true");
    var slow = setTimeout(function () { label.data = "Preparing…"; }, 400); // a quick file needs no sign of work
    try {
      var X = await exporter();
      r = X ? await job(X) : { failed: "part of this page did not load" };
    } catch (e) { r = { failed: "the file could not be built (" + e.message + ")" }; }
    clearTimeout(slow);
    label.data = name;
    button.removeAttribute("aria-busy");
    if (r.failed) {
      console.warn("[export] " + r.failed);
      // Codes and browser messages in brackets stay in the console.
      var why = r.failed.replace(/ \(.*\)/, "").replace(/\.$/, "") + ". Nothing was downloaded. Press the button to try again.";
      box.insertAdjacentHTML("beforeend", S.block("error", { title: "Export", detail: why.charAt(0).toUpperCase() + why.slice(1) }));
      S.announce(view, "Export failed: " + why);
    } else S.announce(view, r.done);
  }
  function liveSource() {
    if (!liveP) liveP = (async function () {
      if (!root.DefiApi) await script("/assets/js/api-client.js");
      if (!root.DefiResearchLive) await script("/assets/js/research-live.js");
      return root.DefiResearchLive.create({ api: root.DefiApi.create({ mode: "live", base: root.DEFI_API_BASE || "" }), base: root.DEFI_API_BASE || "", toolkit: { page: pageOf } });
    })().catch(function (e) { liveP = null; throw e; });
    return liveP;
  }
  function fromLive(name) {
    var args = [].slice.call(arguments, 1);
    return liveSource().then(function (L) { return L[name].apply(L, args); }).catch(function (e) {
      return unread("A part of this page", e);
    });
  }

  // q: { cohort, as_of, cls, chain, band, status, q, sort, page }
  function rankings(q) {
    q = Object.assign({ cohort: "fungible", sort: "rank", page: 1 }, q || {});
    return live() ? fromLive("rankings", q) : fixtureRankings(q).catch(function (e) {
      return unread("The list of sample snapshots", e);
    });
  }

  // ---- Asset detail (#218) -------------------------------------------------
  //
  // asset(id, as_of, snapshot_id) → { ok, demo, asset, snapshot, snapshots, timeline }
  // snapshot is the one in force at as_of (the latest published on or before
  // that date), or the latest when as_of is absent. snapshot_id names one: a
  // rating and its reissue carry the same date. A tombstoned identifier
  // answers ok with asset.lifecycle.status === "tombstoned" and no snapshot.
  var ID_RE = /^(ast|col)_[0-9a-hjkmnp-tv-z]{26}$/;

  function resolveSnapshot(d, asOf) {
    var dates = Object.keys(d.snapshots || {}).sort().reverse();
    if (!dates.length) return { dates: dates, date: null };
    if (!asOf) return { dates: dates, date: dates[0] };
    var hit = dates.filter(function (x) { return x <= asOf; })[0] || null;
    return { dates: dates, date: hit };
  }

  // Not found, with the resolver hint (#222 "unknown asset identifier"): where to
  // search, and the assets whose ticker the input names. A ticker is never
  // resolved to one asset here (#149); every match is listed.
  async function notFound(id, message) {
    var c = [];
    try { if (id && !ID_RE.test(id)) c = await bySymbol(id); } catch (e) { c = []; }
    var hint = c.length
      ? " Assets with the ticker " + String(id).toUpperCase() + ": " + c.map(function (x) { return x.name + " (" + x.asset_id + ")"; }).join(", ") + "."
      : " Search by name or ticker on the research index.";
    return { ok: false, reason: "not-found", message: message + hint, candidates: c, resolver: "/research/?q=" + encodeURIComponent(id || "") };
  }

  async function fixtureAsset(id, asOf, snapshotId) {
    if (!ID_RE.test(id || "")) return notFound(id, id ? "'" + id + "' is not an asset identifier." : "This link has no asset identifier.");
    var d;
    try {
      d = await getJson(FIXTURES + "assets/" + id + ".json");
    } catch (e) {
      if (e.status === 404) return notFound(id, "No asset with identifier " + id + " in this dataset.");
      return unread("The asset record", e);
    }
    if (asOf && !DAY_RE.test(asOf)) return { ok: false, reason: "not-found", lacks: "date", asset: d.asset, message: "'" + asOf + "' is not a date (YYYY-MM-DD).", snapshots: Object.keys(d.snapshots || {}).sort().reverse() };
    var r = resolveSnapshot(d, asOf);
    if (snapshotId) {
      r.date = r.dates.filter(function (x) { return d.snapshots[x].snapshot_id === snapshotId; })[0] || null;
      if (!r.date) return { ok: false, reason: "not-found", lacks: "snapshot", asset: d.asset, message: "No rating of " + d.asset.name + " was published in snapshot " + snapshotId + ".", snapshots: r.dates };
    }
    if (asOf && !r.date && r.dates.length) {
      return { ok: false, reason: "not-found", lacks: "day", asset: d.asset, message: "No snapshot of " + d.asset.name + " was published on or before " + asOf + ".", snapshots: r.dates };
    }
    // The next newer snapshot, if any: the one that superseded this one.
    var i = r.date ? r.dates.indexOf(r.date) : -1, newer = i > 0 ? d.snapshots[r.dates[i - 1]] : null;
    return { ok: true, demo: d.demo !== false, asset: d.asset, snapshot: r.date ? d.snapshots[r.date] : null,
      snapshots: r.dates, latest: !(asOf || snapshotId) || r.date === r.dates[0], timeline: d.timeline || { events: [], coverage: null },
      superseded_by: newer ? { snapshot_id: newer.snapshot_id, as_of: newer.as_of } : null };
  }

  function asset(id, asOf, snapshotId) { return live() ? fromLive("asset", id, asOf, snapshotId) : fixtureAsset(id, asOf, snapshotId); }

  // Every asset that carries this ticker in the latest snapshot of each
  // cohort. A ticker is an attribute, never an identifier (#149): the page
  // lists the matches rather than choosing one.
  async function bySymbol(symbol) {
    if (live()) return liveSource().then(function (L) { return L.bySymbol(symbol); });
    var sym = norm(symbol);
    var man = await manifest();
    var out = [];
    for (var i = 0; i < man.cohorts.length; i++) {
      var a = await fixtureRankings({ cohort: man.cohorts[i].id, q: "", sort: "rank", page: 1 });
      var all = a.ok ? a.rows : [];
      if (a.ok && a.pages > 1) {
        for (var pg = 2; pg <= a.pages; pg++) all = all.concat((await fixtureRankings({ cohort: man.cohorts[i].id, sort: "rank", page: pg })).rows);
      }
      all.forEach(function (r) { if (norm(r.symbol) === sym) out.push({ asset_id: r.asset_id, name: r.name, symbol: r.symbol, classes: r.classes, cohort: man.cohorts[i].id }); });
    }
    return out;
  }

  // ---- Peers and comparison (#219) -------------------------------------------
  //
  // compare(ids, as_of) → { ok, demo, subjects[], comparability, trimmed, as_of }
  // comparability = { comparable, checks: [{ key, ok, label, detail }] } is the
  // server's verdict. In fixture mode this file plays the server and computes
  // it; the page only renders it (#219: "the browser performs no
  // comparability logic beyond rendering it").
  var MAX_COMPARE = 4;
  var groupsP = null;
  function peerGroups() {
    if (!groupsP) groupsP = getJson(FIXTURES + "peer-groups.json").catch(function (e) { groupsP = null; throw e; });
    return groupsP;
  }
  function groupOf(groups, id) { return groups.filter(function (g) { return g.members.indexOf(id) >= 0; })[0] || null; }

  // Every token of the lists dated asOf: general list first, then real-world
  // assets. NFT collections are not tokens and are never offered as peers.
  async function allTokens(asOf, read) {
    var out = [], lists = await Promise.all(["fungible", "rwa"].map(function (c) { return read({ cohort: c, as_of: asOf, sort: "rank", page: 1 }); }));
    for (var i = 0; i < lists.length; i++) {
      if (!lists[i].ok) { if (i === 0) return lists[0]; continue; }
      out = out.concat(lists[i].rows);
      for (var p = 2; p <= lists[i].pages; p++) out = out.concat((await read({ cohort: lists[i].snapshot.cohort, as_of: asOf, sort: "rank", page: p })).rows || []);
    }
    return { ok: true, rows: out };
  }

  async function fixturePeers(id, asOf) {
    // Peer groups and the rankings do not depend on each other: fetch both at once.
    var memo = {};
    var both = await Promise.all([peerGroups(), allTokens(asOf, function (q) { return fixtureRankings(Object.assign(q, { memo: memo })); })]);
    var pg = both[0], first = both[1];
    var g = groupOf(pg.groups, id);
    var all = [];
    if (!first.ok) return first;
    all = first.rows;
    var summary = function (r) {
      var og = groupOf(pg.groups, r.asset_id);
      return { asset_id: r.asset_id, name: r.name, symbol: r.symbol, rank: r.rank, peer_group_id: og ? og.id : null,
        peer_group_name: og ? og.name : null, rating_summary: r.rating };
    };
    var others = all.filter(function (r) { return r.asset_id !== id && (!g || g.members.indexOf(r.asset_id) < 0); }).map(summary);
    if (!g) return { ok: true, status: "no_peer_group", peer_group: null, peers: [], others: others };
    return { ok: true, status: "ok", peer_group: { id: g.id, name: g.name, definition: g.definition, definition_url: g.definition_url, model_family: g.model_family },
      peers: all.filter(function (r) { return r.asset_id !== id && g.members.indexOf(r.asset_id) >= 0; }).map(summary), others: others };
  }

  function ageDays(fromIso, toIso) {
    return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 864e5 * 10) / 10;
  }

  async function fixtureCompare(ids, asOf) {
    var seen = {};
    ids = (ids || []).filter(function (x) { if (!x || seen[x]) return false; seen[x] = 1; return true; });
    var trimmed = ids.length > MAX_COMPARE ? ids.slice(MAX_COMPARE) : [];
    ids = ids.slice(0, MAX_COMPARE);
    var pg = await peerGroups();
    var subjects = [];
    for (var i = 0; i < ids.length; i++) {
      var a = await fixtureAsset(ids[i], asOf);
      if (!a.ok) {
        if (a.reason === "unavailable") return a;
        subjects.push({ asset_id: ids[i], status: "not_found", message: a.message });
        continue;
      }
      if (a.asset.lifecycle && a.asset.lifecycle.status === "tombstoned") {
        subjects.push({ asset_id: ids[i], status: "tombstoned", name: a.asset.name, lifecycle: a.asset.lifecycle });
        continue;
      }
      var s = a.snapshot, g = groupOf(pg.groups, ids[i]);
      var newest = (s.evidence || []).reduce(function (m, e) { return !m || e.observed_at > m ? e.observed_at : m; }, null);
      subjects.push({
        status: "ok", asset_id: a.asset.asset_id, name: a.asset.name, symbol: a.asset.symbol, classes: a.asset.classes,
        subject_type: a.asset.subject_type, peer_group: g ? { id: g.id, name: g.name } : null,
        rank: s.rank, rank_status: s.rank_status, rank_reason: s.rank_reason, cap_usd: s.cap_usd, cap_as_of: s.cap_as_of, cap_status: s.cap_status, measure: s.measure || null,
        rating: s.rating, critical_condition: s.critical_condition, model_version: s.model_version, snapshot_as_of: s.as_of,
        evidence_observed_at: newest, evidence_age_days: newest ? ageDays(newest, s.as_of) : null,
        dimensions: (s.dimensions || []).map(function (d) {
          return { key: d.key, label: d.label, value: d.severity, unit: "severity 0–100", direction: "higher_is_more_risk", status: d.status, reason: d.reason || null };
        }),
      });
    }
    var ok = subjects.filter(function (x) { return x.status === "ok"; });
    var checks = [];
    if (ok.length >= 2) {
      var types = uniq(ok.map(function (x) { return x.subject_type; }));
      checks.push({ key: "subject_type", ok: types.length === 1 && types[0] === "asset", label: "Same subject type",
        detail: types.length === 1 ? "All are " + types[0] + "s." : "Mixed subject types: " + types.join(", ") + "." });
      var grp = uniq(ok.map(function (x) { return x.peer_group ? x.peer_group.id : "none"; }));
      var allGrouped = ok.every(function (x) { return x.peer_group; });
      checks.push({ key: "peer_group", ok: grp.length === 1 && allGrouped, label: "Same peer group",
        detail: grp.length === 1 && allGrouped ? "All in " + ok[0].peer_group.name + "."
          : "Not true peers: " + ok.map(function (x) { return x.symbol + " " + (x.peer_group ? "is in " + x.peer_group.name : "has no peer group"); }).join("; ") + "." });
      // Only stated when it fails: capitalization and value at issuer NAV are
      // ranked in different lists (#171), so ranks and values do not line up.
      var by = uniq(ok.map(function (x) { return x.measure ? x.measure.noun : "market capitalization"; }));
      if (by.length > 1) checks.push({ key: "measure", ok: false, label: "Ranked by the same measure",
        detail: "Ranked in different lists: " + ok.map(function (x) { return x.symbol + " by " + (x.measure ? x.measure.noun : "market capitalization"); }).join(", ") + "." });
      var mv = uniq(ok.map(function (x) { return x.model_version; }));
      checks.push({ key: "model_version", ok: mv.length === 1, label: "Same model version",
        detail: (mv.length === 1 ? "All assessed under " + mv[0] + "." : "Assessed under different model versions: " + ok.map(function (x) { return x.symbol + " " + x.model_version; }).join(", ") + ".") +
          (function (n) { return n.length ? " No overall rating for " + n.join(", ") + "." : ""; })(ok.filter(function (x) { return !x.rating || x.rating.value == null; }).map(function (x) { return x.symbol; })) });
      var dates = ok.map(function (x) { return Date.parse(x.rating.as_of); });
      var spreadH = (Math.max.apply(null, dates) - Math.min.apply(null, dates)) / 36e5;
      var budget = pg.freshness_budget_hours;
      checks.push({ key: "as_of_spread", ok: spreadH <= budget, label: "Ratings dated within " + budget + " hours of each other",
        detail: spreadH <= budget ? "All ratings dated within " + budget + " hours." : "Rating dates are " + Math.round(spreadH / 24) + " days apart: " +
          ok.map(function (x) { return x.symbol + " " + String(x.rating.as_of).slice(0, 10); }).join(", ") + "." });
    }
    return { ok: true, demo: true, as_of: asOf || null, subjects: subjects, trimmed: trimmed, max: MAX_COMPARE,
      comparability: { comparable: checks.length > 0 && checks.every(function (c) { return c.ok; }), checks: checks } };
  }

  function compare(ids, asOf) {
    return (live() ? fromLive("compare", ids, asOf) : fixtureCompare(ids, asOf)).catch(function (e) {
      return { ok: false, reason: "unavailable", message: "The comparison could not be loaded (" + e.message + ")." };
    });
  }
  function peers(id, asOf) {
    return (live() ? fromLive("peers", id, asOf) : fixturePeers(id, asOf)).catch(function (e) {
      return unread("Peers", e);
    });
  }

  // Licence register (#195 stand-in): which sources may be redistributed in an
  // export. The read API does not serve the register; its own export applies it.
  var licP = null;
  function licences() {
    if (live()) return fromLive("licences");
    if (!licP) licP = getJson(FIXTURES + "licences.json")
      .then(function (j) { return { ok: true, register: j }; })
      .catch(function (e) { licP = null; return { ok: false, reason: "unavailable", message: "The licence register could not be loaded (" + e.message + ")." }; });
    return licP;
  }

  // ---- Methodology changelog and rating permalinks (#220) --------------------
  // changelog({ type }) → { ok, entries (newest first), types, demo }
  // rating(id, snapshotId) → { ok, asset, snapshot, superseded_by, corrections,
  //   changelog (entries for its model version or naming the asset), demo }
  //   or, with no such snapshot, { ok: false, asset, snapshots, demo }: the
  //   published ones, newest first, each with the outcome it published.
  var CL_TYPES = ["model", "data-source", "coverage", "policy", "correction"];
  async function changelog(q) {
    q = q || {};
    if (live()) return fromLive("changelog", q);
    try {
      var j = await getJson(FIXTURES + "changelog.json");
      var all = (j.entries || []).slice().sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
      var entries = q.type ? all.filter(function (e) { return e.type === q.type; }) : all;
      return { ok: true, demo: true, entries: entries, total: all.length, types: CL_TYPES };
    } catch (e) {
      return { ok: false, reason: "unavailable", message: "The changelog could not be loaded (" + e.message + ")." };
    }
  }
  async function rating(id, snapshotId) {
    if (live()) return fromLive("rating", id, snapshotId);
    if (!ID_RE.test(id || "")) return { ok: false, reason: "not-found", message: id ? "'" + id + "' is not an asset identifier." : "This link has no asset identifier." };
    var d;
    try { d = await getJson(FIXTURES + "assets/" + id + ".json"); }
    catch (e) {
      if (e.status === 404) return { ok: false, reason: "not-found", message: "No asset with identifier " + id + " in this dataset." };
      console.warn("[research] the rating record could not be loaded: " + e.message);
      return { ok: false, reason: "unavailable", message: "The rating record could not be loaded." };
    }
    var dates = Object.keys(d.snapshots || {}).sort();
    var date = dates.filter(function (k) { return d.snapshots[k].snapshot_id === snapshotId; })[0];
    if (!date) return { ok: false, demo: d.demo !== false, reason: snapshotId || !dates.length ? "not-found" : "choose",
      message: snapshotId ? "No rating of " + d.asset.name + " was published in snapshot " + snapshotId + "."
        : !dates.length ? "There is no published rating of " + d.asset.name + "."
        : "A rating record is one published snapshot. Choose one of " + d.asset.name + "'s below.", asset: d.asset,
      snapshots: dates.reverse().map(function (k) {
        var s = d.snapshots[k], g = s.rating || {};
        return { snapshot_id: s.snapshot_id, as_of: s.as_of, value: g.value, band: g.band, status: g.status, withheld_reason: g.withheld_reason };
      }) };
    var i = dates.indexOf(date), next = dates[i + 1] ? d.snapshots[dates[i + 1]] : null;
    var events = (d.timeline && d.timeline.events) || [];
    var corrections = events.filter(function (e) { return e.type === "correction" && e.snapshot_id === snapshotId; });
    var snap = d.snapshots[date];
    var cl = await changelog({});
    var related = cl.ok ? cl.entries.filter(function (e) {
      // A correction applies to the assets it names, not to every rating under
      // its model; other entry types apply by model version or by naming the asset.
      var named = e.asset_ids || [];
      if (e.type === "correction" && named.length) return named.indexOf(id) >= 0;
      return (e.model_versions || []).indexOf(snap.model_version) >= 0 || named.indexOf(id) >= 0; }) : [];
    return { ok: true, demo: d.demo !== false, asset: d.asset, snapshot: snap,
      superseded_by: next ? { snapshot_id: next.snapshot_id, as_of: next.as_of } : null,
      corrections: corrections, changelog: related, changelog_ok: cl.ok };
  }

  // #136/#139: after a navigation (a cold load or deep link, and back/forward)
  // focus lands on the view's heading, so a screen reader starts at the new
  // view and Tab continues from it. A cold load leaves alone a control the
  // reader already reached while the data loaded; back/forward always moves.
  function focusHeading(force) {
    if (typeof document === "undefined") return;
    var h = document.querySelector("main h1") || document.querySelector("h1");
    if (!h) return;
    if (!h.hasAttribute("tabindex")) h.setAttribute("tabindex", "-1");
    var a = document.activeElement;
    if (!force && a && a !== document.body && a !== document.documentElement && a !== h) return;
    h.focus({ preventScroll: !force });
  }

  // A page restored from the back/forward cache runs no script again: move
  // focus to its heading there too.
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("pageshow", function (e) { if (e.persisted) focusHeading(true); });
  }

  root.DefiResearchSource = { rankings: rankings, asset: asset, bySymbol: bySymbol, compare: compare, peers: peers, tokens: function (asOf) { return allTokens(asOf, rankings); }, licences: licences, saveFile: saveFile, script: script, label: label, classes: classes, CLASS: CLASS, CHAIN: CHAIN, changelog: changelog, rating: rating, focusHeading: focusHeading, MAX_COMPARE: MAX_COMPARE, mode: function () { return live() ? "live" : "fixture"; }, PAGE_SIZE: PAGE_SIZE };
})(typeof window !== "undefined" ? window : globalThis);
