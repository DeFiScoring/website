/* Release channel publisher: INT-027 release -> INT-028 channel files (#1095, #1096, #1097).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 * Contract: tools/intel/contracts/release-channel.v1.json.
 *
 * INT-027 signs a release over admitted objects (release-manifest.mjs). The
 * INT-028 client reads another envelope and manifest shape, and knowledge
 * records that carry their admission provenance. This module joins the two:
 *
 *   publishChannel(...)       verified INT-027 release -> { files, manifest, ... }
 *   revocationsFor(...)       admission log -> records to revoke in the next
 *                             INT-029 notice, and items still to revoke
 *   candidateBytes(...)       the approved object format (intel.knowledge-candidate)
 *
 * The approved object is a CANDIDATE, without provenance: a record names the
 * decision that admitted it, and that decision approves a digest, so the
 * approved bytes cannot contain it. The record is derived from the candidate
 * and the approving log entry by a fixed rule, and nothing else is added.
 *
 * Rules: default deny; one bad object refuses the whole release, because the
 * INT-027 signature covers the whole set. Admission state comes from replaying
 * the log, never from a caller's item map. No I/O, no clock, no key handling:
 * the caller supplies the release identity's CryptoKey and the time. A failure
 * returns { ok: false, reason } and no files.
 */
import { canonicalJson, sha256Hex, signEnvelope } from "./signed-envelope.mjs";
import { verifyRelease, logExtends } from "./release-manifest.mjs";
import { replay } from "./admission.mjs";
import { checkCandidate, releaseDecision } from "./candidate-check.mjs";
import { MANIFEST_SCHEMA, MANIFEST_VERSION, MANIFEST_PAYLOAD_TYPE, RECORD_SCHEMA, RECORD_VERSION, RECORD_CLASS, PATHS, validateManifest, validateRecord, resolvePolicy } from "./sync-client.mjs";
import { admissionPlan, validateNotice, noticeView, noticeSha, generationRevoked, REASONS as REVOCATION_REASONS } from "./revocation.mjs";

export const CHANNEL_CONTRACT = "intel.release-channel.v1";
export const CHANNEL_VERSION = 1;
export const CANDIDATE_SCHEMA = "intel.knowledge-candidate";
export const CANDIDATE_VERSION = 1;
export const CANDIDATE_FIELDS = Object.freeze(["data", "depends_on", "evidence", "kind", "record_id", "schema", "title", "version"]);

export const REASONS = Object.freeze([
  "ok",
  "malformed-input",
  "admission-log-invalid",
  "release-refused",
  "notice-invalid",
  "generation-revoked",
  "rights-not-permitted",
  "candidate-malformed",
  "candidate-mismatch",
  "candidate-blocked",
  "flags-unacknowledged",
  "manifest-refused",
]);

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const lower = (s) => (typeof s === "string" ? s.toLowerCase() : s);

/** The canonical bytes to submit for admission. Provenance is not part of them. */
export function candidateBytes({ record_id, kind, title, data = {}, evidence = [], depends_on = [] }) {
  return enc.encode(canonicalJson({ schema: CANDIDATE_SCHEMA, version: CANDIDATE_VERSION, record_id, kind, title, data, evidence, depends_on }));
}

/**
 * adm_<32 hex> -> cnd_<first 24 hex>. The full hash is a long random-looking
 * token, which the INT-015 detector correctly treats as a possible credential
 * (tokens of 32 characters or more), so a real id would block its own release.
 * 96 bits identify the subject; publishChannel refuses a collision.
 */
export const candidateIdFor = (itemId) => "cnd_" + String(itemId).replace(/^adm_/, "").slice(0, 24);

/** The one record a candidate and its approving log entry produce. */
export function recordFrom(candidate, entry) {
  const { schema, version, ...body } = candidate;
  return {
    schema: RECORD_SCHEMA, version: RECORD_VERSION, class: RECORD_CLASS, ...body,
    provenance: { candidate_id: candidateIdFor(entry.item_id), decision_id: entry.admission_seq },
  };
}

function parseCandidate(bytes) {
  let text, c;
  try { text = dec.decode(bytes); c = JSON.parse(text); } catch { return null; }
  if (!isObj(c) || Object.keys(c).sort().join() !== CANDIDATE_FIELDS.join()) return null;
  if (c.schema !== CANDIDATE_SCHEMA || c.version !== CANDIDATE_VERSION) return null;
  try { return canonicalJson(c) === text ? c : null; } catch { return null; }
}

/**
 * rightsPermit: (subject, uses, at) -> { permitted } (INT-023), asked again now: a right can be
 *            withdrawn between the build and the publication. Required.
 * release:   signed INT-027 envelope
 * verify:    { trustedKeys, current }  passed to verifyRelease
 * log:       the INT-025 admission log
 * getObject: (digest) -> Uint8Array | null
 * channel:   { name, previous: { generation, manifest_sha256 } | null }
 * notice:    the current INT-029 notice payload (required: a client without one serves nothing)
 * evidence:  Map digest -> { bytes, trust };  acks, canaries: see candidate-check.mjs
 * signer:    { keyId, privateKey } of the release identity;  now: ISO time;  policy: client policy
 */
export async function publishChannel({ release, verify = {}, log, getObject, rightsPermit, channel, notice, evidence = new Map(), acks = [], canaries = [], signer, now, policy } = {}) {
  const no = (reason, detail) => ({ ok: false, reason, ...(detail === undefined ? {} : { detail }) });
  const nowS = Math.floor(Date.parse(now) / 1000);
  if (!Number.isFinite(nowS) || typeof getObject !== "function" || typeof rightsPermit !== "function" || !isObj(channel) || channel.previous === undefined || !isObj(signer) || !(evidence instanceof Map)) return no("malformed-input");
  let pol;
  try { pol = resolvePolicy(policy || {}); } catch { return no("malformed-input", "policy"); }

  let adm;
  try { adm = replay(log); } catch { return no("admission-log-invalid"); }
  const admitted = (e) => {
    const item = adm.items.get(e.item_id), a = adm.log[e.admission_seq - 1];
    return !!item && item.state === "approved" && item.digest === e.digest && item.subject.id === e.id && item.subject.kind === e.kind
      && !!a && a.hash === e.admission_hash && a.item_id === e.item_id && a.command === "approve" && a.outcome === "applied" && a.digest === e.digest;
  };
  // A key revoked by now is refused outright. created_at is chosen by whoever holds the key, so it cannot date a signature.
  const trustedKeys = Object.fromEntries(Object.entries(isObj(verify.trustedKeys) ? verify.trustedKeys : {}).filter(([, k]) => isObj(k) && !(k.revoked_at && !(Date.parse(k.revoked_at) > nowS * 1000))));
  const v = await verifyRelease(release, { trustedKeys, current: verify.current ?? null, now, isAdmitted: admitted, getObject });
  if (!v.ok) return no("release-refused", v.reason);
  const m = release.manifest;
  if (!logExtends(adm.log, m.admission_log)) return no("admission-log-invalid", "does not extend the release's log");

  const nv = validateNotice(notice, { channel: channel.name, nowS });
  if (!nv.ok) return no("notice-invalid", nv.reason);
  // INT-029 release binding: clients refuse a release created after their applied notice was issued.
  // No clock-skew allowance here, so what is published is never on the edge of a client's allowance.
  if (Date.parse(notice.issued_at) < Date.parse(m.created_at)) return no("notice-invalid", REVOCATION_REASONS.NOTICE_OLDER_THAN_RELEASE);
  const view = noticeView(notice, await noticeSha(notice));
  if (generationRevoked(view, m.generation)) return no("generation-revoked");

  const records = [], admissions = new Map(), files = new Map(), objects = [];
  for (const e of m.entries) {
    let rights = null;
    try { rights = rightsPermit({ kind: e.kind, id: e.id, digest: e.digest, data_class: e.data_class }, m.release_uses, now); } catch { rights = null; }
    if (rights?.permitted !== true) return no("rights-not-permitted", e.item_id);
    const cand = parseCandidate(await getObject(e.digest));
    if (!cand) return no("candidate-malformed", e.item_id);
    if (cand.record_id !== e.id || cand.kind !== e.kind) return no("candidate-mismatch", e.item_id);
    const record = recordFrom(cand, e);
    const shape = validateRecord(record);
    if (!shape.ok) return no("candidate-malformed", e.item_id);
    const bytes = enc.encode(canonicalJson(record));
    const hex = await sha256Hex(bytes);
    const digest = `sha256:${hex}`;
    const item = adm.items.get(e.item_id);
    // Ids compare case-insensitively in INT-025; the candidate check compares exactly, so fold them here.
    if (admissions.has(record.provenance.candidate_id)) return no("candidate-mismatch", e.item_id);
    const reviewer = lower(item.decided_by.id);
    const processors = item.processors.map(lower);
    admissions.set(record.provenance.candidate_id, {
      state: "admitted", submitter_id: lower(item.submitter.id), reviewer_id: reviewer,
      processor_id: processors.includes(reviewer) ? reviewer : processors[0],
      // The approved digest was checked against the candidate above; the record is derived from exactly those bytes.
      approved_digest: digest,
    });
    records.push({ record, digest });
    files.set(PATHS.object(hex), bytes);
    objects.push({ digest, size: bytes.length, record_id: record.record_id, class: RECORD_CLASS, admission: { ...record.provenance } });
  }
  const res = await checkCandidate({ records, admissions, evidence, revoked: view, canaries });
  const d = releaseDecision(res, (Array.isArray(acks) ? acks : []).map((a) => (isObj(a) ? { ...a, reviewer_id: lower(a.reviewer_id) } : a)), admissions, records);
  if (!d.release) return { ...no(res.ok ? "flags-unacknowledged" : "candidate-blocked"), findings: res.ok ? res.flagged : res.blocked };

  objects.sort((a, b) => (a.digest < b.digest ? -1 : 1));
  const manifest = {
    schema: MANIFEST_SCHEMA, version: MANIFEST_VERSION, channel: channel.name, generation: m.generation, release_id: m.release_id,
    created_at: m.created_at, expires_at: m.expires_at, previous: channel.previous === null ? null : { ...channel.previous },
    record_schema: { schema: RECORD_SCHEMA, version: RECORD_VERSION }, objects,
  };
  // The client's own validator decides whether this manifest is publishable.
  const mv = validateManifest(manifest, { channel: channel.name, nowS, policy: pol });
  if (!mv.ok) return no("manifest-refused", `${mv.reason}:${mv.detail}`);
  if ((manifest.previous?.generation ?? 0) !== (m.previous?.generation ?? 0)) return no("manifest-refused", "previous-generation");
  let envelope;
  try { envelope = await signEnvelope({ payloadType: MANIFEST_PAYLOAD_TYPE, payload: manifest, privateKey: signer.privateKey, keyId: signer.keyId }); } catch { return no("malformed-input", "signer"); }
  if (envelope.length > pol.max_manifest_bytes) return no("manifest-refused", "envelope-oversized");
  files.set(PATHS.manifest, envelope);
  return { ok: true, reason: "ok", files, manifest, manifest_sha256: await sha256Hex(enc.encode(canonicalJson(manifest))), records };
}

/**
 * Carry admission revocations to clients. published: every record ever put on
 * the channel, [{ record, digest }].
 *   revoke:  pass to buildNotice({ addRecords: revoke, records: published.map(x => x.record) })
 *   pending: admitted items that depend on a revoked one; a reviewer must still
 *            revoke them in admission (the notice already hides them)
 */
export function revocationsFor({ log, published, reasonFor = () => "incorrect" }) {
  const adm = replay(log);
  const stateOf = new Map([...adm.items.values()].map((i) => [candidateIdFor(i.item_id), i]));
  const revoke = new Map();
  for (const { record } of published) {
    const item = stateOf.get(record.provenance.candidate_id);
    // A published record whose admission is gone, or no longer approved, is revoked (default deny).
    // By id, not digest: a revoked subject is terminal in INT-025, so every version of it goes.
    if (!item || item.state !== "approved") revoke.set(record.record_id, { record_id: record.record_id, digest: null, reason_code: reasonFor(record) });
  }
  const list = [...revoke.values()].sort((a, b) => (a.record_id < b.record_id ? -1 : 1));
  const plan = admissionPlan(published.map((x) => x.record), list.map((r) => r.record_id));
  const pending = [...new Set(plan.filter((p) => p.dependent && stateOf.get(p.candidate_id)?.state === "approved").map((p) => stateOf.get(p.candidate_id).item_id))].sort();
  return { revoke: list, pending };
}
