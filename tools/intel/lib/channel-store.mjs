/* Ordered, verified writes to the release channel (#1095, #1096, #1097).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 * Contract: tools/intel/contracts/release-channel.v1.json ("store").
 *
 * publishChannel() returns the files of one generation. writeChannel() puts
 * them, with the signed notice, into an R2-shaped bucket so that a client
 * reading at any moment, and a publisher stopped at any step, leave the
 * channel usable:
 *
 *   1. check everything against what the channel serves now; nothing is written yet
 *   2. objects            create-only, checksummed, read back
 *   3. revocations/latest replaced only if unchanged since step 1, read back
 *   4. manifests/latest   the same; this is the step that makes the release visible
 *
 * Stopping before step 4 leaves the previous release in force. Running the
 * same call again finishes the job. Two publishers cannot both win: the
 * pointer writes are conditional on the etag read in step 1.
 *
 * The floor is the publisher's own record of the last release and notice. With
 * it, a bucket that was rolled back or emptied is noticed. A damaged channel is
 * refused until the caller passes `repair: true` with a floor; the floor then
 * stands in for the damaged pointer. A repair also needs the recorded notice
 * itself, so that a revocation the damaged pointer held cannot be dropped.
 *
 * The caller supplies the bucket and the clock. No key is handled here, and
 * nothing is deleted: objects of older generations stay for clients that are
 * part-way through them.
 */
import { verifyEnvelope, sha256Hex } from "./signed-envelope.mjs";
import { fromBase64Url } from "./signature.js";
import { MANIFEST_PAYLOAD_TYPE, PATHS, validateManifest, validateRecord, resolvePolicy } from "./sync-client.mjs";
import { NOTICE_PAYLOAD_TYPE, REASONS as NOTICE_REASONS, validateNotice, checkSuccession, noticeView, generationRevoked, POLICY_CAPS as NOTICE_CAPS, POLICY_DEFAULTS as NOTICE_DEFAULTS } from "./revocation.mjs";

export const STORE_REASONS = Object.freeze([
  "ok", "malformed-input", "notice-refused", "manifest-refused", "object-refused", "revoked-content",
  "channel-corrupt", "channel-rolled-back", "generation-rollback", "previous-mismatch", "succession-refused",
  "floor-notice-needed", "conflict", "read-back-mismatch",
]);
export const STORE_STEPS = Object.freeze(["check", "objects", "notice", "manifest", "done"]);

const HEX = /^[0-9a-f]{64}$/;
const dec = new TextDecoder("utf-8", { fatal: true });
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const posInt = (n) => Number.isSafeInteger(n) && n >= 1;
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

async function read(bucket, key) {
  const o = await bucket.get(key);
  return o ? { bytes: new Uint8Array(await o.arrayBuffer()), etag: o.etag } : null;
}

/** The notice payload in envelope bytes, if it is exactly the one with this digest. */
async function noticeOf(bytes, sha) {
  if (!(bytes instanceof Uint8Array)) return null;
  try {
    const payload = fromBase64Url(JSON.parse(dec.decode(bytes)).payload);
    return (await sha256Hex(payload)) === sha ? JSON.parse(dec.decode(payload)) : null;
  } catch { return null; }
}

/** The getObject that handleReleaseRead() needs, over the releases bucket. */
export const channelReader = (bucket) => async (key) => (await read(bucket, key))?.bytes ?? null;

function validFloor(f) {
  if (f === null) return true;
  const ref = (r, n, sha) => r === null || (isObj(r) && posInt(r[n]) && HEX.test(r[sha] ?? ""));
  return isObj(f) && ref(f.release ?? null, "generation", "manifest_sha256") && ref(f.notice ?? null, "sequence", "notice_sha256");
}

/**
 * bucket:  the releases bucket (R2 get/put with onlyIf and sha256)
 * files:   publishChannel().files, or null to publish only a notice
 * notice:  signed notice bytes (signNotice)
 * keyring, channel, policy: as for createSyncClient
 * now:     ISO time
 * floor:   { release: { generation, manifest_sha256 } | null, notice: { sequence, notice_sha256 } | null } | null
 * repair:  true to write over a pointer that is corrupt, missing or below the floor (needs the floor)
 * floorNotice: for a repair, the signed notice the floor records, unless the damaged pointer still holds it
 * step:    (name) => void, called before each step; tests throw to stop there
 * Returns { ok: true, floor, wrote: [keys] } with the floor to record, or { ok: false, reason, detail, wrote }.
 */
export async function writeChannel({ bucket, files = null, notice, keyring, channel, now, policy, floor = null, repair = false, floorNotice = null, step = () => {} } = {}) {
  const wrote = [];
  const no = (reason, detail) => ({ ok: false, reason, ...(detail === undefined ? {} : { detail }), wrote });
  const nowS = Math.floor(Date.parse(now) / 1000);
  let pol;
  try { pol = resolvePolicy(policy || {}); } catch { return no("malformed-input", "policy"); }
  if (!bucket || typeof bucket.get !== "function" || typeof bucket.put !== "function" || !Number.isFinite(nowS) || !(notice instanceof Uint8Array)
    || (files !== null && !(files instanceof Map)) || !isObj(keyring) || !validFloor(floor)) return no("malformed-input");
  step("check");

  // The new notice, with the client's own checks.
  const nv = await verifyEnvelope(notice, { keyring, expectType: NOTICE_PAYLOAD_TYPE, nowS, maxBytes: NOTICE_DEFAULTS.max_notice_bytes }); // a larger one no client would read
  if (!nv.ok) return no("notice-refused", nv.reason);
  const ns = validateNotice(nv.payload, { channel, nowS });
  if (!ns.ok) return no("notice-refused", ns.reason);
  const view = noticeView(nv.payload, nv.payload_sha256);

  // The new manifest and its objects.
  let mv = null;
  const objects = [];
  if (files) {
    const bytes = files.get(PATHS.manifest);
    if (!(bytes instanceof Uint8Array)) return no("manifest-refused", "missing");
    mv = await verifyEnvelope(bytes, { keyring, expectType: MANIFEST_PAYLOAD_TYPE, nowS, maxBytes: pol.max_manifest_bytes });
    if (!mv.ok) return no("manifest-refused", mv.reason);
    const m = mv.payload;
    const ms = validateManifest(m, { channel, nowS, policy: pol });
    if (!ms.ok) return no("manifest-refused", ms.reason);
    if (Date.parse(nv.payload.issued_at) < Date.parse(m.created_at)) return no("notice-refused", NOTICE_REASONS.NOTICE_OLDER_THAN_RELEASE);
    if (generationRevoked(view, m.generation) || m.objects.some((o) => view.digests.has(o.digest) || view.ids.has(o.record_id))) return no("revoked-content");
    for (const o of m.objects) {
      const hex = o.digest.slice(7), b = files.get(PATHS.object(hex));
      if (!(b instanceof Uint8Array) || b.length !== o.size || (await sha256Hex(b)) !== hex) return no("object-refused", o.record_id);
      let record;
      try { record = JSON.parse(dec.decode(b)); } catch { return no("object-refused", o.record_id); }
      if (!validateRecord(record, o).ok) return no("object-refused", o.record_id);
      objects.push({ key: PATHS.object(hex), hex, bytes: b });
    }
    if (files.size !== m.objects.length + 1) return no("object-refused", "a file the manifest does not list");
  }

  // What the channel serves now, against the recorded floor.
  const curN = await read(bucket, PATHS.revocation), curM = await read(bucket, PATHS.manifest);
  const open = async (cur, type, shape) => {
    if (!cur) return null;
    const v = await verifyEnvelope(cur.bytes, { keyring, expectType: type, nowS });
    return v.ok && shape(v.payload).ok ? v : { corrupt: true };
  };
  const issued = (iso) => Math.floor(Date.parse(iso) / 1000);
  const oldN = await open(curN, NOTICE_PAYLOAD_TYPE, (n) => validateNotice(n, { channel, nowS: issued(n?.issued_at), policy: NOTICE_CAPS }));
  const oldM = await open(curM, MANIFEST_PAYLOAD_TYPE, (m) => validateManifest(m, { channel, nowS: issued(m?.created_at), policy: pol }));
  const fN = floor?.notice ?? null, fM = floor?.release ?? null;
  const damage = (old, f, n, sha) => {
    if (old?.corrupt) return "channel-corrupt";
    if (f && (!old || old.payload[n] < f[n] || (old.payload[n] === f[n] && old.payload_sha256 !== f[sha]))) return "channel-rolled-back";
    return null;
  };
  const dN = damage(oldN, fN, "sequence", "notice_sha256"), dM = damage(oldM, fM, "generation", "manifest_sha256");
  if (dN && !(repair === true && fN)) return no(dN, PATHS.revocation);
  if (dM && !(repair === true && fM)) return no(dM, PATHS.manifest);
  const liveN = dN ? null : oldN, liveM = dM ? null : oldM;
  if (!mv && liveM && Date.parse(nv.payload.issued_at) < Date.parse(liveM.payload.created_at)) return no("notice-refused", NOTICE_REASONS.NOTICE_OLDER_THAN_RELEASE);

  // The notice must succeed the one in force: never lower, never dropping an entry.
  let noticeNew = true;
  if (liveN) {
    const s = checkSuccession(liveN.payload, liveN.payload_sha256, nv.payload, nv.payload_sha256);
    if (!s.ok) return no("succession-refused", s.reason);
    noticeNew = !s.same;
  } else if (fN) {
    // Recognised by the recorded digest, not by its signature: its key may be the one just revoked.
    const known = nv.payload_sha256 === fN.notice_sha256 ? nv.payload : await noticeOf(floorNotice, fN.notice_sha256) ?? await noticeOf(curN?.bytes, fN.notice_sha256);
    if (nv.payload.sequence < fN.sequence) return no("succession-refused", NOTICE_REASONS.NOTICE_ROLLBACK);
    if (!known) return no("floor-notice-needed");
    const s = checkSuccession(known, fN.notice_sha256, nv.payload, nv.payload_sha256);
    if (!s.ok) return no("succession-refused", s.reason);
  }

  // The manifest must be the next one after the release in force.
  let manifestNew = !!mv;
  if (mv) {
    const m = mv.payload;
    const base = liveM ? { generation: liveM.payload.generation, manifest_sha256: liveM.payload_sha256 } : fM;
    if (base && m.generation === base.generation && mv.payload_sha256 === base.manifest_sha256) manifestNew = !liveM;
    else if (base && m.generation <= base.generation) return no("generation-rollback", { have: base.generation, got: m.generation });
    else if ((base === null) !== (m.previous === null) || (base && (m.previous.generation !== base.generation || m.previous.manifest_sha256 !== base.manifest_sha256))) return no("previous-mismatch");
  }

  step("objects");
  for (const o of objects) {
    const put = await bucket.put(o.key, o.bytes, { sha256: o.hex, onlyIf: { etagDoesNotMatch: "*" } });
    if (put) wrote.push(o.key);
    let back = await read(bucket, o.key);
    if (back && !same(back.bytes, o.bytes)) {
      // The key is the digest of the content, so other bytes there are damage. Replace exactly those bytes.
      if (await bucket.put(o.key, o.bytes, { sha256: o.hex, onlyIf: { etagMatches: back.etag } })) wrote.push(o.key);
      back = await read(bucket, o.key);
    }
    if (!back || !same(back.bytes, o.bytes)) return no("read-back-mismatch", o.key);
  }

  const point = async (key, bytes, cur) => {
    const put = await bucket.put(key, bytes, { sha256: await sha256Hex(bytes), onlyIf: cur ? { etagMatches: cur.etag } : { etagDoesNotMatch: "*" } });
    if (!put) return no("conflict", key);
    wrote.push(key);
    const back = await read(bucket, key);
    return back && same(back.bytes, bytes) ? null : no("read-back-mismatch", key);
  };
  step("notice");
  if (noticeNew) { const bad = await point(PATHS.revocation, notice, curN); if (bad) return bad; }
  step("manifest");
  if (manifestNew) {
    // Another publisher may have moved the notice on; its newer revocations must not be paired with a release it never saw.
    const n = await read(bucket, PATHS.revocation);
    if (!n || !same(n.bytes, noticeNew ? notice : curN.bytes)) return no("conflict", PATHS.revocation);
    const bad = await point(PATHS.manifest, files.get(PATHS.manifest), curM);
    if (bad) return bad;
  }
  step("done");
  const release = mv ? { generation: mv.payload.generation, manifest_sha256: mv.payload_sha256 }
    : liveM ? { generation: liveM.payload.generation, manifest_sha256: liveM.payload_sha256 } : fM;
  return { ok: true, reason: "ok", wrote, floor: { release, notice: { sequence: nv.payload.sequence, notice_sha256: nv.payload_sha256 } } };
}
