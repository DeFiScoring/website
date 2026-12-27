// INT-018 (DeFiScoring/website#1086): signature verification and replay
// protection for the internal engineering-intelligence pipeline.
//
// Every request between pipeline identities (collector, processor, reviewer,
// release, sync) is signed with Ed25519 over a canonical request string that
// binds: contract version and scheme, method, path, query, audience, identity,
// key id, timestamp, nonce, the request Content-Type and the SHA-256 digest of
// the exact body bytes.
// The verifier holds public keys only. Nonces are reserved atomically and only
// after the signature is valid, so an attacker cannot burn a legitimate nonce.
//
// Worker-compatible: uses globalThis.crypto.subtle only; no node: imports and
// no network access. The contract lives in tools/intel/contracts/signed-request.v1.json
// and test/intel-signature.mjs asserts the constants below agree with it.

import CONTRACT from "../contracts/identities.v1.json" with { type: "json" };

export const SIGNATURE_CONTRACT_VERSION = "1";
export const SIGNATURE_SCHEME = "intel-ed25519-v1";

export const HEADERS = Object.freeze({
  signature: "x-intel-signature",
  key_id: "x-intel-key-id",
  identity: "x-intel-identity",
  audience: "x-intel-audience",
  timestamp: "x-intel-timestamp",
  nonce: "x-intel-nonce",
  content_sha256: "x-intel-content-sha256",
});

// The request's own Content-Type header is bound into the canonical request (it
// is what the receiving service parses the body as). It is optional: absent or
// empty binds the empty line. It is not an x-intel-* header on purpose: a
// second copy could disagree with the one the server actually reads.
export const CONTENT_TYPE_HEADER = "content-type";

// Order of the lines in the canonical request. Never reorder: a change is a new
// contract version and a new scheme id.
export const CANONICAL_FIELDS = Object.freeze([
  "scheme", "version", "method", "path", "query", "audience", "identity", "key_id", "timestamp", "nonce", "content_type", "body_sha256",
]);

/** The longest window a key of an identity may have: its INT-004 rotation plus overlap; without a credential there, the contract's maximum. */
const maxLifetimeDays = (identity) => {
  const c = CONTRACT.identities[identity]?.credentials?.[0];
  return c ? c.rotation_max_days + c.overlap_days : CONTRACT.max_rotation_days;
};
export const IDENTITIES = Object.freeze(["collector", "processor", "reviewer", "release", "sync"]);
export const KEY_STATES = Object.freeze(["active", "retiring", "revoked"]);
export const METHODS = Object.freeze(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

export const DEFAULT_SKEW_S = 300;
export const DEFAULT_MAX_AGE_S = 300;
// Contract ceilings. A verifier may configure tighter integer windows, never
// wider ones. Nonce reservations are held for the ceilings, not the local
// window, so verifiers with different windows can share one nonce store.
export const CONTRACT_MAX_SKEW_S = 900;
export const CONTRACT_MAX_AGE_S = 900;
export const NONCE_RETENTION_S = CONTRACT_MAX_AGE_S + CONTRACT_MAX_SKEW_S;
export const NONCE_MIN_BYTES = 16; // 128 bits
export const NONCE_MAX_CHARS = 128;
export const SIGNATURE_BYTES = 64;

export const REASONS = Object.freeze({
  invalid_config: "invalid_config",
  missing_header: "missing_header",
  malformed: "malformed",
  unknown_key: "unknown_key",
  key_not_yet_valid: "key_not_yet_valid",
  key_expired: "key_expired",
  key_revoked: "key_revoked",
  identity_key_mismatch: "identity_key_mismatch",
  wrong_audience: "wrong_audience",
  timestamp_expired: "timestamp_expired",
  timestamp_in_future: "timestamp_in_future",
  body_digest_mismatch: "body_digest_mismatch",
  bad_signature: "bad_signature",
  replay: "replay",
  nonce_store_unavailable: "nonce_store_unavailable",
});

// ---------------------------------------------------------------------------
// encoding helpers

const enc = new TextEncoder();
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/; // identity, audience, key id
const SAFE_LINE_RE = /^[\x21-\x7e]*$/; // printable ASCII, no space, no CR/LF

function subtle() {
  const s = globalThis.crypto && globalThis.crypto.subtle;
  if (!s) throw new Error("WebCrypto subtle is unavailable");
  return s;
}

export function toBase64Url(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(s) {
  if (typeof s !== "string" || !B64URL_RE.test(s) || s.length % 4 === 1) throw new Error("not base64url");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  // Reject non-canonical encodings (trailing bits set) so one value has one spelling.
  if (toBase64Url(out) !== s) throw new Error("non-canonical base64url");
  return out;
}

function bodyBytes(body) {
  if (body == null) return new Uint8Array(0);
  if (typeof body === "string") return enc.encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError("body must be a string, Uint8Array, ArrayBuffer or null");
}

/** Lowercase hex SHA-256 of the exact body bytes (empty body hashes the empty string). */
export async function bodyDigest(body) {
  const d = new Uint8Array(await subtle().digest("SHA-256", bodyBytes(body)));
  let hex = "";
  for (const b of d) hex += b.toString(16).padStart(2, "0");
  return hex;
}

// ---------------------------------------------------------------------------
// canonical request

export class CanonicalError extends Error {
  constructor(field, why) { super(`canonical request: ${field} ${why}`); this.field = field; }
}

/**
 * Validate a request path. The signed path is the raw path exactly: nothing is
 * collapsed or rewritten. Throws CanonicalError on anything ambiguous.
 */
export function normalisePath(path) {
  if (typeof path !== "string" || path.length === 0) throw new CanonicalError("path", "is required");
  if (!path.startsWith("/")) throw new CanonicalError("path", "must start with /");
  if (path.length > 1024) throw new CanonicalError("path", "is too long");
  if (!SAFE_LINE_RE.test(path)) throw new CanonicalError("path", "must be printable ASCII without spaces or line breaks");
  if (path.includes("?") || path.includes("#")) throw new CanonicalError("path", "must not carry a query or fragment");
  if (/%2e|%2f|%5c|%00|%0a|%0d/i.test(path)) throw new CanonicalError("path", "must not percent-encode dots, slashes or control bytes");
  if (path.includes("\\")) throw new CanonicalError("path", "must not contain a backslash");
  // Repeated slashes are rejected, not collapsed: routers and URL parsers
  // disagree about them ("//host/x" is a network-path reference).
  if (path.includes("//")) throw new CanonicalError("path", "must not contain repeated slashes");
  const segs = path.split("/");
  if (segs.some((s) => s === ".." || s === ".")) throw new CanonicalError("path", "must not contain dot segments");
  if (path.includes("..")) throw new CanonicalError("path", "must not contain ..");
  return path;
}

const PCT_RE = /%(?![0-9A-Fa-f]{2})/;

// application/x-www-form-urlencoded decoding of one name or value, exactly as
// URLSearchParams reads it ("+" is a space), except that malformed percent
// escapes and invalid UTF-8 are rejected instead of passed through or replaced.
function formDecode(s) {
  if (PCT_RE.test(s)) throw new CanonicalError("query", "has invalid percent-encoding");
  try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch { throw new CanonicalError("query", "has invalid percent-encoding or UTF-8"); }
}

// One strict encoding: RFC 3986 unreserved characters kept, every other UTF-8
// byte as %XX with uppercase hex. Injective, and never emits "&", "=" or "+".
function strictEncode(s) {
  let out;
  try { out = encodeURIComponent(s); } catch { throw new CanonicalError("query", "contains a lone surrogate"); }
  return out.replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

/**
 * Parse a query into [name, value] pairs, in order, as the receiving service
 * reads them. Accepted forms:
 *   - string: the raw query, with or without one leading "?", parsed with
 *     application/x-www-form-urlencoded rules (URLSearchParams semantics:
 *     "+" is a space, "k" and "k=" are both value "", empty pairs from "&&"
 *     or a trailing "&" are skipped);
 *   - URLSearchParams: iterated in order;
 *   - array of [name, value] string pairs;
 *   - plain object (prototype Object.prototype or null) with string values.
 * Anything else (Map, arrays as values, numbers, objects with other
 * prototypes) throws CanonicalError so a query can never be silently dropped.
 */
export function queryPairs(query) {
  if (query == null) return [];
  if (typeof query === "string") {
    const q = query.startsWith("?") ? query.slice(1) : query;
    if (!SAFE_LINE_RE.test(q)) throw new CanonicalError("query", "must be printable ASCII without spaces or line breaks");
    const pairs = [];
    for (const kv of q.split("&")) {
      if (kv === "") continue;
      const i = kv.indexOf("=");
      pairs.push(i < 0 ? [formDecode(kv), ""] : [formDecode(kv.slice(0, i)), formDecode(kv.slice(i + 1))]);
    }
    return pairs;
  }
  if (typeof URLSearchParams === "function" && query instanceof URLSearchParams) return [...query.entries()];
  if (Array.isArray(query)) {
    return query.map((p) => {
      if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== "string" || typeof p[1] !== "string") {
        throw new CanonicalError("query", "pair list entries must be [string, string]");
      }
      return [p[0], p[1]];
    });
  }
  if (typeof query === "object") {
    const proto = Object.getPrototypeOf(query);
    if (proto !== Object.prototype && proto !== null) throw new CanonicalError("query", "must be a string, URLSearchParams, pair list or plain object");
    return Object.keys(query).map((k) => {
      if (typeof query[k] !== "string") throw new CanonicalError("query", `value of ${JSON.stringify(k)} must be a string`);
      return [k, query[k]];
    });
  }
  throw new CanonicalError("query", "must be a string, URLSearchParams, pair list or plain object");
}

/**
 * Canonical query: each name and value strictly percent-encoded, pairs stably
 * sorted by encoded name only, so repeated names keep their order
 * (limit=10&limit=1000 differs from limit=1000&limit=10). Two queries have the
 * same canonical form if and only if the service reads the same values, in the
 * same order, for every name.
 */
export function canonicalQuery(query) {
  const enc = queryPairs(query).map(([k, v]) => [strictEncode(k), strictEncode(v)]);
  enc.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)); // Array.prototype.sort is stable
  return enc.map(([k, v]) => `${k}=${v}`).join("&");
}

const MT_TOKEN = "[!#$%&'*+.^_`|~0-9a-z-]+";
const CONTENT_TYPE_RE = new RegExp(`^(${MT_TOKEN})/(${MT_TOKEN})(?:[ \\t]*;[ \\t]*charset=(${MT_TOKEN}|"${MT_TOKEN}"))?[ \\t]*$`);

/**
 * Canonical Content-Type: "" when absent or empty; otherwise the lowercased
 * media type, optionally followed by ";charset=<lowercased token>". Any other
 * parameter, a duplicated header or anything unparsable throws CanonicalError.
 */
export function canonicalContentType(v) {
  if (v == null || v === "") return "";
  if (typeof v !== "string" || v.length > 256) throw new CanonicalError("content_type", "must be a string");
  if (/[^\x20-\x7e\t]/.test(v)) throw new CanonicalError("content_type", "must be printable ASCII without line breaks");
  const m = CONTENT_TYPE_RE.exec(v.replace(/^[ \t]+/, "").toLowerCase());
  if (!m) throw new CanonicalError("content_type", "must be type/subtype with at most a charset parameter");
  const cs = m[3] == null ? "" : `;charset=${m[3].replace(/^"|"$/g, "")}`;
  return `${m[1]}/${m[2]}${cs}`;
}

function token(field, v) {
  if (typeof v !== "string" || !TOKEN_RE.test(v)) throw new CanonicalError(field, "must be a lowercase token [a-z0-9._-], 1-64 chars");
  return v;
}

function timestampField(v) {
  const s = typeof v === "number" ? String(v) : v;
  if (typeof s !== "string" || !/^[1-9][0-9]{0,11}$/.test(s)) throw new CanonicalError("timestamp", "must be unix seconds as a decimal integer");
  return s;
}

function nonceField(v) {
  if (typeof v !== "string" || v.length > NONCE_MAX_CHARS) throw new CanonicalError("nonce", "must be base64url");
  let raw;
  try { raw = fromBase64Url(v); } catch { throw new CanonicalError("nonce", "must be canonical base64url"); }
  if (raw.length < NONCE_MIN_BYTES) throw new CanonicalError("nonce", `must carry at least ${NONCE_MIN_BYTES * 8} bits`);
  return v;
}

/**
 * The exact string that is signed. One field per line, fixed order, version and
 * scheme first; every field is validated so no value can contain a line break
 * or otherwise shift another field.
 */
export function canonicalRequest({ method, path, query, audience, identity, key_id, timestamp, nonce, content_type, body_sha256 }) {
  const m = typeof method === "string" ? method.toUpperCase() : method;
  if (!METHODS.includes(m)) throw new CanonicalError("method", `must be one of ${METHODS.join(", ")}`);
  if (typeof body_sha256 !== "string" || !HEX64_RE.test(body_sha256)) throw new CanonicalError("body_sha256", "must be 64 lowercase hex chars");
  const fields = {
    scheme: SIGNATURE_SCHEME,
    version: SIGNATURE_CONTRACT_VERSION,
    method: m,
    path: normalisePath(path),
    query: canonicalQuery(query),
    audience: token("audience", audience),
    identity: token("identity", identity),
    key_id: token("key_id", key_id),
    timestamp: timestampField(timestamp),
    nonce: nonceField(nonce),
    content_type: canonicalContentType(content_type),
    body_sha256,
  };
  for (const f of CANONICAL_FIELDS) {
    if (/[\r\n]/.test(fields[f])) throw new CanonicalError(f, "must not contain a line break");
  }
  return CANONICAL_FIELDS.map((f) => fields[f]).join("\n");
}

// ---------------------------------------------------------------------------
// keys

/** Generate a fresh Ed25519 key pair (tests, local emulation, offline key ceremony). */
export async function generateSigningKeyPair() {
  const kp = await subtle().generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const raw = new Uint8Array(await subtle().exportKey("raw", kp.publicKey));
  return { privateKey: kp.privateKey, publicKey: kp.publicKey, public_key: toBase64Url(raw) };
}

const PRIVATE_FIELD_RE = /^(private|secret|seed|d$)/i;

function hasPrivateMaterial(obj, depth = 0) {
  if (obj == null || typeof obj !== "object" || depth > 4) return false;
  for (const k of Object.keys(obj)) {
    if (PRIVATE_FIELD_RE.test(k) || /private/i.test(k)) return true;
    if (hasPrivateMaterial(obj[k], depth + 1)) return true;
  }
  return false;
}

// Edwards25519 field prime and group order.
const ED_P = (1n << 255n) - 19n;
const ED_L = (1n << 252n) + 27742317777372353535851937790883648493n;

function leToBigInt(bytes) {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

// Encodings (sign bit cleared) of the small-order points of edwards25519:
// identity, the point of order 2, the two of order 4 (y = 0) and the four of
// order 8 (two y values). y >= p (non-canonical) is rejected separately.
const SMALL_ORDER_Y = new Set([
  "0100000000000000000000000000000000000000000000000000000000000000",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
]);

/**
 * Why a raw 32-byte Ed25519 public key is unusable, or null when it is fine:
 * wrong length, non-canonical y (y >= p), or a small-order point (identity,
 * all-zero and friends) which would let signatures verify for many messages.
 */
export function weakPublicKeyReason(raw) {
  if (!(raw instanceof Uint8Array) || raw.length !== 32) return "must be 32 raw bytes";
  const y = raw.slice(); y[31] &= 0x7f;
  if (leToBigInt(y) >= ED_P) return "is a non-canonical encoding";
  let hex = "";
  for (const b of y) hex += b.toString(16).padStart(2, "0");
  if (SMALL_ORDER_Y.has(hex)) return "is a small-order point";
  return null;
}

const JWK_ALLOWED = new Set(["kty", "crv", "x", "alg", "use", "kid", "key_ops"]);

function jwkProblem(j) {
  if (j.kty !== "OKP" || j.crv !== "Ed25519" || typeof j.x !== "string") return "JWK public_key must be OKP/Ed25519 with x";
  for (const f of Object.keys(j)) if (!JWK_ALLOWED.has(f)) return `JWK public_key has unexpected member ${f}`;
  if ("alg" in j && j.alg !== "EdDSA" && j.alg !== "Ed25519") return "JWK alg must be EdDSA or Ed25519";
  if ("use" in j && j.use !== "sig") return "JWK use must be sig";
  if ("key_ops" in j && !(Array.isArray(j.key_ops) && j.key_ops.every((o) => o === "verify"))) return "JWK key_ops may only contain verify";
  return null;
}

function publicKeyBytes(pk) {
  let raw;
  if (typeof pk === "string") raw = fromBase64Url(pk);
  else if (pk && typeof pk === "object" && !Array.isArray(pk)) {
    const p = jwkProblem(pk);
    if (p) throw new Error(p);
    raw = fromBase64Url(pk.x);
  } else throw new Error("unsupported public key encoding");
  const weak = weakPublicKeyReason(raw);
  if (weak) throw new Error(`Ed25519 public key ${weak}`);
  return raw;
}

async function importPublicKey(pk) {
  return subtle().importKey("raw", publicKeyBytes(pk), { name: "Ed25519" }, false, ["verify"]);
}

function toSeconds(v) {
  if (v == null) return null;
  if (typeof v === "number" && Number.isFinite(v)) return Math.floor(v);
  if (typeof v === "string") {
    if (/^[0-9]+$/.test(v)) return Number(v);
    const t = Date.parse(v);
    if (Number.isFinite(t)) return Math.floor(t / 1000);
  }
  return NaN;
}

function nowSeconds(now) {
  if (now == null) return Math.floor(Date.now() / 1000);
  if (now instanceof Date) return Math.floor(now.getTime() / 1000);
  return toSeconds(now);
}

/**
 * Validate a keyring: { [key_id]: { identity, public_key, not_before, not_after, status } }.
 * Returns { ok, errors[] }. Rejects any private key material.
 */
export function validateKeyring(keyring, { identities = IDENTITIES } = {}) {
  const errors = [];
  if (keyring == null || typeof keyring !== "object" || Array.isArray(keyring)) return { ok: false, errors: ["keyring must be an object keyed by key_id"] };
  const seenPub = new Map();
  for (const [kid, k] of Object.entries(keyring)) {
    if (!TOKEN_RE.test(kid)) errors.push(`${kid}: key_id must be a lowercase token`);
    if (k == null || typeof k !== "object" || Array.isArray(k)) { errors.push(`${kid}: entry must be an object`); continue; }
    if (hasPrivateMaterial(k)) errors.push(`${kid}: entry contains private key material`);
    const allowed = new Set(["identity", "public_key", "not_before", "not_after", "status", "comment"]);
    for (const f of Object.keys(k)) if (!allowed.has(f)) errors.push(`${kid}: unknown field ${f}`);
    if (typeof k.identity !== "string" || !identities.includes(k.identity)) errors.push(`${kid}: identity must be one of ${identities.join(", ")}`);
    if (!KEY_STATES.includes(k.status)) errors.push(`${kid}: status must be one of ${KEY_STATES.join(", ")}`);
    const pkId = typeof k.public_key === "string" ? k.public_key : k.public_key && typeof k.public_key === "object" ? k.public_key.x : null;
    if (k.public_key == null) errors.push(`${kid}: public_key is required`);
    else {
      try { publicKeyBytes(k.public_key); } catch (e) { errors.push(`${kid}: public_key ${e.message === "not base64url" || e.message === "non-canonical base64url" ? "must be canonical base64url" : e.message}`); }
    }
    if (pkId) {
      if (seenPub.has(pkId) && seenPub.get(pkId) !== kid) errors.push(`${kid}: public key reused by ${seenPub.get(pkId)}; one key, one key_id, one identity`);
      else seenPub.set(pkId, kid);
    }
    const nb = toSeconds(k.not_before), na = toSeconds(k.not_after);
    if (nb == null || Number.isNaN(nb)) errors.push(`${kid}: not_before is required (unix seconds or ISO-8601)`);
    if (na == null || Number.isNaN(na)) errors.push(`${kid}: not_after is required (unix seconds or ISO-8601)`);
    if (Number.isFinite(nb) && Number.isFinite(na) && !(na > nb)) errors.push(`${kid}: not_after must be after not_before`);
    if (Number.isFinite(nb) && Number.isFinite(na) && !(na - nb <= maxLifetimeDays(k.identity) * 86400)) errors.push(`${kid}: the window is longer than ${maxLifetimeDays(k.identity)} days (rotation plus overlap)`);
  }
  return { ok: errors.length === 0, errors };
}

function deepFreeze(o) {
  if (o && typeof o === "object") { for (const v of Object.values(o)) deepFreeze(v); Object.freeze(o); }
  return o;
}

/**
 * Validate a keyring and return a deep-frozen copy; throws on any error.
 * verifyRequest does not validate the keyring on every call (it only fails
 * closed on entries it cannot use), so operators load keyrings through this.
 */
export function loadKeyring(keyring, opts) {
  const r = validateKeyring(keyring, opts);
  if (!r.ok) {
    const e = new Error(`invalid keyring: ${r.errors.join("; ")}`);
    e.errors = r.errors;
    throw e;
  }
  return deepFreeze(JSON.parse(JSON.stringify(keyring)));
}

/**
 * For operators: which keys sign, which only verify, which are dead.
 * signing      active and inside its window
 * verify_only  retiring and inside its window (the rotation overlap)
 * pending      active/retiring but not_before is in the future
 * expired      past not_after
 * revoked      status revoked
 * invalid      unusable entry (unknown status, missing or unparsable window);
 *              never signs, and verifyRequest rejects it
 */
export function rotationPlan(keyring, now) {
  const t = nowSeconds(now);
  const plan = { at: t, signing: [], verify_only: [], pending: [], expired: [], revoked: [], invalid: [], by_identity: {}, warnings: [] };
  for (const [kid, k0] of Object.entries(keyring || {})) {
    const k = k0 && typeof k0 === "object" ? k0 : {};
    const nb = toSeconds(k.not_before), na = toSeconds(k.not_after);
    let state;
    if (k.status === "revoked") state = "revoked";
    else if (!KEY_STATES.includes(k.status) || !Number.isFinite(nb) || !Number.isFinite(na) || !(na > nb)) state = "invalid";
    else if (t >= na) state = "expired";
    else if (t < nb) state = "pending";
    else state = k.status === "active" ? "signing" : "verify_only";
    plan[state].push(kid);
    const id = (plan.by_identity[String(k.identity)] ||= { signing: [], verify_only: [], pending: [], expired: [], revoked: [], invalid: [] });
    id[state].push(kid);
    if (state === "signing" || state === "verify_only") {
      const left = na - t;
      if (left <= 7 * 86400) plan.warnings.push(`${kid} (${k.identity}) expires in ${Math.max(0, Math.floor(left / 3600))}h`);
    }
    if (state === "invalid") plan.warnings.push(`${kid} is invalid (status or validity window); run validateKeyring`);
  }
  for (const [identity, s] of Object.entries(plan.by_identity)) {
    if (s.signing.length === 0) plan.warnings.push(`${identity} has no signing key`);
    if (s.signing.length > 1) plan.warnings.push(`${identity} has ${s.signing.length} signing keys; retire all but one`);
  }
  for (const k of Object.keys(plan)) if (Array.isArray(plan[k])) plan[k].sort();
  return plan;
}

// ---------------------------------------------------------------------------
// signing

export function newNonce(bytes = NONCE_MIN_BYTES) {
  if (bytes < NONCE_MIN_BYTES) throw new RangeError(`nonce must be at least ${NONCE_MIN_BYTES} bytes`);
  return toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
}

/**
 * Sign a request. privateKey is a CryptoKey (Ed25519, usage sign). Returns the
 * headers to send. timestamp defaults to now (unix seconds), nonce to 128 random bits.
 */
export async function signRequest({ privateKey, key_id, identity, audience, method, path, query, body, content_type, timestamp, nonce }) {
  const ts = timestamp == null ? String(Math.floor(Date.now() / 1000)) : String(timestamp);
  const n = nonce == null ? newNonce() : nonce;
  const body_sha256 = await bodyDigest(body);
  const canonical = canonicalRequest({ method, path, query, audience, identity, key_id, timestamp: ts, nonce: n, content_type, body_sha256 });
  const sig = new Uint8Array(await subtle().sign("Ed25519", privateKey, enc.encode(canonical)));
  const out = {
    [HEADERS.signature]: toBase64Url(sig),
    [HEADERS.key_id]: key_id,
    [HEADERS.identity]: identity,
    [HEADERS.audience]: audience,
    [HEADERS.timestamp]: ts,
    [HEADERS.nonce]: n,
    [HEADERS.content_sha256]: body_sha256,
  };
  // Send exactly this Content-Type (or none): it is what was signed.
  if (content_type != null && content_type !== "") out[CONTENT_TYPE_HEADER] = content_type;
  return out;
}

// ---------------------------------------------------------------------------
// verification

function readHeader(headers, name) {
  if (headers == null) return undefined;
  if (typeof headers.get === "function") { const v = headers.get(name); return v == null ? undefined : v; }
  let found;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name) {
      if (found !== undefined) return null; // duplicate spellings → ambiguous
      found = Array.isArray(v) ? (v.length === 1 ? v[0] : null) : v;
    }
  }
  return found;
}

const fail = (reason) => ({ ok: false, reason });

function windowOk(v, ceiling) {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= ceiling;
}

/**
 * Verify a signed request. Order (see docs/intel/signatures.md):
 *   config → parse → key lookup and state → identity bound to key → audience →
 *   timestamp window → body digest → signature → nonce reservation (last, atomic).
 * Returns { ok: true, identity, key_id, nonce, timestamp } or { ok: false, reason }.
 *
 * content_type defaults to the request's own Content-Type header from
 * `headers`; pass it explicitly only if the body is parsed from another source.
 * The keyring is used as given: load it with loadKeyring() so it is validated.
 */
export async function verifyRequest({
  method, path, query, headers, body, audience, keyring, nonces, now, content_type,
  skew_s = DEFAULT_SKEW_S, max_age_s = DEFAULT_MAX_AGE_S,
}) {
  // 0. verifier configuration — fail closed, before looking at the request.
  if (!windowOk(skew_s, CONTRACT_MAX_SKEW_S) || !windowOk(max_age_s, CONTRACT_MAX_AGE_S)) return fail(REASONS.invalid_config);
  if (typeof audience !== "string" || !TOKEN_RE.test(audience)) return fail(REASONS.invalid_config);
  if (keyring == null || typeof keyring !== "object" || Array.isArray(keyring)) return fail(REASONS.invalid_config);
  const t = nowSeconds(now);
  if (!Number.isFinite(t)) return fail(REASONS.invalid_config);

  // 1. parse
  const h = {};
  for (const [field, name] of Object.entries(HEADERS)) {
    const v = readHeader(headers, name);
    if (v === undefined || v === "") return fail(REASONS.missing_header);
    if (v === null || typeof v !== "string") return fail(REASONS.malformed);
    h[field] = v;
  }
  let ct = content_type;
  if (ct === undefined) {
    ct = readHeader(headers, CONTENT_TYPE_HEADER);
    if (ct === null) return fail(REASONS.malformed);
  }
  let canonical, sigBytes;
  try {
    canonical = canonicalRequest({
      method, path, query, audience: h.audience, identity: h.identity, key_id: h.key_id,
      timestamp: h.timestamp, nonce: h.nonce, content_type: ct, body_sha256: h.content_sha256,
    });
    sigBytes = fromBase64Url(h.signature);
    if (sigBytes.length !== SIGNATURE_BYTES) throw new Error("signature length");
    // Reject a non-canonical scalar S >= L (S+L malleation) ourselves rather
    // than relying on the WebCrypto implementation to do it.
    if (leToBigInt(sigBytes.subarray(32)) >= ED_L) throw new Error("non-canonical signature scalar");
  } catch {
    return fail(REASONS.malformed);
  }

  // 2. key lookup and state
  const entry = keyring && Object.prototype.hasOwnProperty.call(keyring, h.key_id) ? keyring[h.key_id] : undefined;
  if (!entry || typeof entry !== "object") return fail(REASONS.unknown_key);
  if (entry.status === "revoked") return fail(REASONS.key_revoked);
  if (entry.status !== "active" && entry.status !== "retiring") return fail(REASONS.unknown_key);
  const nb = toSeconds(entry.not_before), na = toSeconds(entry.not_after);
  if (!Number.isFinite(nb) || !Number.isFinite(na)) return fail(REASONS.unknown_key);
  if (t < nb) return fail(REASONS.key_not_yet_valid);
  if (t >= na) return fail(REASONS.key_expired);

  // 3. identity bound to key
  if (entry.identity !== h.identity) return fail(REASONS.identity_key_mismatch);

  // 4. audience (exact match, already token-validated: no case or whitespace folding)
  if (h.audience !== audience) return fail(REASONS.wrong_audience);

  // 5. timestamp window
  const ts = Number(h.timestamp);
  if (ts > t + skew_s) return fail(REASONS.timestamp_in_future);
  if (t - ts > max_age_s) return fail(REASONS.timestamp_expired);

  // 6. body digest
  let digest;
  try { digest = await bodyDigest(body); } catch { return fail(REASONS.malformed); }
  if (digest !== h.content_sha256) return fail(REASONS.body_digest_mismatch);

  // 7. signature
  let key;
  try { key = await importPublicKey(entry.public_key); } catch { return fail(REASONS.unknown_key); }
  let good = false;
  try { good = await subtle().verify("Ed25519", key, sigBytes, enc.encode(canonical)); } catch { good = false; }
  if (!good) return fail(REASONS.bad_signature);

  // 8. nonce reservation — last, so only an authentic request can consume a nonce.
  // Held for the contract ceilings, not this verifier's (possibly tighter)
  // window: another verifier sharing the store may accept the same request for
  // up to CONTRACT_MAX_AGE_S, and its clock may differ by CONTRACT_MAX_SKEW_S.
  const expires_at = ts + NONCE_RETENTION_S;
  let reserved;
  try {
    if (!nonces || typeof nonces.reserve !== "function") throw new Error("no nonce store");
    reserved = await nonces.reserve(`${h.key_id}:${h.nonce}`, expires_at, t);
  } catch {
    return fail(REASONS.nonce_store_unavailable);
  }
  if (reserved !== true) return fail(REASONS.replay);

  return { ok: true, identity: h.identity, key_id: h.key_id, nonce: h.nonce, timestamp: ts };
}

// ---------------------------------------------------------------------------
// nonce store (local emulation only)

/**
 * In-memory nonce store for tests and local emulation. reserve() is atomic
 * within one JavaScript realm (no await between check and insert). Production
 * needs a shared store with an atomic create-if-absent (D1 INSERT with a
 * primary key, or a Durable Object) — see INT-019 (DeFiScoring/website#1087).
 */
export function memoryNonceStore() {
  const seen = new Map();
  return {
    reserve(id, expires_at, now) {
      const t = now == null ? Math.floor(Date.now() / 1000) : now;
      const prev = seen.get(id);
      if (prev !== undefined && prev > t) return false;
      seen.set(id, expires_at);
      return true;
    },
    sweep(now) {
      const t = now == null ? Math.floor(Date.now() / 1000) : now;
      let n = 0;
      for (const [k, exp] of seen) if (exp <= t) { seen.delete(k); n++; }
      return n;
    },
    get size() { return seen.size; },
  };
}
