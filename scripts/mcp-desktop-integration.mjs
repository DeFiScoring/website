// User-operated integration for the proposed MCP Worker. A desktop OAuth
// provider handles the approved authorization server. This adapter makes
// requests only to the configured resource and its same-origin metadata.
import { CLIENT_PROTOCOL, McpTestClient, httpsResource } from './mcp-test-client.mjs';

export async function discoverDesktopResource({ endpoint, authorizationServer, scopes, fetch }) {
  const resource = httpsResource(endpoint);
  const issuer = httpsResource(authorizationServer);
  const url = new URL(resource);
  const prefix = '/.well-known/oauth-protected-resource';
  const options = { redirect: 'error', credentials: 'omit', cache: 'no-store' };
  try {
    const probe = await fetch(new Request(resource, { ...options, method: 'POST' }));
    const metadataUrl = probe.headers.get('www-authenticate')?.match(/\bresource_metadata="([^"]+)"/i)?.[1];
    const allowed = [new URL(prefix, resource).href, new URL(prefix + url.pathname, resource).href];
    if (probe.status !== 401 || probe.redirected || !allowed.includes(metadataUrl)) return { ok: false, outcome: 'resource_discovery_failed' };
    const response = await fetch(new Request(metadataUrl, options));
    if (!response.ok || response.redirected) return { ok: false, outcome: 'resource_discovery_failed' };
    const metadata = await response.json().catch(() => null);
    if (metadata?.resource !== resource || !Array.isArray(metadata.authorization_servers)
        || !metadata.authorization_servers.some((server) => server === authorizationServer || server === issuer) || !Array.isArray(metadata.scopes_supported)
        || !scopes.every((scope) => metadata.scopes_supported.includes(scope))
        || !Array.isArray(metadata.bearer_methods_supported) || !metadata.bearer_methods_supported.includes('header')) {
      return { ok: false, outcome: 'resource_discovery_failed' };
    }
  } catch {
    return { ok: false, outcome: 'network_unavailable' };
  }
  return { ok: true, resource, authorizationServer: issuer, scopes: [...scopes] };
}

/** Connect after discovery. acquireToken is the native OAuth provider callback. */
export async function openDesktopSession({ discovery, fetch, acquireToken, protocolVersion = CLIENT_PROTOCOL }) {
  if (!discovery.ok) return discovery;
  const client = new McpTestClient({
    endpoint: discovery.resource, fetch, protocolVersion,
    tokenProvider: ({ renew }) => acquireToken({ resource: discovery.resource, authorizationServer: discovery.authorizationServer,
      scopes: [...discovery.scopes], renew }),
  });
  const connected = await client.connect();
  return connected.ok ? { ...connected, client } : connected;
}

/** One explicit, bounded check. Never search other books or use another service. */
export async function checkDesktopPortfolio({ call, book, baseline, scenario }) {
  const output = {};
  const steps = [
    ['list', 'list_portfolios', {}], ['snapshot', 'get_portfolio_snapshot', { book }],
    ['flows', 'get_trade_flows', { book, limit: '5' }], ['models', 'compare_risk_models', { book, scenario_a: baseline, scenario_b: scenario }],
  ];
  for (const [key, tool, args] of steps) {
    const result = await call(tool, args);
    if (!result.ok) return { ok: false, outcome: result.outcome, tool };
    if (result.data.status !== 'ok') return { ok: false, outcome: result.data.status, tool };
    output[key] = result.data;
    if (key === 'list' && (!Array.isArray(result.data.items) || !result.data.items.some((item) => item.book === book))) {
      return { ok: false, outcome: 'no_authorized_portfolio', tool };
    }
  }
  return { ok: true, ...output };
}
