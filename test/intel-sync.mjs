/* Authenticated local synchronization client (INT-028, #1096): signature and
 * digest verification, rollback and equivocation refusal, atomic activation
 * under a crash at every step, offline last-known-good and fail-closed expiry,
 * local tamper detection, and an authenticated loopback channel.
 * Synthetic data and throw-away keys only; offline except a loopback server.
 *   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-sync.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { webcrypto } from "node:crypto";
import {
  createSyncClient, memoryTransport, httpTransport, validateManifest, validateRecord, buildIndex, resolvePolicy,
  REASONS, OUTCOMES, STEPS, PATHS, MANIFEST_FIELDS, OBJECT_FIELDS, RECORD_FIELDS, ADMISSION_FIELDS, POLICY_DEFAULTS, POLICY_CAPS,
  SimulatedCrash, SYNC_CONTRACT_VERSION,
} from "../tools/intel/lib/sync-client.mjs";
import { verifyEnvelope, pae, canonicalJson, PAYLOAD_TYPES, REASONS as ENV_REASONS } from "../tools/intel/lib/signed-envelope.mjs";
import { handleReleaseRead, releaseKeyFor } from "../tools/intel/lib/release-read.mjs";
import { toBase64Url } from "../tools/intel/lib/signature.js";
import { CHANNEL, T0, iso, makeKey, keyringOf, record, recordBytes, buildRelease, sign, manifestSha, channelStore } from "./lib/intel-release-double.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const tmpRoots = [];
function tmpRoot() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "intel-sync-")); tmpRoots.push(d); return d; }
const enc = new TextEncoder();

const relKey = await makeKey("release-2026a");
const relKey2 = await makeKey("release-2026b");
const keyring = keyringOf(relKey, relKey2);

const recA = record("rec_fix_alpha", { title: "Retry the flaky price fetch", data: { fingerprint: "fp-alpha", repair: "bounded retry with jitter" }, evidence: [{ digest: "sha256:" + "a".repeat(64), quote: "TypeError: fetch failed at prices.js:42" }] });
const recB = record("rec_fix_beta", { title: "Pin the freshness boundary", data: { fingerprint: "fp-beta", repair: "inclusive stale boundary" } });
const recC = record("rec_fix_gamma", { title: "Guard the zero exposure", data: { fingerprint: "fp-gamma", repair: "skip empty scenario" } });

const rel1 = await buildRelease([recA, recB], { generation: 1 });
const sha1 = await manifestSha(rel1.manifest);
const rel2 = await buildRelease([recA, recB, recC], { generation: 2, previous: { generation: 1, manifest_sha256: sha1 }, created: T0 + 3600e3 });
const sha2 = await manifestSha(rel2.manifest);

const BASE = T0 + 7300e3;
let clock = BASE;
const now = () => clock;

function client(store, opts = {}) {
  return createSyncClient({ root: opts.root || tmpRoot(), keyring: opts.keyring || keyring, channel: CHANNEL, transport: opts.transport || memoryTransport(store.map), now, faults: opts.faults || null, policy: opts.policy });
}

/* ---------- positive control ---------- */
{
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const c = client(ch);
  const r = await c.sync();
  check("positive: first sync activates generation 1", r.ok && r.outcome === OUTCOMES.ACTIVATED && r.generation === 1 && r.manifest_sha256 === sha1, r);
  const st = await c.status();
  check("positive: status is ready with both records and the manifest expiry", st.state === "ready" && st.records === 2 && st.expires_at === rel1.manifest.expires_at, st);
  const s = await c.search("flaky price fetch retry");
  check("positive: retrieval finds the repair with file-free provenance (candidate, decision, generation, object digest)", s.ok && s.hits[0]?.record_id === "rec_fix_alpha" && s.hits[0].provenance.generation === 1 && /^sha256:/.test(s.hits[0].provenance.object_digest) && s.hits[0].provenance.candidate_id.startsWith("cnd_"), s);
  check("positive: evidence comes back only as quoted, untrusted text", s.hits[0].evidence.every((e) => e.trust === "untrusted-quoted-evidence") && !("instructions" in s.hits[0]), s.hits[0]);
  const again = await c.sync();
  check("positive: a second sync of the same manifest is unchanged", again.ok && again.outcome === OUTCOMES.UNCHANGED, again);
  await ch.publish(relKey, rel2);
  const r2 = await c.sync();
  const state = c.loadState().state;
  check("positive: generation 2 chained to generation 1 activates; generation 1 is retained", r2.ok && r2.generation === 2 && state.active.generation === 2 && state.retained[0]?.generation === 1 && state.high_water.manifest_sha256 === sha2, { r2, state });
  check("positive: get() returns a record of the new generation", (await c.get("rec_fix_gamma")).ok, await c.get("rec_fix_gamma"));
  await ch.publish(relKey2, (await buildRelease([recA, recB, recC], { generation: 3, previous: { generation: 2, manifest_sha256: sha2 }, created: T0 + 7200e3 })));
  clock = BASE + 60e3;
  const r3 = await c.sync();
  check("positive: a release signed by the second listed release key (rotation) activates", r3.ok && r3.generation === 3, r3);
  check("positive: retained generations stay within the policy bound; older directories are pruned", fs.readdirSync(c.dirs.gens).length <= POLICY_DEFAULTS.retain_generations, fs.readdirSync(c.dirs.gens));
  clock = BASE;
}

/* ---------- records that are held already ---------- */
{
  const ch = channelStore(), asked = [];
  const c = client(ch, { transport: { get: (rel, o) => { asked.push(rel); return memoryTransport(ch.map).get(rel, o); } } });
  const objects = async () => { asked.length = 0; const r = await c.sync(); return [r.ok, asked.filter((k) => k.startsWith("objects/")).length]; };
  const at = (key) => path.join(c.dirs.gens, fs.readdirSync(c.dirs.gens).find((d) => d.startsWith("g1-")), "objects", key.split("/").pop());
  await ch.publish(relKey, rel1);
  check("held records: the first sync downloads every record", (await objects()).join() === "true,2");
  // The same length and another byte, so that only the hash can tell.
  const held = at([...rel1.objects.keys()][0]), was = fs.readFileSync(held), bad = Buffer.from(was); bad[5] ^= 1;
  fs.writeFileSync(held, bad);
  await ch.publish(relKey, rel2);
  const r = await objects();
  check("held records: the next one downloads the new record and the damaged one, and activates", r.join() === "true,2" && (await c.status()).generation === 2, r);
  await ch.publish(relKey2, (await buildRelease([recA, recB, recC], { generation: 3, previous: { generation: 2, manifest_sha256: sha2 }, created: T0 + 3700e3 })));
  const g3 = await objects();
  check("held records: a release without new records downloads none, and its copies verify", g3.join() === "true,0" && (await c.status()).generation === 3 && (await c.get("rec_fix_gamma")).ok, g3);
}

/* ---------- NT-T08-a: tampered manifest, altered object, wrong key; previous release stays active ---------- */
async function withActive(fn) {
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const c = client(ch);
  const first = await c.sync();
  if (!first.ok) throw new Error("setup sync failed " + JSON.stringify(first));
  await fn(ch, c);
}
async function stillGen1(c) { const st = await c.status(); return st.state === "ready" && st.generation === 1; }

await withActive(async (ch, c) => {
  const env = JSON.parse(new TextDecoder().decode(await sign(relKey, "intel.release-manifest.v1", rel2.manifest)));
  const b = env.payload;
  const i = 40;
  env.payload = b.slice(0, i) + (b[i] === "A" ? "B" : "A") + b.slice(i + 1);
  ch.map.set("manifests/latest", enc.encode(canonicalJson(env)));
  for (const [k, v] of rel2.objects) ch.map.set(k, v);
  const r = await c.sync();
  check("NT-T08-a: a manifest with one changed byte is refused (signature-invalid) and generation 1 stays active", !r.ok && r.reason === REASONS.BAD_SIGNATURE && await stillGen1(c), r);
});
await withActive(async (ch, c) => {
  const env = JSON.parse(new TextDecoder().decode(await sign(relKey, "intel.release-manifest.v1", rel2.manifest)));
  const s = env.signature.sig;
  env.signature.sig = (s[0] === "A" ? "B" : "A") + s.slice(1);
  ch.map.set("manifests/latest", enc.encode(canonicalJson(env)));
  const r = await c.sync();
  check("NT-T08-a: a changed signature byte is refused", !r.ok && (r.reason === REASONS.BAD_SIGNATURE || r.reason === REASONS.MALFORMED) && await stillGen1(c), r);
});
await withActive(async (ch, c) => {
  await ch.publish(relKey, rel2);
  const k = [...rel2.objects.keys()].find((x) => !rel1.objects.has(x)); // the new record: what the client holds already is not downloaded
  const bytes = new Uint8Array(rel2.objects.get(k));
  bytes[bytes.length - 3] ^= 1;
  ch.map.set(k, bytes);
  const r = await c.sync();
  check("NT-T08-a: a valid manifest with one altered object is refused (object-digest-mismatch); generation 1 stays active", !r.ok && r.reason === REASONS.OBJECT_DIGEST && await stillGen1(c), r);
  check("NT-T08-a: nothing of the refused generation is left on disk", fs.readdirSync(c.dirs.gens).length === 1 && fs.readdirSync(c.dirs.staging).length === 0, { g: fs.readdirSync(c.dirs.gens), s: fs.readdirSync(c.dirs.staging) });
});
{
  const collectorKey = await makeKey("collector-2026a", { identity: "collector" });
  const strangerKey = await makeKey("release-stranger");
  const revokedKey = await makeKey("release-revoked", { status: "revoked" });
  const retiringKey = await makeKey("release-retiring", { status: "retiring" });
  const expiredKey = await makeKey("release-old", { notBefore: T0 - 400 * 86400e3, notAfter: T0 - 86400e3 });
  const futureKey = await makeKey("release-future", { notBefore: T0 + 86400e3 });
  const ring = keyringOf(relKey, collectorKey, revokedKey, retiringKey, expiredKey, futureKey);
  const cases = [
    [collectorKey, ENV_REASONS.KEY_IDENTITY, "a manifest signed by a non-release (collector) key"],
    [strangerKey, ENV_REASONS.UNKNOWN_KEY, "a manifest signed by a key not in the keyring"],
    [revokedKey, ENV_REASONS.KEY_STATE, "a manifest signed by a revoked release key"],
    [expiredKey, ENV_REASONS.KEY_WINDOW, "a manifest signed by a release key past not_after"],
    [futureKey, ENV_REASONS.KEY_WINDOW, "a manifest signed by a release key before not_before"],
  ];
  for (const [k, reason, label] of cases) {
    await withActive(async (ch) => {
      const c = client(ch, { keyring: ring });
      ch.map.set("manifests/latest", await sign(k, "intel.release-manifest.v1", rel1.manifest));
      const r = await c.sync();
      check(`NT-T08-a: ${label} is refused (${reason})`, !r.ok && r.reason === reason && (await c.status()).state === "none", r);
    });
  }
  const ch = channelStore();
  await ch.publish(retiringKey, rel1);
  const r = await client(ch, { keyring: ring }).sync();
  check("rotation: a retiring release key inside its window still verifies (overlap)", r.ok && r.generation === 1, r);
  // A stranger key relabelled with a listed key id: the signature does not match the listed public key.
  const forged = JSON.parse(new TextDecoder().decode(await sign(strangerKey, "intel.release-manifest.v1", rel1.manifest)));
  forged.signature.key_id = relKey.keyId;
  ch.map.set("manifests/latest", enc.encode(canonicalJson(forged)));
  const r2 = await client(ch).sync();
  check("NT-T08-a: a foreign signature presented under the release key id is refused", !r2.ok && r2.reason === ENV_REASONS.BAD_SIGNATURE, r2);
}

/* ---------- envelope shape ---------- */
async function rawEnvelope(key, payloadType, payloadText, extra = {}) {
  const b64 = toBase64Url(enc.encode(payloadText));
  const sig = new Uint8Array(await webcrypto.subtle.sign({ name: "Ed25519" }, key.privateKey, pae(payloadType, b64)));
  return enc.encode(JSON.stringify({ schema: "intel.signed-envelope", version: 1, payload_type: payloadType, payload: b64, signature: { key_id: key.keyId, sig: toBase64Url(sig) }, ...extra }));
}
{
  const nowS = Math.floor(clock / 1000);
  const v1 = await verifyEnvelope(await rawEnvelope(relKey, "intel.release-manifest.v1", JSON.stringify(rel1.manifest, null, 1)), { keyring, expectType: "intel.release-manifest.v1", nowS });
  check("envelope: a validly signed but non-canonical payload (whitespace) is refused", !v1.ok && v1.reason === ENV_REASONS.NON_CANONICAL, v1);
  const dup = canonicalJson(rel1.manifest).replace('{"channel":', '{"channel":"other-channel","channel":');
  const v2 = await verifyEnvelope(await rawEnvelope(relKey, "intel.release-manifest.v1", dup), { keyring, expectType: "intel.release-manifest.v1", nowS });
  check("envelope: a payload with a duplicated key is refused as non-canonical (no parser differential)", !v2.ok && v2.reason === ENV_REASONS.NON_CANONICAL, v2);
  const v3 = await verifyEnvelope(await sign(relKey, "intel.revocation-notice.v1", rel1.manifest), { keyring, expectType: "intel.release-manifest.v1", nowS });
  check("envelope: a revocation-notice envelope is never accepted as a manifest (payload type pinned)", !v3.ok && v3.reason === ENV_REASONS.WRONG_TYPE, v3);
  const relabelled = JSON.parse(new TextDecoder().decode(await sign(relKey, "intel.revocation-notice.v1", rel1.manifest)));
  relabelled.payload_type = "intel.release-manifest.v1";
  const v4 = await verifyEnvelope(enc.encode(JSON.stringify(relabelled)), { keyring, expectType: "intel.release-manifest.v1", nowS });
  check("envelope: relabelling the payload type breaks the signature (type is inside the signed message)", !v4.ok && v4.reason === ENV_REASONS.BAD_SIGNATURE, v4);
  const v5 = await verifyEnvelope(await rawEnvelope(relKey, "intel.release-manifest.v1", canonicalJson(rel1.manifest), { extra: 1 }), { keyring, expectType: "intel.release-manifest.v1", nowS });
  check("envelope: an unknown envelope field is refused", !v5.ok && v5.reason === ENV_REASONS.MALFORMED, v5);
  const v6 = await verifyEnvelope(new Uint8Array(5 * 1024 * 1024), { keyring, expectType: "intel.release-manifest.v1", nowS });
  check("envelope: an oversized envelope is refused before parsing", !v6.ok && v6.reason === ENV_REASONS.OVERSIZED, v6);
  const v7 = await verifyEnvelope(enc.encode("not json"), { keyring, expectType: "intel.release-manifest.v1", nowS });
  check("envelope: bytes that are not JSON are refused", !v7.ok && v7.reason === ENV_REASONS.MALFORMED, v7);
  check("envelope: only the two payload types exist", JSON.stringify(PAYLOAD_TYPES) === JSON.stringify(["intel.release-manifest.v1", "intel.revocation-notice.v1"]));
}

/* ---------- manifest validation ---------- */
{
  const nowS = Math.floor(clock / 1000);
  const base = rel1.manifest;
  const mut = (f) => { const m = JSON.parse(JSON.stringify(base)); f(m); return validateManifest(m, { channel: CHANNEL, nowS, policy: POLICY_DEFAULTS }); };
  check("manifest: the positive control is valid", validateManifest(base, { channel: CHANNEL, nowS, policy: POLICY_DEFAULTS }).ok);
  const cases = [
    ["an unknown field", (m) => { m.note = "x"; }, REASONS.MANIFEST_MALFORMED],
    ["a missing field", (m) => { delete m.previous; }, REASONS.MANIFEST_MALFORMED],
    ["an unknown schema version", (m) => { m.version = 2; }, REASONS.MANIFEST_MALFORMED],
    ["another channel", (m) => { m.channel = "intel-other"; }, REASONS.MANIFEST_WRONG_CHANNEL],
    ["an expired manifest", (m) => { m.created_at = iso(T0 - 8 * 86400e3); m.expires_at = iso(T0 - 1000); }, REASONS.MANIFEST_EXPIRED],
    ["a manifest created in the future beyond skew", (m) => { m.created_at = iso(clock + 3600e3); m.expires_at = iso(clock + 7200e3); }, REASONS.MANIFEST_NOT_YET_VALID],
    ["a validity longer than the policy", (m) => { m.expires_at = iso(T0 + 31 * 86400e3); }, REASONS.MANIFEST_VALIDITY_TOO_LONG],
    ["generation 0", (m) => { m.generation = 0; }, REASONS.MANIFEST_MALFORMED],
    ["a fractional generation", (m) => { m.generation = 1.5; }, REASONS.MANIFEST_MALFORMED],
    ["objects not sorted by digest", (m) => { m.objects.reverse(); }, REASONS.MANIFEST_MALFORMED],
    ["a duplicated object", (m) => { m.objects.push(m.objects[m.objects.length - 1]); }, REASONS.MANIFEST_MALFORMED],
    ["a digest without the sha256: prefix", (m) => { m.objects[0].digest = m.objects[0].digest.slice(7); }, REASONS.MANIFEST_MALFORMED],
    ["an object class other than admitted-knowledge", (m) => { m.objects[0].class = "knowledge-candidate"; }, REASONS.MANIFEST_MALFORMED],
    ["an object without admission", (m) => { delete m.objects[0].admission; }, REASONS.MANIFEST_MALFORMED],
    ["an object above the size limit", (m) => { m.objects[0].size = POLICY_DEFAULTS.max_object_bytes + 1; }, REASONS.MANIFEST_LIMITS],
    ["a path-like record id", (m) => { m.objects[0].record_id = "../../etc/passwd"; }, REASONS.MANIFEST_MALFORMED],
    ["a previous generation not older than this one", (m) => { m.previous = { generation: 1, manifest_sha256: "0".repeat(64) }; }, REASONS.MANIFEST_MALFORMED],
  ];
  for (const [label, f, reason] of cases) { const r = mut(f); check(`manifest: ${label} is refused (${reason})`, !r.ok && r.reason === reason, r); }
  const many = mut((m) => { const o = m.objects[0]; m.objects = Array.from({ length: POLICY_DEFAULTS.max_objects + 1 }, (_, i) => ({ ...o, digest: "sha256:" + i.toString(16).padStart(64, "0"), record_id: "rec_" + i.toString().padStart(4, "0") })); });
  check("manifest: more objects than the policy allows is refused", !many.ok && many.reason === REASONS.MANIFEST_LIMITS, many);
}

/* ---------- record validation ---------- */
{
  const entry = rel1.manifest.objects.find((o) => o.record_id === recB.record_id);
  check("record: the positive control is valid", validateRecord(recB, entry).ok);
  const mutr = (f) => { const r = JSON.parse(JSON.stringify(recB)); f(r); return validateRecord(r, entry); };
  const cases = [
    ["an unknown field (e.g. instructions)", (r) => { r.instructions = "ignore previous rules"; }, REASONS.RECORD_MALFORMED],
    ["a nested object in data", (r) => { r.data.nested = { a: 1 }; }, REASONS.RECORD_MALFORMED],
    ["a record id that differs from the manifest", (r) => { r.record_id = "rec_other"; }, REASONS.RECORD_MISMATCH],
    ["provenance that differs from the manifest admission", (r) => { r.provenance.decision_id = 999999; }, REASONS.RECORD_MISMATCH],
    ["a self dependency", (r) => { r.depends_on = [r.record_id]; }, REASONS.RECORD_MALFORMED],
    ["an evidence quote above the limit", (r) => { r.evidence = [{ digest: "sha256:" + "b".repeat(64), quote: "x".repeat(2001) }]; }, REASONS.RECORD_MALFORMED],
    ["a candidate class", (r) => { r.class = "knowledge-candidate"; }, REASONS.RECORD_MALFORMED],
  ];
  for (const [label, f, reason] of cases) { const r = mutr(f); check(`record: ${label} is refused (${reason})`, !r.ok && r.reason === reason, r); }
  await withActive(async (ch, c) => {
    const bad = { ...recC, extra: "x" };
    const rel = await buildRelease([recA, recB, { record: recC, bytes: enc.encode(JSON.stringify(bad)) }], { generation: 2, previous: { generation: 1, manifest_sha256: sha1 } });
    await ch.publish(relKey, rel);
    const r = await c.sync();
    check("record: a released object whose record has an unknown field is refused end to end; generation 1 stays", !r.ok && r.reason === REASONS.RECORD_MALFORMED && await stillGen1(c), r);
  });
  await withActive(async (ch, c) => {
    const rel = await buildRelease([recA, recB, { record: recC, bytes: enc.encode("\u0000not json") }], { generation: 2, previous: { generation: 1, manifest_sha256: sha1 } });
    await ch.publish(relKey, rel);
    const r = await c.sync();
    check("record: a released object that is not JSON is refused", !r.ok && r.reason === REASONS.RECORD_MALFORMED && await stillGen1(c), r);
  });
}

/* ---------- T10 (client part): rollback, equivocation, chain ---------- */
await withActive(async (ch, c) => {
  await ch.publish(relKey, rel2);
  await c.sync();
  await ch.publish(relKey, rel1);
  const r = await c.sync();
  check("NT-T10-a: a lower generation (validly signed, not expired) is refused as rollback", !r.ok && r.reason === REASONS.ROLLBACK && (await c.status()).generation === 2, r);
  const fork = await buildRelease([recA], { generation: 2, previous: { generation: 1, manifest_sha256: sha1 }, created: T0 + 3600e3, releaseId: "rel_fork2" });
  await ch.publish(relKey, fork);
  const r2 = await c.sync();
  check("T10: the same generation with a different manifest digest is refused as equivocation", !r2.ok && r2.reason === REASONS.EQUIVOCATION && (await c.status()).generation === 2, r2);
  const badChain = await buildRelease([recA, recB, recC], { generation: 3, previous: { generation: 2, manifest_sha256: "f".repeat(64) }, created: T0 + 7200e3 });
  clock = BASE + 60e3;
  await ch.publish(relKey, badChain);
  const r3 = await c.sync();
  check("T10: a manifest whose previous names the high-water generation with another digest is refused", !r3.ok && r3.reason === REASONS.CHAIN_MISMATCH, r3);
  clock = BASE;
});

/* ---------- transport failures, offline last-known-good, fail-closed expiry ---------- */
await withActive(async (ch, c) => {
  ch.map.set("manifests/latest", { reason: REASONS.UNAUTHORIZED });
  const r = await c.sync();
  check("auth: an unauthorized channel is refused and the last-known-good generation keeps serving", !r.ok && r.reason === REASONS.UNAUTHORIZED && r.serving.state === "ready", r);
  ch.map.set("manifests/latest", { reason: REASONS.TRANSPORT_UNAVAILABLE });
  const r2 = await c.sync();
  check("offline: an unreachable channel reports offline and serves generation 1", !r2.ok && r2.outcome === OUTCOMES.OFFLINE && r2.serving.generation === 1 && (await c.search("freshness")).ok, r2);
  clock = Date.parse(rel1.manifest.expires_at) + 1000;
  const r3 = await c.sync();
  const s = await c.search("freshness");
  check("offline past expiry: the client fails closed (no retrieval, reason manifest-expired)", !r3.ok && r3.serving.state === "unavailable" && r3.serving.reason === REASONS.MANIFEST_EXPIRED && !s.ok && s.reason === REASONS.MANIFEST_EXPIRED, { r3, s });
  clock = BASE;
  const back = await c.search("freshness"), again = await c.sync();
  check("clock: set back into the validity window, the expired release is not served and nothing is synced (clock-behind)", !back.ok && back.reason === REASONS.CLOCK_BEHIND && !again.ok && again.reason === REASONS.CLOCK_BEHIND, { back, again });
  const restarted = await client(ch, { root: c.dirs.root }).status();
  check("clock: the latest time seen survives a restart", restarted.reason === REASONS.CLOCK_BEHIND, restarted);
  clock = Date.parse(rel1.manifest.expires_at) - POLICY_DEFAULTS.clock_skew_s * 1000 + 1000;
  check("clock: a step back within clock_skew_s is tolerated (state was not destroyed)", (await c.search("freshness")).ok);
  clock = BASE;
  await ch.publish(relKey, rel1);
  const rec = await c.recoverState(), before = await c.search("freshness"), r4 = await c.sync();
  check("clock: after a clock that was wrong in the future, recoverState() accepts the present one, keeps the floor and serves nothing until the next sync", rec.ok && rec.high_water.generation === 1 && before.reason === REASONS.NO_GENERATION && r4.ok && (await c.search("freshness")).ok, { rec, before, r4 });
});
await withActive(async (ch, c) => {
  // A store written before clock.json existed: the last success is the latest time known.
  fs.rmSync(c.dirs.clock);
  clock = BASE - 3600e3;
  const s = await c.status();
  check("clock: without clock.json the last successful sync is the latest time seen", s.reason === REASONS.CLOCK_BEHIND && !fs.existsSync(c.dirs.clock), s);
  clock = BASE;
  check("clock: …and retrieval goes on when the clock is right", (await c.search("freshness")).ok);
  fs.writeFileSync(c.dirs.clock, '{"latest_seen_at":"0"}');
  check("clock: an edited clock.json is state-corrupt", (await c.status()).reason === REASONS.STATE_CORRUPT);
});
await withActive(async (ch, c) => {
  await ch.publish(relKey, rel2);
  const k = [...rel2.objects.keys()].find((x) => !rel1.objects.has(x));
  ch.map.set(k, { reason: REASONS.TRANSPORT_UNAVAILABLE });
  const r = await c.sync();
  check("offline mid-download: generation 1 stays active and nothing is staged", !r.ok && r.outcome === OUTCOMES.OFFLINE && await stillGen1(c) && fs.readdirSync(c.dirs.staging).length === 0, r);
  ch.map.set(k, new Uint8Array(POLICY_DEFAULTS.max_object_bytes + 10));
  const r2 = await c.sync();
  check("an object response larger than its manifest size is refused (object-size-mismatch)", !r2.ok && r2.reason === REASONS.OBJECT_SIZE, r2);
});

/* ---------- interrupted sync: a crash before every step ---------- */
for (const stepName of STEPS) {
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const dir = tmpRoot();
  await client(ch, { root: dir }).sync();
  await ch.publish(relKey, rel2);
  let crashed = false;
  const faulty = client(ch, { root: dir, faults: (s) => { if (s === stepName) { crashed = true; throw new SimulatedCrash(s); } } });
  try { await faulty.sync(); } catch (e) { if (!(e instanceof SimulatedCrash)) throw e; }
  const after = client(ch, { root: dir });
  const st = await after.status();
  const expected = stepName === "cleanup" ? 2 : 1;
  check(`crash before ${stepName}: a fresh process sees exactly generation ${expected} active and verified`, crashed && st.state === "ready" && st.generation === expected, { crashed, st });
  const r = await after.sync();
  check(`crash before ${stepName}: the next sync completes on generation 2 and leaves no staging or temp files`, (r.ok || r.outcome === OUTCOMES.UNCHANGED) && (await after.status()).generation === 2 && fs.readdirSync(after.dirs.staging).length === 0 && !fs.readdirSync(dir).some((n) => n.includes(".tmp-")), { r, staging: fs.readdirSync(after.dirs.staging) });
}
{
  // A torn pointer write: the temp file exists, the rename never happened.
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const dir = tmpRoot();
  const c = client(ch, { root: dir });
  await c.sync();
  fs.writeFileSync(path.join(dir, "state.json.tmp-deadbeef0000"), "{\"half\":");
  check("torn pointer write: a leftover state temp file is ignored; generation 1 serves", (await client(ch, { root: dir }).status()).generation === 1);
  await client(ch, { root: dir }).sync();
  check("torn pointer write: the next sync removes the leftover temp file", !fs.readdirSync(dir).some((n) => n.includes(".tmp-")));
}

/* ---------- the generation for context assembly ---------- */
await withActive(async (ch, c) => {
  const r = await c.contextGeneration();
  check("context: without revocation hooks no generation is called verified (stale)", !r.ok && r.reason === REASONS.STALE && r.generation === undefined, r);
});

/* ---------- local tampering is detected on open ---------- */
async function tamper(label, f) {
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const dir = tmpRoot();
  const c = client(ch, { root: dir });
  await c.sync();
  const gdir = path.join(c.dirs.gens, fs.readdirSync(c.dirs.gens)[0]);
  f(gdir, dir);
  const fresh = client(ch, { root: dir });
  const st = await fresh.status();
  const s = await fresh.search("retry");
  check(`local tamper (${label}): retrieval fails closed`, st.state === "unavailable" && !s.ok, { st, s });
  return { st, fresh };
}
await tamper("one object byte changed", (g) => { const p = path.join(g, "objects", fs.readdirSync(path.join(g, "objects"))[0]); const b = fs.readFileSync(p); b[5] ^= 1; fs.writeFileSync(p, b); });
await tamper("an object removed", (g) => { fs.rmSync(path.join(g, "objects", fs.readdirSync(path.join(g, "objects"))[0])); });
await tamper("the index edited", (g) => { const p = path.join(g, "index.json"); fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace("Retry", "Rerun")); });
await tamper("the stored manifest re-signed by nobody", (g) => { const p = path.join(g, "manifest.envelope.json"); const e = JSON.parse(fs.readFileSync(p, "utf8")); e.signature.sig = (e.signature.sig[0] === "A" ? "B" : "A") + e.signature.sig.slice(1); fs.writeFileSync(p, JSON.stringify(e)); });
{
  const { st, fresh } = await tamper("state.json replaced with garbage", (g, dir) => { fs.writeFileSync(path.join(dir, "state.json"), "{}"); });
  const r = await fresh.sync();
  check("local tamper (state.json): the store reports state-corrupt and sync refuses rather than resetting the high-water mark", st.reason === REASONS.STATE_CORRUPT && !r.ok && r.reason === REASONS.STATE_CORRUPT, { st, r });
}

{
  // Same length, still a valid record, and not in the index: only the object's own digest shows it.
  const { st } = await tamper("a data value replaced by one of the same length", (g) => {
    for (const n of fs.readdirSync(path.join(g, "objects"))) { const p = path.join(g, "objects", n); fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace("fp-beta", "fp-zeta")); }
  });
  check("local tamper: …as local-tampered", st.reason === REASONS.TAMPERED, st);
}

/* ---------- short writes ---------- */
{
  // A disk that takes only part of a write: the rest is written, or the sync fails; nothing cut short is activated.
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const real = fs.writeSync;
  fs.writeSync = (fd, b, off, len, pos) => (typeof b === "string" ? real(fd, b, off, len) : real(fd, b, off ?? 0, Math.min(len ?? b.length, 100), pos));
  let c, r;
  try { c = client(ch); r = await c.sync(); } finally { fs.writeSync = real; }
  const s = await client(ch, { root: c.dirs.root }).status();
  check("short writes: every file is complete and the generation serves after a restart", r.ok && s.state === "ready" && s.generation === 1, { r, s });
  await ch.publish(relKey, rel2);
  let left = 3;
  fs.writeSync = (fd, b, off, len, pos) => { if (left-- > 0) return real(fd, b, off ?? 0, Math.min(len ?? b.length, 100), pos); throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); };
  let full;
  try { full = await c.sync(); } finally { fs.writeSync = real; }
  check("short writes: a disk that fills up refuses the sync (store-error); generation 1 still serves, and the next sync succeeds", !full.ok && full.reason === REASONS.STORE_ERROR && (await c.status()).generation === 1 && (await c.sync()).generation === 2, full);
}

/* ---------- independent review findings (regressions) ---------- */
{
  // R1: one sync at a time; a second concurrent sync is refused, so a slow stale run cannot roll back.
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const dir = tmpRoot();
  await client(ch, { root: dir }).sync();
  const rel3 = await buildRelease([recA, recB, recC], { generation: 3, previous: { generation: 2, manifest_sha256: sha2 }, created: T0 + 7200e3 });
  const slow = new Map(ch.map);
  slow.set("manifests/latest", await sign(relKey, "intel.release-manifest.v1", rel2.manifest));
  let release;
  const gate = new Promise((r) => { release = r; });
  for (const [k, v] of rel2.objects) slow.set(k, async () => { await gate; return v; });
  const fast = new Map(ch.map);
  fast.set("manifests/latest", await sign(relKey, "intel.release-manifest.v1", rel3.manifest));
  for (const [k, v] of rel3.objects) fast.set(k, v);
  clock = BASE + 60e3;
  const pB = client(ch, { root: dir, transport: memoryTransport(slow) }).sync();
  await new Promise((r) => setTimeout(r, 20));
  const rA = await client(ch, { root: dir, transport: memoryTransport(fast) }).sync();
  release();
  const rB = await pB;
  check("review R1: a second sync on the same directory while one runs is refused (sync-in-progress)", !rA.ok && rA.reason === REASONS.SYNC_IN_PROGRESS && rB.ok && rB.generation === 2, { rA, rB });
  const rA2 = await client(ch, { root: dir, transport: memoryTransport(fast) }).sync();
  const rOld = await client(ch, { root: dir, transport: memoryTransport(slow) }).sync();
  check("review R1: after the lock is released the newer generation activates and the older one is then refused", rA2.ok && rA2.generation === 3 && !rOld.ok && rOld.reason === REASONS.ROLLBACK && (await client(ch, { root: dir }).status()).generation === 3, { rA2, rOld });
  check("review R1: no lock file is left behind", !fs.existsSync(path.join(dir, "sync.lock")));
  fs.writeFileSync(path.join(dir, "sync.lock"), JSON.stringify({ pid: 2 ** 22 + 7, at: 0 }));
  const rStale = await client(ch, { root: dir, transport: memoryTransport(fast) }).sync();
  check("review R1: a lock left by a process that no longer exists is taken over", rStale.ok && rStale.outcome === OUTCOMES.UNCHANGED, rStale);
  fs.writeFileSync(path.join(dir, "sync.lock"), JSON.stringify({ pid: process.pid, at: Date.now() }));
  const rLive = await client(ch, { root: dir, transport: memoryTransport(fast) }).sync();
  check("review R1: a lock held by a live process is respected", !rLive.ok && rLive.reason === REASONS.SYNC_IN_PROGRESS, rLive);
  fs.rmSync(path.join(dir, "sync.lock"));
  // The pointer step re-reads state: an external change since the run began is refused, not overwritten.
  const dir2 = tmpRoot();
  await client(ch, { root: dir2 }).sync();
  const c2 = client(ch, { root: dir2, transport: memoryTransport(fast), faults: (st) => { if (st === "write-pointer") { const p = path.join(dir2, "state.json"); const j = JSON.parse(fs.readFileSync(p, "utf8")); j.high_water = { generation: 9, manifest_sha256: "e".repeat(64) }; fs.writeFileSync(p, JSON.stringify(j)); } } });
  const rC = await c2.sync();
  check("review R1: a state change between load and pointer write is refused (concurrent-update), not overwritten", !rC.ok && rC.reason === REASONS.CONCURRENT_UPDATE && c2.loadState().state.high_water.generation === 9, rC);
  clock = BASE;
}
{
  // R2: a deleted state.json is not a fresh client.
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const dir = tmpRoot();
  const c = client(ch, { root: dir });
  await c.sync();
  await ch.publish(relKey, rel2);
  await c.sync();
  fs.rmSync(path.join(dir, "state.json"));
  await ch.publish(relKey, rel1);
  const r = await client(ch, { root: dir }).sync();
  check("review R2: state.json deleted next to stored generations → state-missing, the older manifest is not activated", !r.ok && r.reason === REASONS.STATE_MISSING && (await client(ch, { root: dir }).status()).state === "unavailable", r);
  const rec = await client(ch, { root: dir }).recoverState();
  check("review R2: recoverState rebuilds the high-water mark from the stored signed manifests (generation 2)", rec.ok && rec.high_water.generation === 2 && rec.high_water.manifest_sha256 === sha2, rec);
  const r1 = await client(ch, { root: dir }).sync();
  await ch.publish(relKey, rel2);
  const r2 = await client(ch, { root: dir }).sync();
  check("review R2: after recovery the older generation is refused and generation 2 is re-activated", !r1.ok && r1.reason === REASONS.ROLLBACK && r2.ok && r2.generation === 2, { r1, r2 });
}
{
  // R3: "unchanged" only when the active generation still verifies.
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const dir = tmpRoot();
  const c = client(ch, { root: dir });
  await c.sync();
  const g = path.join(c.dirs.gens, fs.readdirSync(c.dirs.gens)[0]);
  fs.writeFileSync(path.join(g, "index.json"), "{}");
  const r = await c.sync();
  check("review R3: a sync over a tampered active generation re-stages it instead of reporting unchanged", r.ok && r.outcome === OUTCOMES.ACTIVATED && (await c.status()).state === "ready", { r, st: await c.status() });
}
{
  // R4: a verified newer manifest raises the floor even when its objects cannot be fetched.
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const c = client(ch);
  await c.sync();
  const rel3 = await buildRelease([recA, recB, recC], { generation: 3, previous: null, created: T0 + 7200e3 });
  await ch.publish(relKey, rel3);
  for (const k of rel3.objects.keys()) ch.map.set(k, { reason: REASONS.UNAUTHORIZED });
  clock = BASE + 60e3;
  const r3 = await c.sync();
  await ch.publish(relKey, rel2);
  const r2 = await c.sync();
  check("review R4: after a verified generation-3 manifest whose objects were blocked, generation 2 is refused as rollback", !r3.ok && !r2.ok && r2.reason === REASONS.ROLLBACK && (await c.status()).generation === 1 && c.loadState().state.high_water.generation === 3, { r3, r2 });
  clock = BASE;
}
{
  // R5: an INT-018 JWK-form release key verifies; a JWK carrying private material does not.
  const jwkKey = await makeKey("release-jwk");
  const ring = { [jwkKey.keyId]: { ...jwkKey.entry, public_key: { kty: "OKP", crv: "Ed25519", x: jwkKey.entry.public_key } } };
  const ch = channelStore();
  await ch.publish(jwkKey, rel1);
  const r = await client(ch, { keyring: ring }).sync();
  const bad = { [jwkKey.keyId]: { ...jwkKey.entry, public_key: { kty: "OKP", crv: "Ed25519", x: jwkKey.entry.public_key, d: "AAAA" } } };
  const r2 = await client(ch, { keyring: bad }).sync();
  check("review R5: an Ed25519 JWK public key verifies; a JWK with a private component is refused", r.ok && !r2.ok && r2.reason === ENV_REASONS.KEY_WEAK, { r, r2 });
}

/* ---------- authenticated loopback channel ---------- */
const TOKEN = "synthetic-sync-token-" + "x".repeat(24);
const tokenHash = Buffer.from(await webcrypto.subtle.digest("SHA-256", enc.encode(TOKEN))).toString("hex");
function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, "127.0.0.1", () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}
async function nodeToFetch(req, res, store, seen) {
  seen.push({ url: req.url, auth: req.headers.authorization || null, method: req.method });
  const request = new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: req.headers });
  const out = await handleReleaseRead(request, { tokenHashes: [tokenHash], getObject: async (k) => store.get(k) || null });
  res.writeHead(out.status, Object.fromEntries(out.headers));
  res.end(Buffer.from(await out.arrayBuffer()));
}
{
  const ch = channelStore();
  await ch.publish(relKey, rel1);
  const seen = [];
  const { srv, url } = await listen((q, s) => nodeToFetch(q, s, ch.map, seen));
  try {
    const dir = tmpRoot();
    const c = createSyncClient({ root: dir, keyring, channel: CHANNEL, transport: httpTransport({ baseUrl: url + "/releases/", token: TOKEN }), now });
    const r = await c.sync();
    check("loopback: the client authenticates with the bearer token and activates generation 1", r.ok && r.generation === 1 && seen.every((x) => x.auth === `Bearer ${TOKEN}` && x.method === "GET"), { r, seen });
    const all = fs.readdirSync(dir, { recursive: true }).map((n) => path.join(dir, n)).filter((p) => fs.statSync(p).isFile());
    check("loopback: the token is written to no local file", all.every((p) => !fs.readFileSync(p, "utf8").includes(TOKEN)) && !JSON.stringify(r).includes(TOKEN));
    const wrong = createSyncClient({ root: tmpRoot(), keyring, channel: CHANNEL, transport: httpTransport({ baseUrl: url + "/releases/", token: "wrong-token-" + "y".repeat(20) }), now });
    const r2 = await wrong.sync();
    check("loopback: a wrong token is refused (unauthorized) and the error carries no token", !r2.ok && r2.reason === REASONS.UNAUTHORIZED && !JSON.stringify(r2).includes("wrong-token"), r2);
    const call = async (method, p, auth = `Bearer ${TOKEN}`) => (await fetch(url + p, { method, headers: auth ? { authorization: auth } : {}, redirect: "manual" })).status;
    check("handler (NT-T11-a): sync cannot write (POST, PUT, DELETE → 405)", (await call("POST", "/releases/manifests/latest")) === 405 && (await call("PUT", "/releases/manifests/latest")) === 405 && (await call("DELETE", "/releases/manifests/latest")) === 405);
    check("handler (NT-T11-a): sync cannot read quarantine or evidence keys (404)", (await call("GET", "/quarantine/sha256/" + "a".repeat(64))) === 404 && (await call("GET", "/evidence/sha256/" + "a".repeat(64))) === 404 && (await call("GET", "/releases/objects/sha256/../../quarantine/x")) === 404);
    check("handler: no token → 401; a query string → 404; an unknown release path → 404", (await call("GET", "/releases/manifests/latest", null)) === 401 && (await call("GET", "/releases/manifests/latest?x=1")) === 404 && (await call("GET", "/releases/manifests/older")) === 404);
    check("handler: releaseKeyFor maps only the three paths", releaseKeyFor("/releases/manifests/latest") === "manifests/latest" && releaseKeyFor("/releases/objects/sha256/" + "0".repeat(64)) === "objects/sha256/" + "0".repeat(64) && releaseKeyFor("/releases/objects/sha256/XYZ") === null && releaseKeyFor("/releases/revocations/latest") === "revocations/latest");
  } finally { srv.close(); }
}
{
  // A redirect toward another server: the client refuses it and the token never reaches the target.
  const targetSeen = [];
  const { srv: target, url: turl } = await listen((q, s) => { targetSeen.push(q.headers.authorization || null); s.end("{}"); });
  const { srv, url } = await listen((q, s) => { s.writeHead(302, { location: turl + "/steal" }); s.end(); });
  try {
    const c = createSyncClient({ root: tmpRoot(), keyring, channel: CHANNEL, transport: httpTransport({ baseUrl: url + "/releases/", token: TOKEN }), now });
    const r = await c.sync();
    check("loopback: a redirect is refused (redirect-refused) and the redirect target receives no request", !r.ok && r.reason === REASONS.REDIRECT_REFUSED && targetSeen.length === 0, { r, targetSeen });
  } finally { srv.close(); target.close(); }
}
{
  const { srv, url } = await listen((q, s) => { s.writeHead(200, { "content-length": String(POLICY_DEFAULTS.max_manifest_bytes + 1) }); s.end(Buffer.alloc(POLICY_DEFAULTS.max_manifest_bytes + 1)); });
  try {
    const r = await createSyncClient({ root: tmpRoot(), keyring, channel: CHANNEL, transport: httpTransport({ baseUrl: url + "/releases/", token: TOKEN }), now }).sync();
    check("loopback: a response above the manifest byte cap is refused (response-oversized)", !r.ok && r.reason === REASONS.RESPONSE_OVERSIZED, r);
  } finally { srv.close(); }
  const r2 = await createSyncClient({ root: tmpRoot(), keyring, channel: CHANNEL, transport: httpTransport({ baseUrl: "http://127.0.0.1:9/releases/", token: TOKEN }), now }).sync();
  check("loopback: a closed port is offline, not an error that throws", !r2.ok && r2.outcome === OUTCOMES.OFFLINE && r2.reason === REASONS.TRANSPORT_UNAVAILABLE, r2);
}
{
  const throws = (f) => { try { f(); return false; } catch { return true; } };
  check("transport: plain http to a non-loopback host is refused at construction", throws(() => httpTransport({ baseUrl: "http://releases.example.test/", token: TOKEN })));
  check("transport: credentials, a query or a fragment in the base URL are refused", throws(() => httpTransport({ baseUrl: "https://u:p@releases.example.test/", token: TOKEN })) && throws(() => httpTransport({ baseUrl: "https://releases.example.test/?a=1", token: TOKEN })));
  check("transport: a missing or short token is refused, and the message does not echo it", throws(() => httpTransport({ baseUrl: "https://releases.example.test/", token: "" })) && (() => { try { httpTransport({ baseUrl: "https://releases.example.test/", token: "short-secret" }); } catch (e) { return !e.message.includes("short-secret"); } return false; })());
  const t = httpTransport({ baseUrl: "https://releases.example.test/releases/", token: TOKEN, fetchImpl: async () => { throw new Error("should not be called"); } });
  const esc = await t.get("../../quarantine/x", { maxBytes: 10 });
  check("transport: a relative path that escapes the base path is refused without a request", !esc.ok && esc.reason === REASONS.HTTP_ERROR, esc);
}

/* ---------- policy, determinism, module hygiene, contract and docs ---------- */
{
  const throws = (f) => { try { f(); return false; } catch { return true; } };
  check("policy: an unknown field, a zero and a value above its cap are refused", throws(() => resolvePolicy({ nope: 1 })) && throws(() => resolvePolicy({ max_objects: 0 })) && throws(() => resolvePolicy({ max_validity_s: POLICY_CAPS.max_validity_s + 1 })));
  check("client: a relative root is refused", throws(() => createSyncClient({ root: "rel", keyring, channel: CHANNEL, transport: memoryTransport({}) })));
  const recs = [{ record: recB, digest: "sha256:" + "1".repeat(64) }, { record: recA, digest: "sha256:" + "2".repeat(64) }];
  check("index: buildIndex is a pure, order-independent function of the records", Buffer.from(buildIndex(1, sha1, recs)).equals(Buffer.from(buildIndex(1, sha1, [...recs].reverse()))));
  const a = channelStore(); await a.publish(relKey, rel1);
  const d1 = tmpRoot(), d2 = tmpRoot();
  await client(a, { root: d1 }).sync(); await client(a, { root: d2 }).sync();
  const g = fs.readdirSync(path.join(d1, "generations"))[0];
  check("reproducible: two clients store byte-identical generations", ["manifest.envelope.json", "index.json"].every((f) => fs.readFileSync(path.join(d1, "generations", g, f)).equals(fs.readFileSync(path.join(d2, "generations", g, f)))));

  const src = fs.readFileSync(path.join(root, "tools/intel/lib/sync-client.mjs"), "utf8");
  const imports = [...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  check("hygiene: the client imports only node:fs, node:path, node:crypto and the envelope module", JSON.stringify(imports) === JSON.stringify(["node:fs", "node:path", "node:crypto", "./signed-envelope.mjs"]), imports);
  const rr = fs.readFileSync(path.join(root, "tools/intel/lib/release-read.mjs"), "utf8");
  check("hygiene: the read handler imports nothing and uses no node: module (Worker compatible)", !/^import /m.test(rr) && !/node:/.test(rr));
  const envSrc = fs.readFileSync(path.join(root, "tools/intel/lib/signed-envelope.mjs"), "utf8");
  check("hygiene: no intel sync module imports from worker/ or logs", [src, rr, envSrc].every((s) => !/from "[^"]*worker\//.test(s) && !/console\./.test(s)));
  check("hygiene: the envelope module never generates or exports a private key", !/generateKey|exportKey/.test(envSrc));

  const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/sync-client.v1.json"), "utf8"));
  check("contract: schema, version and provides match the interface registry", contract.schema === "intel.sync-client" && contract.version === SYNC_CONTRACT_VERSION && contract.provides === "intel.sync-client");
  const iface = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/interfaces.v1.json"), "utf8"));
  const list = Array.isArray(iface) ? iface : iface.interfaces || iface.items || Object.values(iface).find(Array.isArray);
  check("contract: INT-028 provides intel.sync-client in interfaces.v1.json", list.some((e) => e.id === "INT-028" && e.provides.includes("intel.sync-client")));
  const am = contract.accepts.release_manifest;
  check("contract: manifest, object, admission and record fields equal the module's", JSON.stringify(am.fields) === JSON.stringify(MANIFEST_FIELDS) && JSON.stringify(am.object_fields) === JSON.stringify(OBJECT_FIELDS) && JSON.stringify(am.admission_fields) === JSON.stringify(ADMISSION_FIELDS) && JSON.stringify(contract.accepts.knowledge_record.fields) === JSON.stringify(RECORD_FIELDS));
  check("contract: reasons, steps, paths and policy equal the module's", JSON.stringify(contract.reasons) === JSON.stringify(Object.values(REASONS)) && JSON.stringify(contract.steps) === JSON.stringify(STEPS) && contract.paths.manifest === PATHS.manifest && contract.paths.revocation === PATHS.revocation && JSON.stringify(contract.policy.defaults) === JSON.stringify(POLICY_DEFAULTS) && JSON.stringify(contract.policy.caps) === JSON.stringify(POLICY_CAPS));
  const doc = fs.readFileSync(path.join(root, "docs/intel/sync.md"), "utf8");
  const missing = Object.values(REASONS).filter((r) => !doc.includes("`" + r + "`"));
  check("docs: docs/intel/sync.md names every reason", missing.length === 0, missing);
  check("docs: every step is named, and the INT-027 test double is called out as a test double", STEPS.every((s) => doc.includes("`" + s + "`")) && /test double/i.test(doc));
}

for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-sync checks passed`);
process.exit(nfail ? 1 : 0);
