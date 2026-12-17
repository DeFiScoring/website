// worker/lib/mcp-grants.js — per-book, revocable consent for MCP hosts (#800).
// Recovered from S15's branch claude/eloquent-lamport-b2r2wt (S10).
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

// Exactly the fields each tool can return. test/mcp-server.mjs checks that
// real responses never carry a key outside this list.
export const OUTGOING_FIELDS = Object.freeze({
  // Ratings tools return the /api/v2 bodies of #797 (PR #898) unchanged.
  get_rating: ['schema', 'subject.id', 'subject.kind', 'revision', 'status', 'superseded_by', 'historical', 'rating.value', 'rating.scale.min',
    'rating.scale.max', 'rating.scale.places', 'rating.direction', 'assessed_denominator.assessed', 'assessed_denominator.total',
    'components[].id', 'components[].value', 'components[].status', 'components[].reason', 'reasons[]', 'timing.observed_at', 'timing.published_at',
    'timing.block', 'timing.deployment', 'timing.served_at', 'method.id', 'method.version', 'source', 'digest', 'evidence[]'],
  get_evidence: ['schema', 'id', 'digest', 'observed_at', 'block', 'final', 'source', 'method.id', 'method.version'],
  stress_position: ['schema', 'book_id', 'report_revision', 'cutoff', 'currency', 'assumptions[]', 'scenarios[].id', 'scenarios[].shock',
    'scenarios[].markets[].market', 'scenarios[].markets[].status', 'scenarios[].markets[].health_factor', 'scenarios[].markets[].buffer',
    'scenarios[].markets[].at_or_below_threshold', 'scenarios[].markets[].reason', 'scenarios[].excluded[].id', 'scenarios[].excluded[].reason', 'served_at'],
  get_report_status: ['report_id', 'status', 'version'],
  list_portfolios: ['status', 'items[].book', 'items[].alias', 'items[].revision', 'items[].cutoff', 'next_cursor', 'coverage', 'cutoff', 'revision', 'provenance', 'data_budget'],
  get_portfolio_snapshot: ['status', 'book', 'alias', 'revision', 'cutoff', 'holdings[].id', 'holdings[].alias', 'holdings[].asset', 'holdings[].value_usd',
    'holdings[].supported', 'holdings[].reason', 'subtotal_usd', 'unsupported', 'coverage', 'loans', 'flow', 'method', 'provenance', 'correction', 'data_budget'],
  compare_risk_models: ['status', 'book', 'a', 'b', 'differences', 'incompatibilities', 'coverage', 'cutoff', 'revision', 'provenance', 'data_budget'],
  get_trade_flows: ['status', 'book', 'items[].id', 'items[].alias', 'items[].class', 'items[].asset', 'items[].amount', 'items[].tx_ref', 'next_cursor',
    'coverage', 'cutoff', 'revision', 'provenance', 'data_budget'],
  compare_source_claims: ['status', 'book', 'claims[].claim_id', 'claims[].statement', 'claims[].class', 'claims[].disagreement', 'claims[].sources',
    'coverage', 'cutoff', 'revision', 'provenance', 'data_budget'],
  get_analysis_receipt: ['status', 'run_id', 'book', 'price_version', 'lines', 'total', 'coverage', 'cutoff', 'revision', 'provenance', 'data_budget'],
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

export function emptyGrantStore() { return { proposals: new Map(), grants: new Map(), byToken: new Map(), log: [], revocations: [] }; }

/** What the user sees before saying yes. */
export function preview({ host, books, scopes, expires_at, purpose = 'ratings_lookup', revision = 'latest' }) {
  const tools = Object.entries(TOOL_SCOPE).filter(([, s]) => scopes.includes(s)).map(([t]) => t);
  return {
    host: { id: host.id, name: host.name, external: host.external !== false },
    books: books.length ? [...books] : [],
    mode: books.length ? 'selected_books' : 'public_only',
    tools,
    outgoing_fields: Object.fromEntries(tools.map((t) => [t, OUTGOING_FIELDS[t]])),
    never_shared: [...NEVER_SHARED],
    purpose, revision,
    recipient: host.id,
    hosted_inference_tokens: 0,
    expires_at: new Date(expires_at).toISOString(),
  };
}

export function proposeGrant(gs, { tenant, user, host, books = [], scopes, expires_at, now, random, ownedBooks, purpose = 'ratings_lookup', revision = 'latest' }) {
  if (!tenant || !user || !host?.id) return fail('invalid_grant');
  if (tenant.strict && host.external !== false) return fail('strict_tenant_blocks_external_host');
  if (!Array.isArray(scopes) || !scopes.length || !scopes.every((s) => s in ALL_SCOPES)) return fail('invalid_scope');
  if (!PURPOSES.includes(purpose)) return fail('invalid_purpose');
  // Portfolio scopes need the portfolio purpose and at least one named book.
  if (scopes.some((s) => s in PORTFOLIO_SCOPES) && (purpose !== 'portfolio_review' || !books.length)) return fail('purpose_requires_book');
  if (typeof revision !== 'string' || !revision) return fail('invalid_revision');
  for (const b of books) if (!ownedBooks.includes(b)) return fail('book_not_permitted', { book: b });
  if (!Number.isFinite(expires_at) || expires_at <= now || expires_at - now > MAX_GRANT_MS) return fail('invalid_expiry');
  const proposal_id = 'gpr_' + random(8);
  gs.proposals.set(proposal_id, { proposal_id, tenant: tenant.id, user, host, books: [...books], scopes: [...scopes], expires_at, created_at: now, purpose, revision });
  return { ok: true, proposal_id, preview: preview({ host, books, scopes, expires_at, purpose, revision }) };
}

export function cancelProposal(gs, proposal_id) { return { ok: true, cancelled: gs.proposals.delete(proposal_id) }; }

/** Confirm consent. Returns the token for the OAuth layer to hand to the host. */
export function confirmGrant(gs, proposal_id, { user, now, random }) {
  const p = gs.proposals.get(proposal_id);
  if (!p) return fail('no_proposal');
  gs.proposals.delete(proposal_id);
  if (p.user !== user) return fail('not_proposal_owner');
  if (now - p.created_at > PROPOSAL_TTL_MS) return fail('proposal_expired');
  const grant_id = 'grt_' + random(8);
  const token = 'mcp_' + random(24);
  const g = { grant_id, tenant: p.tenant, user: p.user, host: p.host, books: p.books, scopes: p.scopes, expires_at: p.expires_at, created_at: now, revoked_at: null,
    purpose: p.purpose ?? 'ratings_lookup', revision: p.revision ?? 'latest', recipient: p.host.id };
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
  return JSON.parse(JSON.stringify({ grants: [...gs.grants.values()], byToken: [...gs.byToken.entries()] }));
}

/**
 * Restore a backup and re-apply the revocation journal, so a grant revoked
 * after the backup stays revoked. Without the journal the restore is refused:
 * an older backup alone would bring revoked hosts back.
 */
export function restoreGrants(snapshot, { revocations } = {}) {
  if (!Array.isArray(revocations)) return fail('revocations_unavailable');
  const gs = emptyGrantStore();
  for (const g of snapshot.grants) gs.grants.set(g.grant_id, { ...g, host: { ...g.host }, books: [...g.books], scopes: [...g.scopes] });
  for (const [h, id] of snapshot.byToken) gs.byToken.set(h, id);
  let reapplied = 0;
  for (const r of revocations) {
    const g = gs.grants.get(r.grant_id);
    if (g && (g.revoked_at == null || g.revoked_at > r.at)) { g.revoked_at = r.at; reapplied++; }
  }
  gs.revocations = revocations.map((r) => ({ ...r }));
  return { ok: true, store: gs, reapplied };
}

/** Bearer token → live grant, or a refusal. `resource` must match the token audience. */
export function grantFor(gs, token, { now, tenants }) {
  if (typeof token !== 'string' || !token.startsWith('mcp_')) return fail('invalid_token');
  const id = gs.byToken.get(tokenHash(token));
  const g = id && gs.grants.get(id);
  if (!g) return fail('invalid_token');
  if (g.revoked_at != null && now >= g.revoked_at) return fail('revoked');
  if (now >= g.expires_at) return fail('expired');
  const t = tenants.get(g.tenant);
  if (!t) return fail('invalid_token');
  if (t.strict && g.host.external !== false) return fail('strict_tenant_blocks_external_host');
  return { ok: true, grant: g };
}

/** Grants shown on the Connections page: no token, no hash. */
export function listGrants(gs, user, now) {
  return [...gs.grants.values()].filter((g) => g.user === user).map((g) => ({
    grant_id: g.grant_id, host: g.host.name, books: [...g.books], mode: g.books.length ? 'selected_books' : 'public_only',
    scopes: [...g.scopes], purpose: g.purpose, revision: g.revision, expires_at: new Date(g.expires_at).toISOString(),
    state: g.revoked_at != null ? 'revoked' : now >= g.expires_at ? 'expired' : 'active',
  }));
}
