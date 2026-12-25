// Reproducible local samples for the #247 adapter. These drive the real
// GET /api/protocols handler (worker/handlers/protocols.js) offline:
//   - global fetch is stubbed: no network and no third-party calls. The
//     stubbed upstream answers with invented TVL figures, or fails for
//     chosen slugs;
//   - the KV store is an in-memory Map passed as env.CACHE;
//   - the clock is fixed per request.
// The scenarios cover a cold fetch, a warm cache, an aged cache, partial
// upstream failure, a legacy cache payload without fetched_at, and an
// unknown slug (404). Every value is invented. The real handler and the
// real catalog are used unchanged.
import { handleProtocols } from "../../../worker/handlers/protocols.js";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const RealDate = Date;

function withClock(ms, fn) {
  class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [ms])); }
    static now() { return ms; }
  }
  globalThis.Date = FakeDate;
  return Promise.resolve().then(fn).finally(() => { globalThis.Date = RealDate; });
}

// The upstream list (metadata) names no catalog protocol here; /tvl/{slug} answers one number.
const isList = (url) => String(url).endsWith("/protocols");

function stubFetch({ failing = new Set() } = {}) {
  const calls = [];
  const f = async (url) => {
    calls.push(String(url));
    const slug = decodeURIComponent(String(url).split("/").pop());
    if (failing.has(slug) || failing.has("*")) return new Response("upstream error", { status: 502 });
    return Response.json(isList(url) ? [] : 1000 + slug.length);
  };
  f.calls = calls;
  return f;
}

/** In-memory KV. With `ttl: true`, expirationTtl is honoured against the (fixed) clock. */
function kv(initial = {}, { ttl = false } = {}) {
  const m = new Map(Object.entries(initial).map(([k, v]) => [k, { v: JSON.stringify(v), exp: Infinity }]));
  return {
    get: async (k) => { const e = m.get(k); if (!e) return null; if (ttl && e.exp <= Date.now()) { m.delete(k); return null; } return e.v; },
    put: async (k, v, o = {}) => { m.set(k, { v, exp: ttl && o.expirationTtl ? Date.now() + o.expirationTtl * 1000 : Infinity }); },
  };
}

async function call(env, path, ms, id) {
  const realFetch = globalThis.fetch;
  return withClock(ms, async () => {
    const res = await handleProtocols(new Request("https://fixture.invalid" + path), env);
    const text = await res.text();
    let body = null; try { body = JSON.parse(text); } catch { /* unparseable stays null */ }
    return { request_id: id, endpoint: "/api/protocols", http_status: res.status, body, received_at: new RealDate(ms).toISOString() };
  }).finally(() => { globalThis.fetch = realFetch; });
}

/** Returns { samples, upstream_calls } in a fixed order. */
export async function collectSamples() {
  const samples = [];
  const realFetch = globalThis.fetch;
  const upstream = [];
  try {
    // 1–3: cold fetch, then the same cache 10 minutes and 3 hours later (the
    // KV TTL is not simulated, so the aged read shows what a stale cache serves).
    const env1 = { CACHE: kv() };
    globalThis.fetch = stubFetch(); upstream.push(globalThis.fetch.calls);
    samples.push(await call(env1, "/api/protocols", T0, "s1-cold"));
    globalThis.fetch = stubFetch(); upstream.push(globalThis.fetch.calls);
    samples.push(await call(env1, "/api/protocols", T0 + 10 * 60e3, "s2-warm"));
    globalThis.fetch = stubFetch(); upstream.push(globalThis.fetch.calls);
    samples.push(await call(env1, "/api/protocols", T0 + 3 * 3600e3, "s3-aged"));
    // 4: two upstream lookups fail during a cold fetch.
    const env2 = { CACHE: kv() };
    globalThis.fetch = stubFetch({ failing: new Set(["aave-v3", "uniswap"]) }); upstream.push(globalThis.fetch.calls);
    samples.push(await call(env2, "/api/protocols", T0 + 3600e3, "s4-partial"));
    // 5: a legacy cache payload written before fetched_at existed (a bare array).
    const env3 = { CACHE: kv({ "catalog:enriched:v1": [{ slug: "fixture", name: "Fixture", defillama: { tvlUsd: 1 } }] }) };
    globalThis.fetch = stubFetch(); upstream.push(globalThis.fetch.calls);
    samples.push(await call(env3, "/api/protocols", T0 + 2 * 3600e3, "s5-legacy"));
    // 6: an unknown slug.
    globalThis.fetch = stubFetch(); upstream.push(globalThis.fetch.calls);
    samples.push(await call({ CACHE: kv() }, "/api/protocols?slug=no-such-protocol", T0 + 4 * 3600e3, "s6-404"));
  } finally {
    globalThis.fetch = realFetch;
  }
  return { samples, upstream_calls: upstream.map((c) => c.length) };
}

/**
 * A longer reproducible series: one catalog request every `every_min`
 * minutes for `hours` hours against one KV with TTL honoured, so the
 * handler's own cache cycle sets the age of what it serves. A seeded share
 * of upstream lookups fail. Seeded: the same arguments give the same samples.
 */
export async function collectSeries({ hours = 48, every_min = 15, seed = 254, fail_share = 0.02 } = {}) {
  let a = seed >>> 0;
  const rand = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const env = { CACHE: kv({}, { ttl: true }) };
  const realFetch = globalThis.fetch;
  const samples = [];
  let upstream = 0;
  try {
    for (let i = 0, ms = T0; ms < T0 + hours * 3600e3; i++, ms += every_min * 60e3) {
      const f = async (url) => {
        upstream++;
        if (isList(url)) return Response.json([]);
        if (rand() < fail_share) return new Response("upstream error", { status: 502 });
        const slug = decodeURIComponent(String(url).split("/").pop());
        return Response.json(1000 + slug.length);
      };
      globalThis.fetch = f;
      samples.push(await call(env, "/api/protocols", ms, `series-${String(i).padStart(4, "0")}`));
    }
  } finally { globalThis.fetch = realFetch; }
  return { samples, upstream_calls: upstream, window: { from: new RealDate(T0).toISOString(), to: new RealDate(T0 + hours * 3600e3).toISOString() } };
}
