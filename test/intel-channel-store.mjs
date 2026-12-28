/* Release to sync to revocation over a real bucket interface (#1095, #1096, #1097).
 *
 * Real modules end to end: INT-025/026 approval -> INT-027 signed release ->
 * publishChannel -> writeChannel into R2 -> handleReleaseRead -> the INT-028
 * client over its HTTP transport -> INT-029 notice. Each scenario runs on the
 * in-memory bucket and on Miniflare's R2 (workerd). Interruption at every
 * step, damaged objects and pointers, rollback, and competing publishers.
 * Throw-away keys, synthetic records, offline.
 *   node --no-warnings test/intel-channel-store.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as A from "../tools/intel/lib/admission.mjs";
import * as R from "../tools/intel/lib/reviewer-authz.mjs";
import * as M from "../tools/intel/lib/release-manifest.mjs";
import * as P from "../tools/intel/lib/release-publish.mjs";
import * as V from "../tools/intel/lib/revocation.mjs";
import * as S from "../tools/intel/lib/sync-client.mjs";
import * as E from "../tools/intel/lib/signed-envelope.mjs";
import { writeChannel, channelReader, STORE_REASONS, STORE_STEPS } from "../tools/intel/lib/channel-store.mjs";
import { handleReleaseRead } from "../tools/intel/lib/release-read.mjs";
import { MemoryR2 } from "../tools/intel/lib/r2-memory.mjs";
import { generateSigningKeyPair } from "../tools/intel/lib/signature.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const json = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));
const enc = (s) => new TextEncoder().encode(s);
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const HOUR = 3600e3, DAY = 24 * HOUR, T0 = Date.parse("2026-12-20T00:00:00Z"), CHANNEL = "intel-knowledge";
const TOKEN = "synthetic-sync-token-0001";
const { PATHS } = S;

/* ---------- three real releases, built once ---------- */
const store = new Map();
const put = async (b) => { const d = await M.sha256Digest(b); store.set(d, b); return d; };
const getObject = async (d) => store.get(d) ?? null;
const cite = [{ kind: "ci-test-result", digest: await put(enc("synthetic log")) }];
const grant = (id, roles) => ({ id, roles, granted_by: "owner-designate", granted_at: iso(T0 - 5 * DAY), expires_at: iso(T0 + 60 * DAY) });
const gate = R.reviewerGate(json("tools/intel/contracts/reviewer-authz.v1.json"), { version: 1, grants: [grant("eng-1", ["engineering-reviewer"]), grant("rev-1", ["revocation-reviewer"])] },
  { identities: json("tools/intel/contracts/identities.v1.json"), environment: "intel-local", credentialFor: () => ({ name: "INTEL_REVIEWER_TOKEN", key_id: "rev-key", issued_at: iso(T0 - DAY) }), audit: R.createAuthzAudit() });
const rightsPermit = () => ({ permitted: true });
const DEPS = { evidenceCollected: () => ({ collected: true }), resolveIdentity: () => ({ status: "resolved" }), rightsPermit, authorizeDecision: gate };
const PROC = { role: "processor", id: "intel-processor" }, ENG = { role: "reviewer", id: "eng-1" };
const adm = A.createAdmission();
let tick = T0;
const run = (cmd) => { const r = A.apply(adm, { at: iso(tick += 1000), ...cmd }, DEPS); if (!r.ok) throw new Error(`${cmd.command}: ${r.reason}`); return r; };
async function approve(id) {
  const digest = await put(P.candidateBytes({ record_id: id, kind: "repair-pattern", title: `Repair ${id}`, data: { cause: "synthetic" } }));
  const item_id = run({ command: "submit", actor: PROC, submission: { contract: A.ADMISSION_CONTRACT, subject: { kind: "repair-pattern", id, digest, data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter: { role: "collector", id: "gha-collector" }, evidence: [], reviewer_must_not_be: [] } }).entry.item_id;
  run({ command: "promote", item_id, actor: PROC, evidence: cite });
  run({ command: "open_review", item_id, actor: ENG });
  run({ command: "approve", item_id, actor: ENG, evidence: cite, digest, rationale: "Reproduced locally." });
  return { item_id, media_type: "application/json" };
}
const items = [await approve("rec_one"), await approve("rec_two"), await approve("rec_three")];
const kp = await generateSigningKeyPair(), other = await generateSigningKeyPair(), KEY = "release-syn";
const importPub = (k) => crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: typeof k.public_key === "string" ? k.public_key : k.public_key.x }, { name: "Ed25519" }, false, ["verify"]);
const trustedKeys = { [KEY]: { publicKey: await importPub(kp) } };
const keyring = { [KEY]: { identity: "release", public_key: kp.public_key, not_before: iso(T0 - DAY), not_after: iso(T0 + 365 * DAY), status: "active" } };
const signer = { keyId: KEY, privateKey: kp.privateKey };
let lastNotice = null, lastNoticeSha = null;
async function noticeAt(at, o = {}) {
  const n = V.buildNotice({ channel: CHANNEL, issuedAt: at, ttlS: 2 * 86400, previous: lastNotice, previousSha: lastNoticeSha, ...o });
  lastNotice = n; lastNoticeSha = await V.noticeSha(n);
  return { payload: n, bytes: await V.signNotice(n, signer) };
}
const REL = [];
async function releaseAt(at, list) {
  const prev = REL.at(-1) ?? null, generation = REL.length + 1;
  const b = await M.buildManifest({ admission: adm, items: list, generation, previous: prev && { generation: prev.generation, manifest_digest: prev.digest, manifest: prev.manifest }, created_at: iso(at), expires_at: iso(at + 14 * DAY) }, { rightsPermit, getObject });
  const signed = await M.signManifest(b.manifest, signer);
  const notice = await noticeAt(at);
  const p = await P.publishChannel({ release: signed, verify: { trustedKeys, current: prev && { generation: prev.generation, manifest_digest: prev.digest } }, log: adm.log, getObject, rightsPermit, channel: { name: CHANNEL, previous: prev && { generation: prev.generation, manifest_sha256: prev.manifest_sha256 } }, notice: notice.payload, signer, now: iso(at) });
  if (!p.ok) throw new Error(`publish ${generation}: ${p.reason} ${p.detail}`);
  const r = { generation, manifest: b.manifest, digest: await M.manifestDigest(b.manifest), manifest_sha256: p.manifest_sha256, files: p.files, notice, at, records: p.records };
  REL.push(r);
  return r;
}
const r1 = await releaseAt(T0 + HOUR, items.slice(0, 1));
const r2 = await releaseAt(T0 + 2 * HOUR, items.slice(0, 2));
const r3 = await releaseAt(T0 + 3 * HOUR, items);
const revokeOne = await noticeAt(T0 + 4 * HOUR, { addRecords: [{ record_id: "rec_one", reason_code: "poisoned" }], records: r3.records.map((x) => x.record) });
const signed = (n) => V.signNotice(n, signer);
const revokeGen2 = await signed({ ...r2.notice.payload, revoked_generations: [{ generation: 2, reason_code: "poisoned" }] });
const forkedNext = await signed({ ...r3.notice.payload, previous_notice_sha256: "0".repeat(64) });
const lateIssued = await signed({ ...r2.notice.payload, sequence: 3, previous_notice_sha256: await V.noticeSha(r2.notice.payload), issued_at: iso(r2.at - 1000), expires_at: iso(r2.at + DAY) });
const resign = (files, edit, key = signer) => (async () => {
  const v = JSON.parse(new TextDecoder().decode(files.get(PATHS.manifest)));
  const m = JSON.parse(Buffer.from(v.payload, "base64url").toString());
  edit(m);
  return new Map(files).set(PATHS.manifest, await E.signEnvelope({ payloadType: S.MANIFEST_PAYLOAD_TYPE, payload: m, privateKey: key.privateKey, keyId: key.keyId }));
})();
const objectKeys = (files) => [...files.keys()].filter((k) => k !== PATHS.manifest);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-channel-"));
const tokenHashes = [createHash("sha256").update(TOKEN).digest("hex")];
let clients = 0;
/** The real client over the real read handler; no socket, the handler is the fetch. */
function client(bucket, clock) {
  const dir = path.join(tmp, `c${clients++}`), getChannel = channelReader(bucket);
  const transport = S.httpTransport({ baseUrl: "https://channel.invalid/releases/", token: TOKEN, fetchImpl: (url, init) => handleReleaseRead(new Request(url, init), { tokenHashes, getObject: getChannel }) });
  return S.createSyncClient({ root: dir, keyring, channel: CHANNEL, transport, now: () => clock.now, revocation: V.revocationHooks({ keyring, channel: CHANNEL, root: dir }) });
}
const write = (bucket, r, o = {}) => writeChannel({ bucket, files: r.files, notice: r.notice.bytes, keyring, channel: CHANNEL, now: iso(r.at), ...o });

/* ---------- backends ---------- */
async function miniflare() {
  const { Miniflare, convertV4MiniflareOptions } = await import(path.join(root, "node_modules/miniflare/dist/src/index.js"));
  const names = Array.from({ length: 40 }, (_, i) => `SCRATCH${i}`);
  const mf = new Miniflare(convertV4MiniflareOptions({ cf: false, modules: true, compatibilityDate: "2025-01-01", script: "export default { fetch() { return new Response('ok'); } }", r2Buckets: names, outboundService: () => new Response("outbound disabled", { status: 503 }) }));
  await mf.ready;
  let n = 0;
  return { label: "miniflare R2", fresh: () => mf.getR2Bucket(names[n++]), damage: (b, key, bytes) => b.put(key, bytes), dispose: () => mf.dispose() };
}
const memory = { label: "memory", fresh: async () => new MemoryR2(), damage: async (b, key, bytes) => { await b.put(key, bytes); }, dispose: async () => {} };

async function scenarios(be) {
  const t = (name, cond, detail) => check(`[${be.label}] ${name}`, cond, detail);
  const refused = (name, r, reason, detail) => t(`${name} → ${reason}`, r.ok === false && r.reason === reason && r.wrote.length === 0 && (detail === undefined || r.detail === detail), r);
  const at = async (upTo) => { const b = await be.fresh(); let floor = null; for (const r of [r1, r2, r3].slice(0, upTo)) { const w = await write(b, r, { floor }); if (!w.ok) throw new Error(`${r.generation}: ${w.reason} ${w.detail}`); floor = w.floor; } return { b, floor }; };
  const ids = async (c) => (await c.search("repair")).hits?.map((h) => h.record_id).sort().join() ?? "";

  // 1. release -> sync -> next release -> revocation
  {
    const b = await be.fresh(), clock = { now: r1.at + 60e3 }, c = client(b, clock);
    const w1 = await write(b, r1);
    t("release 1: objects first, then the notice, the manifest last", w1.ok && w1.wrote.length === 3 && w1.wrote[0].startsWith("objects/") && w1.wrote[1] === PATHS.revocation && w1.wrote[2] === PATHS.manifest, w1);
    const s1 = await c.sync();
    t("the client activates it through the read handler", s1.ok && s1.outcome === "activated" && await ids(c) === "rec_one", s1);
    const again = await write(b, r1, { floor: w1.floor });
    t("writing the same release again changes nothing", again.ok && again.wrote.length === 0 && JSON.stringify(again.floor) === JSON.stringify(w1.floor), again);
    clock.now = r2.at + 60e3;
    const w2 = await write(b, r2, { floor: w1.floor });
    t("release 2 writes only the new object", w2.ok && w2.wrote.filter((k) => k.startsWith("objects/")).length === 1 && w2.floor.release.generation === 2, w2);
    t("the client moves on", (await c.sync()).generation === 2 && await ids(c) === "rec_one,rec_two");
    // The client does not sync between release 3 and the notice that revokes one of its records.
    const w3 = await write(b, r3, { floor: w2.floor });
    clock.now = T0 + 4 * HOUR + 60e3;
    const w4 = await writeChannel({ bucket: b, notice: revokeOne.bytes, keyring, channel: CHANNEL, now: iso(clock.now), floor: w3.floor });
    t("a notice alone can be published between releases, and the release floor is kept", w4.ok && w4.wrote.join() === PATHS.revocation && w4.floor.release.generation === 3 && w4.floor.notice.sequence === 4, w4);
    const s4 = await c.sync();
    t("the client applies the notice first: the revoked record is gone although the newer release lists it", await ids(c) === "rec_two" && (await c.get("rec_one")).ok === false, s4);
    const late = client(b, clock);
    await late.sync();
    t("a client that never had the revoked record cannot get it", (await late.get("rec_one")).ok === false);
  }

  // 2. interruption at every step
  for (const stop of STORE_STEPS.slice(1)) {
    const { b, floor } = await at(1), clock = { now: r2.at + 60e3 }, c = client(b, clock);
    await c.sync();
    let threw = false;
    try { await write(b, r2, { floor, step: (s) => { if (s === stop) throw new S.SimulatedCrash(s); } }); } catch (e) { threw = e instanceof S.SimulatedCrash; }
    const mid = await c.sync(), done = stop === "done";
    const newcomer = client(b, clock);
    const fresh = await newcomer.sync();
    t(`stopped before "${stop}": both an existing and a new client serve a whole release`, threw && mid.ok && fresh.ok && mid.generation === (done ? 2 : 1) && fresh.generation === mid.generation && await ids(c) === (done ? "rec_one,rec_two" : "rec_one") && await ids(newcomer) === await ids(c), { mid, fresh });
    const resumed = await write(b, r2, { floor });
    t(`stopped before "${stop}": the same call finishes the job`, resumed.ok && (await c.sync()).generation === 2 && await ids(c) === "rec_one,rec_two", resumed);
  }

  // 3. damaged objects
  {
    const { b, floor } = await at(1), key = objectKeys(r1.files)[0], clock = { now: r1.at + 60e3 };
    await be.damage(b, key, enc("damaged"));
    const c = client(b, clock), s = await c.sync();
    t("a client refuses a damaged object and activates nothing", s.ok === false && (await c.status()).state === "none", [s, await c.status()]);
    const w = await write(b, r1, { floor });
    t("writing the release again repairs exactly that object", w.ok && w.wrote.join() === key && (await c.sync()).ok && await ids(c) === "rec_one", w);
    await b.delete(key);
    t("and restores a missing one", (await write(b, r1, { floor })).wrote.join() === key);
  }

  // 4. damaged or rolled-back pointers
  for (const [name, key] of [["manifest", PATHS.manifest], ["notice", PATHS.revocation]]) {
    const { b, floor } = await at(2);
    await be.damage(b, key, enc("{}"));
    refused(`a corrupt ${name} pointer without a repair request`, await write(b, r3, { floor }), "channel-corrupt", key);
    refused(`a corrupt ${name} pointer with a repair request but no floor`, await write(b, r3, { repair: true }), "channel-corrupt", key);
    if (name === "notice") refused("a repair without the recorded notice", await write(b, r3, { floor, repair: true }), "floor-notice-needed");
    const w = await write(b, r3, { floor, repair: true, floorNotice: r2.notice.bytes });
    t(`a corrupt ${name} pointer is repaired from the recorded floor`, w.ok && w.floor.release.generation === 3 && (await client(b, { now: r3.at + 60e3 }).sync()).generation === 3, w);
  }
  {
    const { b, floor } = await at(2);
    await be.damage(b, PATHS.manifest, r1.files.get(PATHS.manifest));
    refused("a manifest pointer put back to an older signed release", await write(b, r3, { floor }), "channel-rolled-back", PATHS.manifest);
    t("the floor restores the release in force", (await write(b, r2, { floor, repair: true })).wrote.join() === PATHS.manifest);
    await be.damage(b, PATHS.revocation, r1.notice.bytes);
    refused("a notice pointer put back to an older signed notice", await write(b, r3, { floor }), "channel-rolled-back", PATHS.revocation);
    await b.delete(PATHS.revocation);
    refused("a deleted notice pointer", await write(b, r3, { floor }), "channel-rolled-back", PATHS.revocation);
    refused("a repair with a next notice that forks from the recorded one", await write(b, r3, { floor, repair: true, notice: forkedNext, floorNotice: r2.notice.bytes }), "succession-refused", V.REASONS.NOTICE_CHAIN);
    refused("a repair may not go below the floor either", await write(b, r1, { floor, repair: true }), "succession-refused");
  }

  {
    // The damaged pointer held a revocation: a repair must not drop it, at any later sequence.
    const { b, floor } = await at(3), now = iso(T0 + 5 * HOUR);
    const w4 = await writeChannel({ bucket: b, notice: revokeOne.bytes, keyring, channel: CHANNEL, now: iso(T0 + 4 * HOUR), floor });
    const base = { bucket: b, keyring, channel: CHANNEL, now, floor: w4.floor, repair: true };
    const emptied = (sequence, over = {}) => signed({ ...revokeOne.payload, sequence, previous_notice_sha256: w4.floor.notice.notice_sha256, revoked_records: [], issued_at: now, expires_at: iso(T0 + DAY), ...over });
    await b.delete(PATHS.revocation);
    for (const seq of [5, 6]) {
      refused(`a repair with notice ${seq} that forgets a revocation`, await writeChannel({ ...base, notice: await emptied(seq), floorNotice: revokeOne.bytes }), "succession-refused", V.REASONS.NOTICE_DROPS_ENTRY);
      refused(`the same without the recorded notice`, await writeChannel({ ...base, notice: await emptied(seq) }), "floor-notice-needed");
      refused(`or with another notice in its place`, await writeChannel({ ...base, notice: await emptied(seq), floorNotice: r3.notice.bytes }), "floor-notice-needed");
    }
    // The signing key is revoked: the live notice no longer verifies, but it is still the recorded one.
    await b.put(PATHS.revocation, revokeOne.bytes);
    const k2 = { "release-two": { ...keyring[KEY], public_key: other.public_key }, [KEY]: { ...keyring[KEY], status: "revoked" } }, two = { keyId: "release-two", privateKey: other.privateKey };
    const next = (records) => emptied(5, { revoked_records: records }).then(async () => V.signNotice({ ...revokeOne.payload, sequence: 5, previous_notice_sha256: w4.floor.notice.notice_sha256, revoked_records: records, issued_at: now, expires_at: iso(T0 + DAY) }, two));
    const rotate = { ...base, keyring: k2, floor: { release: null, notice: w4.floor.notice } };
    await b.delete(PATHS.manifest);
    refused("after a key change, a notice that forgets a revocation", await writeChannel({ ...rotate, notice: await next([]) }), "succession-refused", V.REASONS.NOTICE_DROPS_ENTRY);
    t("after a key change, a notice that keeps it is accepted", (await writeChannel({ ...rotate, notice: await next(revokeOne.payload.revoked_records) })).ok);
    const many = Array.from({ length: 9900 }, (_, i) => ({ record_id: `rec_${String(i).padStart(24, "0")}${"x".repeat(20)}`, digest: `sha256:${"0".repeat(64)}`, reason_code: "poisoned" }));
    const big = await signed({ ...r1.notice.payload, revoked_records: many });
    refused(`a notice of ${big.length} bytes, more than a client reads`, await writeChannel({ bucket: await be.fresh(), notice: big, keyring, channel: CHANNEL, now: iso(r1.at) }), "notice-refused");
    if (big.length <= V.POLICY_DEFAULTS.max_notice_bytes) throw new Error("not a large notice");
  }

  {
    // A bucket that says "stored" and serves something else.
    const lying = (b, key) => ({ get: async (k) => { const o = await b.get(k); return o && k === key ? { etag: o.etag, arrayBuffer: async () => enc("other").buffer } : o; }, put: (k, v, o) => b.put(k, v, o) });
    for (const [what, key] of [["an object", objectKeys(r1.files)[0]], ["the notice", PATHS.revocation], ["the manifest", PATHS.manifest]]) {
      const w = await write(lying(await be.fresh(), key), r1);
      t(`${what} that does not read back as written stops the release`, w.ok === false && w.reason === "read-back-mismatch" && w.detail === key && (key === PATHS.manifest || !w.wrote.includes(PATHS.manifest)), w);
    }
    // Another publisher creates the first pointer between the check and the write.
    const first = await be.fresh();
    const w = await write({ get: (k) => first.get(k), put: async (k, v, o) => { if (k === PATHS.revocation) await first.put(k, r1.notice.bytes); return first.put(k, v, o); } }, r1);
    t("a first pointer that appeared meanwhile is not overwritten", w.ok === false && w.reason === "conflict" && !w.wrote.includes(PATHS.manifest), w);
    // Same sequence, other content, against the floor.
    const { b, floor } = await at(1);
    await be.damage(b, PATHS.revocation, await signed({ ...r1.notice.payload, expires_at: iso(r1.at + DAY) }));
    refused("a notice of the recorded number with other content", await write(b, r2, { floor }), "channel-rolled-back", PATHS.revocation);
  }

  // 5. rollback, forks and competing publishers
  {
    const { b, floor } = await at(2);
    refused("publishing an older release with its old notice", await write(b, r1, { floor }), "succession-refused");
    refused("an older release under the current notice", await write(b, r1, { floor, notice: r2.notice.bytes, now: iso(r2.at) }), "generation-rollback");
    const fork = await resign(r2.files, (m) => { m.release_id = "rel_" + "f".repeat(32); });
    refused("another release under a used generation number", await write(b, r2, { floor, files: fork }), "generation-rollback");
    const jump = await resign(r3.files, (m) => { m.previous.manifest_sha256 = "0".repeat(64); });
    refused("a release linked to something else", await write(b, r3, { floor, files: jump }), "previous-mismatch");
    refused("a first release over an existing channel", await write(b, r3, { floor, files: await resign(r3.files, (m) => { m.previous = null; }) }), "previous-mismatch");
  }
  {
    // The other publisher completes between this one's check and its first pointer write.
    const c2 = await at(1);
    let hooked = false;
    const slow = { get: (k) => c2.b.get(k), put: async (k, v, o) => { if (k === PATHS.revocation && !hooked) { hooked = true; const o2 = await write(c2.b, r2, { floor: c2.floor }); if (!o2.ok) throw new Error("other publisher"); } return c2.b.put(k, v, o); } };
    const loser = await write(slow, r2, { floor: c2.floor });
    t("two publishers: the slower one loses at the pointer and says so", loser.ok === false && loser.reason === "conflict" && loser.detail === PATHS.revocation && !loser.wrote.includes(PATHS.manifest), loser);
    t("the channel serves the winner's release", (await client(c2.b, { now: r2.at + 60e3 }).sync()).generation === 2);
    const c3 = await at(2);
    let moved = false;
    const between = { put: (k, v, o) => c3.b.put(k, v, o), get: async (k) => { if (moved === "now" && k === PATHS.revocation) { moved = true; const x = await writeChannel({ bucket: c3.b, notice: revokeOne.bytes, keyring, channel: CHANNEL, now: iso(T0 + 4 * HOUR), floor: { ...c3.floor, notice: null } }); if (!x.ok) throw new Error(x.reason); } return c3.b.get(k); } };
    const stale = await write(between, r3, { floor: c3.floor, step: (s) => { if (s === "manifest") moved = "now"; } });
    t("a notice that arrives before the manifest write stops a release that never saw it", stale.ok === false && stale.reason === "conflict" && stale.detail === PATHS.revocation && (await c3.b.get(PATHS.manifest)) !== null && (await client(c3.b, { now: T0 + 4 * HOUR + 60e3 }).sync()).ok === false, stale);
  }

  // 6. nothing unverified is ever written
  {
    const { b, floor } = await at(1), dump = async () => JSON.stringify((await b.list()).objects.map((o) => [o.key, o.etag]).sort());
    const before = await dump();
    const bad = async (name, reason, o, r = r2) => refused(name, await write(b, r, { floor, ...o }), reason);
    const forger = { keyId: KEY, privateKey: other.privateKey };
    await bad("a manifest signed by another key", "manifest-refused", { files: await resign(r2.files, () => {}, forger) });
    await bad("a notice signed by another key", "notice-refused", { notice: await V.signNotice(r2.notice.payload, forger) });
    await bad("a key that was revoked", "notice-refused", { keyring: { [KEY]: { ...keyring[KEY], status: "revoked" } } });
    await bad("an expired notice", "notice-refused", { now: iso(r2.at + 3 * DAY) });
    await bad("an expired release", "manifest-refused", { now: iso(r2.at + 1000), files: await resign(r2.files, (m) => { m.expires_at = iso(r2.at + 500 + 500); m.created_at = iso(r2.at - 1000); }) });
    await bad("a notice older than the release", "notice-refused", { notice: r1.notice.bytes });
    await bad("another channel", "notice-refused", { channel: "other-channel" });
    const swap = new Map(r2.files); swap.set(objectKeys(r2.files)[0], enc("{}"));
    await bad("an object whose bytes were swapped", "object-refused", { files: swap });
    const same = new Map(r2.files), k0 = objectKeys(r2.files)[0];
    same.set(k0, enc(new TextDecoder().decode(r2.files.get(k0)).replace("synthetic", "Synthetic")));
    await bad("a valid record of the same size with one letter changed", "object-refused", { files: same });
    {
      // Correct digest and size, listed and signed, but not a record the client would accept.
      const m = JSON.parse(Buffer.from(JSON.parse(new TextDecoder().decode(r2.files.get(PATHS.manifest))).payload, "base64url").toString()), o = m.objects[0];
      const text = new TextDecoder().decode(r2.files.get(PATHS.object(o.digest.slice(7)))).replace('"class":"admitted-knowledge"', '"class":"unadmitted-knowledg"'), hex = createHash("sha256").update(text).digest("hex");
      const odd = await resign(r2.files, (x) => { x.objects = x.objects.map((y) => (y.digest === o.digest ? { ...y, digest: `sha256:${hex}`, size: enc(text).length } : y)).sort((p, q) => (p.digest < q.digest ? -1 : 1)); });
      odd.delete(PATHS.object(o.digest.slice(7))); odd.set(PATHS.object(hex), enc(text));
      if (text === new TextDecoder().decode(r2.files.get(PATHS.object(o.digest.slice(7))))) throw new Error("record not changed");
      await bad("a signed object that is not a valid record", "object-refused", { files: odd });
    }
    await bad("a release whose generation the notice revokes", "revoked-content", { notice: revokeGen2 });
    const gone = new Map(r2.files); gone.delete(objectKeys(r2.files)[0]);
    await bad("a missing object", "object-refused", { files: gone });
    await bad("a file the manifest does not list", "object-refused", { files: new Map(r2.files).set("quarantine/x", enc("x")) });
    await bad("a release that lists a revoked record", "revoked-content", { notice: revokeOne.bytes, now: iso(T0 + 4 * HOUR) }, r3);
    await bad("a floor that is not a floor", "malformed-input", { floor: { release: { generation: 0, manifest_sha256: "x" }, notice: null } });
    const dropped = await V.signNotice({ ...revokeOne.payload, sequence: 5, previous_notice_sha256: await V.noticeSha(revokeOne.payload), revoked_records: [], issued_at: iso(T0 + 5 * HOUR), expires_at: iso(T0 + DAY) }, signer);
    t("none of these refusals wrote anything", await dump() === before);
    const s = await at(3);
    await writeChannel({ bucket: s.b, notice: revokeOne.bytes, keyring, channel: CHANNEL, now: iso(T0 + 4 * HOUR), floor: s.floor });
    const s2 = await at(2);
    refused("a notice alone, older than the release in force", await writeChannel({ bucket: s2.b, notice: lateIssued, keyring, channel: CHANNEL, now: iso(r2.at), floor: s2.floor }), "notice-refused", V.REASONS.NOTICE_OLDER_THAN_RELEASE);
    refused("a later notice that forgets a revocation", await writeChannel({ bucket: s.b, notice: dropped, keyring, channel: CHANNEL, now: iso(T0 + 5 * HOUR) }), "succession-refused", V.REASONS.NOTICE_DROPS_ENTRY);
  }
}

try {
  /* ---------- the compatibility contract ---------- */
  const c = json("tools/intel/contracts/release-channel.v1.json"), k = c.compatibility, eq = (a, b) => E.canonicalJson(a) === E.canonicalJson(b);
  const int027 = json("tools/intel/contracts/release-manifest.v1.json");
  check("contract: store reasons and steps match the module", eq(c.store.reasons, STORE_REASONS) && eq(c.store.steps, STORE_STEPS));
  check("compatibility: the versions of both sides are the installed ones", eq(k.versions, {
    release: { schema: M.RELEASE_SCHEMA, version: M.RELEASE_VERSION }, channel_manifest: { schema: S.MANIFEST_SCHEMA, version: S.MANIFEST_VERSION, payload_type: S.MANIFEST_PAYLOAD_TYPE },
    record: { schema: S.RECORD_SCHEMA, version: S.RECORD_VERSION }, candidate: { schema: P.CANDIDATE_SCHEMA, version: P.CANDIDATE_VERSION },
    notice: { schema: V.NOTICE_SCHEMA, version: V.NOTICE_VERSION, payload_type: V.NOTICE_PAYLOAD_TYPE }, envelope: { schema: E.ENVELOPE_SCHEMA, version: E.ENVELOPE_VERSION },
  }), k.versions);
  const release = { ...JSON.parse(new TextDecoder().decode(M.canonicalBytes((await M.buildManifest({ admission: adm, items, generation: 1, previous: null, created_at: iso(T0 + HOUR), expires_at: iso(T0 + DAY) }, { rightsPermit, getObject })).manifest))) };
  check("compatibility: every field of the client manifest has one stated source", eq(Object.keys(k.manifest_fields).sort(), S.MANIFEST_FIELDS) && eq(Object.keys(k.object_fields).sort(), S.OBJECT_FIELDS), k.manifest_fields);
  check("compatibility: every release and entry field is carried or listed as not carried", eq(Object.keys(k.release_fields).sort(), Object.keys(release).sort()) && eq(Object.keys(k.entry_fields).sort(), Object.keys(release.entries[0]).sort()), [Object.keys(release), Object.keys(release.entries[0])]);
  const D = S.POLICY_DEFAULTS;
  check("compatibility: the stated limits are the installed ones, and the client's are the ones that bind", k.limits.release_max_entries === M.MAX_ENTRIES && k.limits.client_max_objects === D.max_objects && k.limits.client_max_manifest_bytes === D.max_manifest_bytes && k.limits.client_max_object_bytes === D.max_object_bytes && k.limits.client_max_total_bytes === D.max_total_bytes
    && k.limits.release_max_validity_days * 86400 === D.max_validity_s && int027.max_validity_days === k.limits.release_max_validity_days && D.max_objects < M.MAX_ENTRIES, k.limits);
  const m2 = await E.verifyEnvelope(r2.files.get(PATHS.manifest), { keyring, expectType: S.MANIFEST_PAYLOAD_TYPE, nowS: r2.at / 1000 });
  check("compatibility: a published manifest follows the stated mapping", m2.ok && m2.payload.generation === 2 && m2.payload.previous.manifest_sha256 === r1.manifest_sha256 && m2.payload.objects.every((o) => /^cnd_[0-9a-f]{24}$/.test(o.admission.candidate_id)), m2);
  check("compatibility: a raw release is still refused by the client's verifier, and the type name is not enough", (await E.verifyEnvelope(enc(JSON.stringify({ manifest: release, signatures: [] })), { keyring, expectType: S.MANIFEST_PAYLOAD_TYPE, nowS: r2.at / 1000 })).ok === false && M.RELEASE_SCHEMA === S.MANIFEST_PAYLOAD_TYPE);
  const doc = fs.readFileSync(path.join(root, "docs/intel/release-channel.md"), "utf8");
  check("docs: every store reason is documented", STORE_REASONS.every((r) => doc.includes("`" + r + "`")), STORE_REASONS.filter((r) => !doc.includes("`" + r + "`")));

  /* ---------- a client several generations behind ---------- */
  {
    const files = new Map([...r1.files, [PATHS.revocation, r1.notice.bytes]]), clock = { now: r1.at + 60e3 }, dir = path.join(tmp, "behind");
    const cl = S.createSyncClient({ root: dir, keyring, channel: CHANNEL, transport: S.memoryTransport(files), now: () => clock.now, revocation: V.revocationHooks({ keyring, channel: CHANNEL, root: dir }) });
    await cl.sync();
    for (const [key, v] of [...r3.files, [PATHS.revocation, r3.notice.bytes]]) files.set(key, v);
    clock.now = r3.at + 60e3;
    const s = await cl.sync();
    check("compatibility: a client that missed generation 2 goes straight to generation 3", s.ok && s.generation === 3, s);
  }

  for (const be of [memory, await miniflare().catch((e) => { check("Miniflare R2 starts locally", false, e.message); return null; })].filter(Boolean)) {
    try { await scenarios(be); } finally { await be.dispose(); }
  }
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} intel-channel-store checks passed`);
process.exit(failed ? 1 : 0);
