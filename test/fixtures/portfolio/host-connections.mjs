// Browser-compatible #868 rehearsal. All Request objects go to the in-memory
// MCP Worker. This authorization-code exchange is a fixture, not an OAuth AS.
import { mcpEnv } from "./mcp-env.mjs";
import * as Grants from "../../../worker/lib/mcp-grants.js";
import { setupCard } from "../../../worker/lib/mcp-hosts.js";
import { CLIENT_PROTOCOL } from "../../../scripts/mcp-test-client.mjs";
import { discoverDesktopResource, openDesktopSession } from "../../../scripts/mcp-desktop-integration.mjs";

export const HOSTS = Object.freeze({
  chatgpt: { id: "host_chatgpt", name: "ChatGPT", external: true },
  claude: { id: "host_claude", name: "Claude", external: true },
});
export const PORTFOLIO = Object.freeze(["portfolio:read", "models:compare", "claims:read"]);
const BOOK = "book_north";
const DAY = 86_400_000;
const RESOURCE = "https://mcp.invalid/mcp";
const AUTHORITY = "https://auth.invalid";

async function pkce(verifier) {
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(sha))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function hostConnections({ platform = "web", scenario = "owner", env = mcpEnv(), hosts = HOSTS,
  transport = (request) => env.server.fetch(request), protocolVersion = CLIENT_PROTOCOL } = {}) {
  const tenant = env.tenants.get("ten_fixture_a");
  tenant.strict = scenario === "strict" || scenario === "strict_no_export";
  if (scenario === "restricted") env.pstore.accountKinds.get(tenant.id).set("usr_a", "restricted");
  const book = env.pstore.books.get(BOOK);
  const revision = book.revisions.at(-1).revision;
  if (scenario === "stale") env.clock += 8 * DAY;
  env.confirm();   // so "stale" is the age of the book, not an outage
  let interruptNext = scenario === "interrupted";
  const pending = new Map(), codes = new Map(), sessions = new Map(), activity = [];

  function requestOptions(id, selection) {
    const privateBook = selection === "portfolio" && scenario !== "restricted";
    return {
      host: id, platform, tenant, workspaceAllowed: !(id === "claude" && scenario === "workspace"),
      books: privateBook ? [BOOK] : [], scopes: privateBook
        ? (id === "reference_client" ? ["portfolio:read", "models:compare", "flows:read"] : PORTFOLIO) : ["rating:read"],
      purpose: privateBook ? "portfolio_review" : "ratings_lookup", revision: privateBook ? revision : "latest",
      expires_at: env.clock + 30 * DAY,
    };
  }

  const card = (id, selection) => setupCard(requestOptions(id, selection));

  function cancel(id) {
    const attempt = pending.get(id);
    if (!attempt) return;
    pending.delete(id);
    Grants.cancelProposal(env.gs, attempt.proposal, { user: "usr_a" });
  }

  async function begin(id, selection) {
    const host = hosts[id];
    if (!host || sessions.get(id)?.active || (selection === "portfolio" && scenario === "restricted")) return { ok: false, code: "denied" };
    cancel(id);
    const options = requestOptions(id, selection);
    if (!card(id, selection).enable) return { ok: false, code: "denied" };
    const discovery = await discoverDesktopResource({ endpoint: RESOURCE, authorizationServer: AUTHORITY, scopes: options.scopes, fetch: transport });
    if (!discovery.ok) return { ok: false, code: discovery.outcome };
    const proposal = Grants.proposeGrant(env.gs, {
      ...options, host, user: "usr_a", now: env.clock, random: env.random, ownedBooks: [BOOK],
    });
    if (!proposal.ok) return proposal;
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const state = crypto.randomUUID();
    pending.set(id, { discovery, proposal: proposal.proposal_id, preview: proposal.preview, verifier, state, challenge: await pkce(verifier) });
    return { ok: true, preview: proposal.preview };
  }

  async function exchange(id, { code, state, verifier }) {
    const authorized = codes.get(code);
    codes.delete(code);
    if (!authorized || authorized.state !== state || authorized.host !== id || authorized.challenge !== await pkce(verifier)) {
      return { ok: false, code: "authorization_interrupted" };
    }
    return Grants.confirmGrant(env.gs, authorized.proposal, { user: "usr_a", now: env.clock, random: env.random });
  }

  async function approve(id) {
    const attempt = pending.get(id);
    if (!attempt) return { ok: false, code: "authorization_interrupted" };
    pending.delete(id);
    const code = crypto.randomUUID();
    codes.set(code, { proposal: attempt.proposal, state: attempt.state, challenge: attempt.challenge, host: id });
    if (interruptNext) {
      interruptNext = false;
      env.clock += Grants.PROPOSAL_TTL_MS;
    }
    const grant = await exchange(id, { code, state: attempt.state, verifier: attempt.verifier });
    if (!grant.ok) return grant;
    const { client, ...connection } = await openDesktopSession({
      discovery: attempt.discovery, fetch: transport, protocolVersion,
      acquireToken: async ({ renew }) => renew ? null : grant.token_for_oauth_layer,
    });
    if (!connection.ok) {
      env.revoke(grant.grant_id);
      return { ok: false, code: connection.outcome };
    }
    const bookId = attempt.preview.books[0] ?? null;
    sessions.set(id, { grantId: grant.grant_id, active: true, client, connection, book: bookId,
      revision: bookId ? attempt.preview.revision : null, expiry: attempt.preview.expires_at });
    return { ok: true };
  }

  function disconnect(id) {
    const session = sessions.get(id);
    if (!session?.active) return;
    env.revoke(session.grantId);
    session.active = false;
  }

  function inspect(id) {
    const s = sessions.get(id);
    if (!s) return null;
    return {
      active: s.active, protocol: s.connection.protocol, tools: [...s.connection.tools],
      book: s.book, revision: s.revision, expires_at: s.expiry,
      data_units: (env.dataQuota.used.get(s.grantId) ?? 0) + (env.ratingQuota.used.get(s.grantId) ?? 0),
      hosted_tokens: 0, grant_id: s.grantId,
    };
  }

  async function read(id, tool, args) {
    const s = sessions.get(id);
    if (!s) return { ok: false, outcome: "denied" };
    const before = env.gs.log.length;
    const result = await s.client.call(tool, args);
    const entry = env.gs.log.slice(before).find((item) => item.grant_id === s.grantId && item.tool === tool);
    activity.push({
      host: id, recipient: hosts[id].name, grant_id: s.grantId, book: s.book, revision: s.revision, tool,
      at: entry?.at ?? new Date(env.clock).toISOString(), fields: entry?.fields ?? 0,
      outcome: result.ok ? (result.data.status ?? "ok") : result.outcome,
    });
    return result;
  }

  async function ask(id) {
    const session = sessions.get(id);
    if (!session?.book) return { rating: await read(id, "get_rating", { kind: "asset", subject: env.ratingSubject }) };
    const model = await read(id, "compare_risk_models", { book: session.book, scenario_a: "base", scenario_b: "ethx_-15" });
    if (!model.ok || model.data.status !== "ok") return { model };
    return { model, claims: await read(id, "compare_source_claims", { book: session.book }) };
  }

  const denyBook = (id) => read(id, "get_portfolio_snapshot", { book: "book_south" });
  return { card, begin, cancel, approve, inspect, disconnect, ask, read, denyBook,
    receipts: (id) => (id ? activity.filter((row) => row.host === id) : activity).toReversed() };
}
