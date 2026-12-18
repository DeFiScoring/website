/* DeFiScoring – Admin: chain and provider registry (read-only) (#204)
 *
 *   GET /api/admin/provider-registry[?chain=<id>]
 *
 * Lists chains, providers, endpoints and their declared/verified capabilities,
 * with each endpoint's routability for the capabilities it declares. Read-only:
 * registry changes go through lib/provider-registry.js updateEndpoint (versioned,
 * attributed) and are exposed by the enrollment workflow (#214), not here.
 *
 * Route wiring in worker/index.js is deferred until #86/#256 merge (#200).
 * The response never contains a credential value: the registry stores only
 * cred:/bind: references, and those are returned as references.
 */

import { requirePermission } from "../../lib/admin.js";
import { loadRegistry, routability } from "../../lib/provider-registry.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

export async function handleAdminProviderRegistry(request, env, url) {
  const auth = await requirePermission(request, env, "registry.read");
  if (auth instanceof Response) return auth;
  const reg = await loadRegistry(env.HEALTH_DB);
  const only = url.searchParams.get("chain");
  const chains = only ? reg.chains.filter((c) => c.id === only) : reg.chains;
  if (only && !chains.length) return json({ success: false, error: "chain_not_found" }, 404);
  const ids = new Set(chains.map((c) => c.id));
  const endpoints = reg.endpoints.filter((e) => ids.has(e.chain_id)).map((e) => {
    const capabilities = reg.capabilities.filter((c) => c.endpoint_id === e.id);
    const declared = capabilities.filter((c) => c.state !== "not_offered").map((c) => c.capability);
    const r = routability({
      chain: reg.chains.find((c) => c.id === e.chain_id),
      provider: reg.providers.find((p) => p.id === e.provider_id),
      endpoint: e, capabilities,
    }, declared);
    return { ...e, capabilities, routable: r.ok, not_routable_reasons: r.reasons };
  });
  return json({ success: true, chains, providers: reg.providers, endpoints });
}
