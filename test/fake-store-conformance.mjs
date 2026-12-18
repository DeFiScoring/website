/* Fake R2 stores against workerd's R2 (S07-N40, #196).
 *
 * Tests use two in-memory R2 fakes:
 *   test/lib/fake-r2.mjs   createFakeR2()  — evidence-store suite
 *   test/lib/replay.mjs    R2Bucket        — replay suite
 * (test/evidence-runtime.mjs keeps a third, private shim inside the suite.)
 *
 * This runs one fixed script of R2 operations against each fake and against
 * workerd's R2 (Miniflare, local, offline) and reports, per operation, where
 * a fake answers differently. Known divergences are pinned: the suite fails
 * if a fake starts or stops diverging, so the inventory in
 * docs/data-contracts/fake-store-inventory.md stays true. Nothing here
 * changes a fake; owners decide. Offline, synthetic data only.
 */
import path from "node:path";
import * as H from "../scripts/workerd-harness.mjs";
import { createFakeR2 } from "./lib/fake-r2.mjs";
import { R2Bucket as ReplayR2 } from "./lib/replay.mjs";
import { KV as ShimKV } from "./d1.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const dec = (b) => new TextDecoder().decode(b);
async function body(o) { return o ? dec(new Uint8Array(await o.arrayBuffer())) : null; }
const shape = (o) => (o === null || o === undefined ? null : { key: o.key, size: o.size });

// Each step returns a small JSON-able observation. Steps run in order on one
// bucket; later steps depend on earlier state, as a real caller would.
const SCRIPT = [
  ["put_new", "put a new key → an object with key and size", async (b) => shape(await b.put("k1", "one"))],
  ["get", "get it → the bytes", async (b) => body(await b.get("k1"))],
  ["head", "head it → key and size, no body", async (b) => shape(await b.head("k1"))],
  ["metadata", "customMetadata round-trips through head", async (b) => { await b.put("km", "m", { customMetadata: { a: "1" } }); return (await b.head("km"))?.customMetadata ?? null; }],
  ["overwrite", "plain put on an existing key overwrites", async (b) => { await b.put("k1", "two"); return body(await b.get("k1")); }],
  ["create_only_headers", "create-only with Headers If-None-Match: * (the adapter's form, #610) on an existing key → null, bytes kept",
    async (b) => ({ returned_null: (await b.put("k1", "three", { onlyIf: new Headers({ "If-None-Match": "*" }) })) === null, body: await body(await b.get("k1")) })],
  ["create_only_etag", "create-only with onlyIf {etagDoesNotMatch: \"*\"} on an existing key → null, bytes kept",
    async (b) => { await b.put("k3", "base"); return { returned_null: (await b.put("k3", "four", { onlyIf: { etagDoesNotMatch: "*" } })) === null, body: await body(await b.get("k3")) }; }],
  ["create_only_new", "create-only (Headers) on a new key → stored", async (b) => { const r = await b.put("k2", "new", { onlyIf: new Headers({ "If-None-Match": "*" }) }); return { returned: r !== null, body: await body(await b.get("k2")) }; }],
  ["bytes", "Uint8Array bytes are stored exactly (including 0x00 and 0xff)", async (b) => { await b.put("kb", new Uint8Array([0, 255, 10])); return [...new Uint8Array(await (await b.get("kb")).arrayBuffer())]; }],
  ["missing", "get and head of a missing key → null", async (b) => [await b.get("nope"), await b.head("nope")].map((x) => x === null)],
  ["delete", "delete removes the key", async (b) => { await b.delete("k2"); return (await b.head("k2")) === null; }],
  ["delete_missing", "delete of a missing key does not throw", async (b) => { try { await b.delete("never-there"); return "ok"; } catch (e) { return "threw"; } }],
];

// The KV shim (test/d1.mjs KV) is used by most suites. Same idea.
const KV_SCRIPT = [
  ["put_get", "put then get → the text", async (k) => { await k.put("a:1", "x"); return k.get("a:1"); }],
  ["get_json", "get(key, \"json\") parses", async (k) => { await k.put("a:j", JSON.stringify({ n: 1 })); return k.get("a:j", "json"); }],
  ["get_missing", "get of a missing key → null", async (k) => k.get("missing")],
  ["list_prefix", "list({ prefix }) returns only that prefix", async (k) => { await k.put("b:1", "y"); return (await k.list({ prefix: "a:" })).keys.map((x) => x.name).sort(); }],
  ["ttl_below_60", "put with expirationTtl 30 is refused (KV minimum is 60 s)", async (k) => { try { await k.put("t:1", "v", { expirationTtl: 30 }); return "accepted"; } catch { return "refused"; } }],
  ["ttl_ok", "put with expirationTtl 120 then get → the value", async (k) => { await k.put("t:2", "v", { expirationTtl: 120 }); return k.get("t:2"); }],
  ["metadata", "getWithMetadata returns value and metadata", async (k) => { await k.put("m:1", "v", { metadata: { s: "1" } }); const r = await k.getWithMetadata("m:1"); return { value: r.value, metadata: r.metadata }; }],
  ["delete", "delete then get → null", async (k) => { await k.delete("a:1"); return k.get("a:1"); }],
];

async function run(bucket, script = SCRIPT) {
  const out = [];
  for (const [id, name, fn] of script) {
    let v;
    try { v = await fn(bucket); } catch (e) { v = { threw: (e && e.message) || String(e) }; }
    out.push({ id, name, v: JSON.stringify(v) });
  }
  return out;
}

// Reference: workerd R2 through Miniflare, no persistence, no network.
const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
const mf = new Miniflare(convertV4MiniflareOptions({
  cf: false, name: "conformance", modules: true,
  script: "export default { fetch() { return new Response('conformance'); } };",
  compatibilityDate: H.readProdConfig().compatibility_date,
  r2Buckets: ["BUCKET"],
  kvNamespaces: ["KVNS"],
  outboundService: () => new Response("outbound disabled", { status: 503 }),
}));
let reference, kvReference;
try {
  await mf.ready;
  reference = await run(await mf.getR2Bucket("BUCKET"));
  kvReference = await run(await mf.getKVNamespace("KVNS"), KV_SCRIPT);
} finally {
  await mf.dispose();
}

// Divergences known today, by fake and step name. A change in either
// direction fails the suite.
const KNOWN = {
  // Ignores onlyIf entirely: every put overwrites. The evidence store never
  // relies on R2 for create-only (it counts puts per key instead).
  "fake-r2 (createFakeR2)": ["create_only_headers", "create_only_etag"],
  // Honours only the object form; the Headers form the adapter sends since
  // #610 overwrites.
  "replay R2Bucket": ["create_only_headers"],
};
const FAKES = { "fake-r2 (createFakeR2)": createFakeR2, "replay R2Bucket": () => new ReplayR2() };

check("reference: workerd R2 answered every step without throwing",
  reference.every((s) => !s.v.includes('"threw"')), reference.filter((s) => s.v.includes('"threw"')));
const ref = Object.fromEntries(reference.map((s) => [s.id, s.v]));
check("reference: workerd treats both create-only forms as create-only (null, bytes kept)",
  ref.create_only_headers === JSON.stringify({ returned_null: true, body: "two" }) && ref.create_only_etag === JSON.stringify({ returned_null: true, body: "base" }),
  { headers: ref.create_only_headers, etag: ref.create_only_etag });

const report = {};
for (const [label, make] of Object.entries(FAKES)) {
  const got = await run(make());
  const diverging = got.map((s) => (s.v === ref[s.id] ? null : { id: s.id, step: s.name, fake: s.v, workerd: ref[s.id] })).filter(Boolean);
  report[label] = diverging;
  const names = diverging.map((d) => d.id);
  check(`${label}: diverges from workerd on exactly ${KNOWN[label].join(", ")}`,
    JSON.stringify(names) === JSON.stringify(KNOWN[label]), diverging);
  check(`${label}: agrees with workerd on every other step (${SCRIPT.length - KNOWN[label].length})`,
    got.length - diverging.length === SCRIPT.length - KNOWN[label].length, { agreed: got.length - diverging.length });
}

{
  const kref = Object.fromEntries(kvReference.map((x) => [x.id, x.v]));
  check("reference: workerd KV refuses expirationTtl below 60 and keeps metadata",
    kref.ttl_below_60 === '"refused"' && kref.metadata === JSON.stringify({ value: "v", metadata: { s: "1" } }), kref);
  const got = await run(new ShimKV(), KV_SCRIPT);
  const diverging = got.map((x) => (x.v === kref[x.id] ? null : { id: x.id, step: x.name, fake: x.v, workerd: kref[x.id] })).filter(Boolean);
  report["KV shim (test/d1.mjs)"] = diverging;
  // No prefix filter, no TTL minimum check, no metadata API. (Expiry itself
  // is honoured since #82; test/shim-semantics.mjs pins it.)
  const KNOWN_KV = ["list_prefix", "ttl_below_60", "metadata"];
  check(`KV shim (test/d1.mjs): diverges from workerd on exactly ${KNOWN_KV.join(", ")}`,
    JSON.stringify(diverging.map((d) => d.id)) === JSON.stringify(KNOWN_KV), diverging);
  check(`KV shim (test/d1.mjs): agrees with workerd on every other step (${KV_SCRIPT.length - KNOWN_KV.length})`,
    got.length - diverging.length === KV_SCRIPT.length - KNOWN_KV.length, { agreed: got.length - diverging.length });
}

if (process.argv.includes("--json")) console.log(JSON.stringify({ reference, kv_reference: kvReference, divergences: report }, null, 2));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} fake-store-conformance checks passed`);
if (failed.length) process.exit(1);
