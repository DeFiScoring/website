// The client-report workflow through the real router (#779, #780, #781, #782): book, members, review, issue, link,
// correction, removal and recurring drafts, over the real migrations. Synthetic accounts; no network.
// node test/client-books.mjs
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { createSession, signSessionToken } from "../worker/lib/auth.js";
import { runSchedules } from "../worker/handlers/reports-v2.js";
import { LIMITS } from "../worker/handlers/client-books.js";
import { consentDigest, transition } from "../worker/lib/pro/books.js";
import { approvalRefusal } from "../worker/lib/pro/release-gate.js";
import { approvalRecheck, createIssueJob, ed25519Signer, processIssueJob, verifyIssued } from "../worker/lib/pro/issuance.js";
import * as schedules from "../worker/lib/pro/schedules.js";
import { D1ReviewTelemetryStore } from "../worker/lib/risk/review-telemetry-d1.js";
import { expireReviewTelemetry, memberTelemetryDeletes, pseudonym } from "../worker/lib/risk/review-telemetry-writer.js";
import { eraseAccountRiskData } from "../worker/lib/account-delete.js";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + (JSON.stringify(detail) ?? "").slice(0, 600)}`); };
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

const db = new D1("./migrations");
const run = (sql, ...a) => db.db.prepare(sql).run(...a);
const one = (sql, ...a) => db.db.prepare(sql).get(...a);
const T = Date.now(), DAY = 864e5, iso = (ms) => new Date(ms).toISOString();
for (const [uid, tier] of [["u-owner", "plus"], ["u-analyst", "pro"], ["u-reviewer", "pro"], ["u-client", null], ["u-stranger", "plus"]]) {
  run("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)", uid, T, T);
  if (tier) run("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, ?, 'active', ?, ?, ?)", uid, tier, T + 40 * DAY, T, T);
}
const seen = [];
const spy = new Proxy(db, { get(t, p) { if (p === "prepare") return (sql) => { seen.push(sql); return t.prepare(sql); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } });
const objects = new Map(), digests = new Map();
const r2 = { async put(k, bytes, meta) { objects.set(k, bytes); digests.set(k, meta.sha256); }, async head(k) { return objects.has(k) ? { sha256: digests.get(k) } : null; }, async get(k) { return objects.has(k) ? { bytes: objects.get(k) } : null; } };
const queued = [];
const ORIGIN = "https://defiscoring.com";
const ALL = { pro_reports: true, client_books: true, report_issuance: true, report_sharing: true, consent_center: true, report_sync: true };
const base = { HEALTH_DB: spy, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN };
const env = { ...base, PRO_REPORT_FLAGS: JSON.stringify(ALL), PRO_CLIENT_BOOK_ACCOUNTS: '["u-owner"]', PRO_ISSUANCE_ACCOUNTS: '["u-owner"]', PRO_REPORTS_R2: r2, PRO_REPORTS_QUEUE: { async send(m) { queued.push(m); } } };
const cookies = {};
for (const uid of ["u-owner", "u-analyst", "u-reviewer", "u-client", "u-stranger"]) {
  const s = await createSession(env, { userId: uid, walletAddress: null, request: new Request(ORIGIN + "/") });
  cookies[uid] = "ds_session=" + signSessionToken(s.id, "k");
}
async function call(uid, method, path, body, { e = env, auth, origin = ORIGIN } = {}) {
  const res = await worker.fetch(new Request(ORIGIN + "/api/v2/reports" + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...(origin && { origin }), ...(uid && { cookie: cookies[uid] }), ...(auth && { authorization: `Bearer ${auth}` }), ...(body !== undefined && { "content-type": "application/json" }) } }), e, { waitUntil() {}, passThroughOnException() {} });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* a file */ }
  return { status: res.status, body: json, text, headers: res.headers };
}
const D = (c) => "sha256:" + c.repeat(64);
const errs = (rs) => rs.map((r) => `${r.status} ${r.body?.error}`);

// ── off by default ──────────────────────────────────────────────────────────
{
  const paths = [["GET", "/books"], ["POST", "/books", {}], ["GET", "/reviews"], ["GET", "/issued/x/links"], ["POST", "/issued/x/corrections", {}], ["DELETE", "/links/x"], ["GET", "/schedules"], ["POST", "/schedules", {}], ["GET", "/drafts/x"]];
  seen.length = 0;
  const rs = [];
  for (const [m, p, b] of paths) rs.push(await call("u-owner", m, p, b, { e: base }));
  check("with the switches off, every route is 404 feature_disabled and no Pro table is read", rs.every((r) => r.status === 404 && r.body.error === "feature_disabled") && !seen.some((s) => /\bpro_/.test(s)), errs(rs));
  check("signed out: 401", (await call(null, "GET", "/books")).status === 401, null);
  check("another site cannot post", (await call("u-owner", "POST", "/books", { client_alias: "x" }, { origin: "https://evil.example" })).status === 403, null);
  seen.length = 0;
  check("the recurring run does nothing while its switch is off", (await runSchedules(base)).skipped === true && seen.length === 0, seen);
}

// ── book and members ────────────────────────────────────────────────────────
const noGrant = await call("u-stranger", "POST", "/books", { client_alias: "Mine" });
check("a plan alone does not open a client book", noGrant.status === 403 && noGrant.body.error === "grant_missing", noGrant.body);
check("an unset account list lets nobody in", (await call("u-owner", "POST", "/books", { client_alias: "x" }, { e: { ...env, PRO_CLIENT_BOOK_ACCOUNTS: undefined } })).body.error === "grant_missing", null);
check("a blank, overlong or hidden-character label is refused", (await Promise.all(["", " ", "x".repeat(81), "a\u0000b", 7].map((client_alias) => call("u-owner", "POST", "/books", { client_alias })))).every((r) => r.body.error === "invalid_alias"), null);
const made = await call("u-owner", "POST", "/books", { client_alias: "Synthetic client" });
const BOOK = made.body.book.book_id;
const add = (user_id, role, days = 30, by = "u-owner") => call(by, "POST", `/books/${BOOK}/members`, { user_id, role, expires_at: iso(T + days * DAY) });
const added = [await add("u-analyst", "analyst"), await add("u-reviewer", "reviewer"), await add("u-client", "client_viewer")];
check("the owner opens a book and adds an analyst, a reviewer and a client", made.status === 201 && added.every((r) => r.status === 201), [made.body, ...added.map((r) => r.body)]);
const badMembers = [await add("u-ghost", "analyst"), await add("u-analyst", "owner"), await add("u-owner", "reviewer"), await add("u-analyst", "analyst", -1), await add("u-stranger", "analyst", 30, "u-analyst"), await add("u-owner", "reviewer", 30, "u-stranger")];
check("an unknown person, an owner role, the owner, a past date, a non-owner and a stranger are refused", JSON.stringify(badMembers.map((r) => r.body.error)) === JSON.stringify(["member_not_found", "invalid_role", "owner_role_fixed", "invalid_expiry", "role_not_permitted", "not_found"]), errs(badMembers));
const lists = Object.fromEntries(await Promise.all(["u-owner", "u-client", "u-stranger"].map(async (u) => [u, (await call(u, "GET", "/books")).body.books])));
check("each person sees only their books; the client does not see the owner's label", lists["u-owner"][0].client_alias === "Synthetic client" && lists["u-client"].length === 1 && lists["u-client"][0].client_alias === null && lists["u-stranger"].length === 0, lists);

// ── review ──────────────────────────────────────────────────────────────────
const open = await call("u-analyst", "POST", `/books/${BOOK}/reviews`, { revision_digest: D("a"), manifest_digest: D("b") });
const RV = open.body.review.review_id;
const state = (uid, to, v, extra = {}, rv = RV, dig = D("a")) => call(uid, "POST", `/reviews/${rv}/state`, { to, expected_version: v, revision_digest: dig, ...extra });
check("an analyst opens a review of one exact revision; opening it again changes nothing", open.status === 201 && (await call("u-analyst", "POST", `/books/${BOOK}/reviews`, { revision_digest: D("a"), manifest_digest: D("b") })).status === 200, open.body);
check("the same revision cannot be opened with other contents", (await call("u-analyst", "POST", `/books/${BOOK}/reviews`, { revision_digest: D("a"), manifest_digest: D("c") })).body.error === "manifest_differs", null);
check("a reviewer or client cannot open one; a stranger learns nothing", JSON.stringify(errs(await Promise.all(["u-reviewer", "u-client", "u-stranger"].map((u) => call(u, "POST", `/books/${BOOK}/reviews`, { revision_digest: D("d"), manifest_digest: D("b") }))))) === JSON.stringify(["403 role_not_permitted", "403 role_not_permitted", "404 not_found"]), null);
check("submitting works once per version", (await state("u-analyst", "submitted", 1)).body.state === "submitted" && (await state("u-analyst", "submitted", 1)).status === 409, null);
check("the reviewer finds it in their inbox and the client does not", (await call("u-reviewer", "GET", "/reviews")).body.reviews.some((r) => r.review_id === RV) && (await call("u-client", "GET", "/reviews")).body.reviews.length === 0, null);
const noVersion = await call("u-reviewer", "POST", `/reviews/${RV}/state`, { to: "approved", revision_digest: D("a") });
check("an approval must name the version and the revision on screen", noVersion.body.error === "expected_version_required" && (await state("u-reviewer", "approved", 2, {}, RV, D("9"))).body.error === "different_revision", noVersion.body);
check("a rejection needs a reason; the author cannot approve", (await state("u-reviewer", "rejected", 2)).body.error === "reason_required" && (await state("u-analyst", "approved", 2)).status === 403, null);
const tooSoon = await call("u-owner", "POST", "", { idempotency_key: "issue-0001", book_id: BOOK, review_id: RV, formats: ["json"], archive: true });
check("nothing can be issued before approval", tooSoon.status === 409 && tooSoon.body.error === "approval_required", tooSoon.body);
const race = await Promise.all([state("u-reviewer", "approved", 2), state("u-reviewer", "changes_requested", 2, { reason: "Check the debt" })]);
check("two decisions on one version: exactly one stands", race.filter((r) => r.status === 200).length === 1 && race.some((r) => r.status === 409), race.map((r) => r.body));
if (one("SELECT state FROM pro_reviews WHERE review_id = ?", RV).state !== "approved") { await state("u-analyst", "submitted", 3); await state("u-reviewer", "approved", 4); }
const seenReview = await call("u-owner", "GET", `/reviews/${RV}`);
check("the owner sees the review and its full history; a stranger gets 404", seenReview.body.review.state === "approved" && seenReview.body.history.length >= 2 && (await call("u-stranger", "GET", `/reviews/${RV}`)).status === 404, seenReview.body);

const bookReviews = Object.fromEntries(await Promise.all(["u-owner", "u-analyst", "u-reviewer", "u-client", "u-stranger"].map(async (u) => [u, await call(u, "GET", `/books/${BOOK}/reviews`)])));
check("one book's reviews: its owner, analyst and reviewer may list them, the client may not, a stranger learns nothing",
  ["u-owner", "u-analyst", "u-reviewer"].every((u) => bookReviews[u].body.reviews.some((r) => r.review_id === RV)) && bookReviews["u-client"].status === 403 && !bookReviews["u-client"].text.includes(RV) && bookReviews["u-stranger"].status === 404, errs(Object.values(bookReviews)));

// ── issue and share ─────────────────────────────────────────────────────────
const issueNow = (key, rv) => call("u-owner", "POST", "", { idempotency_key: key, book_id: BOOK, review_id: rv, formats: ["json"], archive: true });
const consent = (scope) => call("u-owner", "POST", "/consents", { scope, book_id: BOOK, text_digest: consentDigest(scope) });
check("issuing needs the archive consent or a readable allowance", (await issueNow("issue-0002", RV)).status === 403, null);
await consent("archive");
// No allowance is approved, so the route still refuses: quota_unknown. The job is made directly, as an approved allowance would.
const noQuota = await issueNow("issue-0003", RV);
check("with no approved allowance the request stays refused", noQuota.body.error === "quota_unknown", noQuota.body);
const signer = ed25519Signer("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "key_fixture");
const keyring = { [signer.key_id]: signer.publicKeyHex };
async function issue(n, rv, digest) {
  const { createIssueJob } = await import("../worker/lib/pro/issuance.js");
  const j = await createIssueJob(db, { org_id: "u-owner", idempotency_key: `job-000${n}`, book_id: BOOK, review_id: rv, revision_digest: digest, formats: ["json"], archive: true, now: iso(T + n) });
  await processIssueJob(db, j.job.id, { now: iso(T + n), recheck: approvalRecheck(db), render: async () => new TextEncoder().encode(`{"n":${n}}`), r2, signer, charge: async () => {} });
  return one("SELECT * FROM pro_issued WHERE job_id = ?", j.job.id);
}
const A = await issue(1, RV, D("a"));
check("the issued copy is signed over its exact bytes", A && verifyIssued({ bytes: objects.get(A.object_key), manifest: JSON.parse(A.manifest_json), signature: A.signature }, keyring).ok, A);
const link = (uid = "u-owner", art = A.artifact_id, days = 7) => call(uid, "POST", `/issued/${art}/links`, { expires_at: iso(T + days * DAY) });
check("no link without the sharing consent", (await link()).body.error === "grant_missing", null);
check("nor does the client see the copy without it", (await call("u-client", "GET", `/books/${BOOK}/issued`)).body.error === "share_consent_absent", null);
await consent("client_share");
const L1 = await link();
check("with consent the owner gets a link; its token is not stored", L1.status === 201 && L1.body.token.length >= 43 && !JSON.stringify(db.db.prepare("SELECT * FROM pro_access_grants").all()).includes(L1.body.token), L1.body);
check("only the owner can share, for at most the allowed time", (await link("u-analyst")).status === 403 && (await link("u-stranger")).status === 404 && (await link("u-owner", A.artifact_id, LIMITS.link_days + 1)).body.error === "expiry_too_far" && (await link("u-owner", A.artifact_id, -1)).status === 400, null);
const read = (t, art = A.artifact_id) => call(null, "GET", `/${art}/files/json`, undefined, { auth: t, origin: null });
const got = await read(L1.body.token);
check("the recipient reads the file without an account", got.status === 200 && got.text === '{"n":1}' && got.headers.get("cache-control").includes("no-store"), got);
const seenBy = async (extra) => (await call(null, "GET", "/shared/history", undefined, { auth: L1.body.token, origin: null, e: { ...env, ...extra } })).body;
const current = await seenBy({ PRO_REPORTS_SIGNING_KEY: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", PRO_REPORTS_SIGNING_KEY_ID: "key_fixture" });
const retired = await seenBy({ PRO_REPORTS_PUBLIC_KEYS: JSON.stringify({ key_fixture: signer.publicKeyHex, bad: "zz" }) }), unknown = await seenBy({ PRO_REPORTS_PUBLIC_KEYS: "{" });
check("the reader gets the manifest, signature and public key, never the private one", current.public_key === signer.publicKeyHex && retired.public_key === signer.publicKeyHex && verifyIssued({ bytes: new TextEncoder().encode(got.text), manifest: current.manifest, signature: current.signature }, keyring).ok && !JSON.stringify(current).includes("9d61b19d"), current);
check("an unknown or unreadable key is null, not an error; nothing names the book or a person", unknown.public_key === null && !JSON.stringify(current).includes(BOOK) && !/u-owner|u-client|Synthetic/.test(JSON.stringify(current)), unknown);
const issuedList = await call("u-client", "GET", `/books/${BOOK}/issued`);
check("the client lists the copy without its storage key or signature", issuedList.body.issued.length === 1 && !/object_key|signature|issued\//.test(issuedList.text), issuedList.body);
const L2 = await link();
await call("u-owner", "DELETE", `/links/${L2.body.grant_id}`);
check("a revoked link stops; the other still works; a stranger cannot revoke", (await read(L2.body.token)).status === 404 && (await read(L1.body.token)).status === 200 && (await call("u-stranger", "DELETE", `/links/${L1.body.grant_id}`)).status === 404, null);
check("the link list shows no token", !(await call("u-owner", "GET", `/issued/${A.artifact_id}/links`)).text.includes(L1.body.token), null);

// ── correction ──────────────────────────────────────────────────────────────
const edit = await call("u-analyst", "POST", `/books/${BOOK}/reviews`, { revision_digest: D("e"), manifest_digest: D("f"), replaces: D("a") });
const RV2 = edit.body.review.review_id;
check("a new revision ends the old approval and keeps its history", edit.body.replaced_approval === true && one("SELECT state FROM pro_reviews WHERE review_id = ?", RV).state === "invalidated" && (await call("u-owner", "GET", `/reviews/${RV}`)).body.history.at(-1).to_state === "invalidated", edit.body);
await state("u-analyst", "submitted", 1, {}, RV2, D("e")); await state("u-reviewer", "approved", 2, {}, RV2, D("e"));
const B2 = await issue(2, RV2, D("e"));
const fix = (body, uid = "u-owner", art = A.artifact_id) => call(uid, "POST", `/issued/${art}/corrections`, body);
check("a correction needs a reason, a real replacement and the owner", JSON.stringify(errs([await fix({ kind: "correction", replacement_id: B2.artifact_id }), await fix({ kind: "correction", reason: "r" }), await fix({ kind: "correction", reason: "r", replacement_id: "art_missing" }), await fix({ kind: "edit", reason: "r" }), await fix({ kind: "withdrawal", reason: "r" }, "u-analyst"), await fix({ kind: "withdrawal", reason: "r" }, "u-stranger")]))
  === JSON.stringify(["400 reason_required", "400 replacement_required", "400 replacement_not_found", "400 invalid_kind", "403 role_not_permitted", "404 not_found"]), null);
const corrected = await fix({ kind: "correction", reason: "Debt value restated", replacement_id: B2.artifact_id });
const hist = await call(null, "GET", `/${A.artifact_id}/history`, undefined, { auth: L1.body.token, origin: null });
check("the reader sees the original date, the correction and its replacement", corrected.status === 201 && hist.body.status === "superseded" && hist.body.replaced_by === B2.artifact_id && hist.body.issued_at === A.issued_at && hist.body.corrections[0].reason === "Debt value restated", hist.body);
check("a copy is replaced once, and two copies cannot replace each other", (await fix({ kind: "correction", reason: "again", replacement_id: B2.artifact_id })).status === 409 && (await fix({ kind: "correction", reason: "loop", replacement_id: A.artifact_id }, "u-owner", B2.artifact_id)).body.error === "replacement_not_current", null);
check("a replaced copy gets no new link", (await link()).body.error === "copy_not_current", null);
const wd = await fix({ kind: "withdrawal", reason: "Issued in error" });
check("a withdrawal closes the link for good and keeps the replacement on record", wd.status === 201 && (await read(L1.body.token)).status === 404 && one("SELECT replaced_by FROM pro_issued WHERE artifact_id = ?", A.artifact_id).replaced_by === B2.artifact_id && (await fix({ kind: "withdrawal", reason: "x" })).status === 409, wd.body);
await fix({ kind: "withdrawal", reason: "Issued in error" }, "u-owner", B2.artifact_id);
check("withdrawing a copy also ends the approval behind it", one("SELECT state FROM pro_reviews WHERE review_id = ?", RV2).state === "invalidated", null);

// ── an approval follows the revision and the person ─────────────────────────
{
  const start = (d, extra = {}, e = env) => call("u-analyst", "POST", `/books/${BOOK}/reviews`, { revision_digest: d, manifest_digest: D("f"), ...extra }, { e });
  const row = (rv) => one("SELECT state, version FROM pro_reviews WHERE review_id = ?", rv);
  const old = (await start(D("3"))).body.review.review_id;
  await state("u-analyst", "submitted", 1, {}, old, D("3"));
  // The reviewer decides after the replacement was sent and before it is written.
  let decision = null;
  const racing = new Proxy(db, { get(t, p) {
    if (p === "batch") return async (list) => { decision ??= await transition(db, { review_id: old, to: "approved", actor: "u-reviewer", expected_version: 2, now: iso(T) }); return t.batch(list); };
    const v = t[p]; return typeof v === "function" ? v.bind(t) : v;
  } });
  const next = await start(D("4"), { replaces: D("3") }, { ...env, HEALTH_DB: racing });
  const log = db.db.prepare("SELECT from_state, to_state, version FROM pro_review_events WHERE review_id = ? ORDER BY version").all(old).map((r) => `${r.version} ${r.from_state}>${r.to_state}`);
  check("an approval given while its replacement arrives is ended too, with both steps on record", decision.ok && next.status === 201 && next.body.replaced_approval === true && row(old).state === "invalidated"
    && JSON.stringify(log) === JSON.stringify(["2 draft>submitted", "3 submitted>approved", "4 approved>invalidated"]), { decision, next: next.body, log });
  const n = one("SELECT COUNT(*) AS n FROM pro_reviews").n, lost = await start(D("5"), { replaces: D("9") });
  check("a report said to replace one this client does not have is refused, and nothing is started", lost.status === 404 && lost.body.error === "replaced_report_not_found" && one("SELECT COUNT(*) AS n FROM pro_reviews").n === n, lost.body);

  const rv = next.body.review.review_id, approve = (uid, body) => call(uid, "POST", `/${rv}/approve`, body);
  await add("u-stranger", "analyst"); // sends a colleague's report, then becomes reviewer
  await call("u-stranger", "POST", `/reviews/${rv}/state`, { to: "submitted", expected_version: 1, revision_digest: D("4") });
  await add("u-stranger", "reviewer");
  const own = [await approve("u-stranger", { expected_version: 2, revision_digest: D("4") }), await state("u-stranger", "approved", 2, {}, rv, D("4"))];
  check("whoever sent a report for approval cannot approve it, in any later role, and does not find it in the inbox", own.every((r) => r.status === 403 && r.body.error === "self_approval") && !(await call("u-stranger", "GET", "/reviews")).body.reviews.some((r) => r.review_id === rv) && (await call("u-reviewer", "GET", "/reviews")).body.reviews.some((r) => r.review_id === rv), own.map((r) => r.body));
  const vague = [await approve("u-reviewer", {}), await approve("u-reviewer", { expected_version: 2 }), await approve("u-reviewer", { expected_version: 2, revision_digest: D("3") }), await approve("u-client", { expected_version: 2, revision_digest: D("4") })];
  check("an approval names the version and the exact revision", JSON.stringify(errs(vague)) === JSON.stringify(["400 expected_version_required", "409 different_revision", "409 different_revision", "404 not_found"]) && row(rv).state === "submitted", errs(vague));
  check("named in full, it is accepted once", (await approve("u-reviewer", { expected_version: 2, revision_digest: D("4") })).status === 200 && (await approve("u-reviewer", { expected_version: 2, revision_digest: D("4") })).status === 409, null);
  // A record from before this rule: the person who approved had also sent it.
  const said = await approvalRefusal(db, { review_id: rv, book_id: BOOK, revision_digest: D("4"), now: iso(T) });
  db.db.prepare("DROP TRIGGER pro_review_events_no_update").run();
  run("UPDATE pro_review_events SET actor_user_id = 'u-reviewer' WHERE review_id = ? AND to_state = 'submitted'", rv);
  check("no copy is made from an approval by the person who sent it", said === null && await approvalRefusal(db, { review_id: rv, book_id: BOOK, revision_digest: D("4"), now: iso(T) }) === "self_approval", said);
  run("UPDATE pro_review_events SET actor_user_id = 'u-stranger' WHERE review_id = ? AND to_state = 'submitted'", rv);
  await call("u-owner", "DELETE", `/books/${BOOK}/members/u-stranger`);

  // The same button press after a refusal or a failure.
  const ask = () => createIssueJob(db, { org_id: "u-owner", idempotency_key: "press-again-1", book_id: BOOK, review_id: rv, revision_digest: D("4"), formats: ["json"], archive: true, now: iso(T) });
  const job = (await ask()).job.id, deps = (recheck) => ({ now: iso(T), recheck, render: async () => new TextEncoder().encode("{}"), r2: { ...r2, async delete(k) { objects.delete(k); } }, signer });
  const no = await processIssueJob(db, job, deps(async () => ({ ok: false, reason: "consent_required" })));
  const second = await ask();
  const made = await processIssueJob(db, job, deps(approvalRecheck(db, iso(T))));
  check("a refused issue request can be sent again once its conditions are back: same job, one copy", no.state === "denied" && second.status === 202 && second.job.id === job && second.job.state === "queued" && second.job.attempts === 1
    && made.state === "finalized" && one("SELECT COUNT(*) AS n FROM pro_issued WHERE job_id = ?", job).n === 1 && (await ask()).job.state === "finalized", { no, second, made });
  const far = await Promise.all([Date.UTC(2100, 0, 1), T + (LIMITS.link_days + 1) * DAY, "x", null, {}].map((expires_at) => call("u-owner", "POST", `/issued/${made.artifacts[0].artifact_id}/links`, { expires_at })));
  check("the end date of a link is limited however it is written", JSON.stringify(errs(far)) === JSON.stringify(["400 expiry_too_far", "400 expiry_too_far", "400 invalid_expiry", "400 invalid_expiry", "400 invalid_expiry"]), errs(far));
  run("DELETE FROM pro_access_grants WHERE artifact_id = ?", made.artifacts[0].artifact_id);
}

// ── changed and removed members ─────────────────────────────────────────────
const e3 = await call("u-analyst", "POST", `/books/${BOOK}/reviews`, { revision_digest: D("1"), manifest_digest: D("2") });
await state("u-analyst", "submitted", 1, {}, e3.body.review.review_id, D("1"));
await add("u-reviewer", "client_viewer");
check("a reviewer moved to client view loses the inbox and the review", (await call("u-reviewer", "GET", "/reviews")).body.reviews.length === 0 && (await call("u-reviewer", "GET", `/reviews/${RV}`)).status === 404, null);
const gone = await call("u-owner", "DELETE", `/books/${BOOK}/members/u-reviewer`);
check("removing them ends every role they held", gone.body.revoked === 2 && (await call("u-reviewer", "GET", "/books")).body.books.length === 0 && (await call("u-reviewer", "GET", `/books/${BOOK}/issued`)).status === 404, gone.body);
check("the owner cannot be removed, and only the owner removes", (await call("u-owner", "DELETE", `/books/${BOOK}/members/u-owner`)).status === 409 && (await call("u-analyst", "DELETE", `/books/${BOOK}/members/u-client`)).status === 403, null);
const twin = await Promise.all([add("u-stranger", "analyst"), add("u-stranger", "client_viewer")]);
check("two grants made at once get different revisions", twin.every((r) => r.status === 201) && ((rows) => rows.length >= 2 && new Set(rows).size === rows.length)(db.db.prepare("SELECT grant_revision FROM pro_mandates WHERE user_id = 'u-stranger'").all().map((r) => r.grant_revision)), null);

// ── recurring drafts ────────────────────────────────────────────────────────
const plan = { cadence: "monthly", tz: "Europe/Zurich", template_id: "personal_risk_review" };
const sched = (uid, body) => call(uid, "POST", "/schedules", body);
check("a schedule needs the saved-draft consent", (await sched("u-analyst", plan)).body.error === "sync_consent_required", null);
await call("u-analyst", "POST", "/consents", { scope: "sync", text_digest: consentDigest("sync") });
await call("u-client", "POST", "/consents", { scope: "sync", text_digest: consentDigest("sync") });
check("a Free member, an unknown template, cadence or zone, and another's book are refused", JSON.stringify([await sched("u-client", plan), await sched("u-analyst", { ...plan, template_id: "x" }), await sched("u-analyst", { ...plan, cadence: "hourly" }), await sched("u-analyst", { ...plan, tz: "Mars/Base" }), await sched("u-analyst", { ...plan, book_id: "bk_other" })].map((r) => r.body.error))
  === JSON.stringify(["plan_required", "unknown_template", "invalid_cadence", "invalid_tz", "not_found"]), null);
const s1 = await sched("u-analyst", plan), s2 = await sched("u-analyst", { ...plan, book_id: BOOK, cadence: "weekly" });
const SID = s1.body.schedule.schedule_id;
check("a Pro member schedules a personal and a client draft", s1.status === 201 && s2.status === 201 && (await call("u-analyst", "GET", "/schedules")).body.schedules.length === 2, [s1.body, s2.body]);
{
  // The answer to "Add schedule" can be lost: the same request again must not lead to two drafts per period.
  const again = await sched("u-analyst", plan), n = one("SELECT COUNT(*) AS n FROM pro_schedules").n;
  check("the same schedule a second time is refused in plain words and nothing is added", again.status === 409 && again.body.error === "already_scheduled" && n === 2, { again, n });
  const differs = await Promise.all([{ tz: "UTC" }, { cadence: "quarterly" }, { template_id: "blank" }].map((x) => sched("u-analyst", { ...plan, ...x })));
  for (const r of differs.slice(0, 2)) run("DELETE FROM pro_schedules WHERE schedule_id = ?", r.body.schedule.schedule_id);
  const blank = differs[2].body.schedule.schedule_id;
  await call("u-analyst", "POST", `/schedules/${blank}/state`, { action: "cancel" });
  const back = await sched("u-analyst", { ...plan, template_id: "blank" });
  check("another zone, rhythm or template is a different schedule, and a cancelled one can be added again", differs.every((r) => r.status === 201) && back.status === 201, [differs, back]);
  for (const s of [blank, back.body.schedule.schedule_id]) run("DELETE FROM pro_schedules WHERE schedule_id = ?", s);
}
const act = (action, extra = {}, uid = "u-analyst") => call(uid, "POST", `/schedules/${SID}/state`, { action, ...extra });
const jobs = one("SELECT COUNT(*) AS n FROM pro_issue_jobs").n;
const ticks = [await runSchedules(env, iso(T)), await runSchedules(env, iso(T)), await runSchedules(env, iso(T + 60e3))];
check("three runs in one period make one draft each", ticks[0].created === 2 && ticks[1].created === 0 && ticks[2].created === 0 && one("SELECT COUNT(*) AS n FROM pro_schedule_periods").n === 2, ticks);
check("a draft is an id only: no figure is stored and nothing is issued", /^dr_[a-f0-9]{24}$/.test(one("SELECT draft_id FROM pro_schedule_periods WHERE schedule_id = ?", SID).draft_id) && one("SELECT COUNT(*) AS n FROM pro_issue_jobs").n === jobs, null);
{
  // Opening a prepared draft (#782): the server names period, book and template, and asks for the permission each time.
  const draftOf = (sid) => one("SELECT draft_id FROM pro_schedule_periods WHERE schedule_id = ?", sid).draft_id, open = (uid, d) => call(uid, "GET", `/drafts/${d}`);
  const mine = draftOf(SID), client = draftOf(s2.body.schedule.schedule_id), good = await open("u-analyst", mine);
  check("the owner opens a prepared draft: period, cutoff, book and template, no figure and no person", good.status === 200 && Object.keys(good.body.draft).sort().join() === "book_id,cadence,cutoff,draft_id,period_key,template_id,tz" && good.body.draft.book_id === "personal" && !JSON.stringify(good.body).includes("u-analyst"), good.body);
  const other = await open("u-stranger", mine), none = await open("u-stranger", "dr_none");
  check("another person's draft looks like one that does not exist", other.status === 404 && JSON.stringify(other.body) === JSON.stringify(none.body), other);
  run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'u-analyst'");
  const free = await open("u-analyst", mine);
  run("UPDATE subscriptions SET tier = 'pro' WHERE user_id = 'u-analyst'");
  await call("u-analyst", "DELETE", "/consents/sync");
  const withdrawn = await open("u-analyst", mine);
  await call("u-analyst", "POST", "/consents", { scope: "sync", text_digest: consentDigest("sync") });
  run("UPDATE pro_mandates SET expires_at = ? WHERE user_id = 'u-analyst' AND revoked_at IS NULL", iso(T - DAY));
  const ended = await open("u-analyst", client);
  run("UPDATE pro_mandates SET expires_at = ? WHERE user_id = 'u-analyst' AND revoked_at IS NULL", iso(T + 60 * DAY));
  check("after a downgrade, a withdrawn consent or ended access to the client the draft does not open", free.status === 403 && free.body.error === "plan_required" && withdrawn.body.error === "sync_consent_required" && ended.body.error === "mandate_expired" && ![free, withdrawn, ended].some((r) => r.body.draft), [free, withdrawn, ended]);
  check("once each is back, both drafts open again", (await open("u-analyst", mine)).status === 200 && (await open("u-analyst", client)).status === 200, null);
  check("reports sync off: no draft opens", (await call("u-analyst", "GET", `/drafts/${mine}`, undefined, { e: { ...env, PRO_REPORT_FLAGS: JSON.stringify({ ...JSON.parse(env.PRO_REPORT_FLAGS), report_sync: false }) } })).body.error === "feature_disabled", null);
  // A schedule may carry the member's own section order, within limits.
  const base = { cadence: "quarterly", tz: "UTC" }, order = ["coverage", "summary", "loans", "methodology"];
  const own = await sched("u-analyst", { ...base, layout: order });
  check("a schedule keeps the member's own section order", own.status === 201 && own.body.schedule.template_id === "layout/1:coverage,summary,loans,methodology", own.body);
  const bad = [["summary"], [...order, "loans"], [...order, "<b>"], "summary", null, [...order, ["notes"]], Array(500).fill("summary")];
  const answers = await Promise.all([...bad.map((layout) => sched("u-analyst", { ...base, layout })), sched("u-analyst", { ...base, layout: order, template_id: "blank" })]);
  const spelled = await Promise.all(["layout/1:summary", "layout/1:", "layout/1:summary,coverage,methodology,x", "layout/2:summary,coverage,methodology"].map((template_id) => sched("u-analyst", { ...base, template_id })));
  check("unknown, repeated or missing sections, other types and two templates at once are refused", answers.every((r) => r.status === 400 && r.body.error === "invalid_layout") && spelled.every((r) => r.body.error === "unknown_template"), [answers, spelled]);
  run("DELETE FROM pro_schedules WHERE schedule_id = ?", own.body.schedule.schedule_id);
}
check("another member cannot change it; a bad period is refused", (await act("pause", {}, "u-stranger")).status === 404 && (await act("skip", { period_key: "next" })).body.error === "invalid_period", null);
await call("u-owner", "DELETE", `/books/${BOOK}/members/u-analyst`);
const T2 = T + 35 * DAY;
const after = await runSchedules(env, iso(T2));
const states = (await call("u-analyst", "GET", "/schedules")).body.schedules;
check("losing the book pauses that schedule with its reason; the personal one goes on", after.paused === 1 && after.created === 1 && states.find((s) => s.schedule_id !== SID).paused_reason === "not_found" && states.find((s) => s.schedule_id === SID).state === "active", { after, states });
run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'u-analyst'");
check("a downgrade pauses the next run and keeps the earlier drafts", (await runSchedules(env, iso(T2 + 1))).paused === 1 && one("SELECT COUNT(*) AS n FROM pro_schedule_periods WHERE schedule_id = ?", SID).n === 2 && (await act("resume")).body.error === "plan_required", null);
run("UPDATE subscriptions SET tier = 'pro' WHERE user_id = 'u-analyst'");
check("after the plan returns it resumes, and cancel is final", (await act("resume")).body.schedule.state === "active" && (await act("cancel")).status === 200 && (await act("resume")).status === 409, null);

// ── more schedules than one pass ────────────────────────────────────────────
{
  const kv = new KV();
  for (let i = 0; i < 230; i++) await schedules.createSchedule(db, { schedule_id: `sc_many_${String(i).padStart(3, "0")}`, book_id: "personal", owner_user_id: "u-owner", cadence: "monthly", tz: "UTC", template_id: "blank", now: iso(T) });
  await call("u-owner", "POST", "/consents", { scope: "sync", text_digest: consentDigest("sync") });
  const runs = [];
  for (let i = 0; i < 3; i++) runs.push(await runSchedules({ ...env, DEFI_CACHE: kv }, iso(T)));
  check("later schedules are reached by the next passes", runs.reduce((n, r) => n + r.created, 0) === 230 && runs[2].next === null, runs);
}
{
  const broken = { ...env, HEALTH_DB: new Proxy(db, { get(t, p) { if (p === "prepare") return (sql) => { if (/\bpro_/.test(sql)) throw new Error("down"); return t.prepare(sql); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } }) };
  const r = await call("u-owner", "GET", "/books", undefined, { e: broken });
  check("a storage failure is 503, never an empty list", r.status === 503 && r.body.error === "reports_unavailable", r.body);
}
// ── usage figures (#802) ────────────────────────────────────────────────────
{
  const KEY = "fixture-key-".repeat(4), on = { ...env, REVIEW_TELEMETRY_ENABLED: "true", REVIEW_TELEMETRY_KEY: KEY };
  const rows = () => db.db.prepare("SELECT * FROM review_events ORDER BY recorded_at, type").all();
  check("everything above ran with the figures off, and wrote none", rows().length === 0, rows());
  const BOOK = (await call("u-owner", "POST", "/books", { client_alias: "Second synthetic client" })).body.book.book_id;
  for (const [user_id, role] of [["u-analyst", "analyst"], ["u-reviewer", "reviewer"]]) await call("u-owner", "POST", `/books/${BOOK}/members`, { user_id, role, expires_at: iso(T + 30 * DAY) });
  // One review from submission to a decision, under the given settings.
  const review = async (n, e, outcome, replaces) => {
    const digest = D(n), o = await call("u-analyst", "POST", `/books/${BOOK}/reviews`, { revision_digest: digest, manifest_digest: D("b"), ...(replaces && { replaces }) }, { e });
    const id = o.body.review.review_id, go = (uid, to, v, extra) => call(uid, "POST", `/reviews/${id}/state`, { to, expected_version: v, revision_digest: digest, ...extra }, { e });
    return { id, digest, answers: [await go("u-analyst", "submitted", 1), await go("u-reviewer", "approved", 2, { outcome })] };
  };
  for (const [name, e] of [["a short key", { ...on, REVIEW_TELEMETRY_KEY: "short" }], ["no key", { ...on, REVIEW_TELEMETRY_KEY: undefined }], ["another value than true", { ...on, REVIEW_TELEMETRY_ENABLED: "1" }]])
    check(`${name} keeps the figures off`, (await review(name === "a short key" ? "1" : name === "no key" ? "2" : "3", e, { disposition: "no_change" })).answers.every((r) => r.status === 200) && rows().length === 0, rows());

  const outcome = { disposition: "action_taken", evidence_items: 4, evidence_permitted: true };
  const full = await review("4", on, outcome), silent = await review("5", on, undefined), odd = await review("6", on, { disposition: "Client holds 40 ETH", evidence_items: -1, evidence_permitted: "yes" });
  const store = new D1ReviewTelemetryStore(db), tenant = await pseudonym(KEY, "mb", "u-owner");
  const decisions = await store.decisions(tenant), valid = decisions.filter((d) => d.valid === 1);
  check("a decision with its outcome stated counts once; one without, or with free text, is kept and does not count", [full, silent, odd].every((x) => x.answers[1].status === 200) && decisions.length === 3 && valid.length === 1, decisions);
  const raw = JSON.stringify([rows(), decisions]);
  check("no member, book, review, digest or free text is stored", !raw.includes("u-owner") && !raw.includes("u-reviewer") && !raw.includes(BOOK) && !raw.includes(full.id) && !raw.includes("sha256:") && !raw.includes("holds"), raw.slice(0, 300));
  const opened = (uid, x, e = on, extra = {}) => call(uid, "POST", `/reviews/${x.id}/opened`, { revision_digest: x.digest, manifest_digest: D("b"), ...extra }, { e });
  const found = async () => (await store.decisions(tenant)).filter((d) => d.retrievable === 1).length;
  const says = async (e) => (await call("u-reviewer", "GET", `/reviews/${full.id}`, undefined, { e })).body.usage_figures;
  check("the page is told whether figures are on, and asks only then", await says(on) === true && await says(env) === false);
  const wrong = [await opened("u-stranger", full), await opened("u-reviewer", full, on, { revision_digest: D("9") }), await opened("u-reviewer", full, on, { manifest_digest: D("9") })];
  check("a stranger, another report or another manifest is not counted as opened again", wrong.map((r) => r.status).join() === "404,409,409" && await found() === 0, wrong);
  const off = await opened("u-reviewer", full, env), once = await opened("u-reviewer", full), twice = await opened("u-analyst", full);
  check("an approved report opened again counts once per approval, and not while figures are off", off.body.recorded === false && once.body.recorded === true && twice.body.recorded === false && await found() === 1 &&
    rows().filter((x) => x.type === "retrieval_verified").length === 1, [off.body, once.body, twice.body]);
  const next = await review("7", on, outcome, full.digest);
  const after = await store.decisions(tenant), first = after.find((d) => d.decision === valid[0].decision);
  check("a replaced report links the new decision to the first, which keeps its id", next.answers[1].status === 200 && first?.revision_count === 1 && after.length === 4, after);
  await call("u-analyst", "POST", `/reviews/${next.id}/state`, { to: "withdrawn", expected_version: 3, revision_digest: next.digest }, { e: on });
  check("a report whose approval was withdrawn is not counted as opened again", (await opened("u-reviewer", next)).body.recorded === false && await found() === 1);
  check("a withdrawn decision stays in the history and is not counted", (await store.decisions(tenant)).filter((d) => d.withdrawn === 1).length === 1, null);

  const broken = new Proxy(db, { get(t, p) { if (p === "prepare") return (sql) => { if (/review_events/.test(sql) && !/pro_review_events/.test(sql)) throw new Error("telemetry down"); return t.prepare(sql); }; const v = t[p]; return typeof v === "function" ? v.bind(t) : v; } });
  const down = await review("8", { ...on, HEALTH_DB: broken }, outcome);
  check("when the figures cannot be written, the member's decision still stands", down.answers.every((r) => r.status === 200) && one("SELECT state FROM pro_reviews WHERE review_id = ?", down.id).state === "approved", down.answers.map((r) => r.body));

  const counted = rows().length;
  check("the expiry keeps recent rows and removes them after 180 days, also when writing is off", (await expireReviewTelemetry(env, { now: T })).deleted === 0 && rows().length === counted);
  const other = await pseudonym(KEY, "mb", "u-stranger");
  await store.record(other, [{ workspace: "bk_0000", review: "rv_0000", event_id: "z1", type: "scope_selected", at: iso(T) }]);
  const lost = await memberTelemetryDeletes(db, "u-owner", null).then(() => "", (e) => e.message);
  const stays = await eraseAccountRiskData(db, "u-owner", { r2: { async delete() {} } }).then(() => "", (e) => e.message);
  check("without the key an account deletion stops before it deletes anything", /key unavailable/.test(lost) && /key unavailable/.test(stays) && rows().length === counted + 1 && one("SELECT COUNT(*) AS n FROM pro_books WHERE owner_user_id = 'u-owner'").n > 0, [lost, stays]);
  const gone = await eraseAccountRiskData(db, "u-owner", { r2: { async delete() {} }, telemetryKey: KEY });
  check("deleting the account removes that member's figures and nobody else's", gone.review_events === counted && gone.review_decisions === 4 && rows().length === 1 && rows()[0].tenant === other, gone);
  check("the expiry after 180 days empties the rest", (await expireReviewTelemetry(env, { now: T + 181 * DAY })).deleted === 1 && rows().length === 0);
}

console.log(`\nclient-books: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
