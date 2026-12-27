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
import { portfolioRevision } from '../lib/mcp-grants.js';
import { incompatibilities } from '../lib/model-compare.js';
import { decide } from '../lib/plan-rights.js';

const BOOK = { type: 'string', pattern: '^book_[a-z0-9_]{1,40}$' };
const CURSOR = { type: 'string', pattern: '^cur_[0-9a-f]{16}$' };
const LIMIT = { type: 'string', pattern: '^([1-9]|[1-4][0-9]|50)$', description: '1–50, default 20' };
const SCENARIO = { type: 'string', pattern: '^[a-z0-9_\\-]{1,40}$' };
const DATA_STATUSES = ['ok', 'data_quota_exhausted', 'data_quota_unavailable'];
const EVIDENCE_STATUSES = ['stale_evidence', 'evidence_unavailable', 'result_exceeds_budget'];

const def = (name, title, description, properties, required, scope, data_budget) => ({
  name, title, description: description + ' Read-only; returns previously computed DeFi Scoring results; uses data quota only, never inference.',
  inputSchema: { type: 'object', additionalProperties: false, required, properties },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  _meta: { scope, data_budget, result: ['status', 'coverage', 'cutoff', 'revision', 'provenance'],
    result_statuses: [...DATA_STATUSES, ...(name === 'list_portfolios' ? [] : name === 'get_analysis_receipt' ? ['result_exceeds_budget'] : EVIDENCE_STATUSES)] },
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

const typed = (status, tool, extra = {}) => ({ ok: true, body: {
  status, coverage: null, cutoff: null, revision: null, provenance: [], data_budget: tool._meta.data_budget, ...extra,
} });
const refuse = (code) => ({ ok: false, code });

const label = (s) => typeof s === 'string' && /^(?!0x)[a-z0-9][a-z0-9_.-]{0,79}$/i.test(s) ? s : null;
const decimal = (s) => typeof s === 'string' && /^-?[0-9]{1,40}(\.[0-9]{1,24})?$/.test(s) ? s : null;
const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null;
const cutoffFor = (r) => typeof r.cutoff === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(r.cutoff)
  && Number.isFinite(Date.parse(r.cutoff)) ? r.cutoff : null;
const oneOf = (s, choices) => choices.includes(s) ? s : null;
const publicAlias = (book) => typeof book.mcp_alias === 'string' && /^(?!0x)[a-z0-9][a-z0-9 _-]{0,63}$/i.test(book.mcp_alias) ? book.mcp_alias : null;
const walletAlias = (s) => typeof s === 'string' && /^W[0-9]{1,8}$/.test(s) ? s : null;
const scopeAlias = (s) => typeof s === 'string' && /^(?!0x)[a-z0-9_-]{1,40}\|W[0-9]{1,8}\|[a-z0-9_-]{1,40}$/i.test(s) ? s : null;
const method = (m) => ({ id: label(m?.id), version: label(m?.version) });
const coverage = (c) => ({
  assessed_usd: decimal(c?.assessed_usd),
  holdings_total: count(c?.holdings_total),
  holdings_assessed: count(c?.holdings_assessed),
  state: oneOf(c?.state, ['complete', 'incomplete', 'unknown']),
});
function projectScope(s) {
  return { scope: scopeAlias(s.scope), state: oneOf(s.state, ['breached', 'at_threshold', 'healthy', 'no_debt', 'unknown']),
    health_factor: decimal(s.health_factor) };
}
function projectSnapshot(book, rev, correction) {
  return {
    book: book.id, alias: publicAlias(book), method: method(rev.method),
    holdings: rev.holdings.map((h) => ({
      id: label(h.id), alias: walletAlias(h.alias), asset: label(h.asset), value_usd: decimal(h.value_usd), supported: h.supported === true,
      ...(h.reason ? { reason: oneOf(h.reason, ['chain not supported', 'price unavailable']) ?? 'unavailable' } : {}),
    })),
    subtotal_usd: decimal(rev.subtotal_usd), unsupported: rev.unsupported.map(label),
    loans: { breached: rev.loans.breached.map(scopeAlias), cross_scope_health_factor: 'suppressed',
      coverage: oneOf(rev.loans.coverage, ['complete', 'incomplete']),
      scopes: rev.loans.scopes.map((s) => ({ ...projectScope(s), deficit_usd: decimal(s.deficit_usd), buffer_usd: decimal(s.buffer_usd) })) },
    flow: { pnl_usd: decimal(rev.flow?.pnl_usd), linked_return_pct: decimal(rev.flow?.linked_return_pct) },
    correction,
  };
}

const CURSOR_TTL_MS = 10 * 60_000;
const MAX_CURSORS = 1024;

// Cursor state contains only the page boundary and authorization context. Rows
// always come from the live, authorized revision, including on a page retry.
function page(cursors, binding, items, args, now) {
  const key = hashOf(binding);
  let offset = 0;
  if (args.cursor) {
    const saved = cursors.get(args.cursor);
    if (!saved || saved.key !== key || now >= saved.expires_at) return null;
    offset = saved.offset;
  }
  const end = offset + Number(args.limit || 20);
  const next_cursor = end < items.length ? 'cur_' + hashOf({ key, end }).slice(7, 23) : null;
  return { items: items.slice(offset, end), next_cursor, remember: () => {
    if (!next_cursor) return;
    if (!cursors.has(next_cursor) && cursors.size >= MAX_CURSORS) cursors.delete(cursors.keys().next().value);
    cursors.set(next_cursor, { key, offset: end, expires_at: now + CURSOR_TTL_MS });
  } };
}

export function portfolioQuotaResult(tool, quota) {
  return typed(quota ? 'data_quota_exhausted' : 'data_quota_unavailable', tool, {
    retry_after_s: count(quota?.retry_after_s),
    next_step: quota ? 'Wait for the data quota window. Nothing was purchased, started or queued.' : 'Try again when the data counter is available.',
  });
}

// The transport checks authorization before metering and calls this again
// after the counter returns. Only the authorized reply may save a next cursor.
export function callPortfolioTool(grant, tool, args, { pstore, cursors, now, confirmed = false, mayUse }) {
  const { name, _meta: { scope, data_budget: budget } } = tool;
  if (!grant.scopes.includes(scope)) return refuse('insufficient_scope');
  if (grant.purpose !== 'portfolio_review') return refuse('purpose_mismatch');
  if (!grant.recipient || grant.recipient !== grant.host.id) return refuse('recipient_mismatch');
  if (!grant.books.length || grant.books.some((book) => !portfolioRevision(grant, book))) return refuse('revision_required');
  if (!decide(pstore.accountKindFor(grant.tenant, grant.user), 'mcp_read').allowed) return refuse('read_not_entitled');

  const bookFor = (id) => {
    const b = pstore.books.get(id);
    if (!b || b.tenant !== grant.tenant) return { r: refuse('not_found') };
    if (!grant.books.includes(id)) return { r: refuse('denied_book') };
    if (!b.holders.has(grant.user)) return { r: refuse('access_withdrawn') };
    if (b.client_restricted) return { r: refuse('restricted_client') };
    const purpose = mayUse(id);
    if (!purpose.ok) return { r: purpose };
    const rev = b.revisions.find((r) => r.revision === portfolioRevision(grant, id));
    if (!rev) return { r: refuse('revision_not_found') };
    return { b, rev };
  };
  const stale = (rev) => {
    const cutoff = Date.parse(cutoffFor(rev));
    return !confirmed || !Number.isFinite(cutoff) || cutoff > now || now - cutoff > pstore.max_age_ms;
  };
  const binding = { grant: grant.grant_id, recipient: grant.recipient, tenant: grant.tenant, user: grant.user, name };
  const budgetExceeded = () => typed('result_exceeds_budget', tool);
  const unavailable = () => typed('evidence_unavailable', tool);

  if (name === 'list_portfolios') {
    const found = grant.books.map(bookFor);
    // A policy nobody could ask is an outage, not an empty list.
    const outage = found.find(({ r: no }) => no?.code === 'purpose_unavailable');
    if (outage) return outage.r;
    // Nor is a refusal: when no book is left, say why instead of "you have none".
    const denied = found.every(({ b }) => !b) && found.find(({ r: no }) => no.code === 'purpose_denied');
    if (denied) return denied.r;
    const visible = found.flatMap(({ b, rev }) => b ? [{
      book: b.id, alias: publicAlias(b), revision: rev.revision, cutoff: cutoffFor(rev),
      status: stale(rev) ? 'stale_evidence' : 'ok',
    }] : []);
    const p = page(cursors, { ...binding, visible }, visible, args, now);
    if (!p) return refuse('invalid_cursor');
    return { ...typed('ok', tool, { items: p.items, next_cursor: p.next_cursor, coverage: { books_listed: p.items.length } }), remember: p.remember };
  }
  if (name === 'get_analysis_receipt') {
    const rc = pstore.receipts.get(args.run_id);
    if (!rc || rc.tenant !== grant.tenant) return refuse('not_found');
    const { b, rev, r } = bookFor(rc.book);
    if (r) return r;
    if (!['payer_owner', 'finance'].includes(pstore.payerRoles.get(rc.payer_id)?.get(grant.user))) return refuse('not_payer');
    if (rc.revision !== rev.revision || !cutoffFor(rev) || rc.cutoff !== rev.cutoff) return refuse('not_found');
    if (rc.lines.length > budget.max_rows) return budgetExceeded();
    return typed('ok', tool, { run_id: args.run_id, book: b.id, price_version: label(rc.price_version), total: decimal(rc.total),
      lines: rc.lines.map((l) => ({ task: label(l.task), model: label(l.model), amount: decimal(l.amount) })),
      cutoff: rev.cutoff, revision: rev.revision, provenance: [{ id: 'usage_ledger', class: 'ledger' }] });
  }

  const { b, rev, r } = bookFor(args.book);
  if (r) return r;
  const canShare = (id) => label(id) !== null && pstore.canShareSource({ tenant: grant.tenant, book: b.id,
    revision: rev.revision, recipient: grant.recipient, source: id }) === true;
  const metadata = { book: b.id, revision: rev.revision, cutoff: cutoffFor(rev) };
  if (stale(rev)) return typed('stale_evidence', tool, { ...metadata, next_step: confirmed ? 'Refresh the book in DeFi Scoring. No run was started.' : 'The source could not be confirmed in the last 15 minutes. Try again later. No run was started.' });
  // An aggregate whose contributors are no longer shareable must be regenerated
  // by the producer. Removing a citation alone would still disclose its values.
  if (!Array.isArray(rev.provenance) || !rev.provenance.length) return unavailable();
  if (rev.provenance.length > budget.max_rows) return budgetExceeded();
  if (rev.provenance.some(({ id }) => !canShare(id))) return unavailable();
  const provenance = rev.provenance.map(({ id, class: kind }) => ({ id, class: oneOf(kind, ['chain', 'price', 'ledger', 'report']) }));
  const reply = (body) => typed('ok', tool, { ...metadata, coverage: coverage(rev.coverage), provenance, ...body });

  if (name === 'get_portfolio_snapshot') {
    if (rev.holdings.length + rev.loans.scopes.length > budget.max_rows || rev.unsupported.length > budget.max_rows
        || rev.loans.breached.length > budget.max_rows) return budgetExceeded();
    return reply(projectSnapshot(b, rev, { status: rev === b.revisions.at(-1) ? 'current' : 'superseded' }));
  }
  if (name === 'compare_risk_models') {
    const a = rev.scenarios?.get(args.scenario_a), bModel = rev.scenarios?.get(args.scenario_b);
    if (!a || !bModel || a.revision !== rev.revision || bModel.revision !== rev.revision) return refuse('scenario_not_computed');
    const basis = { ...rev.model_basis, cutoff: rev.cutoff };
    const issues = [...new Set([
      ...incompatibilities(basis, { ...a.basis, cutoff: a.cutoff }),
      ...incompatibilities(basis, { ...bModel.basis, cutoff: bModel.cutoff }),
    ])];
    const aMethod = method(a.method), bMethod = method(bModel.method);
    if (!aMethod.id || !aMethod.version || !bMethod.id || !bMethod.version) issues.push('method version missing');
    else if (aMethod.id !== bMethod.id || aMethod.version !== bMethod.version) issues.push('method version differs');
    if (issues.length) return reply({ a: null, b: null, differences: [], incompatibilities: issues });

    if (a.result.scopes.length * 2 + bModel.result.scopes.length > budget.max_rows) return budgetExceeded();
    const side = (s, id, m) => ({ id, method: m, revision: rev.revision, cutoff: rev.cutoff,
      shock: s.shock ? Object.fromEntries(Object.entries(s.shock).slice(0, 20).filter(([asset, value]) => label(asset) && decimal(value))) : null,
      scopes: s.result.scopes.map(projectScope),
    });
    const left = side(a, args.scenario_a, aMethod), right = side(bModel, args.scenario_b, bMethod);
    if ([...left.scopes, ...right.scopes].some((s) => !s.scope)) return unavailable();
    const byScope = new Map(right.scopes.map((s) => [s.scope, s]));
    if (new Set(left.scopes.map((s) => s.scope)).size !== left.scopes.length || byScope.size !== right.scopes.length
        || byScope.size !== left.scopes.length || left.scopes.some((s) => !byScope.has(s.scope))) {
      return reply({ a: null, b: null, differences: [], incompatibilities: ['loan scopes differ'] });
    }
    const differences = left.scopes.map((x) => {
      const y = byScope.get(x.scope);
      return { scope: x.scope, a: x.health_factor, b: y.health_factor, state_a: x.state, state_b: y.state };
    });
    return reply({ a: left, b: right, differences, incompatibilities: [] });
  }
  if (name === 'get_trade_flows') {
    if (!Array.isArray(rev.flows)) return unavailable();
    const p = page(cursors, { ...binding, book: b.id, revision: rev.revision, cutoff: rev.cutoff }, rev.flows, args, now);
    if (!p) return refuse('invalid_cursor');
    return { ...reply({ items: p.items.map((f) => ({ id: label(f.id), alias: walletAlias(f.alias),
      class: oneOf(f.class, ['economic', 'internal', 'contribution', 'withdrawal', 'unresolved']),
      asset: label(f.asset), amount: decimal(f.amount),
      tx_ref: typeof f.tx_ref === 'string' && /^tx_ref_[a-z0-9_]{1,40}$/.test(f.tx_ref) ? f.tx_ref : null,
    })), next_cursor: p.next_cursor }), remember: p.remember };
  }
  if (name === 'compare_source_claims') {
    if (!Array.isArray(rev.claims)) return unavailable();
    if (rev.claims.length > budget.max_rows || rev.claims.reduce((n, c) => n + c.sources.length, rev.claims.length) > budget.max_rows) return budgetExceeded();
    const claims = rev.claims.flatMap((c) => {
      // This is a projection of the producer's origin-aware finding. Omit the
      // whole finding if an underlying source is withheld, including its class.
      if (c.sources.some((s) => !canShare(s.origin))) return [];
      return [{ claim_id: label(c.claim_id), subject: scopeAlias(c.mcp_subject) ?? label(c.mcp_subject),
        measure: oneOf(c.measure, ['loan_health_factor', 'price_usd', 'holding_value_usd']), class: oneOf(c.class, ['supported', 'contested', 'unsupported']),
        disagreement: c.disagreement === true, sources: c.sources.map((s) => ({ origin: s.origin, value: decimal(s.value) })) }];
    });
    return reply({ claims, claims_coverage: claims.length < rev.claims.length ? 'partial' : 'complete' });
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
