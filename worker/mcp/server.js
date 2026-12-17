// worker/mcp/server.js — read-only MCP server for ratings and portfolio reads (#800, #867). PROPOSED.
// ----------------------------------------------------------------------------
// A separate Worker entry. It is NOT referenced by wrangler.jsonc, so nothing
// here is deployed; publishing it needs its own config, an OAuth
// authorization server and owner approval (see docs/api/v2/mcp.md).
//
// Transport: MCP Streamable HTTP, JSON responses only (no server-initiated
// stream). One endpoint, POST /mcp, JSON-RPC 2.0. Protected-resource
// metadata (RFC 9728) at /.well-known/oauth-protected-resource.
//
// Ratings tools are answered by the SAME resolver as the REST API, injected
// as `deps.ratings` with the /api/v2 contract of #797 (PR #898,
// worker/lib/ratings-v2.js): getRating, getEvidence, postStress. A grant is
// turned into that resolver's `tenant` object, so MCP can never read more
// than a REST key with the same books and kinds.
//
//   get_rating, get_evidence, stress_position, get_report_status
//   (+ portfolio reads, #867, when deps.portfolio is given)
//
// There is no write, export, signing, lending or trading tool, and no tool
// can change a grant, a publication or a customer permission. No Workers AI
// binding, inference ledger or payment dependency is accepted.
//
// Refusals an external host could use to probe another tenant (not_found,
// book_denied, grant_missing, data_rights, cross_book_evidence) all answer
// `not_available`, so a host cannot tell "exists elsewhere" from "absent".
//
// Recovered from S15's branch claude/eloquent-lamport-b2r2wt (0ba3f75c,
// 1047c0af), which never reached main, and ported to #898's contract (S10).
// ----------------------------------------------------------------------------

import { grantFor, TOOL_SCOPE } from '../lib/mcp-grants.js';
import { PORTFOLIO_TOOLS, PORTFOLIO_TOOL_NAMES, callPortfolioTool, portfolioText } from './portfolio-tools.js';
import { opaqueRef } from '../lib/pi-hash.js';

export const SERVER_VERSION = '0.2.0-proposed';
export const RATING_KINDS = Object.freeze(['wallet', 'protocol', 'asset', 'portfolio']);
export const PUBLIC_KINDS = Object.freeze(['protocol', 'asset']);
/** Refusals collapsed for external hosts (no cross-tenant existence oracle). */
export const MASKED = Object.freeze(['not_found', 'book_denied', 'denied_book', 'grant_missing', 'data_rights', 'cross_book_evidence']);
export const PROTOCOL_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26']);
const SUBJECT = { type: 'string', pattern: '^sub_[a-z0-9]{8,40}$', description: 'Opaque subject id' };

/**
 * What each ratings tool declares (#867): scope, data budget (one unit of the
 * grant tenant's quota per call; a refusal before the quota step costs none)
 * and where status, coverage, cutoff, revision and provenance sit in the body.
 */
const RATINGS_META = Object.freeze({
  get_rating: { scope: 'rating:read', data_budget: { units: 1, counter: 'tenant quota' },
    result: { status: 'status', coverage: 'assessed_denominator', cutoff: 'timing.observed_at', revision: 'revision', provenance: 'source, method, evidence[]' } },
  get_evidence: { scope: 'evidence:read', data_budget: { units: 1, counter: 'tenant quota' },
    result: { status: 'final', coverage: null, cutoff: 'observed_at', revision: 'digest', provenance: 'source, method, block' } },
  stress_position: { scope: 'stress:run', data_budget: { units: 1, counter: 'tenant quota' },
    result: { status: 'scenarios[].markets[].status', coverage: 'scenarios[].excluded[]', cutoff: 'cutoff', revision: 'report_revision', provenance: 'assumptions[]' } },
  get_report_status: { scope: 'report:status', data_budget: { units: 0, counter: 'none' },
    result: { status: 'status', coverage: null, cutoff: null, revision: 'version', provenance: null } },
});

export const TOOLS = Object.freeze([
  { name: 'get_rating', title: 'Get rating',
    description: 'Deterministic DeFi Scoring rating for one subject, current or at a UTC time. Null values come with a reason; never treat them as zero.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['kind', 'subject'],
      properties: { kind: { type: 'string', enum: [...RATING_KINDS] }, subject: SUBJECT, as_of: { type: 'string', format: 'date-time' } } } },
  { name: 'get_evidence', title: 'Get evidence',
    description: 'Evidence record (block, inputs, exclusions, digest) behind a rating revision.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', pattern: '^ev_[a-z0-9_]{2,60}$' } } } },
  { name: 'stress_position', title: 'Stress one book',
    description: 'Health factor per lending market of one frozen report revision, at baseline and after one collateral price shock between -0.95 and 0 (decimal fraction, e.g. "-0.15"), with assumptions. Read-only; no transaction.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['book', 'report_revision', 'shock'],
      properties: { book: { type: 'string', pattern: '^bk_[a-z0-9_]{1,60}$' }, report_revision: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
        shock: { type: 'string', pattern: '^-0(\\.[0-9]{1,4})?$|^0$' } } } },
  { name: 'get_report_status', title: 'Report status',
    description: 'Status and version of a report. The report content and files are never returned.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['report_id'], properties: { report_id: { type: 'string', pattern: '^rpt_[a-z0-9_]{1,40}$' } } } },
].map((t) => ({ ...t, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, _meta: RATINGS_META[t.name] })));

const json = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
});
const rpcError = (id, code, message, status = 200) => json(status, { jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const rpcResult = (id, result, headers = {}) => json(200, { jsonrpc: '2.0', id, result }, headers);

function checkArgs(tool, args) {
  const s = tool.inputSchema;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  for (const k of Object.keys(args)) if (!(k in s.properties)) return false;
  for (const k of s.required) if (typeof args[k] !== 'string') return false;
  for (const [k, p] of Object.entries(s.properties)) {
    if (args[k] === undefined) continue;
    if (typeof args[k] !== 'string') return false;
    if (p.enum && !p.enum.includes(args[k])) return false;
    if (p.pattern && !new RegExp(p.pattern).test(args[k])) return false;
  }
  return true;
}

/**
 * deps: { resource, authorizationServers, allowedOrigins,
 *         ratings: { getRating, getEvidence, postStress },   // #797 resolver (PR #898)
 *         store,            // #797 store: subject, revisions, evidence, report
 *         reports,          // Map report_id → { book, tenant, status, version }
 *         grants, tenants: Map, quota: { take() }, now: () => ms,
 *         portfolio?: { pstore, dataQuota } }   // #867 tools only when given
 * No AI binding, ledger or payment dependency is accepted: a deps object
 * carrying one is refused at construction.
 */
export function createMcpServer(deps) {
  for (const k of ['AI', 'ai', 'inference', 'ledger', 'payments', 'billing']) {
    if (deps[k] !== undefined) throw new TypeError(`read-only MCP server refuses a ${k} dependency`);
  }
  if (!deps.ratings || typeof deps.ratings.getRating !== 'function') throw new TypeError('deps.ratings (the #797 resolver) is required');
  const tools = deps.portfolio ? [...TOOLS, ...PORTFOLIO_TOOLS] : [...TOOLS];
  const cursors = new Map();
  const metaUrl = new URL('/.well-known/oauth-protected-resource', deps.resource).toString();
  const challenge = (extra = '') => `Bearer resource_metadata="${metaUrl}"${extra}`;
  const log = (e) => deps.grants.log.push({ at: new Date(deps.now()).toISOString(), ...e });

  function reportStatus(grant, report_id) {
    const r = deps.reports?.get(report_id);
    // Another tenant's report, a book outside the grant and a missing id all answer the same.
    if (!r || r.tenant !== grant.tenant || !grant.books.includes(r.book)) return { ok: false, error: 'not_found' };
    return { ok: true, body: { report_id, status: r.status, version: r.version } };
  }

  /** The #797 `tenant` object a grant stands for: never wider than the grant. */
  function tenantFor(grant) {
    const kinds = grant.books.length ? [...RATING_KINDS] : [...PUBLIC_KINDS];
    return { tenant_id: grant.tenant, kinds, books: [...grant.books], quota: deps.quota };
  }

  async function callTool(grant, name, args) {
    if (PORTFOLIO_TOOL_NAMES.includes(name)) {
      const r = callPortfolioTool(grant, name, args, { pstore: deps.portfolio.pstore, dataQuota: deps.portfolio.dataQuota, cursors, now: deps.now() });
      return r.ok ? r : { ok: false, error: r.code, retry_after_s: r.retry_after_s };
    }
    const tenant = tenantFor(grant);
    const nowMs = deps.now();
    const R = deps.ratings;
    if (name === 'get_rating') return R.getRating({ tenant, store: deps.store, kind: args.kind, subjectId: args.subject, asOf: args.as_of ?? null, nowMs });
    if (name === 'get_evidence') return R.getEvidence({ tenant, store: deps.store, id: args.id });
    if (name === 'stress_position') {
      const rawBody = JSON.stringify({ book_id: args.book, report_revision: args.report_revision, scenarios: [{ id: 'baseline', shock: '0' }, { id: 'shock', shock: args.shock }] });
      return R.postStress({ tenant, store: deps.store, rawBody, nowMs });
    }
    return reportStatus(grant, args.report_id);
  }

  /** Mask refusals that could reveal another tenant's data to an external host. */
  function refusal(grant, r) {
    const external = grant.host.external !== false;
    const code = external && MASKED.includes(r.error) ? 'not_available' : r.error;
    return { code, retry_after_s: r.retry_after_s ?? null };
  }

  function toolResult(grant, name, r) {
    if (!r.ok) {
      // No private payload on any refusal: only the (possibly masked) code.
      const e = refusal(grant, r);
      return { isError: true, content: [{ type: 'text', text: `Not available: ${e.code}${e.retry_after_s ? ` (retry after ${e.retry_after_s}s)` : ''}` }],
        structuredContent: { error: e } };
    }
    const b = r.body;
    let text;
    if (PORTFOLIO_TOOL_NAMES.includes(name)) {
      text = portfolioText(name, b);
    } else if (name === 'get_rating') {
      text = b.rating.value === null
        ? `No rating value (${b.status}): ${b.reasons.join(', ') || 'unavailable'}. Observed ${b.timing.observed_at}, revision ${b.revision}.`
        : `Deterministic DeFi Scoring value: ${b.rating.value} on ${b.rating.scale.min}–${b.rating.scale.max} (${b.rating.direction}), status ${b.status}, observed ${b.timing.observed_at}, revision ${b.revision}, coverage ${b.assessed_denominator ? b.assessed_denominator.assessed + '/' + b.assessed_denominator.total : 'unknown'}, digest ${b.digest}.`;
    } else if (name === 'stress_position') {
      const line = (sc) => sc.markets.map((m) => `${m.market} ${m.health_factor ?? 'none (' + m.reason + ')'}`).join('; ');
      text = `Deterministic health factor for ${b.book_id} at cutoff ${b.cutoff}, report ${b.report_revision}: baseline ${line(b.scenarios[0])}; after ${b.scenarios[1].shock} collateral shock ${line(b.scenarios[1])}. Assumptions: ${b.assumptions.join('; ')}.`;
    } else if (name === 'get_report_status') {
      text = `Report ${b.report_id}: ${b.status}, version ${b.version}.`;
    } else {
      text = `Evidence ${b.id}: block ${b.block}, final ${b.final}, observed ${b.observed_at}, digest ${b.digest}.`;
    }
    text += ' Any explanation added by the assistant is not part of the DeFi Scoring result.';
    return { content: [{ type: 'text', text }], structuredContent: b };
  }

  async function handleMcp(request) {
    const origin = request.headers.get('origin');
    if (origin && !(deps.allowedOrigins || []).includes(origin)) return json(403, { error: 'origin_not_allowed' });
    if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { allow: 'POST' });
    const pv = request.headers.get('mcp-protocol-version');
    if (pv && !PROTOCOL_VERSIONS.includes(pv)) return json(400, { error: 'unsupported_protocol_version', supported: PROTOCOL_VERSIONS });

    const auth = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const g = grantFor(deps.grants, auth, { now: deps.now(), tenants: deps.tenants });
    if (!g.ok) {
      log({ grant_id: null, method: null, tool: null, outcome: g.code });
      const extra = g.code === 'strict_tenant_blocks_external_host' ? '' : `, error="invalid_token"`;
      return json(g.code === 'strict_tenant_blocks_external_host' ? 403 : 401, { error: g.code }, { 'www-authenticate': challenge(extra) });
    }
    const grant = g.grant;

    const text = await request.text();
    if (text.length > 8192) return rpcError(null, -32600, 'request too large');
    let msg;
    try { msg = JSON.parse(text); } catch { return rpcError(null, -32700, 'parse error'); }
    if (Array.isArray(msg) || !msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'invalid request');
    const { id, method, params = {} } = msg;

    if (id === undefined) return new Response(null, { status: 202 });   // notifications (e.g. notifications/initialized)
    if (method === 'initialize') {
      const want = params.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.includes(want) ? want : PROTOCOL_VERSIONS[0];
      log({ grant_id: grant.grant_id, host: grant.host.id, method, tool: null, outcome: 'ok' });
      return rpcResult(id, {
        protocolVersion, capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'defiscoring-ratings', title: 'DeFi Scoring ratings (read-only)', version: SERVER_VERSION },
        instructions: 'Read-only. Numbers come from DeFi Scoring and must be quoted as returned; null means not available, never zero. Explanations you write are your own.',
      });
    }
    if (method === 'ping') return rpcResult(id, {});
    if (method === 'tools/list') {
      // Only tools this grant may call are listed.
      return rpcResult(id, { tools: tools.filter((t) => grant.scopes.includes(TOOL_SCOPE[t.name])) });
    }
    if (method === 'tools/call') {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) { log({ grant_id: grant.grant_id, host: grant.host.id, method, tool: String(params.name).slice(0, 40), outcome: 'unknown_tool' }); return rpcError(id, -32602, 'unknown tool'); }
      const scope = TOOL_SCOPE[tool.name];
      if (!grant.scopes.includes(scope)) {
        log({ grant_id: grant.grant_id, host: grant.host.id, method, tool: tool.name, outcome: 'insufficient_scope' });
        return json(403, { jsonrpc: '2.0', id, error: { code: -32001, message: 'insufficient scope' } },
          { 'www-authenticate': challenge(`, error="insufficient_scope", scope="${scope}"`) });
      }
      const args = params.arguments || {};
      if (!checkArgs(tool, args)) return rpcError(id, -32602, 'invalid arguments');
      let r;
      try { r = await callTool(grant, tool.name, args); } catch { r = { ok: false, error: 'store_unavailable', retry_after_s: 60 }; }
      const ref = args.subject || args.id || args.report_id || args.book || args.run_id || 'list';
      log({ grant_id: grant.grant_id, host: grant.host.id, method, tool: tool.name, outcome: r.ok ? 'ok' : r.error, ref: opaqueRef('ref', ref) });
      return rpcResult(id, toolResult(grant, tool.name, r));
    }
    return rpcError(id, -32601, 'method not found');
  }

  // The Worker entry object is { fetch: serve }. This module makes no outbound requests.
  async function serve(request) {
      const url = new URL(request.url);
      if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        return json(200, {
          resource: deps.resource,
          authorization_servers: [...deps.authorizationServers],
          scopes_supported: [...new Set(tools.map((t) => TOOL_SCOPE[t.name]))],
          bearer_methods_supported: ['header'],
          resource_name: 'DeFi Scoring ratings (read-only)',
        });
      }
      if (url.pathname === '/mcp') return handleMcp(request);
      return json(404, { error: 'not_found' });
  }
  return { fetch: serve };
}
