// worker/mcp/portfolio-tools.js — portfolio, model, flow, claim and receipt
// reads for the read-only MCP server (#867). PROPOSED, not deployed.
// ----------------------------------------------------------------------------
// Every tool returns previously computed, deterministic records. None can
// start an analysis, reserve budget, buy anything, approve anything or reach
// an AI binding: the handler receives only the portfolio store and the data
// quota. Hosted analysis and payment methods are absent from the tool list.
//
// Policy is evaluated on every call (grant purpose, book, holder, tenant,
// client restriction, revision pin, staleness, data quota), so a grant that
// expires, is withdrawn, loses its book or whose client becomes restricted
// gets nothing on its next call, including through an old cursor.
// ----------------------------------------------------------------------------

import { hashOf } from '../lib/pi-hash.js';

const BOOK = { type: 'string', pattern: '^book_[a-z0-9_]{1,40}$' };
const CURSOR = { type: 'string', pattern: '^cur_[0-9a-f]{16}$' };
const LIMIT = { type: 'string', pattern: '^([1-9]|[1-4][0-9]|50)$', description: '1–50, default 20' };
const SCENARIO = { type: 'string', pattern: '^[a-z0-9_\\-]{1,40}$' };

const def = (name, title, description, properties, required, scope, data_budget) => ({
  name, title, description: description + ' Read-only; returns previously computed DeFi Scoring results; uses data quota only, never inference.',
  inputSchema: { type: 'object', additionalProperties: false, required, properties },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { scope, data_budget, result: ['status', 'coverage', 'cutoff', 'revision', 'provenance'] },
});

export const PORTFOLIO_TOOLS = Object.freeze([
  def('list_portfolios', 'List portfolios', 'Books this grant may read, by alias.', { cursor: CURSOR, limit: LIMIT }, [], 'portfolio:read', { units: 1, max_rows: 50 }),
  def('get_portfolio_snapshot', 'Portfolio snapshot', 'Holdings by alias, subtotal, unsupported holdings, per-scope loan health and flow-adjusted result for one revision.',
    { book: BOOK }, ['book'], 'portfolio:read', { units: 2, max_rows: 200 }),
  def('compare_risk_models', 'Compare two computed scenarios', 'Side-by-side of two scenarios already computed on the same revision, with incompatibilities stated.',
    { book: BOOK, scenario_a: SCENARIO, scenario_b: SCENARIO }, ['book', 'scenario_a', 'scenario_b'], 'models:compare', { units: 2, max_rows: 100 }),
  def('get_trade_flows', 'Trade flows', 'Classified flows (economic, internal, contribution) by alias.', { book: BOOK, cursor: CURSOR, limit: LIMIT }, ['book'], 'flows:read', { units: 1, max_rows: 50 }),
  def('compare_source_claims', 'Compare source claims', 'Claims checked against the risk ledger; disagreements are shown, never averaged.', { book: BOOK }, ['book'], 'claims:read', { units: 1, max_rows: 100 }),
  def('get_analysis_receipt', 'Analysis receipt', 'Usage receipt for one analysis run. Payer owner or finance role only; never the analysis text.',
    { run_id: { type: 'string', pattern: '^run_[a-z0-9_]{1,40}$' } }, ['run_id'], 'receipts:read', { units: 1, max_rows: 20 }),
]);
export const PORTFOLIO_TOOL_NAMES = PORTFOLIO_TOOLS.map((t) => t.name);

const typed = (status, extra = {}) => ({ ok: true, body: { status, ...extra } });
const refuse = (code) => ({ ok: false, code });

/** Public projection of one revision: aliases only, no notes, client name or address. */
function projectSnapshot(book, rev, correction) {
  return {
    book: book.id, alias: book.alias, revision: rev.revision, cutoff: rev.cutoff, method: rev.method,
    holdings: rev.holdings.map((h) => ({ id: h.id, alias: h.alias, asset: h.asset, value_usd: h.value_usd, supported: h.supported, ...(h.reason ? { reason: h.reason } : {}) })),
    subtotal_usd: rev.subtotal_usd, unsupported: [...rev.unsupported], coverage: rev.coverage,
    loans: { breached: rev.loans.breached, cross_scope_health_factor: 'suppressed', coverage: rev.loans.coverage,
      scopes: rev.loans.scopes.map((s) => ({ scope: s.scope, state: s.state, health_factor: s.health_factor, deficit_usd: s.deficit_usd, buffer_usd: s.buffer_usd })) },
    flow: rev.flow, provenance: rev.provenance, correction,
  };
}

/**
 * deps: { pstore, dataQuota: { consume({ grant_id, units }) → {ok, remaining?, retry_after_s?} }, cursors: Map, now: ms }
 */
export function callPortfolioTool(grant, name, args, deps) {
  const { pstore, now } = deps;
  const tool = PORTFOLIO_TOOLS.find((t) => t.name === name);
  if (grant.purpose !== 'portfolio_review') return refuse('purpose_mismatch');

  // Book-level policy, evaluated now (not at grant time).
  const bookFor = (id) => {
    const b = pstore.books.get(id);
    if (!b || b.tenant !== grant.tenant) return { r: refuse('not_found') };
    if (!grant.books.includes(id)) return { r: refuse('denied_book') };
    if (!b.holders.has(grant.user)) return { r: refuse('access_withdrawn') };
    if (b.client_restricted) return { r: refuse('restricted_client') };
    return { b };
  };
  const revisionFor = (b) => {
    const latest = b.revisions[b.revisions.length - 1];
    if (grant.revision === 'latest') return { rev: latest, correction: { status: 'current' } };
    const pinned = b.revisions.find((r) => r.revision === grant.revision);
    if (!pinned) return { r: refuse('revision_not_found') };
    return { rev: pinned, correction: pinned === latest ? { status: 'current' } : { status: 'superseded', superseded_by: latest.revision, note: 'grant is pinned to this revision' } };
  };
  const meter = () => {
    const q = deps.dataQuota.consume({ grant_id: grant.grant_id, units: tool._meta.data_budget.units });
    return q.ok ? null : typed('data_quota_exhausted', { retry_after_s: q.retry_after_s ?? null, data_budget: tool._meta.data_budget,
      next_step: 'Wait for the data quota window. Nothing was purchased, started or queued.' });
  };
  const envelope = (b, rev, body) => ({ ok: true, body: { status: 'ok', coverage: rev.coverage, cutoff: rev.cutoff, revision: rev.revision, provenance: rev.provenance,
    data_budget: tool._meta.data_budget, ...body } });
  const stale = (rev) => now - Date.parse(rev.cutoff) > pstore.max_age_ms;
  const staleResult = (b, rev) => typed('stale_evidence', { book: b.id, revision: rev.revision, cutoff: rev.cutoff, coverage: rev.coverage, provenance: rev.provenance,
    data_budget: tool._meta.data_budget, next_step: 'Refresh the book in DeFi Scoring. No run was started.' });
  const page = (kind, book, items, args) => {
    let offset = 0;
    if (args.cursor) {
      const c = deps.cursors.get(args.cursor);
      // A cursor belongs to one grant, tool, book and revision; it cannot outlive the grant's access.
      if (!c || c.grant_id !== grant.grant_id || c.kind !== kind || c.book !== book) return { r: refuse('invalid_cursor') };
      offset = c.offset;
    }
    const limit = args.limit ? Number(args.limit) : 20;
    const slice = items.slice(offset, offset + limit);
    let next_cursor = null;
    if (offset + limit < items.length) {
      next_cursor = 'cur_' + hashOf({ g: grant.grant_id, kind, book, o: offset + limit }).slice(7, 23);
      deps.cursors.set(next_cursor, { grant_id: grant.grant_id, kind, book, offset: offset + limit });
    }
    return { slice, next_cursor };
  };

  if (name === 'list_portfolios') {
    const visible = grant.books.map((id) => bookFor(id)).filter((x) => x.b).map(({ b }) => b);
    const p = page('list', '*', visible, args);
    if (p.r) return p.r;
    const q = meter(); if (q) return q;
    return { ok: true, body: { status: 'ok', items: p.slice.map((b) => { const r = b.revisions[b.revisions.length - 1]; return { book: b.id, alias: b.alias, revision: r.revision, cutoff: r.cutoff }; }),
      next_cursor: p.next_cursor, coverage: { books_listed: p.slice.length }, cutoff: null, revision: null, provenance: [], data_budget: tool._meta.data_budget } };
  }
  if (name === 'get_analysis_receipt') {
    const rc = pstore.receipts.get(args.run_id);
    if (!rc) return refuse('not_found');
    const bk = bookFor(rc.book); if (bk.r) return bk.r;
    const role = pstore.payerRoles.get(rc.payer_id)?.get(grant.user);
    if (!['payer_owner', 'finance'].includes(role)) return refuse('not_payer');
    const q = meter(); if (q) return q;
    return { ok: true, body: { status: 'ok', run_id: rc.run_id, book: rc.book, price_version: rc.price_version, lines: rc.lines.map((l) => ({ ...l })), total: rc.total,
      coverage: null, cutoff: null, revision: null, provenance: [{ id: 'usage_ledger', class: 'ledger' }], data_budget: tool._meta.data_budget } };
  }

  const bk = bookFor(args.book); if (bk.r) return bk.r;
  const b = bk.b;
  const rv = revisionFor(b); if (rv.r) return rv.r;
  const { rev, correction } = rv;
  if (stale(rev)) return staleResult(b, rev);

  if (name === 'get_portfolio_snapshot') {
    const q = meter(); if (q) return q;
    return envelope(b, rev, projectSnapshot(b, rev, correction));
  }
  if (name === 'compare_risk_models') {
    const A = b.scenarios.get(args.scenario_a), B = b.scenarios.get(args.scenario_b);
    if (!A || !B) return refuse('scenario_not_computed');   // never computed on demand
    const incompat = [];
    if (A.revision !== B.revision) incompat.push('revision differs');
    if (A.cutoff !== B.cutoff) incompat.push('cutoff differs');
    if (A.method.id !== B.method.id || A.method.version !== B.method.version) incompat.push('method version differs');
    if (A.revision !== rev.revision || B.revision !== rev.revision) incompat.push('not computed on the granted revision');
    const q = meter(); if (q) return q;
    const side = (s) => ({ id: s.id, method: s.method, revision: s.revision, cutoff: s.cutoff, shock: s.shock ?? null,
      scopes: s.result.scopes.map((x) => ({ scope: x.scope, state: x.state, health_factor: x.health_factor })) });
    const differences = incompat.length ? [] : A.result.scopes.map((x) => {
      const y = B.result.scopes.find((z) => z.scope === x.scope);
      return { scope: x.scope, a: x.health_factor, b: y?.health_factor ?? null, state_a: x.state, state_b: y?.state ?? null };
    });
    return envelope(b, rev, { book: b.id, a: side(A), b: side(B), differences, incompatibilities: incompat });
  }
  if (name === 'get_trade_flows') {
    const p = page('flows', b.id, b.flows, args);
    if (p.r) return p.r;
    const q = meter(); if (q) return q;
    return envelope(b, rev, { book: b.id, items: p.slice.map((f) => ({ id: f.id, alias: f.alias, class: f.class, asset: f.asset, amount: f.amount, tx_ref: f.tx_ref })), next_cursor: p.next_cursor });
  }
  if (name === 'compare_source_claims') {
    const q = meter(); if (q) return q;
    return envelope(b, rev, { book: b.id, claims: b.claims.map((c) => ({ claim_id: c.claim_id, statement: c.statement, class: c.class, disagreement: !!c.disagreement,
      sources: c.sources.map((s) => ({ origin: s.origin, value: s.value })) })) });
  }
  return refuse('unknown_tool');
}

export function portfolioText(name, b) {
  if (b.status !== 'ok') return `${name}: ${b.status}. ${b.next_step ?? ''}`.trim();
  if (name === 'get_portfolio_snapshot') {
    const breached = b.loans.scopes.filter((s) => s.state === 'breached').map((s) => `${s.scope} HF ${s.health_factor} (deficit ${s.deficit_usd})`);
    return `Book ${b.alias} revision ${b.revision}, cutoff ${b.cutoff}: supported subtotal ${b.subtotal_usd} USD; unsupported ${b.unsupported.join(', ') || 'none'}; breached ${breached.join('; ') || 'none'}; flow-adjusted P&L ${b.flow.pnl_usd}. No cross-scope health factor is given.`;
  }
  if (name === 'compare_risk_models') return b.incompatibilities.length ? `Not comparable: ${b.incompatibilities.join('; ')}.` : b.differences.map((d) => `${d.scope}: ${d.a} → ${d.b}`).join('; ');
  if (name === 'compare_source_claims') return b.claims.map((c) => `${c.claim_id} ${c.class}${c.disagreement ? ' (sources disagree: ' + c.sources.map((s) => `${s.origin}=${s.value}`).join(', ') + ')' : ''}`).join('; ');
  if (name === 'get_analysis_receipt') return `Receipt ${b.run_id}: ${b.lines.length} line(s), total ${b.total} USD (price book ${b.price_version}).`;
  return `${name}: ${b.items?.length ?? 0} item(s)${b.next_cursor ? ', more available' : ''}.`;
}
