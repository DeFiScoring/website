// Every client-report route × every person, through the real Worker
// (/api/v2/reports: #779 to #782, #816, #822). The expected answers are the
// role table of docs/data-contracts/reports-v2.md, written out by hand here.
//
// Each cell runs on a fresh copy of one invented client book. A person who may
// not use a route is refused, writes nothing, and reads nothing private; someone
// outside the book gets the same answer as for a book that never existed.
// A route added to the handler without a row here fails the suite.
// Synthetic accounts, no network.   node test/client-book-matrix.mjs
import fs from "node:fs";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { signSessionToken } from "../worker/lib/auth.js";
import * as B from "../worker/lib/pro/books.js";
import { runSchedules, issueRecheck } from "../worker/handlers/reports-v2.js";
import { createSchedule } from "../worker/lib/pro/schedules.js";
import { createGrant } from "../worker/lib/pro/distribution.js";
import { UNKNOWN_REASONS } from "../worker/lib/pro/release-gate.js";
import { approvalRecheck, createIssueJob, ed25519Signer, processIssueJob } from "../worker/lib/pro/issuance.js";

let pass = 0, fail = 0, cells = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)}`); };
globalThis.fetch = async () => { throw new Error("network disabled in test"); };
const ORIGIN = "https://defiscoring.com", KEY = "test-session-key", T = Date.now(), DAY = 864e5, SECRET = "PRIVATE-BOOK";
const iso = (ms) => new Date(ms).toISOString(), D = (c) => "sha256:" + c.repeat(64);

// expired: an analyst whose access ran out. removed: an analyst the owner took off the book. suspended: an analyst whose account is suspended.
const PEOPLE = ["owner", "analyst", "reviewer", "client", "expired", "removed", "stranger", "suspended"];
const FLAGS = { pro_reports: true, client_books: true, report_issuance: true, report_sharing: true, consent_center: true, report_sync: true };

async function world() {
  const db = new D1("./migrations"), run = (q, ...v) => db.db.prepare(q).run(...v), now = iso(T);
  for (const p of PEOPLE) {
    run("INSERT INTO users (id, primary_wallet, created_at, last_login_at, suspended_at) VALUES (?, NULL, 1, 1, ?)", p, p === "suspended" ? 5 : null);
    run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, NULL, ?, ?, ?)", "ses_" + p, p, T - DAY, T + DAY, T);
    run("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, 'plus', 'active', ?, 1, 1)", p, T + 40 * DAY);
  }
  const book = "bk_1", early = iso(T - 9 * DAY);
  await B.createBook(db, { book_id: book, org_id: "owner", owner_user_id: "owner", kind: "client", client_alias: SECRET, purpose: "client_review", now: early });
  for (const [p, role, end] of [["analyst", "analyst"], ["reviewer", "reviewer"], ["client", "client_viewer"], ["expired", "analyst", T - DAY], ["removed", "analyst"], ["suspended", "analyst"]]) {
    await B.grantMandate(db, { mandate_id: "md_" + p, book_id: book, user_id: p, role, purpose: "client_review", expires_at: iso(end || T + 30 * DAY), now: early });
  }
  await B.removeMember(db, { book_id: book, user_id: "removed", now });
  for (const scope of ["archive", "client_share"]) await B.recordConsent(db, { receipt_id: "co_" + scope, user_id: "owner", book_id: book, scope, text_digest: B.consentDigest(scope), now: early });
  for (const p of PEOPLE) await B.recordConsent(db, { receipt_id: "co_sync_" + p, user_id: p, book_id: null, scope: "sync", text_digest: B.consentDigest("sync"), now: early });
  const review = async (digest, to) => {
    const r = await B.openReview(db, { book_id: book, revision_digest: digest, manifest_digest: D("b"), author: "analyst", now });
    let v = 1;
    for (const [state, actor] of to) { const t = await B.transition(db, { review_id: r.review_id, to: state, actor, reason: null, expected_version: v++, now }); if (!t.ok) throw new Error("fixture review " + JSON.stringify(t)); }
    return r.review_id;
  };
  const objects = new Map();
  const r2 = { async put(k, bytes, meta) { objects.set(k, { bytes, sha256: meta.sha256 }); }, async head(k) { return objects.get(k) ?? null; }, async get(k) { return objects.get(k) ?? null; } };
  const signer = ed25519Signer("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "key_fixture");
  const issue = async (n, digest) => {
    const rv = await review(digest, [["submitted", "analyst"], ["approved", "reviewer"]]);
    const j = await createIssueJob(db, { org_id: "owner", idempotency_key: "job-000" + n, book_id: book, review_id: rv, revision_digest: digest, formats: ["json"], archive: true, now });
    await processIssueJob(db, j.job.id, { now, recheck: approvalRecheck(db), render: async () => new TextEncoder().encode(`{"n":${n}}`), r2, signer, charge: async () => {} });
    return db.db.prepare("SELECT artifact_id FROM pro_issued WHERE job_id = ?").get(j.job.id).artifact_id;
  };
  const ids = { book, open: await review(D("a"), [["submitted", "analyst"]]), copy: await issue(1, D("c")), copy2: await issue(2, D("e")) };
  ids.link = (await createGrant(db, { artifact_id: ids.copy, book_id: book, recipient_ref: SECRET, expires_at: iso(T + 7 * DAY), now, random: () => "t".repeat(43) })).grant_id;
  ids.schedule = "sc_1";
  await createSchedule(db, { schedule_id: ids.schedule, book_id: book, owner_user_id: "analyst", cadence: "monthly", tz: "UTC", template_id: "personal_risk_review", now });
  ids.draft = "dr_1";
  db.db.prepare("INSERT INTO pro_schedule_periods (schedule_id, schedule_version, book_id, period_key, cutoff, state, draft_id, created_at) VALUES (?, 1, ?, '2020-01', '2020-02-01T00:00:00.000Z', 'draft_created', ?, ?)").run(ids.schedule, book, ids.draft, now);
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, PRO_REPORT_FLAGS: JSON.stringify(FLAGS), PRO_CLIENT_BOOK_ACCOUNTS: '["owner"]', PRO_ISSUANCE_ACCOUNTS: '["owner"]', PRO_REPORTS_R2: r2 };
  const call = async (who, method, path, body, e = env) => {
    const res = await worker.fetch(new Request(ORIGIN + "/api/v2/reports/" + path, { method, headers: { origin: ORIGIN, "content-type": "application/json", ...(who ? { cookie: "ds_session=" + signSessionToken("ses_" + who, KEY) } : {}) },
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined }), e, { waitUntil() {}, passThroughOnException() {} });
    return { status: res.status, text: await res.text() };
  };
  const tables = db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name).filter((t) => t !== "sessions");
  const digest = () => JSON.stringify(tables.map((t) => db.db.prepare(`SELECT * FROM "${t}"`).all()));
  return { db, env, call, ids, digest, first: digest() };
}

/* Each row: path, body, then the answer for owner, analyst, reviewer, client, expired member, removed member and stranger.
   A suspended account and no session are 401 on every row. `own` marks a list that is the caller's own: 200 for everyone, and private text only for `sees`. */
const plan = { cadence: "weekly", tz: "UTC", template_id: "personal_risk_review" };
const ROWS = {
  "GET books": { path: "books", own: true, sees: ["owner", "analyst", "reviewer"] },
  "POST books": { path: "books", body: { client_alias: "New" }, want: [201, 403, 403, 403, 403, 403, 403] },
  "GET books/:id/members": { path: "books/{book}/members", want: [200, 403, 403, 403, 403, 404, 404] },
  "POST books/:id/members": { path: "books/{book}/members", body: { user_id: "stranger", role: "analyst", expires_at: iso(T + 9 * DAY) }, want: [201, 403, 403, 403, 403, 404, 404] },
  "DELETE books/:id/members/:ref": { path: "books/{book}/members/reviewer", want: [200, 403, 403, 403, 403, 404, 404] },
  "GET reviews": { path: "reviews", own: true, sees: ["reviewer"] },
  "POST books/:id/reviews": { path: "books/{book}/reviews", body: { revision_digest: D("7"), manifest_digest: D("8") }, want: [201, 201, 403, 403, 403, 404, 404] },
  // Arrives with #1652; a `later` row is used once the handler has its route.
  "GET books/:id/reviews": { later: true, path: "books/{book}/reviews", want: [200, 200, 200, 403, 403, 404, 404] },
  "GET reviews/:id": { path: "reviews/{open}", want: [200, 200, 200, 404, 404, 404, 404] },
  "POST reviews/:id/state": { path: "reviews/{open}/state", body: { to: "approved", expected_version: 2, revision_digest: D("a") }, want: [403, 403, 200, 404, 404, 404, 404] },
  "POST reviews/:id/opened": { path: "reviews/{open}/opened", body: { revision_digest: D("a"), manifest_digest: D("b") }, want: [200, 200, 200, 404, 404, 404, 404] },
  "GET books/:id/issued": { path: "books/{book}/issued", want: [200, 200, 200, 200, 403, 404, 404] },
  "GET issued/:id/links": { path: "issued/{copy}/links", want: [200, 403, 403, 403, 403, 404, 404] },
  "POST issued/:id/links": { path: "issued/{copy}/links", body: { expires_at: iso(T + 5 * DAY) }, want: [201, 403, 403, 403, 403, 404, 404] },
  "DELETE links/:id": { path: "links/{link}", want: [200, 404, 404, 404, 404, 404, 404] },
  "POST issued/:id/corrections": { path: "issued/{copy}/corrections", body: { kind: "correction", reason: "restated", replacement_id: "{copy2}" }, want: [201, 403, 403, 403, 403, 404, 404] },
  "GET schedules": { path: "schedules", own: true, sees: [] },
  "POST schedules": { path: "schedules", body: { ...plan, book_id: "{book}" }, want: [201, 201, 403, 403, 403, 403, 403] },
  "POST schedules/:id/state": { path: "schedules/{schedule}/state", body: { action: "pause" }, want: [404, 200, 404, 404, 404, 404, 404] },   // the schedule is the analyst's
  "GET drafts/:id": { path: "drafts/{draft}", want: [404, 200, 404, 404, 404, 404, 404] },   // and so is its draft
};
const source = fs.readFileSync(new URL("../worker/handlers/client-books.js", import.meta.url), "utf8");
const routes = [...source.slice(source.indexOf("const ROUTES = {")).matchAll(/^ {2}"((?:GET|POST|PUT|PATCH|DELETE) [^"]+)":/gm)].map((m) => m[1]);
for (const r of Object.keys(ROWS)) if (ROWS[r].later && !routes.includes(r)) delete ROWS[r];
check("every route of the handler has a row, and every row a route", routes.length > 0 && routes.slice().sort().join() === Object.keys(ROWS).sort().join(), [routes.filter((r) => !ROWS[r]), Object.keys(ROWS).filter((r) => !routes.includes(r))]);

const fill = (s, ids) => s.replace(/\{(\w+)\}/g, (_, k) => ids[k]);
const ask = (w, who, route, ids = w.ids, env) => { const r = ROWS[route]; return w.call(who, route.split(" ")[0], fill(r.path, ids), r.body && JSON.parse(fill(JSON.stringify(r.body), ids).replace(/"\{|\}"/g, '"')), env); };
const never = { book: "bk_z", open: "rv_z", copy: "art_z", copy2: "art_y", link: "gr_z", schedule: "sc_z", draft: "dr_z" };
const shared = await world();
const everyId = Object.values(shared.ids);
for (const [route, row] of Object.entries(ROWS)) {
  for (const who of [null, "suspended"]) {
    const r = await ask(shared, who, route); cells++;
    check(`${route} × ${who || "no session"}: 401, nothing written`, r.status === 401 && shared.digest() === shared.first, r);
  }
  for (const [i, who] of PEOPLE.slice(0, 7).entries()) {
    const want = row.own ? 200 : row.want[i], w = want < 300 ? await world() : shared, r = await ask(w, who, route);
    cells++;
    check(`${route} × ${who}: ${want}`, r.status === want, r);
    if (want >= 400) check(`${route} × ${who}: nothing written, nothing private shown`, w.digest() === w.first && !r.text.includes(SECRET), r);
    if (row.own && !row.sees.includes(who)) check(`${route} × ${who}: no private label`, !r.text.includes(SECRET), r);
    if (route.startsWith("GET") && ["removed", "stranger", "expired"].includes(who)) check(`${route} × ${who}: no id of the book or what is in it`, !everyId.some((x) => r.text.includes(`"${x}"`)), r);
    if (want === 404) { const z = await ask(w, who, route, never); check(`${route} × ${who}: the same answer as for something that never existed`, z.status === 404 && z.text === r.text, [r, z]); }
  }
  // The person who may use it, while the report tables cannot be read.
  const who = row.own ? "owner" : PEOPLE[row.want.findIndex((s) => s < 300)], w = await world(), real = w.db;
  const env = { ...w.env, HEALTH_DB: new Proxy(real, { get(t, p) { if (p === "prepare") return (sql) => { if (/\bpro_/.test(sql)) throw new Error("D1_ERROR " + SECRET); return t.prepare(sql); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } }) };
  const r = await ask(w, who, route, w.ids, env); cells++;
  check(`${route} × ${who}, storage down: an error without detail`, r.status >= 500 && !/D1_ERROR|PRIVATE/.test(r.text) && w.digest() === w.first, r);
}

/* The daily cron calls the recurring run through the real Worker and records what happened. */
{
  const w = await world(), pending = [], log = console.log, warn = console.warn, error = console.error;
  const cron = async (env) => {
    pending.length = 0; console.log = console.warn = console.error = () => {};
    try { await worker.scheduled({ cron: "17 3 * * *", scheduledTime: T }, env, { waitUntil: (p) => pending.push(p) }); await Promise.all(pending); } finally { Object.assign(console, { log, warn, error }); }
    return w.db.db.prepare("SELECT outcome FROM job_runs WHERE job = 'report-drafts' ORDER BY rowid DESC LIMIT 1").get()?.outcome;
  };
  const drafts = () => w.db.db.prepare("SELECT COUNT(*) AS n FROM pro_schedule_periods WHERE draft_id IS NOT NULL").get().n, before = drafts();
  const broken = { ...w.env, HEALTH_DB: new Proxy(w.db, { get(t, p) { if (p === "prepare") return (sql) => { if (/FROM pro_consent_receipts\b/.test(sql)) throw new Error("D1_ERROR"); return t.prepare(sql); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } }) };
  const off = await cron({ ...w.env, PRO_REPORT_FLAGS: "{}" }), none = drafts() - before, bad = await cron(broken), still = w.db.db.prepare("SELECT state FROM pro_schedules").get().state;
  const on = await cron(w.env), made = drafts() - before; await cron(w.env);
  check("daily cron: skipped while the switch is off, failed when a permission cannot be read, one draft once it can, none for a repeat",
    off === "skipped" && none === 0 && bad === "failed" && still === "active" && on === "ok" && made === 1 && drafts() - before === 1, { off, none, bad, still, on, made, end: drafts() - before });
}

/* The daily run and the issue queue, while one permission table cannot be read: unknown is not refused. */
for (const [table, what] of [["pro_consent_receipts", "consents"], ["subscriptions", "plans"], ["pro_mandates", "roles"]]) {
  const w = await world(), real = w.db, T2 = iso(T + 1000);
  w.db.db.prepare("UPDATE pro_schedules SET book_id = ? WHERE schedule_id = ?").run(w.ids.book, w.ids.schedule);
  const env = { ...w.env, HEALTH_DB: new Proxy(real, { get(t, p) { if (p === "prepare") return (sql) => { if (new RegExp(`FROM ${table}\\b`).test(sql)) throw new Error("D1_ERROR"); return t.prepare(sql); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } }) };
  const out = await runSchedules(env, T2), s = real.db.prepare("SELECT state, paused_reason FROM pro_schedules").get(), again = await runSchedules(w.env, T2);
  check(`recurring run, ${what} unreadable: the schedule stays active and the next run makes the draft`, out.paused === 0 && out.failed === 1 && s.state === "active" && s.paused_reason === null && again.created === 1, [out, s, again]);
  const job = real.db.prepare("SELECT * FROM pro_issue_jobs LIMIT 1").get(), verdict = await issueRecheck(env, T2)(job);
  check(`issue queue, ${what} unreadable: the job is tried again, not denied`, verdict.ok === false && UNKNOWN_REASONS.includes(verdict.reason) && (await issueRecheck(w.env, T2)(job)).ok === true, verdict);
}

/* Replays and races of one change. */
{
  const w = await world(), a = await ask(w, "reviewer", "POST reviews/:id/state"), after = w.digest(), b = await ask(w, "reviewer", "POST reviews/:id/state");
  check("the same approval sent twice counts once", a.status === 200 && b.status === 409 && w.digest() === after, [a, b]);
  const x = await world(), c = await ask(x, "owner", "POST issued/:id/corrections"), mid = x.digest(), d = await ask(x, "owner", "POST issued/:id/corrections");
  check("the same correction sent twice counts once", c.status === 201 && d.status === 409 && x.digest() === mid, [c, d]);
  const y = await world(), [e, f] = await Promise.all([ask(y, "owner", "DELETE books/:id/members/:ref"), ask(y, "reviewer", "POST reviews/:id/state")]);
  const g = await ask(y, "reviewer", "GET reviews/:id");
  check("a reviewer removed while deciding: the decision stands once or is refused, and they read nothing after", e.status === 200 && [200, 404, 409].includes(f.status) && g.status === 404, [e, f, g]);
}
console.log(`\n${cells} cells over ${routes.length} routes. ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
