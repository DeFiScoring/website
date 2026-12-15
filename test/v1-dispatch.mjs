/* /api/v1 dispatcher contract (#157/#158/#166/#167): every route has exactly
 * one owning handler, unknown /api/v1 paths are typed 404s, non-/api/v1 paths
 * fall through, reads are public and never write, and submissions fail closed
 * without a limiter. Standalone: `node test/v1-dispatch.mjs`. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { handleV1, V1_ROUTES } from "../worker/handlers/v1/index.js";
import { handleV1Corrections } from "../worker/handlers/v1/corrections.js";
import { handleV1Rankings } from "../worker/handlers/v1/rankings.js";
import { handleV1Coverage } from "../worker/handlers/v1/coverage.js";
import { handleV1Directory } from "../worker/handlers/v1/assets.js";
import { mintId } from "../worker/lib/ids.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const db = new D1(path.join(root, "migrations"));
const A = mintId("asset"), E = mintId("entity");
const fill = (p) => p.replace("{id}", A).replace("{cohort}", "fungible").replace("/entities/" + A, "/entities/" + E);
const HANDLERS = { handleV1Corrections, handleV1Rankings, handleV1Coverage, handleV1Directory };
const KV = { get: async () => null, put: async () => {} };

// Write guard: a read must not issue any INSERT/UPDATE/DELETE.
let writes = 0;
const guarded = { prepare(sql) { if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) writes++; return db.prepare(sql); }, batch: (s) => db.batch(s) };

for (const r of V1_ROUTES) {
  const url = "https://x.test" + fill(r.path) + (r.path === "/api/v1/coverage" ? "?cohort=fungible" : r.path === "/api/v1/resolve" ? "?ticker=ZZZ" : "");
  const owners = [];
  for (const [name, h] of Object.entries(HANDLERS)) {
    const res = await h(new Request(url, { method: r.method, body: r.method === "POST" ? "{}" : undefined }), { HEALTH_DB: db, DEFI_CACHE: KV }, { now: () => Date.now(), rateLimit: async () => null });
    if (res) owners.push(name);
  }
  if (owners.length > 1) console.log("SHADOWED", r.method, r.path, owners.join(","));
  check(`${r.method} ${r.path}: owned by exactly one handler, ${r.handler}`, owners.length === 1 && owners[0] === r.handler, owners);
  let routed = null;
  writes = 0;
  const res = await handleV1(new Request(url, { method: r.method, body: r.method === "POST" ? "{}" : undefined }), { HEALTH_DB: guarded, DEFI_CACHE: KV }, { rateLimit: async () => null, onRoute: (n) => { routed = n; } });
  check(`${r.method} ${r.path}: dispatcher routes to ${r.handler}, JSON`, routed === r.handler && /application\/json/.test(res.headers.get("content-type")), { routed, status: res.status });
  if (r.method === "GET") check(`GET ${r.path}: no writes, no cookies read`, writes === 0 && !res.headers.get("set-cookie"));
}
{
  const nf = await handleV1(new Request("https://x.test/api/v1/nothing"), { HEALTH_DB: db }, {});
  const b = JSON.parse(await nf.text());
  check("unknown /api/v1 path: typed 404 JSON", nf.status === 404 && b.data.error.code === "not_found");
  check("non-/api/v1 path falls through (null)", (await handleV1(new Request("https://x.test/api/protocols"), { HEALTH_DB: db }, {})) === null);
  const body = JSON.stringify({ subject: { subject_type: "asset", subject_id: A }, field: "ticker", claimed_value: "X", evidence_links: ["https://example.test/e"], reporter_kind: "anonymous" });
  const noKv = await handleV1(new Request("https://x.test/api/v1/corrections", { method: "POST", body }), { HEALTH_DB: db }, { rateLimit: async () => null });
  check("POST without the KV the limiter needs: 503, not recorded (fails closed)", noKv.status === 503, noKv.status);
  const noLim = await handleV1(new Request("https://x.test/api/v1/corrections", { method: "POST", body }), { HEALTH_DB: db, DEFI_CACHE: KV }, {});
  check("POST without a limiter: 503", noLim.status === 503);
  const lim = await handleV1(new Request("https://x.test/api/v1/corrections", { method: "POST", body }), { HEALTH_DB: db, DEFI_CACHE: KV }, { rateLimit: async () => new Response("x", { status: 429 }) });
  check("POST over the limit: 429", lim.status === 429);
  const del = await handleV1(new Request("https://x.test/api/v1/assets", { method: "DELETE" }), { HEALTH_DB: db }, {});
  check("non-GET on a read route: 405", del.status === 405);

  // ---- Read rate limit (#166): the router's per-IP limiter, typed v1 refusal ----
  const get = (u = "https://x.test/api/v1/assets") => new Request(u, { headers: { "CF-Connecting-IP": "203.0.113.7" } });
  const fixed = () => Date.parse("2026-12-15T00:00:00Z");
  const plain = await handleV1(get(), { HEALTH_DB: db }, { now: fixed });
  const seen = [];
  const pass = await handleV1(get(), { HEALTH_DB: db }, { now: fixed, readRateLimit: async (r) => { seen.push(r.method); return null; } });
  check("read limiter consulted for GET, and passing it changes nothing", seen.join() === "GET" && pass.status === plain.status &&
    (await pass.text()) === (await plain.text()));
  const over = await handleV1(get("https://x.test/api/v1/rankings/fungible?limit=5"), { HEALTH_DB: db },
    { now: () => Date.parse("2026-12-15T00:00:00Z"), readRateLimit: async () => new Response("{}", { status: 429, headers: { "Retry-After": "60" } }) });
  const ob = await over.json();
  check("over the read limit: typed v1 error rate_limited, 429", over.status === 429 && ob.status === "error" && ob.data.error.code === "rate_limited" &&
    ob.meta && typeof ob.meta.schema_version === "string" && ob.links.self === "/api/v1/rankings/fungible?limit=5", ob);
  check("over the read limit: no-store, Retry-After kept, JSON", over.headers.get("cache-control") === "no-store" && over.headers.get("retry-after") === "60" &&
    over.headers.get("content-type").startsWith("application/json"));
  const head = await handleV1(new Request("https://x.test/api/v1/assets", { method: "HEAD" }), { HEALTH_DB: db }, { readRateLimit: async () => new Response("", { status: 429 }) });
  check("HEAD counts as a read", head.status === 429 && head.headers.get("retry-after") === null);
  const thrown = await handleV1(get(), { HEALTH_DB: db }, { readRateLimit: async () => { throw new Error("KV down"); } });
  check("read limiter failure fails open (the read is served)", thrown.status === plain.status);
  const non429 = await handleV1(get(), { HEALTH_DB: db }, { readRateLimit: async () => new Response("", { status: 500 }) });
  check("only a 429 from the limiter refuses", non429.status === plain.status);
  let postSeen = 0;
  const post = await handleV1(new Request("https://x.test/api/v1/corrections", { method: "POST", body }), { HEALTH_DB: db, DEFI_CACHE: KV },
    { rateLimit: async () => null, readRateLimit: async () => { postSeen++; return new Response("", { status: 429 }); } });
  check("POST is not counted by the read limiter (corrections keep their own)", postSeen === 0 && post.status !== 429, post.status);
}
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} v1-dispatch checks passed`);
process.exit(failed.length ? 1 : 0);
