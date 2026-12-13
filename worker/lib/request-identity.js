// Request identity without credentials (#194, consumed by the #199 replay
// harness). One normalized, credential-free description of an upstream
// request, so that an evidence locator can be stored or published and a
// recorded/synthetic dataset can be keyed by it.
//
// Pure: no I/O, no globals beyond URL and crypto.subtle (both present in the
// Workers runtime and in Node >= 20).
//
// Rules:
//   - userinfo (user:pass@) is dropped;
//   - query parameters whose name looks like a credential are replaced by the
//     marker "[redacted]";
//   - path segments that carry a key by provider convention (Alchemy
//     /v2/<key>, /nft/v3/<key>) are replaced by "[redacted]";
//   - headers are never part of the identity (keys travel in headers);
//   - query parameters are sorted; method is upper-cased; host is lower-cased;
//   - a JSON body is canonicalized (sorted keys, JSON-RPC "id" removed) so two
//     requests that differ only in key order or request id are one identity.

export const REDACTED = "[redacted]";

// Query/body field names that carry a secret. Compared case-insensitively
// after removing "-" and "_".
const SECRET_PARAM_NAMES = new Set([
  "apikey", "key", "token", "accesstoken", "authtoken", "secret", "clientsecret",
  "password", "passwd", "auth", "authorization", "signature", "sig", "xapikey",
  "privatekey", "session", "sessionid", "cookie",
]);

export function isSecretParamName(name) {
  const n = String(name).toLowerCase().replace(/[-_]/g, "");
  // Vendor-prefixed variants: x_cg_pro_api_key, client_secret, refresh_token…
  return SECRET_PARAM_NAMES.has(n) || /(?:apikey|secret|token|password)$/.test(n);
}

// Path conventions where the credential is a path segment.
const PATH_KEY_RULES = [
  // Alchemy (the host pattern below): the key is the path segment after /v2/ or /nft/v3/.
  { host: /\.g\.alchemy\.com$/i, after: ["v2", "v3"] },
];

/**
 * Patterns that indicate a credential anywhere in a string. Used by the
 * locator check and by the recorder/replay redaction tests. 0x-prefixed hex
 * (addresses, hashes, calldata) is never treated as a credential.
 */
export const CREDENTIAL_PATTERNS = Object.freeze([
  { id: "bearer", re: /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/i },
  { id: "basic_auth_userinfo", re: /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]+:[^/@\s]+@/i },
  { id: "stripe_key", re: /\b(?:sk|rk|pk|whsec)_(?:live|test)_[A-Za-z0-9]{8,}/ },
  { id: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { id: "alchemy_path_key", re: /\.g\.alchemy\.com\/(?:v2|nft\/v3)\/(?!\[redacted\]|%5Bredacted%5D)[^/?#\s]+/i },
  { id: "github_token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { id: "secret_param", re: /[?&](?:[a-z0-9_-]*api[-_]?key|key|[a-z0-9_-]*token|[a-z0-9_-]*secret|password|signature)=(?!\[redacted\])[^&#\s]+/i },
]);

/** Return the first credential pattern id found in `s`, or null. */
export function findCredential(s) {
  if (typeof s !== "string" || !s) return null;
  for (const { id, re } of CREDENTIAL_PATTERNS) if (re.test(s)) return id;
  return null;
}

/**
 * Walk any JSON-like value and return the path of the first credential found:
 * a secret-named key with a non-redacted value, or a string matching a
 * credential pattern. Returns null when clean.
 */
export function findCredentialDeep(value, path = "$") {
  if (typeof value === "string") {
    const id = findCredential(value);
    return id ? { path, pattern: id } : null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findCredentialDeep(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      // A bare "key" field is too generic to condemn by name (dataset entries
      // are keyed by request identity); its string content is still scanned.
      // 0x-hex values (a "token" contract address, a hash) are not secrets.
      if (k !== "key" && isSecretParamName(k) && typeof v === "string" && v !== "" && v !== REDACTED && !/^0x[0-9a-fA-F]*$/.test(v)) {
        return { path: `${path}.${k}`, pattern: "secret_field" };
      }
      const hit = findCredentialDeep(v, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

/** Deterministic JSON: object keys sorted at every depth. */
export function canonicalJson(value) {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortDeep(v[k]);
    return out;
  }
  return v;
}

function redactBodyValue(v) {
  if (Array.isArray(v)) return v.map(redactBodyValue);
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "id" && ("jsonrpc" in v)) continue; // JSON-RPC request id is not identity
      out[k] = isSecretParamName(k) ? REDACTED : redactBodyValue(x);
    }
    return out;
  }
  return v;
}

/**
 * Redact a URL string: drop userinfo, redact secret params and keyed path
 * segments. Returns a URL object (not stringified, so callers can sort).
 */
export function redactUrl(input) {
  const u = new URL(String(input));
  u.username = "";
  u.password = "";
  for (const name of [...u.searchParams.keys()]) {
    if (isSecretParamName(name)) u.searchParams.set(name, REDACTED);
  }
  for (const rule of PATH_KEY_RULES) {
    if (!rule.host.test(u.hostname)) continue;
    const segs = u.pathname.split("/");
    for (let i = 0; i < segs.length - 1; i++) {
      if (rule.after.includes(segs[i]) && segs[i + 1]) segs[i + 1] = REDACTED;
    }
    u.pathname = segs.join("/");
  }
  return u;
}

/**
 * Normalized identity of a request: { method, host, path, query, body }.
 * `request` may be a URL string, or { url, method?, body? } where body is a
 * string or a JSON-able value. Never includes headers.
 */
export function requestIdentity(request) {
  const req = typeof request === "string" ? { url: request } : (request || {});
  if (!req.url) throw new TypeError("requestIdentity: url required");
  const method = String(req.method || "GET").toUpperCase();
  const u = redactUrl(req.url);
  // URL.pathname percent-encodes "[" and "]"; keep the marker readable.
  const path = u.pathname.replaceAll("%5Bredacted%5D", REDACTED);
  const query = [...u.searchParams.entries()]
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
  let body = null;
  if (req.body != null && req.body !== "") {
    let parsed = req.body;
    if (typeof parsed === "string") {
      try { parsed = JSON.parse(parsed); } catch { parsed = { raw: parsed }; }
    }
    body = sortDeep(redactBodyValue(parsed));
  }
  return { method, host: u.host.toLowerCase(), path, query, body };
}

/** One-line, stable string form of an identity, suitable as a dataset key. */
export function identityKey(request) {
  const id = request && request.host ? request : requestIdentity(request);
  const q = id.query.map(([k, v]) => `${encodeURIComponent(k)}=${v === REDACTED ? REDACTED : encodeURIComponent(v)}`).join("&");
  return `${id.method} ${id.host}${id.path}${q ? "?" + q : ""}${id.body ? " " + canonicalJson(id.body) : ""}`;
}

/** sha256 hex of a string or bytes. */
export async function sha256Hex(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Short stable hash of an identity: "rid:<first 16 hex of sha256(key)>". */
export async function identityHash(request) {
  return "rid:" + (await sha256Hex(identityKey(request))).slice(0, 16);
}
