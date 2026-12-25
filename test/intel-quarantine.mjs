/* Quarantine storage and artifact provenance (INT-016, #1084): content-addressed
 * create-only objects, strict provenance, verify-on-read, default-deny access and
 * the hard local-client refusal. In-memory adapters only; offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-quarantine.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  QUARANTINE_CONTRACT_VERSION, QUARANTINE_PREFIX, DEFAULT_MAX_BYTES, REASONS, IDENTITIES, LOCAL_CLIENT_IDENTITIES,
  ACTIONS, POLICY, PROVENANCE_FIELDS, PROVENANCE_REQUIRED, PROVENANCE_TUPLE, EXPECT_FIELDS, PATTERNS,
  createQuarantine, defaultQuarantinePolicy, memoryObjects, memoryManifest as realManifest, r2Objects, sha256Hex, validateProvenance, keyFor,
  MAX_BYTES_HARD_CAP, STORE_ERROR_DETAILS, INCIDENT_REASONS, IDENTITY_REQUIRED, provenanceId,
} from "../tools/intel/lib/quarantine.js";
import { d1BackedManifest } from "./fixtures/intel/pipeline/d1-backed.mjs";

// INTEL_STORES=d1 runs every case below on the D1 manifest and the real intel
// migrations instead of the in-memory one (test/intel-pipeline.mjs does so).
const memoryManifest = process.env.INTEL_STORES === "d1" ? d1BackedManifest : realManifest;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}

const NOW = "2026-12-19T12:00:00Z";
const enc = (s) => new TextEncoder().encode(s);
const BYTES = enc('{"synthetic":"artifact","n":1}');
const OTHER = enc('{"synthetic":"artifact","n":2}');
const PROV = Object.freeze({
  repository: "DeFiScoring/website", commit: "0fb0165a" + "0".repeat(32), workflow: "intel-collect.yml",
  run_id: "9000000001", run_attempt: 1, artifact: "intel-bundle", collector: "gha-collector-1",
});
const COLLECTOR = { role: "collector", id: "gha-collector-1" };
const PROCESSOR = { role: "processor", id: "intel-processor-1" };
const REVIEWER = { role: "reviewer", id: "intel-reviewer-1" };
const RELEASE = { role: "release", id: "intel-release-1" };
const SYNC = { role: "sync", id: "laptop-1" };
const mk = (opts = {}) => {
  const objects = memoryObjects(), manifest = memoryManifest();
  const q = createQuarantine({ objects, manifest, authorize: defaultQuarantinePolicy, now: () => NOW, ...opts });
  return { q, objects, manifest };
};
const hexOf = async (b) => sha256Hex(b);

/* ---------- valid put / read ---------- */
{
  const { q, objects, manifest } = mk();
  const hex = await hexOf(BYTES);
  const w = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("valid put stores a content-addressed object", w.ok && w.created && w.digest === "sha256:" + hex && w.key === QUARANTINE_PREFIX + hex && w.size === BYTES.byteLength, w);
  check("put returns a provenance id and records one provenance row", /^prov_[0-9a-f]{32}$/.test(w.provenance_id) && manifest.allProvenance().length === 1, manifest.allProvenance());
  const row = manifest.allProvenance()[0];
  check("provenance row records digest, repository, commit, workflow, run, attempt, artifact, collector",
    row.digest === w.digest && row.repository === PROV.repository && row.commit === PROV.commit && row.workflow === PROV.workflow
      && row.run_id === "9000000001" && row.run_attempt === 1 && row.artifact === "intel-bundle" && row.collector === "gha-collector-1" && row.contract_version === "1", row);
  const meta = (await objects.head(w.key)).customMetadata;
  check("object metadata carries the digest and contract version", meta.digest === w.digest && meta.contract === QUARANTINE_CONTRACT_VERSION, meta);
  const r = await q.read({ identity: PROCESSOR, digest: w.digest });
  check("processor reads the exact bytes back with provenance", r.ok && Buffer.from(r.bytes).equals(Buffer.from(BYTES)) && r.provenance.length === 1, r);
  const r2 = await q.read({ identity: REVIEWER, digest: w.digest, expect: { repository: PROV.repository, commit: PROV.commit, run_id: 9000000001, run_attempt: 1, artifact: "intel-bundle" } });
  check("reviewer read with matching expected provenance succeeds", r2.ok, r2);
  r.bytes[0] = 0;
  const r3 = await q.read({ identity: PROCESSOR, digest: w.digest });
  check("returned bytes are a copy: mutating them does not change the stored object", r3.ok && r3.bytes[0] === BYTES[0]);
  const numeric = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, run_id: 9000000001 } });
  check("numeric run_id is normalised to the same string (idempotent)", numeric.ok && numeric.provenance_id === w.provenance_id && !numeric.provenance_created, numeric);
  const decl = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, run_attempt: 2, declared_digest: "sha256:" + hex } });
  check("a correct declared_digest is accepted", decl.ok && decl.provenance_created, decl);
  const ab = await q.put({ identity: COLLECTOR, bytes: BYTES.buffer.slice(0), provenance: { ...PROV, run_attempt: 3 } });
  check("ArrayBuffer input is accepted", ab.ok, ab);
}

/* ---------- idempotency and provenance append ---------- */
{
  const { q, objects, manifest } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const putsAfterFirst = objects.puts.length;
  const b = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("identical re-put is an idempotent no-op", b.ok && !b.created && !b.provenance_created && b.provenance_id === a.provenance_id && manifest.allProvenance().length === 1, b);
  check("identical re-put never issues another object write", objects.puts.length === putsAfterFirst, objects.puts);
  const c = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, run_id: "9000000002" } });
  check("same bytes from a different run appends a provenance row, one object", c.ok && !c.created && c.provenance_created && manifest.allProvenance().length === 2 && objects.keys().length === 1, c);
  const d = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, run_attempt: 2 } });
  const e = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, commit: "a".repeat(40) } });
  const f = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, artifact: "intel-bundle-2" } });
  check("attempt, commit and artifact each make a distinct provenance row", d.provenance_created && e.provenance_created && f.provenance_created && manifest.allProvenance().length === 5 && manifest.objectRows().length === 1);
  const g = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, workflow: "other.yml" } });
  check("same tuple with a different workflow is a provenance_conflict, not silently merged", !g.ok && g.reason === REASONS.PROVENANCE_CONFLICT && manifest.allProvenance().length === 5, g);
  const h = await q.put({ identity: { role: "collector", id: "gha-collector-2" }, bytes: BYTES, provenance: { ...PROV, collector: "gha-collector-2" } });
  check("same tuple from a different collector is a provenance_conflict", !h.ok && h.reason === REASONS.PROVENANCE_CONFLICT, h);
  const o = await q.put({ identity: COLLECTOR, bytes: OTHER, provenance: PROV });
  check("different bytes with the same provenance tuple go to a different key", o.ok && o.created && o.key !== a.key && objects.keys().length === 2, o);
}

/* ---------- immutability: different bytes can never replace a digest ---------- */
{
  const { q, objects, manifest } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const res = await objects.put(a.key, OTHER, { onlyIf: { etagDoesNotMatch: "*" }, customMetadata: { digest: a.digest } });
  check("the memory adapter honours create-only: a direct conditional overwrite returns null", res === null && Buffer.from((await objects.get(a.key)).bytes).equals(Buffer.from(BYTES)));
  // Out-of-band overwrite (e.g. a misconfigured bucket without retention).
  objects.forcePut(a.key, OTHER, { digest: a.digest, contract: "1" });
  const again = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, run_attempt: 2 } });
  check("re-put over an overwritten object refuses (tampered), adds no provenance", !again.ok && again.reason === REASONS.TAMPERED && manifest.allProvenance().length === 1, again);
  check("the refusal is recorded as an incident", manifest.incidents().some((i) => i.kind === REASONS.TAMPERED && i.digest === a.digest));

  // A broken adapter that ignores the create-only condition, racing with another writer.
  const inner = memoryObjects();
  const hex = await hexOf(BYTES);
  let first = true;
  const racy = {
    ...inner,
    async get(k) { if (first) { first = false; return null; } return inner.get(k); },
    async put(k, b, o) { inner.forcePut(k, OTHER, { digest: "sha256:" + hex }); return null; },
  };
  const m2 = memoryManifest();
  const q2 = createQuarantine({ objects: racy, manifest: m2, authorize: defaultQuarantinePolicy, now: () => NOW });
  const raced = await q2.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("lost create race with conflicting bytes under the key: immutable_conflict", !raced.ok && raced.reason === REASONS.IMMUTABLE_CONFLICT && m2.allProvenance().length === 0, raced);

  const inner3 = memoryObjects();
  const lying = { ...inner3, async put(k, b, o) { await inner3.put(k, b, o); inner3.forcePut(k, OTHER, o.customMetadata); return { key: k }; } };
  const m3 = memoryManifest();
  const q3 = createQuarantine({ objects: lying, manifest: m3, authorize: defaultQuarantinePolicy, now: () => NOW });
  const lied = await q3.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("read-back after create catches an adapter that stored other bytes", !lied.ok && lied.reason === REASONS.IMMUTABLE_CONFLICT && m3.objectRows().length === 0, lied);
}

/* ---------- declared digest, size, bytes ---------- */
{
  const { q, objects } = mk();
  const bad = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, declared_digest: "sha256:" + "0".repeat(64) } });
  check("declared digest mismatch is rejected and nothing is stored", !bad.ok && bad.reason === REASONS.DIGEST_MISMATCH && objects.keys().length === 0, bad);
  const small = mk({ maxBytes: 16 });
  const big = await small.q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("oversize object rejected as too_large", !big.ok && big.reason === REASONS.TOO_LARGE && small.objects.keys().length === 0, big);
  check("default size limit is 50 MiB", DEFAULT_MAX_BYTES === 50 * 1024 * 1024);
  const str = await q.put({ identity: COLLECTOR, bytes: "not bytes", provenance: PROV });
  check("a string body is rejected as invalid_bytes", !str.ok && str.reason === REASONS.INVALID_BYTES, str);
}

/* ---------- verify on read ---------- */
{
  const { q, objects, manifest } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  objects.tamper(a.key, (b) => { b[0] ^= 1; return b; });
  const r = await q.read({ identity: PROCESSOR, digest: a.digest });
  check("tampered bytes: read refuses with tampered", !r.ok && r.reason === REASONS.TAMPERED, r);
  check("tampered read returns no bytes and no provenance", r.bytes === undefined && r.provenance === undefined);
  check("tampered read is recorded as an incident", manifest.incidents().some((i) => i.kind === REASONS.TAMPERED && i.key === a.key));
}
{
  const { q, objects } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  objects.setMetadata(a.key, { digest: "sha256:" + "1".repeat(64), contract: "1" });
  const r = await q.read({ identity: PROCESSOR, digest: a.digest });
  check("metadata digest swapped: read refuses with metadata_mismatch, no bytes", !r.ok && r.reason === REASONS.METADATA_MISMATCH && r.bytes === undefined, r);
  objects.setMetadata(a.key, {});
  const r2 = await q.read({ identity: PROCESSOR, digest: a.digest });
  check("metadata digest absent: read refuses", !r2.ok && r2.reason === REASONS.METADATA_MISMATCH, r2);
}
{
  // Bytes from another valid object copied under this key: hash disagrees with the key.
  const { q, objects } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const b = await q.put({ identity: COLLECTOR, bytes: OTHER, provenance: PROV });
  objects.forcePut(a.key, OTHER, { digest: b.digest, contract: "1" });
  const r = await q.read({ identity: PROCESSOR, digest: a.digest });
  check("another object's bytes and metadata copied under a key: tampered", !r.ok && r.reason === REASONS.TAMPERED, r);
}
{
  const { q, manifest } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  manifest.setObjectRow({ ...manifest.objectRows()[0], size: 1 });
  const r = await q.read({ identity: PROCESSOR, digest: a.digest });
  check("manifest row size disagreeing with the object: tampered", !r.ok && r.reason === REASONS.TAMPERED, r);
}
{
  const { q, objects } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  objects.remove(a.key);
  const r = await q.read({ identity: PROCESSOR, digest: a.digest });
  check("object missing but manifest row present: missing", !r.ok && r.reason === REASONS.MISSING, r);
  const nf = await q.read({ identity: PROCESSOR, digest: "sha256:" + "2".repeat(64) });
  check("unknown digest: not_found", !nf.ok && nf.reason === REASONS.NOT_FOUND, nf);
  const hex = await hexOf(OTHER);
  objects.forcePut(keyFor(hex), OTHER, { digest: "sha256:" + hex, contract: "1" });
  const un = await q.read({ identity: PROCESSOR, digest: "sha256:" + hex });
  check("object present without a manifest row (not written through quarantine): unregistered", !un.ok && un.reason === REASONS.UNREGISTERED && un.bytes === undefined, un);
}

/* ---------- provenance mismatch on read ---------- */
{
  const { q } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, run_id: "9000000002", run_attempt: 2 } });
  const wrongCommit = await q.read({ identity: PROCESSOR, digest: a.digest, expect: { commit: "b".repeat(40) } });
  check("expected commit not recorded: provenance_mismatch, no bytes", !wrongCommit.ok && wrongCommit.reason === REASONS.PROVENANCE_MISMATCH && wrongCommit.bytes === undefined, wrongCommit);
  const wrongAttempt = await q.read({ identity: PROCESSOR, digest: a.digest, expect: { run_id: "9000000001", run_attempt: 2 } });
  check("fields from two different rows do not combine: run 1 attempt 2 is a mismatch", !wrongAttempt.ok && wrongAttempt.reason === REASONS.PROVENANCE_MISMATCH, wrongAttempt);
  const ok2 = await q.read({ identity: PROCESSOR, digest: a.digest, expect: { run_id: "9000000002", run_attempt: 2 } });
  check("expect matching the second recorded row succeeds", ok2.ok && ok2.provenance.length === 2, ok2);
  const wrongRepo = await q.read({ identity: PROCESSOR, digest: a.digest, expect: { repository: "DeFiScoring/other" } });
  check("expected repository not recorded: provenance_mismatch", !wrongRepo.ok && wrongRepo.reason === REASONS.PROVENANCE_MISMATCH);
  const extra = await q.read({ identity: PROCESSOR, digest: a.digest, expect: { commit: PROV.commit, branch: "main" } });
  check("unknown field in expect is invalid_expect", !extra.ok && extra.reason === REASONS.INVALID_EXPECT, extra);
  const empty = await q.read({ identity: PROCESSOR, digest: a.digest, expect: {} });
  check("empty expect object is invalid_expect", !empty.ok && empty.reason === REASONS.INVALID_EXPECT, empty);
  const strAttempt = await q.read({ identity: PROCESSOR, digest: a.digest, expect: { run_attempt: "1" } });
  check("string run_attempt in expect is invalid_expect (no type coercion)", !strAttempt.ok && strAttempt.reason === REASONS.INVALID_EXPECT, strAttempt);
}

/* ---------- access control ---------- */
{
  const allowAll = () => true;
  const { q } = mk({ authorize: allowAll });
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const s = await q.read({ identity: SYNC, digest: a.digest });
  check("sync (local client) refused even with a permissive authorize, distinct reason", !s.ok && s.reason === REASONS.LOCAL_CLIENT_DENIED && s.bytes === undefined, s);
  const s2 = await q.read({ identity: { role: "sync" }, digest: a.digest });
  check("sync identity without an id is still refused as local_client_denied", !s2.ok && s2.reason === REASONS.LOCAL_CLIENT_DENIED, s2);
  const sw = await q.put({ identity: SYNC, bytes: OTHER, provenance: PROV });
  check("sync cannot write either", !sw.ok && sw.reason === REASONS.LOCAL_CLIENT_DENIED, sw);
  const rel = await q.read({ identity: RELEASE, digest: a.digest });
  check("release refused even with a permissive authorize (policy ceiling)", !rel.ok && rel.reason === REASONS.DENIED, rel);
  const pw = await q.put({ identity: PROCESSOR, bytes: OTHER, provenance: PROV });
  check("processor cannot write even with a permissive authorize", !pw.ok && pw.reason === REASONS.DENIED, pw);
  const cr = await q.read({ identity: COLLECTOR, digest: a.digest });
  check("collector cannot read even with a permissive authorize", !cr.ok && cr.reason === REASONS.DENIED, cr);
}
{
  const { q } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const cases = [
    ["release read (default policy)", await q.read({ identity: RELEASE, digest: a.digest }), REASONS.DENIED],
    ["sync read (default policy)", await q.read({ identity: SYNC, digest: a.digest }), REASONS.LOCAL_CLIENT_DENIED],
    ["collector read (default policy)", await q.read({ identity: COLLECTOR, digest: a.digest }), REASONS.DENIED],
    ["processor write (default policy)", await q.put({ identity: PROCESSOR, bytes: OTHER, provenance: PROV }), REASONS.DENIED],
    ["reviewer write (default policy)", await q.put({ identity: REVIEWER, bytes: OTHER, provenance: PROV }), REASONS.DENIED],
    ["unknown role", await q.read({ identity: { role: "admin", id: "x" }, digest: a.digest }), REASONS.DENIED],
    ["prototype key as role", await q.read({ identity: { role: "__proto__", id: "x" }, digest: a.digest }), REASONS.DENIED],
    ["identity object without role", await q.read({ identity: { id: "x" }, digest: a.digest }), REASONS.DENIED],
    ["no identity", await q.read({ digest: a.digest }), REASONS.INVALID_IDENTITY],
    ["bare role string (read)", await q.read({ identity: "processor", digest: a.digest }), REASONS.INVALID_IDENTITY],
    ["bare role string (write)", await q.put({ identity: "collector", bytes: OTHER, provenance: PROV }), REASONS.INVALID_IDENTITY],
    ["bare role string sync", await q.read({ identity: "sync", digest: a.digest }), REASONS.INVALID_IDENTITY],
    ["reader without id", await q.read({ identity: { role: "processor" }, digest: a.digest }), REASONS.INVALID_IDENTITY],
    ["array identity", await q.read({ identity: [PROCESSOR], digest: a.digest }), REASONS.INVALID_IDENTITY],
  ];
  for (const [name, r, reason] of cases) check(`denied: ${name}`, !r.ok && r.reason === reason && r.bytes === undefined, r);
  const badId = await q.put({ identity: { role: "collector", id: "../evil" }, bytes: OTHER, provenance: PROV });
  check("malformed identity id: invalid_identity", !badId.ok && badId.reason === REASONS.INVALID_IDENTITY, badId);
  const spoof = await q.put({ identity: { role: "collector", id: "gha-collector-9" }, bytes: OTHER, provenance: PROV });
  check("provenance.collector must equal the caller's id: collector_mismatch", !spoof.ok && spoof.reason === REASONS.COLLECTOR_MISMATCH, spoof);
}
{
  const objects = memoryObjects(), manifest = memoryManifest();
  const q = createQuarantine({ objects, manifest, now: () => NOW });
  const w = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const r = await q.read({ identity: PROCESSOR, digest: "sha256:" + (await hexOf(BYTES)) });
  check("missing authorize: write denied, nothing stored", !w.ok && w.reason === REASONS.DENIED && objects.keys().length === 0, w);
  check("missing authorize: read denied", !r.ok && r.reason === REASONS.DENIED, r);
  const truthy = createQuarantine({ objects, manifest, authorize: () => "yes", now: () => NOW });
  const t = await truthy.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("authorize returning a truthy non-true value denies", !t.ok && t.reason === REASONS.DENIED, t);
  const throwing = createQuarantine({ objects, manifest, authorize: () => { throw new Error("boom"); }, now: () => NOW });
  const th = await throwing.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("authorize that throws denies (no exception escapes)", !th.ok && th.reason === REASONS.DENIED, th);
  const seen = [];
  const spy = createQuarantine({ objects, manifest, authorize: (i, a) => { seen.push(a); return false; }, now: () => NOW });
  await spy.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  await spy.read({ identity: PROCESSOR, digest: "sha256:" + "0".repeat(64) });
  await spy.read({ identity: SYNC, digest: "sha256:" + "0".repeat(64) });
  check("authorize is asked for quarantine.write / quarantine.read, and not consulted for sync", JSON.stringify(seen) === JSON.stringify(["quarantine.write", "quarantine.read"]), seen);
}

/* ---------- strict provenance validation ---------- */
{
  const { q, objects } = mk();
  const bad = [
    ["short commit", { ...PROV, commit: "0fb0165a" }],
    ["uppercase commit", { ...PROV, commit: "A".repeat(40) }],
    ["non-integer attempt", { ...PROV, run_attempt: 1.5 }],
    ["string attempt", { ...PROV, run_attempt: "1" }],
    ["zero attempt", { ...PROV, run_attempt: 0 }],
    ["negative run_id", { ...PROV, run_id: -5 }],
    ["zero run_id", { ...PROV, run_id: "0" }],
    ["run_id with letters", { ...PROV, run_id: "12a" }],
    ["fractional numeric run_id", { ...PROV, run_id: 1.5 }],
    ["extra field", { ...PROV, branch: "main" }],
    ["repository without owner", { ...PROV, repository: "website" }],
    ["repository with three parts", { ...PROV, repository: "a/b/c" }],
    ["repository traversal", { ...PROV, repository: "DeFiScoring/.." }],
    ["repository with space", { ...PROV, repository: "DeFi Scoring/website" }],
    ["artifact traversal", { ...PROV, artifact: "../x" }],
    ["artifact with slash", { ...PROV, artifact: "a/b" }],
    ["empty workflow", { ...PROV, workflow: "" }],
    ["workflow with newline", { ...PROV, workflow: "a\nb" }],
    ["uppercase collector", { ...PROV, collector: "GHA" }],
    ["missing collector", (() => { const p = { ...PROV }; delete p.collector; return p; })()],
    ["null provenance", null],
    ["array provenance", [PROV]],
    ["malformed declared_digest", { ...PROV, declared_digest: "md5:abc" }],
  ];
  for (const [name, p] of bad) {
    const r = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: p });
    check(`invalid provenance rejected: ${name}`, !r.ok && r.reason === REASONS.INVALID_PROVENANCE, r);
  }
  check("no invalid provenance stored anything", objects.keys().length === 0, objects.keys());
  check("validateProvenance accepts the reference record", validateProvenance(PROV).ok);
}

/* ---------- digest parameter hardening ---------- */
{
  const { q } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const hex = a.digest.slice(7);
  const bad = [
    "../" + hex, "sha256:../" + hex.slice(3), "sha256:" + hex.toUpperCase(), "sha256:" + hex.slice(1), "sha256:" + hex + "0",
    hex, "quarantine/sha256/" + hex, "sha256:" + hex + "/", "sha256:" + hex + "\n", "SHA256:" + hex, " sha256:" + hex,
    "sha256:" + hex.slice(0, 62) + "%2f", null, undefined, 123, { digest: a.digest },
  ];
  for (const d of bad) {
    const r = await q.read({ identity: PROCESSOR, digest: d });
    check(`malformed digest rejected: ${JSON.stringify(d)?.slice(0, 40)}`, !r.ok && r.reason === REASONS.INVALID_DIGEST && r.bytes === undefined, r);
  }
}

/* ---------- store errors never throw ---------- */
{
  const objects = memoryObjects();
  const broken = { ...memoryManifest(), async getObjectRow() { throw new Error("D1 unavailable"); } };
  const q = createQuarantine({ objects, manifest: broken, authorize: defaultQuarantinePolicy, now: () => NOW });
  const r = await q.read({ identity: PROCESSOR, digest: "sha256:" + "0".repeat(64) });
  check("manifest failure on read: store_error, no throw", !r.ok && r.reason === REASONS.STORE_ERROR, r);
  const w = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("manifest failure on put: store_error, no throw", !w.ok && w.reason === REASONS.STORE_ERROR, w);
  let threw = false;
  try { createQuarantine({}); } catch { threw = true; }
  check("createQuarantine without adapters is a programming error (throws)", threw);
}

/* ---------- R2 adapter shape ---------- */
{
  const calls = [];
  const fakeBucket = {
    async put(k, b, o) { calls.push(["put", k, o]); return { key: k }; },
    async get(k) { return { customMetadata: { digest: "d" }, async arrayBuffer() { return new Uint8Array([1, 2]).buffer; } }; },
    async head(k) { return { size: 2, customMetadata: {} }; },
  };
  const ad = r2Objects(fakeBucket);
  await ad.put("k", new Uint8Array([1]), { onlyIf: { etagDoesNotMatch: "*" }, sha256: "ab" });
  const g = await ad.get("k");
  check("r2Objects forwards the create-only condition and sha256, and reads bytes", calls[0][2].onlyIf.etagDoesNotMatch === "*" && calls[0][2].sha256 === "ab" && g.bytes instanceof Uint8Array && g.bytes.length === 2 && g.customMetadata.digest === "d");
}

/* ---------- review regressions (#1084 independent review) ---------- */
const NOT_STORED = (objects, manifest) => objects.keys().length === 0 && manifest.allProvenance().length === 0;
const withGetter = (base, field, good, bad, goodReads = 1) => {
  const p = { ...base }; delete p[field]; let n = 0;
  Object.defineProperty(p, field, { get() { return n++ < goodReads ? good : bad; }, enumerable: true });
  return p;
};
const neverThrows = async (name, f) => {
  try { const r = await f(); check(`never throws: ${name}`, r && r.ok === false && typeof r.reason === "string", r); return r; }
  catch (e) { check(`never throws: ${name}`, false, String(e)); return null; }
};

// Finding 1: collector binding is mandatory for writes.
{
  const { q, objects, manifest } = mk();
  const victim = { ...PROV, collector: "victim" };
  const s1 = await q.put({ identity: "collector", bytes: BYTES, provenance: victim });
  check("R1 string identity cannot write (invalid_identity), so it cannot claim another collector", !s1.ok && s1.reason === REASONS.INVALID_IDENTITY, s1);
  const s2 = await q.put({ identity: { role: "collector" }, bytes: BYTES, provenance: victim });
  check("R1 {role} without id cannot write (invalid_identity)", !s2.ok && s2.reason === REASONS.INVALID_IDENTITY, s2);
  let n = 0;
  const getterId = { role: "collector", get id() { return n++ === 0 ? "gha-collector-1" : undefined; } };
  const s3 = await q.put({ identity: getterId, bytes: BYTES, provenance: victim });
  check("R1 identity id supplied by a getter is refused (invalid_identity)", !s3.ok && s3.reason === REASONS.INVALID_IDENTITY, s3);
  const s4 = await q.put({ identity: { role: "collector", id: 7 }, bytes: BYTES, provenance: PROV });
  check("R1 non-string id is invalid_identity", !s4.ok && s4.reason === REASONS.INVALID_IDENTITY, s4);
  const s5 = await q.put({ identity: { role: "collector", id: "gha-collector-1\n" }, bytes: BYTES, provenance: PROV });
  check("R1 id with a control character is invalid_identity", !s5.ok && s5.reason === REASONS.INVALID_IDENTITY, s5);
  const s6 = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: victim });
  check("R1 valid id claiming another collector: collector_mismatch", !s6.ok && s6.reason === REASONS.COLLECTOR_MISMATCH, s6);
  check("R1 nothing stored by any spoofing attempt", NOT_STORED(objects, manifest), objects.keys());
}

// Finding 2: read hashes, verifies and returns one copy; adapter bytes are read once.
{
  const objects = memoryObjects(), manifest = memoryManifest();
  const w = await createQuarantine({ objects, manifest, authorize: defaultQuarantinePolicy, now: () => NOW }).put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  let bytesReads = 0;
  const getterObjects = { ...objects, async get(k) { const s0 = await objects.get(k); return { customMetadata: s0.customMetadata, get bytes() { return bytesReads++ < 1 ? s0.bytes : enc("EVIL"); } }; } };
  const r1 = await createQuarantine({ objects: getterObjects, manifest, authorize: defaultQuarantinePolicy, now: () => NOW }).read({ identity: PROCESSOR, digest: w.digest });
  check("R2 adapter bytes getter that switches after the first read: verified bytes are returned", r1.ok && Buffer.from(r1.bytes).equals(Buffer.from(BYTES)) && bytesReads === 1, { r1, bytesReads });
  let shared;
  const sharingObjects = { ...objects, async get(k) { const s0 = await objects.get(k); shared = s0.bytes; return s0; } };
  const mutatingManifest = { ...manifest, async listProvenance(d) { shared.set(enc("EVIL")); return manifest.listProvenance(d); } };
  const r2 = await createQuarantine({ objects: sharingObjects, manifest: mutatingManifest, authorize: defaultQuarantinePolicy, now: () => NOW }).read({ identity: REVIEWER, digest: w.digest });
  check("R2 adapter buffer mutated after verification: returned bytes are the verified copy", r2.ok && Buffer.from(r2.bytes).equals(Buffer.from(BYTES)), r2);
  let gets = 0;
  const counting = { ...objects, async get(k) { gets++; return objects.get(k); } };
  await createQuarantine({ objects: counting, manifest, authorize: defaultQuarantinePolicy, now: () => NOW }).read({ identity: PROCESSOR, digest: w.digest });
  check("R2 read fetches the object once", gets === 1, gets);
}

// Finding 3 and 8: provenance, expect and identity are snapshotted from own data properties.
{
  const { q, objects, manifest } = mk();
  for (const [field, bad] of [["repository", "o/r\nfake/repo"], ["commit", "not-a-sha"], ["artifact", "../../../etc/passwd"], ["collector", "victim"], ["workflow", " spoofed\n"], ["run_attempt", "1; DROP TABLE"]]) {
    const r = await q.put({ identity: COLLECTOR, bytes: enc("getter-" + field), provenance: withGetter(PROV, field, PROV[field], bad, 4) });
    check(`R3 provenance getter on ${field} is refused (invalid_provenance)`, !r.ok && r.reason === REASONS.INVALID_PROVENANCE, r);
  }
  const ownKeysThrows = new Proxy({ ...PROV }, { ownKeys() { throw new Error("boom"); } });
  const r1 = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: ownKeysThrows });
  check("R3 provenance Proxy whose ownKeys throws: invalid_provenance", !r1.ok && r1.reason === REASONS.INVALID_PROVENANCE, r1);
  let descReads = 0;
  const shifting = new Proxy({ ...PROV }, { getOwnPropertyDescriptor(t, k) { const d = Reflect.getOwnPropertyDescriptor(t, k); if (k === "repository" && descReads++ > 0) d.value = "o/r\nx"; return d; } });
  const r2 = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: shifting });
  check("R3 provenance Proxy is read once: the stored row is what was validated", r2.ok && manifest.allProvenance().at(-1).repository === PROV.repository && descReads === 1, { r2, descReads });
  const sym = { ...PROV, [Symbol("x")]: 1 };
  const r3 = await q.put({ identity: COLLECTOR, bytes: OTHER, provenance: sym });
  check("R3 symbol-keyed provenance property: invalid_provenance", !r3.ok && r3.reason === REASONS.INVALID_PROVENANCE, r3);
  const hidden = { ...PROV }; Object.defineProperty(hidden, "evil", { value: 1, enumerable: false });
  const r4 = await q.put({ identity: COLLECTOR, bytes: OTHER, provenance: hidden });
  check("R3 non-enumerable extra provenance key: invalid_provenance", !r4.ok && r4.reason === REASONS.INVALID_PROVENANCE, r4);
  class Prov { constructor() { Object.assign(this, PROV); } }
  const r5 = await q.put({ identity: COLLECTOR, bytes: OTHER, provenance: new Prov() });
  check("R3 class-instance provenance: invalid_provenance", !r5.ok && r5.reason === REASONS.INVALID_PROVENANCE, r5);
  const nullProto = Object.assign(Object.create(null), PROV, { run_attempt: 7 });
  const r6 = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: nullProto });
  check("R3 null-prototype provenance with own data properties is accepted", r6.ok, r6);
  for (const [name, p] of [["NUL in repository", { ...PROV, repository: "o/r\u0000" }], ["DEL in workflow", { ...PROV, workflow: "ci\u007f" }], ["C1 in artifact", { ...PROV, artifact: "a\u0085" }], ["newline in run_id", { ...PROV, run_id: "1\n" }]]) {
    const r = await q.put({ identity: COLLECTOR, bytes: OTHER, provenance: p });
    check(`R3 control character rejected: ${name}`, !r.ok && r.reason === REASONS.INVALID_PROVENANCE, r);
  }
  const rk = await q.read({ identity: PROCESSOR, digest: "sha256:" + "0".repeat(64), expect: { get repository() { throw new Error("boom"); } } });
  check("R3 expect getter that throws: invalid_expect", !rk.ok && rk.reason === REASONS.INVALID_EXPECT, rk);
  const rk2 = await q.read({ identity: PROCESSOR, digest: "sha256:" + "0".repeat(64), expect: new Proxy({}, { ownKeys() { throw new Error("boom"); } }) });
  check("R3 expect Proxy that throws: invalid_expect", !rk2.ok && rk2.reason === REASONS.INVALID_EXPECT, rk2);
  const ri = await q.read({ identity: { get role() { throw new Error("boom"); }, id: "x" }, digest: "sha256:" + "0".repeat(64) });
  check("R3 identity role getter that throws: invalid_identity", !ri.ok && ri.reason === REASONS.INVALID_IDENTITY, ri);
  const ri2 = await q.read({ identity: new Proxy({ ...PROCESSOR }, { ownKeys() { throw new Error("boom"); } }), digest: "sha256:" + "0".repeat(64) });
  check("R3 identity Proxy that throws: invalid_identity", !ri2.ok && ri2.reason === REASONS.INVALID_IDENTITY, ri2);
  const hex = await hexOf(BYTES);
  const expected = "prov_" + (await sha256Hex(enc(JSON.stringify([hex, PROV.repository, PROV.commit, PROV.run_id, PROV.run_attempt, PROV.artifact])))).slice(0, 32);
  check("R3 provenance_id hashes the JSON array of the tuple", r6.provenance_id !== undefined && (await provenanceId(hex, validateProvenance(PROV).value)) === expected, expected);
}
{
  const { q, objects, manifest } = mk();
  const inherited = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: Object.create(PROV) });
  check("R8 inherited-only provenance: invalid_provenance", !inherited.ok && inherited.reason === REASONS.INVALID_PROVENANCE, inherited);
  const proto = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: JSON.parse('{"__proto__":{"x":1},"repository":"o/r"}') });
  check("R8 own __proto__ key from JSON.parse: invalid_provenance", !proto.ok && proto.reason === REASONS.INVALID_PROVENANCE, proto);
  const noAttempt = { ...PROV }; delete noAttempt.run_attempt;
  const noRole = { id: "gha-collector-1" };
  let polluted, pollutedId;
  try {
    Object.prototype.run_attempt = 5; // eslint-disable-line no-extend-native
    Object.prototype.role = "collector"; // eslint-disable-line no-extend-native
    polluted = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: noAttempt });
    pollutedId = await q.put({ identity: noRole, bytes: BYTES, provenance: PROV });
  } finally {
    delete Object.prototype.run_attempt;
    delete Object.prototype.role;
  }
  check("R8 polluted Object.prototype.run_attempt does not supply the field", !polluted.ok && polluted.reason === REASONS.INVALID_PROVENANCE, polluted);
  check("R8 polluted Object.prototype.role does not supply an identity role", !pollutedId.ok && pollutedId.reason === REASONS.DENIED, pollutedId);
  check("R8 prototype pollution cleaned up", !("run_attempt" in {}) && !("role" in {}));
  check("R8 nothing stored", NOT_STORED(objects, manifest));
}

// Finding 4: put and read never throw or reject.
{
  const { q, objects, manifest } = mk();
  await neverThrows("put()", () => q.put());
  await neverThrows("put(null)", () => q.put(null));
  await neverThrows("put(42)", () => q.put(42));
  await neverThrows("read()", () => q.read());
  await neverThrows("read(null)", () => q.read(null));
  const throwingArgs = { get identity() { throw new Error("boom"); } };
  const ta = await neverThrows("argument getter that throws", () => q.put(throwingArgs));
  check("R4 argument getter that throws: store_error internal_error (no message)", ta && ta.reason === REASONS.STORE_ERROR && ta.detail === STORE_ERROR_DETAILS.INTERNAL, ta);
  const sab = new Uint8Array(new SharedArrayBuffer(4));
  const rs = await neverThrows("SharedArrayBuffer-backed view", () => q.put({ identity: COLLECTOR, bytes: sab, provenance: PROV }));
  check("R4 SharedArrayBuffer-backed view: invalid_bytes", rs && rs.reason === REASONS.INVALID_BYTES, rs);
  const rs2 = await neverThrows("bare SharedArrayBuffer", () => q.put({ identity: COLLECTOR, bytes: new SharedArrayBuffer(4), provenance: PROV }));
  check("R4 bare SharedArrayBuffer: invalid_bytes", rs2 && rs2.reason === REASONS.INVALID_BYTES, rs2);
  for (const [name, b] of [["Uint16Array", new Uint16Array(2)], ["DataView", new DataView(new ArrayBuffer(2))], ["Proxy around Uint8Array", new Proxy(new Uint8Array(2), {})], ["fake Uint8Array", Object.create(Uint8Array.prototype)], ["array of numbers", [1, 2]], ["Node Buffer-like object", { buffer: new ArrayBuffer(2), byteLength: 2 }]]) {
    const r = await neverThrows(`bytes ${name}`, () => q.put({ identity: COLLECTOR, bytes: b, provenance: PROV }));
    check(`R4 ${name} body: invalid_bytes`, r && r.reason === REASONS.INVALID_BYTES, r);
  }
  check("R4 nothing stored by malformed bodies", NOT_STORED(objects, manifest));
  const clockThrows = mk({ now: () => { throw new Error("clock"); } });
  const rc = await neverThrows("now() throws", () => clockThrows.q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV }));
  check("R4 throwing clock: store_error clock_error, nothing stored", rc && rc.reason === REASONS.STORE_ERROR && rc.detail === STORE_ERROR_DETAILS.CLOCK && NOT_STORED(clockThrows.objects, clockThrows.manifest), rc);
  const clockBad = mk({ now: () => 0 });
  const rc2 = await neverThrows("now() returns a non-string", () => clockBad.q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV }));
  check("R4 non-string clock: store_error clock_error", rc2 && rc2.detail === STORE_ERROR_DETAILS.CLOCK, rc2);
  const badObjects = { ...memoryObjects(), async get() { return { get bytes() { throw new Error("boom"); }, customMetadata: {} }; } };
  const bHex = await hexOf(BYTES);
  const m = memoryManifest(); m.setObjectRow({ digest: "sha256:" + bHex, key: keyFor(bHex), size: BYTES.byteLength });
  const rb = await neverThrows("adapter bytes getter throws", () => createQuarantine({ objects: badObjects, manifest: m, authorize: defaultQuarantinePolicy, now: () => NOW }).read({ identity: PROCESSOR, digest: "sha256:" + bHex }));
  check("R4 adapter object whose bytes getter throws: tampered", rb && rb.reason === REASONS.TAMPERED, rb);
}

// Finding 5: the caller's buffer is copied once at entry.
{
  const objects = memoryObjects(), manifest = memoryManifest();
  const body = enc("LEGIT-ARTIFACT");
  const legitHex = await hexOf(body);
  const laxMutating = { ...objects, put: (k, b, o) => { body.set(enc("POISON")); return objects.put(k, b, { ...o, sha256: undefined }); } };
  const q = createQuarantine({ objects: laxMutating, manifest, authorize: defaultQuarantinePolicy, now: () => NOW });
  const w = await q.put({ identity: COLLECTOR, bytes: body, provenance: PROV });
  const stored = await objects.get(keyFor(legitHex));
  check("R5 caller mutating its buffer during the put cannot change what is stored", w.ok && w.digest === "sha256:" + legitHex && Buffer.from(stored.bytes).equals(Buffer.from(enc("LEGIT-ARTIFACT"))), w);
  let passed;
  const spyObjects = { ...memoryObjects(), async put(k, b, o) { passed = b; return { key: k }; }, async get() { return null; } };
  const src = enc("abc");
  await createQuarantine({ objects: spyObjects, manifest: memoryManifest(), authorize: defaultQuarantinePolicy, now: () => NOW }).put({ identity: COLLECTOR, bytes: src, provenance: PROV });
  check("R5 the adapter receives a copy, not the caller's buffer", passed instanceof Uint8Array && passed !== src && passed.buffer !== src.buffer);
}

// Finding 6: maxBytes is validated at construction.
{
  const objects = memoryObjects(), manifest = memoryManifest();
  for (const bad of [NaN, "1", 0, -1, 1.5, Infinity, MAX_BYTES_HARD_CAP + 1, null]) {
    let err = null;
    try { createQuarantine({ objects, manifest, maxBytes: bad }); } catch (e) { err = e; }
    check(`R6 maxBytes ${String(bad)} throws RangeError at construction`, err instanceof RangeError, String(err));
  }
  let okCap = true;
  try { createQuarantine({ objects, manifest, maxBytes: MAX_BYTES_HARD_CAP }); createQuarantine({ objects, manifest, maxBytes: undefined }); } catch { okCap = false; }
  check("R6 maxBytes at the hard cap, and undefined (default), construct", okCap);
  check("R6 hard cap is 512 MiB", MAX_BYTES_HARD_CAP === 512 * 1024 * 1024);
  let nowErr = null;
  try { createQuarantine({ objects, manifest, now: "2026" }); } catch (e) { nowErr = e; }
  check("R6 non-function now throws TypeError at construction", nowErr instanceof TypeError);
}

// Finding 7: the ceiling and the sync rule apply to the DECLARED role, so authorize must bind it.
{
  const objects = memoryObjects(), manifest = memoryManifest();
  const w = await createQuarantine({ objects, manifest, authorize: defaultQuarantinePolicy, now: () => NOW }).put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const tokens = { "tok-sync": { role: "sync", id: "laptop-1" }, "tok-proc": { role: "processor", id: "intel-processor-1" } };
  const seen = [];
  const naive = (id, a) => { seen.push(id); return !!tokens[id.token]; }; // authenticates but trusts the declared role
  const bound = (id) => { const p = tokens[id.token]; return !!p && p.role === id.role && p.id === id.id; };
  const forged = { role: "processor", id: "intel-processor-1", token: "tok-sync" };
  const n1 = await createQuarantine({ objects, manifest, authorize: naive, now: () => NOW }).read({ identity: forged, digest: w.digest });
  check("R7 (documents the dependency) a sync credential declaring role processor passes the role ceiling when authorize trusts the declared role", n1.ok, n1);
  check("R7 authorize receives a frozen snapshot carrying extra identity keys", seen.length === 1 && Object.isFrozen(seen[0]) && seen[0].token === "tok-sync" && seen[0] !== forged);
  const b1 = await createQuarantine({ objects, manifest, authorize: bound, now: () => NOW }).read({ identity: forged, digest: w.digest });
  check("R7 an authorize that binds role and id to the credential refuses the forged role", !b1.ok && b1.reason === REASONS.DENIED, b1);
  const b2 = await createQuarantine({ objects, manifest, authorize: bound, now: () => NOW }).read({ identity: { ...PROCESSOR, token: "tok-proc" }, digest: w.digest });
  check("R7 the bound authorize admits the real processor", b2.ok, b2);
  const b3 = await createQuarantine({ objects, manifest, authorize: () => true, now: () => NOW }).read({ identity: { role: "sync", id: "laptop-1", token: "tok-sync" }, digest: w.digest });
  check("R7 an honestly declared sync role is refused whatever authorize says", !b3.ok && b3.reason === REASONS.LOCAL_CLIENT_DENIED, b3);
}

// Finding 9: store_error never carries adapter text; log gets the raw error.
{
  const logged = [];
  const secretManifest = { ...memoryManifest(), async getObjectRow() { throw new Error("D1_ERROR: SELECT * FROM quarantine_objects WHERE token='s3cr3t'"); } };
  const q = createQuarantine({ objects: memoryObjects(), manifest: secretManifest, authorize: defaultQuarantinePolicy, now: () => NOW, log: (e) => logged.push(e) });
  const w = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const r = await q.read({ identity: PROCESSOR, digest: w.digest ?? "sha256:" + (await hexOf(BYTES)) });
  check("R9 put store_error detail is the fixed adapter_error", !w.ok && w.reason === REASONS.STORE_ERROR && w.detail === STORE_ERROR_DETAILS.ADAPTER && !JSON.stringify(w).includes("s3cr3t"), w);
  check("R9 read store_error detail is the fixed adapter_error", !r.ok && r.detail === STORE_ERROR_DETAILS.ADAPTER && !JSON.stringify(r).includes("s3cr3t"), r);
  check("R9 the raw adapter error goes to the injected log", logged.length === 2 && logged.every((e) => e.event === "store_error" && String(e.error.message).includes("D1_ERROR")), logged.map((e) => e.op));
  const throwingLog = createQuarantine({ objects: memoryObjects(), manifest: secretManifest, authorize: defaultQuarantinePolicy, now: () => NOW, log: () => { throw new Error("log down"); } });
  const t = await neverThrows("log callback throws", () => throwingLog.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV }));
  check("R9 a throwing log does not change the result", t && t.detail === STORE_ERROR_DETAILS.ADAPTER, t);
}

// Finding 10: incidents for missing, unregistered, collector_mismatch and digest_mismatch, with no bytes.
{
  const { q, objects, manifest } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  objects.remove(a.key);
  await q.read({ identity: PROCESSOR, digest: a.digest });
  const hexO = await hexOf(OTHER);
  objects.forcePut(keyFor(hexO), OTHER, { digest: "sha256:" + hexO, contract: "1" });
  await q.read({ identity: PROCESSOR, digest: "sha256:" + hexO });
  await q.put({ identity: COLLECTOR, bytes: enc("spoof"), provenance: { ...PROV, collector: "victim" } });
  await q.put({ identity: COLLECTOR, bytes: enc("decl"), provenance: { ...PROV, declared_digest: "sha256:" + "0".repeat(64) } });
  await q.read({ identity: PROCESSOR, digest: "sha256:" + "3".repeat(64) });
  const kinds = manifest.incidents().map((i) => i.kind);
  for (const k of [REASONS.MISSING, REASONS.UNREGISTERED, REASONS.COLLECTOR_MISMATCH, REASONS.DIGEST_MISMATCH]) check(`R10 ${k} is recorded as an incident`, kinds.includes(k), kinds);
  check("R10 not_found is not an incident", !manifest.incidents().some((i) => i.digest === "sha256:" + "3".repeat(64)));
  check("R10 incident rows carry only kind, digest, key, detail, recorded_at (no bytes)",
    manifest.incidents().every((i) => JSON.stringify(Object.keys(i)) === JSON.stringify(["kind", "digest", "key", "detail", "recorded_at"]) && typeof i.detail === "string"), manifest.incidents());
  check("R10 every incident kind is listed in INCIDENT_REASONS", kinds.every((k) => INCIDENT_REASONS.includes(k)), kinds);
}

// Finding 11: manifest UNIQUE races resolve to idempotent success or provenance_conflict.
{
  const uniqueRace = (concurrentRow) => {
    const inner = memoryManifest();
    let raced = false;
    return {
      inner,
      manifest: {
        ...inner,
        async insertProvenance(row) {
          if (!raced) { raced = true; await inner.insertProvenance({ ...row, ...concurrentRow }); }
          throw new Error("D1_ERROR: UNIQUE constraint failed: quarantine_provenance.provenance_id: SQLITE_CONSTRAINT");
        },
      },
    };
  };
  const same = uniqueRace({});
  const q1 = createQuarantine({ objects: memoryObjects(), manifest: same.manifest, authorize: defaultQuarantinePolicy, now: () => NOW });
  const r1 = await q1.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("R11 UNIQUE error after a concurrent identical insert: idempotent success", r1.ok && r1.provenance_created === false && same.inner.allProvenance().length === 1, r1);
  const diff = uniqueRace({ workflow: "other.yml" });
  const q2 = createQuarantine({ objects: memoryObjects(), manifest: diff.manifest, authorize: defaultQuarantinePolicy, now: () => NOW });
  const r2 = await q2.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("R11 UNIQUE error after a concurrent insert with another workflow: provenance_conflict", !r2.ok && r2.reason === REASONS.PROVENANCE_CONFLICT, r2);
  const failing = { ...memoryManifest(), async insertProvenance() { throw new Error("D1_ERROR: disk I/O"); } };
  const r3 = await createQuarantine({ objects: memoryObjects(), manifest: failing, authorize: defaultQuarantinePolicy, now: () => NOW }).put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("R11 insert failure with no row present: store_error", !r3.ok && r3.reason === REASONS.STORE_ERROR && r3.detail === STORE_ERROR_DETAILS.ADAPTER, r3);
  const objInner = memoryManifest(); let objRaced = false;
  const objRace = { ...objInner, async putObjectRow(row) { if (!objRaced) { objRaced = true; await objInner.putObjectRow(row); } throw new Error("UNIQUE constraint failed: quarantine_objects.digest"); } };
  const r4 = await createQuarantine({ objects: memoryObjects(), manifest: objRace, authorize: defaultQuarantinePolicy, now: () => NOW }).put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  check("R11 object-row UNIQUE race resolves by re-reading the row", r4.ok && objInner.objectRows().length === 1, r4);
  const { q } = mk();
  const [a, b] = await Promise.all([
    q.put({ identity: COLLECTOR, bytes: enc("R"), provenance: PROV }),
    q.put({ identity: COLLECTOR, bytes: enc("R"), provenance: { ...PROV, workflow: "other.yml" } }),
  ]);
  check("R11 concurrent puts of one tuple with different workflows: one wins, the other is provenance_conflict, nothing throws",
    [a, b].filter((r) => r.ok).length === 1 && [a, b].some((r) => r.reason === REASONS.PROVENANCE_CONFLICT), [a, b]);
}

/* ---------- contract file agrees with the module ---------- */
{
  const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/quarantine.v1.json"), "utf8"));
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check("contract version matches", contract.contract_version === QUARANTINE_CONTRACT_VERSION);
  check("contract key prefix and patterns match", contract.object.key_prefix === QUARANTINE_PREFIX && contract.object.key_pattern === PATTERNS.key && contract.object.digest_pattern === PATTERNS.digest);
  check("contract default size limit matches", contract.object.default_max_bytes === DEFAULT_MAX_BYTES);
  check("contract reasons match REASONS exactly", eq(contract.reasons, { ...REASONS }), { contract: contract.reasons, module: REASONS });
  check("REASONS is frozen", Object.isFrozen(REASONS));
  check("contract identities, local clients and actions match", eq(contract.identities, IDENTITIES) && eq(contract.local_client_identities, LOCAL_CLIENT_IDENTITIES) && eq(contract.actions, { ...ACTIONS }));
  check("contract policy map matches", eq(contract.policy, JSON.parse(JSON.stringify(POLICY))));
  check("contract provenance fields, required list and row identity match",
    eq(contract.provenance.field_order, PROVENANCE_FIELDS) && eq(contract.provenance.required, PROVENANCE_REQUIRED) && eq(contract.provenance.row_identity, PROVENANCE_TUPLE)
      && eq(Object.keys(contract.provenance.properties), PROVENANCE_FIELDS) && contract.provenance.additionalProperties === false);
  const patternFields = ["repository", "commit", "workflow", "run_id", "artifact", "collector"];
  check("contract provenance patterns match the module", patternFields.every((k) => contract.provenance.properties[k].pattern === PATTERNS[k]) && contract.provenance.properties.declared_digest.pattern === PATTERNS.digest);
  check("contract expect fields match", eq(contract.expect_fields, EXPECT_FIELDS));
  check("contract identity shape matches the module",
    eq(contract.identity.required, IDENTITY_REQUIRED) && eq(contract.identity.properties.role.enum, IDENTITIES) && contract.identity.properties.id.pattern === PATTERNS.identity_id);
  check("contract hard cap, store_error details and incident reasons match",
    contract.object.max_bytes_hard_cap === MAX_BYTES_HARD_CAP && eq((({ $comment, ...rest }) => rest)(contract.store_error_details), { ...STORE_ERROR_DETAILS }) && eq(contract.incident_reasons, INCIDENT_REASONS));
  check("every incident reason is a REASONS value", INCIDENT_REASONS.every((r) => Object.values(REASONS).includes(r)));
  check("contract provenance row columns cover every recorded field",
    PROVENANCE_FIELDS.every((f) => contract.manifest_tables.quarantine_provenance.includes(f)));
}

/* ---------- static: Worker-compatible, no network, docs rules ---------- */
{
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/quarantine.js"), "utf8");
  check("module has no node: imports and no require()", !/from\s+["']node:/.test(src) && !/import\(\s*["']node:/.test(src) && !/\brequire\s*\(/.test(src));
  check("module makes no network calls (no fetch, no connect, no WebSocket)", !/\bfetch\s*\(/.test(src) && !/\bconnect\s*\(/.test(src) && !/WebSocket/.test(src));
  check("module has no delete or overwrite path on the object store", !/\.delete\s*\(/.test(src.split("/* ---------------- adapters")[0]));
  check("module exposes only put and read on a quarantine", (() => { const { q } = mk(); return eq2(Object.keys(q).sort(), ["put", "read"]) && Object.isFrozen(q); })());
  const doc = fs.readFileSync(path.join(root, "docs/intel/quarantine.md"), "utf8");
  check("docs/intel/quarantine.md has no github.com links and no 'real-time' wording", !/github\.com/i.test(doc) && !/real[- ]time/i.test(doc));
  check("docs name every failure reason", Object.values(REASONS).every((r) => doc.includes("`" + r + "`")), Object.values(REASONS).filter((r) => !doc.includes("`" + r + "`")));
}
function eq2(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-quarantine checks passed`);
process.exit(nfail ? 1 : 0);
