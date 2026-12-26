// Shared MCP fixture environment for #868/#869: one server, one grant store, synthetic data.
import { createMcpServer } from "../../../worker/mcp/server.js";
import * as G from "../../../worker/lib/mcp-grants.js";
import { buildStore, quotaCounter } from "../distribution/store.mjs";
import { buildPortfolioStore, T0 } from "./book.mjs";

export function mcpEnv() {
  const env = { clock: T0, seq: 0 };
  env.random = (n) => (++env.seq).toString(16).padStart(n * 2, "0").slice(-n * 2);
  env.pstore = buildPortfolioStore();
  env.gs = G.emptyGrantStore();
  env.tenants = new Map([["ten_fixture_a", { id: "ten_fixture_a", strict: false }], ["ten_strict", { id: "ten_strict", strict: true }]]);
  env.dataQuota = { used: new Map(), consume({ grant_id, units }) { this.used.set(grant_id, (this.used.get(grant_id) || 0) + units); return { ok: true }; } };
  const ratingFixture = buildStore({ checkedAt: env.clock });
  env.ratingStore = ratingFixture.store;
  /** The source was checked just now. Call it after moving the clock, unless an outage is meant. */
  env.confirm = () => { env.ratingStore.publication.checked_at = env.clock; };
  env.ratingQuota = quotaCounter({ limit: 1000 });
  env.ratingSubject = ratingFixture.S.asset;
  env.server = createMcpServer({ resource: "https://mcp.invalid/mcp", authorizationServers: ["https://auth.invalid"], allowedOrigins: [],
    store: ratingFixture.store, grants: env.gs, tenants: env.tenants, quota: env.ratingQuota, now: () => env.clock, mayRead: ({ tenant, user, book }) => (book === null ? env.pstore.accountKinds.get(tenant)?.has(user) === true : env.pstore.books.get(book)?.holders.has(user) === true), portfolio: { pstore: env.pstore, dataQuota: env.dataQuota } });
  env.grant = ({ host, books = ["book_north"], scopes = ["portfolio:read", "models:compare", "flows:read", "claims:read"], tenant = "ten_fixture_a", ttl = 30 * 86_400_000 } = {}) => {
    const p = G.proposeGrant(env.gs, { tenant: env.tenants.get(tenant), user: "usr_a", host, books, scopes, expires_at: env.clock + ttl, now: env.clock, random: env.random,
      ownedBooks: ["book_north", "book_south", "book_stale"], purpose: "portfolio_review",
      book_revisions: Object.fromEntries(books.map((id) => [id, env.pstore.books.get(id)?.revisions.at(-1)?.revision])) });
    if (!p.ok) return p;
    return { ...G.confirmGrant(env.gs, p.proposal_id, { user: "usr_a", now: env.clock, random: env.random }), preview: p.preview };
  };
  env.revoke = (grant_id) => G.revokeGrant(env.gs, grant_id, { user: "usr_a", now: env.clock });
  return env;
}
