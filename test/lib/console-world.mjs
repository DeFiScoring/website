// A synthetic control plane for the read-only console suites (#244): nodes in
// three states, a model promoted and rolled back, their audit rows, and one
// account per role. Nothing here describes a real node, model or account.
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../../worker/index.js";
import { D1, KV } from "../d1.mjs";
import { signSessionToken } from "../../worker/lib/auth.js";
import { ROLES } from "../../worker/lib/permissions.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const ORIGIN = "https://defiscoring.com", SECRET = "bind:FIXTURE_NODE_KEY", DAY = 86400_000;
const T = Date.parse("2026-12-10T08:00:00Z"), HOUR = 3600_000;

export function consoleWorld() {
  const db = new D1(path.join(root, "migrations")), run = (s, ...b) => db.db.prepare(s).run(...b);
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN, AUTHZ_MODE: "roles", ADMIN_CONSOLE_READS_ENABLED: "true" };
  run("INSERT INTO providers (id, name, kind, owner_class, status, created_at, updated_at) VALUES ('fx-sim', 'Fixture simulator', 'simulator', 'designated_owner', 'active', ?, ?)", T, T);
  for (const [id, chain, state, bps] of [["ep_fx_eth", "ethereum", "quarantined", 0], ["ep_fx_base", "base", "registered", 0]]) {
    run("INSERT INTO provider_endpoints (id, provider_id, chain_id, enrollment_state, traffic_bps, locator_ref, created_at, updated_at) VALUES (?, 'fx-sim', ?, ?, ?, ?, ?, ?)", id, chain, state, bps, SECRET, T, T);
  }
  run("INSERT INTO endpoint_transitions (id, endpoint_version, endpoint_id, from_state, to_state, from_bps, to_bps, actor_id, kind, reason, evidence_ref, created_at) VALUES ('et1', 2, 'ep_fx_eth', 'canary', 'quarantined', 100, 0, 'system:health-guard', 'guard_quarantine', 'lag over budget', 'health:fx', ?)", T + HOUR);
  const audit = (id, at, action = "user.patch") => run("INSERT INTO admin_audit_log (id, actor_id, actor_wallet, action, target_type, target_id, created_at, reason, outcome) VALUES (?, 'u_fx', '', ?, 'user', 'u_other', ?, 'fixture', 'succeeded')", id, action, at);
  audit("al1", T);
  const people = {};
  const account = (name, role) => {
    const wallet = "0x" + String(Object.keys(people).length + 1).padStart(2, "0").repeat(20), now = Date.now();
    run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", name, wallet);
    run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + name, name, wallet, now, now + DAY, now);
    if (role) run("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, reason) VALUES (?, ?, ?, 'active', 'owner', 1, 'fixture')", "ra_" + name, name, role);
    people[name] = role;
  };
  for (const r of Object.keys(ROLES)) account(r, r);
  account("plain", null);
  const call = async (who, p, { method = "GET", headers = {}, body } = {}) => {
    const res = await worker.fetch(new Request(ORIGIN + p, { method, body, headers: { origin: ORIGIN, ...(who ? { cookie: "ds_session=" + signSessionToken("ses_" + who, "k") } : {}), ...headers } }), env, { waitUntil() {} });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, text, body: json, headers: res.headers };
  };
  return { db, env, run, audit, account, people, call, T, HOUR };
}
