// worker/lib/mcp-hosts.js — host qualification records and setup cards (#868, #869).
// ----------------------------------------------------------------------------
// A qualification record says what was actually tested for one host profile:
// plan, platform, workspace policy, client revision, protocol revision, OAuth
// profile, where the model runs, and the date. Anything not tested is
// `unverified`. `mock_verified` means only the protocol path against the
// fixture server; no real account was connected. Nothing here claims
// endorsement, directory listing or availability on every plan.
//
// Two separate facts per row (S10):
//   protocol_path — did our fixture server and a mock client complete
//                   connect → list → call → revoke on this protocol revision?
//   host_verified — has a real installation of the host, at a recorded
//                   client version, been connected? (false everywhere today)
// `client_version` names the real host build tested, or 'not tested'.
// ----------------------------------------------------------------------------

import { PORTFOLIO_SCOPES, preview, validPortfolioPins } from './mcp-grants.js';

export const QUAL_STATES = Object.freeze(['mock_verified', 'unverified', 'unsupported']);
export const NOT_TESTED = 'not tested';

// Tested date is the date the fixture path was run. Real accounts: none.
export const HOST_PROFILES = Object.freeze([
  { host: 'chatgpt', name: 'ChatGPT', host_verified: false, client_version: NOT_TESTED, platform: 'web', plan: 'not tested with a real plan', workspace_policy: 'admin may disable custom connectors (not tested)',
    client_revision: 'reference-client/2', protocol: '2025-06-18', oauth: 'authorization code + PKCE, protected-resource metadata', model_location: 'remote (host)',
    state: 'mock_verified', tested_at: '2026-12-22', evidence: 'test/mcp-hosts.mjs' },
  { host: 'chatgpt', name: 'ChatGPT', host_verified: false, client_version: NOT_TESTED, platform: 'mobile', state: 'unverified', reason: 'setup on mobile not tested', handoff: 'desktop_or_web' },
  { host: 'claude', name: 'Claude', host_verified: false, client_version: NOT_TESTED, platform: 'web', plan: 'not tested with a real plan', workspace_policy: 'owner may restrict connectors (not tested)',
    client_revision: 'reference-client/2', protocol: '2025-06-18', oauth: 'authorization code + PKCE, protected-resource metadata', model_location: 'remote (host)',
    state: 'mock_verified', tested_at: '2026-12-22', evidence: 'test/mcp-hosts.mjs' },
  { host: 'claude', name: 'Claude', host_verified: false, client_version: NOT_TESTED, platform: 'desktop', plan: 'not tested with a real plan', client_revision: 'reference-client/2', protocol: '2025-06-18',
    workspace_policy: 'owner may restrict connectors (not tested)', oauth: 'authorization code + PKCE, protected-resource metadata',
    model_location: 'remote (host) — a desktop interface, not local inference', state: 'mock_verified', tested_at: '2026-12-22', evidence: 'test/mcp-hosts.mjs' },
  { host: 'claude', name: 'Claude', host_verified: false, client_version: NOT_TESTED, platform: 'mobile', state: 'unverified', reason: 'setup on mobile not tested', handoff: 'desktop_or_web' },
  // #869: a user-operated desktop agent with a local model.
  { host: 'reference_client', name: 'DeFi Scoring desktop reference client', host_verified: false, client_version: 'repository script, revision 2', platform: 'desktop', client_revision: '2', protocol: '2025-06-18',
    oauth: 'protected-resource discovery, scoped native OAuth callback, authorization code + PKCE in fixture; no manual bearer value',
    transport: 'outbound HTTPS to the Worker; no inbound port', model_location: 'none (protocol only)',
    state: 'mock_verified', tested_at: '2026-12-22', evidence: 'test/mcp-desktop-client.mjs' },
  { host: 'lm_studio', name: 'LM Studio', host_verified: false, client_version: NOT_TESTED, platform: 'desktop', model_location: 'local (user device)', state: 'unverified',
    reason: 'OAuth support and MCP revision not confirmed against a real install; no run recorded' },
]);

export function qualification(host, platform) {
  return HOST_PROFILES.find((p) => p.host === host && p.platform === platform) ?? { host, platform, state: 'unverified', host_verified: false, client_version: NOT_TESTED, reason: 'no record' };
}

/**
 * Data for one setup card. A strict tenant gets no enable path at all.
 * Mobile without a verified record gets a hand-off, not a setup flow.
 */
export function setupCard({ host, platform, tenant, books, scopes, expires_at, purpose = 'portfolio_review', revision = 'latest', book_revisions, workspaceAllowed }) {
  const q = qualification(host, platform);
  const base = { host, platform, qualification: q.state, host_verified: q.host_verified === true, client_version: q.client_version ?? NOT_TESTED, tested_at: q.tested_at ?? null,
    plan: q.plan ?? NOT_TESTED, workspace_policy: q.workspace_policy ?? NOT_TESTED, protocol: q.protocol ?? null,
    client_revision: q.client_revision ?? null, oauth: q.oauth ?? null, model_location: q.model_location ?? null,
    disclaimers: ['Not an endorsement by or listing with the host.', 'Host plan and workspace rules decide availability; not every plan is supported.'],
    hosted_inference_tokens: 0, host_fees: 'The host may charge for its own use; DeFi Scoring does not bill for it.',
    api_key_in_chat: false };
  if (tenant.strict) return { ...base, enable: null, reason: 'Your organization does not allow external assistants.' };
  if (workspaceAllowed === false) return { ...base, enable: null, reason: 'The host workspace has disabled custom connectors.' };
  if (q.state !== 'mock_verified') return { ...base, enable: null, handoff: q.handoff ?? null, reason: q.reason ?? 'not verified' };
  if (scopes.some((s) => Object.hasOwn(PORTFOLIO_SCOPES, s)) && (purpose !== 'portfolio_review' || !validPortfolioPins(books, revision, book_revisions))) {
    return { ...base, enable: null, reason: 'Select a frozen revision for each book.' };
  }
  const pv = preview({ host: { id: `host_${host}`, name: q.name, external: true }, books, scopes, expires_at, purpose, revision, book_revisions });
  return { ...base, enable: { method: 'oauth', fixture_only: !q.host_verified, preview: pv } };
}
