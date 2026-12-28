// Keys, connections, quota, batches and receipts of the /v2 API in D1 (#797-#800, #867).
// The proposed tables (docs/data-contracts/distribution-storage.sql) on top of every migration
// on main, once in node:sqlite and once in the D1 of a local workerd. Synthetic only, offline.
//   node test/distribution-store-d1.mjs [--sqlite-only]
import fs from "node:fs";
import path from "node:path";
import { D1 } from "./d1.mjs";
import * as S from "../worker/lib/distribution-store-d1.js";
import * as E from "../worker/lib/distribution-events.js";
import { findCredentials } from "../worker/lib/dev-keys.js";
import { customerQuotaId, routeV2 } from "../worker/lib/ratings-v2.js";
import { createMcpServer } from "../worker/mcp/server.js";
import { buildStore, T0 } from "./fixtures/distribution/store.mjs";

const SQL = fs.readFileSync("docs/data-contracts/distribution-storage.sql", "utf8");
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, RESOURCE = "https://mcp.example.test/mcp";
let pass = 0, fail = 0, where = "";
const check = (name, cond, detail) => { cond ? pass++ : fail++; if (!cond) console.log(`FAIL  [${where}] ${name}  →  ${JSON.stringify(detail)?.slice(0, 500)}`); };
const random = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
const refused = async (p, re) => { try { await p; return false; } catch (e) { return re.test(String(e?.message)); } };

async function suite(db) {
  const now = T0 + 2 * HOUR, pepper = random(24), member = new Set(["usr_dev", "usr_admin", "usr_b"]);
  const isActiveMember = async (_, user) => member.has(user), isKeyAdmin = async (tenant, actor) => tenant === "ten_a" && actor === "usr_admin";
  for (const u of ["usr_dev", "usr_admin", "usr_b"]) await db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)").bind(u, "0x" + u.length.toString().repeat(20) + random(10)).run();
  const count = async (table, w = "1=1", ...v) => Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${w}`).bind(...v).first()).n);
  const { S: ID, EX104, store } = buildStore();
  // The fixture's own tenant and book, so the resolver can read.
  const TEN = store.books.get("book_north").tenant, admin = async (tenant, actor) => tenant === TEN && actor === "usr_admin";
  const req = (o = {}) => ({ tenant: TEN, env: "sandbox", scopes: ["ratings:read", "evidence:read", "stress:run"], books: ["book_north"], tenantBooks: ["book_north"], expires_at: now + 30 * DAY, label: "test", created_by: "usr_dev", ...o });
  const at = (o = {}) => ({ now, random, pepper, actor: "usr_dev", ...o });
  const issue = async (o) => S.confirmKey(db, (await S.draftKey(db, req(o), { now, random })).draft_id, at());
  const auth = (raw, t = now) => S.authenticateKey(db, raw, { now: t, pepper, isActiveMember });

  /* ---------- keys ---------- */
  const d = await S.draftKey(db, req(), { now, random });
  const both = await Promise.all([S.confirmKey(db, d.draft_id, at()), S.confirmKey(db, d.draft_id, at())]);
  check("a draft confirmed twice at once gives one key", both.filter((r) => r.ok).length === 1 && both.some((r) => r.code === "no_draft") && await count("distribution_keys") === 1, both.map((r) => r.code ?? "ok"));
  const one = both.find((r) => r.ok);
  check("the key opens what it was given, and nothing more", (await auth(one.raw)).auth?.tenant === TEN && (await auth("dfs_sbx_" + "0".repeat(40))).code === "unauthenticated" && (await auth(null)).code === "unauthenticated");
  const dump = JSON.stringify(await Promise.all(["distribution_keys", "distribution_drafts"].map(async (t) => (await db.prepare(`SELECT * FROM ${t}`).all()).results)));
  check("no key is stored, only its hash", !dump.includes(one.raw) && !findCredentials(dump).length);
  const cancelled = await S.draftKey(db, req(), { now, random });
  check("only its author cancels a draft, and then it issues nothing", !(await S.cancelDraft(db, cancelled.draft_id, "usr_b")).cancelled && (await S.cancelDraft(db, cancelled.draft_id, "usr_dev")).cancelled && (await S.confirmKey(db, cancelled.draft_id, at())).code === "no_draft");
  const late = await S.draftKey(db, req(), { now, random });
  check("a draft ends after ten minutes", (await S.confirmKey(db, late.draft_id, at({ now: now + 11 * MIN }))).code === "draft_expired" && await count("distribution_drafts") === 0);
  check("production needs an approval, in the code and in the table", (await S.draftKey(db, req({ env: "production" }), { now, random })).code === "production_needs_approval"
    && await refused(db.prepare("INSERT INTO distribution_keys (key_id, tenant, env, hash, prefix, label, scopes_json, books_json, created_by, created_at, expires_at) VALUES ('key_x', 't', 'production', ?, 'dfs_prd_', '', '[]', '[]', 'usr_dev', 1, 2)").bind("0".repeat(64)).run(), /CHECK/i));

  const stranger = await S.revokeKey(db, one.key.key_id, at({ actor: "usr_b", isKeyAdmin: admin })), broken = await S.rotateKey(db, one.key.key_id, at({ actor: "usr_admin", overlap_ms: 0, isKeyAdmin: async () => { throw new Error("down"); } }));
  check("a stranger, or a role that cannot be read, finds no key", stranger.code === "not_found" && broken.code === "not_found" && (await auth(one.raw)).ok, [stranger, broken]);
  const spins = await Promise.all([1, 2, 3].map(() => S.rotateKey(db, one.key.key_id, at({ actor: "usr_admin", overlap_ms: 2 * MIN, isKeyAdmin: admin }))));
  const next = spins.find((r) => r.ok);
  check("three rotations at once give one new key and one journal row", spins.filter((r) => r.ok).length === 1 && await count("distribution_keys") === 2 && await count("distribution_revocations", "rotated_to IS NOT NULL") === 1, spins.map((r) => r.code ?? "ok"));
  check("the old key works for the overlap only", (await auth(one.raw, now + MIN)).ok && (await auth(one.raw, now + 2 * MIN)).code === "expired" && (await auth(next.raw, now + 2 * MIN)).code !== "expired");
  await Promise.all([1, 2].map(() => S.revokeKey(db, next.key.key_id, at({ actor: "usr_admin", isKeyAdmin: admin }))));
  check("a revoked key is refused by the next request, with one journal row", (await auth(next.raw)).code === "revoked" && await count("distribution_revocations", "target_id = ? AND revoked_at IS NOT NULL", next.key.key_id) === 1);
  check("an end cannot be taken back or moved later", await refused(db.prepare("UPDATE distribution_keys SET revoked_at = NULL WHERE key_id = ?").bind(next.key.key_id).run(), /can only be ended/) && await refused(db.prepare("UPDATE distribution_keys SET scopes_json = '[\"x\"]'").run(), /can only be ended/)
    && await refused(db.prepare("DELETE FROM distribution_revocations").run(), /append-only/));
  const third = await issue();
  member.delete("usr_dev");
  check("a key ends with its author's membership", (await auth(third.raw)).code === "permission_lost");
  member.add("usr_dev");
  check("the list shows no hash", (await S.listKeys(db, TEN)).length === 3 && !JSON.stringify(await S.listKeys(db, TEN)).includes("hash") && !(await S.listKeys(db, "ten_other")).length);

  /* ---------- quota ---------- */
  const q = S.quotaIn(db, { limitPerDay: 5 }), id = customerQuotaId({ tenant: TEN, env: "sandbox" });
  const tries = await Promise.all(Array.from({ length: 12 }, () => q.consume({ quota_id: id, now })));
  check("twelve calls at once against a limit of five: five pass, and the count is five", tries.filter((r) => r.ok).length === 5 && (await S.usageSeries(db, id, ["2026-12-15"]))[0].requests === 5, tries);
  check("the refusal says when to come back", tries.filter((r) => !r.ok).every((r) => r.retry_after_s === 10 * 3600));
  check("another customer and another day have their own count", (await q.consume({ quota_id: "other", now })).ok && (await q.consume({ quota_id: id, now: now + DAY })).ok);
  check("a day without a record is unknown, not 0", (await S.usageSeries(db, id, ["2026-12-01"]))[0].reason === "not_recorded");
  check("a limit of 0, or more units than are left, counts nothing", !(await S.quotaIn(db, { limitPerDay: 0 }).consume({ quota_id: "z", now })).ok && !(await q.consume({ quota_id: "z", now, units: 6 })).ok && await count("distribution_usage", "quota_id = 'z'") === 0);

  /* ---------- connections, through the real MCP server ---------- */
  const terms = { tenant: { id: TEN }, user: "usr_dev", host: { id: "host_1", name: "Test host" }, books: ["book_north"], scopes: ["rating:read", "stress:run"], expires_at: now + DAY, now, random, ownedBooks: ["book_north"] };
  const connect = async (o = {}) => S.confirmGrant(db, (await S.proposeGrant(db, { ...terms, ...o })).proposal_id, { user: "usr_dev", now, random, resource: RESOURCE });
  const p = await S.proposeGrant(db, terms), twice = await Promise.all([1, 2].map(() => S.confirmGrant(db, p.proposal_id, { user: "usr_dev", now, random, resource: RESOURCE })));
  const g = twice.find((r) => r.ok);
  check("one consent confirmed twice at once gives one connection", twice.filter((r) => r.ok).length === 1 && await count("distribution_grants") === 1, twice.map((r) => r.code ?? "ok"));
  check("somebody else cannot confirm it", (await S.confirmGrant(db, (await S.proposeGrant(db, terms)).proposal_id, { user: "usr_b", now, random, resource: RESOURCE })).code === "not_proposal_owner");
  const ask = async (token, { limit = 100, during = async () => {}, on = db, resource = RESOURCE, name = "stress_position", args = { position: ID.position, shock_pct: "-15" } } = {}) => {
    const session = S.grantSession(on, resource), quota = S.quotaIn(on, { limitPerDay: limit });
    const server = createMcpServer({ resource, authorizationServers: [], allowedOrigins: [], store, grants: session.grants, tenants: new Map([[TEN, { id: TEN, strict: false }]]), now: () => now, mayRead: async () => true,
      refresh: session.refresh, count: async (use) => { const r = await quota.consume({ quota_id: "mcp:" + use.quota_id, now }); await during(); return r; } });
    const res = await server.fetch(new Request(RESOURCE, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
    const body = await res.json();
    await session.flush();
    return { status: res.status, data: body.result?.structuredContent, body };
  };
  const token = g.token_for_oauth_layer, first = await ask(token);
  const rest = await (await routeV2(new Request("https://x.invalid/v2/stress", { method: "POST", body: JSON.stringify({ position: ID.position, shock_pct: "-15" }) }), { store, ctxFor: () => ({ now, auth: { tenant: TEN, key_id: "k", env: "sandbox", scopes: ["stress:run"], books: ["book_north"] }, quota: { consume: () => ({ ok: true }) } }) })).json();
  check("a stored connection gets the same answer as REST: 1.0625", first.data?.health_factor?.value === "1.0625" && JSON.stringify(first.data) === JSON.stringify(rest), first);
  const log = await S.listActivity(db, "usr_dev", now);
  check("what left the account is recorded, without a value or the token", log.length === 1 && log[0].tool === "stress_position" && log[0].outcome === "ok" && log[0].fields > 0 && !/1\.0625|mcp_|subj_/.test(JSON.stringify(log)) && !(await S.listActivity(db, "usr_b", now)).length, log);
  check("a token for one resource opens no other", (await ask(token, { resource: "https://other.example.test/mcp" })).status === 401);
  const spent = await ask(token, { limit: 1 });
  check("a spent quota gives a typed refusal and no value", spent.data?.error?.code === "quota_exhausted" && !/1\.0625/.test(JSON.stringify(spent)), spent);
  const mid = await ask(token, { during: () => S.revokeGrant(db, g.grant_id, { user: "usr_dev", now }) });
  check("a connection ended while its call is being counted gets nothing", mid.status === 401 && !/1\.0625/.test(JSON.stringify(mid)), mid);
  check("and stays ended", (await ask(token)).status === 401 && (await S.listGrants(db, "usr_dev", now))[0].state === "revoked" && (await S.revokeGrant(db, g.grant_id, { user: "usr_b", now })).code === "not_found");
  const g2 = await connect(), down = { prepare() { throw new Error("D1 down"); }, batch() { throw new Error("D1 down"); } };
  const dark = await createMcpServer({ resource: RESOURCE, authorizationServers: [], allowedOrigins: [], store, grants: S.grantSession(down, RESOURCE).grants, refresh: S.grantSession(down, RESOURCE).refresh, tenants: new Map(), now: () => now, mayRead: async () => true })
    .fetch(new Request(RESOURCE, { method: "POST", headers: { authorization: `Bearer ${g2.token_for_oauth_layer}` }, body: "{}" }));
  check("a database that cannot be read is 503, not a refused token", dark.status === 503);
  const lost = await ask(g2.token_for_oauth_layer, { during: () => { throw new Error("count lost"); } });
  check("a call that cannot be counted is not answered", lost.data?.error?.code === "quota_unavailable", lost);

  /* ---------- restore ---------- */
  const journal = await S.readRevocations(db);
  // As a restore from an older backup would leave it: the guard is lifted only to build that state.
  for (const t of ["distribution_keys_only_end", "distribution_grants_only_end", "distribution_revocations_no_delete"]) await db.prepare(`DROP TRIGGER ${t}`).run();
  await db.batch([db.prepare("UPDATE distribution_keys SET revoked_at = NULL, rotated_to = NULL, expires_at = ?").bind(now + 30 * DAY), db.prepare("UPDATE distribution_grants SET revoked_at = NULL"), db.prepare("DELETE FROM distribution_revocations")]);
  check("the old backup alone would open them again", (await auth(next.raw)).ok && (await ask(token)).status === 200);
  check("without a journal nothing is claimed", (await S.reapplyRevocations(db, null)).code === "revocations_unavailable");
  const again = await S.reapplyRevocations(db, journal);
  check("the journal ends every one of them again", again.reapplied === 3 && (await auth(next.raw)).code === "revoked" && (await auth(one.raw, now + 2 * MIN)).code === "expired" && (await ask(token)).status === 401, again);
  check("a second pass changes nothing and adds no row", (await S.reapplyRevocations(db, journal)).reapplied === 0 && (await S.readRevocations(db)).length === journal.length);

  /* ---------- batches ---------- */
  const ctx = { auth: { tenant: TEN, key_id: "key_1", env: "sandbox", scopes: ["ratings:read"], books: ["book_north"] }, now: now + 2 * DAY };
  store.publication.checked_at = ctx.now;
  const rows = [["asset", ID.asset], ["protocol", ID.protocol], ["position", ID.otherBookPosition], ["asset", ID.asset]].map(([kind, subject]) => ({ kind, subject }));
  const make = (idempotency_key, r = rows) => S.createBatch(db, { user: "usr_dev", tenant: TEN, key_id: "key_1", idempotency_key, rows: r, now: ctx.now });
  const run = (job, o = {}) => S.runBatch(db, job, { ctx, store, limitPerDay: 100, commitId: () => random(8), ...o });
  const used = async () => (await S.usageSeries(db, id, ["2026-12-17"]))[0].requests ?? 0;
  const made = await Promise.all([make("a"), make("a")]), job = made[0].job.job_id;
  check("the same batch sent twice at once is one job", made.every((r) => r.ok && r.job.job_id === job) && made.filter((r) => r.replayed).length === 1 && (await make("a", rows.slice(1))).code === "idempotency_conflict", made);
  const crash = await refused(run(job, { interrupt: (i) => { if (i === 2) throw new Error("crash"); } }), /crash/);
  check("a crash after two rows leaves two rows and two charges", crash && await used() === 2 && await count("distribution_batch_rows", "job_id = ? AND outcome IS NOT NULL", job) === 2, await used());
  const race = await Promise.all([run(job), run(job), run(job)]);
  const billed = await count("distribution_batch_rows", "job_id = ? AND billed = 1", job);
  check("three runners finish it once: three billed rows, three charges, no forbidden row", race.every((r) => r.ok) && race.some((r) => r.job.state === "complete") && billed === 3 && await used() === 3, [race.map((r) => r.job?.state), billed, await used()]);
  const page = await S.readBatch(db, job, { auth: ctx.auth, store, now: ctx.now });
  check("the results: a rating, a gap, a denied row without content", page.rows.map((r) => r.outcome).join() === "good,partial,denied,good" || page.rows.map((r) => r.outcome).join() === "partial,partial,denied,partial", page.rows?.map((r) => r.outcome));
  check("the denied row holds nothing", page.rows[2].result === undefined && !(await db.prepare("SELECT result_json FROM distribution_batch_rows WHERE job_id = ? AND i = 2").bind(job).first()).result_json);
  check("another tenant finds no batch, and an expired one is gone", (await S.readBatch(db, job, { auth: { ...ctx.auth, tenant: "ten_b" }, store, now: ctx.now })).code === "not_found" && (await S.readBatch(db, job, { auth: ctx.auth, store, now: ctx.now + DAY })).code === "expired");
  const b = (await make("b")).job.job_id, short = await run(b, { limitPerDay: 4 });
  check("a batch stops at the daily limit, keeps what it has and can go on", short.paused === "quota_exhausted" && short.job.cursor === 1 && await used() === 4 && (await run(b)).job.state === "complete" && await used() === 6, [short, await used()]);
  const c = (await make("c")).job.job_id, stopped = await run(c, { interrupt: (i) => i === 1 && S.cancelBatch(db, c, { tenant: TEN }) });
  check("cancelled while a row is being read: that row is neither stored nor billed", stopped.job.state === "cancelled" && stopped.job.counts.cancelled === 3 && await used() === 7, [stopped, await used()]);
  const f = (await make("f")).job.job_id;
  await run(f, { ctx: { ...ctx, recipient: "host_1" }, maxRows: 1 });
  check("a batch cannot change its recipient", (await run(f, { ctx: { ...ctx, recipient: "host_2" } })).code === "recipient_mismatch");

  const h = (await make("h")).job.job_id;
  await run(h, { ctx: { ...ctx, recipient: "host_1" }, maxRows: 1, interrupt: () => db.prepare("UPDATE distribution_batches SET recipient = 'host_2' WHERE job_id = ?").bind(h).run() });
  check("a row read for one recipient is not stored for another", await count("distribution_batch_rows", "job_id = ? AND outcome IS NOT NULL", h) === 0);

  /* ---------- receipts ---------- */
  const event = E.makeEvent({ type: "rating.corrected", subject: ID.asset, seq: 1, prev_seq: null, revision: "rev-a-2", at: now }), secret = random(16);
  let sent = 0;
  const send = (o = {}) => S.deliverEvent(db, { tenant: { id: TEN, strict: false, endpoint: "https://receiver.example.test" }, event, secret, now, transport: async () => { sent++; return { status: 503 }; }, ...o });
  await Promise.all([send(), send(), send()]);
  check("three senders at once call the receiver once", sent === 1 && (await S.receiptOf(db, TEN, event.id)).disposition === "retry_scheduled", sent);
  await send(); await send({ now: now + 31_000, transport: async () => { sent++; return { status: 200 }; } }); await send({ now: now + HOUR });
  const receipt = await S.receiptOf(db, TEN, event.id);
  check("it waits for its time, then delivers once and never again", sent === 2 && receipt.disposition === "delivered" && receipt.attempts === 2 && !JSON.stringify(receipt).includes("rev-a-2"), receipt);
  await send({ tenant: { id: "ten_strict", strict: true }, transport: async () => { sent++; return { status: 200 }; } });
  check("a strict customer gets no outside call", sent === 2 && (await S.receiptOf(db, "ten_strict", event.id)).disposition === "suppressed_strict");

  /* ---------- clean-up and erasure ---------- */
  await S.draftKey(db, req(), { now, random });
  const kept = await count("distribution_activity");
  check("activity older than 90 days is not shown, even before it is deleted", (await S.listActivity(db, "usr_dev", now + 90 * DAY - 1)).length > 0 && (await S.listActivity(db, "usr_dev", now + 90 * DAY)).length === 0);
  const early = await S.pruneDistribution(db, now + 90 * DAY - 1), due = await S.pruneDistribution(db, now + 90 * DAY);
  check("activity goes at 90 days, not before; drafts and expired batches go", kept > 0 && early.activity === 0 && due.activity === kept && early.batches === 5 && await count("distribution_batch_rows") === 0 && await count("distribution_drafts") === 0, [kept, early, due]);
  check("ends are never cleaned up", (await S.readRevocations(db)).length === journal.length);
  await db.prepare("DELETE FROM users WHERE id = 'usr_dev'").run();
  check("deleting the account removes its keys and connections, and not the key an administrator issued by rotating", await count("distribution_keys", "created_by = 'usr_dev'") === 0 && await count("distribution_keys", "created_by = 'usr_admin'") === 1 && await count("distribution_grants") === 0 && (await auth(third.raw)).code === "unauthenticated");
}

where = "node:sqlite";
const local = new D1("migrations");
local.db.exec(SQL);
await suite(local);

if (!process.argv.includes("--sqlite-only")) {
  where = "workerd D1";
  const H = await import("../scripts/workerd-harness.mjs");
  const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
  const mf = new Miniflare(convertV4MiniflareOptions({ ...H.OFFLINE_RUNTIME_OPTIONS, name: "distribution-store", modules: true, script: "export default { fetch() { return new Response() } }", compatibilityDate: H.readProdConfig().compatibility_date, d1Databases: ["DB"] }));
  try {
    const db = await mf.getD1Database("DB");
    await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, primary_wallet TEXT, created_at INTEGER, last_login_at INTEGER)").run();
    // D1 takes one statement at a time; a trigger holds a ";" of its own.
    for (const s of SQL.replace(/--.*$/gm, "").match(/CREATE TRIGGER[\s\S]*?END;|CREATE [\s\S]*?;/g)) await db.prepare(s.trim()).run();
    await suite(db);
  } finally { await mf.dispose(); }
}
console.log(`distribution-store-d1: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
