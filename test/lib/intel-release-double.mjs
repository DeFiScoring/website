/* TEST DOUBLE for the INT-027 release publisher (#1095). Not a release tool.
 *
 * It builds knowledge records and signed release manifests in the shape the
 * INT-028 sync client accepts (tools/intel/contracts/sync-client.v1.json,
 * accepts.release_manifest), with throw-away Ed25519 keys made at run time.
 * INT-027's own builder replaces it once it lands; this file exists so the
 * client, revocation and adversarial suites run on synthetic data today.
 */
import { generateSigningKeyPair } from "../../tools/intel/lib/signature.js";
import { signEnvelope, sha256Hex, canonicalJson } from "../../tools/intel/lib/signed-envelope.mjs";

const enc = new TextEncoder();

export const CHANNEL = "intel-knowledge";
export const T0 = Date.parse("2026-12-20T12:00:00Z");
export const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export async function makeKey(keyId, { identity = "release", status = "active", notBefore = T0 - 86400e3, notAfter = T0 + 365 * 86400e3 } = {}) {
  const kp = await generateSigningKeyPair();
  return { keyId, privateKey: kp.privateKey, entry: { identity, public_key: kp.public_key, not_before: iso(notBefore), not_after: iso(notAfter), status } };
}

export function keyringOf(...keys) {
  return Object.fromEntries(keys.map((k) => [k.keyId, { ...k.entry }]));
}

let seq = 0;
export function record(id, { kind = "repair-pattern", title, data = {}, evidence = [], depends_on = [], candidate_id, decision_id } = {}) {
  seq++;
  return {
    schema: "intel.knowledge-record", version: 1, record_id: id, kind, class: "admitted-knowledge",
    title: title || `Synthetic ${kind} ${id}`, data, evidence, depends_on,
    provenance: { candidate_id: candidate_id || `cnd_${id.replace(/[^A-Za-z0-9_-]/g, "_")}`, decision_id: decision_id || seq },
  };
}

export const recordBytes = (r) => enc.encode(canonicalJson(r));

/** Build { manifest, objects: Map(path -> bytes) } from records. */
export async function buildRelease(records, { generation, previous = null, created = T0, ttlS = 7 * 86400, channel = CHANNEL, releaseId } = {}) {
  const objects = new Map();
  const list = [];
  for (const item of records) {
    // An item is a record, or { record, bytes } to publish chosen bytes under that record's entry.
    const r = item.record || item;
    const b = item.bytes || recordBytes(r);
    const hex = await sha256Hex(b);
    objects.set(`objects/sha256/${hex}`, b);
    list.push({ digest: `sha256:${hex}`, size: b.length, record_id: r.record_id, class: "admitted-knowledge", admission: { candidate_id: r.provenance.candidate_id, decision_id: r.provenance.decision_id } });
  }
  list.sort((a, b) => (a.digest < b.digest ? -1 : 1));
  const manifest = {
    schema: "intel.release-manifest", version: 1, channel, generation, release_id: releaseId || `rel_gen${generation}`,
    created_at: iso(created), expires_at: iso(created + ttlS * 1000), previous,
    record_schema: { schema: "intel.knowledge-record", version: 1 }, objects: list,
  };
  return { manifest, objects };
}

export async function sign(key, payloadType, payload) {
  return signEnvelope({ payloadType, payload, privateKey: key.privateKey, keyId: key.keyId });
}

export async function manifestSha(manifest) {
  return sha256Hex(enc.encode(canonicalJson(manifest)));
}

/** A mutable in-memory release channel: path -> bytes | { reason }. */
export function channelStore() {
  const m = new Map();
  return {
    map: m,
    async publish(key, release) {
      m.set("manifests/latest", await sign(key, "intel.release-manifest.v1", release.manifest));
      for (const [k, v] of release.objects) m.set(k, v);
    },
    get: (k) => m.get(k),
  };
}
