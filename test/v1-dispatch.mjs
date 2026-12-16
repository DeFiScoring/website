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
import { handleSnapshots } from "../worker/handlers/snapshots.js";
import { mintId } from "../worker/lib/ids.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const db = new D1(path.join(root, "migrations"));
const A = mintId("asset"), E = mintId("entity");
// Snapshot paths (#179) take a 64-hex snapshot id; the rest take registry ids.
const SNAP_ID = "0".repeat(64);
const fill = (p) => p.startsWith("/api/v1/snapshots/")
  ? p.replace("{id}", SNAP_ID).replace("{subject_type}", "asset").replace("{subject_id}", A)
  : p.replace("{id}", A).replace("{cohort}", "fungible").replace("/entities/" + A, "/entities/" + E);
const HANDLERS = { handleV1Corrections, handleV1Rankings, handleV1Coverage, handleV1Directory, handleSnapshots };
const KV = { get: async () => null, put: async () => {} };

// Write guard: a read must not issue any INSERT/UPDATE/DELETE.
let writes = 0;
const guarded = { prepare(sql) { if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) writes++; return db.prepare(sql); }, batch: (s) => db.batch(s) };

for (const r of V1_ROUTES) {
  const url = "https://x.test" + fill(r.path) + (r.path === "/api/v1/coverage" || r.path === "/api/v1/snapshots/latest" ? "?cohort=fungible" : r.path === "/api/v1/resolve" ? "?ticker=ZZZ" : "");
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
}
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} v1-dispatch checks passed`);
process.exit(failed.length ? 1 : 0);
