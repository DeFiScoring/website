#!/usr/bin/env node
// tools/intel/local/release.mjs: signs releases and revocation notices from a
// local workspace and writes them to its releases bucket
// (INT-027 #1095, INT-029 #1097).
//
//   node tools/intel/local/release.mjs keygen   --key-out FILE --keyring FILE --key-id ID --valid-days N
//   node tools/intel/local/release.mjs publish  PLACE SIGNER --notice-hours N --valid-days N [--item ID ...] [--first | --repair]
//   node tools/intel/local/release.mjs withdraw PLACE SIGNER --notice-hours N --reason CODE
//                                               [--record ID ...] [--generation N ...] [--min-generation N] [--rollback-to N] [--repair]
//   node tools/intel/local/release.mjs notice   PLACE SIGNER --notice-hours N [--repair]
//   node tools/intel/local/release.mjs status   PLACE
//
//   PLACE   --workspace DIR --heads DIR --state DIR --keyring FILE --channel NAME
//   SIGNER  --key-id ID (--key-file FILE | --key-env NAME) --by ID --grants FILE
//
// Every rule is a library's: what may be released (release-manifest.mjs), what
// a client may read (release-publish.mjs), what a notice must keep
// (revocation.mjs) and the order of the writes (channel-store.mjs). Three
// things are added here:
//   - the logs are read only if they still hold the heads kept outside the
//     workspace, so a log that was cut short releases nothing;
//   - the releaser needs a live grant with the duty release-signer, which no
//     reviewer may hold, and is nobody who submitted or reviewed what is
//     released, or recorded a right it rests on. The knowledge store is opened without a registry, so it decides nothing;
//   - a published record whose admission or whose right is gone goes into the
//     next notice by itself.
//
// --state holds what the publisher must remember outside the bucket: the last
// release, the last notice, their floor, and which records were ever
// published. A run stopped half way is settled from there by the next one.
// Without a release in it, `publish` needs `--first`: an empty state is also
// what a lost one looks like, and with it every withdrawal would be forgotten.
//
// The private key is read from the file or the environment variable the caller
// names. It is never made except by `keygen`, and never printed.
// Exit codes: 0 done, 1 refused or failed, 2 wrong usage.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { createCas } from "../lib/cas.mjs";
import { writeChannel } from "../lib/channel-store.mjs";
import { namesOf } from "../lib/crosswalk.js";
import { sameActor } from "../lib/identity.mjs";
import { loadGrants } from "../lib/knowledge.mjs";
import { buildManifest, DEFAULT_RELEASE_USES, envelopeBytes, manifestDigest, signManifest, verifyRelease } from "../lib/release-manifest.mjs";
import { publishChannel, revocationsFor } from "../lib/release-publish.mjs";
import { buildNotice, NOTICE_PAYLOAD_TYPE, noticeSha, REASON_CODES, signNotice } from "../lib/revocation.mjs";
import { permits } from "../lib/rights.js";
import { fromBase64Url, generateSigningKeyPair, loadKeyring } from "../lib/signature.js";
import { sha256Hex, usableKey, verifyEnvelope } from "../lib/signed-envelope.mjs";
import { MANIFEST_PAYLOAD_TYPE, PATHS } from "../lib/sync-client.mjs";
import { guardedKnowledge, openHeads } from "./heads.mjs";
import { openWorkspace, outsideGit, within, WorkspaceError } from "./workspace.mjs";

export const STATE_SCHEMA = "intel.release-state";
const STATE_FIELDS = ["channel", "floor", "generations", "notice", "pending", "published", "release", "schema", "version"];
const MEDIA_TYPE = "application/json", DAY = 86400_000;
const refuse = (code, message) => { throw new WorkspaceError(code, message); };
const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

function writeAtomic(file, text, mode) {
  const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
  const fd = fs.openSync(tmp, "wx", mode);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  const d = fs.openSync(path.dirname(file), "r");
  try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
}

// ── keys ─────────────────────────────────────────────────────────────────────

/** A keyring file in the INT-018 form, public keys only. */
export function readKeyring(file) {
  try { return loadKeyring(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { return refuse("bad-keyring", "the keyring cannot be read, does not validate or holds a private key"); }
}

/** Makes one release key: the private JWK in a new file that only its owner can read, the public half in the keyring. */
export async function keygen({ keyOut, keyring, keyId, validDays, now }) {
  const file = path.join(outsideGit(path.dirname(path.resolve(keyOut)), "the directory of the private key"), path.basename(keyOut));
  const ring = fs.existsSync(keyring) ? { ...readKeyring(keyring) } : {};
  if (Object.hasOwn(ring, keyId)) refuse("key-id-taken", "the keyring has a key of this id; a new key gets a new id");
  const kp = await generateSigningKeyPair(), at = now();
  ring[keyId] = { identity: "release", public_key: kp.public_key, not_before: iso(at), not_after: iso(at + validDays * DAY), status: "active" };
  try { loadKeyring(ring); } catch { refuse("bad-key", "the id must be a lower-case token, and a key may not live longer than its identity allows"); }
  const { kty, crv, x, d } = await crypto.subtle.exportKey("jwk", kp.privateKey);
  let fd;
  try { fd = fs.openSync(file, "wx", 0o600); } catch { refuse("key-not-written", "the private key goes into a new file, in a directory that exists"); }
  try { fs.writeFileSync(fd, JSON.stringify({ kty, crv, x, d }) + "\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  writeAtomic(path.resolve(keyring), JSON.stringify(ring, null, 2) + "\n", 0o644);
  return { status: "made", key_id: keyId, not_after: ring[keyId].not_after };
}

/** The signing key: usable now, and the one the keyring lists under its id. No message here quotes what was read. */
async function loadSigner({ keyId, keyFile, keyEnv, keyring, env, nowS }) {
  const known = usableKey(keyring, keyId, nowS);
  if (!known.ok) refuse("key-not-usable", known.reason);
  let text = "";
  if (keyFile) {
    outsideGit(keyFile, "the private key");
    const st = fs.statSync(keyFile, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > 4096) refuse("no-key", "the key file is missing or is no key");
    if (st.mode & 0o077) refuse("key-exposed", "others can read the key file; it must have mode 0600");
    text = fs.readFileSync(keyFile, "utf8");
  } else text = env[keyEnv] ?? "";
  let jwk = null;
  try { jwk = JSON.parse(text); } catch { /* refused below */ }
  if (!isObj(jwk) || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.d !== "string") refuse("no-key", "expected a private Ed25519 JWK");
  let privateKey = null;
  try {
    if (!Buffer.from(fromBase64Url(jwk.x)).equals(Buffer.from(known.raw))) throw new Error("another key");
    privateKey = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, d: jwk.d }, { name: "Ed25519" }, false, ["sign"]);
  } catch { refuse("key-mismatch", "the private key is not the one the keyring lists under this id"); }
  return { keyId, privateKey };
}

/** What verifyRelease() trusts: the release keys of the keyring that may be used now. */
async function trustedKeys(keyring, nowS) {
  const out = {};
  for (const id of Object.keys(keyring)) {
    const k = usableKey(keyring, id, nowS);
    if (k.ok) out[id] = { publicKey: await crypto.subtle.importKey("raw", k.raw, { name: "Ed25519" }, false, ["verify"]) };
  }
  return out;
}

/** The releaser's own grant. A registry in which a release signer could review does not validate at all. */
function requireSigner({ by, grantsFile, nowMs }) {
  let registry = null;
  try { registry = loadGrants(fs.readFileSync(grantsFile, "utf8")); } catch { /* refused below */ }
  if (!registry) refuse("bad-grants", "the grant registry cannot be read or does not validate");
  const g = registry.grants.find((x) => x.id.toLowerCase() === by.toLowerCase());
  const live = g && !(g.revoked_at && Date.parse(g.revoked_at) <= nowMs) && Date.parse(g.granted_at) <= nowMs && nowMs < Date.parse(g.expires_at);
  if (!live || !(g.duties ?? []).includes("release-signer")) refuse("not-a-release-signer", "releasing needs a live grant with the duty release-signer");
}

// ── what the publisher remembers ─────────────────────────────────────────────

function openState({ dir, channel, workspace }) {
  const real = outsideGit(dir, "the state directory");
  if (within(workspace, real) || within(real, workspace)) refuse("state-inside-workspace", "a floor kept with the bucket proves nothing; name a directory apart from the workspace");
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(channel)) refuse("bad-channel", "a channel has a lower-case name");
  fs.mkdirSync(real, { recursive: true, mode: 0o700 });
  // An SQLite lock ends with its process, however that ends.
  const lock = new DatabaseSync(path.join(real, `${channel}.lock`));
  try {
    try { lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE"); } catch { refuse("busy", "another release run holds the state directory"); }
    const file = path.join(real, `${channel}.json`);
    let state = { schema: STATE_SCHEMA, version: 1, channel, release: null, notice: null, floor: { release: null, notice: null }, generations: [], published: [], pending: null };
    if (fs.existsSync(file)) {
      try { state = JSON.parse(fs.readFileSync(file, "utf8")); } catch { state = null; }
      if (!isObj(state) || Object.keys(state).sort().join() !== STATE_FIELDS.join() || state.schema !== STATE_SCHEMA || state.version !== 1 || state.channel !== channel) refuse("bad-state", "the publisher's state cannot be read, or is not one of this version and channel");
    }
    return { get: () => state, save(next) { writeAtomic(file, JSON.stringify(next) + "\n", 0o600); state = next; }, close: () => lock.close() };
  } catch (e) { lock.close(); throw e; }
}

const bytesOf = (b64) => (b64 === null ? null : new Uint8Array(Buffer.from(b64, "base64")));

/** The digest of the signed payload a pointer in the bucket holds, or null. */
async function pointerSha(bucket, key, type, keyring, nowS) {
  const o = await bucket.get(key);
  const v = o && await verifyEnvelope(new Uint8Array(await o.arrayBuffer()), { keyring, expectType: type, nowS, anyKeyState: true });
  return v?.ok ? v.payload_sha256 : null;
}
async function inForce(bucket, keyring, nowS) {
  return { notice: await pointerSha(bucket, PATHS.revocation, NOTICE_PAYLOAD_TYPE, keyring, nowS), release: await pointerSha(bucket, PATHS.manifest, MANIFEST_PAYLOAD_TYPE, keyring, nowS) };
}

/** A run that stopped left its result as pending. What clients can already read of it counts; the rest never happened. */
async function settle({ store, bucket, keyring, nowS }) {
  const { pending, ...state } = store.get();
  if (!pending) return null;
  const live = await inForce(bucket, keyring, nowS), want = pending.floor;
  const notice = live.notice === want.notice.notice_sha256, release = notice && live.release === (want.release?.manifest_sha256 ?? null);
  store.save(release ? { ...pending, pending: null } : notice ? { ...state, notice: pending.notice, floor: { ...state.floor, notice: want.notice }, pending: null } : { ...state, pending: null });
  return release ? "finished" : notice ? "notice-only" : "nothing-visible";
}

// ── releases and notices ─────────────────────────────────────────────────────

/** Everything one run rests on. */
async function begin({ ws, headsDir, stateDir, keyring, channel, now }) {
  const store = openState({ dir: stateDir, channel, workspace: ws.dir });
  try {
    const nowMs = now(), nowS = Math.floor(nowMs / 1000);
    const settled = await settle({ store, bucket: ws.buckets.releases, keyring, nowS });
    const k = await guardedKnowledge({ heads: openHeads(headsDir, { workspace: ws.dir, now }), db: ws.db, environment: "intel-local", now });
    const s = await k.load(), heads = await k.keep(), state = store.get();
    let previous = null;
    if (state.notice !== null) {
      const v = await verifyEnvelope(bytesOf(state.notice), { keyring, expectType: NOTICE_PAYLOAD_TYPE, nowS, anyKeyState: true });
      if (!v.ok || v.payload_sha256 !== state.floor.notice?.notice_sha256) refuse("bad-state", "the recorded notice does not match its floor");
      previous = v.payload;
    }
    return { ws, store, settled, s, heads, keyring, channel, nowMs, nowS, at: iso(nowMs), previous, rightsPermit: (subject, uses, t) => permits(s.ledger, s.xw, subject.id, uses, t) };
  } catch (e) { store.close(); throw e; }
}

/** Published records that may no longer be used: their admission is gone, or their right is. */
function lapsed(run) {
  const { published } = run.store.get(), { revoke, pending } = revocationsFor({ log: run.s.adm.log, published });
  const gone = new Set(revoke.map((r) => r.record_id));
  const unlicensed = [...new Set(published.map((p) => p.record.record_id))].filter((id) => !gone.has(id) && run.rightsPermit({ id }, [...DEFAULT_RELEASE_USES], run.at)?.permitted !== true);
  return { records: [...revoke, ...unlicensed.sort().map((record_id) => ({ record_id, digest: null, reason_code: "rights-withdrawn" }))], pending };
}

/** The rights and derivations that the release of one subject rests on: its own under every name it has, and those of all it was derived from. */
function rightsBehind({ ledger, xw }, id) {
  const ids = new Set(), add = (x) => namesOf(xw, x).canonical_ids.forEach((n) => ids.add(n));
  const about = (one, more) => [one, ...(more ?? [])].some((x) => ids.has(x));
  add(id);
  for (let n = 0; n !== ids.size;) {
    n = ids.size;
    for (const e of ledger.log) if (e.type === "derivation_recorded" && about(e.child, e.child_scope)) [...e.parents, ...(e.parent_scope ?? [])].forEach(add);
  }
  return ledger.log.filter((e) => (e.type === "derivation_recorded" && about(e.child, e.child_scope))
    || (e.type === "right_recorded" && e.state === "granted" && DEFAULT_RELEASE_USES.includes(e.use) && about(e.subject, e.subjects)));
}

/** The next notice, signed. It keeps the last rollback target, for clients that were offline, unless that is revoked now. */
async function nextNotice(run, { signer, noticeHours, addRecords = [], addGenerations = [], minGeneration, rollbackTo = null }) {
  const state = run.store.get(), auto = lapsed(run), named = new Set(addRecords.map((r) => r.record_id));
  const build = (to) => buildNotice({
    previous: run.previous, previousSha: state.floor.notice?.notice_sha256 ?? null, channel: run.channel, issuedAt: run.at, ttlS: noticeHours * 3600,
    addRecords: [...addRecords, ...auto.records.filter((r) => !named.has(r.record_id))], addGenerations, records: state.published.map((p) => p.record), minGeneration, rollbackTo: to,
  });
  let notice = build(rollbackTo);
  const kept = rollbackTo ? null : run.previous?.rollback_to ?? null;
  if (kept && kept.generation >= notice.min_generation && !notice.revoked_generations.some((g) => g.generation === kept.generation)) notice = build(kept);
  const had = new Set((run.previous?.revoked_records ?? []).map((r) => r.record_id)), hidden = new Set(notice.revoked_records.map((r) => r.record_id));
  // A notice hides a record from clients. Only a reviewer can end its admission.
  const open = [...run.s.adm.items.values()].filter((i) => i.state === "approved" && hidden.has(i.subject.id)).map((i) => i.item_id);
  return { notice, hidden, bytes: await signNotice(notice, signer), ref: { sequence: notice.sequence, notice_sha256: await noticeSha(notice) },
    report: { sequence: notice.sequence, expires_at: notice.expires_at, newly_revoked: [...hidden].filter((id) => !had.has(id)), rollback_to: notice.rollback_to?.generation ?? null, reviewers_must_revoke: [...new Set([...auto.pending, ...open])].sort() } };
}

/** The writes, with their result noted down before the first of them. */
async function commit(run, next, { files = null, notice, repair, step }) {
  const { pending: _, ...state } = run.store.get();
  const planned = { ...state, ...next, notice: Buffer.from(notice.bytes).toString("base64") };
  run.store.save({ ...state, pending: planned });
  const w = await writeChannel({ bucket: run.ws.buckets.releases, files, notice: notice.bytes, keyring: run.keyring, channel: run.channel, now: run.at, floor: state.floor, repair, floorNotice: bytesOf(state.notice), step });
  if (!w.ok) {
    if (!w.wrote.length) run.store.save({ ...state, pending: null });
    refuse("channel-refused", [w.reason, isObj(w.detail) ? JSON.stringify(w.detail) : w.detail].filter(Boolean).join(": "));
  }
  run.store.save({ ...planned, floor: w.floor, pending: null });
  return w.wrote.length;
}

export async function publish(run, { signer, by, items = [], validDays, noticeHours, first = false, repair = false, step }) {
  const { s, at } = run, state = run.store.get();
  if (!state.release && !first) refuse("no-release-on-record", "the state directory knows no release; if this channel never had one, say so with --first, else bring the state back");
  if (state.release && first) refuse("not-the-first", `the state directory knows release ${state.release.manifest.generation}`);
  const notice = await nextNotice(run, { signer, noticeHours });
  for (const id of items) if (!s.adm.items.has(id)) refuse("unknown-item", "the admission log has no item of that id");
  // What a notice withdrew stays withdrawn: no client would take a release that lists it.
  const approved = [...s.adm.items.values()].filter((i) => i.state === "approved"), chosen = approved.filter((i) => !items.length || items.includes(i.item_id));
  const wanted = chosen.filter((i) => !notice.hidden.has(i.subject.id));
  const left = items.filter((id) => !wanted.some((i) => i.item_id === id));
  if (left.length) refuse("item-not-releasable", `not approved, or withdrawn: ${left.join(", ")}`);
  const ids = new Set(wanted.map((i) => i.item_id));
  if (s.adm.log.some((e) => ids.has(e.item_id) && e.outcome === "applied" && e.actor.role === "reviewer" && sameActor(e.actor.id, by))) refuse("releaser-reviewed", "whoever reviewed an item of a release cannot sign the release");
  if (wanted.some((i) => [i.submitter.id, ...i.processors].some((id) => sameActor(id, by)))) refuse("releaser-submitted", "whoever submitted an item of a release cannot sign the release");
  if (wanted.some((i) => rightsBehind(s, i.subject.id).some((e) => sameActor(e.recorded_by, by)))) refuse("releaser-recorded-right", "whoever recorded a right that a release rests on cannot sign the release");

  const cas = createCas({ bucket: run.ws.buckets.evidence, bucketName: "evidence" });
  const getObject = async (digest) => (await cas.get(digest.slice(7)))?.bytes ?? null;
  const last = state.release?.manifest ?? null, current = last && { generation: last.generation, manifest_digest: await manifestDigest(last) };
  const b = await buildManifest({
    admission: s.adm, items: wanted.map((i) => ({ item_id: i.item_id, media_type: MEDIA_TYPE })), generation: (last?.generation ?? 0) + 1,
    previous: last && { ...current, manifest: last }, created_at: at, expires_at: iso(run.nowMs + validDays * DAY),
  }, { rightsPermit: run.rightsPermit, getObject });
  // Approved content that is missing or changed is damage, not a reason to release less.
  const damaged = b.excluded.filter((x) => ["object-missing", "object-digest-mismatch"].includes(x.reason));
  if (damaged.length) refuse("object-damaged", damaged.map((x) => `${x.item_id} ${x.reason}`).join(", "));
  if (!b.ok) refuse("release-refused", [b.reason, ...b.excluded.map((x) => `${x.item_id} ${x.reason}`)].join(", "));
  const release = await signManifest(b.manifest, signer);
  const p = await publishChannel({
    release, verify: { trustedKeys: await trustedKeys(run.keyring, run.nowS), current }, log: s.adm.log, getObject, rightsPermit: run.rightsPermit,
    channel: { name: run.channel, previous: state.floor.release }, notice: notice.notice, signer, now: at,
  });
  if (!p.ok) refuse("release-refused", [p.reason, typeof p.detail === "string" ? p.detail : null, ...(p.findings ?? []).map((f) => `${f.record_id} ${f.detector}:${f.code}`)].filter(Boolean).join(", "));
  const ref = { generation: b.manifest.generation, manifest_sha256: p.manifest_sha256 };
  // Only what revocationsFor() asks about a record is kept, never its text.
  const published = new Map(state.published.map((x) => [x.digest, x]));
  for (const { record: { record_id, depends_on, provenance }, digest } of p.records) published.set(digest, { record: { record_id, depends_on, provenance }, digest });
  const wrote = await commit(run, { release, floor: { release: ref, notice: notice.ref }, generations: [...state.generations, ref], published: [...published.values()] }, { files: p.files, notice, repair, step });
  return { status: "published", ...ref, release_id: b.manifest.release_id, expires_at: b.manifest.expires_at, records: p.records.length,
    excluded: [...b.excluded, ...chosen.filter((i) => !ids.has(i.item_id)).map((i) => ({ item_id: i.item_id, reason: "withdrawn" }))], notice: notice.report, wrote };
}

/** A notice without a release. Without records or generations it renews the last one, and picks up what has lapsed. */
export async function issueNotice(run, { signer, noticeHours, records = [], generations = [], reason, minGeneration, rollbackTo, repair = false, step }) {
  const state = run.store.get();
  if (!state.release) refuse("nothing-published", "a notice belongs to a channel with a release");
  if (records.some((r) => !state.published.some((p) => p.record.record_id === r))) refuse("unknown-record", "no published record has that id");
  const ref = (g) => state.generations.find((x) => x.generation === g) ?? refuse("unknown-generation", `generation ${g} was never published`);
  for (const g of [...generations, ...(minGeneration === undefined ? [] : [minGeneration])]) ref(g);
  const notice = await nextNotice(run, {
    signer, noticeHours, minGeneration, rollbackTo: rollbackTo === undefined ? null : ref(rollbackTo),
    addRecords: records.map((record_id) => ({ record_id, digest: null, reason_code: reason })), addGenerations: generations.map((generation) => ({ generation, reason_code: reason })),
  });
  const wrote = await commit(run, { floor: { ...state.floor, notice: notice.ref } }, { notice, repair, step });
  return { status: "issued", revoked_generations: notice.notice.revoked_generations.map((g) => g.generation), min_generation: notice.notice.min_generation, notice: notice.report, wrote };
}

/** What the release in force lists and the bucket does not hold as listed. Empty when the pointer itself does not verify: that is reported apart. */
async function badObjects(run) {
  const bucket = run.ws.buckets.releases, o = await bucket.get(PATHS.manifest);
  const v = o && await verifyEnvelope(new Uint8Array(await o.arrayBuffer()), { keyring: run.keyring, expectType: MANIFEST_PAYLOAD_TYPE, nowS: run.nowS, anyKeyState: true });
  const out = [];
  for (const { record_id, digest, size } of v?.ok ? v.payload.objects : []) {
    const hex = digest.slice(7), x = await bucket.get(PATHS.object(hex)), bytes = x && new Uint8Array(await x.arrayBuffer());
    if (!bytes || bytes.length !== size || await sha256Hex(bytes) !== hex) out.push({ record_id, digest, reason: bytes ? "object-damaged" : "object-missing" });
  }
  return out;
}

/** Whether clients can use what is published. Every problem is listed; status is the first of them. */
async function status(run) {
  const { release, floor } = run.store.get(), live = await inForce(run.ws.buckets.releases, run.keyring, run.nowS), p = run.previous;
  const same = live.notice === (floor.notice?.notice_sha256 ?? null) && live.release === (floor.release?.manifest_sha256 ?? null);
  const v = release && await verifyRelease(release, { trustedKeys: await trustedKeys(run.keyring, run.nowS), now: run.at, rawBytes: envelopeBytes(release) });
  const n = p && await verifyEnvelope(bytesOf(run.store.get().notice), { keyring: run.keyring, expectType: NOTICE_PAYLOAD_TYPE, nowS: run.nowS });
  const expired = p && Date.parse(p.expires_at) <= run.nowMs, objects = await badObjects(run);
  const problems = [...(same ? [] : ["channel-differs"]), ...(expired ? ["notice-expired"] : []), ...(n && !n.ok ? [`notice-${n.reason}`] : []), ...(v && !v.ok ? [`release-${v.reason}`] : []), ...new Set(objects.map((o) => o.reason))];
  return {
    status: problems[0] ?? "ok", problems, objects,
    release: release && { generation: release.manifest.generation, expires_at: release.manifest.expires_at, verifies: v.reason },
    notice: p && { sequence: p.sequence, expires_at: p.expires_at, expired, rollback_to: p.rollback_to?.generation ?? null },
    lapsed_since_notice: lapsed(run).records.map((r) => r.record_id).filter((id) => !(p?.revoked_records ?? []).some((r) => r.record_id === id)),
  };
}

// ── the command ──────────────────────────────────────────────────────────────

const USAGE = "usage: release.mjs keygen --key-out FILE --keyring FILE --key-id ID --valid-days N | publish|withdraw|notice|status --workspace DIR --heads DIR --state DIR --keyring FILE --channel NAME; to sign: --key-id ID (--key-file FILE | --key-env NAME) --by ID --grants FILE --notice-hours N [--repair]; publish: --valid-days N [--item ID] [--first]; withdraw: --reason CODE [--record ID] [--generation N] [--min-generation N] [--rollback-to N]";
const PLACE = ["workspace", "heads", "state", "keyring", "channel"], SIGN = [...PLACE, "key-id", "by", "grants", "notice-hours"], KEY = ["key-file", "key-env", "repair"];
const COMMANDS = {
  keygen: [["key-out", "keyring", "key-id", "valid-days"], []],
  publish: [[...SIGN, "valid-days"], [...KEY, "item", "first"]],
  withdraw: [[...SIGN, "reason"], [...KEY, "record", "generation", "min-generation", "rollback-to"]],
  notice: [SIGN, KEY],
  status: [PLACE, []],
};
const MANY = ["item", "record", "generation"], NUMBERS = ["valid-days", "notice-hours", "generation", "min-generation", "rollback-to"];

function parse(argv) {
  const names = [...new Set(Object.values(COMMANDS).flat(2))];
  const p = parseArgs({ args: argv, allowPositionals: true, options: Object.fromEntries(names.map((n) => [n, ["repair", "first"].includes(n) ? { type: "boolean" } : { type: "string", multiple: MANY.includes(n) }])) });
  const [cmd] = p.positionals, o = p.values, usage = () => { throw new Error("usage"); };
  if (p.positionals.length !== 1 || !Object.hasOwn(COMMANDS, cmd)) usage();
  const [need, may] = COMMANDS[cmd];
  if (need.some((n) => !o[n]) || Object.keys(o).some((n) => !need.includes(n) && !may.includes(n))) usage();
  if (may.includes("key-file") && !o["key-file"] === !o["key-env"]) usage();
  const number = (v) => (/^[1-9]\d{0,5}$/.test(v) ? Number(v) : usage());
  for (const n of NUMBERS) if (o[n] !== undefined) o[n] = Array.isArray(o[n]) ? o[n].map(number) : number(o[n]);
  if (o.first && o.repair) usage();
  if (cmd === "withdraw" && (!REASON_CODES.includes(o.reason) || !(o.record || o.generation || o["min-generation"]))) usage();
  return [cmd, o];
}

/** deps.step(name) is called before each write to the channel; a test throws there to stop the run. */
export async function main(argv, { now = () => Date.now(), env = process.env, step } = {}) {
  let cmd, o, ws, run;
  try { [cmd, o] = parse(argv); } catch { return { code: 2, report: { status: "usage", message: USAGE } }; }
  try {
    if (cmd === "keygen") return { code: 0, report: await keygen({ keyOut: o["key-out"], keyring: o.keyring, keyId: o["key-id"], validDays: o["valid-days"], now }) };
    const keyring = readKeyring(o.keyring), nowMs = now();
    let signer = null;
    if (cmd !== "status") {
      requireSigner({ by: o.by, grantsFile: o.grants, nowMs });
      signer = await loadSigner({ keyId: o["key-id"], keyFile: o["key-file"], keyEnv: o["key-env"], keyring, env, nowS: Math.floor(nowMs / 1000) });
    }
    ws = openWorkspace(o.workspace, { now });
    run = await begin({ ws, headsDir: o.heads, stateDir: o.state, keyring, channel: o.channel, now });
    const how = { signer, by: o.by, noticeHours: o["notice-hours"], repair: !!o.repair, step };
    const r = cmd === "status" ? await status(run)
      : cmd === "publish" ? await publish(run, { ...how, first: !!o.first, items: o.item, validDays: o["valid-days"] })
      : await issueNotice(run, { ...how, reason: o.reason, records: o.record, generations: o.generation, minGeneration: o["min-generation"], rollbackTo: o["rollback-to"] });
    return { code: r.problems?.length ? 1 : 0, report: { ...r, heads: run.heads, ...(run.settled ? { interrupted_run: run.settled } : {}) } };
  } catch (e) {
    return { code: 1, report: { status: "refused", error: e.code || "error", message: e.message } };
  } finally { run?.store.close(); ws?.close(); }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, report } = await main(process.argv.slice(2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = code;
}
