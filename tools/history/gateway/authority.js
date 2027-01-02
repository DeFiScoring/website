// Who asks, and what may they read (#1881)
//
// The site answers this over a private binding. Nothing here keeps its answer:
// the gateway asks again before a source is read or a cached answer is charged,
// and before anything is sent.
//
// record: {
//   key:          { id, state, expires_at }       a rotated key has the end of its overlap here
//   organization: { id, state }   project: { id, state }
//   member:       { id, state }                   who made the key; it ends with their membership
//   grant: { product: "chain-history", paid: true, environment, chains, methods,
//            tenant_use, territory, tariff_version, expires_at } | null
// }
//
// No other plan, quota or scope counts. `bulk_api.requests.day`, a sandbox key
// of /v2 and a scoring plan give nothing here, whatever they say.

/** A family of its own, so that a key for /api or /v2 is refused by its form. Proposed. */
export const KEY = /^dfs_hst_[0-9a-f]{40}$/;
const ID = /^[A-Za-z0-9_.-]{1,40}$/, VERSION = (v) => Number.isSafeInteger(v) && v > 0;

export async function keyDigest(request) {
  const m = /^Bearer ([^\s,]+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!m || !KEY.test(m[1])) return null;
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(m[1])));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** null, or the code of the refusal. Every reason that a key does not work looks the same from outside. */
export function identityProblem(r, { environment, now }) {
  const live = (x) => x?.state === "active" && ID.test(x.id ?? "");
  if (!r || !live(r.key) || !live(r.organization) || !live(r.project) || !live(r.member)) return "unauthenticated";
  if (!(Number.isSafeInteger(r.key.expires_at) && now < r.key.expires_at)) return "unauthenticated";
  const g = r.grant;
  if (!g || g.product !== "chain-history" || g.paid !== true || g.environment !== environment) return "access_denied";
  if (!Array.isArray(g.chains) || !Array.isArray(g.methods) || !VERSION(g.tariff_version) || !(Number.isSafeInteger(g.expires_at) && now < g.expires_at)) return "access_denied";
  return null;
}
export const covers = (r, { chain, method }) => r.grant.chains.includes(chain) && (method === undefined || method === "eth_chainId" || r.grant.methods.includes(method));
/** The same key has to stay with the same organization, project and person during one request. */
export const sameParty = (a, b) => ["key", "organization", "project", "member"].every((k) => a[k].id === b[k].id);
