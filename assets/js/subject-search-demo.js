/* DeFi Scoring – subject-search-demo.js (#536)
 *
 * Demo answers for the subject search while the research screens run on
 * synthetic data. Loaded by subject-search.js only when DEFI_RESEARCH_LIVE is
 * not true. It answers the same reads, in the same envelope, as
 * worker/handlers/v1/assets.js and ratings.js, from subject-search-demo-data.js,
 * so the search code does not know which one it is talking to.
 *
 *   DefiSearchDemo.fixtures(loadDirectory) → fixtures for DefiApi.create({ mode: "fixture" })
 */
(function (root) {
  "use strict";

  function env(dir, data, status) {
    return { status: 200, body: { data: data, meta: { schema_version: "1.0.0", as_of: dir.as_of, generated_at: dir.as_of }, status: status || "populated", links: { self: "" } } };
  }
  function err(dir, http, code) {
    var b = env(dir, { error: { code: code, message: code } }, "error"); b.status = http; return b;
  }
  function low(s) { return String(s || "").toLowerCase(); }
  function summary(s) {
    return { subject: { subject_type: /^col_/.test(s.id) ? "nft_collection" : "asset", subject_id: s.id }, id: s.id, status: "active", ticker: s.ticker, display_name: s.name };
  }
  function find(list, id) { return list.filter(function (x) { return x.id === id; })[0]; }

  function answer(dir, path) {
    var u = new URL(path, "https://demo.invalid"), q = u.searchParams, m;
    if (u.pathname === "/api/v1/assets") {
      var text = low(q.get("q"));
      var hits = dir.subjects.filter(function (s) { return !s.tombstone && low(s.ticker + " " + s.name).indexOf(text) >= 0; })
        .sort(function (a, b) { return a.id < b.id ? -1 : 1; });
      var r = env(dir, hits.slice(0, Number(q.get("limit")) || 50).map(summary), hits.length ? "populated" : "empty");
      r.body.meta.coverage = { matched: hits.length };
      return r;
    }
    if ((m = /^\/api\/v1\/assets\/([^/]+)$/.exec(u.pathname))) {
      var a = find(dir.subjects, decodeURIComponent(m[1]));
      if (!a) return err(dir, 404, "not_found");
      return env(dir, a.tombstone ? { subject: summary(a).subject, id: a.id, status: "tombstoned", tombstone: a.tombstone } : summary(a));
    }
    if ((m = /^\/api\/v1\/entities\/([^/]+)$/.exec(u.pathname))) {
      var e = find(dir.issuers, decodeURIComponent(m[1]));
      return e ? env(dir, { subject: { subject_type: "entity", subject_id: e.id }, id: e.id, kind: "issuer", status: "active", display_name: e.name,
        assets: e.assets.map(function (id) { return { id: id, relationship: "issued_by" }; }) }) : err(dir, 404, "not_found");
    }
    if (u.pathname === "/api/v1/ratings") {
      // The newest snapshot on or before the date asked for, else the newest.
      var day = (q.get("as_of") || "9999").slice(0, 10);
      var at = Object.keys(dir.ratings).sort().filter(function (d) { return d <= day; }).pop();
      var rows = (dir.ratings[at] || []).map(function (x) {
        var row = Object.assign({ subject: summary(x).subject, value: null, band: null, withheld_reason: null }, x);
        delete row.id;
        return row;
      });
      return env(dir, rows, rows.length ? "populated" : "none-yet");
    }
    if (u.pathname === "/api/v1/resolve") {
      var by = q.get("ticker") ? "ticker" : q.get("name") ? "name" : q.get("chain") ? "contract" : q.get("address") ? "address" : "provider";
      var c = [], live = dir.subjects.filter(function (s) { return !s.tombstone; }), std = low(q.get("standard") || "erc20");
      if (by === "ticker") c = live.filter(function (s) { return low(s.ticker) === low(q.get("ticker")); });
      else if (by === "name") c = live.concat(dir.issuers).filter(function (s) { return low(s.name) === low(q.get("name")); });
      else if (by === "contract") c = dir.subjects.filter(function (s) { return s.contracts.map(low).indexOf(low(q.get("chain")) + "/" + std + ":" + low(q.get("address"))) >= 0; });
      var chainsOf = function (s) { return s.contracts.map(low).filter(function (k) { return k.split("/")[1] === std + ":" + low(q.get("address")); }).map(function (k) { return { chain: k.split("/")[0], resolution: "resolved" }; }); };
      if (by === "address") c = dir.subjects.filter(function (s) { return chainsOf(s).length; });
      return env(dir, { by: by, resolution: c.length === 0 ? "not-found" : c.length > 1 ? "ambiguous" : "resolved", subject_id: c.length === 1 ? c[0].id : null,
        candidates: c.map(function (s) { return by === "address" ? { id: s.id, matches: chainsOf(s) } : { id: s.id }; }), tombstone: null });
    }
    return err(dir, 404, "not_found");
  }

  function fixtures(loadDirectory) {
    var dirP = null;
    return new Proxy({}, { get: function (_, path) {
      if (typeof path !== "string" || path.indexOf("/api/") !== 0) return undefined;
      return async function () {
        dirP = dirP || loadDirectory().catch(function (e) { dirP = null; throw e; });
        return answer(await dirP, path);
      };
    } });
  }
  root.DefiSearchDemo = { fixtures: fixtures, answer: answer };
})(typeof window !== "undefined" ? window : globalThis);
