/* DeFi Scoring – research-live.js
 *
 * The live half of research-source.js: reads the served /api/v1 routes
 * (worker/handlers/v1/index.js V1_ROUTES) and returns the answer shapes the
 * research pages render. Loaded by research-source.js only when
 * window.DEFI_RESEARCH_LIVE is true, which no page sets today.
 *
 * What it reads
 *   rankings   /rankings/{cohort}?include=all  every page of one snapshot,
 *              /rankings/{cohort}/snapshots    the dates that exist,
 *              /assets?as_of=                  names, tickers and classes.
 *   asset      /assets/{id}, /assets/{id}/capitalization (+ /history) and
 *              /assets/{id}/evidence (rating, drivers, evidence).
 *   rating     /assets/{id} and /assets/{id}/evidence?snapshot=
 *   bySymbol   /resolve?ticker=
 *
 * Rules
 *   - Every answer must be a v1 envelope (api-client.js checks it). A 200 with
 *     anything else (HTML from a fallback, a missing key) is "unavailable", never an empty result.
 *   - Rank order is the server's. Filters and the name sort run over the whole
 *     snapshot, because the served route has none (docs/research-route-map.md).
 *   - The rankings route carries no rating. The index says so on each row; it
 *     never borrows a rating from another snapshot.
 *   - An NFT cohort's indicative value is never a capitalization (#172).
 *   - A route that is not served is reported as not available yet, without a
 *     request: a 404 there would read as "this asset does not exist".
 *
 * Tested against the real handlers in test/research-live.mjs.
 */
(function (root) {
  "use strict";

  var PREFIX = "/api/v1";
  var PAGE_LIMIT = 500, DIRECTORY_LIMIT = 200, MAX_REQUESTS = 40;
  var DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  var COHORTS = [{ id: "fungible", label: "Fungible assets" }, { id: "nft", label: "NFT collections" }, { id: "rwa", label: "Real-world assets" }];
  var NAME_MISSING = "Name not available";

  function fail(reason, message, extra) { return Object.assign({ ok: false, reason: reason, message: message }, extra || {}); }
  function day(iso) { return iso ? String(iso).slice(0, 10) : null; }
  function uniq(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }); }
  function enc(s) { return encodeURIComponent(s); }

  // Requests go through the shared client (api-client.js, #538): envelope check,
  // typed errors, timeout. Its refusals become exceptions here so that one catch
  // per page answer turns any of them into "unavailable".
  var client = null;
  function api() { return client || (client = root.DefiApi.create({ mode: "live", base: root.DEFI_API_BASE || "" })); }
  function apiError(kind, message, details) {
    var e = new Error(message);
    e.kind = kind; e.details = details || null;
    return e;
  }
  async function read(tpl, params, query) {
    var r = await api().get(PREFIX + tpl, params, query);
    if (!r.ok) throw apiError(r.error.kind, r.error.message.replace(/\.$/, "") || r.error.kind, r.error.details);
    if (r.data == null) throw apiError("schema", "the answer has no data");
    if (r.status === "error" || r.status === "unavailable") throw apiError("unavailable", "the service reports its data as unavailable");
    return r;
  }

  // Follow links.next to the end. A list that does not end within the cap is an
  // error: a silently shortened list would understate every count on the page.
  async function readAll(tpl, params, query) {
    var r = await read(tpl, params, query), first = r, rows = [], n = 1;
    for (;;) {
      if (!Array.isArray(r.data)) throw apiError("schema", "the answer was not a list");
      rows = rows.concat(r.data);
      var next = r.links && r.links.next;
      if (!next) return { first: first, rows: rows };
      if (++n > MAX_REQUESTS) throw apiError("unavailable", "the list is longer than this page can read");
      var q = {};
      new URLSearchParams(next.split("?")[1] || "").forEach(function (v, k) { q[k] = v; });
      r = await read(tpl, params, q);
    }
  }

  // A date means "in force on that day", as on the fixture path: the end of the
  // day, so a snapshot taken during it counts.
  function endOfDay(d) { return d + "T23:59:59.999Z"; }
  function badDate(asOf) { return asOf && !DAY_RE.test(asOf) ? "'" + asOf + "' is not a date (YYYY-MM-DD)." : null; }

  // The published policy in words; an unknown policy is named, not guessed.
  function tieText(p) {
    if (!p || typeof p !== "object") return "Not stated";
    if (p.equal_values === "distinct-ranks") return "Equal values get distinct ranks, in order of " + (/^subject_id ascending/.test(p.tiebreak || "") ? "identifier" : p.tiebreak || "the published tie-break") + ".";
    return "Policy " + (p.version || "version not stated") + ": " + (p.equal_values || "not described");
  }

  // The capitalization fields of a rankings row or a capitalization read.
  function capOf(x, observedAt, snapshotAt) {
    var m = x.circulating_market_cap, ind = x.indicative_value;
    if (!m) {
      return { cap_usd: null, cap_as_of: null, cap_status: "unavailable", cap_reason: ind ? "indicative_only" : "not_published",
        indicative_usd: ind ? ind.value : null, indicative_label: ind ? ind.label : null };
    }
    return { cap_usd: m.value, cap_as_of: m.value == null ? null : observedAt || snapshotAt,
      cap_status: m.value == null ? "unavailable" : "observed", cap_reason: m.value == null ? m.reason : null,
      indicative_usd: null, indicative_label: null };
  }

  // The older of the inputs' observation times dates the value.
  function oldest() {
    return Array.prototype.slice.call(arguments).filter(Boolean).sort()[0] || null;
  }

  function noRating(reason) {
    return { value: null, band: null, direction: "higher_is_more_risk", horizon: null, model_version: null, snapshot_id: null,
      as_of: null, confidence: null, coverage: null, status: "unavailable", withheld_reason: reason };
  }

  function rowOut(r, item, snapshotAt) {
    var ranked = r.rank_status === "ranked";
    var inp = r.inputs || {};
    return Object.assign({
      asset_id: r.subject.subject_id,
      name: (item && item.display_name) || (item && item.ticker) || NAME_MISSING,
      symbol: (item && item.ticker) || "",
      classes: item && item.class ? [item.class] : [],
      rank: ranked ? r.rank : null,
      rank_status: ranked ? (r.tie ? "tied" : "ranked") : "unranked",
      rank_reason: ranked ? null : r.reason || r.rank_status,
      rating: noRating("rating_not_in_rankings"),
    }, capOf(r, oldest(inp.price_observed_at, inp.supply_observed_at, inp.fx_observed_at), snapshotAt));
  }

  // tools: { matches, sortRows, SORTS, PAGE_SIZE } from research-source.js, so
  // both modes filter and page the same way.
  async function rankings(q, tools) {
    var bad = badDate(q.as_of);
    var known = COHORTS.filter(function (c) { return c.id === q.cohort; })[0];
    if (!known) return fail("not-found", "No cohort named '" + q.cohort + "'.");
    try {
      var snaps = await read("/rankings/{cohort}/snapshots", { cohort: q.cohort });
      if (!Array.isArray(snaps.data)) throw apiError("unavailable", "the answer was not a list");
      var dates = uniq(snaps.data.map(function (s) { return day(s.snapshot_at); }));
      if (bad) return fail("not-found", bad, { snapshots: dates });
      if (!dates.length) return fail("not-found", "No snapshot has been published for " + known.label.toLowerCase() + " yet.", { snapshots: [] });
      var got = await readAll("/rankings/{cohort}", { cohort: q.cohort }, { include: "all", limit: PAGE_LIMIT, as_of: q.as_of ? endOfDay(q.as_of) : null });
      if (got.first.status === "none-yet") {
        return fail("not-found", "No " + known.label.toLowerCase() + " snapshot was published on or before " + q.as_of + ".", { snapshots: dates });
      }
      var cov = got.first.meta.coverage || {}, h = cov.snapshot;
      if (!h || !h.snapshot_id || !h.snapshot_at) throw apiError("unavailable", "the ranking does not name its snapshot");
      // Names as of the snapshot. Without them the ranks still stand.
      var names = {}, namesOk = true;
      try {
        (await readAll("/assets", {}, { limit: DIRECTORY_LIMIT, as_of: h.snapshot_at })).rows.forEach(function (a) { names[a.id] = a; });
      } catch (e) { namesOk = false; }
      var rows = got.rows.map(function (r) { return rowOut(r, names[r.subject.subject_id], h.snapshot_at); });
      var date = day(h.snapshot_at), u = h.universe || {};
      var all = tools.sortRows(rows.filter(function (r) { return tools.matches(r, q); }), tools.SORTS.indexOf(q.sort) >= 0 ? q.sort : "rank");
      var pages = Math.max(1, Math.ceil(all.length / tools.PAGE_SIZE)), page = Math.min(Math.max(1, q.page || 1), pages);
      return {
        ok: true, demo: false,
        snapshot: {
          current: date === dates[0], id: h.snapshot_id, cohort: h.cohort, as_of: h.snapshot_at, published_at: h.published_at, demo: false, revision: h.revision,
          universe_count: u.ranked, universe_note: rows.length + " catalogued in this cohort; " + (rows.length - u.ranked) + " listed without a rank" + (namesOk ? "" : ". Names could not be loaded"),
          catalogue_count: u.catalogued, tie_policy: tieText(h.tie_policy), tie_policy_url: null,
          // coverage_metrics is catalogue coverage, not the rated share this line shows.
          coverage: { entities_rated: null, entities_total: null, cap_weighted: null,
            note: "The rankings service does not carry ratings yet. Open an asset to see whether it has one." },
          model_version: null, freshness_budget_hours: null, corrections: [],
        },
        stale: got.first.status === "stale",
        rows: all.slice((page - 1) * tools.PAGE_SIZE, page * tools.PAGE_SIZE),
        total: all.length, unfiltered: rows.length, page: page, pages: pages,
        latest: date === dates[0], snapshots: dates, requested_as_of: q.as_of && q.as_of !== date ? q.as_of : null,
        cohorts: COHORTS.slice(), classes: uniq(rows.reduce(function (a, r) { return a.concat(r.classes); }, [])).sort(),
      };
    } catch (e) {
      return fail("unavailable", "The rankings service did not answer (" + e.message + ").");
    }
  }

  // ---- Asset detail ------------------------------------------------------------

  var isAsset = function (id) { return /^(ast|col)_/.test(id || ""); };

  function relationsOf(id, list) {
    return (list || []).map(function (r) { return { type: r.kind, other: r.from === id ? r.to : r.from, outward: r.from === id }; })
      .filter(function (r) { return isAsset(r.other); })
      .map(function (r) { return { type: r.type.replace(/_/g, " ") + (r.outward ? "" : " (from)"), asset_id: r.other, name: r.other }; });
  }

  async function identity(d) {
    var issuer = null;
    if (d.issuer) {
      issuer = { entity_id: d.issuer.id, name: NAME_MISSING };
      try {
        var e = (await read("/entities/{id}", { id: d.issuer.id })).data;
        issuer.name = e.display_name || e.legal_name || NAME_MISSING;
      } catch (x) { /* the identifier still names the issuer */ }
    }
    return { asset_id: d.id, name: d.display_name || d.ticker || NAME_MISSING, symbol: d.ticker || "", classes: d.class ? [d.class] : [],
      subject_type: "asset", deployments: (d.deployments || []).map(function (x) { return { deployment_id: x.id, natural_key: x.natural_key, chain: x.chain }; }),
      issuer: issuer, relationships: relationsOf(d.id, d.relationships), lifecycle: { status: d.lifecycle || d.status } };
  }

  function retired(d) {
    var t = d.tombstone || {};
    return { asset_id: d.id, name: "Retired identifier " + d.id, symbol: "", classes: [], subject_type: "asset", deployments: [], issuer: null, relationships: [],
      lifecycle: { status: "tombstoned", reason: t.reason || "Retired", date: day(t.effective_at), successor_id: t.successor || null, successor_name: null } };
  }

  // The published item behind /evidence, unchanged: research-export.js reads the
  // same shape, so nothing here may be reworded or recomputed for display. The
  // rating only gains the identifiers its citation needs.
  function ratingSnapshot(s) {
    return Object.assign({}, s, { rating: Object.assign({}, s.rating, { model_version: s.model_version, snapshot_id: s.snapshot_id }) });
  }

  function exportHref(id, ev, format) {
    return (root.DEFI_API_BASE || "").replace(/\/$/, "") + PREFIX + "/assets/" + enc(id) + "/evidence?snapshot=" + enc(ev.snapshot.snapshot_id) + "&format=" + format;
  }

  // A typed not-found resolves to null; an outage still throws.
  async function orNull(p) { try { return (await p).data; } catch (e) { if (e.kind === "not_found") return null; throw e; } }

  async function notFound(id, message) {
    var c = [];
    try { if (id && !isAsset(id)) c = await bySymbol(id); } catch (e) { c = []; }
    return fail("not-found", message + (c.length ? " Assets with the ticker " + id.toUpperCase() + ": " + c.map(function (x) { return x.name + " (" + x.asset_id + ")"; }).join(", ") + "."
      : " Search by name or ticker on the research index."), { candidates: c, resolver: "/research/?q=" + enc(id || "") });
  }

  var NO_TIMELINE = { events: [], coverage: null, unavailable: "The event timeline is not available from the live service yet." };

  async function asset(id, asOf) {
    if (!id) return notFound(id, "This link has no asset identifier.");
    var at = { as_of: asOf && !badDate(asOf) ? endOfDay(asOf) : null };
    try {
      var d;
      try { d = (await read("/assets/{id}", { id: id })).data; }
      catch (e) {
        if (e.kind === "not_found") return notFound(id, "No asset with identifier " + id + " in the registry.");
        if (e.kind === "invalid") return notFound(id, "'" + id + "' is not an asset identifier.");
        throw e;
      }
      if (d.status === "tombstoned") {
        return { ok: true, demo: false, asset: retired(d), snapshot: null, snapshots: [], latest: true, timeline: NO_TIMELINE, superseded_by: null };
      }
      var hist = (await readAll("/assets/{id}/capitalization/history", { id: id }, { limit: PAGE_LIMIT })).rows.filter(function (p) { return p.rank_status !== "not-catalogued"; });
      var dates = uniq(hist.map(function (p) { return day(p.snapshot_at); })).sort().reverse();
      if (badDate(asOf)) return fail("not-found", badDate(asOf), { snapshots: dates });
      var parts = await Promise.all([
        orNull(read("/assets/{id}/capitalization", { id: id }, at)),
        orNull(read("/assets/{id}/evidence", { id: id }, at)),
        identity(d),
      ]);
      var c = parts[0], ev = parts[1];
      if (c && (!c.effective_at || c.rank_status === "not-catalogued")) c = null;
      if (asOf && !c && !ev) return fail("not-found", "No snapshot of this asset was published on or before " + asOf + ".", { snapshots: dates });
      var snap = ev ? ratingSnapshot(ev.snapshot) : c ? {
        snapshot_id: c.snapshot_id, as_of: c.effective_at, model_version: null, aggregation: null,
        rating: noRating("rating_not_published"), dimensions: [], evidence: [] } : null;
      if (snap) {
        var ranked = c && c.rank_status === "ranked";
        Object.assign(snap, { rank: ranked ? c.rank : null, rank_status: ranked ? "ranked" : "unranked",
          rank_reason: ranked ? null : c ? c.reason || c.rank_status : "not_in_ranking", rank_as_of: c ? c.effective_at : null, cap_inputs: null },
          c ? capOf(c, oldest(c.price && c.price.observed_at, c.supply && c.supply.observed_at, c.fx && c.fx.observed_at), c.effective_at)
            : { cap_usd: null, cap_as_of: null, cap_status: "unavailable" });
      }
      var shown = c ? day(c.effective_at) : snap ? day(snap.as_of) : null;
      return { ok: true, demo: false, asset: parts[2], snapshot: snap, snapshots: dates, latest: !asOf || !dates.length || shown === dates[0],
        timeline: NO_TIMELINE, superseded_by: ev ? ev.superseded_by : null,
        // The server builds the files and leaves out what a licence restricts (#222).
        export_links: ev ? { json: exportHref(d.id, ev, "json"), csv: exportHref(d.id, ev, "csv") } : {} };
    } catch (e) {
      return fail("unavailable", "The asset service did not answer (" + e.message + ").");
    }
  }

  // Every asset that carries the ticker; never one guess (#149).
  async function bySymbol(symbol) {
    var r = (await read("/resolve", {}, { ticker: symbol })).data;
    var ids = uniq((r.candidates || []).map(function (c) { return c.id; }).concat(r.subject_id ? [r.subject_id] : []));
    return Promise.all(ids.map(async function (id) {
      var d = null;
      try { d = (await read("/assets/{id}", { id: id })).data; } catch (e) { d = null; }
      return { asset_id: id, name: (d && (d.display_name || d.ticker)) || NAME_MISSING, symbol: (d && d.ticker) || String(symbol).toUpperCase(),
        classes: d && d.class ? [d.class] : [], cohort: null };
    }));
  }

  // ---- Rating permalink --------------------------------------------------------

  async function rating(id, snapshotId) {
    if (!id) return fail("not-found", "This link has no asset identifier.");
    if (!snapshotId) return fail("not-found", "This link names no snapshot, so there is no rating to show as published.");
    try {
      var d = await orNull(read("/assets/{id}", { id: id }));
      if (!d) return fail("not-found", "No asset with identifier " + id + " in the registry.");
      var ev;
      try { ev = (await read("/assets/{id}/evidence", { id: id }, { snapshot: snapshotId })).data; }
      catch (e) {
        if (e.kind !== "not_found" && e.kind !== "invalid") throw e;
        // The refusal lists the snapshots that do hold this asset.
        return fail("not-found", "No rating of this asset was published in snapshot " + snapshotId + ".",
          { asset: { asset_id: id, name: d.display_name || d.ticker || NAME_MISSING }, snapshots: (e.details && e.details.snapshots) || [] });
      }
      return { ok: true, demo: false, asset: d.status === "tombstoned" ? retired(d) : await identity(d), snapshot: ratingSnapshot(ev.snapshot),
        superseded_by: ev.superseded_by, corrections: [], changelog: [], changelog_ok: false };
    } catch (e) {
      return fail("unavailable", "The rating service did not answer (" + e.message + ").");
    }
  }

  // ---- Not served yet ------------------------------------------------------------
  // assets/js/api-client.js PENDING names the same routes.
  function unserved(what) { return async function () { return fail("unavailable", what + " not available from the live service yet.", { unserved: true }); }; }

  root.DefiResearchLive = {
    rankings: rankings, asset: asset, bySymbol: bySymbol, rating: rating,
    compare: unserved("Comparisons are"), peers: unserved("Peer groups are"),
    changelog: unserved("The methodology changelog is"), licences: unserved("The licence register is"),
  };
})(typeof window !== "undefined" ? window : globalThis);
