// scripts/mcp-test-client.mjs — protocol-level MCP test client (#869).
// ----------------------------------------------------------------------------
// The reference for a user-operated desktop agent: it makes outbound HTTPS
// requests to the MCP Worker only, opens no port, runs no model, and has no
// fallback to another host or provider. A token comes from a provider
// callback (the OAuth layer); the client never asks for a pasted bearer value,
// a wallet key or background access to the computer.
//
// Every failure is a typed outcome the UI can show:
//   network_unavailable, renewal_failed, unsupported_protocol_version,
//   capability_missing, denied, revoked
// ----------------------------------------------------------------------------

export const CLIENT_VERSION = '1';
export const CLIENT_PROTOCOL = '2025-06-18';

export class McpTestClient {
  /** fetch: (Request) → Response; tokenProvider: async ({ renew }) → token string */
  constructor({ endpoint, fetch, tokenProvider, protocolVersion = CLIENT_PROTOCOL }) {
    Object.assign(this, { endpoint, fetchFn: fetch, tokenProvider, protocolVersion, token: null, tools: null, seq: 0, history: [] });
  }

  async #send(method, params, { retried = false } = {}) {
    if (!this.token) {
      try { this.token = await this.tokenProvider({ renew: false }); } catch { return { ok: false, outcome: 'renewal_failed' }; }
    }
    const headers = { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${this.token}` };
    if (this.negotiated) headers['mcp-protocol-version'] = this.negotiated;
    let res;
    try {
      res = await this.fetchFn(new Request(this.endpoint, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++this.seq, method, params }) }));
    } catch { return { ok: false, outcome: 'network_unavailable' }; }   // no retry elsewhere, no cached answer
    if (res.status === 401) {
      const body = await res.json().catch(() => ({}));
      if (body.error === 'revoked' || body.error === 'expired') return { ok: false, outcome: 'revoked' };
      if (retried) return { ok: false, outcome: 'renewal_failed' };
      try { this.token = await this.tokenProvider({ renew: true }); } catch { return { ok: false, outcome: 'renewal_failed' }; }
      return this.#send(method, params, { retried: true });
    }
    if (res.status === 403) return { ok: false, outcome: 'denied' };
    if (res.status === 400) return { ok: false, outcome: 'unsupported_protocol_version' };
    const body = await res.json();
    if (body.error) return { ok: false, outcome: 'rpc_error', code: body.error.code };
    return { ok: true, result: body.result };
  }

  async connect() {
    const r = await this.#send('initialize', { protocolVersion: this.protocolVersion, capabilities: {}, clientInfo: { name: 'defiscoring-reference-client', version: CLIENT_VERSION } });
    if (!r.ok) return r;
    if (r.result.protocolVersion !== this.protocolVersion) return { ok: false, outcome: 'unsupported_protocol_version', server: r.result.protocolVersion };
    this.negotiated = r.result.protocolVersion;
    const l = await this.#send('tools/list', {});
    if (!l.ok) return l;
    this.tools = l.result.tools.map((t) => t.name);
    return { ok: true, protocol: this.negotiated, tools: this.tools };
  }

  async call(name, args = {}) {
    if (!this.tools?.includes(name)) return { ok: false, outcome: 'capability_missing', tool: name };
    const r = await this.#send('tools/call', { name, arguments: args });
    if (!r.ok) return r;
    this.history.push({ tool: name, ok: !r.result.isError });
    if (r.result.isError) return { ok: false, outcome: 'denied', code: r.result.structuredContent?.error?.code };
    return { ok: true, data: r.result.structuredContent, text: r.result.content[0].text };
  }

  /** What the client shows about its own boundary. */
  static boundary() {
    return {
      connection: 'outbound HTTPS from this computer to DeFi Scoring; no inbound port',
      model: 'runs where you run it; DeFi Scoring provides no model and no hosted inference',
      attestation: 'DeFi Scoring cannot see or attest to what your client or model does with the data it reads',
      offline: 'for disconnected use, export an offline packet instead (if your organization allows export)',
    };
  }
}
