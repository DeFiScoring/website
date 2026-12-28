// worker/mcp/server.js — read-only MCP server for ratings (#800). PROPOSED.
// ----------------------------------------------------------------------------
// A separate Worker entry. It is NOT referenced by wrangler.jsonc, so nothing
// here is deployed; publishing it needs its own config, an OAuth
// authorization server and owner approval (see docs/api/v2/mcp.md).
//
// Transport: MCP Streamable HTTP, JSON responses only (no server-initiated
// stream). One endpoint, POST /mcp, JSON-RPC 2.0. Protected-resource
// metadata (RFC 9728) at /.well-known/oauth-protected-resource.
//
// Four tools, each authorized on its own scope, each answered by the same
// resolver as the REST API (worker/lib/ratings-v2.js):
//   get_rating, get_evidence, stress_position, get_report_status
// There is no write, export, signing, lending or trading tool, and no tool
// can change a grant, a publication or a customer permission.
// ----------------------------------------------------------------------------

import { getRating, getEvidence, postStress, purposeAllows, authorityFresh, chargeQuota, customerQuotaId, INPUT_SCHEMA } from '../lib/ratings-v2.js';
import { grantFor, bindResource, MCP_SCOPES, TOOL_SCOPE, recordActivity } from '../lib/mcp-grants.js';
import { PORTFOLIO_TOOLS, PORTFOLIO_TOOL_NAMES, callPortfolioTool, portfolioQuotaResult, portfolioText } from './portfolio-tools.js';
import { opaqueRef } from '../lib/pi-hash.js';
import { readBoundedJson } from '../lib/bounded-json.js';

export const SERVER_VERSION = '0.1.0-proposed';
export const PROTOCOL_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26']);
// Refusals an external host could use to learn that another tenant's subject,
// book, evidence or report exists (S12 criteria 23-24). Hosts get one code,
// not_available; the activity log keeps the real code.
export const MASKED = Object.freeze(['not_found', 'denied_book', 'cross_book_evidence', 'unsupported_kind']);
// A read-only connector can never start paid work: these dependencies are refused at construction.
export const REFUSED_DEPS = Object.freeze(['AI', 'ai', 'inference', 'ledger', 'payments', 'billing']);

export const TOOLS = Object.freeze([
  { name: 'get_rating', title: 'Get rating',
    description: 'Deterministic DeFi Scoring rating for one subject, current or at a UTC time. Null values come with a reason; never treat them as zero.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['kind', 'subject'],
      properties: { kind: INPUT_SCHEMA.kind, subject: INPUT_SCHEMA.subject, as_of: INPUT_SCHEMA.asOf } } },
  { name: 'get_evidence', title: 'Get evidence',
    description: 'Evidence record (block, inputs, exclusions, digest) behind a rating revision.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: INPUT_SCHEMA.evidence } } },
  { name: 'stress_position', title: 'Stress one position',
    description: 'Health factor after one collateral price shock between -95 and 0 percent, with assumptions. Read-only; no transaction.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['position', 'shock_pct'],
      properties: { position: INPUT_SCHEMA.subject, shock_pct: INPUT_SCHEMA.shock, as_of: INPUT_SCHEMA.asOf } } },
  { name: 'get_report_status', title: 'Report status',
    description: 'Status and version of a report. The report content and files are never returned.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['report_id'], properties: { report_id: { type: 'string', pattern: '^rpt_[a-z0-9_]{1,40}$' } } } },
].map((t) => ({ ...t, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } })));

const json = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
});
const rpcError = (id, code, message, status = 200) => json(status, { jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const rpcResult = (id, result, headers = {}) => json(200, { jsonrpc: '2.0', id, result }, headers);

function checkArgs(tool, args) {
  const s = tool.inputSchema;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  for (const k of Object.keys(args)) if (!Object.hasOwn(s.properties, k)) return false;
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
 * deps: { resource, authorizationServers, allowedOrigins, store, grants,
 *         tenants: Map, quota, now: () => ms,
 *         mayRead({ tenant, user, book }): whether this person still belongs to
 *           the account (book null) and may still open the book. Asked on every
 *           request; only `true`, or a promise of it, lets the read through
 *         rights?: extra data-rights policy on top of store.rights
 *         portfolio?: { pstore, dataQuota },   // #867 tools only when given
 *         refresh?: async (token): reads the presented grant from the database
 *           into `grants`. Asked before every check of the grant, so an end
 *           during a call counts. If it throws, the answer is 503
 *         count?: async ({ quota_id, key_id, now }): counts one ratings read in
 *           the database. Then `quota` is not used }
 * No AI binding, ledger or payment dependency is accepted.
 */
export function createMcpServer(deps) {
  for (const k of REFUSED_DEPS) if (deps && deps[k] !== undefined) throw new TypeError(`MCP server refuses a ${k} dependency: read-only tools cannot start paid inference or billing`);
  if (deps.portfolio && (typeof deps.portfolio.pstore?.accountKindFor !== 'function'
      || typeof deps.portfolio.pstore?.canShareSource !== 'function' || typeof deps.portfolio.dataQuota?.consume !== 'function'
      || !Number.isFinite(deps.portfolio.pstore.max_age_ms) || deps.portfolio.pstore.max_age_ms <= 0)) {
    throw new TypeError('Portfolio MCP requires current account and source policy, a freshness limit and a data quota');
  }
  if (typeof deps.mayRead !== 'function') throw new TypeError('MCP server needs mayRead: a grant must end with the access of the person who gave it');
  bindResource(deps.grants, deps.resource);
  const tools = deps.portfolio ? [...TOOLS, ...PORTFOLIO_TOOLS] : [...TOOLS];
  const cursors = new Map();
  const metaUrl = new URL('/.well-known/oauth-protected-resource', deps.resource).toString();
  const challenge = (extra = '') => `Bearer resource_metadata="${metaUrl}"${extra}`;
  // Every entry says how many fields left the account (owner decision S06-2): the number of top-level
  // structuredContent keys the host received, the level the consent preview is checked at. Anything
  // that returns no account data, including every refusal, logs 0. Never values, ids or tokens.
  // Entries older than 90 days are deleted on every write (S06-4; recordActivity).
  const log = (e) => recordActivity(deps.grants, e, deps.now());

  // The same purpose policy as REST, for reads that name a book instead of a subject (#745).
  const ctxOf = (grant, quota = deps.quota) => ({
    auth: { tenant: grant.tenant, key_id: grant.grant_id, env: deps.store.environment,
      scopes: grant.scopes.map((s) => MCP_SCOPES[s]), books: [...grant.books] },
    quota, now: deps.now(), rights: deps.rights, channel: 'mcp', recipient: grant.recipient,
  });
  const bookPurpose = (grant, book, op) => purposeAllows(ctxOf(grant), deps.store, { subject: book, kind: 'book', book, op });

  function reportStatus(grant, ctx, report_id) {
    for (const r of deps.store.reports.values()) {
      if (r.report_id !== report_id) continue;
      const book = deps.store.books.get(r.book);
      if (!book || book.tenant !== grant.tenant) return { ok: false, code: 'not_found' };
      if (!grant.books.includes(r.book)) return { ok: false, code: 'denied_book' };
      const purpose = bookPurpose(grant, r.book, 'report_status');
      if (!purpose.ok) return purpose;
      const quota = chargeQuota(ctx, 'report_status');
      if (!quota.ok) return quota;
      return { ok: true, body: { report_id: r.report_id, status: r.status, version: r.version } };
    }
    return { ok: false, code: 'not_found' };
  }

  function callTool(grant, name, args, quota) {
    const ctx = ctxOf(grant, quota);
    if (name === 'get_rating') return getRating(ctx, deps.store, args);
    if (name === 'get_evidence') return getEvidence(ctx, deps.store, args);
    if (name === 'stress_position') return postStress(ctx, deps.store, args);
    return reportStatus(grant, ctx, args.report_id);
  }

  function toolResult(grant, name, r) {
    if (!r.ok) {
      // No private payload on any refusal: only the code, masked for external hosts.
      const code = grant.host.external !== false && MASKED.includes(r.code) ? 'not_available' : r.code;
      return { isError: true, content: [{ type: 'text', text: `Not available: ${code}${r.retry_after_s ? ` (retry after ${r.retry_after_s}s)` : ''}` }],
        structuredContent: { error: { code, retry_after_s: r.retry_after_s ?? null } } };
    }
    const b = r.body;
    let text;
    if (PORTFOLIO_TOOL_NAMES.includes(name)) {
      text = portfolioText(name, b);
    } else if (name === 'get_rating') {
      text = b.rating.value === null
        ? `No rating value: ${b.rating.value_reason}. As of ${b.timing.as_of}.`
        : `Deterministic DeFi Scoring value: ${b.rating.value} on ${b.rating.scale} (${b.rating.direction}), as of ${b.timing.as_of}, revision ${b.revision.id}, evidence ${b.evidence?.id ?? 'none'}.`;
    } else if (name === 'stress_position') {
      text = `Deterministic health factor after ${b.shock.pct}% collateral shock: ${b.health_factor.value ?? 'none (' + b.health_factor.value_reason + ')'} (baseline ${b.baseline.value}), evidence ${b.evidence.id}, block ${b.timing.block}. Assumptions: ${b.assumptions.join('; ')}.`;
    } else if (name === 'get_report_status') {
      text = `Report ${b.report_id}: ${b.status}, version ${b.version}.`;
    } else {
      text = `Evidence ${b.id}: block ${b.block}, ${b.inputs.length} inputs, ${b.exclusions.length} exclusions, digest ${b.digest}.`;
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

    const auth = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '')?.[1];
    const mayRead = async (g, book) => { try { return await deps.mayRead({ tenant: g.tenant, user: g.user, book }) === true; } catch { return false; } };
    const current = async () => {
      if (deps.refresh) try { await deps.refresh(auth); } catch { return { ok: false, code: 'grants_unavailable' }; }
      const r = grantFor(deps.grants, auth, { now: deps.now(), tenants: deps.tenants });
      return r.ok && !(await mayRead(r.grant, null)) ? { ok: false, code: 'permission_lost', refused: r.grant } : r;
    };
    const rejectGrant = ({ code, refused }) => {
      if (code === 'grants_unavailable') return json(503, { error: code }, { 'retry-after': '30' });
      log({ grant_id: refused?.grant_id ?? null, ...(refused ? { host: refused.host.id } : {}), method: null, tool: null, outcome: code });
      const strict = code === 'strict_tenant_blocks_external_host';
      return json(strict ? 403 : 401, { error: code }, { 'www-authenticate': challenge(strict ? '' : ', error="invalid_token"') });
    };
    const initial = await current();
    if (!initial.ok) return rejectGrant(initial);

    const input = await readBoundedJson(request, 8192);
    if (!input.ok) return input.reason === 'too_large'
      ? rpcError(null, -32600, 'request too large')
      : rpcError(null, -32700, 'parse error');
    const live = await current();
    if (!live.ok) return rejectGrant(live);
    const grant = live.grant;
    const msg = input.body;
    if (Array.isArray(msg) || !msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'invalid request');
    const { id, method, params = {} } = msg;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return rpcError(id, -32602, 'invalid params');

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
      if (!tool) {
        log({ grant_id: grant.grant_id, host: grant.host.id, method, tool: null, outcome: 'unknown_tool' });
        return rpcError(id, -32602, 'unknown tool');
      }
      const scope = TOOL_SCOPE[tool.name];
      if (!grant.scopes.includes(scope)) {
        log({ grant_id: grant.grant_id, host: grant.host.id, method, tool: tool.name, outcome: 'insufficient_scope' });
        return json(403, { jsonrpc: '2.0', id, error: { code: -32001, message: 'insufficient scope' } },
          { 'www-authenticate': challenge(`, error="insufficient_scope", scope="${scope}"`) });
      }
      const args = params.arguments || {};
      if (!checkArgs(tool, args)) {
        log({ grant_id: grant.grant_id, host: grant.host.id, method, tool: tool.name, outcome: 'invalid_arguments' });
        return rpcError(id, -32602, 'invalid arguments');
      }
      let r;
      if (PORTFOLIO_TOOL_NAMES.includes(tool.name)) {
        const read = (active) => callPortfolioTool(active, tool, args, { pstore: deps.portfolio.pstore, cursors, now: deps.now(), confirmed: authorityFresh({ now: deps.now() }, deps.store).ok,
          mayUse: (book) => bookPurpose(active, book, 'portfolio') });
        r = read(grant);
        if (r.ok && r.body.status === 'ok') {
          let quota;
          try {
            quota = await deps.portfolio.dataQuota.consume({ grant_id: grant.grant_id, quota_id: customerQuotaId({ tenant: grant.tenant, env: deps.store.environment }), units: tool._meta.data_budget.units });
          } catch {
            quota = null;
          }
          const latest = await current();
          if (!latest.ok) return rejectGrant(latest);
          if (latest.grant.grant_id !== grant.grant_id) return rejectGrant({ code: 'invalid_token' });
          r = read(latest.grant);
          if (r.ok && r.body.status === 'ok') {
            if (quota?.ok === true) r.remember?.();
            else r = portfolioQuotaResult(tool, quota?.ok === false ? quota : null);
          }
        }
      } else {
        const open = [];
        for (const book of grant.books) if (await mayRead(grant, book)) open.push(book);
        let asked = null;
        const quota = deps.count ? { consume(use) { asked = use; return { ok: true }; } } : deps.quota;
        r = callTool({ ...grant, books: open }, tool.name, args, quota);
        if (r.ok && asked) {
          // Counted only after every permission check, and answered only once it is counted
          // and the grant still stands.
          let counted;
          try { counted = await deps.count(asked); } catch { counted = null; }
          if (counted?.ok !== true) r = counted?.ok === false ? { ok: false, code: 'quota_exhausted', retry_after_s: counted.retry_after_s } : { ok: false, code: 'quota_unavailable', retry_after_s: 30 };
          const latest = await current();
          if (!latest.ok) return rejectGrant(latest);
        }
      }
      const ref = args.subject || args.position || args.id || args.report_id || args.book || args.run_id || 'list';
      const result = toolResult(grant, tool.name, r);
      const fields = r.ok ? Object.keys(result.structuredContent || {}).length : 0;
      const outcome = r.ok ? (PORTFOLIO_TOOL_NAMES.includes(tool.name) ? r.body.status : 'ok') : r.code;
      log({ grant_id: grant.grant_id, host: grant.host.id, method, tool: tool.name, outcome, fields, ref: opaqueRef('ref', ref) });
      return rpcResult(id, result);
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
