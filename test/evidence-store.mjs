/* Immutable evidence store (#196), on the D1 shim and the R2 shim from
 * test/lib/replay.mjs. The issue's fixtures:
 *   - identical bytes written twice;
 *   - bytes differing by one character;
 *   - a request whose URL, headers and body echo contain a fake key;
 *   - a simulated write failure;
 *   - a read where the stored bytes were altered in the shim;
 *   - a lifecycle deletion.
 * Plus: no update path, wallet-scoped responses refused, no bucket means
 * unavailable, and the wrangler configuration guard for preview buckets.
 * Synthetic data only.
 */
import fs from "node:fs";
import { D1 } from "./d1.mjs";
import { R2Bucket } from "./lib/replay.mjs";
import * as store from "../worker/lib/evidence-store.js";

const { putEvidence, storeObservationEvidence, getEvidence, evidenceReference, expireEvidence, CLASSES } = store;
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const envOf = () => ({ HEALTH_DB: new D1("./migrations"), EVIDENCE_BUCKET: new R2Bucket() });
const rows = async (env) => (await env.HEALTH_DB.prepare("SELECT * FROM evidence_objects ORDER BY ingested_at, sha256").all()).results;
const ENV_ENVELOPE = { evidence_type: "market_feed", sub_kind: "spot_price", source_id: "src_synthetic", licence_id: "lic_synthetic", observed_at: 1_800_000_000_000 };
const REQ = { method: "GET", url: "https://api.example.invalid/v1/price?ids=alpha&vs=usd", status: 200 };

/* ---------- identical bytes twice; one character different ---------- */
{
  const env = envOf();
  const a = await putEvidence(env, { body: '{"alpha":{"usd":1.01}}', request: REQ, envelope: ENV_ENVELOPE });
  const b = await putEvidence(env, { body: '{"alpha":{"usd":1.01}}', request: REQ, envelope: ENV_ENVELOPE });
  check("identical bytes twice: one object, one manifest row, the second is a no-op", a.status === "stored" && b.status === "duplicate" && a.key === b.key && env.EVIDENCE_BUCKET.objects.size === 1 && (await rows(env)).length === 1, { a, b });
  const c = await putEvidence(env, { body: '{"alpha":{"usd":1.02}}', request: REQ, envelope: ENV_ENVELOPE });
  check("bytes differing by one character: two objects and two rows", c.status === "stored" && env.EVIDENCE_BUCKET.objects.size === 2 && (await rows(env)).length === 2);
  check("keys are content-addressed under the class prefix", /^evidence\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(a.key) && a.key.endsWith(a.sha256));
  const r = (await rows(env))[0];
  check("the manifest row carries the envelope fields and a request identity", r.evidence_type === "market_feed" && r.source_id === "src_synthetic" && r.request_locator === "GET api.example.invalid/v1/price?ids=alpha&vs=usd" && /^[0-9a-f]{64}$/.test(r.param_hash) && r.response_status === 200, r);
  check("all three prefixes exist", JSON.stringify(Object.values(CLASSES)) === JSON.stringify(["evidence/", "artifacts/", "replay/"]));
}

/* ---------- no update path ---------- */
{
  const src = fs.readFileSync("worker/lib/evidence-store.js", "utf8");
  const exportsList = Object.keys(store);
  check("the module exports no update or overwrite function", !exportsList.some((n) => /update|overwrite|replace|mutate|set/i.test(n)), exportsList);
  check("every bucket put is conditional create-only", (src.match(/\.put\(/g) || []).length === 1 && /onlyIf: \{ etagDoesNotMatch: "\*" \}/.test(src));
  check("the only UPDATE on the manifest is the lifecycle tombstone", (src.match(/UPDATE evidence_objects/g) || []).length === 1 && /SET status = 'expired'/.test(src));
  const env = envOf();
  const a = await putEvidence(env, { cls: "artifacts", body: "model v1" });
  await env.EVIDENCE_BUCKET.put(a.key, "model v1 changed", { onlyIf: { etagDoesNotMatch: "*" } });
  check("the bucket refuses a second write to an existing key", (await getEvidence(env, a.sha256)).status === "ok");
}

/* ---------- fake key in URL, headers and body ---------- */
{
  const env = envOf();
  const FAKE = "FAKEKEY-0123456789abcdef";
  const r = await putEvidence(env, {
    body: `{"echo":"https://api.example.invalid/v1/price?ids=alpha&apikey=${FAKE}","authorization":"${FAKE}"}`,
    request: { method: "GET", url: `https://api.example.invalid/v1/price?ids=alpha&apikey=${FAKE}`, headers: { "x-api-key": FAKE }, status: 200 },
    secrets: [FAKE], envelope: ENV_ENVELOPE,
  });
  const obj = await (await env.EVIDENCE_BUCKET.get(r.key)).text();
  const row = JSON.stringify(await rows(env));
  check("the fake key appears in neither the object, its key, nor the manifest row", r.status === "stored" && !obj.includes(FAKE) && !r.key.includes(FAKE) && !row.includes(FAKE), { obj, row });
  const leak = await putEvidence(env, { body: '{"note":"Bearer abc.def.ghi"}', envelope: ENV_ENVELOPE });
  check("a body still credential-shaped after redaction is rejected", leak.status === "rejected" && leak.reason === "credential_after_redaction", leak);
  const wallet = await putEvidence(env, { body: "{}", walletScoped: true });
  check("a wallet-scoped response is not stored in M1", wallet.status === "rejected" && wallet.reason === "wallet_scoped_not_stored_in_m1");
}

/* ---------- write failure → unavailable ---------- */
{
  const env = envOf();
  env.EVIDENCE_BUCKET.put = async () => { throw new Error("synthetic R2 outage"); };
  const obs = { subject_id: "coingecko:alpha", quantity: "spot_price_usd", value: "1.01", status: "observed" };
  const r = await storeObservationEvidence(env, obs, { body: "{}", envelope: ENV_ENVELOPE });
  check("a write failure makes the observation unavailable with no value", r.observation.status === "unavailable" && r.observation.value === null && r.evidence.status === "write_failed" && (await rows(env)).length === 0, r);
  const none = await storeObservationEvidence({ HEALTH_DB: env.HEALTH_DB }, obs, { body: "{}", envelope: ENV_ENVELOPE });
  check("without a bucket binding nothing is published either", none.observation.status === "unavailable" && none.evidence.reason === "no_bucket_binding");
  const ok = await storeObservationEvidence(envOf(), obs, { body: "{}", envelope: ENV_ENVELOPE });
  check("a stored write keeps the value and adds raw_ref", ok.observation.value === "1.01" && ok.observation.raw_ref.startsWith("evidence/"));
}

/* ---------- tampered bytes ---------- */
{
  const env = envOf();
  const a = await putEvidence(env, { body: '{"alpha":1}', envelope: ENV_ENVELOPE });
  env.EVIDENCE_BUCKET.objects.get(a.key).bytes[2] ^= 1;
  const errs = []; const e = console.error; console.error = (...x) => errs.push(x.join(" "));
  const g = await getEvidence(env, a.sha256);
  console.error = e;
  check("a tampered object fails hash verification, is reported and not served", g.status === "tampered" && !g.bytes && errs.some((x) => /hash mismatch/.test(x)), g);
}

/* ---------- lifecycle deletion ---------- */
{
  const env = envOf();
  const a = await putEvidence(env, { cls: "replay", body: "frozen set", envelope: {} });
  const x = await expireEvidence(env, a.sha256, "replay retention: superseded and unreferenced", { now: 1_900_000_000_000 });
  const row = (await rows(env))[0];
  check("after lifecycle deletion the row remains as an expired tombstone with its reason", x.changed && row.status === "expired" && row.expired_reason.startsWith("replay retention") && env.EVIDENCE_BUCKET.objects.size === 0, row);
  check("reading an expired object reports expired, and its reference says so", (await getEvidence(env, a.sha256)).status === "expired" && (await evidenceReference(env, a.sha256)).state === "expired");
  let threw = false; try { await expireEvidence(env, a.sha256); } catch { threw = true; }
  check("a deletion without a reason is refused", threw);
}

/* ---------- public reference ---------- */
{
  const env = envOf();
  const a = await putEvidence(env, { body: '{"alpha":1}', envelope: ENV_ENVELOPE });
  const restricted = await evidenceReference(env, a.sha256);
  check("the public reference shows hash, source and times, restricted when the licence forbids raw bytes",
    restricted.state === "restricted" && restricted.sha256 === a.sha256 && restricted.source_id === "src_synthetic" && !("bytes" in restricted));
  check("…and available when it allows them", (await evidenceReference(env, a.sha256, { rawAllowed: true })).state === "available");
}

/* ---------- preview cannot write to the production bucket ---------- */
{
  const wr = fs.readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "");
  const prod = (wr.match(/"r2_buckets"\s*:\s*\[([^\]]*)\]/) || [])[1] || "";
  const prodBucket = (prod.match(/"binding"\s*:\s*"EVIDENCE_BUCKET"[^}]*"bucket_name"\s*:\s*"([^"]+)"/) || [])[1] || null;
  const previews = [...wr.matchAll(/"preview_bucket_name"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
  check("no EVIDENCE_BUCKET is bound yet (M0, #193), or its preview bucket differs from production",
    prodBucket === null || (previews.length > 0 && !previews.includes(prodBucket)), { prodBucket, previews });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} evidence-store checks passed`);
process.exit(failed.length ? 1 : 0);
