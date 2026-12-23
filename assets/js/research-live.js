/* DeFi Scoring – research-live.js
 *
 * Live mode of research-source.js (#217, #218, #220, #222): reads the served
 * public API (/api/v1, docs/data-contracts/read-api-v1.md) through api-client.js
 * and returns the answer shapes the research pages already render. Loaded by
 * research-source.js only when window.DEFI_RESEARCH_LIVE is true, so the demo
 * build downloads nothing extra.
 *
 * Rules:
 *   - No figure is computed here. Ranks, capitalizations and ratings are the
 *     API's; this file renames fields and joins records by identifier.
 *   - What the API does not serve is said to be missing. There is no fallback
 *     to a demo fixture, and no rating is implied where none was read.
 *   - Search, class filter and sort need every row, so rankings() reads the
 *     whole snapshot first. A snapshot it cannot read whole is "unavailable",
 *     never a partial list presented as complete.
 *   - NFT collections are ranked by an indicative value, not a market cap
 *     (#172). The index has no column for it, so that cohort is not offered.
 */
(function (root) {
  "use strict";

  var COHORTS = [{ id: "fungible", label: "Fungible tokens" }, { id: "rwa", label: "Real-world assets" }];
  var ROWS_PER_READ = 500, NAMES_PER_READ = 200, HISTORY_PER_READ = 500;
  var MAX_READS = 20; // per list; a longer list is reported as unavailable
  var NO_RATING = "The ranking read carries no rating. Open the asset for its rating record.";
  var SNAPSHOT_ID = /^[0-9a-f]{64}$/;

  function day(iso) { return iso ? String(iso).slice(0, 10) : null; }
  function endOf(d) { return d ? d + "T23:59:59.999Z" : undefined; }
  function words(code) { return code ? String(code).replace(/[-_]/g, " ").replace(/^./, function (c) { return c.toUpperCase(); }) : null; }
  // "10500000.000000" → "10500000": trailing zeros of an exact decimal only.
  function trim(dec) { return dec == null ? null : /\./.test(dec) ? String(dec).replace(/\.?0+$/, "") : String(dec); }
  function uniq(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }); }

  function fail(reason, message, extra) { return Object.assign({ ok: false, reason: reason, message: message }, extra || {}); }
  // A typed API error → the page's two outcomes. Only the API's own not_found
  // means the thing does not exist; a refused value is not-found with its reason.
  function failed(r, what) {
    var e = r.error;
    if (e.kind === "not_found" || e.kind === "invalid") return fail("not-found", what + ": " + e.message + ".");
    if (e.kind === "unserved") return fail("unavailable", what + " is not served yet.");
    if (e.kind === "rate_limited") return fail("unavailable", what + " could not be read: too many requests" + (e.retryAfter ? ", try again in " + e.retryAfter + " seconds" : "") + ".");
    if (e.kind === "schema") return fail("unavailable", what + " could not be read: the answer was not in the expected format.");
    return fail("unavailable", what + " could not be read (" + (e.message || e.kind) + ").");
  }

  // opts: { api, matches, sortRows, pageSize, idPattern }
  function create(opts) {
    var api = opts.api;

    // Every item of a cursor-paged list, or the error that stopped it.
    async function readAll(call, q, onPage) {
      var out = [], cursor = null;
      for (var i = 0; i < MAX_READS; i++) {
        var r = await call(Object.assign({}, q, cursor ? { cursor: cursor.cursor, snapshot: cursor.snapshot || q.snapshot } : {}));
        if (!r.ok) return r;
        var stop = onPage && onPage(r);
        if (stop) return stop;
        out = out.concat(r.data);
        if (!r.links.next) return { ok: true, items: out, first: r };
        var p = new URLSearchParams(String(r.links.next).split("?")[1] || "");
        var next = { cursor: p.get("cursor"), snapshot: p.get("snapshot") };
        if (!next.cursor || (cursor && next.cursor === cursor.cursor)) break;
        cursor = next;
      }
      return { ok: false, error: { kind: "schema", message: "the list did not end" } };
    }

    // One entry per snapshot time, newest first, in its latest revision.
    function latestRevisions(list) {
      var by = {};
      list.forEach(function (s) { var k = s.snapshot_at; if (!by[k] || s.revision > by[k].revision) by[k] = s; });
      return Object.keys(by).sort().reverse().map(function (k) { return by[k]; });
    }

    // Names and classes as recorded for the snapshot. A failed read leaves the
    // identifiers on screen; it never hides a row.
    async function directory(asOf, knownAt) {
      var r = await readAll(function (q) { return api.assets(q); }, { as_of: asOf, known_at: knownAt, limit: NAMES_PER_READ });
      var by = {};
      if (r.ok) r.items.forEach(function (x) { by[x.id] = x; });
      return { ok: r.ok, by: by };
    }

    function named(id, d) {
      return { name: (d && (d.display_name || d.ticker)) || id, symbol: (d && d.ticker) || "ticker not recorded",
        classes: d && d["class"] ? [String(d["class"]).replace(/_/g, "-")] : [] };
    }

    function rowOf(r, d, meta) {
      var cap = r.circulating_market_cap || {}, n = named(r.subject.subject_id, d);
      return {
        asset_id: r.subject.subject_id, name: n.name, symbol: n.symbol, classes: n.classes,
        cap_usd: trim(cap.value), cap_as_of: cap.value == null ? null : meta.snapshot_at, cap_status: cap.value == null ? "unavailable" : cap.cap_status,
        rank: r.rank, rank_status: r.tie ? "tied" : r.rank_status, rank_reason: words(r.reason),
rating: null, // not read here; the page says so rather than "not scored"
      };
    }

    async function rankings(q) {
      if (!COHORTS.some(function (c) { return c.id === q.cohort; })) {
        return fail("not-found", q.cohort === "nft"
          ? "NFT collections are ranked by an indicative value (floor × eligible supply), not a market capitalization. This index does not show that measure yet."
          : "No cohort named '" + q.cohort + "'.");
      }
      if (q.as_of && !/^\d{4}-\d{2}-\d{2}$/.test(q.as_of)) return fail("not-found", "'" + q.as_of + "' is not a date (YYYY-MM-DD).");
      if (q.band || q.status || /severity$/.test(q.sort)) return fail("not-found", "The risk band filter, the rating status filter and the severity sort need ratings, and the ranking read carries none. Clear them to see the list.");

      var listed = await api.rankingSnapshots(q.cohort);
      if (!listed.ok) return failed(listed, "The list of published snapshots");
      var snaps = latestRevisions(listed.data);
      var days = uniq(snaps.map(function (s) { return day(s.snapshot_at); }));
      if (!snaps.length) return fail("not-found", "No snapshot has been published for this cohort yet.");
      var chosen = q.as_of ? snaps.filter(function (s) { return day(s.snapshot_at) <= q.as_of; })[0] : null;
      if (q.as_of && !chosen) return fail("not-found", "No snapshot was published for a date on or before " + q.as_of + ".", { snapshots: days });

      // Without a date the API picks the current snapshot (it can be rolled back, #170).
      var id = null;
      var got = await readAll(function (x) { return api.rankings(q.cohort, x); }, { snapshot: chosen ? chosen.snapshot_id : undefined, include: "all", limit: ROWS_PER_READ }, function (r) {
        var s = r.meta.coverage && r.meta.coverage.snapshot;
        if (!s) return r.status === "none-yet" ? { ok: false, none: true } : { ok: false, error: { kind: "schema", message: "no snapshot record" } };
        if (id && s.snapshot_id !== id) return { ok: false, error: { kind: "schema", message: "the snapshot changed between pages" } };
        id = s.snapshot_id;
        return null;
      });
      if (got.none) return fail("not-found", "No snapshot has been published for this cohort yet.");
      if (!got.ok) {
        var out = failed(got, "The ranking");
        if (out.reason === "unavailable" && days.length > 1) out.lastGood = days.filter(function (d) { return d !== (chosen ? day(chosen.snapshot_at) : days[0]); })[0];
        return out;
      }

      var head = got.first.meta, meta = head.coverage.snapshot, u = meta.universe;
      var dir = await directory(head.as_of, head.known_at);
      var rows = got.items.map(function (r) { return rowOf(r, dir.by[r.subject.subject_id], meta); });
      var hit = rows.filter(function (r) { return opts.matches(r, q); });
      var sorted = opts.sortRows(hit, q.sort);
      var pages = Math.max(1, Math.ceil(sorted.length / opts.pageSize)), page = Math.min(Math.max(1, q.page || 1), pages);
      var shown = day(meta.snapshot_at), stale = got.first.status === "stale";
      return {
        ok: true, demo: false,
        snapshot: {
          id: meta.snapshot_id, cohort: meta.cohort, as_of: meta.snapshot_at, demo: false,
          universe_count: u.ranked,
          universe_note: u.ranked + " ranked of " + u.catalogued + " catalogued; " + u.wording + (dir.ok ? "" : ". Names could not be loaded, so assets are listed by identifier"),
          catalogue_count: u.catalogued, tie_policy: tieText(meta.tie_policy),
          // No rated count is served with a ranking, so none is stated.
          coverage: { entities_rated: null, entities_total: null, cap_weighted: null, note: NO_RATING },
          model_version: null,
          // The API decides staleness. Its age is shown as the elapsed hours, not as a budget chosen here.
          freshness_budget_hours: stale && Number.isFinite(head.coverage.age_seconds) ? Math.floor(head.coverage.age_seconds / 3600) : Infinity,
          corrections: meta.restatement_note ? [{ date: day(meta.published_at), note: meta.restatement_note }] : [],
        },
        rows: sorted.slice((page - 1) * opts.pageSize, page * opts.pageSize),
        total: sorted.length, unfiltered: rows.length, page: page, pages: pages,
        latest: !q.as_of || shown === days[0], snapshots: days,
        requested_as_of: q.as_of && q.as_of !== shown ? q.as_of : null,
        cohorts: COHORTS.slice(),
        classes: uniq(rows.reduce(function (a, r) { return a.concat(r.classes); }, [])).sort(),
      };
    }

    function tieText(t) {
      if (typeof t === "string") return words(t);
      if (!t) return "Not stated";
      return Object.keys(t).filter(function (k) { return k !== "version"; }).map(function (k) { return words(k) + ": " + String(t[k]).replace(/_/g, " "); }).join("; ");
    }

    // ---- Asset detail ---------------------------------------------------------
    async function bySymbol(symbol) {
      var r = await api.resolve({ ticker: symbol });
      if (!r.ok) return [];
      return Promise.all((r.data.candidates || []).map(async function (c) {
        var a = await api.asset(c.id), n = named(c.id, a.ok ? a.data : null);
        return { asset_id: c.id, name: n.name, symbol: symbol, classes: n.classes, cohort: null };
      }));
    }

    async function notFound(id, message) {
      var c = id && !opts.idPattern.test(id) ? await bySymbol(id) : [];
      return fail("not-found", message + (c.length
        ? " Assets with the ticker " + String(id).toUpperCase() + ": " + c.map(function (x) { return x.name + " (" + x.asset_id + ")"; }).join(", ") + "."
        : " Search by name or ticker on the research index."), { candidates: c, resolver: "/research/?q=" + encodeURIComponent(id || "") });
    }

    // The asset's rank and capitalization in each published ranking, newest first.
    async function rankHistory(id) {
      var cohorts = COHORTS.map(function (c) { return c.id; });
      for (var i = 0; i < cohorts.length; i++) {
        var r = await readAll(function (q) { return api.capitalizationHistory(id, q); }, { cohort: cohorts[i], limit: HISTORY_PER_READ });
        if (!r.ok) return r;
        var in_ = r.items.filter(function (x) { return x.rank_status !== "not-catalogued"; });
        if (in_.length) return { ok: true, points: latestRevisions(in_) };
      }
      return { ok: true, points: [] };
    }

    // The evidence read. The API marks a snapshot superseded only by a revision of
    // itself; for a dated or named read, a later current rating is named as well.
    async function evidence(id, q) {
      var read = function (x) { return api.get("/api/v1/assets/{id}/evidence", { id: id }, x); };
      if (!q.as_of && !q.snapshot) return read({});
      var both = await Promise.all([read(q), read({})]), r = both[0], now = both[1];
      if (!r.ok) return r;
      if (!now.ok && now.error.kind !== "not_found") return now; // unknown is not "still current"
      if (!r.data.superseded_by && now.ok) {
        var a = r.data.snapshot, b = now.data.snapshot;
        if (b.snapshot_id !== a.snapshot_id && b.as_of > a.as_of) r.data.superseded_by = { snapshot_id: b.snapshot_id, as_of: b.as_of };
      }
      return r;
    }

    // The evidence body is already the page's shape; only what the page prints
    // as text needs a form of its own.
    function readable(s) {
      // A rating is cited by the snapshot that published it.
      s.rating = Object.assign({ model_version: s.model_version }, s.rating, { snapshot_id: s.snapshot_id });
      s.dimensions = (s.dimensions || []).map(function (d) {
        return Object.assign({}, d, { weight: d.weight == null ? "not weighted" : d.weight, features: (d.features || []).map(function (f) {
          var w = f.window;
          return Object.assign({}, f, {
            source: f.withheld_under_licence ? "Withheld under licence (" + f.licence + ")" : [].concat(f.source || []).join(" + ") || "no source recorded",
            window: w && typeof w === "object" ? (w.start && w.end ? day(w.start) + " to " + day(w.end) : null) : w,
          });
        }) });
      });
      s.evidence = (s.evidence || []).map(function (e) {
        return Object.assign({}, e, { summary: e.summary || "Value withheld under licence (" + (e.licence || "not stated") + ")" });
      });
      return s;
    }

    async function asset(id, asOf) {
      if (!opts.idPattern.test(id || "")) return notFound(id, id ? "'" + id + "' is not an asset identifier." : "This link has no asset identifier.");
      if (asOf && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return fail("not-found", "'" + asOf + "' is not a date (YYYY-MM-DD).");
      var fungible = id.indexOf("ast_") === 0;
      var got = await Promise.all([api.asset(id, { as_of: endOf(asOf) }), evidence(id, { as_of: endOf(asOf) }),
        fungible ? rankHistory(id) : { ok: true, points: [] }, api.corrections(id)]);
      var rec = got[0], ev = got[1], hist = got[2], corr = got[3];
      if (!rec.ok) return rec.error.kind === "not_found" ? notFound(id, "No asset with identifier " + id + " is in the registry" + (asOf ? " as of " + asOf : "") + ".") : failed(rec, "The asset record");
      var r = rec.data, n = named(id, r);
      var a = {
        asset_id: id, subject_type: r.subject.subject_type, name: n.name, symbol: n.symbol, classes: n.classes,
        deployments: (r.deployments || []).map(function (d) { return { chain: d.chain, natural_key: d.natural_key }; }),
        issuer: r.issuer ? { name: "Issuer record", entity_id: r.issuer.id } : null,
        relationships: [], lifecycle: { status: r.lifecycle || r.status },
      };
      var timeline = { complete: false, coverage: null, events: corr.ok ? correctionEvents(corr.data.entries) : [], corrections_read: corr.ok };
      if (r.status === "tombstoned") {
        var t = r.tombstone || {};
        a.lifecycle = { status: "tombstoned", reason: words(t.reason) || "Reason not recorded", date: day(t.effective_at) || "a date not recorded", successor_id: t.successor || null, successor_name: null };
        return { ok: true, demo: false, asset: a, snapshot: null, snapshots: [], latest: true, timeline: timeline, superseded_by: null };
      }
      if (!hist.ok) return failed(hist, "The capitalization record");
      if (!ev.ok && ev.error.kind !== "not_found") return failed(ev, "The rating record");

      var points = hist.points, days = uniq(points.map(function (p) { return day(p.snapshot_at); }));
      var p = asOf ? points.filter(function (x) { return day(x.snapshot_at) <= asOf; })[0] : points[0];
      var rated = ev.ok ? ev.data : null;
      if (asOf && !p && !rated) return fail("not-found", "No ranking or rating of this asset was published on or before " + asOf + ".", days.length ? { snapshots: days } : {});
      var cap = (p && p.circulating_market_cap) || {};
      var market = {
        rank: p ? p.rank : null, rank_status: p ? p.rank_status : "unranked", rank_as_of: p ? p.snapshot_at : null,
        rank_reason: !p ? "Not in a published ranking" : p.rank == null ? words(cap.reason || p.rank_status) : null,
        cap_usd: trim(cap.value), cap_as_of: p ? p.snapshot_at : null, cap_status: cap.value == null ? "unavailable" : "observed",
      };
      var snapshot = rated ? Object.assign(readable(Object.assign({}, rated.snapshot)), market)
        : Object.assign({ rating_published: false, snapshot_id: p ? p.snapshot_id : null, as_of: p ? p.snapshot_at : null, model_version: null,
          rating: { value: null, status: "not_published" }, dimensions: [], evidence: [] }, market);
      return {
        ok: true, demo: false, asset: a, snapshot: snapshot, snapshots: days,
        latest: !asOf || ((!points.length || p === points[0]) && !(rated && rated.superseded_by)), timeline: timeline, superseded_by: rated ? rated.superseded_by : null,
        // The API applies its licence register to its own files, so the page links to them.
        export_urls: rated ? { json: exportUrl(id, snapshot.snapshot_id, "json"), csv: exportUrl(id, snapshot.snapshot_id, "csv") } : null,
      };
    }
    function exportUrl(id, snap, fmt) {
      return (opts.base || "") + "/api/v1/assets/" + encodeURIComponent(id) + "/evidence?snapshot=" + encodeURIComponent(snap) + "&format=" + fmt;
    }

    function correctionEvents(entries) {
      var show = function (v) { return v && v.value != null ? "“" + v.value + "”" : "no value"; };
      return (entries || []).filter(function (e) { return e.state === "accepted"; }).map(function (e) {
        return { id: e.request_id, type: "correction", occurred_at: e.effective_at || e.recorded_at, recorded_at: e.recorded_at,
          summary: "Registry field “" + String(e.field).replace(/_/g, " ") + "” corrected from " + show(e.old_value) + " to " + show(e.new_value) + "." };
      }).sort(function (x, y) { return x.occurred_at < y.occurred_at ? -1 : x.occurred_at > y.occurred_at ? 1 : 0; });
    }

    // One published rating by snapshot id (#220): the evidence read of that snapshot.
    async function rating(id, snapshotId) {
      if (!opts.idPattern.test(id || "")) return fail("not-found", id ? "'" + id + "' is not an asset identifier." : "This link has no asset identifier.");
      if (snapshotId && !SNAPSHOT_ID.test(snapshotId)) return fail("not-found", "'" + snapshotId + "' is not a rating snapshot identifier.");
      var both = await Promise.all([api.asset(id), evidence(id, { snapshot: snapshotId || undefined })]);
      var rec = both[0], ev = both[1];
      if (!ev.ok) return ev.error.kind === "not_found" ? fail("not-found", snapshotId ? "No rating of this asset was published in snapshot " + snapshotId + "." : "No rating of this asset has been published.") : failed(ev, "The rating record");
      var n = named(id, rec.ok ? rec.data : null);
      var a = { asset_id: id, subject_type: "asset", name: n.name, symbol: n.symbol, classes: n.classes };
      var s = ev.data.snapshot;
      if (!snapshotId) return fail("choose", "A rating record is one published snapshot. The current one is below.", { asset: a, snapshots: [{ snapshot_id: s.snapshot_id, as_of: s.as_of }] });
      return { ok: true, demo: false, asset: a, snapshot: readable(Object.assign({}, s)), superseded_by: ev.data.superseded_by, corrections: [], changelog: [], changelog_ok: false };
    }

    // Not served: say which part is missing, with no request (api-client PENDING).
    async function pending(call, what) { return failed(await call(), what); }

    return {
      rankings: rankings, asset: asset, bySymbol: bySymbol, rating: rating,
      peers: function (id) { return pending(function () { return api.peers(id); }, "The list of comparable assets"); },
      compare: function (ids) { return pending(function () { return api.compare({ ids: ids }); }, "The comparison, with the checks that say whether assets are comparable,"); },
      changelog: function () { return pending(function () { return api.methodologyChanges(); }, "The methodology change history"); },
      licences: function () { return pending(function () { return api.licences(); }, "The licence register"); },
    };
  }

  root.DefiResearchLive = { create: create };
})(typeof window !== "undefined" ? window : globalThis);
