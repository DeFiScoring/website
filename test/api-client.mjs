/* Shared browser API client (#538): assets/js/api-client.js.
 *
 * Contract parity with the served API, not with a hand-written mock:
 *   - the client's GET routes equal the GET routes of worker/handlers/v1
 *     V1_ROUTES, and no PENDING route is served (when one ships, this fails
 *     until it moves from PENDING to ROUTES);
 *   - every pinned handler payload in test/fixtures/v1-payloads/ (generated
 *     by test/v1-payloads.mjs through handleV1) passes the envelope check,
 *     and each error payload maps to the typed kind its HTTP status means;
 *   - timeout, caller abort, cancel-previous, network failure, HTML error
 *     pages, schema drift, unserved routes and explicit fixture mode.
 *
 *   node test/api-client.mjs
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { V1_ROUTES } from "../worker/handlers/v1/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}

const ctx = { URLSearchParams, AbortController, setTimeout, clearTimeout, Promise, JSON, Object, Array, String, Number, Math, Error };
ctx.globalThis = ctx;
vm.runInNewContext(fs.readFileSync(path.join(root, "assets/js/api-client.js"), "utf8"), ctx, { filename: "api-client.js" });
const Api = ctx.DefiApi;

// ---- Route parity -----------------------------------------------------------
const served = [...new Set(V1_ROUTES.filter((r) => r.method === "GET").map((r) => r.path))].sort();
check("client ROUTES equal the served GET routes of V1_ROUTES", JSON.stringify([...Api.ROUTES].sort()) === JSON.stringify(served),
  { client: [...Api.ROUTES].sort(), served });
const pendingServed = Object.keys(Api.PENDING).filter((p) => served.includes(p));
check("no PENDING route is already served", pendingServed.length === 0, pendingServed);

// ---- Pinned handler payloads ----------------------------------------------
const dir = path.join(root, "test/fixtures/v1-payloads");
const pinned = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => ({ f, ...JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) }));
check("pinned payloads present", pinned.length >= 20, pinned.length);
const hdrs = (h) => ({ get: (n) => (h || {})[n.toLowerCase()] ?? null });
// Snapshot reads (#179) are routed but keep their own body shape until S03
// rules on the envelope: the client must not read them as envelope payloads.
// Their errors are plain HTTP errors (no typed code), and a 2xx snapshot body
// is a schema error, never silently accepted.
const ownShape = pinned.filter((p) => p.handler === "handleSnapshots");
check(`snapshot payloads (${ownShape.length}) fail closed in the client: HTTP error, no typed code`,
  ownShape.length === 5 && ownShape.every((p) => { const a = Api.interpret(p.status, p.body, hdrs(p.headers)); return !a.ok && a.error.kind === "http" && a.error.code === null && a.error.httpStatus === p.status; }),
  ownShape.map((p) => [p.f, Api.interpret(p.status, p.body, hdrs(p.headers)).error]));
{
  const a = Api.interpret(200, { snapshot: { snapshot_id: "0".repeat(64), as_of: "2026-12-01T00:00:00Z" }, items: [] }, hdrs({}));
  check("a 2xx snapshot body (own shape) is a schema error in the client, not accepted", !a.ok && a.error.kind === "schema", a);
}
for (const p of pinned) {
  if (p.request.method !== "GET" || p.handler === "handleSnapshots") continue;
  const a = Api.interpret(p.status, p.body, hdrs(p.headers));
  if (p.status >= 200 && p.status < 300) {
    check(`${p.f}: 2xx envelope accepted`, a.ok && a.status === p.body.status && a.etag === (p.headers.etag ?? null), a.error || a);
  } else {
    const code = p.body?.data?.error?.code;
    const want = code === "not_found" ? "not_found" : p.status >= 500 ? "unavailable" : p.status === 400 ? "invalid" : "http";
    check(`${p.f}: ${p.status} ${code} → ${want}`, !a.ok && a.error.kind === want && a.error.code === code, a.error);
  }
}

// ---- A served route through a live client with a stub fetch ----------------
function stubFetch(map) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    const h = map(url, init);
    if (h instanceof Error) throw h;
    if (h && h.hang) {
      return new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("The operation was aborted"))));
    }
    return { status: h.status, headers: hdrs(h.headers), text: async () => (typeof h.body === "string" ? h.body : JSON.stringify(h.body)) };
  };
  f.calls = calls;
  return f;
}
const rk = pinned.find((p) => p.f === "rankings.json");
{
  const f = stubFetch(() => ({ status: 200, body: rk.body, headers: rk.headers }));
  const api = Api.create({ mode: "live", base: "https://example.test/", fetch: f });
  const r = await api.rankings("fungible", { limit: 2, include: ["withheld", "excluded"] });
  check("rankings: ok with rows and meta", r.ok && Array.isArray(r.data) && r.meta.schema_version.startsWith("1."), r);
  check("rankings: url built from template and sorted query", f.calls[0].url === "https://example.test/api/v1/rankings/fungible?include=withheld%2Cexcluded&limit=2", f.calls[0].url);
  check("rankings: credentials omitted, JSON accepted", f.calls[0].init.credentials === "omit" && f.calls[0].init.headers.Accept === "application/json");
  check("rankings: demo false in live mode", r.demo === false);
  check("rankings: dataStatus maps response status", r.dataStatus === Api.dataStatus(rk.body.status));
  const enc = await api.asset("ast_a/b?c");
  check("path segments are encoded", f.calls[1].url.endsWith("/api/v1/assets/ast_a%2Fb%3Fc"), f.calls[1].url);
}

// ---- Error and transport mapping ---------------------------------------------
async function one(map, call = (api) => api.rankings("fungible"), opts = {}) {
  const api = Api.create({ mode: "live", fetch: stubFetch(map), ...opts });
  return call(api);
}
const errBody = (code, message = "x") => ({ data: { error: { code, message } }, meta: { schema_version: "1.0.0-beta", as_of: null, generated_at: "2026-12-14T00:00:00.000Z" }, status: "error", links: { self: "/" } });
{
  let r = await one(() => ({ status: 404, body: "<html>Not Found</html>" }));
  check("404 HTML page → http, not not_found", !r.ok && r.error.kind === "http", r.error);
  r = await one(() => ({ status: 404, body: errBody("not_found") }));
  check("404 API not_found → not_found", !r.ok && r.error.kind === "not_found");
  r = await one(() => ({ status: 429, body: errBody("rate_limited"), headers: { "retry-after": "30" } }));
  check("429 → rate_limited, retryAfter 30, retryable", r.error.kind === "rate_limited" && r.error.retryAfter === 30 && r.error.retryable);
  r = await one(() => ({ status: 502, body: "bad gateway" }));
  check("502 non-JSON → unavailable, retryable", r.error.kind === "unavailable" && r.error.retryable);
  r = await one(() => ({ status: 400, body: errBody("invalid_as_of") }));
  check("400 invalid_as_of → invalid, not retryable", r.error.kind === "invalid" && !r.error.retryable && r.error.code === "invalid_as_of");
  r = await one(() => ({ status: 200, body: "<!doctype html><title>site</title>" }));
  check("200 HTML → schema (never rendered as data)", r.error.kind === "schema", r.error);
  r = await one(() => ({ status: 200, body: { ...rk.body, meta: { ...rk.body.meta, schema_version: "2.0.0" } } }));
  check("unknown schema major → schema", r.error.kind === "schema" && /schema_version/.test(r.error.message));
  r = await one(() => ({ status: 200, body: { ...rk.body, status: "great" } }));
  check("unknown response status → schema", r.error.kind === "schema");
  r = await one(() => ({ status: 200, body: { ...rk.body, data: [{ rank: 1 }] } }));
  check("rankings row without subject → schema", r.error.kind === "schema" && /subject/.test(r.error.message));
  r = await one(() => new TypeError("Failed to fetch"));
  check("fetch rejection → network, retryable", r.error.kind === "network" && r.error.retryable);
  r = await one(() => ({ hang: true }), (api) => api.rankings("fungible", {}, { timeoutMs: 30 }));
  check("no answer within timeout → timeout", r.error.kind === "timeout", r.error);
  const ctl = new AbortController();
  const p = one(() => ({ hang: true }), (api) => api.rankings("fungible", {}, { signal: ctl.signal }));
  ctl.abort();
  r = await p;
  check("caller abort → aborted", r.error.kind === "aborted", r.error);
}

// A signal-deaf transport or body reader must not delay the client result
// until it eventually returns; nor may it surface a 200 after the deadline.
{
  const watchdog = async (p) => {
    let timer;
    try { return await Promise.race([p, new Promise((r) => { timer = setTimeout(() => r(null), 400); })]); }
    finally { clearTimeout(timer); }
  };
  const response = { status: 200, headers: hdrs({}), text: async () => JSON.stringify(rk.body) };
  for (const stage of ["fetch", "body"]) {
    for (const kind of ["timeout", "aborted"]) {
      let reached, release;
      const entered = new Promise((r) => { reached = r; });
      const blocked = new Promise((r) => { release = r; });
      const ctl = new AbortController();
      const fetch = async () => {
        if (stage === "fetch") { reached(); return blocked; }
        return { ...response, text: async () => { reached(); return blocked; } };
      };
      const api = Api.create({ mode: "live", fetch });
      const answer = api.rankings("fungible", {}, { signal: ctl.signal, timeoutMs: kind === "timeout" ? 20 : 5000 });
      await entered;
      if (kind === "aborted") ctl.abort();
      const first = await watchdog(answer);
      release(stage === "fetch" ? response : JSON.stringify(rk.body));
      const final = await answer;
      check(`signal-deaf ${stage}: ${kind} settles before release and stays typed`,
        first && !first.ok && first.error.kind === kind && final === first, { first, final });
    }
  }
  const ctl = new AbortController();
  ctl.abort();
  let calls = 0;
  const api = Api.create({ mode: "live", fetch: async () => { calls++; return response; } });
  const pre = await api.rankings("fungible", {}, { signal: ctl.signal });
  check("pre-aborted request returns aborted without transport", !pre.ok && pre.error.kind === "aborted" && calls === 0);
}

// ---- Cancel-previous ------------------------------------------------------------
{
  let n = 0;
  const f = stubFetch(() => (++n === 1 ? { hang: true } : { status: 200, body: rk.body }));
  const api = Api.create({ mode: "live", fetch: f });
  const first = api.latest("index", (signal) => api.rankings("fungible", { q: "u" }, { signal }));
  const second = api.latest("index", (signal) => api.rankings("fungible", { q: "us" }, { signal }));
  const [a, b] = await Promise.all([first, second]);
  check("latest(): older request aborted, newer answered", !a.ok && a.error.kind === "aborted" && b.ok, { a: a.error, b: b.ok });
}
// Item 38: an older answer that completes after it was replaced is never surfaced.
{
  const later = (ms, v) => () => new Promise((r) => setTimeout(() => r(v), ms));
  const api = Api.create({ mode: "fixture", fixtures: {
    "/api/v1/rankings/fungible?q=u": later(40, { status: 200, body: rk.body }),
    "/api/v1/rankings/fungible?q=us": later(5, { status: 200, body: rk.body }),
  } });
  const order = [];
  const first = api.latest("index", (signal) => api.rankings("fungible", { q: "u" }, { signal })).then((r) => (order.push("older"), r));
  const second = api.latest("index", (signal) => api.rankings("fungible", { q: "us" }, { signal })).then((r) => (order.push("newer"), r));
  const [a, b] = await Promise.all([first, second]);
  check("latest() in fixture mode: the older answer arrives last and reads aborted, not a stale success",
    order.join() === "newer,older" && !a.ok && a.error.kind === "aborted" && b.ok, { order, a: a.error, b: b.ok });
  // A fetch that ignores the abort signal and answers late (live mode).
  let n = 0;
  const deaf = async () => { const me = ++n; await new Promise((r) => setTimeout(r, me === 1 ? 40 : 5)); return { status: 200, headers: hdrs({}), text: async () => JSON.stringify(rk.body) }; };
  const live = Api.create({ mode: "live", fetch: deaf });
  const [c, d] = await Promise.all([
    live.latest("index", (signal) => live.rankings("fungible", { q: "u" }, { signal })),
    live.latest("index", (signal) => live.rankings("fungible", { q: "us" }, { signal })),
  ]);
  check("latest() in live mode: a fetch that ignores the signal still yields aborted for the replaced call", !c.ok && c.error.kind === "aborted" && d.ok, { c: c.error, d: d.ok });
}

// ---- Pending routes ---------------------------------------------------------------
{
  const f = stubFetch(() => ({ status: 200, body: rk.body }));
  const api = Api.create({ mode: "live", fetch: f });
  const kinds = [
    await api.timeline("ast_x"), await api.peers("ast_x"), await api.compare({ ids: ["a", "b"] }),
    await api.rating("snp_x"), await api.methodologyChanges(), await api.licences(),
  ].map((r) => r.error && r.error.kind);
  check("pending routes → unserved without a request", kinds.every((k) => k === "unserved") && f.calls.length === 0, { kinds, calls: f.calls.length });
  let threw = false;
  try { await api.get("/api/v1/secret", {}, {}); } catch { threw = true; }
  check("unknown route template throws at the call site", threw);
}

// ---- Fixture mode is explicit --------------------------------------------------------
{
  let threw = false;
  try { Api.create({}); } catch { threw = true; }
  check("create() without a mode throws (no implicit fixture or live)", threw);
  const api = Api.create({ mode: "fixture", fixtures: { "/api/v1/rankings/fungible": { status: 200, body: rk.body } } });
  const r = await api.rankings("fungible");
  check("fixture answer ok and marked demo", r.ok && r.demo === true);
  const m = await api.rankings("nft");
  check("missing fixture → no_fixture, demo, no fallback", !m.ok && m.error.kind === "no_fixture" && m.demo === true);
  const bad = Api.create({ mode: "fixture", fixtures: { "/api/v1/rankings/fungible": { status: 200, body: { rows: [] } } } });
  check("fixtures are schema-checked too", (await bad.rankings("fungible")).error.kind === "schema");
  const rejected = Api.create({ mode: "fixture", fixtures: {
    "/api/v1/rankings/fungible": async () => { throw new Error("fixture load failed"); },
  } });
  const failure = await rejected.rankings("fungible");
  check("fixture resolver rejection is typed and demo, never thrown", !failure.ok && failure.error.kind === "no_fixture" && failure.demo === true);
  const pending = await api.timeline("ast_x");
  check("pending fixture route remains unserved and labelled demo", !pending.ok && pending.error.kind === "unserved" && pending.demo === true);
  const older = api.latest("fixture", async () => {
    await new Promise((r) => setTimeout(r, 20));
    return api.rankings("fungible");
  });
  const newer = api.latest("fixture", () => api.rankings("fungible"));
  const [a, b] = await Promise.all([older, newer]);
  check("replaced fixture result is aborted and stays demo", !a.ok && a.error.kind === "aborted" && a.demo && b.ok && b.demo);
}

// ---- dataStatus vocabulary --------------------------------------------------------------
check("dataStatus: populated → null, empty/none-yet → empty, stale/partial pass, error → error",
  Api.dataStatus("populated") === null && Api.dataStatus("none-yet") === "empty" && Api.dataStatus("empty") === "empty" &&
  Api.dataStatus("stale") === "stale" && Api.dataStatus("partial") === "partial" && Api.dataStatus("error") === "error");

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
