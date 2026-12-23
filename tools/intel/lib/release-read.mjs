/* Read-only release channel handler for the sync identity (INT-028, #1096).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 *
 * handleReleaseRead(request, { tokenHashes, getObject }) answers the three
 * paths the sync client reads, and nothing else:
 *
 *   GET /releases/manifests/latest
 *   GET /releases/revocations/latest
 *   GET /releases/objects/sha256/<64 hex>
 *
 * - The bearer token is checked by comparing SHA-256(token) with the verifier
 *   list (INTEL_SYNC_TOKEN_HASHES in intel.identities.v1: the Worker keeps
 *   hashes only), in constant time over every entry.
 * - Any other method is 405; any other path, including quarantine and
 *   evidence keys, is 404 (NT-T11-a: sync cannot read quarantine or evidence,
 *   and cannot write).
 * - Responses are no-store and carry no Location header (the client refuses
 *   redirects anyway).
 *
 * Not wired into tools/intel/worker/index.js by this change; that route is
 * proposed to the intel Worker owner. Worker compatible: WebCrypto only.
 */
export const RELEASE_READ_PREFIX = "/releases/";
const OBJECT_RE = /^\/releases\/objects\/sha256\/([0-9a-f]{64})$/;
const HASH_RE = /^[0-9a-f]{64}$/;

async function sha256Hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

function ctEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

/** Map a request path to a release-channel key, or null. */
export function releaseKeyFor(pathname) {
  if (pathname === "/releases/manifests/latest") return "manifests/latest";
  if (pathname === "/releases/revocations/latest") return "revocations/latest";
  const m = OBJECT_RE.exec(pathname);
  return m ? `objects/sha256/${m[1]}` : null;
}

const plain = (status, text, extra = {}) => new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra } });

export async function handleReleaseRead(request, { tokenHashes, getObject }) {
  const hashes = Array.isArray(tokenHashes) ? tokenHashes.filter((h) => typeof h === "string" && HASH_RE.test(h)) : [];
  const url = new URL(request.url);
  if (request.method !== "GET") return plain(405, "method not allowed", { allow: "GET" });
  const auth = request.headers.get("authorization") || "";
  const m = /^Bearer ([\x21-\x7e]{16,512})$/.exec(auth);
  if (!m || !hashes.length) return plain(401, "unauthorized", { "www-authenticate": "Bearer" });
  const h = await sha256Hex(m[1]);
  let match = false;
  for (const x of hashes) match = ctEqualHex(h, x) || match;
  if (!match) return plain(401, "unauthorized", { "www-authenticate": "Bearer" });
  if (url.search) return plain(404, "not found");
  const key = releaseKeyFor(url.pathname);
  if (!key) return plain(404, "not found");
  const bytes = await getObject(key);
  if (!bytes) return plain(404, "not found");
  return new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream", "cache-control": "no-store", "content-length": String(bytes.length) } });
}
