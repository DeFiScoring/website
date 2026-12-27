/* Signed envelopes for intelligence releases (INT-028 #1096; used by INT-029 #1097).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 *
 * An envelope carries one canonical-JSON payload and one Ed25519 signature:
 *
 *   { "schema": "intel.signed-envelope", "version": 1,
 *     "payload_type": "intel.release-manifest.v1" | "intel.revocation-notice.v1",
 *     "payload": "<base64url of the canonical JSON bytes>",
 *     "signature": { "key_id": "<key id>", "sig": "<base64url, 64 bytes>" } }
 *
 * The signed message is pae(payload_type, payload): a fixed prefix, the type
 * and the encoded payload, one per line. A signature over a manifest can
 * therefore never verify as a revocation notice, or the reverse.
 *
 * Keys use the INT-018 keyring format (tools/intel/lib/signature.js):
 *   { [key_id]: { identity, public_key, not_before, not_after, status } }
 * Only identity "release" may sign either payload type (intel.identities.v1:
 * release.sign and revocation.publish are release grants). A key must be
 * active or retiring, inside its window at the verification time, and not a
 * weak or small-order point.
 *
 * The payload must be the canonical form of what it parses to: sorted keys,
 * no whitespace, no duplicate keys, no lone surrogates. A non-canonical
 * payload is refused, so two parsers can never read one envelope differently.
 *
 * verifyEnvelope never throws: { ok: true, payload, payload_sha256, key_id }
 * or { ok: false, reason } with a REASONS value.
 */
import { toBase64Url, fromBase64Url, weakPublicKeyReason, KEY_STATES } from "./signature.js";

export const ENVELOPE_SCHEMA = "intel.signed-envelope";
export const ENVELOPE_VERSION = 1;
export const PAYLOAD_TYPES = Object.freeze(["intel.release-manifest.v1", "intel.revocation-notice.v1"]);
export const SIGNER_IDENTITY = "release";
export const PAE_PREFIX = "intel-envelope-v1";
export const MAX_ENVELOPE_BYTES = 4 * 1024 * 1024;

export const REASONS = Object.freeze({
  OVERSIZED: "envelope-oversized",
  MALFORMED: "envelope-malformed",
  WRONG_TYPE: "envelope-wrong-type",
  NON_CANONICAL: "payload-non-canonical",
  UNKNOWN_KEY: "key-unknown",
  KEY_IDENTITY: "key-wrong-identity",
  KEY_STATE: "key-not-usable",
  KEY_WINDOW: "key-outside-window",
  KEY_WEAK: "key-weak",
  BAD_SIGNATURE: "signature-invalid",
});

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });
const KEY_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

function subtle() {
  const s = globalThis.crypto && globalThis.crypto.subtle;
  if (!s) throw new Error("WebCrypto subtle is unavailable");
  return s;
}

/** Canonical JSON: sorted keys, no whitespace; refuses non-finite numbers and lone surrogates. */
export function canonicalJson(v) {
  if (v === null || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new TypeError("non-finite number");
    return JSON.stringify(v);
  }
  if (typeof v === "string") {
    if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(v)) throw new TypeError("lone surrogate");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  if (isObj(v)) {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new TypeError("not a plain object");
    return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
  }
  throw new TypeError(`cannot canonicalise ${typeof v}`);
}

export async function sha256Hex(bytes) {
  const d = new Uint8Array(await subtle().digest("SHA-256", bytes));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function pae(payloadType, payloadB64) {
  return enc.encode(`${PAE_PREFIX}\n${payloadType}\n${payloadB64}`);
}

function toSeconds(v) {
  if (typeof v === "number" && Number.isFinite(v)) return Math.floor(v);
  if (typeof v === "string") {
    if (/^[0-9]+$/.test(v)) return Number(v);
    const t = Date.parse(v);
    if (Number.isFinite(t)) return Math.floor(t / 1000);
  }
  return NaN;
}

/**
 * Sign a payload object. The private key is a WebCrypto Ed25519 CryptoKey
 * supplied by the caller (an offline ceremony, or a throw-away test key);
 * this module never generates, stores or logs one.
 */
export async function signEnvelope({ payloadType, payload, privateKey, keyId }) {
  if (!PAYLOAD_TYPES.includes(payloadType)) throw new TypeError(`unknown payload type ${payloadType}`);
  if (!KEY_ID_RE.test(String(keyId))) throw new TypeError("key id must be a lowercase token");
  const bytes = enc.encode(canonicalJson(payload));
  const b64 = toBase64Url(bytes);
  const sig = new Uint8Array(await subtle().sign({ name: "Ed25519" }, privateKey, pae(payloadType, b64)));
  const envelope = { schema: ENVELOPE_SCHEMA, version: ENVELOPE_VERSION, payload_type: payloadType, payload: b64, signature: { key_id: keyId, sig: toBase64Url(sig) } };
  return enc.encode(canonicalJson(envelope));
}

/**
 * Which key in the keyring may verify now, or the reason none may. With anyState, a revoked key or
 * one outside its window still counts: only for reading what this client accepted before.
 */
export function usableKey(keyring, keyId, nowS, { anyState = false } = {}) {
  if (!isObj(keyring) || !Object.prototype.hasOwnProperty.call(keyring, keyId)) return { ok: false, reason: REASONS.UNKNOWN_KEY };
  const k = keyring[keyId];
  if (!isObj(k)) return { ok: false, reason: REASONS.UNKNOWN_KEY };
  if (k.identity !== SIGNER_IDENTITY) return { ok: false, reason: REASONS.KEY_IDENTITY };
  if (!KEY_STATES.includes(k.status) || (k.status === "revoked" && !anyState)) return { ok: false, reason: REASONS.KEY_STATE };
  const nb = toSeconds(k.not_before), na = toSeconds(k.not_after);
  if (!Number.isFinite(nb) || !Number.isFinite(na) || (!anyState && (nowS < nb || nowS >= na))) return { ok: false, reason: REASONS.KEY_WINDOW };
  let raw;
  // INT-018 keyrings hold a base64url raw key or an Ed25519 JWK ({ kty: "OKP", crv: "Ed25519", x }).
  const pk = k.public_key;
  const x = typeof pk === "string" ? pk : isObj(pk) && pk.kty === "OKP" && pk.crv === "Ed25519" && !("d" in pk) && typeof pk.x === "string" ? pk.x : null;
  if (x === null) return { ok: false, reason: REASONS.KEY_WEAK };
  try { raw = fromBase64Url(x); } catch { return { ok: false, reason: REASONS.KEY_WEAK }; }
  if (weakPublicKeyReason(raw)) return { ok: false, reason: REASONS.KEY_WEAK };
  return { ok: true, raw };
}

/**
 * Verify envelope bytes. expectType pins the payload type. nowS is unix
 * seconds (the key window is checked at that time). anyKeyState: see usableKey;
 * never for bytes that come from a channel.
 */
export async function verifyEnvelope(bytes, { keyring, expectType, nowS, maxBytes = MAX_ENVELOPE_BYTES, anyKeyState = false }) {
  try {
    if (!(bytes instanceof Uint8Array)) return { ok: false, reason: REASONS.MALFORMED };
    if (bytes.length > maxBytes) return { ok: false, reason: REASONS.OVERSIZED };
    let env;
    try { env = JSON.parse(dec.decode(bytes)); } catch { return { ok: false, reason: REASONS.MALFORMED }; }
    if (!isObj(env) || !eqKeys(env, ["payload", "payload_type", "schema", "signature", "version"])) return { ok: false, reason: REASONS.MALFORMED };
    if (env.schema !== ENVELOPE_SCHEMA || env.version !== ENVELOPE_VERSION) return { ok: false, reason: REASONS.MALFORMED };
    if (!isObj(env.signature) || !eqKeys(env.signature, ["key_id", "sig"]) || typeof env.signature.key_id !== "string" || typeof env.signature.sig !== "string") return { ok: false, reason: REASONS.MALFORMED };
    if (typeof env.payload !== "string") return { ok: false, reason: REASONS.MALFORMED };
    if (env.payload_type !== expectType) return { ok: false, reason: REASONS.WRONG_TYPE };
    const key = usableKey(keyring, env.signature.key_id, nowS, { anyState: anyKeyState });
    if (!key.ok) return key;
    let sig, payloadBytes;
    try { sig = fromBase64Url(env.signature.sig); payloadBytes = fromBase64Url(env.payload); } catch { return { ok: false, reason: REASONS.MALFORMED }; }
    if (sig.length !== 64) return { ok: false, reason: REASONS.BAD_SIGNATURE };
    const pub = await subtle().importKey("raw", key.raw, { name: "Ed25519" }, false, ["verify"]);
    const good = await subtle().verify({ name: "Ed25519" }, pub, sig, pae(env.payload_type, env.payload));
    if (!good) return { ok: false, reason: REASONS.BAD_SIGNATURE };
    // Only after the signature: parse the payload and insist on its canonical form.
    let text, payload;
    try { text = dec.decode(payloadBytes); payload = JSON.parse(text); } catch { return { ok: false, reason: REASONS.NON_CANONICAL }; }
    let canon;
    try { canon = canonicalJson(payload); } catch { return { ok: false, reason: REASONS.NON_CANONICAL }; }
    if (canon !== text) return { ok: false, reason: REASONS.NON_CANONICAL };
    return { ok: true, payload, payload_sha256: await sha256Hex(payloadBytes), key_id: env.signature.key_id };
  } catch {
    return { ok: false, reason: REASONS.MALFORMED };
  }
}

function eqKeys(o, keys) {
  const k = Object.keys(o).sort();
  return k.length === keys.length && k.every((x, i) => x === keys[i]);
}
