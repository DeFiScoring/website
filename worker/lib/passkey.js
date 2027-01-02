// worker/lib/passkey.js
// ----------------------------------------------------------------------------
// WebAuthn checks for the identity link (#238, option A). Pure: no storage and
// no request. Everything arrives from a browser and is untrusted.
//
// Registration does not evaluate attestation. What makes a passkey trusted is
// the verifier matching its fingerprint while the person is present, not the
// maker of the authenticator.
//
// Accepted keys: ES256 (P-256) and Ed25519. User presence and user
// verification are both required.
// ----------------------------------------------------------------------------

export class PasskeyError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}
const bad = (code, status) => { throw new PasskeyError(code, status); };

const te = new TextEncoder();
export const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export function fromB64u(s, max = 8192) {
  if (typeof s !== "string" || !s || s.length > max || !/^[A-Za-z0-9_-]+$/.test(s)) bad("malformed_passkey_response");
  let bin;
  try { bin = atob(s.replace(/-/g, "+").replace(/_/g, "/")); } catch { bad("malformed_passkey_response"); }
  const out = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  if (b64u(out) !== s) bad("malformed_passkey_response");   // one spelling per value
  return out;
}
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

/** Definite-length CBOR, only the types WebAuthn uses. Returns { value, end }. */
export function decodeCbor(buf, at = 0, depth = 0) {
  if (depth > 6) bad("malformed_passkey_response");
  const need = (n) => { if (at + n > buf.length) bad("malformed_passkey_response"); };
  need(1);
  const major = buf[at] >> 5, info = buf[at] & 31; at++;
  let n = info;
  if (info >= 24) {
    const size = { 24: 1, 25: 2, 26: 4 }[info];
    if (!size && !(major === 7)) bad("malformed_passkey_response");
    if (size) { need(size); n = 0; for (let i = 0; i < size; i++) n = n * 256 + buf[at++]; }
  }
  if (major === 0) return { value: n, end: at };
  if (major === 1) return { value: -1 - n, end: at };
  if (major === 2 || major === 3) {
    need(n);
    const part = buf.slice(at, at + n);
    return { value: major === 2 ? part : new TextDecoder().decode(part), end: at + n };
  }
  if (major === 4) {
    if (n > 32) bad("malformed_passkey_response");
    const value = [];
    for (let i = 0; i < n; i++) { const r = decodeCbor(buf, at, depth + 1); value.push(r.value); at = r.end; }
    return { value, end: at };
  }
  if (major === 5) {
    if (n > 32) bad("malformed_passkey_response");
    const value = new Map();
    for (let i = 0; i < n; i++) {
      const k = decodeCbor(buf, at, depth + 1), v = decodeCbor(buf, k.end, depth + 1);
      if (value.has(k.value)) bad("malformed_passkey_response");
      value.set(k.value, v.value); at = v.end;
    }
    return { value, end: at };
  }
  if (major === 7 && info >= 20 && info <= 22) return { value: { 20: false, 21: true, 22: null }[info], end: at };
  return bad("malformed_passkey_response");
}

/**
 * The relying party, or null while it is not configured. PASSKEY_RP_ID is the
 * bare host the passkeys belong to; the origins are the entries of
 * ALLOWED_ORIGINS on that host. No default: a wrong host would make every
 * enrolled passkey useless later.
 */
export function relyingParty(env) {
  const id = String((env && env.PASSKEY_RP_ID) || "").trim();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(id)) return null;
  const origins = String((env && env.ALLOWED_ORIGINS) || "").split(",").map((s) => s.trim()).filter((o) => {
    try { const u = new URL(o); return u.protocol === "https:" && u.origin === o && (u.hostname === id || u.hostname.endsWith("." + id)); } catch { return false; }
  });
  return origins.length ? { id, origins } : null;
}

function clientData(raw, { type, challenge, rp }) {
  let c;
  try { c = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); } catch { bad("malformed_passkey_response"); }
  if (!c || typeof c !== "object" || c.type !== type) bad("passkey_wrong_type", 403);
  if (typeof c.challenge !== "string" || !same(te.encode(c.challenge), te.encode(challenge))) bad("passkey_challenge_mismatch", 403);
  if (!rp.origins.includes(c.origin) || c.crossOrigin === true) bad("passkey_origin_mismatch", 403);
}

async function authenticatorData(raw, rp) {
  if (raw.length < 37) bad("malformed_passkey_response");
  if (!same(raw.slice(0, 32), await sha256(te.encode(rp.id)))) bad("passkey_origin_mismatch", 403);
  const flags = raw[32];
  if (!(flags & 1)) bad("passkey_user_absent", 403);
  if (!(flags & 4)) bad("passkey_user_unverified", 403);
  return { flags, syncable: !!(flags & 8), signCount: new DataView(raw.buffer, raw.byteOffset + 33, 4).getUint32(0) };
}

async function importKey(alg, bytes) {
  try {
    return alg === -7
      ? await crypto.subtle.importKey("raw", bytes, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
      : await crypto.subtle.importKey("raw", bytes, { name: "Ed25519" }, false, ["verify"]);
  } catch { return bad("passkey_key_invalid"); }
}

function publicKey(cose) {
  if (!(cose instanceof Map)) bad("malformed_passkey_response");
  const kty = cose.get(1), alg = cose.get(3), crv = cose.get(-1), x = cose.get(-2), y = cose.get(-3);
  const b32 = (v) => v instanceof Uint8Array && v.length === 32;
  if (kty === 2 && alg === -7 && crv === 1 && b32(x) && b32(y)) return { alg, bytes: new Uint8Array([4, ...x, ...y]) };
  if (kty === 1 && alg === -8 && crv === 6 && b32(x)) return { alg, bytes: x };
  return bad("passkey_key_unsupported");
}

/** What the verifier compares with the person's screen: 16 characters over the id and the key. */
export async function fingerprint(credentialId, key) {
  const h = await sha256(te.encode(credentialId + "." + key));
  return Array.from(h.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A `navigator.credentials.create()` answer → { credentialId, publicKey, alg, signCount, syncable, fingerprint }. */
export async function readRegistration(response, { challenge, rp }) {
  if (!response || typeof response !== "object") bad("malformed_passkey_response");
  clientData(fromB64u(response.client_data), { type: "webauthn.create", challenge, rp });
  const att = decodeCbor(fromB64u(response.attestation, 16384)).value;
  const raw = att instanceof Map ? att.get("authData") : null;
  if (!(raw instanceof Uint8Array)) bad("malformed_passkey_response");
  const a = await authenticatorData(raw, rp);
  if (!(a.flags & 64) || raw.length < 55) bad("malformed_passkey_response");
  const len = raw[53] * 256 + raw[54];
  if (len < 16 || len > 1023 || raw.length < 55 + len) bad("malformed_passkey_response");
  const credentialId = b64u(raw.slice(55, 55 + len));
  if (response.id !== credentialId) bad("malformed_passkey_response");
  const key = publicKey(decodeCbor(raw, 55 + len).value);
  await importKey(key.alg, key.bytes);   // refuses a point that is not on the curve
  const pub = b64u(key.bytes);
  return { credentialId, publicKey: pub, alg: key.alg, signCount: a.signCount, syncable: a.syncable, fingerprint: await fingerprint(credentialId, pub) };
}

/** DER ECDSA signature → 64 bytes r||s, as WebCrypto wants it. */
function rawSignature(der) {
  const int = (at) => {
    const len = der[at + 1];
    if (der[at] !== 2 || !(len >= 1 && len <= 33) || at + 2 + len > der.length) bad("passkey_signature_invalid", 403);
    let v = der.slice(at + 2, at + 2 + len);
    if (v[0] & 128) bad("passkey_signature_invalid", 403);
    if (v.length === 33) { if (v[0] !== 0) bad("passkey_signature_invalid", 403); v = v.slice(1); }
    const out = new Uint8Array(32); out.set(v, 32 - v.length);
    return { out, end: at + 2 + len };
  };
  if (der[0] !== 0x30 || der[1] !== der.length - 2) bad("passkey_signature_invalid", 403);
  const r = int(2), s = int(r.end);
  if (s.end !== der.length) bad("passkey_signature_invalid", 403);
  return new Uint8Array([...r.out, ...s.out]);
}

/**
 * A `navigator.credentials.get()` answer, checked against the stored key.
 * Returns the new signature counter. A counter that does not grow means the
 * authenticator may have been copied; authenticators that do not count send 0.
 */
export async function checkAssertion(response, { challenge, rp, passkey }) {
  if (!response || typeof response !== "object") bad("malformed_passkey_response");
  const client = fromB64u(response.client_data), raw = fromB64u(response.authenticator_data), sig = fromB64u(response.signature);
  clientData(client, { type: "webauthn.get", challenge, rp });
  const a = await authenticatorData(raw, rp);
  const signed = new Uint8Array([...raw, ...(await sha256(client))]);
  const key = await importKey(passkey.alg, fromB64u(passkey.public_key));
  const ok = passkey.alg === -7
    ? await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, rawSignature(sig), signed)
    : await crypto.subtle.verify({ name: "Ed25519" }, key, sig, signed);
  if (!ok) bad("passkey_signature_invalid", 403);
  if ((a.signCount || passkey.sign_count) && a.signCount <= passkey.sign_count) bad("passkey_counter_not_increasing", 403);
  return a.signCount;
}
