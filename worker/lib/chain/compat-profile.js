// worker/lib/chain/compat-profile.js
// ----------------------------------------------------------------------------
// Compatibility profile for the environment RPC overrides (#212 scope item 7).
//
// Today, reads that need a JSON-RPC node take a URL straight from an
// environment variable:
//   RPC_URL_<chainId>   per-chain override (worker/lib/providers.js publicRpcFor)
//   ETH_RPC_URL         Ethereum mainnet (sign-in EIP-1271 checks, Aave reads, gas)
//   ARB_RPC_URL, POLY_RPC_URL   legacy gas-ticker overrides (worker/index.js)
//
// This module represents each configured variable as a #204 registry
// endpoint row of kind `https_rpc`, so that the variables can be verified,
// enrolled and eventually retired like any other source. It changes no
// routing. The rows are created `registered`, with no traffic and no passed
// verification, so routability() refuses them until the #212 probes and the
// #214 workflow admit them. The existing callers keep reading the variables
// directly: they are mapped here, not removed (#212 "Migration and rollback").
//
// The rows hold the variable's NAME as a binding reference (`bind:<NAME>`),
// never its value. Only envTransport() reads the value, at send time, and
// its errors carry codes only.
// ----------------------------------------------------------------------------

import { CHAINS } from "../chains.js";
import { TransportError } from "./adapters/https-rpc.js";

// One provider row per variable: the registry allows one endpoint per
// (provider, chain), and RPC_URL_1 and ETH_RPC_URL may both name chain 1.
export const compatProviderId = (variable) => "prov_env_" + variable.toLowerCase();
const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Legacy variables that are not named after a chain id. Precedence: after RPC_URL_<chainId>. */
export const LEGACY_VARIABLES = Object.freeze({ ETH_RPC_URL: 1, ARB_RPC_URL: 42161, POLY_RPC_URL: 137 });

/** Which variables configure which chain, in the order the legacy callers prefer them. */
export function compatVariables(env, { chains = CHAINS } = {}) {
  const set = (k) => typeof env?.[k] === "string" && env[k].trim() !== "";
  const out = [];
  for (const c of chains) {
    const vars = [];
    if (set(`RPC_URL_${c.chainId}`)) vars.push(`RPC_URL_${c.chainId}`);
    for (const [k, id] of Object.entries(LEGACY_VARIABLES)) if (id === c.chainId && set(k)) vars.push(k);
    vars.forEach((variable, i) => out.push({ variable, chain_id: c.id, chain_number: c.chainId, precedence: i + 1 }));
  }
  return out;
}

/**
 * compatProfile(env, { chains, now }) → { providers, endpoints, capabilities, mapping }
 * Rows in the #204 shape (migration 0017). Nothing is written.
 */
export function compatProfile(env, { chains = CHAINS, now = 0 } = {}) {
  const mapping = compatVariables(env, { chains });
  const providers = [], endpoints = [], capabilities = [];
  for (const m of mapping) {
    if (!NAME.test(m.variable)) continue;
    const id = "compat_" + m.variable.toLowerCase();
    m.endpoint_id = id;
    providers.push({
      id: compatProviderId(m.variable), name: "Environment RPC override " + m.variable + " (compatibility)", kind: "https_rpc",
      owner_class: "third_party", licence_id: null, credential_ref: null, status: "active", version: 1, created_at: now, updated_at: now,
    });
    endpoints.push({
      id, provider_id: compatProviderId(m.variable), chain_id: m.chain_id, locator_ref: "bind:" + m.variable,
      rate_requests: null, rate_interval_s: null, rate_burst: null, rate_concurrency: null,
      client_version: null, region: null, cost_class: null, unit_cost_micros: null,
      priority: 1000 + m.precedence, max_head_lag_blocks: null,
      enrollment_state: "registered", traffic_bps: 0,
      observed_network_id: null, observed_genesis_hash: null, last_verified_at: null, last_verification: null,
      version: 1, created_at: now, updated_at: now,
    });
    // Declared, not verified: the #212 capability probes decide.
    for (const c of ["latest_block", "finalized_block", "state_at_block"]) {
      capabilities.push({ endpoint_id: id, capability: c, state: "declared", earliest_block: null, max_log_range: null, verified_at: null });
    }
  }
  return { providers, endpoints, capabilities, mapping: mapping.map((m) => ({ ...m, deprecated: true })) };
}

/**
 * envTransport(env, variable, { fetchImpl }) → transport for createHttpsRpcAdapter.
 * fetchImpl is required: the caller passes the egress-governed fetch (#210),
 * so this module makes no network call of its own. Reads the variable at send time. Redirects are refused (another host could
 * answer for the endpoint). Failures carry a code only: never the URL, the
 * host or the upstream message.
 */
export function envTransport(env, variable, { fetchImpl } = {}) {
  if (!NAME.test(variable)) throw new TypeError("variable name");
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl required");
  return {
    async send(body) {
      const url = env?.[variable];
      if (typeof url !== "string" || !/^https:\/\//.test(url)) throw new TransportError("unavailable", "not_configured");
      let res;
      try {
        res = await fetchImpl(url, { method: "POST", redirect: "manual", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      } catch { throw new TransportError("unavailable", "transport"); }
      if (res.status >= 300 && res.status < 400) throw new TransportError("unavailable", "redirect_refused");
      if (res.status === 429) throw new TransportError("rate_limited", "http_429");
      if (!res.ok) throw new TransportError("unavailable", "http_" + res.status);
      try { return await res.json(); } catch { throw new TransportError("malformed", "not_json"); }
    },
  };
}
