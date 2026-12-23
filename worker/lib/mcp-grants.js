// worker/lib/mcp-grants.js — per-book, revocable consent for MCP hosts (#800).
// ----------------------------------------------------------------------------
// A grant lets ONE external host (ChatGPT, Claude, another MCP client) read
// through the MCP Worker on behalf of one user in one tenant.
//
//   public-only by default: books = [] → asset and protocol ratings only
//   opt-in per book, per tool scope, with an expiry (≤ 90 days)
//   proposeGrant → preview of exactly what may leave → confirmGrant | cancel
//   revokeGrant takes effect on the next request
//   strict tenants cannot grant any external host
//
// Only the token's hash is stored. The token is issued to the host by the
// OAuth flow; it is never shown to the user or pasted into a chat.
//
// Storage: the functions take a grant store with Maps (proposals, grants,
// byToken), a log array and an append-only revocation journal. Tests use
// emptyGrantStore(). The journal is kept apart from the grant backup
// (snapshotGrants), so a restore from an older backup re-applies every later
// revocation (restoreGrants) and refuses to run without the journal. Durable
// storage for both needs a persisted store (D1), which waits on a migration
// slot (S12 #800 gap 28; requested on #200).
// ----------------------------------------------------------------------------

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

export const MCP_SCOPES = Object.freeze({
  'rating:read': 'ratings:read',
  'evidence:read': 'evidence:read',
  'stress:run': 'stress:run',
  'report:status': 'reports:status',
});
// Portfolio reads (#867). Separate scopes so a ratings-only grant gains nothing.
export const PORTFOLIO_SCOPES = Object.freeze({
  'portfolio:read': 'portfolio:read',
  'models:compare': 'models:compare',
  'flows:read': 'flows:read',
  'claims:read': 'claims:read',
  'receipts:read': 'receipts:read',
});
export const ALL_SCOPES = Object.freeze({ ...MCP_SCOPES, ...PORTFOLIO_SCOPES });
export const PURPOSES = Object.freeze(['ratings_lookup', 'portfolio_review']);
export const MAX_GRANT_MS = 90 * 24 * 3600_000;
export const PROPOSAL_TTL_MS = 10 * 60_000;
// Activity history is kept for 90 days, then deleted (owner decision S06-4, matching the longest grant).
export const ACTIVITY_RETENTION_MS = 90 * 24 * 3600_000;
const RESULT_FIELDS = ['status', 'coverage', 'cutoff', 'revision', 'provenance[].id', 'provenance[].class', 'data_budget', 'retry_after_s', 'next_step'];

// Exactly the fields each tool can return. test/mcp-server.mjs checks that
// real responses never carry a key outside this list.
export const OUTGOING_FIELDS = Object.freeze({
  get_rating: ['api_version', 'kind', 'subject (opaque id)', 'status', 'rating.value', 'rating.value_reason', 'rating.scale', 'rating.direction',
    'components[].name', 'components[].value', 'components[].reason', 'assessed_denominator', 'reason_codes', 'timing', 'revision', 'method',
    'source[].id', 'source[].class', 'source_reason', 'evidence.id', 'evidence.digest', 'digest'],
  get_evidence: ['api_version', 'id', 'subject (opaque id)', 'revision', 'block', 'deployment', 'captured_at', 'final', 'method',
    'inputs[].name', 'inputs[].value', 'inputs[].reason', 'inputs[].unit', 'exclusions', 'digest'],
  stress_position: ['api_version', 'position (opaque id)', 'shock', 'health_factor', 'baseline', 'inputs.collateral_usd', 'inputs.debt_usd',
    'inputs.liquidation_threshold', 'excluded', 'assumptions', 'revision', 'timing', 'method', 'evidence', 'parity', 'digest'],
  get_report_status: ['report_id', 'status', 'version'],
  list_portfolios: [...RESULT_FIELDS, 'items[].book', 'items[].alias', 'items[].revision', 'items[].cutoff', 'items[].status', 'next_cursor'],
  get_portfolio_snapshot: [...RESULT_FIELDS, 'book', 'alias', 'holdings[].id', 'holdings[].alias', 'holdings[].asset', 'holdings[].value_usd',
    'holdings[].supported', 'holdings[].reason', 'subtotal_usd', 'unsupported', 'loans.breached', 'loans.cross_scope_health_factor', 'loans.coverage',
    'loans.scopes[].scope', 'loans.scopes[].state', 'loans.scopes[].health_factor', 'loans.scopes[].deficit_usd', 'loans.scopes[].buffer_usd',
    'flow.pnl_usd', 'flow.linked_return_pct', 'method.id', 'method.version', 'correction.status'],
  compare_risk_models: [...RESULT_FIELDS, 'book', ...['a', 'b'].flatMap((side) => ['id', 'method.id', 'method.version', 'revision', 'cutoff',
    'shock (by asset)', 'scopes[].scope', 'scopes[].state', 'scopes[].health_factor'].map((field) => `${side}.${field}`)),
    'differences[].scope', 'differences[].a', 'differences[].b', 'differences[].state_a', 'differences[].state_b', 'incompatibilities'],
  get_trade_flows: [...RESULT_FIELDS, 'book', 'items[].id', 'items[].alias', 'items[].class', 'items[].asset', 'items[].amount', 'items[].tx_ref', 'next_cursor'],
  compare_source_claims: [...RESULT_FIELDS, 'book', 'claims_coverage', 'claims[].claim_id', 'claims[].subject', 'claims[].measure', 'claims[].class', 'claims[].disagreement',
    'claims[].sources[].origin', 'claims[].sources[].value'],
  get_analysis_receipt: [...RESULT_FIELDS, 'run_id', 'book', 'price_version', 'lines[].task', 'lines[].model', 'lines[].amount', 'total'],
});
export const TOOL_SCOPE = Object.freeze({
  get_rating: 'rating:read', get_evidence: 'evidence:read', stress_position: 'stress:run', get_report_status: 'report:status',
  list_portfolios: 'portfolio:read', get_portfolio_snapshot: 'portfolio:read', compare_risk_models: 'models:compare',
  get_trade_flows: 'flows:read', compare_source_claims: 'claims:read', get_analysis_receipt: 'receipts:read',
});
export const NEVER_SHARED = Object.freeze(['wallet address', 'email or account identity', 'private notes', 'client name', 'report files or exports',
  'other books', 'API keys', 'payment details', 'analysis text in receipts']);

const fail = (code, extra = {}) => ({ ok: false, code, ...extra });
export const tokenHash = (t) => bytesToHex(sha256(utf8ToBytes(t)));

/**
 * One grant store serves one MCP resource: createMcpServer binds it (bindResource),
 * so a token issued for one resource is never accepted by another.
 */
export function emptyGrantStore() { return { resource: null, proposals: new Map(), grants: new Map(), byToken: new Map(), log: [], revocations: [] }; }

export function bindResource(gs, resource) {
  if (gs.resource != null && gs.resource !== resource) throw new TypeError('this grant store belongs to another MCP resource');
  gs.resource = resource;
}

/** What the user sees before saying yes. */
export function preview({ host, books, scopes, expires_at, purpose = 'ratings_lookup', revision = 'latest', book_revisions }) {
  const tools = Object.entries(TOOL_SCOPE).filter(([, s]) => scopes.includes(s)).map(([t]) => t);
  return {
    host: { id: host.id, name: host.name, external: host.external !== false },
    books: books.length ? [...books] : [],
    mode: books.length ? 'selected_books' : 'public_only',
    tools,
    outgoing_fields: Object.fromEntries(tools.map((t) => [t, [...OUTGOING_FIELDS[t]]])),
    never_shared: [...NEVER_SHARED],
    purpose, revision: book_revisions ? null : revision,
    ...(book_revisions ? { book_revisions: { ...book_revisions } } : {}),
    recipient: host.id,
    hosted_inference_tokens: 0,
    expires_at: new Date(expires_at).toISOString(),
  };
}

const isPinned = (revision) => typeof revision === 'string' && revision !== 'latest' && /^[a-zA-Z0-9_-]{1,80}$/.test(revision);

export function portfolioRevision(grant, book) {
  const revision = grant.book_revisions ? Object.hasOwn(grant.book_revisions, book) && grant.book_revisions[book] : grant.revision;
  return isPinned(revision) ? revision : null;
}

export function validPortfolioPins(books, revision, bookRevisions) {
  if (!books.length) return false;
  if (bookRevisions === undefined) return books.length === 1 && isPinned(revision);
  return revision === 'latest' && bookRevisions && typeof bookRevisions === 'object' && !Array.isArray(bookRevisions)
    && Object.keys(bookRevisions).length === books.length && new Set(books).size === books.length
    && books.every((book) => portfolioRevision({ book_revisions: bookRevisions }, book));
}

export function proposeGrant(gs, { tenant, user, host, books = [], scopes, expires_at, now, random, ownedBooks, purpose = 'ratings_lookup', revision = 'latest', book_revisions }) {
  if (!tenant || !user || !host?.id || !Array.isArray(books)) return fail('invalid_grant');
  if (tenant.strict && host.external !== false) return fail('strict_tenant_blocks_external_host');
  if (!Array.isArray(scopes) || !scopes.length || !scopes.every((s) => Object.hasOwn(ALL_SCOPES, s))) return fail('invalid_scope');
  if (!PURPOSES.includes(purpose)) return fail('invalid_purpose');
  // Portfolio scopes need the portfolio purpose and at least one named book.
  const portfolio = scopes.some((s) => Object.hasOwn(PORTFOLIO_SCOPES, s));
  if (portfolio && (purpose !== 'portfolio_review' || !books.length)) return fail('purpose_requires_book');
  if (typeof revision !== 'string' || !revision) return fail('invalid_revision');
  if (portfolio && !validPortfolioPins(books, revision, book_revisions)) return fail('revision_required');
  for (const b of books) if (!ownedBooks.includes(b)) return fail('book_not_permitted', { book: b });
  if (!Number.isFinite(expires_at) || expires_at <= now || expires_at - now > MAX_GRANT_MS) return fail('invalid_expiry');
  const proposal_id = 'gpr_' + random(8);
  const hostBinding = { id: host.id, name: host.name, external: host.external !== false };
  const proposal = { proposal_id, tenant: tenant.id, user, host: hostBinding, books: [...books], scopes: [...scopes], expires_at, created_at: now, purpose, revision,
    ...(portfolio && book_revisions ? { book_revisions: { ...book_revisions } } : {}) };
  gs.proposals.set(proposal_id, proposal);
  return { ok: true, proposal_id, preview: preview(proposal) };
}

export function cancelProposal(gs, proposal_id, { user } = {}) {
  const proposal = gs.proposals.get(proposal_id);
  if (!proposal || proposal.user !== user) return { ok: true, cancelled: false };
  return { ok: true, cancelled: gs.proposals.delete(proposal_id) };
}

/** Confirm consent. Returns the token for the OAuth layer to hand to the host. */
export function confirmGrant(gs, proposal_id, { user, now, random }) {
  const p = gs.proposals.get(proposal_id);
  if (!p) return fail('no_proposal');
  if (p.user !== user) return fail('not_proposal_owner');
  gs.proposals.delete(proposal_id);
  if (now >= Math.min(p.created_at + PROPOSAL_TTL_MS, p.expires_at)) return fail('proposal_expired');
  const grant_id = 'grt_' + random(8);
  const token = 'mcp_' + random(24);
  const g = { grant_id, tenant: p.tenant, user: p.user, host: p.host, books: p.books, scopes: p.scopes, expires_at: p.expires_at, created_at: now, revoked_at: null,
    purpose: p.purpose ?? 'ratings_lookup', revision: p.revision ?? 'latest', recipient: p.host.id,
    ...(p.book_revisions ? { book_revisions: { ...p.book_revisions } } : {}) };
  gs.grants.set(grant_id, g);
  gs.byToken.set(tokenHash(token), grant_id);
  return { ok: true, grant_id, token_for_oauth_layer: token };
}

export function revokeGrant(gs, grant_id, { user, now }) {
  const g = gs.grants.get(grant_id);
  if (!g || g.user !== user) return fail('not_found');
  if (g.revoked_at == null) { g.revoked_at = now; (gs.revocations ??= []).push({ grant_id, at: now }); }
  return { ok: true };
}

/** Backup of grants and token hashes. Proposals are not kept (they expire in minutes); the revocation journal is kept apart. */
export function snapshotGrants(gs) {
  return JSON.parse(JSON.stringify({ resource: gs.resource ?? null, grants: [...gs.grants.values()], byToken: [...gs.byToken.entries()] }));
}

/**
 * Restore a backup and re-apply the revocation journal, so a grant revoked
 * after the backup stays revoked. Without the journal the restore is refused:
 * an older backup alone would bring revoked hosts back.
 */
export function restoreGrants(snapshot, { revocations } = {}) {
  if (!Array.isArray(revocations)) return fail('revocations_unavailable');
  const gs = emptyGrantStore();
  gs.resource = snapshot.resource ?? null;
  for (const g of snapshot.grants) gs.grants.set(g.grant_id, { ...g, host: { ...g.host }, books: [...g.books], scopes: [...g.scopes],
    ...(g.book_revisions ? { book_revisions: { ...g.book_revisions } } : {}) });
  for (const [h, id] of snapshot.byToken) gs.byToken.set(h, id);
  let reapplied = 0;
  for (const r of revocations) {
    const g = gs.grants.get(r.grant_id);
    if (g && (g.revoked_at == null || g.revoked_at > r.at)) { g.revoked_at = r.at; reapplied++; }
  }
  gs.revocations = revocations.map((r) => ({ ...r }));
  return { ok: true, store: gs, reapplied };
}

/**
 * Bearer token → live grant, or a refusal. A refused grant that the token really
 * belongs to is named in `refused`, for the owner's activity log only.
 */
export function grantFor(gs, token, { now, tenants }) {
  if (typeof token !== 'string' || !token.startsWith('mcp_')) return fail('invalid_token');
  const id = gs.byToken.get(tokenHash(token));
  const g = id && gs.grants.get(id);
  if (!g) return fail('invalid_token');
  if (g.revoked_at != null && now >= g.revoked_at) return fail('revoked', { refused: g });
  if (now >= g.expires_at) return fail('expired', { refused: g });
  const t = tenants.get(g.tenant);
  if (!t) return fail('invalid_token');
  if (t.strict && g.host.external !== false) return fail('strict_tenant_blocks_external_host', { refused: g });
  return { ok: true, grant: g };
}

/**
 * Delete activity entries that are 90 days old or older, in place. Returns how
 * many were removed. recordActivity and listActivity call it, so an expired
 * entry can't be read even if nothing new has been logged. A durable store
 * needs the same rule as a scheduled delete.
 */
export function pruneActivity(gs, now) {
  const cutoff = now - ACTIVITY_RETENTION_MS;
  const before = gs.log.length;
  let w = 0;
  for (const e of gs.log) if (Date.parse(e.at) > cutoff) gs.log[w++] = e;
  gs.log.length = w;
  return before - w;
}

/** Append one activity entry (time, grant, host, tool, outcome, field count, opaque ref) after pruning expired ones. */
export function recordActivity(gs, entry, now) {
  pruneActivity(gs, now);
  gs.log.push({ at: new Date(now).toISOString(), fields: 0, ...entry });
}

/** Activity for one user's grants, newest first, within the retention window. */
export function listActivity(gs, user, now) {
  pruneActivity(gs, now);
  const mine = new Set([...gs.grants.values()].filter((g) => g.user === user).map((g) => g.grant_id));
  return gs.log.filter((e) => mine.has(e.grant_id)).map((e) => ({ ...e })).reverse();
}

/** Grants shown on the Connections page: no token, no hash. */
export function listGrants(gs, user, now) {
  return [...gs.grants.values()].filter((g) => g.user === user).map((g) => ({
    grant_id: g.grant_id, host: g.host.name, books: [...g.books], mode: g.books.length ? 'selected_books' : 'public_only',
    scopes: [...g.scopes], purpose: g.purpose, revision: g.book_revisions ? null : g.revision,
    ...(g.book_revisions ? { book_revisions: { ...g.book_revisions } } : {}), expires_at: new Date(g.expires_at).toISOString(),
    state: g.revoked_at != null ? 'revoked' : now >= g.expires_at ? 'expired' : 'active',
  }));
}
