// Queue between a revocation and the R2 ledger (#751): migration 0076,
// worker/lib/revocation-outbox.js. The real handlers revoke, the job copies to
// an in-memory bucket, the database is put back to an older copy, and the
// ledger is applied again. Accounts, keys and sessions are synthetic.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import { R2Bucket } from "./lib/replay.mjs";
import worker from "../worker/index.js";
import { signSessionToken } from "../worker/lib/auth.js";
import { createApiKey } from "../worker/lib/api-keys.js";
import { runRetentionPrune } from "../worker/lib/retention-prune.js";
import { eraseAccount } from "../worker/lib/account-delete.js";
import { listRevocationsSince, reapplyAfterRestore } from "../worker/lib/revocation-ledger.js";
import { flushRevocations } from "../worker/lib/revocation-outbox.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [], logs = [];
const check = (name, cond, detail) => { results.push(!!cond); console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600))); };
console.error = (...a) => logs.push(a.join(" "));
const ORIGIN = "https://defiscoring.com", DAY = 86400_000, SUBJECT = "person@example.test";
const W = (n) => "0x" + String(n).repeat(40);

async function world({ bound = true } = {}) {
  const db = new D1(path.join(root, "migrations")), now = Date.now();
  const run = (s, ...b) => db.db.prepare(s).run(...b), all = (s, ...b) => db.db.prepare(s).all(...b);
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN, ...(bound ? { REVOCATION_LEDGER: new R2Bucket() } : {}) };
  for (const u of ["usr_a", "usr_b"]) {
    const w = W(u === "usr_a" ? 1 : 2);
    run("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, w);
    run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, is_primary, connected_at, last_seen_at) VALUES (?, ?, 'x', 'x', 1, 1, 1)", u, w);
    for (const n of [1, 2]) run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", `ses_${u}_${n}`, u, w, now, now + DAY, now);
  }
  run("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, is_primary, connected_at, last_seen_at) VALUES ('usr_a', ?, 'x', 'x', 0, 1, 1)", W(3));
  run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('ses_w3', 'usr_a', ?, ?, ?, ?)", W(3), now, now + DAY, now);
  run("INSERT INTO account_identities (provider, subject, user_id) VALUES ('email', ?, 'usr_a')", SUBJECT);
  const w = { db, env, run, all, now, queue: () => all("SELECT * FROM revocation_outbox ORDER BY seq") };
  w.call = async (method, p, sid = "ses_usr_a_1", body) => (await worker.fetch(new Request(ORIGIN + p, { method, body, headers: { origin: ORIGIN, "content-type": "application/json", cookie: "ds_session=" + signSessionToken(sid, "k") } }), env, { waitUntil() {} })).status;
  w.key = async (u) => (await createApiKey(env, u, "fixture")).id;
  return w;
}

/* ---------- off until the bucket is bound ---------- */
{
  const w = await world({ bound: false });
  const r = await flushRevocations(w.env);
  await w.call("POST", "/api/auth/logout");
  check("no bucket: the job is skipped, and signing out queues nothing", r.skipped && r.reason === "ledger_not_bound" && w.queue().length === 0 && w.all("SELECT * FROM sessions WHERE id = 'ses_usr_a_1'").length === 0, [r, w.queue()]);
}

{
  const waits = [], tick = async (env) => { await worker.scheduled({ cron: "*/15 * * * *", scheduledTime: Date.now() }, env, { waitUntil: (p) => waits.push(p) }); await Promise.all(waits); };
  const off = await world({ bound: false }), on = await world();
  const jobs = (w) => w.all("SELECT job, outcome FROM job_runs WHERE job = 'revocation-ledger'").map((r) => r.outcome).join();
  await tick(off.env); await on.call("POST", "/api/auth/logout"); await tick(on.env);
  check("the schedule runs it only with the bucket bound", jobs(off) === "" && jobs(on) === "ok", [jobs(off), jobs(on)]);
}

/* ---------- every way access ends, through the real routes, then a restore ---------- */
{
  const w = await world(), key = await w.key("usr_a"), other = await w.key("usr_b");
  await flushRevocations(w.env);
  const copy = Object.fromEntries(["sessions", "api_keys", "wallet_connections", "account_identities"].map((t) => [t, w.all(`SELECT * FROM ${t}`)]));
  const since = Date.now() - 1;
  const st = [await w.call("DELETE", "/api/keys/" + key), await w.call("DELETE", "/api/wallets/" + W(3)), await w.call("POST", "/api/auth/logout", "ses_usr_a_2")];
  w.run("DELETE FROM account_identities WHERE provider = 'email'");
  const q = w.queue();
  check("a revoked key, an unlinked wallet with its session, a sign-out and an unlinked identity are each queued once", st.every((s) => s === 200) && q.map((r) => r.kind).sort().join() === "api_key,identity_link,session,session,wallet_link", [st, q]);
  const r = await flushRevocations(w.env), stored = [...w.env.REVOCATION_LEDGER.objects.values()].map((o) => new TextDecoder().decode(o.bytes)).join("\n");
  check("the job copies all of them and empties the queue", r.ok && r.recorded === 5 && r.pending === 0 && w.queue().length === 0, r);
  check("the ledger holds no session id and no identity", !/ses_|example\.test/.test(stored) && stored.split("\n").length === 5, stored);

  // The database goes back to the copy taken before.
  w.db.db.exec("DELETE FROM revocation_ledger_state; PRAGMA foreign_keys = OFF; DELETE FROM sessions; DELETE FROM api_keys; DELETE FROM wallet_connections; DELETE FROM account_identities");
  for (const [t, rows] of Object.entries(copy)) for (const row of rows) w.run(`INSERT INTO ${t} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(() => "?").join()})`, ...Object.values(row));
  check("the old copy alone brings the access back", await w.call("GET", "/api/keys", "ses_usr_a_2") === 200 && w.all("SELECT * FROM api_keys WHERE id = ? AND revoked_at IS NULL", key).length === 1);
  const back = await listRevocationsSince(w.env.REVOCATION_LEDGER, since), did = await reapplyAfterRestore(w.db, back.entries);
  // Unlinking the wallet ends its session. Both carry nearly the same time, so the wallet can be applied first: its session is then already gone.
  const gone = did.by_kind.session.absent;
  check("the ledger takes it away again: session, key, wallet and identity", back.ok && gone <= 1 && did.revoked + gone === 5 && did.absent === gone && await w.call("GET", "/api/keys", "ses_usr_a_2") === 401 && await w.call("GET", "/api/keys", "ses_w3") === 401 && !w.all("SELECT * FROM api_keys WHERE id = ? AND revoked_at IS NULL", key).length && !w.all("SELECT * FROM account_identities").length && !w.all("SELECT * FROM wallet_connections WHERE wallet_address = ?", W(3)).length, [back, did]);
  check("nobody else loses anything", await w.call("GET", "/api/keys", "ses_usr_b_1") === 200 && w.all("SELECT * FROM api_keys WHERE id = ? AND revoked_at IS NULL", other).length === 1);
}

/* ---------- what is not a revocation ---------- */
{
  const w = await world();
  await flushRevocations(w.env);
  w.run("UPDATE sessions SET expires_at = 5 WHERE id = 'ses_usr_b_2'");
  await runRetentionPrune(w.env);
  check("removing a session that had expired is not queued", w.queue().length === 0 && !w.all("SELECT * FROM sessions WHERE id = 'ses_usr_b_2'").length, w.queue());
  const key = await w.key("usr_a");
  await w.call("DELETE", "/api/keys/" + key); await w.call("DELETE", "/api/keys/" + key);
  w.run("UPDATE api_keys SET last_used_at = 9 WHERE id = ?", key);
  w.run("UPDATE api_keys SET revoked_at = revoked_at + 1 WHERE id = ?", key);
  check("a key is queued when it is revoked, not when it is used or written again", w.queue().length === 1, w.queue());
  await eraseAccount(w.db, { userId: "usr_a", wallets: [W(1), W(3)] });
  check("deleting an account leaves nothing of it in the queue", w.queue().length === 0, w.queue());
}

/* ---------- failures ---------- */
{
  const w = await world(), b = w.env.REVOCATION_LEDGER, put = b.put.bind(b);
  await flushRevocations(w.env);
  b.put = async () => { throw new Error("bucket down " + SUBJECT); };
  const status = await w.call("POST", "/api/auth/logout");
  w.run("DELETE FROM account_identities WHERE provider = 'email'");
  const r = await flushRevocations(w.env);
  check("bucket down: signing out still works; the run fails and keeps the queue", status === 200 && await w.call("GET", "/api/keys") === 401 && r.ok === false && r.pending === 2 && w.queue().every((x) => x.attempts === 1 && x.last_error === "write_failed"), [status, r, w.queue()]);
  check("neither the result nor the log names a session, an identity or an account", logs.length > 0 && !/ses_|usr_|example\.test/.test(JSON.stringify(r) + logs.join()), logs);
  b.put = put;
  const del = w.db.prepare.bind(w.db);
  w.db.prepare = (s) => { if (/^DELETE FROM revocation_outbox WHERE seq/.test(s)) throw new Error("stopped"); return del(s); };
  await flushRevocations(w.env).catch(() => {});
  w.db.prepare = del;
  const again = await flushRevocations(w.env);
  check("stopped between the copy and the clean-up: the next run finishes, with one entry each", again.ok && again.pending === 0 && b.objects.size === 2, [again, b.objects.size]);
  await w.call("POST", "/api/auth/logout", "ses_usr_b_1");
  w.run("UPDATE revocation_outbox SET user_id = 'not valid!'");
  await w.call("POST", "/api/auth/logout", "ses_usr_b_2");
  const bad = await flushRevocations(w.env);
  check("an entry that the ledger refuses stays visible and does not hold up the others", bad.ok === false && bad.recorded === 1 && bad.pending === 1 && w.queue()[0].last_error === "user_id_invalid", [bad, w.queue()]);
  w.run("DELETE FROM revocation_outbox");
  for (const [seq, tries] of [[901, 5], [902, 0]]) w.run("INSERT INTO revocation_outbox (seq, kind, raw_id, user_id, revoked_at, attempts) VALUES (?, 'api_key', 'key', ?, 1000, ?)", seq, tries ? "not valid!" : "usr_b", tries);
  await flushRevocations(w.env, { limit: 1 });
  check("entries that keep failing do not use up a run", w.queue().map((x) => x.seq).join() === "901", w.queue());
  const c = await world(); await flushRevocations(c.env); await c.call("POST", "/api/auth/logout");
  const [row] = c.queue(); await flushRevocations(c.env);
  c.env.REVOCATION_LEDGER.objects.values().next().value.bytes = new TextEncoder().encode("{}");
  c.run("INSERT INTO revocation_outbox (kind, raw_id, user_id, revoked_at) VALUES (?, ?, ?, ?)", row.kind, row.raw_id, row.user_id, row.revoked_at);
  const clash = await flushRevocations(c.env);
  check("other content under the entry's key is a failure, not a success", clash.ok === false && clash.pending === 1 && clash.errors.key_holds_other_content === 1, clash);
  const both = await world(); await flushRevocations(both.env); await both.call("POST", "/api/auth/logout");
  const two = await Promise.all([flushRevocations(both.env), flushRevocations(both.env)]);
  check("two runs at once store one entry", two.every((x) => x.ok) && both.env.REVOCATION_LEDGER.objects.size === 1 && both.queue().length === 0, two);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
