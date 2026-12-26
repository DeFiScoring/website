// tools/intel/lib/token-list.mjs: bearer tokens a Worker checks without holding
// them (INT-004, #1072). A verifier list is a Worker secret with hashes only:
//
//   { "<key id>": { "<owner>": "<id>", "sha256": "<64 hex>", "status": "active" | "retiring" | "revoked",
//                   "not_before": "<ISO>", "not_after": "<ISO>" } }
//
// Used by the reviewer's paths (review.mjs, owner "reviewer") and by the
// release Worker (../worker/release.js, owner "client"). Web APIs only.
const ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/, HEX = /^[0-9a-f]{64}$/;
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const time = (s) => (typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(s) ? Date.parse(s) : NaN);

/**
 * The list, or null when any entry is malformed: one bad entry must not leave the rest half-trusted.
 * credential: its INT-004 entry, whose rotation and overlap bound how long a token may live.
 */
export function loadTokenList(text, { owner, credential }) {
  const max = (credential.rotation_max_days + credential.overlap_days) * 86400_000;
  let v;
  try { v = JSON.parse(text); } catch { return null; }
  if (!isObj(v) || !Object.keys(v).length) return null;
  const seen = new Set();
  for (const [key_id, e] of Object.entries(v)) {
    const span = isObj(e) ? time(e.not_after) - time(e.not_before) : NaN;
    if (!ID.test(key_id) || !isObj(e) || !ID.test(e[owner]) || !HEX.test(e.sha256) || seen.has(e.sha256)
      || !["active", "retiring", "revoked"].includes(e.status) || !(span > 0 && span <= max)) return null;
    seen.add(e.sha256);
  }
  return v;
}

export const tokenLive = (e, now) => e.status !== "revoked" && now >= time(e.not_before) && now < time(e.not_after);

function equalHex(a, b) {
  let x = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

/** { id, key_id, issued_at }, or null. Every entry is compared, so timing does not show which one matched. */
export async function matchToken(list, authorization, now, owner) {
  const m = /^Bearer ([\x21-\x7e]{32,512})$/.exec(authorization ?? "");
  if (!m) return null;
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(m[1])));
  const h = Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
  let who = null;
  for (const [key_id, e] of Object.entries(list)) {
    const live = tokenLive(e, now);
    if (equalHex(h, e.sha256) && live) who = { id: e[owner], key_id, issued_at: e.not_before };
  }
  return who;
}
