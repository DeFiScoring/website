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
  createQuarantine, defaultQuarantinePolicy, memoryObjects, memoryManifest, r2Objects, sha256Hex, validateProvenance, keyFor,
} from "../tools/intel/lib/quarantine.js";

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
  const r = await q.read({ identity: "processor", digest: w.digest });
  check("processor reads the exact bytes back with provenance", r.ok && Buffer.from(r.bytes).equals(Buffer.from(BYTES)) && r.provenance.length === 1, r);
  const r2 = await q.read({ identity: "reviewer", digest: w.digest, expect: { repository: PROV.repository, commit: PROV.commit, run_id: 9000000001, run_attempt: 1, artifact: "intel-bundle" } });
  check("reviewer read with matching expected provenance succeeds", r2.ok, r2);
  r.bytes[0] = 0;
  const r3 = await q.read({ identity: "processor", digest: w.digest });
  check("returned bytes are a copy: mutating them does not change the stored object", r3.ok && r3.bytes[0] === BYTES[0]);
  const numeric = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, run_id: 9000000001 } });
  check("numeric run_id is normalised to the same string (idempotent)", numeric.ok && numeric.provenance_id === w.provenance_id && !numeric.provenance_created, numeric);
  const decl = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, run_attempt: 2, declared_digest: "sha256:" + hex } });
  check("a correct declared_digest is accepted", decl.ok && decl.provenance_created, decl);
  const ab = await q.put({ identity: "collector", bytes: BYTES.buffer.slice(0), provenance: { ...PROV, run_attempt: 3 } });
  check("ArrayBuffer input and a bare role string are accepted", ab.ok, ab);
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
  const r = await q.read({ identity: "processor", digest: a.digest });
  check("tampered bytes: read refuses with tampered", !r.ok && r.reason === REASONS.TAMPERED, r);
  check("tampered read returns no bytes and no provenance", r.bytes === undefined && r.provenance === undefined);
  check("tampered read is recorded as an incident", manifest.incidents().some((i) => i.kind === REASONS.TAMPERED && i.key === a.key));
}
{
  const { q, objects } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  objects.setMetadata(a.key, { digest: "sha256:" + "1".repeat(64), contract: "1" });
  const r = await q.read({ identity: "processor", digest: a.digest });
  check("metadata digest swapped: read refuses with metadata_mismatch, no bytes", !r.ok && r.reason === REASONS.METADATA_MISMATCH && r.bytes === undefined, r);
  objects.setMetadata(a.key, {});
  const r2 = await q.read({ identity: "processor", digest: a.digest });
  check("metadata digest absent: read refuses", !r2.ok && r2.reason === REASONS.METADATA_MISMATCH, r2);
}
{
  // Bytes from another valid object copied under this key: hash disagrees with the key.
  const { q, objects } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const b = await q.put({ identity: COLLECTOR, bytes: OTHER, provenance: PROV });
  objects.forcePut(a.key, OTHER, { digest: b.digest, contract: "1" });
  const r = await q.read({ identity: "processor", digest: a.digest });
  check("another object's bytes and metadata copied under a key: tampered", !r.ok && r.reason === REASONS.TAMPERED, r);
}
{
  const { q, manifest } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  manifest.setObjectRow({ ...manifest.objectRows()[0], size: 1 });
  const r = await q.read({ identity: "processor", digest: a.digest });
  check("manifest row size disagreeing with the object: tampered", !r.ok && r.reason === REASONS.TAMPERED, r);
}
{
  const { q, objects } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  objects.remove(a.key);
  const r = await q.read({ identity: "processor", digest: a.digest });
  check("object missing but manifest row present: missing", !r.ok && r.reason === REASONS.MISSING, r);
  const nf = await q.read({ identity: "processor", digest: "sha256:" + "2".repeat(64) });
  check("unknown digest: not_found", !nf.ok && nf.reason === REASONS.NOT_FOUND, nf);
  const hex = await hexOf(OTHER);
  objects.forcePut(keyFor(hex), OTHER, { digest: "sha256:" + hex, contract: "1" });
  const un = await q.read({ identity: "processor", digest: "sha256:" + hex });
  check("object present without a manifest row (not written through quarantine): unregistered", !un.ok && un.reason === REASONS.UNREGISTERED && un.bytes === undefined, un);
}

/* ---------- provenance mismatch on read ---------- */
{
  const { q } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: { ...PROV, run_id: "9000000002", run_attempt: 2 } });
  const wrongCommit = await q.read({ identity: "processor", digest: a.digest, expect: { commit: "b".repeat(40) } });
  check("expected commit not recorded: provenance_mismatch, no bytes", !wrongCommit.ok && wrongCommit.reason === REASONS.PROVENANCE_MISMATCH && wrongCommit.bytes === undefined, wrongCommit);
  const wrongAttempt = await q.read({ identity: "processor", digest: a.digest, expect: { run_id: "9000000001", run_attempt: 2 } });
  check("fields from two different rows do not combine: run 1 attempt 2 is a mismatch", !wrongAttempt.ok && wrongAttempt.reason === REASONS.PROVENANCE_MISMATCH, wrongAttempt);
  const ok2 = await q.read({ identity: "processor", digest: a.digest, expect: { run_id: "9000000002", run_attempt: 2 } });
  check("expect matching the second recorded row succeeds", ok2.ok && ok2.provenance.length === 2, ok2);
  const wrongRepo = await q.read({ identity: "processor", digest: a.digest, expect: { repository: "DeFiScoring/other" } });
  check("expected repository not recorded: provenance_mismatch", !wrongRepo.ok && wrongRepo.reason === REASONS.PROVENANCE_MISMATCH);
  const extra = await q.read({ identity: "processor", digest: a.digest, expect: { commit: PROV.commit, branch: "main" } });
  check("unknown field in expect is invalid_expect", !extra.ok && extra.reason === REASONS.INVALID_EXPECT, extra);
  const empty = await q.read({ identity: "processor", digest: a.digest, expect: {} });
  check("empty expect object is invalid_expect", !empty.ok && empty.reason === REASONS.INVALID_EXPECT, empty);
  const strAttempt = await q.read({ identity: "processor", digest: a.digest, expect: { run_attempt: "1" } });
  check("string run_attempt in expect is invalid_expect (no type coercion)", !strAttempt.ok && strAttempt.reason === REASONS.INVALID_EXPECT, strAttempt);
}

/* ---------- access control ---------- */
{
  const allowAll = () => true;
  const { q } = mk({ authorize: allowAll });
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const s = await q.read({ identity: "sync", digest: a.digest });
  check("sync (local client) refused even with a permissive authorize, distinct reason", !s.ok && s.reason === REASONS.LOCAL_CLIENT_DENIED && s.bytes === undefined, s);
  const s2 = await q.read({ identity: { role: "sync", id: "laptop-1" }, digest: a.digest });
  check("sync identity object refused the same way", !s2.ok && s2.reason === REASONS.LOCAL_CLIENT_DENIED, s2);
  const sw = await q.put({ identity: "sync", bytes: OTHER, provenance: PROV });
  check("sync cannot write either", !sw.ok && sw.reason === REASONS.LOCAL_CLIENT_DENIED, sw);
  const rel = await q.read({ identity: "release", digest: a.digest });
  check("release refused even with a permissive authorize (policy ceiling)", !rel.ok && rel.reason === REASONS.DENIED, rel);
  const pw = await q.put({ identity: "processor", bytes: OTHER, provenance: PROV });
  check("processor cannot write even with a permissive authorize", !pw.ok && pw.reason === REASONS.DENIED, pw);
  const cr = await q.read({ identity: COLLECTOR, digest: a.digest });
  check("collector cannot read even with a permissive authorize", !cr.ok && cr.reason === REASONS.DENIED, cr);
}
{
  const { q } = mk();
  const a = await q.put({ identity: COLLECTOR, bytes: BYTES, provenance: PROV });
  const cases = [
    ["release read (default policy)", await q.read({ identity: "release", digest: a.digest }), REASONS.DENIED],
    ["sync read (default policy)", await q.read({ identity: "sync", digest: a.digest }), REASONS.LOCAL_CLIENT_DENIED],
    ["collector read (default policy)", await q.read({ identity: "collector", digest: a.digest }), REASONS.DENIED],
    ["processor write (default policy)", await q.put({ identity: "processor", bytes: OTHER, provenance: PROV }), REASONS.DENIED],
    ["reviewer write (default policy)", await q.put({ identity: "reviewer", bytes: OTHER, provenance: PROV }), REASONS.DENIED],
    ["unknown identity", await q.read({ identity: "admin", digest: a.digest }), REASONS.DENIED],
    ["no identity", await q.read({ digest: a.digest }), REASONS.DENIED],
    ["identity object without role", await q.read({ identity: { id: "x" }, digest: a.digest }), REASONS.DENIED],
    ["prototype key as identity", await q.read({ identity: "__proto__", digest: a.digest }), REASONS.DENIED],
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
  const r = await q.read({ identity: "processor", digest: "sha256:" + (await hexOf(BYTES)) });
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
  await spy.read({ identity: "processor", digest: "sha256:" + "0".repeat(64) });
  await spy.read({ identity: "sync", digest: "sha256:" + "0".repeat(64) });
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
    const r = await q.read({ identity: "processor", digest: d });
    check(`malformed digest rejected: ${JSON.stringify(d)?.slice(0, 40)}`, !r.ok && r.reason === REASONS.INVALID_DIGEST && r.bytes === undefined, r);
  }
}

/* ---------- store errors never throw ---------- */
{
  const objects = memoryObjects();
  const broken = { ...memoryManifest(), async getObjectRow() { throw new Error("D1 unavailable"); } };
  const q = createQuarantine({ objects, manifest: broken, authorize: defaultQuarantinePolicy, now: () => NOW });
  const r = await q.read({ identity: "processor", digest: "sha256:" + "0".repeat(64) });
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
