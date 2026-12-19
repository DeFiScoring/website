// INT-013 (#1081): machine identity for the intelligence ingestion Worker.
//
// A producer (a CI job) authenticates with a short-lived token signed with
// HMAC-SHA-256 (compact JWS, alg HS256). Each signing key belongs to exactly
// one identity, so a token for one producer can never be minted with
// another's key. The keyset comes from a secret binding at run time:
//
//   INTEL_INGEST_KEYS = {
//     "<kid>": { "identity": "ci/github-actions", "secret": "<base64url, >= 32 bytes>",
//                "scopes": ["ingest:write"], "repositories": ["owner/name"] }
//   }
//
// "repositories" is optional; when present, a batch may only describe one of
// them. Nothing here holds or logs a secret. Verification never throws: it
// returns {ok:true, identity, ...} or {ok:false, status, code}. Codes are
// fixed strings and never contain token content.
//
// Replay protection (a jti seen twice) belongs to INT-018 (#1086); this
// module requires a jti and a short lifetime so that check can be added
// without changing the token format.
//
// Self-contained: no imports. Runs in workerd and Node (WebCrypto).

export const AUDIENCE = "intelligence-ingest";
export const SCOPE_WRITE = "ingest:write";
export const MAX_TOKEN_BYTES = 4096;
export const MAX_LIFETIME_S = 900; // exp - iat
export const CLOCK_SKEW_S = 60;
const MIN_SECRET_BYTES = 32;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,127}$/;
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const B64U = /^[A-Za-z0-9_-]*$/;

const fail = (status, code) => ({ ok: false, status, code });

export function b64uDecode(s) {
  if (typeof s !== "string" || !B64U.test(s) || s.length % 4 === 1) return null;
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function b64uEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function parseJsonObject(bytes) {
  try {
    const v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

/**
 * Parse and check the keyset JSON once. Throws a plain Error with a fixed
 * message on any problem (the Worker turns that into a 503); never includes
 * key material in the message.
 */
export function parseKeyset(raw) {
  if (typeof raw !== "string" || raw.length === 0) throw new Error("keyset_missing");
  let obj;
  try { obj = JSON.parse(raw); } catch { throw new Error("keyset_invalid"); }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("keyset_invalid");
  const keys = new Map();
  for (const [kid, e] of Object.entries(obj)) {
    if (!KID.test(kid) || !e || typeof e !== "object") throw new Error("keyset_invalid");
    const secret = b64uDecode(e.secret);
    if (!secret || secret.length < MIN_SECRET_BYTES) throw new Error("keyset_weak_secret");
    if (typeof e.identity !== "string" || !ID.test(e.identity)) throw new Error("keyset_invalid");
    if (!Array.isArray(e.scopes) || !e.scopes.every((s) => typeof s === "string")) throw new Error("keyset_invalid");
    if (e.repositories !== undefined && !(Array.isArray(e.repositories) && e.repositories.every((r) => typeof r === "string" && REPO.test(r)))) throw new Error("keyset_invalid");
    keys.set(kid, { identity: e.identity, secret, scopes: new Set(e.scopes), repositories: e.repositories ? new Set(e.repositories) : null });
  }
  if (keys.size === 0) throw new Error("keyset_missing");
  return keys;
}

const hmacKey = (secret, usage) => crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, [usage]);

/**
 * Verify "Authorization: Bearer <token>". `keys` is parseKeyset()'s result.
 * `now` is seconds since the epoch. `scope` is the scope this route needs.
 */
export async function verifyRequestToken(authorization, keys, { now = Math.floor(Date.now() / 1000), scope = SCOPE_WRITE } = {}) {
  if (authorization == null || authorization === "") return fail(401, "missing_token");
  if (typeof authorization !== "string" || authorization.length > MAX_TOKEN_BYTES + 7) return fail(401, "invalid_token");
  const m = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization);
  if (!m) return fail(401, "invalid_token");
  const [h64, p64, s64] = m[1].split(".");
  const header = parseJsonObject(b64uDecode(h64) || new Uint8Array());
  if (!header) return fail(401, "invalid_token");
  // Only HS256, only with a kid we know. "none", RS256 and friends are
  // refused before any key is touched.
  if (header.alg !== "HS256" || (header.typ !== undefined && header.typ !== "JWT")) return fail(401, "unsupported_algorithm");
  if (Object.keys(header).some((k) => !["alg", "typ", "kid"].includes(k))) return fail(401, "invalid_token");
  if (typeof header.kid !== "string" || !keys.has(header.kid)) return fail(401, "unknown_key");
  const key = keys.get(header.kid);
  const sig = b64uDecode(s64);
  if (!sig || sig.length !== 32) return fail(401, "bad_signature");
  const signed = new TextEncoder().encode(`${h64}.${p64}`);
  const good = await crypto.subtle.verify("HMAC", await hmacKey(key.secret, "verify"), sig, signed);
  if (!good) return fail(401, "bad_signature");

  // Claims are only read once the signature holds.
  const c = parseJsonObject(b64uDecode(p64) || new Uint8Array());
  if (!c) return fail(401, "invalid_token");
  const int = (v) => Number.isSafeInteger(v);
  if (c.aud !== AUDIENCE) return fail(401, "wrong_audience");
  if (typeof c.iss !== "string" || !ID.test(c.iss)) return fail(401, "invalid_token");
  if (c.sub !== key.identity) return fail(401, "identity_mismatch");
  if (typeof c.jti !== "string" || !ID.test(c.jti)) return fail(401, "invalid_token");
  if (!int(c.iat) || !int(c.exp)) return fail(401, "invalid_token");
  if (c.iat > now + CLOCK_SKEW_S) return fail(401, "not_yet_valid");
  if (c.nbf !== undefined && (!int(c.nbf) || c.nbf > now + CLOCK_SKEW_S)) return fail(401, "not_yet_valid");
  if (c.exp <= now - CLOCK_SKEW_S) return fail(401, "expired");
  if (c.exp - c.iat > MAX_LIFETIME_S || c.exp <= c.iat) return fail(401, "lifetime_too_long");
  const scopes = typeof c.scope === "string" ? c.scope.split(" ") : [];
  if (!scopes.includes(scope)) return fail(403, "insufficient_scope");
  if (!key.scopes.has(scope)) return fail(403, "insufficient_scope");
  return { ok: true, identity: key.identity, kid: header.kid, jti: c.jti, exp: c.exp, repositories: key.repositories };
}

/**
 * Mint a token. For tests and for a producer-side helper; the Worker itself
 * never mints. `secret` is raw bytes.
 */
export async function mintToken({ kid, secret, claims, header = {} }) {
  const enc = (o) => b64uEncode(new TextEncoder().encode(JSON.stringify(o)));
  const h = enc({ alg: "HS256", typ: "JWT", kid, ...header });
  const p = enc(claims);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${b64uEncode(sig)}`;
}
