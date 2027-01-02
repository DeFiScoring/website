// worker/lib/chain/egress.js
// ----------------------------------------------------------------------------
// Egress and relay limits for chain sources (#210).
// Contract: docs/data-contracts/chain-credentials.md
//
// The only outbound path for registry endpoints:
//   * typed read-only JSON-RPC methods only, checked before any network call;
//   * the target comes from the registry row's locator binding, never from the
//     caller; hosts are derived from endpoints in an allowed state;
//   * https only, no userinfo, no private / loopback / link-local / internal
//     destinations, redirects never followed;
//   * per-endpoint rate and concurrency budgets;
//   * the credential is resolved per request through credentials.js and sent
//     in a header, never in the URL; a revocation during the call discards
//     the result;
//   * errors and logs name the endpoint id, never a URL or credential.
//
// Hostname checks cannot see DNS answers (Workers have no resolver API), so a
// public name that resolves to a private address is outside this check; the
// allowlist of registry-derived hosts is the control for that.
// ----------------------------------------------------------------------------

import { withCredential, CredentialError } from "./credentials.js";

export class EgressError extends Error {
  constructor(code, detail = {}, status = 502) { super(code); this.code = code; this.detail = detail; this.status = status; }
}

// Typed read set (#205's operations map onto these). Anything else, including
// every write and administrative namespace, is refused before I/O.
export const READ_METHODS = Object.freeze([
  "eth_chainId", "net_version", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash",
  "eth_getBalance", "eth_getCode", "eth_getStorageAt", "eth_getTransactionCount", "eth_call",
  "eth_getLogs", "eth_getTransactionByHash", "eth_getTransactionReceipt",
  "eth_gasPrice", "eth_maxPriorityFeePerGas",
]);
export const DENIED_NAMESPACES = Object.freeze(["eth_send", "eth_sign", "personal_", "admin_", "debug_", "miner_", "txpool_", "engine_", "clique_", "parity_", "trace_", "les_"]);

export function assertReadOnlyMethod(method) {
  const m = String(method || "");
  if (READ_METHODS.includes(m)) return m;
  const ns = DENIED_NAMESPACES.find((p) => m.startsWith(p));
  throw new EgressError("method_not_allowed", { method: m.slice(0, 64), denied_namespace: ns || null }, 400);
}

// ---- destination checks ------------------------------------------------------------------

function ipv4Forbidden(h) {
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && Number(m[3]) === 0)
    || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}
function ipv6Forbidden(h) {
  if (!h.startsWith("[")) return null;
  const a = h.slice(1, -1).toLowerCase();
  if (a === "::" || a === "::1") return true;
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Forbidden(mapped[1]) !== false;
  if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(a)) {          // URL parser's hex form of a mapped v4
    const [hi, lo] = a.slice(7).split(":").map((x) => parseInt(x, 16));
    return ipv4Forbidden(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`) !== false;
  }
  return /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a) || a.startsWith("64:ff9b:") || a.startsWith("2001:db8:");
}
const INTERNAL_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa|corp)$/i;

/** Is this URL hostname a destination no endpoint may use? */
export function isForbiddenHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!h) return true;
  const v4 = ipv4Forbidden(h);
  if (v4 !== null) return v4;
  const v6 = ipv6Forbidden(h);
  if (v6 !== null) return v6;
  return INTERNAL_NAME.test(h) || !h.includes(".");
}

/**
 * Validate a registry-derived URL against the allowed host set.
 * Throws EgressError with the endpoint id only.
 */
export function checkTarget(rawUrl, allowedHosts, endpointId) {
  let u;
  try { u = new URL(String(rawUrl)); } catch { throw new EgressError("target_invalid", { endpoint_id: endpointId }, 503); }
  if (u.protocol !== "https:") throw new EgressError("target_not_https", { endpoint_id: endpointId }, 503);
  if (u.username || u.password) throw new EgressError("target_has_userinfo", { endpoint_id: endpointId }, 503);
  if (isForbiddenHost(u.hostname)) throw new EgressError("target_forbidden_address", { endpoint_id: endpointId }, 503);
  if (!allowedHosts.has(u.host.toLowerCase())) throw new EgressError("target_not_allowed", { endpoint_id: endpointId }, 503);
  return u;
}

/** bind:NAME → the URL held in the Worker binding/secret NAME. */
export function resolveLocator(env, locatorRef, endpointId) {
  const m = String(locatorRef || "").match(/^bind:([A-Za-z0-9_.:-]+)$/);
  const v = m && env && Object.prototype.hasOwnProperty.call(env, m[1]) ? env[m[1]] : null;
  if (typeof v !== "string" || !v) throw new EgressError("locator_missing", { endpoint_id: endpointId }, 503);
  return v;
}

export const EGRESS_STATES = Object.freeze(["verifying", "shadow", "canary", "serving"]);

/** Hosts of endpoints in an allowed state (locator resolved; bad locators contribute nothing). */
export async function allowedHosts(env) {
  const rows = (await env.HEALTH_DB.prepare(
    `SELECT id, locator_ref FROM provider_endpoints WHERE locator_ref IS NOT NULL AND enrollment_state IN (${EGRESS_STATES.map(() => "?").join(",")})`
  ).bind(...EGRESS_STATES).all()).results || [];
  const out = new Set();
  for (const r of rows) {
    try {
      const u = new URL(resolveLocator(env, r.locator_ref, r.id));
      if (u.protocol === "https:" && !u.username && !u.password && !isForbiddenHost(u.hostname)) out.add(u.host.toLowerCase());
    } catch { /* not routable */ }
  }
  return out;
}

const SLOT_MS = 30_000;

// ---- budgets --------------------------------------------------------------------------------

/**
 * Per-endpoint token bucket and concurrency cap, per isolate. Limits come from
 * the registry row (rate_requests / rate_interval_s / rate_burst /
 * rate_concurrency); a null limit is not enforced here (set after baseline).
 * A slot counts until it is released, once, or for `slotMs`: when the request
 * that holds it ends, its `finally` may never run. No call may take that long.
 */
export function createBudget({ clock = Date.now, slotMs = SLOT_MS } = {}) {
  const state = new Map();
  const held = (s) => { const t = clock(); for (const slot of s.slots) if (t >= slot.until) s.slots.delete(slot); return s.slots.size; };
  return {
    acquire(ep) {
      const s = state.get(ep.id) || { tokens: null, at: clock(), slots: new Set() };
      if (ep.rate_concurrency != null && held(s) >= ep.rate_concurrency) throw new EgressError("concurrency_exhausted", { endpoint_id: ep.id }, 429);
      if (ep.rate_requests != null && ep.rate_interval_s != null) {
        const cap = ep.rate_burst != null ? ep.rate_burst : ep.rate_requests;
        const t = clock();
        const refill = ((t - s.at) / 1000) * (ep.rate_requests / ep.rate_interval_s);
        s.tokens = Math.min(cap, (s.tokens == null ? cap : s.tokens) + refill);
        s.at = t;
        if (s.tokens < 1) { state.set(ep.id, s); throw new EgressError("rate_exhausted", { endpoint_id: ep.id }, 429); }
        s.tokens -= 1;
      }
      const slot = { until: clock() + slotMs };
      s.slots.add(slot);
      state.set(ep.id, s);
      return () => { s.slots.delete(slot); };
    },
    inflight: (id) => (state.has(id) ? held(state.get(id)) : 0),
  };
}

// ---- the call --------------------------------------------------------------------------------

const CALLER_TARGET_KEYS = ["url", "target", "host", "endpoint_url", "rpc_url", "baseUrl", "base_url"];

/**
 * One read-only JSON-RPC call to a registry endpoint.
 *   rpcCall(env, { endpointId, method, params }, { fetch, budget, now, signal })
 * `budget.acquire(row, { signal })` gives a release function, or throws; it may be asynchronous (request-limits.js).
 * After `signal` has ended nothing more is sent (EgressError timeout).
 * → { ok: true, endpointId, result } or throws EgressError / CredentialError("unavailable").
 */
export async function rpcCall(env, request, { fetch: fetchImpl = globalThis.fetch, budget, now = Date.now(), signal = null } = {}) {
  const req = request || {};
  for (const k of CALLER_TARGET_KEYS) {
    if (Object.prototype.hasOwnProperty.call(req, k)) throw new EgressError("caller_target_refused", { endpoint_id: req.endpointId || null }, 400);
  }
  const method = assertReadOnlyMethod(req.method);              // before any I/O
  const endpointId = String(req.endpointId || "");
  const ep = await env.HEALTH_DB.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(endpointId).first();
  if (!ep) throw new EgressError("endpoint_not_found", { endpoint_id: endpointId }, 404);
  if (!EGRESS_STATES.includes(ep.enrollment_state)) throw new EgressError("endpoint_not_allowed", { endpoint_id: ep.id }, 503);
  const url = checkTarget(resolveLocator(env, ep.locator_ref, ep.id), await allowedHosts(env), ep.id);
  const release = budget ? await budget.acquire(ep, { signal }) : () => {};
  try {
    return await withCredential(env, ep.id, async (secret) => {
      let res;
      if (signal?.aborted) throw new EgressError("timeout", { endpoint_id: ep.id }, 504);
      try {
        res = await fetchImpl(url.toString(), {
          method: "POST", redirect: "manual", ...(signal ? { signal } : {}),
          headers: { "content-type": "application/json", ...(secret ? { authorization: "Bearer " + secret } : {}) },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: Array.isArray(req.params) ? req.params : [] }),
        });
      } catch { throw new EgressError("upstream_unreachable", { endpoint_id: ep.id }, 503); }
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) throw new EgressError("redirect_refused", { endpoint_id: ep.id }, 502);
      if (!res.ok) throw new EgressError("upstream_error", { endpoint_id: ep.id, status: res.status }, 502);
      let body;
      try { body = await res.json(); } catch { throw new EgressError("upstream_malformed", { endpoint_id: ep.id }, 502); }
      if (!body || body.error || !("result" in body)) throw new EgressError("rpc_error", { endpoint_id: ep.id, rpc_code: body && body.error ? Number(body.error.code) || null : null }, 502);
      return { ok: true, endpointId: ep.id, result: body.result };
    }, { now });
  } finally { release(); }
}

// ---- logs ------------------------------------------------------------------------------------

const URL_RE = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s"'<>]+/gi;
/**
 * Scrub a log line: known credential values become their fingerprint label,
 * and every URL is replaced (full endpoint URLs can carry keys and hostnames).
 */
export function scrubLog(text, secrets = []) {
  let s = String(text);
  for (const v of secrets) {
    if (typeof v === "string" && v.length >= 4) s = s.split(v).join("[credential]");
  }
  return s.replace(URL_RE, "[url]");
}

/** Shape an error for a response or log: code and endpoint id, nothing else. */
export function safeError(e) {
  if (e instanceof EgressError || e instanceof CredentialError) {
    return { error: e.code, endpoint_id: (e.detail && e.detail.endpoint_id) || null, reason: (e.detail && e.detail.reason) || undefined };
  }
  return { error: "internal" };
}
