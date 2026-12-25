// Staff routes of the review queue (#235): worker/handlers/review-queue.js on
// migration 0053, through the real Worker with real sessions and roles.
// Accounts, roles and records are synthetic.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { ROLES, MATRIX, PERMISSIONS } from "../worker/lib/permissions.js";
import { ITEM_TYPES, createItem } from "../worker/lib/review-queue.js";
import { d1QueueStore, verifyQueueChain } from "../worker/lib/review-queue-producers.js";
import { D1ReviewQueue } from "../worker/lib/review-queue-d1.js";
import { ITEM_PERMISSION, READ_PERMISSION, REVIEW_QUEUE_ROUTES } from "../worker/handlers/review-queue.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const KEY = "test-session-key", ORIGIN = "https://defiscoring.com", HOUR = 3600_000;
console.warn = () => {};

async function world() {
  const db = new D1(path.join(root, "migrations"));
  const env = { HEALTH_DB: db, SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, AUTHZ_MODE: "roles", REVIEW_QUEUE_API_ENABLED: "true" };
  let n = 0;
  const w = {
    db, env,
    account(name, roles = [], { admin = 0 } = {}) {
      const wallet = "0x" + String(++n).padStart(2, "0").repeat(20), t = Date.now();
      db.db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at, is_admin) VALUES (?, ?, 1, 1, ?)").run(name, wallet, admin);
      db.db.prepare("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)").run("ses_" + name, name, wallet, t, t + 24 * HOUR, t);
      for (const r of roles) w.grant(name, r);
      return name;
    },
    grant(name, role, expires = null, scope = null) {
      db.db.prepare("INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason) VALUES (?, ?, ?, ?, 'active', 'owner', 1, ?, 'fixture')")
        .run(`ra_${name}_${role}_${++n}`, name, role, scope, expires);
    },
    async call(who, method, p, { body, version, headers = {}, raw } = {}) {
      const res = await worker.fetch(new Request(ORIGIN + p, { method, headers: { origin: ORIGIN, ...(who ? { cookie: "ds_session=" + signSessionToken("ses_" + who, KEY) } : {}),
        ...(method === "POST" ? { "content-type": "application/json" } : {}), ...(version != null ? { "if-match": String(version) } : {}), ...headers },
        body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) }), env, { waitUntil() {} });
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, text, body: json, headers: res.headers };
    },
    act: (who, id, version, body, extra) => w.call(who, "POST", `/api/v1/review/items/${id}/actions`, { body, version, ...extra }),
    async item(type, subject = "ast_" + "1".repeat(26), links = {}, extra = {}) {
      const { item } = createItem([], { type, subject_id: subject, cause_ref: `cause-${++n}`, reason: "fixture", source: "fixture", links, ...extra }, extra.at ?? Date.now() - HOUR);
      const r = await d1QueueStore(db).insertWithEntry(item, { item_id: item.id, action: "create", actor: "producer:fixture", at: item.created_at });
      if (!r.ok) throw new Error(r.error);
      return item.id;
    },
    row: (id) => db.db.prepare("SELECT * FROM review_queue_items WHERE id = ?").get(id),
    log: () => d1QueueStore(db).history(),
  };
  return w;
}
const decision = (w, id, subject, over = {}) => {
  const cur = w.db.db.prepare("SELECT decision_id FROM inclusion_decisions WHERE subject_id = ? AND superseded_at IS NULL").get(subject);
  w.db.db.exec("BEGIN");
  if (cur) w.db.db.prepare("UPDATE inclusion_decisions SET superseded_at = 5, superseded_by = ? WHERE decision_id = ?").run(id, cur.decision_id);
  w.db.db.prepare("INSERT INTO inclusion_decisions (decision_id, subject_type, subject_id, policy_version, decision, reasons, evidence, decided_at, decided_by_kind, decided_by) VALUES (?, 'asset', ?, '1', 'included', '[]', '{}', 4, 'job', 'run')").run(id, subject);
  w.db.db.exec("COMMIT");
};

/* ---------- off, and in the mode where roles are not in force ---------- */
{
  const w = await world();
  w.account("steward", ["data_steward"]); w.account("flag", [], { admin: 1 });
  const id = await w.item("override_expiring");
  for (const v of [undefined, "false", "1", "TRUE"]) {
    w.env.REVIEW_QUEUE_API_ENABLED = v;
    const st = [await w.call("steward", "GET", "/api/v1/review/items"), await w.act("steward", id, 1, { type: "claim" })].map((r) => r.status);
    check(`switch ${JSON.stringify(v)}: 404, nothing changes`, st.join() === "404,404" && w.row(id).version === 1, st);
  }
  w.env.REVIEW_QUEUE_API_ENABLED = "true";
  for (const mode of [undefined, "legacy", "everyone"]) {
    w.env.AUTHZ_MODE = mode;
    const st = []; for (const who of ["steward", "flag"]) st.push((await w.call(who, "GET", "/api/v1/review/items")).status, (await w.act(who, id, 1, { type: "claim" })).status);
    check(`AUTHZ_MODE ${JSON.stringify(mode)}: neither the role nor the admin flag opens the queue`, st.every((s) => s === 403) && w.row(id).version === 1, st);
  }
  w.env.AUTHZ_MODE = "dual";
  check("dual mode: a role without the flag, and the flag without a role, are both refused",
    (await w.call("steward", "GET", "/api/v1/review/items")).status === 403 && (await w.call("flag", "GET", "/api/v1/review/items")).status === 403);
  w.grant("flag", "data_steward");
  check("dual mode: both together are still refused while the permission is not in force for the flag", (await w.call("flag", "GET", "/api/v1/review/items")).status === 403);
}

/* ---------- the whole matrix, at the server ---------- */
{
  const w = await world();
  for (const r of Object.keys(ROLES)) w.account(r, [r]);
  w.account("member"); w.account("flag", [], { admin: 1 });
  check("every item type maps to a declared, mutating permission, and reading to a read permission",
    ITEM_TYPES.every((t) => PERMISSIONS[ITEM_PERMISSION[t]]?.mutates) && Object.keys(ITEM_PERMISSION).length === ITEM_TYPES.length && PERMISSIONS[READ_PERMISSION].mutates === false);
  const wrong = [], count = { allowed: 0, refused: 0 };
  for (const who of [...Object.keys(ROLES), "member", "flag"]) {
    const held = MATRIX[who] || [];
    const list = await w.call(who, "GET", "/api/v1/review/items");
    if (list.status !== (held.includes(READ_PERMISSION) ? 200 : 403)) wrong.push([who, "list", list.status]);
    for (const type of ITEM_TYPES) {
      const id = await w.item(type);
      const can = held.includes(READ_PERMISSION) && held.includes(ITEM_PERMISSION[type]);
      for (const action of [{ type: "claim" }, { type: "release" }, { type: "dismiss", reason: "not needed" }]) {
        const before = w.row(id);
        const r = await w.act(who, id, before.version, action);
        const after = w.row(id);
        const ok = can ? r.status === 200 && after.version === before.version + 1 : r.status === 403 && JSON.stringify(after) === JSON.stringify(before);
        count[can ? "allowed" : "refused"]++;
        if (!ok) wrong.push([who, type, action.type, r.status]);
      }
      const bad = await w.act(who, id, w.row(id).version, { type: "resolve", resolved_by: { kind: "inclusion_decision", id: "x" } });
      if (!can && bad.status !== 403) wrong.push([who, type, "resolve", bad.status]);
    }
  }
  check(`role × item type × action: ${count.allowed} allowed and ${count.refused} refused exactly as the matrix says`, wrong.length === 0 && count.allowed > 0, wrong);
  check("the history chain holds after all of it", verifyQueueChain(await w.log()).ok);
  const staffRefusals = (await w.log()).filter((e) => e.entry.refused === "forbidden" && e.ref.startsWith("item:"));
  check("each refused attempt by staff is recorded with actor, role, time and item", staffRefusals.length > 0 && staffRefusals.every((e) => e.entry.actor && e.entry.role && e.entry.at && e.entry.item_id));
  const others = (await w.log()).filter((e) => e.ref.startsWith("refused:"));
  check("accounts without a review role leave one entry an hour in total, with no account id", others.length === 1 && others[0].entry.actor === null && !JSON.stringify(others).includes("member"), others);
  const list = await w.call("analyst", "GET", "/api/v1/review/items?state=open");
  check("an analyst sees items and, for each, that the role cannot act", list.body.items.length > 0 && list.body.items.every((i) => i.permissions.actionable === false && i.permissions.reason), list.body);
}

/* ---------- who you are is checked on every request ---------- */
{
  const w = await world();
  w.account("steward", ["data_steward"]);
  const id = await w.item("override_expiring");
  const refused = async (label, want) => {
    const r = [await w.call("steward", "GET", "/api/v1/review/items"), await w.call("steward", "GET", `/api/v1/review/items/${id}`), await w.act("steward", id, 1, { type: "claim" })];
    check(`${label}: ${want} everywhere, no item data, nothing changes`, r.every((x) => x.status === want && !x.text.includes(id)) && w.row(id).version === 1, r.map((x) => x.status));
  };
  const sql = (s) => w.db.db.exec(s);
  const ses = w.db.db.prepare("SELECT * FROM sessions").get();
  sql("UPDATE sessions SET expires_at = 1"); await refused("expired session", 401);
  // An expired session is deleted when it is next used, so sign in again.
  sql("DELETE FROM sessions"); w.db.db.prepare(`INSERT INTO sessions (${Object.keys(ses)}) VALUES (${Object.keys(ses).map(() => "?")})`).run(...Object.values(ses));
  sql("UPDATE users SET suspended_at = 1"); await refused("suspended account", 401);
  sql("UPDATE users SET suspended_at = NULL");
  sql("UPDATE role_assignments SET expires_at = 2"); await refused("expired role", 403);
  sql("DELETE FROM role_assignments"); w.grant("steward", "data_steward", null, '{"env":"staging"}'); await refused("a role limited to another scope", 403);
  sql("UPDATE role_assignments SET scope_json = NULL, status = 'revoked'"); await refused("revoked role", 403);
  sql("UPDATE role_assignments SET status = 'active'; DELETE FROM sessions"); await refused("session ended", 401);
  const none = await w.call(null, "GET", "/api/v1/review/items");
  check("no session: 401", none.status === 401);
}

/* ---------- requests that must not get through ---------- */
{
  const w = await world();
  w.account("steward", ["data_steward"]); w.account("member");
  const id = await w.item("override_expiring");
  const st = async (...a) => (await w.act(...a)).status;
  check("no If-Match: 428", await st("steward", id, null, { type: "claim" }) === 428);
  check("If-Match * is not accepted as any version", await st("steward", id, "*", { type: "claim" }) === 428);
  check("another site: 403 before the handler", (await w.act("steward", id, 1, { type: "claim" }, { headers: { origin: "https://evil.example" } })).status === 403);
  check("a form post without preflight: 415", (await w.act("steward", id, 1, null, { headers: { "content-type": "text/plain" }, raw: '{"type":"claim"}' })).status === 415);
  check("not JSON, an array, a number: 400", (await Promise.all(["{", "[]", "1"].map((raw) => w.act("steward", id, 1, null, { raw })))).every((r) => r.status === 400));
  check("an oversized body: 413", (await w.act("steward", id, 1, { type: "claim", reason: "x".repeat(5000) })).status === 413);
  check("an unknown action: 400, a prototype name too", await st("steward", id, 1, { type: "delete" }) === 400 && await st("steward", id, 1, { type: "constructor" }) === 400);
  check("actor, role or state in the body are ignored", (await w.act("steward", id, 1, { type: "claim", actor: "someone", role: "owner", holder: "someone", state: "resolved" })).body?.item?.holder === "steward");
  const a = await w.act("member", id, 1, { type: "claim" }), b = await w.act("member", "rqi_missing", 1, { type: "claim" });
  check("an account without a role cannot tell a real item from a missing one", a.status === 403 && a.text === b.text);
  check("methods other than the listed ones: 405", (await w.call("steward", "POST", "/api/v1/review/items", { body: {} })).status === 405 && (await w.call("steward", "GET", `/api/v1/review/items/${id}/actions`)).status === 405);
  check("a misspelt filter is refused, not ignored", (await w.call("steward", "GET", "/api/v1/review/items?stat=open")).status === 400);
  check("there is no route that creates or deletes an item", REVIEW_QUEUE_ROUTES.length === 3 && !REVIEW_QUEUE_ROUTES.some((r) => r.method === "DELETE" || (r.method === "POST" && !r.path.endsWith("/actions"))));
}

/* ---------- claims, resolution, dismissal ---------- */
{
  const w = await world();
  w.account("s1", ["data_steward"]); w.account("s2", ["data_steward"]);
  const S = "ast_" + "2".repeat(26);
  decision(w, "dec_old", S);
  const id = await w.item("evidence_review_due", S, { evidence_id: "dec_old" });
  const both = await Promise.all([w.act("s1", id, 1, { type: "claim" }), w.act("s2", id, 1, { type: "claim" })]);
  const lost = both.find((r) => r.status === 409), won = both.find((r) => r.status === 200);
  check("two claims at once: one holder, and the other is told who", won && lost && lost.body.error === "stale_version" && lost.body.holder === won.body.item.holder, both.map((r) => r.body));
  const claims = (await w.log()).filter((e) => e.entry.action === "claim");
  check("the history has one successful claim and one refused one", claims.filter((e) => !e.entry.refused).length === 1 && claims.filter((e) => e.entry.refused === "stale_version").length === 1, claims.map((e) => e.entry));
  const me = won.body.item.holder, other = me === "s1" ? "s2" : "s1";
  check("someone else cannot release, resolve or dismiss a claimed item", (await Promise.all([{ type: "release" }, { type: "dismiss", reason: "x" }, { type: "resolve", resolved_by: { kind: "inclusion_decision", id: "dec_old" } }]
    .map((b) => w.act(other, id, 2, b)))).every((r) => r.status === 409 && r.body.error === "claimed_by_other" && r.body.holder === me));
  const resolve = async (link) => { const r = await w.act(me, id, 2, { type: "resolve", resolved_by: link }); return r.body.error ?? r.status; };
  check("resolving needs a link", await resolve(undefined) === "resolution_link_required" && await resolve({ kind: "inclusion_decision" }) === "resolution_link_required" && await resolve({ kind: ["inclusion_decision"], id: {} }) === "resolution_link_required");
  check("a record that does not exist is refused", await resolve({ kind: "inclusion_decision", id: "dec_none" }) === "resolution_record_not_found");
  check("the record that raised the item is refused", await resolve({ kind: "inclusion_decision", id: "dec_old" }) === "resolution_is_the_cause");
  decision(w, "dec_elsewhere", "ast_" + "3".repeat(26));
  check("a record about another subject is refused", await resolve({ kind: "inclusion_decision", id: "dec_elsewhere" }) === "resolution_record_not_found");
  check("a kind with no store is refused", await resolve({ kind: "ticket", id: "1" }) === "resolution_kind_not_supported" && await resolve({ kind: "constructor", id: "1" }) === "resolution_kind_not_supported");
  decision(w, "dec_new", S);
  const done = await w.act(me, id, 2, { type: "resolve", resolved_by: { kind: "inclusion_decision", id: "dec_new" } });
  check("the new decision resolves it, and the item keeps the link", done.status === 200 && done.body.item.state === "resolved" && done.body.item.resolution.id === "dec_new", done.body);
  check("replaying the same request changes nothing", (await w.act(me, id, 2, { type: "resolve", resolved_by: { kind: "inclusion_decision", id: "dec_new" } })).status === 409 && w.row(id).version === 3);
  check("a resolved item cannot be reopened, claimed or dismissed", (await Promise.all([{ type: "claim" }, { type: "release" }, { type: "dismiss", reason: "x" }].map((b) => w.act(me, id, 3, b)))).every((r) => r.status === 409));
  const d = await w.item("override_expiring");
  check("dismissing needs a reason that is not blank", (await w.act("s1", d, 1, { type: "dismiss" })).status === 422 && (await w.act("s1", d, 1, { type: "dismiss", reason: "  " })).status === 422);
  const secret = "sk_live_" + "a".repeat(20);
  await w.act("s1", d, 1, { type: "dismiss", reason: `duplicate, see ${secret}` });
  check("a credential typed into a reason is not stored", w.row(d).state === "dismissed" && !JSON.stringify([w.row(d), await w.log()]).includes(secret) && w.row(d).resolution_json.includes("duplicate, see"));
  const one = await w.call("s1", "GET", `/api/v1/review/items/${id}`);
  check("the item page has the full history in order", one.status === 200 && one.body.history[0].action === "create" && one.body.history.at(-1).refused && one.body.history.every((e, i, a) => !i || e.seq > a[i - 1].seq), one.body);
  check("a missing item: 404", (await w.call("s1", "GET", "/api/v1/review/items/rqi_none")).status === 404);
  check("answers are never cached", one.headers.get("cache-control") === "no-store");
}

/* ---------- overrides ---------- */
{
  const w = await world();
  w.account("s1", ["data_steward"]);
  const S = "ast_" + "4".repeat(26);
  const ovr = (id, audited = true) => {
    w.db.db.prepare(`INSERT INTO risk_overrides (override_id, subject_type, subject_id, kind, reason_code, reason_text, evidence_refs_json, actor_role, approval_ref, starts_at, expires_at, review_by, created_at)
      VALUES (?, 'asset', ?, 'withhold', 'source_dispute', 'fixture', '["e"]', 'data_steward', 'a', '2026-12-01T00:00:00Z', '2026-12-30T00:00:00Z', '2026-12-20T00:00:00Z', '2026-12-01T00:00:00Z')`).run(id, S);
    if (audited) w.db.db.prepare("INSERT INTO risk_override_audit (override_id, record_hash, actor_role, at) VALUES (?, ?, 'data_steward', '2026-12-01T00:00:00Z')").run(id, "0".repeat(64));
  };
  ovr("ovr_a"); ovr("ovr_b"); ovr("ovr_draft", false);
  const id = await w.item("override_expiring", S, { override_id: "ovr_a" });
  const t = async (kind, rid) => { const r = await w.act("s1", id, w.row(id).version, { type: "resolve", resolved_by: { kind, id: rid } }); return r.body.error ?? r.status; };
  check("an override that was never recorded cannot resolve anything", await t("risk_override", "ovr_draft") === "resolution_record_not_found");
  check("the expiring override itself cannot", await t("risk_override", "ovr_a") === "resolution_is_the_cause");
  check("nor its revocation before it is revoked", await t("risk_override_revocation", "ovr_a") === "resolution_record_not_found");
  w.db.db.exec("INSERT INTO risk_override_events (override_id, event, actor_role, reason, at) VALUES ('ovr_a', 'revoked', 'data_steward', 'fixture', '2026-12-21T00:00:00Z')");
  check("once revoked, the revocation resolves it", await t("risk_override_revocation", "ovr_a") === 200);
  const id2 = await w.item("override_expiring", S, { override_id: "ovr_a" });
  check("so does a renewed override", (await w.act("s1", id2, 1, { type: "resolve", resolved_by: { kind: "risk_override", id: "ovr_b" } })).status === 200);
}

/* ---------- the log and the change are one ---------- */
{
  const w = await world();
  w.account("s1", ["data_steward"]);
  const id = await w.item("override_expiring");
  w.db.db.exec("CREATE TRIGGER no_log BEFORE INSERT ON review_queue_history BEGIN SELECT RAISE(ABORT, 'injected'); END");
  const r = await w.act("s1", id, 1, { type: "claim" });
  check("history cannot be written: the claim fails and the item is unchanged", r.status === 503 && w.row(id).version === 1 && w.row(id).state === "open", r);
  const f = await w.act("s1", id, 9, { type: "claim" });
  check("nor is a refusal answered as if it were recorded", f.status === 503);
  w.db.db.exec("DROP TRIGGER no_log; CREATE TRIGGER no_item BEFORE UPDATE ON review_queue_items BEGIN SELECT RAISE(ABORT, 'injected'); END");
  const n = (await w.log()).length;
  check("the item cannot be written: no entry claims it was", (await w.act("s1", id, 1, { type: "claim" })).status === 503 && (await w.log()).length === n);
  w.db.db.exec("DROP TRIGGER no_item");
  const store = new D1ReviewQueue(w.db), item = await store.item(id);
  const next = { ...item, state: "claimed", holder: "s1", version: 2 };
  check("a stale version changes nothing and leaves no entry", (await store.change({ ...item, version: 7 }, next, { action: "claim" })) === false && (await w.log()).length === n);
  const ids = []; for (let i = 0; i < 4; i++) ids.push(await w.item("override_expiring"));
  const many = await Promise.all(ids.map((i) => w.act("s1", i, 1, { type: "claim" })));
  check("changes to different items at once all land, each with its own history number", many.every((x) => x.status === 200) && verifyQueueChain(await w.log()).ok, many.map((x) => x.status));
  const throws = (sql) => { try { w.db.db.exec(sql); return false; } catch { return true; } };
  check("history rows cannot be changed or deleted, nor items deleted", throws("UPDATE review_queue_history SET entry_json = '{}'") && throws("DELETE FROM review_queue_history") && throws("DELETE FROM review_queue_items"));
  w.db.db.exec("DROP TABLE review_queue_items");
  check("before the migration: 503, not an empty queue", (await w.call("s1", "GET", "/api/v1/review/items")).status === 503);
}

/* ---------- lists ---------- */
{
  const w = await world();
  w.account("s1", ["data_steward"]);
  const t = Date.now();
  const ids = []; for (let i = 0; i < 5; i++) ids.push(await w.item("override_expiring", undefined, {}, { at: t - (5 - i) * HOUR, due_at: t + (i - 1.5) * HOUR }));
  const seen = []; let cursor = "";
  do { const r = await w.call("s1", "GET", `/api/v1/review/items?limit=2${cursor && `&cursor=${cursor}`}`); seen.push(...r.body.items.map((i) => i.id)); cursor = r.body.next_cursor; } while (cursor);
  check("pages cover every item once, oldest first", seen.join() === ids.join(), seen);
  const od = await w.call("s1", "GET", "/api/v1/review/items?overdue=true");
  check("overdue items can be asked for", od.body?.matched === 2, od);
  await w.act("s1", ids[3], 1, { type: "claim" });
  check("so can the caller's own", (await w.call("s1", "GET", "/api/v1/review/items?holder=me")).body.items.map((i) => i.id).join() === ids[3]);
}

/* ---------- work held by someone who lost access ---------- */
for (const [why, sql] of [
  ["is suspended", "UPDATE users SET suspended_at = 1 WHERE id = 's1'"],
  ["lost the role", "UPDATE role_assignments SET status = 'revoked' WHERE principal_id = 's1'"],
  ["has a role that expired", "UPDATE role_assignments SET expires_at = 1 WHERE principal_id = 's1'"],
  ["deleted the account", "DELETE FROM sessions WHERE user_id = 's1'; DELETE FROM role_assignments WHERE principal_id = 's1'; DELETE FROM users WHERE id = 's1'"],
]) {
  const w = await world();
  w.account("s1", ["data_steward"]); w.account("s2", ["data_steward"]); w.account("ro", ["auditor"]);
  const id = await w.item("override_expiring");
  await w.act("s1", id, 1, { type: "claim" });
  const before = await w.act("s2", id, 2, { type: "claim" }), seen = (await w.call("s2", "GET", "/api/v1/review/items/" + id)).body.item.permissions.actions.claim;
  check(`holder with access: nobody takes the item over (${why}, before)`, before.status === 409 && w.row(id).version === 2 && seen.allowed === false, [before, seen]);
  w.db.db.exec("PRAGMA foreign_keys = OFF; " + sql);
  const view = (await w.call("s2", "GET", "/api/v1/review/items")).body.items[0].permissions.actions;
  check(`holder ${why}: only taking it over is offered`, view.claim.allowed && !view.release.allowed && !view.resolve.allowed && !view.dismiss.allowed, view);
  const skip = await w.act("s2", id, 2, { type: "dismiss", reason: "no" }), ro = await w.act("ro", id, 2, { type: "claim" });
  check(`holder ${why}: closing it without taking it over is refused, and so is a role without the permission`, skip.body.error === "claimed_by_other" && ro.status === 403 && w.row(id).version === 2, [skip, ro]);
  const two = await Promise.all([w.act("s2", id, 2, { type: "claim" }), w.act("s2", id, 2, { type: "claim" })]);
  const last = JSON.stringify((await w.log()).filter((e) => JSON.stringify(e).includes("takeover")));
  check(`holder ${why}: taken over once, with the former holder and the reason on record`, two.map((x) => x.status).sort().join() === "200,409" && JSON.parse(w.row(id).holder_json) === "s2" && last.includes("holder_without_access") && last.includes('"s1"') && verifyQueueChain(await w.log()).ok, [two, last]);
}
{
  const w = await world();
  w.account("s1", ["data_steward"]); w.account("s2", ["data_steward"]);
  const id = await w.item("override_expiring");
  await w.act("s1", id, 1, { type: "claim" });
  const prepare = w.db.prepare.bind(w.db);
  w.db.prepare = (sql) => { if (/SELECT id, is_admin, suspended_at FROM users/.test(sql)) throw new Error("injected"); return prepare(sql); };
  check("holder's access cannot be read: 503, the item stays with its holder", (await w.act("s2", id, 2, { type: "claim" })).status === 503 && w.row(id).version === 2);
}

/* ---------- nothing public reads the queue ---------- */
{
  const readers = [];
  (function walk(d) { for (const f of fs.readdirSync(path.join(root, d), { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/review_queue_(items|history)|review-queue-d1/.test(fs.readFileSync(path.join(root, p), "utf8"))) readers.push(p); } })("worker");
  check("only the staff routes, the operations page and the daily jobs touch the queue tables", readers.sort().join() === ["worker/handlers/admin/health.js", "worker/handlers/review-incidents.js", "worker/handlers/review-queue.js", "worker/lib/review-incidents-d1.js", "worker/lib/review-queue-d1.js", "worker/lib/review-queue-producers.js"].join(), readers);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
