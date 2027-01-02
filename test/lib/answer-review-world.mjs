// The research-assistant world plus staff accounts, for the review of a
// challenged answer (#806). Everything is invented; the staff are test accounts.
import { world, A, PF, BARE, THEIRS } from "./stress-lab-world.mjs";
import worker from "../../worker/index.js";
import { handleAdminAnswerReviews } from "../../worker/handlers/admin/answer-reviews.js";
import { signSessionToken } from "../../worker/lib/auth.js";
import { ROLES } from "../../worker/lib/permissions.js";
import * as V from "../../assets/js/pro/research-assistant-view.js";
import { KV } from "../d1.mjs";

export { A, PF, BARE, THEIRS };
const ORIGIN = "https://defiscoring.com", KEY = "test-session-key", DAY = 86_400_000;
export const ON = { PORTFOLIO_RISK_API_ENABLED: "true", ANSWER_REVIEW_ENABLED: "true" };

export async function reviewWorld() {
  const w = await world(), db = w.db;
  const sql = (q, ...v) => db.db.prepare(q).run(...v), get = (q, ...v) => db.db.prepare(q).get(...v);
  let shift = 0;
  const now = () => Date.now() + shift;
  let n = 20;
  const account = (name, role, admin = 0) => {
    const wallet = "0x" + String(++n).padStart(40, "a");
    sql("INSERT INTO users (id, primary_wallet, is_admin, created_at, last_login_at) VALUES (?, ?, ?, 1, 1)", name, wallet, admin);
    sql("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + name, name, wallet, Date.now(), Date.now() + 30 * DAY, Date.now());
    if (role) sql("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, reason) VALUES (?, ?, ?, 'active', 'owner', 1, 'fixture')", "ra_" + name, name, role);
  };
  for (const r of Object.keys(ROLES)) account(r, r);
  account("reviewer", "analyst"); account("reviewer2", "analyst"); account("plain", null); account("legacy_admin", null, 1);

  const member = (method, path, body, { sid = "ses_a", env = ON } = {}) => w.api(method, path, body == null ? null : typeof body === "string" ? body : JSON.stringify(body), { sid, env, now });
  // The Worker as routed. With the clock moved, the handler directly: the Worker reads the real one.
  const staff = async (who, method, path, body, extra = {}) => {
    const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, AUTHZ_MODE: "roles", ...ON, ...extra };
    const req = new Request(ORIGIN + path, { method, body: body == null ? undefined : JSON.stringify(body), headers: { origin: ORIGIN, ...(who ? { cookie: "ds_session=" + signSessionToken("ses_" + who, KEY) } : {}) } });
    const res = shift ? await handleAdminAnswerReviews(req, env, new URL(req.url), { now: now() }) : await worker.fetch(req, env, { waitUntil() {} });
    const text = await res.text();
    try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
  };
  /** A waiting request that belongs to a staff account, copied from a member's. */
  const ownedBy = (who, from) => {
    const row = { ...get("SELECT * FROM answer_challenges WHERE id = ?", from), id: "ach_" + "z".repeat(26), user_id: who }, cols = Object.keys(row);
    sql(`INSERT INTO answer_challenges (${cols}) VALUES (${cols.map(() => "?")})`, ...Object.values(row));
    sql("INSERT INTO answer_challenge_events (challenge_id, seq, state, actor_kind, actor_id, at) VALUES (?, 1, 'received', 'asker', ?, ?)", row.id, who, now());
    return row.id;
  };
  const look = async () => V.askable((await member("GET", `/api/v1/portfolios/${PF}/lookthrough`)).body.data);
  const scenario = async (b) => (await member("POST", "/api/v1/scenarios/run", b)).body.run?.run_id ?? null;
  return { ...w, db, sql, get, member, staff, ownedBy, now, later: (ms) => { shift += ms; }, scenario,
    /** Ask the assistant's question and return the stored run's id. */
    ask: async (fall, ids) => scenario({ template_id: "price_shock", template_version: 1, subject: { type: "portfolio", id: PF }, parameters: { direction: "down", magnitude: fall, asset_ids: ids ?? (await look()).all } }),
    /** What the page holds when it shows that run. */
    answer: async (id) => ({ held: await look(), run: (await member("GET", `/api/v1/scenarios/runs/${id}`)).body.run }) };
}
