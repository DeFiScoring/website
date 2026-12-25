// The portfolios page's world (#845): invented accounts and wallets on the real
// migrations, answered by the real handlers.
import { fileURLToPath } from "node:url";
import { D1 } from "../d1.mjs";
import { handleV1 } from "../../worker/handlers/v1/index.js";
import { handleWatchedWalletsList, handleWatchedWalletsAdd } from "../../worker/handlers/watched-wallets.js";
import { handleWalletsList } from "../../worker/handlers/wallets.js";
import { signSessionToken } from "../../worker/lib/auth.js";
import { D1MembershipStore } from "../../worker/lib/membership-store-d1.js";
import { D1PortfolioViewStore } from "../../worker/lib/portfolio-view-store-d1.js";
import { syncPlanMembership } from "../../worker/lib/plan-membership-sync.js";

const KEY = "test-session-key", DAY = 86_400_000;
export const W = (h) => "0x" + h.repeat(40).slice(0, 40);
export const acct = (h, chain = 1) => `eip155:${chain}:${W(h)}`;

export function world({ tier = "pro", linked = ["a1", "a2"], watched = ["d1", "d2"] } = {}) {
  const db = new D1(fileURLToPath(new URL("../../migrations", import.meta.url)));
  const sql = (q, ...v) => db.db.prepare(q).run(...v), now = Date.now();
  for (const [u, h] of [["usr_a", "a1"], ["usr_b", "b1"]]) {
    sql("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, W(h));
    sql("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + u.slice(-1), u, W(h), now, now + DAY, now);
    sql("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, ?, 'active', 1, 1)", u, u === "usr_a" ? tier : "pro");
  }
  const link = (h, n, label = null) => sql("INSERT INTO wallet_connections (user_id, wallet_address, label, is_primary, signature, message_hash, connected_at, last_seen_at) VALUES ('usr_a', ?, ?, ?, '', '', ?, 1)", W(h), label, h === "a1" ? 1 : 0, n);
  linked.forEach((h, i) => link(h, i + 1, h === "a2" ? "Cold <b>store</b>" : null));
  sql("INSERT INTO wallet_connections (user_id, wallet_address, is_primary, signature, message_hash, connected_at, last_seen_at) VALUES ('usr_b', ?, 1, '', '', 1, 1)", W("b1"));
  watched.forEach((h, i) => sql("INSERT INTO watched_wallets (id, user_id, wallet, label, created_at) VALUES (?, 'usr_a', ?, ?, ?)", "w" + h, W(h), h === "d1" ? "Treasury" : null, i + 1));
  const env = { HEALTH_DB: db, SESSION_HMAC_KEY: KEY, PORTFOLIO_API_ENABLED: "true" };

  async function api(method, path, body, { sid = "ses_a", ifMatch, off = false } = {}) {
    const req = new Request("https://defiscoring.test" + path, { method, body: body ?? undefined,
      headers: { ...(sid ? { cookie: "ds_session=" + signSessionToken(sid, KEY) } : {}), ...(ifMatch ? { "if-match": ifMatch } : {}) } });
    const p = new URL(req.url).pathname, e = off ? { ...env, PORTFOLIO_API_ENABLED: "" } : env;
    const res = p === "/api/wallets" ? await handleWalletsList(req, e)
      : p === "/api/watched-wallets" ? await (method === "POST" ? handleWatchedWalletsAdd : handleWatchedWalletsList)(req, e) : await handleV1(req, e, {});
    return { status: res.status, body: await res.text() };
  }
  const json = async (...a) => { const r = await api(...a); return { status: r.status, body: JSON.parse(r.body) }; };
  const make = async (name, members = [], sid = "ses_a") => {
    const id = (await json("POST", "/api/v1/portfolios", JSON.stringify({ name }), { sid })).body.portfolio.portfolio_id;
    for (const [i, [h, source, chain = 1]] of members.entries()) {
      const r = await json("POST", `/api/v1/portfolios/${id}/members`, JSON.stringify({ op: "join", chain, address: W(h), source }), { sid, ifMatch: `"${i}"` });
      if (r.status !== 200) throw new Error(JSON.stringify(r));
    }
    return id;
  };
  const membership = new D1MembershipStore(db), views = new D1PortfolioViewStore(db, membership);
  return { api, json, make, link, views, sql, one: (q) => db.db.prepare(q).get(), all: (q) => db.db.prepare(q).all(),
    members: async (id) => (await json("GET", `/api/v1/portfolios/${id}/members`)).body,
    setTier: async (t) => { sql("UPDATE subscriptions SET tier = ? WHERE user_id = 'usr_a'", t); await syncPlanMembership(env, "usr_a"); } };
}
