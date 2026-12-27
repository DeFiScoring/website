/* Immutable evidence store (#196): content addressing, create-only writes,
 * redaction before write, verify-on-read, tombstoned expiry and the
 * "no evidence, no publication" rule. Fake R2 and fake D1 manifest; offline.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as store from "../worker/lib/evidence-store.js";
import {
  OBJECT_CLASSES, OBJECT_STATE, READ_STATE, REFERENCE_AVAILABILITY,
  putObject, readObject, publicReference, expire, publishWithEvidence, objectKey,
  freezeReplayManifest, verifyReplayManifest, REPLAY_MANIFEST_FORMAT,
} from "../worker/lib/evidence-store.js";
import { createFakeR2 } from "./lib/fake-r2.mjs";
import { createR2EvidenceBucket } from "../worker/lib/evidence-runtime.js";
import { LICENCE_CLASSES, COMMITTABLE_LICENCE_CLASSES, licenceClassOf, isCommittable } from "../worker/lib/licence-class.js";
import { STORAGE_CLASS_FOR_LICENCE } from "../validation/lib/pit-archive.js";
import { createFakeEvidenceManifest } from "./lib/fake-evidence-manifest.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const NOW = "2026-11-30T12:00:00Z";
const mk = () => ({ bucket: createFakeR2(), manifest: createFakeEvidenceManifest() });
const ENV = {
  taxonomy_version: "1", evidence_type: "market_feed", sub_kind: "spot_price", source_id: "synthetic_feed",
  licence_id: "synthetic-v1", licence_class: "synthetic", observed_at: "2026-11-30T11:59:00Z", ingested_at: NOW,
  unit: "USD", value: "1.0002", status: "observed", raw_ref: null,
  locator: { method: "GET", host: "feed.synthetic.invalid", path: "/v1/price", query: [["asset", "synthetic-usd"]] },
};
const BODY = '{"asset":"synthetic-usd","price_usd":"1.0002","observed_at":"2026-11-30T11:59:00Z"}';
const REQ = { url: "https://feed.synthetic.invalid/v1/price?asset=synthetic-usd", method: "GET" };

/* ---------- identical bytes twice; one character different ---------- */
{
  const s = mk();
  const a = await putObject(s, { body: BODY, request: REQ, response_status: 200, envelope: ENV }, { now: NOW });
  const b = await putObject(s, { body: BODY, request: REQ, response_status: 200, envelope: ENV }, { now: NOW });
  check("first write is stored, content-addressed", a.state === OBJECT_STATE.STORED && a.key === objectKey("evidence", a.ref.slice(7)) && a.key.includes(a.ref.slice(7)), a);
  check("identical bytes written twice: one object, one manifest row", b.state === OBJECT_STATE.DUPLICATE && s.bucket.keys().length === 1 && s.manifest.all().length === 1, b);
  check("the duplicate write never calls put again", s.bucket.putCount.get(a.key) === 1);
  const c = await putObject(s, { body: BODY.replace("1.0002", "1.0003"), request: REQ, envelope: ENV }, { now: NOW });
  check("bytes differing by one character: two objects, two rows", c.state === OBJECT_STATE.STORED && c.ref !== a.ref && s.bucket.keys().length === 2 && s.manifest.all().length === 2);
  const row = s.manifest.all().find((r) => r.ref === a.ref);
  check("manifest row carries envelope fields, request identity and status", row.evidence_type === "market_feed" && row.source_id === "synthetic_feed" && row.request_identity === "GET feed.synthetic.invalid/v1/price?asset=synthetic-usd" && row.response_status === 200 && row.size === BODY.length, row);
}

/* ---------- another writer takes the key between head() and put() (#755) ---------- */
for (const [name, theirs, want] of [["the same bytes", BODY, "stored"], ["different bytes", BODY + " ", "write_failed"]]) {
  // An R2 binding whose conditional put loses the race: the key exists by then, so R2 returns null.
  const held = new Map(), enc = new TextEncoder();
  const r2 = {
    async head(k) { return held.has(k) ? {} : null; },
    async get(k) { const v = held.get(k); return v ? { arrayBuffer: async () => v.slice().buffer } : null; },
    async put(k) { held.set(k, enc.encode(theirs)); return null; },
    async delete(k) { held.delete(k); },
  };
  const s = { bucket: createR2EvidenceBucket(r2), manifest: createFakeEvidenceManifest() };
  const w = await putObject(s, { body: BODY, request: REQ, envelope: ENV }, { now: NOW });
  check(`lost create-only race, ${name} at the key → ${want}`, w.state === want && (want === "stored" || w.reason === "object_mismatch"), w);
  check(`lost create-only race, ${name}: ${want === "stored" ? "one manifest row, and the bytes read back" : "no manifest row"}`,
    want === "stored" ? s.manifest.all().length === 1 && (await readObject(s, w.ref)).state === READ_STATE.OK : s.manifest.all().length === 0, s.manifest.all());
  const p = await publishWithEvidence(s, ENV, { body: BODY, request: REQ }, { now: NOW });
  check(`lost create-only race, ${name}: the value is ${want === "stored" ? "published with its reference" : "withheld as unavailable"}`,
    want === "stored" ? p.envelope.value === ENV.value && p.envelope.raw_ref === w.ref : p.envelope.status === "unavailable" && p.envelope.value === null && p.envelope.raw_ref === null, p.envelope);
}

/* ---------- no overwrite or mutation path ---------- */
{
  const exported = Object.keys(store).filter((k) => typeof store[k] === "function").sort();
  check("the module exports no update/overwrite function",
    JSON.stringify(exported) === JSON.stringify(["expire", "freezeReplayManifest", "objectKey", "publicReference", "publishWithEvidence", "putObject", "readObject", "verifyReplayManifest"]), exported);
  check("no exported name suggests mutation", !exported.some((n) => /update|overwrite|replace|set|patch|mutate/i.test(n)));
}

/* ---------- a fake key in URL and headers ---------- */
{
  const FAKE = "FAKEKEY-0123456789abcdef";
  const s = mk();
  const r = await putObject(s, {
    body: BODY, request: { url: `https://feed.synthetic.invalid/v1/price?asset=synthetic-usd&apikey=${FAKE}`, method: "GET", headers: { "x-api-key": FAKE } },
    envelope: ENV, secrets: [FAKE],
  }, { now: NOW });
  const everything = JSON.stringify(s.manifest.all()) + s.bucket.keys().join() + s.bucket.keys().map((k) => s.bucket.rawText(k)).join();
  check("a request carrying a fake key is stored with the key redacted", r.state === OBJECT_STATE.STORED, r);
  check("the fake key is in neither the object, its key, nor the manifest row", !everything.includes(FAKE), everything.slice(0, 200));
  const echo = await putObject(s, { body: JSON.stringify({ ...JSON.parse(BODY), echo: FAKE }), request: REQ, envelope: ENV, secrets: [FAKE] }, { now: NOW });
  check("a response that echoes the key is rejected, not stored", echo.state === OBJECT_STATE.REJECTED && echo.reason === "credential_in_body", echo);
  const pattern = await putObject(s, { body: '{"token":"Bearer abcdefghijklmnop"}', envelope: ENV }, { now: NOW });
  check("a body matching a credential pattern is rejected", pattern.state === OBJECT_STATE.REJECTED, pattern);
  const wallet = await putObject(s, { body: BODY, envelope: ENV, wallet_scoped: true }, { now: NOW });
  check("wallet-scoped responses are not stored in M1", wallet.state === OBJECT_STATE.REJECTED && wallet.reason === "wallet_scoped_not_stored", wallet);
}

/* ---------- a known secret value, encoded or in the envelope (#1352) ---------- */
{
  const s = mk(), known = ["ab+Cd", "9_known=="].join("/"), pct = encodeURIComponent(known);
  const put = (x) => putObject(s, { body: BODY, request: REQ, envelope: ENV, secrets: [known], ...x }, { now: NOW });
  const got = [await put({ body: `echo ${pct}` }), await put({ body: JSON.stringify({ m: known }).replaceAll("/", "\\/") }), await put({ envelope: { ...ENV, definition: known } }),
    await put({ envelope: { ...ENV, definition: pct } }), await put({ request: { ...REQ, url: `https://node.synthetic.invalid/p/${pct}` } })];
  check("a known secret is refused in a body, an envelope or a request, encoded or not",
    got.map((r) => r.reason).join() === "credential_in_body,credential_in_body,credential_in_envelope,credential_in_envelope,credential_in_request", got);
  check("…and nothing is written", s.bucket.keys().length === 0 && s.manifest.all().length === 0, s.bucket.keys());
}

/* ---------- a key in a URL path echoed by a body or an envelope (#1352) ---------- */
{
  const K = ["SYNTHETIC", "path", "KEY-0123_456789"].join("");
  const A = "0x" + "1a".repeat(20);
  for (const v of ["v2", "v3"]) {
    const url = (seg) => `https://node.synthetic.invalid/${v}/${seg}`;
    const texts = (seg) => [JSON.stringify({ url: url(seg) }), JSON.stringify({ url: url(seg) }).replaceAll("/", "\\/"), JSON.stringify({ url: url(seg) + "?a=1" }), JSON.stringify({ url: url(seg) }).replaceAll("/", "\\u002f"), JSON.stringify({ m: JSON.stringify({ to: encodeURIComponent(url(seg)) }) }), `error from ${url(seg)} after 3 tries`, url(seg)];
    const s = mk();
    const bodies = [], envs = [];
    for (const t of texts(K)) {
      bodies.push(await putObject(s, { body: t, request: REQ, envelope: ENV }, { now: NOW }));
      envs.push(await putObject(s, { body: BODY, request: REQ, envelope: { ...ENV, definition: t } }, { now: NOW }));
    }
    check(`a body holding a /${v}/ key in a URL is refused in every form`, bodies.every((r) => r.state === OBJECT_STATE.REJECTED && r.reason === "credential_in_body"), bodies);
    check(`an envelope holding a /${v}/ key in a URL is refused in every form`, envs.every((r) => r.state === OBJECT_STATE.REJECTED && r.reason === "credential_in_envelope"), envs);
    check(`the /${v}/ refusals write no object and no manifest row`, s.bucket.keys().length === 0 && s.manifest.all().length === 0, s.bucket.keys());
    const ok = [];
    for (const t of texts(A)) ok.push(await putObject(s, { body: t, request: REQ, envelope: { ...ENV, definition: t } }, { now: NOW }));
    check(`the same forms with an address after /${v}/ are stored`, ok.every((r) => r.state === OBJECT_STATE.STORED), ok);
  }
}

/* ---------- write failure: observation unavailable, nothing published ---------- */
{
  const s = mk();
  s.bucket.failPuts(1);
  const p = await publishWithEvidence(s, ENV, { body: BODY, request: REQ }, { now: NOW });
  check("a bucket write failure publishes the observation as unavailable, value null",
    p.evidence.state === OBJECT_STATE.WRITE_FAILED && p.envelope.status === "unavailable" && p.envelope.value === null && p.envelope.raw_ref === null && p.envelope.reason.startsWith("evidence_write_failed"), p.envelope);
  check("no manifest row after a failed bucket write", s.manifest.all().length === 0);
  s.manifest.failInserts(1);
  const q = await publishWithEvidence(s, ENV, { body: BODY, request: REQ }, { now: NOW });
  check("a manifest write failure also withholds publication", q.envelope.status === "unavailable" && q.evidence.reason === "manifest_write_failed", q.evidence);
  const ok = await publishWithEvidence(s, ENV, { body: BODY, request: REQ }, { now: NOW });
  check("the retry completes the row without a second put", ok.envelope.raw_ref === ok.evidence.ref && ok.envelope.status === "observed" && s.manifest.all().length === 1 && s.bucket.putCount.get(ok.evidence.key) === 1, ok.evidence);
}

/* ---------- tampered object ---------- */
{
  const s = mk();
  const a = await putObject(s, { body: BODY, envelope: ENV }, { now: NOW });
  const good = await readObject(s, a.ref);
  check("an intact object reads back verified", good.state === READ_STATE.OK && new TextDecoder().decode(good.bytes) === BODY);
  s.bucket.tamper(a.key, (b) => { b[5] ^= 1; return b; });
  const bad = await readObject(s, a.ref);
  check("a tampered object fails hash verification and is not served", bad.state === READ_STATE.TAMPERED && bad.bytes === undefined, bad.state);
  check("an unknown ref is missing", (await readObject(s, "sha256:" + "0".repeat(64))).state === READ_STATE.MISSING);
}

/* ---------- mismatched bytes already at the content key (session 07, #490) ---------- */
{
  const s = mk();
  s.manifest.failInserts(1);
  const first = await putObject(s, { body: BODY, envelope: ENV }, { now: NOW });
  check("setup: bytes written, manifest insert failed, no row", first.reason === "manifest_write_failed" && s.manifest.all().length === 0 && s.bucket.keys().length === 1, first);
  const key = s.bucket.keys()[0];
  s.bucket.tamper(key, (b) => { b[3] ^= 1; return b; });
  const again = await putObject(s, { body: BODY, envelope: ENV }, { now: NOW });
  check("a write over mismatched bytes at its content key fails as object_mismatch, with no row and no overwrite",
    again.state === OBJECT_STATE.WRITE_FAILED && again.reason === "object_mismatch" && s.manifest.all().length === 0 && s.bucket.putCount.get(key) === 1, again);
  const pub = await publishWithEvidence(s, ENV, { body: BODY, request: REQ }, { now: NOW });
  check("publication over mismatched bytes is withheld (unavailable, value null)", pub.envelope.status === "unavailable" && pub.envelope.value === null && pub.evidence.reason === "object_mismatch", pub.evidence);
}

/* ---------- lifecycle deletion leaves a tombstone ---------- */
{
  const s = mk();
  const a = await putObject(s, { body: BODY, envelope: ENV }, { now: NOW });
  const e = await expire(s, a.ref, { rule: "evidence_raw:retention", reason: "past retention (#193)", now: "2027-12-01T00:00:00Z" });
  const row = s.manifest.all()[0];
  check("after lifecycle deletion the manifest row remains, expired, with rule and reason",
    e.ok && row.state === OBJECT_STATE.EXPIRED && row.tombstone_reason === "past retention (#193)" && row.tombstone_rule === "evidence_raw:retention", row);
  check("the bytes are gone", s.bucket.keys().length === 0);
  check("reading an expired ref reports expired", (await readObject(s, a.ref)).state === READ_STATE.EXPIRED);
  check("the public reference reports expired", (await publicReference(s, a.ref)).availability === REFERENCE_AVAILABILITY.EXPIRED);
  check("an expired hash is not silently re-created", (await putObject(s, { body: BODY, envelope: ENV }, { now: NOW })).reason === "expired_hash_not_rewritten");
  check("expiring twice reports already_expired", (await expire(s, a.ref, { rule: "x", reason: "y", now: NOW })).reason === "already_expired");
  let needs = false; try { await expire(s, a.ref, { now: NOW }); } catch { needs = true; }
  check("expire requires a rule and a reason", needs);
}

/* ---------- public reference never exposes restricted bytes ---------- */
{
  const s = mk();
  const open = await putObject(s, { body: BODY, envelope: ENV }, { now: NOW });
  const lic = await putObject(s, { body: BODY + " ", envelope: { ...ENV, licence_class: "vendor_terms_restricted", licence_id: "vendor-x" } }, { now: NOW });
  const r1 = await publicReference(s, open.ref), r2 = await publicReference(s, lic.ref);
  check("public reference: hash, source and times only", Object.keys(r1).sort().join() === "evidence_type,ingested_at,observed_at,ref,source_id,availability".split(",").sort().join(), Object.keys(r1));
  check("synthetic/open licence: available; vendor-restricted: restricted_by_licence", r1.availability === REFERENCE_AVAILABILITY.AVAILABLE && r2.availability === REFERENCE_AVAILABILITY.RESTRICTED, [r1.availability, r2.availability]);
}


/* ---------- replay-dataset manifests (#196 task 11) ---------- */
{
  const s = mk();
  const bodies = ["1.0001", "1.0002", "1.0003"].map((v) => BODY.replace("1.0002", v));
  const refs = [];
  for (const b of bodies) refs.push((await putObject(s, { body: b, request: REQ, envelope: ENV }, { now: NOW })).ref);
  const f1 = await freezeReplayManifest(s, { id: "fixture-replay-1", description: "synthetic", evidence_refs: refs }, { now: NOW });
  check("freezing verified members stores a content-addressed manifest under replay/",
    f1.state === OBJECT_STATE.STORED && f1.key.startsWith("replay/sha256/") && f1.count === 3 && /^sha256:[0-9a-f]{64}$/.test(f1.objects_hash), f1);
  const f2 = await freezeReplayManifest(s, { id: "fixture-replay-1", description: "synthetic", evidence_refs: [refs[2], refs[0], refs[1], refs[0]] }, { now: "2026-12-30T00:00:00Z" });
  check("the same members in another order (and later) give the identical manifest ref, as a duplicate no-op",
    f2.state === OBJECT_STATE.DUPLICATE && f2.ref === f1.ref && f2.objects_hash === f1.objects_hash && s.bucket.putCount.get(f1.key) === 1, f2);
  const body = JSON.parse(new TextDecoder().decode((await readObject(s, f1.ref)).bytes));
  check("manifest lists the exact evidence refs, sorted, with size, type, source and observed time",
    body.format === REPLAY_MANIFEST_FORMAT && JSON.stringify(body.objects.map((o) => o.ref)) === JSON.stringify([...refs].sort()) &&
    body.objects.every((o) => o.size > 0 && o.evidence_type === "market_feed" && o.source_id === "synthetic_feed" && o.observed_at === ENV.observed_at), body);
  const f3 = await freezeReplayManifest(s, { id: "fixture-replay-1", description: "synthetic", evidence_refs: refs.slice(0, 2) }, { now: NOW });
  check("a different member set gives a different manifest ref", f3.state === OBJECT_STATE.STORED && f3.ref !== f1.ref, f3);
  const v = await verifyReplayManifest(s, f1.ref);
  check("verify: an intact manifest and all members verify ok", v.ok && v.count === 3 && v.problems.length === 0 && v.id === "fixture-replay-1", v);
  check("verify: an evidence object is not a replay manifest", (await verifyReplayManifest(s, refs[0])).state === "not_a_replay_manifest");

  // Manifest cannot be overwritten: the store never issues a second put for
  // it, and bytes replaced out of band (the fake bucket, like R2 without the
  // adapter's condition, allows a raw put) are reported, never served.
  await s.bucket.put(f1.key, new TextEncoder().encode('{"format":"replay-manifest/1","objects":[]}'));
  const vf = await verifyReplayManifest(s, f1.ref);
  check("verify: manifest bytes replaced out of band are reported tampered", !vf.ok && vf.state === "manifest_tampered", vf);
  const again = await freezeReplayManifest(s, { id: "fixture-replay-1", description: "synthetic", evidence_refs: refs }, { now: NOW });
  // #755: a manifest row is reused only when the bucket bytes still hash to the ref.
  // Replaced bytes are withheld; the re-freeze still writes nothing.
  check("re-freezing never rewrites a frozen manifest (no store put, row unchanged)",
    again.state === OBJECT_STATE.WRITE_FAILED && again.reason === "manifest_object_mismatch" && again.ref === f1.ref &&
    s.bucket.putCount.get(f1.key) === 2 && s.manifest.all().filter((r) => r.cls === "replay").length === 2, { again, puts: s.bucket.putCount.get(f1.key) });
}
{
  const s = mk();
  const refs = [];
  for (const v of ["2.1", "2.2"]) refs.push((await putObject(s, { body: BODY.replace("1.0002", v), envelope: ENV }, { now: NOW })).ref);
  const f = await freezeReplayManifest(s, { id: "fixture-replay-2", evidence_refs: refs }, { now: NOW });
  const key1 = s.manifest.all().find((r) => r.ref === refs[1]).key;
  s.bucket.tamper(key1, (b) => { b[4] ^= 1; return b; });
  const v = await verifyReplayManifest(s, f.ref);
  check("verify detects a changed (tampered) member and names it", !v.ok && v.problems.length === 1 && v.problems[0].ref === refs[1] && v.problems[0].state === READ_STATE.TAMPERED, v);
  const t = await freezeReplayManifest(s, { id: "fixture-replay-3", evidence_refs: refs }, { now: NOW });
  check("freezing refuses a tampered member and reports it", t.state === OBJECT_STATE.REJECTED && t.reason === "members_unverified" && t.problems.some((p) => p.ref === refs[1] && p.state === READ_STATE.TAMPERED), t);
  await expire(s, refs[0], { rule: "evidence_raw:retention", reason: "past retention (#193)", now: "2027-12-01T00:00:00Z" });
  const e = await freezeReplayManifest(s, { id: "fixture-replay-4", evidence_refs: [refs[0]] }, { now: NOW });
  check("freezing refuses an expired (tombstoned) member", e.state === OBJECT_STATE.REJECTED && e.problems[0].state === READ_STATE.EXPIRED, e);
  const v2 = await verifyReplayManifest(s, f.ref);
  check("verify reports a member expired after freezing", !v2.ok && v2.problems.some((p) => p.ref === refs[0] && p.state === READ_STATE.EXPIRED), v2);
  const m = await freezeReplayManifest(s, { id: "fixture-replay-5", evidence_refs: ["sha256:" + "0".repeat(64)] }, { now: NOW });
  check("freezing refuses a missing member", m.state === OBJECT_STATE.REJECTED && m.problems[0].state === READ_STATE.MISSING, m);
  const nested = await freezeReplayManifest(s, { id: "fixture-replay-6", evidence_refs: [f.ref] }, { now: NOW });
  check("freezing refuses a member that is not an evidence/ object", nested.state === OBJECT_STATE.REJECTED && nested.problems[0].state === "not_evidence", nested);
}

/* ---------- prefixes and retention classes ---------- */
const doc = fs.readFileSync(path.join(root, "docs/data-contracts/evidence-store.md"), "utf8");
for (const [cls, c] of Object.entries(OBJECT_CLASSES)) {
  check(`prefix ${c.prefix} has a documented retention class`, doc.includes("`" + c.prefix + "`") && doc.includes("`" + c.retention_class + "`"), cls);
  check(`objectKey(${cls}) lands under ${c.prefix}`, objectKey(cls, "a".repeat(64)).startsWith(c.prefix + "sha256/aa/"));
}
check("no wrangler binding is added by this slice", !/"r2_buckets"/.test(fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8")));

/* ---------- expiry failures: tombstone first, adapter errors become stable reasons ---------- */
{
  const s = mk();
  const a = await putObject(s, { body: BODY, request: REQ, envelope: ENV }, { now: NOW });
  const opts = { rule: "evidence_raw:retention", reason: "past retention (#193)", now: "2027-12-01T00:00:00Z" };
  s.manifest.failTombstones(1);
  const t = await expire(s, a.ref, opts);
  check("a failed tombstone keeps the bytes and the stored row", t.ok === false && t.reason === "manifest_tombstone_failed" && !!(await s.bucket.head(a.key)) && (await readObject(s, a.ref)).state === READ_STATE.OK, t);
  s.bucket.failDeletes(1);
  const d = await expire(s, a.ref, opts);
  check("a failed byte delete leaves an expired row (never 'stored' without bytes)", d.ok === true && d.bytes_deleted === false && d.reason === "bucket_delete_failed" && (await readObject(s, a.ref)).state === READ_STATE.EXPIRED, d);
  const again = await expire(s, a.ref, opts);
  check("expiring again completes the pending delete", again.ok === true && again.reason === "pending_delete_completed" && !(await s.bucket.head(a.key)), again);
  check("…and a further call reports already_expired", (await expire(s, a.ref, opts)).reason === "already_expired");
  check("the tombstone kept rule and reason through the retries", s.manifest.all()[0].tombstone_rule === opts.rule && s.manifest.all()[0].tombstone_reason === opts.reason);
}

/* ---------- the same bytes under a second licence ---------- */
{
  const s = mk(), put = (store, licence_class, body = BODY) => putObject(store, { body, envelope: { ...ENV, licence_class, licence_id: "licence-x" } }, { now: NOW });
  const first = await put(s, "synthetic"), second = await put(s, "vendor_terms_restricted");
  check("bytes stored as open, delivered again under a restricted licence: refused, not counted as covered", first.state === OBJECT_STATE.STORED && second.state === OBJECT_STATE.REJECTED && second.reason === "licence_conflict", second);
  check("…an unknown licence is refused too; the same licence is a duplicate", (await put(s, undefined)).reason === "licence_conflict" && (await put(s, "synthetic")).state === OBJECT_STATE.DUPLICATE);
  const t = mk(); await put(t, "vendor_terms_restricted");
  check("…restricted twice is a duplicate", (await put(t, "vendor_terms_restricted")).state === OBJECT_STATE.DUPLICATE);
  const later = await put(t, "synthetic"), shown = await publicReference(t, later.ref);
  check("…restricted first, open later: a duplicate, and still shown as restricted", later.state === OBJECT_STATE.DUPLICATE && shown.availability === REFERENCE_AVAILABILITY.RESTRICTED, shown);
  const r = mk(); await put(r, "synthetic");
  let looked = false;
  const raced = { bucket: r.bucket, manifest: { get: async (ref) => { if (looked) return r.manifest.get(ref); looked = true; return null; }, insertIfAbsent: (row) => r.manifest.insertIfAbsent(row) } };
  check("…also when the open row appears between the look and the write", (await put(raced, "vendor_terms_restricted")).reason === "licence_conflict");
}

/* ---------- provisional licence classes (worker/lib/licence-class.js) ---------- */
check("five licence classes", Object.keys(LICENCE_CLASSES).length === 5, Object.keys(LICENCE_CLASSES));
check("committable classes are a subset of the classes", COMMITTABLE_LICENCE_CLASSES.every((c) => c in LICENCE_CLASSES));
check("restricted and unknown are never committable", !isCommittable("vendor_terms_restricted") && !isCommittable("unknown"));
check("an unrecognised class falls back to unknown (restricted)", licenceClassOf("cc0-ish") === "unknown" && !isCommittable("cc0-ish") && !isCommittable(undefined));
check("pit-archive (#245, on main) maps exactly these licence classes",
  JSON.stringify(Object.keys(STORAGE_CLASS_FOR_LICENCE).sort()) === JSON.stringify(Object.keys(LICENCE_CLASSES).sort()), Object.keys(STORAGE_CLASS_FOR_LICENCE));
check("pit-archive never keeps values for non-committable classes",
  Object.keys(LICENCE_CLASSES).filter((c) => !isCommittable(c)).every((c) => STORAGE_CLASS_FOR_LICENCE[c] === "hash_only"));

/* ---------- #755: a restored manifest over correct, absent, altered and expired objects ---------- */
{
  // Write four objects, snapshot the manifest (the "backup"), then change
  // the bucket underneath it, as a D1 restore to an earlier point would see.
  const s = mk();
  const bodies = ["correct", "absent", "altered", "expired"].map((k) => BODY.replace("synthetic-usd", "synthetic-" + k));
  const put = [];
  for (const b of bodies) put.push(await putObject(s, { body: b, request: REQ, envelope: ENV }, { now: NOW }));
  const [ok, gone, alt, exp] = put;
  await s.bucket.delete(gone.key);
  s.bucket.tamper(alt.key, (b) => { b[0] = b[0] ^ 1; return b; });
  await expire(s, exp.ref, { rule: "synthetic_retention", reason: "test" , now: NOW });
  const putsBefore = s.bucket.keys().map((k) => [k, s.bucket.putCount.get(k)]);
  const again = [];
  for (const b of bodies) again.push(await putObject(s, { body: b, request: REQ, envelope: ENV }, { now: NOW }));
  const [rOk, rGone, rAlt, rExp] = again;
  check("#755 restored manifest, matching bytes: reused as a duplicate", rOk.state === OBJECT_STATE.DUPLICATE, rOk);
  check("#755 restored manifest, object absent: withheld as manifest_object_missing", rGone.state === OBJECT_STATE.WRITE_FAILED && rGone.reason === "manifest_object_missing", rGone);
  check("#755 restored manifest, object altered: withheld as manifest_object_mismatch", rAlt.state === OBJECT_STATE.WRITE_FAILED && rAlt.reason === "manifest_object_mismatch", rAlt);
  check("#755 expired object: refused, never silently recreated", rExp.state === OBJECT_STATE.REJECTED && rExp.reason === "expired_hash_not_rewritten" && !s.bucket.keys().includes(exp.key), rExp);
  check("#755 missing and divergent reasons are distinct", rGone.reason !== rAlt.reason);
  check("#755 diagnosis writes nothing: no put, no recreated key, altered bytes left in place for reconciliation",
    JSON.stringify(s.bucket.keys().map((k) => [k, s.bucket.putCount.get(k)])) === JSON.stringify(putsBefore) && !s.bucket.keys().includes(gone.key)
      && (await readObject(s, alt.ref)).state === READ_STATE.TAMPERED);
  const pub = await publishWithEvidence(s, ENV, { body: bodies[1], request: REQ }, { now: NOW });
  check("#755 publishWithEvidence over a missing object publishes unavailable with the reason, value null",
    pub.envelope.status === "unavailable" && pub.envelope.value === null && pub.envelope.raw_ref === null && /manifest_object_missing/.test(pub.envelope.reason), pub.envelope);
  // A bucket that reports R2's stored checksum is compared without reading the body.
  const t = mk();
  const w = await putObject(t, { body: BODY, request: REQ, envelope: ENV }, { now: NOW });
  const hex = w.ref.slice(7);
  let gets = 0;
  const headWithSum = t.bucket.head, getCount = t.bucket.get;
  t.bucket.head = async (k) => { const h = await headWithSum(k); return h && { ...h, checksums: { sha256: Uint8Array.from(hex.match(/../g).map((x) => parseInt(x, 16))).buffer } }; };
  t.bucket.get = async (k) => { gets++; return getCount(k); };
  const d = await putObject(t, { body: BODY, request: REQ, envelope: ENV }, { now: NOW });
  check("#755 a stored R2 SHA-256 checksum is used when present (no body read)", d.state === OBJECT_STATE.DUPLICATE && gets === 0, { d, gets });
  t.bucket.head = async () => { throw new Error("injected R2 read failure"); };
  const e = await putObject(t, { body: BODY, request: REQ, envelope: ENV }, { now: NOW });
  check("#755 a bucket read failure withholds (bucket_read_failed), never reports a duplicate", e.state === OBJECT_STATE.WRITE_FAILED && e.reason === "bucket_read_failed", e);
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
