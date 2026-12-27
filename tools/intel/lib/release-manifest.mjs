// Signed, versioned intelligence release manifests (INT-027, #1095).
//
// Internal engineering-intelligence system only. Worker and Node compatible:
// WebCrypto (Ed25519, SHA-256) only, no `node:` import, no network, no clock,
// no import from worker/. Keys are CryptoKeys supplied by the caller; this
// module never generates, stores or prints key material.
//
// A release lists admitted knowledge objects by content digest. It is built
// only from items that are, at build time:
//   - `admitted` in the INT-025 admission log (approved, not revoked), with an
//     approval the INT-026 reviewer gate allowed, and a log that verifies;
//   - still permitted by INT-023 usage rights for the release uses;
//   - backed by an object whose bytes hash to the approved digest.
// Everything else is excluded with a reason; nothing is guessed.
//
// The manifest is canonical JSON (sorted keys, no whitespace) carrying the
// schema, a monotonic generation, a link to the previous manifest, creation
// and expiry times, and one entry per object. It is signed with Ed25519 by the
// `release` identity (INTEL_RELEASE_SIGNING_KEY in intel.identities.v1).
// Ed25519 is deterministic, so the same inputs give byte-identical signed
// releases.
//
//   buildManifest(input, deps)          -> { ok, manifest, excluded, reason? }
//   signManifest(manifest, { keyId, privateKey }) -> envelope
//   verifyRelease(envelope, opts)       -> { ok, reason, detail? }
//   manifestDigest(manifest)            -> "sha256:<hex>"
//   d1ReleaseRow(envelope)              -> ei_releases row (INT-019)

import { canonicalJson } from "./crosswalk.js";
import { admissionRecord, replay, verifyAudit } from "./admission.mjs";

export const RELEASE_SCHEMA = "intel.release-manifest.v1";
export const RELEASE_VERSION = 1;
export const SIGNATURE_ALG = "Ed25519";
export const MAX_VALIDITY_DAYS = 30;
export const DEFAULT_RELEASE_USES = Object.freeze(["storage", "indexing", "rag"]);
export const RELEASABLE_CLASSES = Object.freeze(["ci-public", "ci-internal", "knowledge-candidate"]);
export const MAX_ENTRIES = 10000;
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

// Why an item was left out of a build.
export const EXCLUSIONS = Object.freeze([
  "unknown-item",
  "not-admitted",
  "not-reviewer-authorized",
  "data-class-not-releasable",
  "rights-not-permitted",
  "object-missing",
  "object-digest-mismatch",
  "duplicate-item",
]);
// Why a build or a verification failed.
export const REASONS = Object.freeze([
  "ok",
  "malformed-input",
  "admission-log-invalid",
  "rights-check-unavailable",
  "object-store-unavailable",
  "invalid-generation",
  "invalid-window",
  "empty-release",
  "too-many-entries",
  "malformed-envelope",
  "unsupported-schema",
  "non-canonical",
  "untrusted-key",
  "key-revoked",
  "signature-invalid",
  "release-id-mismatch",
  "not-yet-valid",
  "expired",
  "rollback",
  "previous-mismatch",
  "unapproved-record",
  "object-tampered",
]);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MEDIA = /^[a-z]+\/[a-z0-9.+-]{1,100}$/;
const DAY_MS = 86_400_000;
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isTime = (t) => typeof t === "string" && ISO.test(t) && !Number.isNaN(Date.parse(t));
const enc = (s) => new TextEncoder().encode(s);
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
const b64u = (buf) => {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64u = (s) => {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]+$/.test(s)) return null;
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const bytes = Uint8Array.from(b, (c) => c.charCodeAt(0));
  return b64u(bytes) === s ? bytes : null; // one spelling per value: the unused last bits are zero
};

export async function sha256Digest(bytes) {
  return "sha256:" + hex(await crypto.subtle.digest("SHA-256", bytes));
}

/** The canonical bytes a release signature covers. */
export const canonicalBytes = (manifest) => enc(canonicalJson(manifest));

export async function manifestDigest(manifest) {
  return sha256Digest(canonicalBytes(manifest));
}

/**
 * input: {
 *   admission,            // INT-025 admission ledger (createAdmission/replay)
 *   items: [{ item_id, media_type }],
 *   generation,           // integer >= 1, > previous.generation
 *   previous,             // null for the first release, or { generation, manifest_digest, manifest }:
 *                         // the log must still hold every entry that manifest was built from
 *   created_at, expires_at,
 * }
 * deps: {
 *   rightsPermit(subject, uses, at) -> { permitted }   (INT-023)
 *   getObject(digest) -> Promise<Uint8Array|null>      (INT-020 CAS, evidence bucket)
 *   releaseUses?: [use]                                 (default storage, indexing, rag)
 *   requireReviewerGate?: bool                          (default true: INT-026 must have allowed the approval)
 * }
 */
export async function buildManifest(input, deps = {}) {
  const fail = (reason, extra = {}) => ({ ok: false, reason, manifest: null, excluded: [], ...extra });
  if (!isObj(input) || !isObj(input.admission) || !Array.isArray(input.admission.log) || !Array.isArray(input.items)) return fail("malformed-input");
  if (!Number.isSafeInteger(input.generation) || input.generation < 1) return fail("invalid-generation");
  if (input.previous !== null) {
    if (!isObj(input.previous) || !Number.isSafeInteger(input.previous.generation) || !DIGEST.test(input.previous.manifest_digest ?? "")) return fail("malformed-input");
    if (input.generation <= input.previous.generation) return fail("invalid-generation");
    let same = false;
    try { same = input.previous.manifest.generation === input.previous.generation && (await manifestDigest(input.previous.manifest)) === input.previous.manifest_digest; } catch { same = false; }
    if (!same) return fail("previous-mismatch");
  } else if (input.generation !== 1) return fail("invalid-generation");
  if (!isTime(input.created_at) || !isTime(input.expires_at)) return fail("invalid-window");
  const span = Date.parse(input.expires_at) - Date.parse(input.created_at);
  if (span <= 0 || span > MAX_VALIDITY_DAYS * DAY_MS) return fail("invalid-window");
  if (input.items.length > MAX_ENTRIES) return fail("too-many-entries");
  if (typeof deps.rightsPermit !== "function") return fail("rights-check-unavailable");
  if (typeof deps.getObject !== "function") return fail("object-store-unavailable");
  const audit = verifyAudit(input.admission.log);
  if (!audit.ok) return fail("admission-log-invalid", { detail: audit.problems.slice(0, 5) });

  // A cut-off end leaves a log that verifies, and could hide a revocation.
  if (input.previous !== null && !logExtends(input.admission.log, input.previous.manifest.admission_log)) return fail("admission-log-invalid", { detail: "does not extend the previous release's log" });

  // The state comes from the verified log. The item map beside it is not covered by the hash chain.
  const admission = replay(input.admission.log);

  const uses = Array.isArray(deps.releaseUses) && deps.releaseUses.length ? [...deps.releaseUses] : [...DEFAULT_RELEASE_USES];
  const requireGate = deps.requireReviewerGate !== false;
  const entries = [];
  const excluded = [];
  const seen = new Set();
  for (const want of input.items) {
    const item_id = isObj(want) && typeof want.item_id === "string" ? want.item_id : null;
    const ex = (reason) => excluded.push({ item_id, reason });
    if (!item_id || !MEDIA.test(want.media_type ?? "")) { ex("unknown-item"); continue; }
    if (seen.has(item_id)) { ex("duplicate-item"); continue; }
    seen.add(item_id);
    const rec = admissionRecord(admission, item_id);
    if (!rec) { ex("unknown-item"); continue; }
    if (rec.state !== "admitted") { ex("not-admitted"); continue; }
    const approval = input.admission.log.filter((e) => e.item_id === item_id && e.command === "approve" && e.outcome === "applied").at(-1);
    if (!approval || approval.digest !== rec.digest || (requireGate && approval.gates?.reviewer !== "allowed")) { ex("not-reviewer-authorized"); continue; }
    if (!RELEASABLE_CLASSES.includes(rec.data_class)) { ex("data-class-not-releasable"); continue; }
    let rights = null;
    try { rights = deps.rightsPermit({ kind: rec.kind, id: rec.id, digest: rec.digest, data_class: rec.data_class }, uses, input.created_at); } catch { rights = null; }
    if (!isObj(rights) || rights.permitted !== true) { ex("rights-not-permitted"); continue; }
    let bytes = null;
    try { bytes = await deps.getObject(rec.digest); } catch { bytes = null; }
    if (!(bytes instanceof Uint8Array)) { ex("object-missing"); continue; }
    if ((await sha256Digest(bytes)) !== rec.digest) { ex("object-digest-mismatch"); continue; }
    entries.push({
      item_id, id: rec.id, kind: rec.kind, data_class: rec.data_class, digest: rec.digest, size: bytes.length,
      media_type: want.media_type, submitter: rec.submitter, reviewer: rec.reviewer, decided_at: rec.decided_at,
      admission_seq: approval.seq, admission_hash: approval.hash,
    });
  }
  if (entries.length === 0) return fail("empty-release", { excluded });
  entries.sort((a, b) => (a.item_id < b.item_id ? -1 : a.item_id > b.item_id ? 1 : 0));
  const log = input.admission.log;
  const body = {
    schema: RELEASE_SCHEMA,
    version: RELEASE_VERSION,
    generation: input.generation,
    previous: input.previous === null ? null : { generation: input.previous.generation, manifest_digest: input.previous.manifest_digest },
    created_at: input.created_at,
    expires_at: input.expires_at,
    release_uses: uses,
    admission_log: { length: log.length, head: log.length ? log[log.length - 1].hash : null },
    entries,
  };
  // The id names the content, so a rebuild from the same inputs has the same id.
  const release_id = "rel_" + (await sha256Digest(canonicalBytes(body))).slice(7, 39);
  return { ok: true, reason: "ok", manifest: { release_id, ...body }, excluded };
}

/** Does the log still hold, as its first entries, the log a manifest recorded as { length, head }? */
export function logExtends(log, recorded) {
  return isObj(recorded) && Number.isSafeInteger(recorded.length) && recorded.length > 0 && recorded.length <= log.length && log[recorded.length - 1].hash === recorded.head;
}

/** Sign a manifest. privateKey: an Ed25519 CryptoKey with usage "sign". */
export async function signManifest(manifest, { keyId, privateKey }) {
  if (!isObj(manifest) || manifest.schema !== RELEASE_SCHEMA) throw new TypeError("signManifest: not a release manifest");
  if (typeof keyId !== "string" || !KEY_ID.test(keyId)) throw new TypeError("signManifest: bad key id");
  const sig = await crypto.subtle.sign({ name: SIGNATURE_ALG }, privateKey, canonicalBytes(manifest));
  return { manifest, signatures: [{ alg: SIGNATURE_ALG, key_id: keyId, sig: b64u(sig) }] };
}

/** The bytes to store in the releases bucket: canonical JSON of the envelope. */
export const envelopeBytes = (envelope) => canonicalBytes(envelope);

/**
 * Verify a release before anything uses it.
 * opts: {
 *   trustedKeys: { [key_id]: { publicKey: CryptoKey, revoked_at?: ISO } },   // the release trust root
 *   now: ISO,
 *   current?: { generation, manifest_digest },   // the release now active; null for a first install
 *   isAdmitted?(entry) -> bool,                  // optional live check against the admission log
 *   getObject?(digest) -> Promise<Uint8Array|null>   // optional: verify every listed object's bytes
 *   rawBytes?: Uint8Array                        // the stored bytes, to refuse a non-canonical encoding
 * }
 * Order: structure, canonical form, signature (trusted, unrevoked key),
 * release id, time window, generation (no rollback, linked to current),
 * admission, objects.
 */
export async function verifyRelease(envelope, opts = {}) {
  const no = (reason, detail) => ({ ok: false, reason, ...(detail === undefined ? {} : { detail }) });
  if (!isObj(envelope) || !isObj(envelope.manifest) || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0 || envelope.signatures.length > 4) return no("malformed-envelope");
  if (Object.keys(envelope).some((k) => k !== "manifest" && k !== "signatures")) return no("malformed-envelope");
  const m = envelope.manifest;
  if (m.schema !== RELEASE_SCHEMA || m.version !== RELEASE_VERSION) return no("unsupported-schema");
  const shape = manifestShapeProblem(m);
  if (shape) return no("malformed-envelope", shape);
  if (opts.rawBytes !== undefined) {
    // ignoreBOM keeps a leading byte order mark in the text, so it counts as a difference.
    let text, parsed;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(opts.rawBytes); parsed = JSON.parse(text); } catch { return no("non-canonical"); }
    if (canonicalJson(parsed) !== text) return no("non-canonical");
    if (canonicalJson(parsed) !== canonicalJson(envelope)) return no("non-canonical");
  }

  // Signature: at least one by a trusted, unrevoked release key; none invalid.
  const keys = isObj(opts.trustedKeys) ? opts.trustedKeys : {};
  const now = isTime(opts.now) ? Date.parse(opts.now) : NaN;
  if (Number.isNaN(now)) return no("malformed-envelope", "now");
  let good = 0;
  for (const s of envelope.signatures) {
    if (!isObj(s) || s.alg !== SIGNATURE_ALG || typeof s.key_id !== "string") return no("malformed-envelope", "signature");
    const k = Object.hasOwn(keys, s.key_id) ? keys[s.key_id] : null;
    if (!k) return no("untrusted-key", s.key_id.slice(0, 64));
    // Compared with now, not created_at: whoever holds a stolen key chooses created_at.
    if (k.revoked_at != null && !(Date.parse(k.revoked_at) > now)) return no("key-revoked", s.key_id);
    const sig = unb64u(s.sig);
    let ok = false;
    try { ok = sig !== null && (await crypto.subtle.verify({ name: SIGNATURE_ALG }, k.publicKey, sig, canonicalBytes(m))); } catch { ok = false; }
    if (!ok) return no("signature-invalid", s.key_id);
    good++;
  }
  if (good === 0) return no("signature-invalid");

  const { release_id, ...body } = m;
  if (release_id !== "rel_" + (await sha256Digest(canonicalBytes(body))).slice(7, 39)) return no("release-id-mismatch");

  if (now + MAX_CLOCK_SKEW_MS < Date.parse(m.created_at)) return no("not-yet-valid");
  if (now >= Date.parse(m.expires_at)) return no("expired");

  const cur = opts.current ?? null;
  if (cur) {
    if (!Number.isSafeInteger(cur.generation) || !DIGEST.test(cur.manifest_digest ?? "")) return no("malformed-envelope", "current");
    if (m.generation <= cur.generation) return no("rollback", { have: cur.generation, got: m.generation });
    if (m.previous === null || m.previous.generation !== cur.generation || m.previous.manifest_digest !== cur.manifest_digest) return no("previous-mismatch");
  }

  if (typeof opts.isAdmitted === "function") {
    for (const e of m.entries) {
      let ok = false;
      try { ok = opts.isAdmitted(e) === true; } catch { ok = false; }
      if (!ok) return no("unapproved-record", e.item_id);
    }
  }
  if (typeof opts.getObject === "function") {
    for (const e of m.entries) {
      let bytes = null;
      try { bytes = await opts.getObject(e.digest); } catch { bytes = null; }
      if (!(bytes instanceof Uint8Array) || bytes.length !== e.size || (await sha256Digest(bytes)) !== e.digest) return no("object-tampered", e.item_id);
    }
  }
  return { ok: true, reason: "ok", release_id, generation: m.generation, manifest_digest: await manifestDigest(m) };
}

function manifestShapeProblem(m) {
  const keys = ["release_id", "schema", "version", "generation", "previous", "created_at", "expires_at", "release_uses", "admission_log", "entries"];
  if (Object.keys(m).length !== keys.length || keys.some((k) => !Object.hasOwn(m, k))) return "fields";
  if (typeof m.release_id !== "string" || !/^rel_[0-9a-f]{32}$/.test(m.release_id)) return "release_id";
  if (!Number.isSafeInteger(m.generation) || m.generation < 1) return "generation";
  if (m.previous !== null && (!isObj(m.previous) || !Number.isSafeInteger(m.previous.generation) || m.previous.generation >= m.generation || !DIGEST.test(m.previous.manifest_digest ?? ""))) return "previous";
  if (m.previous === null && m.generation !== 1) return "previous";
  if (!isTime(m.created_at) || !isTime(m.expires_at)) return "window";
  const span = Date.parse(m.expires_at) - Date.parse(m.created_at);
  if (span <= 0 || span > MAX_VALIDITY_DAYS * DAY_MS) return "window";
  if (!Array.isArray(m.release_uses) || m.release_uses.some((u) => typeof u !== "string")) return "release_uses";
  if (!Array.isArray(m.entries) || m.entries.length === 0 || m.entries.length > MAX_ENTRIES) return "entries";
  const fields = ["item_id", "id", "kind", "data_class", "digest", "size", "media_type", "submitter", "reviewer", "decided_at", "admission_seq", "admission_hash"].sort().join();
  let prev = "";
  for (const e of m.entries) {
    if (!isObj(e) || Object.keys(e).sort().join() !== fields) return "entry-fields";
    if (!DIGEST.test(e.digest) || !Number.isSafeInteger(e.size) || e.size < 0 || !RELEASABLE_CLASSES.includes(e.data_class) || typeof e.reviewer !== "string") return "entry";
    if (typeof e.item_id !== "string" || e.item_id <= prev) return "entry-order";
    prev = e.item_id;
  }
  return null;
}

/** An `isAdmitted` check for verifyRelease against a live admission ledger. */
export const admittedIn = (admission) => (entry) => {
  const rec = admissionRecord(admission, entry.item_id);
  return !!rec && rec.state === "admitted" && rec.digest === entry.digest;
};

/** The INT-019 ei_releases row for a signed release (manifest bytes stored in the releases bucket). */
export async function d1ReleaseRow(envelope, { createdAtMs }) {
  return {
    id: envelope.manifest.release_id,
    version: envelope.manifest.generation,
    manifest_bucket: "releases",
    manifest_digest: (await sha256Digest(envelopeBytes(envelope))).slice(7),
    signer_role: "release",
    signer_key_id: envelope.signatures[0].key_id,
    created_at: createdAtMs,
  };
}
