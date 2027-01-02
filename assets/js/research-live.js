/* DeFi Scoring – research-live.js
 *
 * Live half of research-source.js (#217, #218, #220): reads the public read API
 * (docs/data-contracts/read-api-v1.md) through DefiApi and answers in the
 * shape the research pages render. research-source.js loads this file, and
 * api-client.js, only when window.DEFI_RESEARCH_LIVE is true.
 *
 * Reads: /api/v1/rankings/{cohort}, /api/v1/rankings/{cohort}/snapshots,
 *   /api/v1/assets, /api/v1/assets/{id}, /api/v1/resolve,
 *   /api/v1/assets/{id}/capitalization, /api/v1/assets/{id}/capitalization/history,
 *   /api/v1/assets/{id}/evidence, /api/v1/assets/{id}/corrections,
 *   /api/v1/assets/{id}/peers, /api/v1/compare,
 *   /api/v1/assets/{id}/timeline, /api/v1/methodology/changes. Each needs a
 *   row in assets/fixtures/access/access-map.json (docs/access-classes.md).
 *
 * Rules:
 *   - A field the API does not serve is reported as not served. It is never
 *     filled from the demo fixtures, guessed, or shown as zero.
 *   - "not-found" needs the API's own not_found answer. An outage, a refusal
 *     (401/403/429), a timeout or an unreadable body is "unavailable".
 *   - Order comes from the API. A cohort is sorted or searched here only once
 *     every row of the snapshot has been read, as the demo source does.
 *
 * Not served today, so said on the page: the licence register.
 *
 * A rating record belongs to /api/v1/ratings/{snapshot_id}, which is not served
 * either; until it is, the rating page reads the evidence of that snapshot.
 *
 *   DefiResearchLive.create({ api, toolkit }) → { rankings, asset, bySymbol,
 *     peers, compare, rating, changelog, licences }
 */
(function (root) {
  "use strict";

  var DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  var ID_RE = /^(ast|col)_[0-9a-hjkmnp-tv-z]{26}$/;
  var EVIDENCE = "/api/v1/assets/{id}/evidence";
  // Reads are capped: a cohort or directory larger than this is refused or
  // left unnamed, never shown as if it were complete.
  var RANK_LIMIT = 500, MAX_RANK_READS = 10, NAME_LIMIT = 200, MAX_NAME_READS = 10;
  // The nft cohort is ranked by an indicative value (#172) and the two
  // real-world asset cohorts by value at issuer NAV (#171), not by a
  // capitalization. Their answers carry `measure`, so no page calls it a cap.
  var RWA_COHORTS = ["rwa-distributed", "rwa-represented"];
  var COHORTS = [{ id: "fungible", label: "Fungible tokens" }, { id: RWA_COHORTS[0], label: "Real-world assets, distributed" }, { id: RWA_COHORTS[1], label: "Real-world assets, represented" }, { id: "nft", label: "NFT collections (indicative value)" }];
  var INDICATIVE = { key: "indicative_value", label: "Indicative value (USD)", short: "Indicative value", noun: "indicative value", note: "Indicative (floor × eligible supply), not market cap" };
  var AT_NAV = { key: "rwa_nav_value", label: "Value at issuer NAV (USD)", short: "Value at issuer NAV", noun: "value at issuer NAV", note: "Supply × issuer NAV per token, not market cap" };
  var MEASURES = [INDICATIVE, AT_NAV];
  // The answer names its own measure: which of these keys does it carry?
  function measureOf(d) { return d.circulating_market_cap ? null : MEASURES.filter(function (m) { return d[m.key]; })[0] || null; }
  function valueOf(d) { var m = measureOf(d); return (m ? d[m.key] : d.circulating_market_cap) || null; }
  var RANK_REASON = {
    "stale-input": "A price or supply reading is out of date",
    "conflicting-sources": "Sources disagree beyond tolerance",
    "no-attributable-supply": "Circulating supply is not published, so there is no capitalization to rank by",
    "unreconciled-representation": "Wrapped or bridged supply is not reconciled yet",
    "under-correction": "Under correction",
    "licence-restricted": "Withheld under a source licence",
    licence: "Withheld under a source licence",
    "no-price": "No price observation",
    "observed-zero": "The observed value is zero",
    "cap-not-computed": "The capitalization could not be computed",
    "outside-cohort-size": "Below the size limit of this ranking",
    "inclusion-policy": "Excluded by the inclusion policy",
    "inclusion-pending": "Inclusion decision pending",
    tombstoned: "Asset merged, migrated or removed",
    "not-a-capitalization": "This collection has an indicative value, not a capitalization",
    "not-in-this-snapshot": "Not in this ranking snapshot",
    "not-in-a-published-snapshot": "Not in a published ranking snapshot",
  };
  var RELATION = { issued_by: "Issued by", custodied_by: "Custodied by", wraps: "Wraps", bridged_from: "Bridged from", migrated_to: "Migrated to", underlying_of: "Underlying of", receipt_of: "Receipt for",
    redenominated_to: "Redenominated to", merged_into: "Merged into", split_into: "Split into" };

  function day(iso) { return iso ? String(iso).slice(0, 10) : null; }
  function endOf(d) { return d ? d + "T23:59:59.999Z" : null; }
  function shortId(id) { return id.slice(0, 8) + "…" + id.slice(-4); }
  function words(code) { return code ? RANK_REASON[code] || String(code).replace(/[-_]/g, " ").replace(/^./, function (c) { return c.toUpperCase(); }) : null; }
  // "8500000.000000" → "8500000": the same published value without padding.
  function plain(dec) { return dec == null ? null : String(dec).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""); }
  function uniq(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }); }

  // Why there is no answer, in words. Never the raw server message for an
  // outage; the API's own text only where it describes the request.
  function why(what, e) {
    if (e.kind === "rate_limited") return what + " refused this request because too many were sent. Try again" + (e.retryAfter ? " in " + e.retryAfter + " seconds." : " in a minute.");
    if (e.kind === "timeout") return what + " did not answer in time.";
    if (e.kind === "network") return what + " could not be reached.";
    if (e.kind === "aborted") return what + " request was interrupted.";
    if (e.kind === "schema") return what + " answered in a form this page cannot read.";
    if (e.kind === "unserved") return "This part of the read API is not available yet.";
    if (e.httpStatus) console.warn("[research] " + what + ": HTTP " + e.httpStatus);
    return what + (e.httpStatus === 401 || e.httpStatus === 403 ? " refused this request." : " did not answer.");
  }
  function down(what, e, more) { return Object.assign({ ok: false, reason: "unavailable", message: why(what, e) }, more || {}); }
  function gone(message, more) { return Object.assign({ ok: false, reason: "not-found", message: message }, more || {}); }

  function create(opts) {
    var api = opts.api, kit = opts.toolkit;

    // Every page of a cursor list, or { complete: false } at the cap. `pin`
    // must be the same on every page, or the walk is an error.
    async function walk(read, q, max, pin) {
      var data = [], first = null, cursor = null;
      for (var i = 0; i < max; i++) {
        var r = await read(Object.assign({}, q, cursor ? { cursor: cursor } : {}));
        if (!r.ok) return r;
        if (first && pin && pin(r) !== pin(first)) return { ok: false, error: { kind: "schema", message: "the pages came from different snapshots" } };
        first = first || r;
        data = data.concat(r.data);
        var next = r.links && r.links.next;
        cursor = next ? new URLSearchParams(String(next).split("?")[1] || "").get("cursor") : null;
        if (!cursor) return { ok: true, data: data, meta: first.meta, status: first.status, complete: !next };
      }
      return { ok: true, data: data, meta: first.meta, status: first.status, complete: false };
    }

    // A ranking row names its subject itself once the API serves the display
    // fields; until then the names come from the directory as it was known
    // when the snapshot was published.
    function selfNamed(r) { return "display_name" in r || "ticker" in r; }
    function named(item) {
      var id = item.id || item.subject.subject_id;
      return { name: item.display_name || item.ticker || shortId(id), symbol: item.ticker || "", classes: item.class ? [item.class] : [], chains: item.chains || null };
    }

    // ---- Index --------------------------------------------------------------
    function inputDate(r) {
      var at = [r.inputs && r.inputs.price_observed_at, r.inputs && r.inputs.supply_observed_at].filter(Boolean).sort();
      return at[0] || null; // the older of the two: the value is no fresher than that
    }
    // A value made from a chain reading that is past its budget is shown as stale, with the block it was read at.
    function capState(value, d) {
      if (value == null) return { cap_status: "unavailable" };
      var f = d.supply_freshness;
      if (!f || f.status !== "stale") return { cap_status: "observed" };
      var block = /^\d+/.exec(f.block || "");
      return { cap_status: "stale", cap_stale: { block_time: f.block_time, block: block ? block[0] : null } };
    }
    function row(r, names, snapAt) {
      var id = r.subject.subject_id, n = selfNamed(r) ? named(r) : names[id] || { name: shortId(id), symbol: "", classes: [] };
      var cap = valueOf(r) || {};
      return Object.assign({
        asset_id: id, name: n.name, symbol: n.symbol, classes: n.classes, chains: r.chains || n.chains || null, rank: r.rank,
        rank_status: r.rank == null ? r.rank_status : r.tie ? "tied" : "ranked",
        rank_reason: r.rank == null ? words(r.reason || cap.reason) || "No reason recorded" : null,
        cap_usd: plain(cap.value), cap_as_of: cap.value == null ? null : inputDate(r) || snapAt,
        rating: { status: "not_listed", value: null, band: null, withheld_reason: null, as_of: null, model_version: null, snapshot_id: null, confidence: null, coverage: null },
      }, capState(cap.value, r));
    }

    async function rankings(q) {
      var known = COHORTS.filter(function (c) { return c.id === q.cohort; })[0];
      if (!known) return gone("No cohort named '" + q.cohort + "'.", { cohorts: COHORTS });
      if (q.as_of && !DAY_RE.test(q.as_of)) return gone("'" + q.as_of + "' is not a date (YYYY-MM-DD).");
      var at = endOf(q.as_of);
      var got = await Promise.all([
        walk(function (p) { return api.rankings(q.cohort, p); }, { include: "all", limit: RANK_LIMIT, as_of: at }, MAX_RANK_READS,
          function (r) { return ((r.meta.coverage || {}).snapshot || {}).snapshot_id; }),
        api.rankingSnapshots(q.cohort, {}),
        // The rating of each asset is a separate read: without it the ranks still stand.
        walk(function (p) { return api.ratings(p); }, { limit: RANK_LIMIT, as_of: at }, MAX_RANK_READS, function (r) { return ((r.meta.coverage || {}).snapshots || []).join(); }),
        // Which snapshot is current is the API's answer, not the newest date:
        // the current list can be set back to an earlier one (#170).
        q.as_of ? api.rankings(q.cohort, { limit: 1 }) : null,
      ]);
      var rk = got[0], list = got[1];
      var dates = list.ok ? uniq(list.data.map(function (s) { return day(s.snapshot_at); })) : [];
      if (!rk.ok) {
        // The API does not know every list this page names: nothing has been published for it.
        if (rk.error.kind === "not_found") return gone("No ranking has been published for " + known.label + " yet.", { snapshots: dates, cohorts: COHORTS });
        if (rk.error.kind === "invalid") return gone("The rankings service has no answer for this request: " + rk.error.message, { snapshots: dates });
        return down("The rankings service", rk.error, { lastGood: dates.filter(function (d) { return !q.as_of || d < q.as_of; })[q.as_of ? 0 : 1] || null });
      }
      var snap = (rk.meta.coverage || {}).snapshot;
      if (rk.status === "none-yet" || !snap) {
        return gone(q.as_of ? "No " + known.label + " snapshot was published on or before " + q.as_of + "." : "No ranking has been published for " + known.label + " yet.", { snapshots: dates, cohorts: COHORTS });
      }
      if (!rk.complete) return { ok: false, reason: "unavailable", message: "This cohort has more rows than this page reads, so it is not shown in part." };

      var names = {}, c = snap.universe || rk.meta.coverage, dir = { ok: true, data: [] };
      if (!rk.data.every(selfNamed)) {
        dir = await walk(function (p) { return api.assets(p); }, { limit: NAME_LIMIT, as_of: snap.snapshot_at, known_at: snap.published_at }, MAX_NAME_READS);
      }
      if (dir.ok) dir.data.forEach(function (x) { names[x.id] = named(x); });
      var rows = rk.data.map(function (r) { return row(r, names, snap.snapshot_at); });
      var unnamed = rk.data.filter(function (r) { return !selfNamed(r) && !names[r.subject.subject_id]; }).length;
      var shown = day(snap.snapshot_at);
      if (dates.indexOf(shown) < 0) dates = uniq([shown].concat(dates)).sort().reverse();

      var now = q.as_of ? (got[3].ok && (got[3].meta.coverage || {}).snapshot) || null : snap;
      var current = now ? day(now.snapshot_at) : dates[0], isCurrent = now ? now.snapshot_id === snap.snapshot_id : shown === dates[0];
      var measure = snap.cohort === "nft" ? INDICATIVE : RWA_COHORTS.indexOf(snap.cohort) >= 0 ? AT_NAV : null;
      var notices = [], rt = got[2], rated = rt.ok && rt.complete;
      if (rated) {
        var by = {};
        rt.data.forEach(function (x) { by[x.subject.subject_id] = x; });
        rows.forEach(function (r) { var x = by[r.asset_id]; r.rating = x || Object.assign({}, r.rating, { status: "not_published" }); if (x) r.critical_condition = x.critical_condition; });
      } else {
        notices.push({ title: "Ratings", detail: rt.ok ? "There are more ratings than this page reads, so none is shown here, and the list cannot be filtered or sorted by risk." : why("The rating service", rt.error) + " No rating is shown here, and the list cannot be filtered or sorted by risk.",
          rely: "Ranks and capitalizations are as published. Open an asset for its rating record." });
      }
      // A shared link can carry a filter this list cannot apply. Say so: the
      // reader must not take the whole list for the filtered one.
      // A row whose chains are not served cannot be matched, so a filter over
      // them would hide assets without saying so.
      var chained = rows.every(function (r) { return r.chains; });
      var ignored = [!rated && q.band && "risk band", !rated && q.status && "rating status", q.chain && !chained && "chain"].filter(Boolean);
      if (ignored.length) notices.push({ title: "Filters", detail: "This link asks for one " + ignored.join(" and one ") + ". That filter was not applied, so every asset is listed.", rely: "The cohort, date, class and search in the link were applied." });
      if (!rated && /severity$/.test(q.sort || "")) notices.push({ title: "Sort", detail: "This link sorts by risk severity. That order was not applied, so the list is in rank order.", rely: "Ranks are as published." });
      if (measure === AT_NAV) notices.push({ title: "Value at issuer NAV", detail: "These assets are ordered by supply × the net asset value per token that the issuer reports. That is not a market capitalization.", rely: "It is never added to, or ranked with, the capitalization of tokens. Each value shows its date." });
      if (measure === INDICATIVE) notices.push({ title: "Indicative value", detail: "NFT collections are ordered by floor price × eligible supply. That is an indicative value, not a market capitalization.", rely: "It is never added to, or ranked with, the capitalization of tokens or real-world assets." });
      if (rk.status === "partial") notices.push({ title: "Ranking", detail: "Part of this cohort is ranked.", missing: c.withheld + " of " + c.catalogued + " assets " + (c.withheld === 1 ? "has" : "have") + " no published rank", rely: "They stay listed with the reason." });
      if (unnamed) notices.push({ title: "Names", missing: dir.ok ? unnamed + " assets have no directory record at this date" : why("The asset directory", dir.error),
        rely: "Those assets are shown by identifier, and a search finds them only by identifier." });

      var tie = snap.tie_policy || {};
      var page = kit.page(rows, Object.assign({}, q, { chain: chained ? q.chain : null }, rated ? {} : { band: null, status: null, sort: /severity$/.test(q.sort || "") ? "rank" : q.sort }), true);
      return Object.assign(page, {
        ok: true, demo: false, status: rk.status, notices: notices, unsupported: (rated ? [] : ["band", "status", "severity"]).concat(chained ? [] : ["chain"]),
        snapshot: {
          id: snap.snapshot_id, cohort: snap.cohort, as_of: snap.snapshot_at, published_at: snap.published_at, demo: false, current: isCurrent && !q.as_of, model_version: null,
          rating_models: rated ? uniq(rows.map(function (r) { return r.rating.model_version; }).filter(Boolean)).sort() : null,
          universe_count: c.ranked, universe_note: c.wording || "",
          coverage: { note: c.ranked + " ranked, " + c.withheld + " withheld, " + c.excluded + " excluded, " + c.pending + " pending, of " + c.catalogued + " catalogued" },
          tie_policy: tie.equal_values === "distinct-ranks" ? "Assets with the same published value get separate ranks, in identifier order." : tie.equal_values || "",
          corrections: snap.restatement_note ? [{ date: day(snap.published_at), note: snap.restatement_note }] : [],
        },
        latest: isCurrent, current: current, newer_than_current: isCurrent && dates[0] > shown ? dates[0] : null, measure: measure, snapshots: dates, requested_as_of: q.as_of && q.as_of !== shown ? q.as_of : null,
        cohorts: COHORTS, classes: uniq(rows.reduce(function (a, r) { return a.concat(r.classes); }, [])).sort(),
        chains: uniq(rows.reduce(function (a, r) { return a.concat(r.chains || []); }, [])).sort(),
      });
    }

    // The evidence read, and whether it is still the rating in force. The API
    // marks a snapshot superseded only by a revision of itself, so a dated or
    // named read also asks for the current one.
    async function evidence(id, q) {
      var read = function (x) { return api.get(EVIDENCE, { id: id }, x, { check: hasSnapshot }); };
      if (!q.as_of && !q.snapshot) return read({});
      var both = await Promise.all([read(q), read({})]), r = both[0], now = both[1];
      if (!r.ok) return r;
      // The API found no current rating: this one was published, and no longer applies.
      if (!now.ok) { if (now.error.kind === "not_found") r.not_in_force = "none"; else r.currency_unknown = true; return r; }
      var a = r.data.snapshot, b = now.data.snapshot;
      if (!r.data.superseded_by && b.snapshot_id !== a.snapshot_id) {
        if (b.as_of > a.as_of) r.data.superseded_by = { snapshot_id: b.snapshot_id, as_of: b.as_of };
        else r.not_in_force = "other"; // the current rating was set back to an earlier one
      }
      return r;
    }
    // Published snapshots named in a "no such snapshot" answer.
    function others(e) { return ((e.details && e.details.snapshots) || []).filter(function (s) { return s && s.snapshot_id && s.as_of; }).map(function (s) { return { snapshot_id: s.snapshot_id, as_of: s.as_of }; }); }
    function nextCursor(r) { return r.links.next ? new URLSearchParams(r.links.next.split("?")[1]).get("cursor") : null; }
    async function history(id) {
      var events = [], first = null, cursor;
      for (var n = 0; n < 5; n++) {
        var r = await api.timeline(id, { limit: 200, cursor: cursor });
        if (!r.ok) return { events: [], coverage: null, unavailable: why("The history timeline", r.error) };
        first = first || r.data; events = events.concat(r.data.events);
        cursor = nextCursor(r);
        if (!cursor) break;
      }
      return { events: events, coverage: first.coverage, older: !!cursor };
    }

    // ---- Asset detail ---------------------------------------------------------
    async function bySymbol(symbol) {
      var r = await api.resolve({ ticker: symbol });
      if (!r.ok) {
        if (r.error.kind === "not_found" || r.error.kind === "invalid") return [];
        throw new Error(why("The asset directory", r.error));
      }
      var ids = ((r.data && r.data.candidates) || []).map(function (c) { return c.id; });
      return Promise.all(ids.map(async function (id) {
        var a = await api.asset(id);
        var n = a.ok && a.data.status !== "tombstoned" ? named(a.data) : { name: shortId(id), symbol: symbol, classes: [] };
        return { asset_id: id, name: n.name, symbol: n.symbol || symbol, classes: n.classes, cohort: null };
      }));
    }

    async function unknown(id, message) {
      var c = [];
      if (id && !ID_RE.test(id)) { try { c = await bySymbol(id); } catch (e) { c = []; } }
      return gone(message + (c.length ? " Assets with the ticker " + id.toUpperCase() + ": " + c.map(function (x) { return x.name + " (" + x.asset_id + ")"; }).join(", ") + "."
        : " Search by name or ticker on the research index."), { candidates: c, resolver: "/research/?q=" + encodeURIComponent(id || "") });
    }

    function record(d) {
      var n = named(d);
      var a = { asset_id: d.id, subject_type: d.subject.subject_type, name: n.name, symbol: n.symbol, classes: n.classes, lifecycle: { status: d.lifecycle || d.status } };
      if (d.status === "tombstoned" || d.status === "delisted") {
        var t = d.tombstone || {};
        a.lifecycle = { status: "tombstoned", reason: "It was " + String(t.reason || d.status).replace(/[-_]/g, " "), date: day(t.effective_at) || "an unrecorded date", successor_id: t.successor || null };
        return a;
      }
      a.deployments = (d.deployments || []).map(function (x) { return { chain: x.chain, natural_key: x.natural_key }; });
      if (d.issuer) a.issuer = { name: "Registry entity", entity_id: d.issuer.id };
      a.relationships = (d.relationships || []).filter(function (r) { return ID_RE.test(r.from === d.id ? r.to : r.from); }).map(function (r) {
        var out = r.from === d.id, other = out ? r.to : r.from;
        return { type: (RELATION[r.kind] || String(r.kind).replace(/_/g, " ")) + (out ? "" : " (from the other asset)"), asset_id: other, name: shortId(other) };
      });
      return a;
    }

    // The evidence body is already in the page's shape except for these.
    function span(w) { return w && typeof w === "object" ? (day(w.start) || "?") + " to " + (day(w.end) || "?") : w; }
    // A coded unit ("1 EOA holds upgrade, 0 not") goes in brackets, so the value
  // before it is not read as part of it.
  function unit(u) { return u && /^\d/.test(u) ? "(" + u + ")" : u; }
  function published(s) {
      s.dimensions = (s.dimensions || []).map(function (d) {
        d.features = (d.features || []).map(function (f) {
          return Object.assign({}, f, { label: String(f.label || f.key).replace(/[._]/g, " "), window: span(f.window), unit: unit(f.unit),
            status: f.withheld_under_licence ? "unavailable" : f.status, feature_status: f.withheld_under_licence ? null : f.feature_status,
            source: f.withheld_under_licence ? f.source + " (withheld under source licence)" : [].concat(f.source || []).join(" + ") || "No source recorded" });
        });
        d.evidence_ids = uniq(d.evidence_ids || []); // one observation can feed several inputs
        return d;
      });
      s.evidence = (s.evidence || []).map(function (e) {
        // "Observed zero" beside a withheld value would state the value.
        return Object.assign({}, e, { status: e.withheld_under_licence ? "unavailable" : e.status, summary: (e.summary || "").replace(/: (-?[\d.]+) (\d.*)$/, ": $1 ($2)") || "Value withheld under source licence: " + e.licence });
      });
      s.cap_inputs = null; // the capitalization on the page is read by itself, so the inputs of another time do not go with it
      s.rating = Object.assign({}, s.rating, { snapshot_id: s.snapshot_id, model_version: s.model_version });
      return s;
    }
    function hasSnapshot(d) {
      return d && d.asset && d.snapshot && typeof d.snapshot.snapshot_id === "string" && d.snapshot.rating && Array.isArray(d.snapshot.dimensions) ? null : "no rating snapshot in the body";
    }
    function capOf(cap) {
      var none = function (reason) { return { rank: null, rank_status: "unavailable", rank_reason: reason, cap_usd: null, cap_status: "unavailable", cap_as_of: null }; };
      if (cap.unlisted) return none("No ranking is published for this kind of asset yet");
      if (!cap.ok) return none(cap.error.kind === "not_found" ? "Not in a published ranking snapshot" : why("The capitalization service", cap.error));
      var d = cap.data, measure = measureOf(d), m = valueOf(d);
      if (!m) return none("No capitalization is recorded");
      var at = [d.price && d.price.observed_at, d.supply && d.supply.observed_at].filter(Boolean).sort()[0] || d.effective_at;
      return Object.assign({ rank: d.rank, rank_status: d.rank == null ? d.rank_status : "ranked", rank_reason: d.rank == null ? words(d.reason || m.reason) : null, rank_as_of: d.effective_at,
        cap_usd: plain(m.value), cap_as_of: m.value == null ? null : at, measure: measure }, capState(m.value, d));
    }

    // A real-world asset is ranked in the cohort of its tokenization type, not
    // among tokens (#171). The record does not name the type, so both are read
    // and the one that lists the asset is used; neither → the first answer.
    async function rwaCohort(id, q, first) {
      var caps = await Promise.all(RWA_COHORTS.map(function (c) { return api.capitalization(id, Object.assign({}, q, { cohort: c })); }));
      for (var i = 0; i < caps.length; i++) {
        if (caps[i].ok && caps[i].data.rank_status && caps[i].data.rank_status !== "not-catalogued") {
          return [caps[i], await api.capitalizationHistory(id, { limit: 500, cohort: RWA_COHORTS[i] })];
        }
      }
      // No list has been published (an answer without a rank status), or this API
      // does not know them yet. The asset's place among tokens is not its rank.
      if (caps.every(function (c) { return c.ok ? !c.data.rank_status : c.error.kind === "invalid"; })) return [{ ok: false, unlisted: true }, first[1]];
      return caps.filter(function (c) { return !c.ok && c.error.kind !== "not_found"; }).map(function (c) { return [c, first[1]]; })[0] || first;
    }

    async function asset(id, asOf, snapshotId) {
      if (!ID_RE.test(id || "")) return unknown(id, id ? "'" + id + "' is not an asset identifier." : "This link has no asset identifier.");
      if (asOf && !DAY_RE.test(asOf)) return gone("'" + asOf + "' is not a date (YYYY-MM-DD).", { lacks: "date" });
      // A link to one snapshot: a rating and its reissue carry the same date.
      var one = snapshotId ? await evidence(id, { snapshot: snapshotId }) : null;
      if (one && !one.ok && (one.error.kind === "not_found" || one.error.kind === "invalid")) return gone("No rating of this asset was published in snapshot " + snapshotId + ".", { lacks: "snapshot", snapshots: others(one.error).map(function (s) { return day(s.as_of); }) });
      if (one && one.ok) asOf = asOf || day(one.data.snapshot.as_of);
      var q = { as_of: endOf(asOf) };
      var got = await Promise.all([api.asset(id, q), api.capitalization(id, q), one || evidence(id, q), api.capitalizationHistory(id, { limit: 500 }), history(id)]);
      var rec = got[0], ev = got[2], hist = got[3], line = got[4];
      if (!rec.ok) {
        if (rec.error.kind === "not_found" || rec.error.kind === "invalid") {
          // The answer does not say whether the asset was recorded later.
          var gap = await unknown(id, asOf ? "No asset with identifier " + id + " was recorded on or before " + asOf + "." : "No asset with identifier " + id + " is recorded.");
          return asOf ? Object.assign(gap, { lacks: "record" }) : gap;
        }
        return down("The asset service", rec.error);
      }
      var a = record(rec.data);
      if (a.issuer) {
        var ent = await api.entity(a.issuer.entity_id);
        if (ent.ok && (ent.data.display_name || ent.data.legal_name)) a.issuer.name = ent.data.display_name || ent.data.legal_name;
      }
      if (a.lifecycle.status === "tombstoned") return { ok: true, demo: false, asset: a, snapshot: null, snapshots: [], latest: true, timeline: line, superseded_by: null };

      if (a.classes.indexOf("rwa") >= 0) { var own = await rwaCohort(id, q, [got[1], hist]); got[1] = own[0]; hist = own[1]; }
      var cap = capOf(got[1]), snap, downloads = null;
      if (ev.ok) {
        snap = Object.assign(published(ev.data.snapshot), cap);
        if (!a.classes.length) a.classes = ev.data.asset.classes || [];
        var file = function (f) { return (opts.base || "") + "/api/v1/assets/" + encodeURIComponent(id) + "/evidence?format=" + f + "&snapshot=" + encodeURIComponent(snap.snapshot_id); };
        downloads = { json: file("json"), csv: file("csv") };
      } else {
        var none = ev.error.kind === "not_found";
        snap = Object.assign({ snapshot_id: null, as_of: cap.rank_as_of || endOf(asOf) || rec.meta.as_of, model_version: null, dimensions: [], evidence: [],
          rating: { status: none ? "not_published" : "unreadable", value: null, band: null, message: none
            ? "No rating of this asset " + (asOf ? "was published on or before " + asOf + "." : "is in force.") : why("The rating record", ev.error) } }, cap);
      }
      var dates = uniq((hist.ok ? hist.data.map(function (p) { return day(p.snapshot_at); }) : []).concat(ev.ok ? [day(snap.as_of)] : [])).sort().reverse();
      return { ok: true, demo: false, asset: a, snapshot: snap, snapshots: dates, currency_unknown: !!ev.currency_unknown, not_in_force: ev.not_in_force || null,
        latest: !asOf || ((!dates.length || asOf >= dates[0]) && !(ev.ok && ev.data.superseded_by) && !ev.currency_unknown && !ev.not_in_force),
        timeline: line, superseded_by: ev.ok ? ev.data.superseded_by || null : null, latest_rating: ev.ok ? null : others(ev.error)[0] || null, downloads: downloads };
    }

    // ---- Rating record (#220) ---------------------------------------------------
    async function rating(id, snapshotId) {
      if (!ID_RE.test(id || "")) return gone(id ? "'" + id + "' is not an asset identifier." : "This link has no asset identifier.");
      var got = await Promise.all([evidence(id, { snapshot: snapshotId }), api.asset(id), api.corrections(id), changelog({})]);
      var ev = got[0], cl = got[3], n = got[1].ok && got[1].data.status !== "tombstoned" ? named(got[1].data) : { name: shortId(id), symbol: "", classes: [] };
      var a = { asset_id: id, subject_type: "asset", name: n.name, symbol: n.symbol, classes: n.classes };
      if (!ev.ok) {
        if (ev.error.kind === "not_found" || ev.error.kind === "invalid") return gone(snapshotId ? "No rating of " + a.name + " was published in snapshot " + snapshotId + "." : "No rating of " + a.name + " is in force.",
          { asset: got[1].ok || others(ev.error).length ? a : null, snapshots: others(ev.error) });
        return down("The rating service", ev.error);
      }
      var s = published(ev.data.snapshot);
      if (!snapshotId) return { ok: false, reason: "choose", asset: a, message: "A rating record is one published snapshot. The one in force is below.",
        snapshots: [{ snapshot_id: s.snapshot_id, as_of: s.as_of, value: s.rating.value, band: s.rating.band, status: s.rating.status, withheld_reason: s.rating.withheld_reason }] };
      // Corrections to the asset's record that were applied after this rating was published.
      var fixes = got[2].ok ? (got[2].data.entries || []).filter(function (e) { return e.state === "accepted" && e.recorded_at > s.published_at; }).map(function (e) {
        return { id: e.request_id, occurred_at: e.effective_at || e.recorded_at, recorded_at: e.recorded_at, summary: "Registry field corrected: " + String(e.field).replace(/_/g, " ") }; }) : [];
      return { ok: true, demo: false, asset: a, snapshot: s, superseded_by: ev.data.superseded_by || null, currency_unknown: !!ev.currency_unknown, not_in_force: ev.not_in_force || null, corrections_unknown: !got[2].ok, corrections: fixes, changelog_ok: cl.ok,
        // A reissue concerns the snapshot it made and the assets it changed, not every rating under its model.
        changelog: cl.ok ? cl.entries.filter(function (e) { return e.type === "correction" ? e.snapshot_id === s.snapshot_id || (e.asset_ids || []).indexOf(id) >= 0 : (e.model_versions || []).indexOf(s.model_version) >= 0; }) : [] };
    }

    // ---- Peers and comparison (#219) ----------------------------------------------
    // The groups, the checks and the verdict are the API's. Only names are filled in.
    function label(x) { return Object.assign({}, x, { name: x.name || x.symbol || shortId(x.asset_id), symbol: x.symbol || "" }); }
    async function peers(id, asOf) {
      var r = await api.peers(id, { as_of: endOf(asOf) });
      if (!r.ok) return r.error.kind === "not_found" ? gone("No asset with identifier " + id + " was recorded at this date.") : down("The peer service", r.error);
      var d = r.data;
      return { ok: true, status: d.status, peer_group: d.peer_group && Object.assign({}, d.peer_group, { definition: String(d.peer_group.definition).replace(/\.$/, "") }),
        peers: d.peers.map(label), others: d.others.map(label), members_not_ranked: d.members_not_ranked || 0, partial: r.status === "partial" };
    }
    async function compare(ids, asOf) {
      if (asOf && !DAY_RE.test(asOf)) return gone("'" + asOf + "' is not a date (YYYY-MM-DD).");
      // A dated comparison also asks for today's, to say which rating no longer applies.
      var both = await Promise.all([api.compare({ ids: ids.join(","), as_of: endOf(asOf) }), asOf ? api.compare({ ids: ids.join(",") }) : null]), r = both[0], now = both[1];
      if (!r.ok) return down("The comparison service", r.error);
      var d = r.data, ended = {};
      if (now && now.ok) now.data.subjects.forEach(function (x) { if (x.rating && x.rating.status === "not_published") ended[x.asset_id] = true; });
      return { ok: true, demo: false, as_of: asOf || null, currency_unknown: !!now && !now.ok, trimmed: d.trimmed || [], max: d.max, comparability: d.comparability,
        subjects: d.subjects.map(function (x) {
          if (x.status === "tombstoned") return Object.assign(label(x), { lifecycle: Object.assign({}, x.lifecycle, { reason: "It was " + String(x.lifecycle.reason || x.lifecycle.status).replace(/[-_]/g, " ") }) });
          if (x.status !== "ok") return x;
          return Object.assign(label(x), { not_in_force: !!ended[x.asset_id] && x.rating.status !== "not_published", cap_usd: plain(x.cap_usd), cap_note: x.cap_usd == null ? words(x.cap_reason) : null, rank_reason: x.rank == null ? words(x.rank_reason) : null });
        }) };
    }

    // ---- Methodology changes (#220) -----------------------------------------------
    async function changelog(q) {
      var all = [], cursor;
      for (var n = 0; n < 5; n++) {
        var r = await api.methodologyChanges({ limit: 200, cursor: cursor });
        if (!r.ok) return down("The methodology changelog", r.error);
        all = all.concat(r.data.entries);
        cursor = nextCursor(r);
        if (!cursor) break;
      }
      return { ok: true, demo: false, entries: q && q.type ? all.filter(function (e) { return e.type === q.type; }) : all, total: all.length, older: !!cursor,
        types: ["model", "data-source", "coverage", "policy", "correction"] };
    }

    function unserved(message) { return function () { return Promise.resolve({ ok: false, reason: "unavailable", unserved: true, message: message }); }; }
    return {
      rankings: rankings, asset: asset, bySymbol: bySymbol, rating: rating,
      peers: peers, compare: compare,
      changelog: changelog,
      licences: unserved("The licence register is not served by the read API. Use the API's own export, which applies it."),
    };
  }

  root.DefiResearchLive = { create: create, COHORTS: COHORTS.map(function (c) { return c.id; }) };
})(typeof window !== "undefined" ? window : globalThis);
