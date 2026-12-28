/* INT-020 (#1088): content-addressed R2 artifact storage, tools/intel/lib/cas.mjs.
 *
 * Every storage scenario runs three times: against the in-memory double
 * (tools/intel/lib/r2-memory.mjs), against the local workspace's bucket
 * (tools/intel/local/workspace.mjs) and against Miniflare's local R2
 * (workerd; no network, no account). The first two must not be kinder than R2.
 * Covered: SHA-256 keys; deduplication of identical bytes; R2 checksum
 * rejection of a bad upload; no overwrite, including under a race; readback
 * verification; corruption detected and never served; adversarial digests and
 * keys; admitted evidence cannot be replaced; the D1 row is written after
 * the object; report-only reconciliation (orphans, missing, invalid keys,
 * size and content mismatches, critical severity for admitted evidence,
 * pagination, determinism); private access; contract consistency.
 *
 * Offline, synthetic bytes only. Standalone: node test/intel-r2-cas.mjs
 */
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import * as CAS from "../tools/intel/lib/cas.mjs";
import { createCas, storeArtifact, recordArtifact, reconcile, sha256Hex, keyFor, parseKey, CasError } from "../tools/intel/lib/cas.mjs";
import { MemoryR2 } from "../tools/intel/lib/r2-memory.mjs";
import { r2Over } from "../tools/intel/local/workspace.mjs";

process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACT = JSON.parse(readFileSync(path.join(root, "tools/intel/contracts/r2-cas.v1.json"), "utf8"));
const SRC = readFileSync(path.join(root, "tools/intel/lib/cas.mjs"), "utf8");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail !== undefined ? `\n     ${JSON.stringify(detail)}` : ""}`);
}
async function rejects(name, fn, code) {
  try { await fn(); check(name, false, "no error"); }
  catch (e) { check(name, e instanceof CasError ? e.code === code : code instanceof RegExp && code.test(e.message), { got: e.code || e.message }); }
}
const enc = (s) => new TextEncoder().encode(s);
const dec = (u) => new TextDecoder().decode(u);
const T0 = 1_766_000_000_000;
const SHA = "b".repeat(40);

// ── backends ──────────────────────────────────────────────────────────────
async function miniflare() {
  const { Miniflare, convertV4MiniflareOptions } = await import(path.join(root, "node_modules/miniflare/dist/src/index.js"));
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, compatibilityDate: "2025-01-01",
    script: "export default { fetch() { return new Response('ok'); } }",
    r2Buckets: ["INTEL_EVIDENCE", "INTEL_RELEASES", "SCRATCH1", "SCRATCH2", "SCRATCH3", "SCRATCH4", "SCRATCH5"],
    outboundService: () => new Response("outbound disabled", { status: 503 }),
  }));
  await mf.ready;
  let n = 0;
  const names = ["INTEL_EVIDENCE", "SCRATCH1", "SCRATCH2", "SCRATCH3", "SCRATCH4", "SCRATCH5", "INTEL_RELEASES"];
  return {
    label: "miniflare",
    fresh: async () => mf.getR2Bucket(names[n++]),
    // out-of-band corruption: a raw put of other bytes under the same key
    tamper: async (b, key, bytes) => { await b.put(key, bytes); },
    count: async (b) => (await b.list({ limit: 1000 })).objects.length,
    dispose: () => mf.dispose(),
  };
}
const memory = {
  label: "memory",
  fresh: async () => new MemoryR2(),
  tamper: async (b, key, bytes) => b.tamper(key, bytes),
  count: async (b) => b.objects.size,
  dispose: async () => {},
};
const workspace = {
  label: "workspace",
  fresh: async () => r2Over(new DatabaseSync(":memory:")),
  tamper: async (b, key, bytes) => { await b.put(key, bytes); },
  count: async (b) => (await b.list({ limit: 1000 })).objects.length,
  dispose: async () => {},
};

async function scenarios(be) {
  const L = (s) => `[${be.label}] ${s}`;
  // 1. store, key, checksum
  {
    const b = await be.fresh();
    const cas = createCas({ bucket: b, bucketName: "evidence" });
    const bytes = enc('{"kind":"run","id":"r1"}\n');
    const d = await sha256Hex(bytes);
    const r = await cas.put(bytes, { mediaType: "application/x-ndjson" });
    check(L("put stores under sha256/<digest of the bytes>"), r.status === "stored" && r.digest === d && r.key === `sha256/${d}` && r.size === bytes.byteLength, r);
    const head = await b.head(r.key);
    const sum = head?.checksums?.toJSON?.().sha256;
    check(L("R2 recorded the sha256 we sent"), sum === d, { sum });
    check(L("media type stored as httpMetadata"), head?.httpMetadata?.contentType === "application/x-ndjson");
    const again = await cas.put(bytes, { mediaType: "text/plain" });
    check(L("identical bytes deduplicate (second put writes nothing)"), again.status === "deduplicated" && again.key === r.key && (await be.count(b)) === 1, again);
    check(L("dedup does not overwrite metadata"), (await b.head(r.key)).httpMetadata.contentType === "application/x-ndjson");
    const other = await cas.put(enc('{"kind":"run","id":"r2"}\n'), { mediaType: "application/x-ndjson" });
    check(L("different bytes get a different key"), other.status === "stored" && other.key !== r.key && (await be.count(b)) === 2);
    const g = await cas.get(d);
    check(L("get returns verified bytes"), g && dec(g.bytes) === dec(bytes) && g.size === bytes.byteLength && g.mediaType === "application/x-ndjson");
    check(L("get of an absent digest is null"), (await cas.get(await sha256Hex("absent"))) === null);
    check(L("has / verify"), (await cas.has(d)) && (await cas.verify(d)).ok && (await cas.verify(await sha256Hex("absent"))).code === "missing");
    const empty = await cas.put(new Uint8Array(0));
    check(L("zero-byte artifact is stored and verified"), empty.status === "stored" && empty.digest === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" && (await cas.get(empty.digest)).size === 0);
  }
  // 2. R2 rejects a corrupted upload (the checksum is enforced by the bucket)
  {
    const b = await be.fresh();
    const d = await sha256Hex("intended");
    let threw = false;
    try { await b.put(keyFor(d), enc("tampered in flight"), { sha256: d }); } catch { threw = true; }
    check(L("an upload whose bytes do not match the sent sha256 is rejected by R2"), threw && (await b.head(keyFor(d))) === null);
  }
  // 3. corruption at rest: detected, never served, never overwritten
  {
    const b = await be.fresh();
    const cas = createCas({ bucket: b, bucketName: "evidence" });
    const r = await cas.put(enc("original evidence"));
    await be.tamper(b, r.key, enc("flipped evidence"));
    await rejects(L("get of corrupted bytes throws corrupt-object (bytes not served)"), () => cas.get(r.digest), "corrupt-object");
    const v = await cas.verify(r.digest);
    check(L("verify reports corruption without throwing"), v.ok === false && v.code === "corrupt-object", v);
    await rejects(L("re-putting the original bytes refuses: existing-corrupt (reported, not overwritten)"), () => cas.put(enc("original evidence")), "existing-corrupt");
    const still = await b.get(r.key);
    check(L("the corrupted object was left as found for investigation"), dec(new Uint8Array(await still.arrayBuffer())) === "flipped evidence");
  }
  // 4. race: two writers, same bytes
  {
    const b = await be.fresh();
    const cas1 = createCas({ bucket: b, bucketName: "evidence" });
    const cas2 = createCas({ bucket: b, bucketName: "evidence" });
    const bytes = enc("raced artifact");
    const [x, y] = await Promise.all([cas1.put(bytes), cas2.put(bytes)]);
    const st = [x.status, y.status].sort().join(",");
    check(L("concurrent puts of the same bytes: one object, both succeed"), (await be.count(b)) === 1 && x.digest === y.digest && st === "deduplicated,stored", st);
    // the conditional put itself, deterministically
    const raw = await b.put(x.key, enc("someone else"), { onlyIf: { etagDoesNotMatch: "*" } });
    // A stale head() (the race window) must still not overwrite: the
    // conditional put is what protects the existing object.
    const stale = { head: async () => null, get: (k) => b.get(k), put: (k, v, o) => b.put(k, v, o), list: (o) => b.list(o) };
    const again = await createCas({ bucket: stale, bucketName: "evidence" }).put(bytes, { mediaType: "text/x-overwrite-attempt" });
    check(L("with a stale head(), put still writes nothing over the existing object"),
      again.status === "deduplicated" && (await b.head(x.key)).httpMetadata.contentType !== "text/x-overwrite-attempt", again);
    check(L("conditional put over an existing key returns null and changes nothing"), raw === null && dec((await cas1.get(x.digest)).bytes) === "raced artifact");
  }
}

for (const be of [memory, workspace, await miniflare().catch((e) => { check("Miniflare R2 starts locally", false, e.message); return null; })].filter(Boolean)) {
  try { await scenarios(be); } finally { await be.dispose(); }
}

// ── 5. adversarial digests, keys and inputs (backend-independent) ─────────
{
  const cas = createCas({ bucket: new MemoryR2(), bucketName: "evidence", maxBytes: 16 });
  const good = await sha256Hex("x");
  for (const [label, bad] of [
    ["uppercase hex", good.toUpperCase()], ["63 chars", good.slice(1)], ["65 chars", good + "0"],
    ["path traversal", "../" + good.slice(3)], ["key instead of digest", "sha256/" + good], ["non-hex", "g".repeat(64)],
    ["empty", ""], ["null", null], ["number", 42], ["whitespace", " " + good.slice(1)], ["newline", good.slice(1) + "\n"],
  ]) await rejects(`invalid digest refused: ${label}`, () => cas.get(bad), "invalid-digest");
  check("parseKey accepts only sha256/<64 lowercase hex>",
    parseKey("sha256/" + good) === good && [`sha256/${good.toUpperCase()}`, `sha256/../${good}`, `SHA256/${good}`, good, `sha256/${good}/x`, `x/sha256/${good}`, null].every((k) => parseKey(k) === null));
  await rejects("bytes over maxBytes refused", () => cas.put(new Uint8Array(17)), "too-large");
  await rejects("multi-line media type refused (header injection)", () => cas.put(enc("a"), { mediaType: "text/plain\r\nX-Evil: 1" }), "invalid-media-type");
  await rejects("non-bytes input refused", () => cas.put({ not: "bytes" }), "invalid-bytes");
  await rejects("unknown bucket name refused", async () => createCas({ bucket: new MemoryR2(), bucketName: "public" }), "invalid-bucket");
  await rejects("missing bucket refused", async () => createCas({ bucketName: "evidence" }), "invalid-bucket");
  check("put takes no key argument: the API cannot write bytes under a chosen digest", cas.put.length <= 1 && !("putAt" in cas) && !("putKey" in cas));
  check("a typed-array view hashes only its own bytes",
    (await sha256Hex(new Uint8Array(enc("__abc__").buffer, 2, 3))) === (await sha256Hex("abc")));
}

// ── 6. readback verification with a lying bucket ──────────────────────────
{
  const inner = new MemoryR2();
  const liar = { head: (k) => inner.head(k), list: (o) => inner.list(o), put: (k, v, o) => inner.put(k, v, o),
    get: async (k) => { const o = await inner.get(k); if (!o) return o; return { ...o, arrayBuffer: async () => enc("not what was written").buffer }; } };
  await rejects("readback that differs from what was written fails the put (readback-mismatch)", () => createCas({ bucket: liar, bucketName: "evidence" }).put(enc("payload")), "readback-mismatch");
  const vanish = { head: async () => null, put: async () => ({}), get: async () => null, list: async () => ({ objects: [], truncated: false }) };
  await rejects("an object missing after a successful put fails (readback-missing)", () => createCas({ bucket: vanish, bucketName: "evidence" }).put(enc("p")), "readback-missing");
  const badSum = new MemoryR2();
  const c = createCas({ bucket: badSum, bucketName: "evidence" });
  const r = await c.put(enc("checksum case"));
  badSum.objects.get(r.key).sha256 = await sha256Hex("something else");
  await rejects("R2's recorded sha256 disagreeing with the key is detected", () => c.get(r.digest), "checksum-mismatch");
}

// ── 7. D1 integration and admitted evidence ───────────────────────────────
async function intelDb() {
  const db = new D1(path.join(root, "tools/intel/infra/migrations"));
  return db;
}
{
  const db = await intelDb();
  const r2 = new MemoryR2();
  const cas = createCas({ bucket: r2, bucketName: "evidence" });
  const s = await storeArtifact({ cas, db, bytes: enc("ci results v1"), mediaType: "application/x-ndjson", schemaId: "ci-run/1", now: () => T0 });
  const row = await db.prepare("SELECT * FROM ei_artifacts WHERE digest = ?").bind(s.digest).first();
  check("storeArtifact writes the object, then an ei_artifacts row matching it",
    s.status === "stored" && s.row === "recorded" && row && row.object_key === `sha256/${s.digest}` && row.size_bytes === s.size && row.bucket === "evidence");
  const s2 = await storeArtifact({ cas, db, bytes: enc("ci results v1"), mediaType: "application/x-ndjson", schemaId: "ci-run/1", now: () => T0 + 1 });
  check("storing the same bytes again is a no-op in R2 and D1", s2.status === "deduplicated" && s2.row === "existing" && r2.puts === 1 &&
    (await db.prepare("SELECT COUNT(*) n FROM ei_artifacts").first("n")) === 1);
  await rejects("same digest with a different size/media type is a metadata conflict, not an update",
    () => recordArtifact(db, { bucketName: "evidence", digest: s.digest, size: s.size, mediaType: "text/plain", storedAt: T0 }), "metadata-conflict");
  r2.failNextPut();
  const before = await db.prepare("SELECT COUNT(*) n FROM ei_artifacts").first("n");
  let failed = false; try { await storeArtifact({ cas, db, bytes: enc("never lands"), mediaType: "x/y" }); } catch { failed = true; }
  check("when the R2 write fails no D1 row is written (object first, row second)", failed && (await db.prepare("SELECT COUNT(*) n FROM ei_artifacts").first("n")) === before);

  // admit it
  const p = await db.prepare(`INSERT INTO ei_provenance (bucket,artifact_digest,repository,commit_sha,workflow_run_id,run_attempt,artifact_name,collector_identity,received_at)
    VALUES ('evidence',?,'DeFiScoring/website',?,7,1,'results','collector-key-1',?)`).bind(s.digest, SHA, T0).run();
  await db.prepare("INSERT INTO ei_evidence (id,artifact_digest,provenance_id,kind,staged_at) VALUES ('evd_adm00001',?,?,'ci-results',?)").bind(s.digest, p.meta.last_row_id, T0).run();
  await db.prepare("UPDATE ei_evidence SET state='admitted', decided_at=? WHERE id='evd_adm00001'").bind(T0 + 2).run();
  const keys = Object.keys(cas).sort();
  check("the store exposes no delete/overwrite/replace operation", JSON.stringify(keys) === JSON.stringify(["bucketName", "get", "has", "put", "verify"]), keys);
  const swap = await cas.put(enc("ci results v1 (edited)"));
  check("putting edited bytes for admitted evidence lands under a new digest; the admitted object is unchanged",
    swap.digest !== s.digest && dec((await cas.get(s.digest)).bytes) === "ci results v1");
  let refused = false; try { await db.prepare("UPDATE ei_artifacts SET size_bytes = 1 WHERE digest = ?").bind(s.digest).run(); } catch { refused = true; }
  check("its ei_artifacts row cannot be updated (D1 trigger, #1087)", refused);
  refused = false; try { await db.prepare("UPDATE ei_evidence SET artifact_digest = ? WHERE id='evd_adm00001'").bind(swap.digest).run(); } catch { refused = true; }
  check("admitted evidence cannot be repointed at other bytes (D1 trigger, #1087)", refused);

  // out-of-band overwrite of admitted evidence is caught by reconciliation, critically
  r2.tamper(`sha256/${s.digest}`, enc("rewritten behind our back"));
  const rep = await reconcile({ bucket: r2, bucketName: "evidence", db, now: () => T0 });
  const f = rep.findings.find((x) => x.digest === s.digest);
  check("an out-of-band overwrite of admitted evidence is reported as critical content-mismatch",
    f && f.code === "content-mismatch" && f.severity === "critical" && rep.critical >= 1 && rep.ok === false, rep.findings);
}

// ── 8. reconciliation ─────────────────────────────────────────────────────
{
  const db = await intelDb();
  const r2 = new MemoryR2();
  const cas = createCas({ bucket: r2, bucketName: "evidence" });
  const clean = [];
  for (let i = 0; i < 5; i++) clean.push(await storeArtifact({ cas, db, bytes: enc(`artifact ${i}`), mediaType: "application/json", now: () => T0 + i }));
  let rep = await reconcile({ bucket: r2, bucketName: "evidence", db, now: () => T0 });
  check("consistent bucket and table: ok, no findings, counts match", rep.ok && rep.findings.length === 0 && rep.counts.objects === 5 && rep.counts.rows === 5, rep);
  check("report is versioned and says content was verified", rep.schema === "intel.cas-reconciliation" && rep.version === 1 && rep.content_verified === true);

  const orphan = await cas.put(enc("orphan: stored, never recorded"));
  const missingD = await sha256Hex("recorded, never stored");
  await recordArtifact(db, { bucketName: "evidence", digest: missingD, size: 22, mediaType: "x/y", storedAt: T0 });
  await r2.put("tmp/upload-in-progress", enc("junk"));
  await r2.put(`sha256/${(await sha256Hex("x")).toUpperCase()}`, enc("x"));
  const wrongSizeBytes = enc("size mismatch case");
  const ws = await cas.put(wrongSizeBytes);
  await recordArtifact(db, { bucketName: "evidence", digest: ws.digest, size: wrongSizeBytes.byteLength + 1, mediaType: "x/y", storedAt: T0 });
  r2.tamper(clean[0].key, enc("artifact X")); // same length: isolates the content check
  const puts = r2.puts, dels = r2.deletes, objs = r2.objects.size, rows = await db.prepare("SELECT COUNT(*) n FROM ei_artifacts").first("n");

  rep = await reconcile({ bucket: r2, bucketName: "evidence", db, now: () => T0 });
  const codes = rep.findings.map((f) => `${f.code}:${f.key}`);
  check("orphan object reported", codes.includes(`orphan-object:${orphan.key}`), codes);
  check("missing object reported", codes.includes(`missing-object:sha256/${missingD}`), codes);
  check("non-CAS keys reported as invalid-key (temp upload, uppercase digest)",
    rep.findings.filter((f) => f.code === "invalid-key").length === 2, codes);
  check("size mismatch reported", codes.includes(`size-mismatch:${ws.key}`), codes);
  check("content mismatch reported", codes.includes(`content-mismatch:${clean[0].key}`), codes);
  check("nothing else reported, all warnings (nothing admitted here)", rep.findings.length === 6 && rep.critical === 0 && !rep.ok, rep.findings);
  check("counts per code add up", rep.counts["orphan-object"] === 1 && rep.counts["missing-object"] === 1 && rep.counts["invalid-key"] === 2 && rep.counts["size-mismatch"] === 1 && rep.counts["content-mismatch"] === 1);
  check("reconciliation is report-only: no R2 put or delete, no D1 row change",
    r2.puts === puts && r2.deletes === dels && r2.objects.size === objs && (await db.prepare("SELECT COUNT(*) n FROM ei_artifacts").first("n")) === rows);
  const rep2 = await reconcile({ bucket: r2, bucketName: "evidence", db, pageSize: 2, now: () => T0 });
  check("pagination (page size 2) gives the identical report", JSON.stringify(rep2) === JSON.stringify(rep));
  const quick = await reconcile({ bucket: r2, bucketName: "evidence", db, verifyContent: false, now: () => T0 });
  check("verifyContent:false skips hashing (no content-mismatch) and says so", quick.content_verified === false && !quick.findings.some((f) => f.code === "content-mismatch"));
  const sorted = [...rep.findings].sort((a, b) => (a.code + a.key < b.code + b.key ? -1 : 1));
  check("findings are sorted by code then key (deterministic)", JSON.stringify(sorted) === JSON.stringify(rep.findings));
  // releases bucket: manifests are critical
  const rr2 = new MemoryR2();
  const rcas = createCas({ bucket: rr2, bucketName: "releases" });
  const m = await storeArtifact({ cas: rcas, db, bytes: enc('{"release":1}'), mediaType: "application/json", now: () => T0 });
  await db.prepare("INSERT INTO ei_releases (id,version,manifest_digest,signer_role,signer_key_id,created_at) VALUES ('rel_00000001',1,?,'release','k1',?)").bind(m.digest, T0).run();
  rr2.objects.delete(m.key);
  const rrep = await reconcile({ bucket: rr2, bucketName: "releases", db, now: () => T0 });
  check("a missing release manifest is critical", rrep.findings.length === 1 && rrep.findings[0].code === "missing-object" && rrep.findings[0].severity === "critical", rrep.findings);
  await rejects("reconcile refuses an unknown bucket name", () => reconcile({ bucket: rr2, bucketName: "public", db }), "invalid-bucket");
}

// ── 9. private access and contract consistency ────────────────────────────
{
  check("no public, presigned or r2.dev URL code in the store",
    !/publicUrl|presign|signedUrl|r2\.dev|createPresigned|X-Amz-/i.test(SRC));
  check("contract declares private access with no public surface",
    CONTRACT.access.visibility === "private" && CONTRACT.access.public_bucket === false && CONTRACT.access.r2_dev_subdomain === false &&
    CONTRACT.access.custom_domain === false && CONTRACT.access.presigned_urls === false);
  check("contract is versioned and provisional, interface intel.cas-store", CONTRACT.schema === "intel.cas-store" && CONTRACT.version === 1 && CONTRACT.status === "provisional");
  const raised = new Set([...SRC.matchAll(/new CasError\("([a-z-]+)"/g)].map((m) => m[1]));
  check("contract error codes are exactly the codes the store raises",
    JSON.stringify([...raised].sort()) === JSON.stringify([...CONTRACT.errors].sort()), { raised: [...raised].sort() });
  check("contract key pattern matches the module's",
    CONTRACT.key.pattern === "^sha256/[0-9a-f]{64}$" && CAS.KEY_PREFIX === "sha256/" && CAS.DIGEST_RE.source === "^[0-9a-f]{64}$");
  check("contract buckets match the module and the D1 schema's CHECK",
    JSON.stringify(Object.keys(CONTRACT.buckets).sort()) === JSON.stringify([...CAS.BUCKETS].sort()));
  check("contract max_bytes_default matches", CONTRACT.write.max_bytes_default === CAS.DEFAULT_MAX_BYTES);
  for (const code of CONTRACT.reconciliation.codes) {
    check(`reconciliation code ${code} is produced by the module`, SRC.includes(`"${code}"`));
  }
  check("contract operations are exported or on the store",
    CONTRACT.operations.every((o) => typeof CAS[o] === "function" || ["put", "get", "has", "verify"].includes(o)));
}

{
  const e = new D1(path.join(root, "tools/intel/infra/migrations")), m = new MemoryR2(), x = createCas({ bucket: m, bucketName: "evidence" });
  await storeArtifact({ cas: x, db: e, bytes: "first", mediaType: "text/plain" });
  const list = m.list.bind(m); let late = false;
  m.list = async (o) => { const r = await list(o); if (!late) { late = true; await storeArtifact({ cas: x, db: e, bytes: "stored during the listing", mediaType: "text/plain" }); } return r; };
  const rep = await reconcile({ bucket: m, bucketName: "evidence", db: e });
  check("reconcile: an artifact stored while the bucket was listed is not called missing", late && rep.ok, rep.findings);
}
const nfail = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
