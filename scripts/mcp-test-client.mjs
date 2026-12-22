// Protocol-level MCP reference client (#869). Each request stays on the
// configured HTTPS resource. The OAuth provider supplies credentials in memory.
export const CLIENT_VERSION = '2';
export const CLIENT_PROTOCOL = '2025-06-18';

const READ_TOOLS = new Set([
  'get_rating', 'get_evidence', 'stress_position', 'get_report_status', 'list_portfolios', 'get_portfolio_snapshot',
  'compare_risk_models', 'get_trade_flows', 'compare_source_claims', 'get_analysis_receipt',
]);

export function httpsResource(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new TypeError('MCP requires an HTTPS resource URL without credentials or fragments');
  return url.href;
}

export class McpTestClient {
  #token;
  #endpoint;
  #tools = [];
  #protocol;
  #fetch;
  #provider;
  #requestId = 0;
  #negotiated;
  #ended = false;

  constructor({ endpoint, fetch, tokenProvider, protocolVersion = CLIENT_PROTOCOL }) {
    this.#endpoint = httpsResource(endpoint);
    this.#protocol = protocolVersion;
    this.#fetch = fetch;
    this.#provider = tokenProvider;
    this.history = [];
  }

  async #send(method, params, { retried = false, notification = false } = {}) {
    if (this.#ended) return { ok: false, outcome: 'revoked' };
    if (!this.#token) {
      try { this.#token = await this.#provider({ renew: false }); } catch { return { ok: false, outcome: 'renewal_failed' }; }
    }
    if (typeof this.#token !== 'string' || !this.#token.trim()) return { ok: false, outcome: 'renewal_failed' };
    const id = notification ? undefined : ++this.#requestId;
    let res;
    try {
      const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${this.#token}` };
      if (this.#negotiated) headers['mcp-protocol-version'] = this.#negotiated;
      res = await this.#fetch(new Request(this.#endpoint, { method: 'POST', headers, redirect: 'error', credentials: 'omit',
        cache: 'no-store', body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) }));
    } catch { return { ok: false, outcome: 'network_unavailable' }; }
    if (notification && res.status === 202) return { ok: true };
    if (res.status === 401) {
      const body = await res.json().catch(() => ({}));
      this.#token = undefined;
      if (body?.error === 'revoked' || body?.error === 'expired') {
        this.#ended = true;
        return { ok: false, outcome: 'revoked' };
      }
      if (retried) return { ok: false, outcome: 'renewal_failed' };
      try { this.#token = await this.#provider({ renew: true }); } catch { return { ok: false, outcome: 'renewal_failed' }; }
      if (!this.#token) return { ok: false, outcome: 'renewal_failed' };
      return this.#send(method, params, { retried: true, notification });
    }
    if (res.status === 403) return { ok: false, outcome: 'denied' };
    if (res.status === 400) {
      const body = await res.json().catch(() => ({}));
      return { ok: false, outcome: body?.error === 'unsupported_protocol_version' ? 'unsupported_protocol_version' : 'protocol_error' };
    }
    if (!res.ok || res.redirected || !res.headers.get('content-type')?.startsWith('application/json')) return { ok: false, outcome: 'protocol_error' };
    const body = await res.json().catch(() => null);
    if (!body || body.jsonrpc !== '2.0' || body.id !== id) return { ok: false, outcome: 'protocol_error' };
    if (body.error) return { ok: false, outcome: 'rpc_error', code: body.error.code };
    if (!body.result || typeof body.result !== 'object') return { ok: false, outcome: 'protocol_error' };
    return { ok: true, result: body.result };
  }

  async connect() {
    this.#tools = [];
    this.#negotiated = undefined;
    const r = await this.#send('initialize', { protocolVersion: this.#protocol, capabilities: {}, clientInfo: { name: 'defiscoring-reference-client', version: CLIENT_VERSION } });
    if (!r.ok) return r;
    if (r.result.protocolVersion !== this.#protocol) return { ok: false, outcome: 'unsupported_protocol_version' };
    this.#negotiated = r.result.protocolVersion;
    const initialized = await this.#send('notifications/initialized', undefined, { notification: true });
    if (!initialized.ok) return initialized;
    const listed = await this.#send('tools/list', {});
    if (!listed.ok) return listed;
    if (!Array.isArray(listed.result.tools) || listed.result.nextCursor) return { ok: false, outcome: 'protocol_error' };
    this.#tools = [...new Set(listed.result.tools.filter((tool) => READ_TOOLS.has(tool?.name)
      && tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint === false).map((tool) => tool.name))];
    return { ok: true, protocol: this.#negotiated, tools: [...this.#tools] };
  }

  async call(name, args = {}) {
    if (this.#ended) return { ok: false, outcome: 'revoked' };
    if (!this.#tools.includes(name)) return { ok: false, outcome: 'capability_missing', tool: name };
    const r = await this.#send('tools/call', { name, arguments: args });
    if (!r.ok) return r;
    this.history.push({ tool: name, ok: !r.result.isError });
    if (r.result.isError) return { ok: false, outcome: 'denied', code: r.result.structuredContent?.error?.code };
    if (!r.result.structuredContent || typeof r.result.structuredContent !== 'object' || typeof r.result.content?.[0]?.text !== 'string') {
      return { ok: false, outcome: 'protocol_error' };
    }
    return { ok: true, data: r.result.structuredContent, text: r.result.content[0].text };
  }

  static boundary() {
    return {
      connection: 'Outbound HTTPS from this computer to DeFi Scoring. No inbound port.',
      model: 'If you enable a local model, it runs on your device. This reference client runs no model.',
      attestation: 'DeFi Scoring cannot see or attest to what your client or model does with the data it reads.',
      offline: 'For disconnected use, export an offline packet if your organization allows export.',
    };
  }
}
