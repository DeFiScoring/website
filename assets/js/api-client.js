/* DeFi Scoring – api-client.js (#538)
 *
 * The one browser client for the public read API (/api/v1, contract
 * docs/data-contracts/read-api-v1.md, envelope worker/lib/read-envelope.js).
 * Screens call an accessor; they never call fetch() for /api/v1 themselves.
 *
 *   var api = DefiApi.create({ mode: "live" });           // real requests
 *   var api = DefiApi.create({ mode: "fixture", fixtures }); // explicit demo
 *   var r = await api.rankings("fungible", { limit: 50 }, { signal });
 *   if (r.ok) render(r.data, r.meta); else show(r.error.kind);
 *
 * Every answer is one of two shapes, never a thrown error:
 *   { ok: true,  data, meta, status, links, demo, httpStatus, etag, dataStatus }
 *   { ok: false, error: { kind, code, httpStatus, message, retryable, retryAfter }, demo }
 *
 * error.kind (typed; screens switch on it, never on HTTP numbers):
 *   not_found     404 whose body is the API's not_found error (a 404 that is
 *                 not the API's own answer is "http", not a missing subject)
 *   invalid       400 invalid_id / invalid_parameter / invalid_cursor / invalid_as_of
 *   rate_limited  429 (retryAfter in seconds when the server sent one)
 *   unavailable   503 / registry_unavailable / any 5xx
 *   timeout       no answer within timeoutMs (default 15 s)
 *   aborted       the caller's signal fired (a newer request replaced it)
 *   network       fetch rejected (offline, DNS, CORS)
 *   schema        the body is not the v1 envelope, or the accessor's data
 *                 shape check failed (HTML error page, truncated JSON, a
 *                 field renamed upstream): never rendered as data
 *   unserved      the route is not served by this deployment yet; no request
 *                 is made (see PENDING below)
 *   no_fixture    fixture mode and no fixture is registered for the request
 *   http          any other non-2xx
 *
 * Fixture mode is explicit: the caller passes mode "fixture" and the fixtures.
 * There is no fallback from live to fixture, and every fixture answer carries
 * demo: true so the page labels it (DefiStatus "demo").
 *
 * dataStatus maps the response-level status onto the #119 display vocabulary
 * DefiStatus uses: populated → null (show figures), stale/partial/unavailable
 * pass through, empty/none-yet → "empty", error → "error".
 */
(function (root) {
  "use strict";

  var SCHEMA_MAJOR = "1.";
  var LIST_STATUS = ["populated", "empty", "none-yet", "partial", "stale", "unavailable", "error"];
  var DEFAULT_TIMEOUT_MS = 15000;

  // GET routes this client may request: the served set of
  // worker/handlers/v1/index.js V1_ROUTES (test/api-client.mjs keeps them equal).
  var ROUTES = [
    "/api/v1/corrections",
    "/api/v1/assets/{id}/corrections",
    "/api/v1/rankings/{cohort}",
    "/api/v1/rankings/{cohort}/snapshots",
    "/api/v1/assets/{id}/capitalization",
    "/api/v1/assets/{id}/capitalization/history",
    "/api/v1/assets/{id}/evidence",
    "/api/v1/assets/{id}/peers",
    "/api/v1/compare",
    "/api/v1/assets/{id}/timeline",
    "/api/v1/methodology/changes",
    "/api/v1/coverage",
    "/api/v1/assets",
    "/api/v1/assets/{id}",
    "/api/v1/resolve",
    "/api/v1/excluded",
    "/api/v1/entities/{id}",
    "/api/v1/registry/changes",
    // Model registry reads (#176, #185): v1 envelope.
    "/api/v1/models",
    "/api/v1/models/changelog",
    "/api/v1/models/{id}",
    "/api/v1/models/{id}/transitions",
    // Model history, coverage history and revisions (#252): v1 envelope.
    "/api/v1/models/history",
    "/api/v1/coverage/history",
    "/api/v1/revisions",
    // Snapshot reads (#179): own body shape, not the v1 envelope, until S03
    // rules; interpret() reports their 2xx bodies as "schema" today.
    "/api/v1/snapshots/latest",
    "/api/v1/snapshots/{id}",
    "/api/v1/snapshots/{id}/items/{subject_type}/{subject_id}",
    "/api/v1/snapshots/{id}/items/{subject_type}/{subject_id}/reconstruct",
  ];

  // Routes research screens were designed against (#217–#220) that no
  // handler serves yet. Requesting one answers { kind: "unserved" } without a
  // network call, so a page shows "not available yet" instead of a 404 that
  // reads as "this asset does not exist". Each leaves this list when its
  // owner ships it and adds it to ROUTES above.
  var PENDING = {
    "/api/v1/ratings/{snapshot_id}": "rating permalinks (#220, S08)",
    "/api/v1/licences": "licence register (#195)",
    "/api/v1/subjects/{type}/{id}/dependencies": "dependency view (issue 518; library worker/lib/dependency-view.js, route S03)",
    "/api/v1/dependencies/shared": "shared dependencies (issue 518; library worker/lib/dependency-view.js, route S03)",
  };

  var KIND_BY_CODE = {
    invalid_id: "invalid", invalid_parameter: "invalid", invalid_cursor: "invalid", invalid_as_of: "invalid",
    not_found: "not_found", rate_limited: "rate_limited", registry_unavailable: "unavailable",
    method_not_allowed: "http", payload_too_large: "http",
  };

  function isObj(x) { return !!x && typeof x === "object" && !Array.isArray(x); }

  // The v1 envelope, checked field by field. Returns null when it holds, or
  // the first thing that is wrong (shown in error.message, for operators).
  function envelopeProblem(b) {
    if (!isObj(b)) return "body is not a JSON object";
    if (!("data" in b)) return "missing data";
    if (!isObj(b.meta)) return "missing meta";
    if (typeof b.meta.schema_version !== "string" || b.meta.schema_version.indexOf(SCHEMA_MAJOR) !== 0) {
      return "schema_version " + JSON.stringify(b.meta.schema_version) + " is not " + SCHEMA_MAJOR + "x";
    }
    if (!("as_of" in b.meta) || !("generated_at" in b.meta)) return "meta lacks as_of or generated_at";
    if (LIST_STATUS.indexOf(b.status) < 0) return "unknown status " + JSON.stringify(b.status);
    if (!isObj(b.links) || !("self" in b.links)) return "missing links.self";
    return null;
  }

  function dataStatus(status) {
    if (status === "populated") return null;
    if (status === "empty" || status === "none-yet") return "empty";
    if (status === "stale" || status === "partial" || status === "unavailable") return status;
    return "error";
  }

  // Path template → concrete path, each segment encoded. Unknown templates
  // are a programming error and throw at the call site, not at runtime fetch.
  function fill(tpl, params) {
    return tpl.replace(/\{(\w+)\}/g, function (_, k) {
      var v = params && params[k];
      if (v == null || v === "") throw new Error("api-client: " + tpl + " needs " + k);
      return encodeURIComponent(String(v));
    });
  }

  function query(q) {
    var p = new URLSearchParams();
    Object.keys(q || {}).sort().forEach(function (k) {
      var v = q[k];
      if (v == null || v === "" || v === false) return;
      p.set(k, Array.isArray(v) ? v.join(",") : String(v));
    });
    var s = p.toString();
    return s ? "?" + s : "";
  }

  function fail(kind, extra) {
    var e = Object.assign({ kind: kind, code: null, httpStatus: null, message: "", retryable: false, retryAfter: null }, extra || {});
    e.retryable = kind === "unavailable" || kind === "timeout" || kind === "network" || kind === "rate_limited";
    return { ok: false, error: e, demo: false };
  }

  function create(opts) {
    opts = opts || {};
    var mode = opts.mode;
    if (mode !== "live" && mode !== "fixture") throw new Error('api-client: mode must be "live" or "fixture"');
    var base = String(opts.base || "").replace(/\/$/, "");
    var fetchFn = opts.fetch || (typeof root.fetch === "function" ? root.fetch.bind(root) : null);
    var timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
    var fixtures = opts.fixtures || {};
    var inflight = {};

    // One request. tpl must be a served or pending route template.
    async function get(tpl, params, q, callOpts) {
      callOpts = callOpts || {};
      if (PENDING[tpl]) {
        var unserved = fail("unserved", { message: "Not served yet: " + PENDING[tpl] + "." });
        unserved.demo = mode === "fixture";
        return unserved;
      }
      if (ROUTES.indexOf(tpl) < 0) throw new Error("api-client: unknown route " + tpl);
      var path = fill(tpl, params) + query(q);

      if (mode === "fixture") {
        var fx = fixtures[path];
        var fr;
        try {
          if (typeof fx === "function") fx = await fx(path);
          fr = fx == null ? fail("no_fixture", { message: "No fixture for " + path + "." })
            : interpret(fx.status || 200, fx.body !== undefined ? fx.body : fx, null, callOpts.check);
        } catch (e) {
          fr = fail("no_fixture", { message: "Could not load fixture for " + path + "." });
        }
        // A caller that gave up while the fixture resolved gets "aborted", never the late answer.
        if (callOpts.signal && callOpts.signal.aborted) fr = fail("aborted", { message: "Replaced by a newer request." });
        fr.demo = true;
        return fr;
      }

      if (!fetchFn) return fail("network", { message: "fetch is not available" });
      var outer = callOpts.signal;
      if (outer && outer.aborted) return fail("aborted", { message: "Replaced by a newer request." });
      var ctl = new AbortController();
      var deadline = callOpts.timeoutMs || timeoutMs;
      var stop;
      var cancelled = new Promise(function (resolve) { stop = resolve; });
      // AbortController is best-effort: a mock, fetch implementation or
      // response body may ignore its signal. Race the typed result against
      // the entire fetch + body read, and settle before signaling abort.
      function cancel(kind, message) {
        stop(fail(kind, { message: message }));
        ctl.abort();
      }
      var timer = setTimeout(function () {
        cancel("timeout", "No answer within " + Math.round(deadline / 1000) + " s.");
      }, deadline);
      var onOuter = function () { cancel("aborted", "Replaced by a newer request."); };
      if (outer) outer.addEventListener("abort", onOuter);
      async function request() {
        try {
          var res = await fetchFn(base + path, { headers: { Accept: "application/json" }, signal: ctl.signal, credentials: "omit" });
          // Do not read a body returned by a transport that ignored an abort.
          if (ctl.signal.aborted) return cancelled;
          var text = await res.text();
          // Do not interpret a late body either.
          if (ctl.signal.aborted) return cancelled;
          var body;
          try { body = text ? JSON.parse(text) : null; } catch (e) { body = undefined; }
          return interpret(res.status, body, res.headers, callOpts.check);
        } catch (e) {
          if (ctl.signal.aborted) return cancelled;
          return fail("network", { message: String(e && e.message || e) });
        }
      }
      try {
        return await Promise.race([request(), cancelled]);
      } finally {
        clearTimeout(timer);
        if (outer) outer.removeEventListener("abort", onOuter);
      }
    }

    // Cancel-previous: a new call under the same key aborts the older one
    // (typing in a filter box). The older caller receives kind "aborted".
    function latest(key, fn) {
      if (inflight[key]) inflight[key].abort();
      var ctl = new AbortController();
      inflight[key] = ctl;
      return (async function () {
        try {
          var r = await fn(ctl.signal);
          // A replaced request never surfaces its answer, even one that completed after the abort.
          if (ctl.signal.aborted) {
            var aborted = fail("aborted", { message: "Replaced by a newer request." });
            aborted.demo = mode === "fixture";
            return aborted;
          }
          return r;
        } finally {
          if (inflight[key] === ctl) delete inflight[key];
        }
      })();
    }

    function accessor(tpl, keys, check) {
      return function () {
        var a = Array.prototype.slice.call(arguments);
        var params = {};
        keys.forEach(function (k) { params[k] = a.shift(); });
        var q = a.shift() || {};
        var co = Object.assign({}, a.shift() || {}, { check: check });
        return get(tpl, params, q, co);
      };
    }

    var isArr = function (d) { return Array.isArray(d) ? null : "data is not a list"; };
    var isRec = function (d) { return isObj(d) ? null : "data is not a record"; };
    var rankRows = function (d) {
      if (!Array.isArray(d)) return "data is not a list";
      for (var i = 0; i < d.length; i++) {
        var r = d[i];
        if (!isObj(r) || !isObj(r.subject) || typeof r.subject.subject_id !== "string") return "row " + i + " has no subject";
        if (!("rank" in r) || typeof r.rank_status !== "string") return "row " + i + " lacks rank or rank_status";
      }
      return null;
    };

    return {
      mode: mode,
      get: get,
      latest: latest,
      rankings: accessor("/api/v1/rankings/{cohort}", ["cohort"], rankRows),
      rankingSnapshots: accessor("/api/v1/rankings/{cohort}/snapshots", ["cohort"], isArr),
      assets: accessor("/api/v1/assets", [], isArr),
      asset: accessor("/api/v1/assets/{id}", ["id"], isRec),
      capitalization: accessor("/api/v1/assets/{id}/capitalization", ["id"], isRec),
      capitalizationHistory: accessor("/api/v1/assets/{id}/capitalization/history", ["id"], null),
      corrections: accessor("/api/v1/assets/{id}/corrections", ["id"], isRec),
      correctionsLog: accessor("/api/v1/corrections", [], null),
      peers: accessor("/api/v1/assets/{id}/peers", ["id"], function (d) {
        return isObj(d) && Array.isArray(d.peers) && Array.isArray(d.others) && (d.status === "no_peer_group" || isObj(d.peer_group)) ? null : "no peer list in the body";
      }),
      compare: accessor("/api/v1/compare", [], function (d) {
        return isObj(d) && Array.isArray(d.subjects) && isObj(d.comparability) && typeof d.comparability.comparable === "boolean" && Array.isArray(d.comparability.checks) ? null : "no comparison verdict in the body";
      }),
      timeline: accessor("/api/v1/assets/{id}/timeline", ["id"], function (d) {
        return isObj(d) && Array.isArray(d.events) && isObj(d.coverage) && Array.isArray(d.coverage.gaps) ? null : "no event list in the body";
      }),
      coverage: accessor("/api/v1/coverage", [], null),
      resolve: accessor("/api/v1/resolve", [], null),
      excluded: accessor("/api/v1/excluded", [], isArr),
      entity: accessor("/api/v1/entities/{id}", ["id"], isRec),
      registryChanges: accessor("/api/v1/registry/changes", [], null),
      models: accessor("/api/v1/models", [], isArr),
      model: accessor("/api/v1/models/{id}", ["id"], isRec),
      modelTransitions: accessor("/api/v1/models/{id}/transitions", ["id"], isArr),
      modelChangelog: accessor("/api/v1/models/changelog", [], isArr),
      modelHistory: accessor("/api/v1/models/history", [], isRec),
      coverageHistory: accessor("/api/v1/coverage/history", [], isRec),
      revisions: accessor("/api/v1/revisions", [], isRec),
      // Pending routes: answer "unserved" until their owners ship them.
      rating: accessor("/api/v1/ratings/{snapshot_id}", ["snapshot_id"], null),
      methodologyChanges: accessor("/api/v1/methodology/changes", [], function (d) { return isObj(d) && Array.isArray(d.entries) ? null : "no entry list in the body"; }),
      licences: accessor("/api/v1/licences", [], null),
      dependencies: accessor("/api/v1/subjects/{type}/{id}/dependencies", ["type", "id"], isRec),
      sharedDependencies: accessor("/api/v1/dependencies/shared", [], isRec),
    };
  }

  // status + parsed body (undefined when not JSON) → answer.
  function interpret(httpStatus, body, headers, check) {
    var hdr = function (n) { return headers && headers.get ? headers.get(n) : null; };
    if (httpStatus >= 200 && httpStatus < 300) {
      var p = body === undefined ? "body is not JSON" : envelopeProblem(body);
      if (!p && typeof check === "function") p = check(body.data);
      if (p) return fail("schema", { httpStatus: httpStatus, message: p });
      return { ok: true, data: body.data, meta: body.meta, status: body.status, links: body.links, demo: false,
        httpStatus: httpStatus, etag: hdr("etag"), dataStatus: dataStatus(body.status) };
    }
    var code = body && isObj(body.data) && isObj(body.data.error) ? body.data.error.code : null;
    var msg = body && isObj(body.data) && isObj(body.data.error) ? String(body.data.error.message || "") : "";
    var kind = code && KIND_BY_CODE[code] ? KIND_BY_CODE[code]
      : httpStatus === 429 ? "rate_limited" : httpStatus >= 500 ? "unavailable" : "http";
    // A 404 without the API's own not_found body (a CDN page, a missing
    // route on an old deployment) is not evidence the subject is missing.
    if (httpStatus === 404 && code !== "not_found") kind = "http";
    var ra = hdr("retry-after");
    return fail(kind, { code: code, httpStatus: httpStatus, details: code ? body.data.error : null, message: msg || "HTTP " + httpStatus,
      retryAfter: ra && /^\d+$/.test(ra) ? Number(ra) : null });
  }

  root.DefiApi = {
    create: create, ROUTES: ROUTES.slice(), PENDING: Object.assign({}, PENDING),
    envelopeProblem: envelopeProblem, dataStatus: dataStatus, interpret: interpret,
  };
})(typeof window !== "undefined" ? window : globalThis);
