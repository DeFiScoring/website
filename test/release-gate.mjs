// What must be true at the moment a signed copy is made or read (#779, #780, #781): plan, consent, reviewer, approved
// revision, link and withdrawal, each ended at every step in turn, over the real migrations. A clock that moves shows
// that nothing is decided from the time the work began. Synthetic accounts; no network.
// node test/release-gate.mjs
import { D1 } from "./d1.mjs";
import * as B from "../worker/lib/pro/books.js";
import { createIssueJob, ed25519Signer, processIssueJob } from "../worker/lib/pro/issuance.js";
import { correct, createGrant, history, retrieve, revokeGrant } from "../worker/lib/pro/distribution.js";
import { HELD_SQL, recordRefusal } from "../worker/lib/pro/release-gate.js";
import { handleReportsV2, issueRecheck, runIssueQueue } from "../worker/handlers/reports-v2.js";
import { can } from "../assets/js/pro/capabilities.js";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + (JSON.stringify(detail) ?? "").slice(0, 900)}`); };
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

const T = Date.parse("2026-12-25T12:00:00.000Z"), MIN = 60e3, DAY = 864e5, iso = (ms) => new Date(ms).toISOString();
const signer = ed25519Signer("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "key_fixture"); // RFC 8032 test vector 1
const keyring = { key_fixture: signer.publicKeyHex };
const FLAGS = { pro_reports: true, client_books: true, report_issuance: true, report_sharing: true, consent_center: true };

/** One book with an owner, an analyst, a reviewer and a client, and its own clock and storage. */
async function world() {
  const db = new D1("./migrations"), w = { db, ms: T, n: 0, charges: 0, objects: new Map() };
  w.run = (sql, ...a) => db.db.prepare(sql).run(...a);
  w.one = (sql, ...a) => db.db.prepare(sql).get(...a);
  w.now = () => iso(w.ms);
  for (const uid of ["owner", "analyst", "reviewer", "client"]) w.run("INSERT INTO users (id, created_at, last_login_at) VALUES (?, 0, 0)", uid);
  w.run("INSERT INTO subscriptions (user_id, tier, status, current_period_end, cancel_at_period_end, created_at, updated_at) VALUES ('owner', 'pro', 'active', ?, 0, 0, 0)", T + 40 * DAY);
  await B.createBook(db, { book_id: "bk", org_id: "owner", owner_user_id: "owner", kind: "client", client_alias: "Client", purpose: "client_review", now: w.now() });
  for (const [user_id, role] of [["analyst", "analyst"], ["reviewer", "reviewer"], ["client", "client_viewer"]])
    await B.grantMandate(db, { mandate_id: `md_${user_id}`, book_id: "bk", user_id, role, purpose: "client_review", expires_at: iso(T + 30 * DAY), now: w.now() });
  for (const scope of ["archive", "client_share"]) await B.recordConsent(db, { receipt_id: `cr_${scope}`, user_id: "owner", book_id: "bk", scope, now: w.now() });
  w.env = { HEALTH_DB: db, PRO_REPORT_FLAGS: JSON.stringify(FLAGS), PRO_ISSUANCE_ACCOUNTS: '["owner"]', PRO_CLIENT_BOOK_ACCOUNTS: '["owner"]' };
  w.r2 = {
    async put(k, bytes, { sha256 }) { w.objects.set(k, { bytes, sha256 }); }, async head(k) { return w.objects.get(k) ?? null; },
    async get(k) { return w.objects.get(k) ?? null; }, async delete(k) { w.objects.delete(k); },
  };
  w.review = async () => {
    const digest = "sha256:" + (++w.n).toString(16).padStart(64, "0");
    const { review_id } = await B.openReview(db, { book_id: "bk", revision_digest: digest, manifest_digest: digest, author: "analyst", now: w.now() });
    await B.transition(db, { review_id, to: "submitted", actor: "analyst", now: w.now() });
    await B.transition(db, { review_id, to: "approved", actor: "reviewer", now: w.now() });
    return { review_id, digest };
  };
  w.job = async (rv, formats = ["csv", "json"]) => ({ ...rv, id: (await createIssueJob(db, { org_id: "owner", idempotency_key: `gate-${++w.n}-0000`, book_id: "bk", review_id: rv.review_id, revision_digest: rv.digest, formats, archive: true, now: w.now() })).job.id });
  w.issue = (job, over = {}, on = db) => processIssueJob(on, job.id, { now: w.now, recheck: issueRecheck(w.env, w.now), r2: w.r2, signer, charge: async () => { w.charges++; },
    render: async (j, f) => new TextEncoder().encode(`${f} ${j.job_id}`), ...over });
  w.state = (job) => w.one("SELECT * FROM pro_issue_jobs WHERE job_id = ?", job.id);
  w.left = (job) => [w.one("SELECT COUNT(*) AS n FROM pro_issued WHERE job_id = ?", job.id).n, [...w.objects.keys()].filter((k) => k.includes(job.id)).length, w.charges].join();
  w.link = async (artifact_id, ms = 7 * DAY) => createGrant(db, { artifact_id, book_id: "bk", recipient_ref: "rcp", expires_at: iso(w.ms + ms), now: w.now(), random: () => "tok_" + String(++w.n).padStart(40, "x") });
  w.read = (token, over = {}) => retrieve(db, over.r2 ?? w.r2, { token, format: over.format, if_none_match: over.etag, now: w.now, keyring });
  w.receipt = () => w.one("SELECT outcome FROM pro_access_receipts ORDER BY receipt_id DESC LIMIT 1")?.outcome;
  return w;
}

// Every condition, how it ends, and the reason the job then records.
const ENDINGS = {
  "the plan is cancelled": [(w) => w.run("UPDATE subscriptions SET status = 'canceled' WHERE user_id = 'owner'"), "plan_expired"],
  "the plan drops to Free": [(w) => w.run("UPDATE subscriptions SET tier = 'free' WHERE user_id = 'owner'"), "plan_required"],
  "the plan's record is gone": [(w) => w.run("DELETE FROM subscriptions WHERE user_id = 'owner'"), "plan_required"],
  "the paid period runs out": [(w) => { w.run("UPDATE subscriptions SET cancel_at_period_end = 1, current_period_end = ? WHERE user_id = 'owner'", w.ms + 5 * MIN); w.ms += 6 * MIN; }, "plan_expired"],
  "the archive consent is withdrawn": [(w) => B.revokeConsent(w.db, { user_id: "owner", scope: "archive", book_id: "bk", now: w.now() }), "archive_consent_withdrawn"],
  "the reviewer is removed": [(w) => B.removeMember(w.db, { book_id: "bk", user_id: "reviewer", now: w.now() }), "reviewer_not_authorized"],
  "the reviewer becomes an analyst": [(w) => B.grantMandate(w.db, { mandate_id: `md_x${++w.n}`, book_id: "bk", user_id: "reviewer", role: "analyst", purpose: "client_review", expires_at: iso(T + 30 * DAY), now: w.now() }), "reviewer_not_authorized"],
  "the reviewer's time runs out": [async (w) => { await B.grantMandate(w.db, { mandate_id: `md_y${++w.n}`, book_id: "bk", user_id: "reviewer", role: "reviewer", purpose: "client_review", expires_at: iso(w.ms + 5 * MIN), now: w.now() }); w.ms += 6 * MIN; }, "reviewer_not_authorized"],
  "the report is edited": [(w, j) => B.invalidateOnChange(w.db, { book_id: "bk", old_digest: j.digest, actor: "analyst", now: w.now() }), "approval_required"],
  "the approval is withdrawn": [(w, j) => B.transition(w.db, { review_id: j.review_id, to: "withdrawn", actor: "reviewer", now: w.now() }), "withdrawn"],
};

console.log("issuing: each condition ended at each step");
for (const [name, [end, reason]] of Object.entries(ENDINGS)) {
  const out = {};
  for (const step of ["before the work", "between two files", "after the last file", "while signing", "at the final write"]) {
    const w = await world(), j = await w.job(await w.review()); let done = false;
    const once = async () => { if (!done) { done = true; await end(w, j); } };
    const enc = (f) => new TextEncoder().encode(f);
    if (step === "before the work") await once();
    const over = step === "between two files" ? { render: async (_j, f) => { if (f === "csv") await once(); return enc(f); } }
      : step === "after the last file" ? { render: async (_j, f) => { if (f === "json") await once(); return enc(f); } }
      : step === "while signing" ? { signer: { key_id: signer.key_id, sign: async (m) => { await once(); return signer.sign(m); } } } : {};
    const on = step === "at the final write" ? { prepare: (q) => w.db.prepare(q), batch: async (s) => { await once(); return w.db.batch(s); } } : w.db;
    // The final write was given its time before the clock moved on, so an expiry in that instant is the reader's check.
    if (step === "at the final write" && /run/.test(name)) continue;
    let renders = 0; const render = over.render ?? (async (_j, f) => enc(f));
    const r = await w.issue(j, { ...over, render: async (...a) => { renders++; return render(...a); } }, on);
    out[step] = `${r.state} ${w.state(j).last_error} ${w.left(j)}`;
    if (step === "between two files" && renders !== 1) out[step] += ` but ${renders} files were made`;
  }
  const want = `${reason === "withdrawn" ? "withdrawn" : "denied"} ${reason} 0,0,0`;
  check(`${name}: at every step no copy, no stored file and no charge`, Object.values(out).every((o) => o === want), { want, out });
}
{
  const w = await world(), j = await w.job(await w.review());
  const r = await w.issue(j);
  check("with everything in order the copy is issued once", r.state === "finalized" && w.left(j) === "2,2,1", [r.state, w.left(j)]);
  const again = await w.issue(j);
  check("and a second delivery changes nothing", again.duplicate && w.left(j) === "2,2,1", again);
  const stamp = JSON.parse(w.one("SELECT manifest_json FROM pro_issued WHERE job_id = ? LIMIT 1", j.id).manifest_json).issued_at;
  const k = await w.job(await w.review()); const began = w.ms;
  await w.issue(k, { render: async (_j, f) => { w.ms += 4 * MIN; return new TextEncoder().encode(f); } });
  const late = JSON.parse(w.one("SELECT manifest_json FROM pro_issued WHERE job_id = ? LIMIT 1", k.id).manifest_json).issued_at;
  check("the signed time is when it was signed, not when the work began", stamp === iso(T) && late === iso(began + 8 * MIN), [stamp, late]);
}

const RECORDS = { subscriptions: "plan_unknown", pro_consent_receipts: "permission_unknown", pro_mandates: "permission_unknown", pro_reviews: "permission_unknown", pro_review_events: "permission_unknown" };
const without = (w, table, out = () => true) => ({ prepare: (q) => { if (out() && new RegExp(`FROM ${table}\\b`).test(q)) throw new Error("storage is out"); return w.db.prepare(q); }, batch: (s) => w.db.batch(s) });
for (const [table, reason] of Object.entries(RECORDS)) {
  console.log(`issuing: ${table} cannot be read`);
  const w = await world(), j = await w.job(await w.review()); let broken = false;
  const env = { ...w.env, HEALTH_DB: without(w, table, () => broken) };
  const recheck = issueRecheck(env, w.now);
  const r = await w.issue(j, { recheck, render: async (_j, f) => { if (f === "json") broken = true; return new TextEncoder().encode(f); } });
  check("the job waits, is not refused for good, uses no attempt and leaves no file", r.state === "unavailable" && w.state(j).last_error === reason && w.state(j).attempts === 0 && w.left(j) === "0,0,0", [r, w.state(j), w.left(j)]);
  broken = false;
  check("once it can be read the same job is issued", (await w.issue(j, { recheck })).state === "finalized" && w.left(j) === "2,2,1", w.left(j));
}

{
  const w = await world(), ask = async (table) => {
    const r = await handleReportsV2(new Request("https://x.test/api/v2/reports/capabilities?book=bk"), { ...w.env, HEALTH_DB: without(w, table) }, { session: async () => ({ user: { id: "owner" } }), now: w.now, quota: { "issued.reports": { remaining: 5 }, "archive.bytes": { remaining: 5 } } });
    return (await r.json());
  };
  const good = await ask("nothing"), out = await ask("pro_consent_receipts");
  check("the capabilities answer calls an unreadable consent unknown, never missing and never granted", good.allowed.includes("archive") && good.allowed.includes("share")
    && ["archive", "share"].every((a) => out.denied[a] === "permission_unknown" && !out.allowed.includes(a) && /could not be checked/.test(out.messages[a])) && out.allowed.includes("sign"), [good, out]);
}

{
  const out = {};
  for (const [name, ends] of [["one millisecond before the end", 1], ["at the end", 0]]) for (const [state, set] of [["cancelled at period end", "cancel_at_period_end = 1"], ["past due", "status = 'past_due'"]]) {
    const w = await world(), j = await w.job(await w.review());
    w.run(`UPDATE subscriptions SET ${set}, current_period_end = ? WHERE user_id = 'owner'`, w.ms + ends);
    // Without the recheck only the condition inside the final write is left.
    out[`${state}, ${name}`] = [(await w.issue(j)).state, (await (async () => { const v = await world(), k = await v.job(await v.review()); v.run(`UPDATE subscriptions SET ${set}, current_period_end = ? WHERE user_id = 'owner'`, v.ms + ends); return v.issue(k, { recheck: async () => ({ ok: true }) }); })()).state].join();
  }
  check("a paid period is over at its last instant, in the recheck and in the final write alike", Object.entries(out).every(([k, v]) => v === (/before/.test(k) ? "finalized,finalized" : "denied,conflict")), out);
}

console.log("issuing: damaged records");
{
  const damage = { "formats that cannot be read": "formats = '{'", "a format nobody asked for": `formats = '["json","pdf"]'`, "no formats": "formats = '[]'", "another revision": `revision_digest = 'sha256:${"f".repeat(64)}'`, "an archive nobody asked for": "archive = 0" };
  const out = {};
  for (const [name, set] of Object.entries(damage)) {
    const w = await world(), j = await w.job(await w.review()); w.run(`UPDATE pro_issue_jobs SET ${set} WHERE job_id = ?`, j.id);
    const r = await w.issue(j);
    const seen = await handleReportsV2(new Request(`https://x.test/api/v2/reports/${j.id}`), w.env, { session: async () => ({ user: { id: "owner" } }), now: w.now });
    out[name] = [r.state, w.state(j).last_error, w.left(j), seen.status].join(" ");
  }
  check("a job whose record differs from the accepted request is refused, and its status can still be read", Object.values(out).every((o) => o === "denied job_record_damaged 0,0,0 200"), out);
  const w = await world(), rv = await w.review(), j = await w.job(rv);
  w.db.db.exec("DROP TRIGGER pro_review_events_no_delete"); w.run("DELETE FROM pro_review_events WHERE review_id = ? AND to_state = 'approved'", rv.review_id);
  const r = await w.issue(j);
  check("an approval without the decision behind it is no approval", r.reason === "approval_missing" && w.left(j) === "0,0,0", r);
  const empty = {};
  for (const [name, bytes] of [["nothing", undefined], ["text", "text"], ["an empty file", new Uint8Array()]]) {
    const v = await world(), k = await v.job(await v.review()); let last;
    for (let i = 0; i < 3; i++) last = await v.issue(k, { render: async (_j, f) => (f === "csv" ? new Uint8Array([1]) : bytes) });
    empty[name] = [last.state, last.reason, last.retryable, v.left(k)].join(" ");
  }
  check("a renderer that returns no file fails the job, which stops after three attempts and leaves nothing stored", Object.values(empty).every((o) => o === "failed render_failed false 0,0,0"), empty);
}

console.log("reading: each condition ended before and during the read");
const readable = async () => { const w = await world(), j = await w.job(await w.review(), ["json"]); await w.issue(j); const a = w.one("SELECT * FROM pro_issued WHERE job_id = ?", j.id); return { w, j, a, link: await w.link(a.artifact_id) }; };
const READ_ENDINGS = {
  ...Object.fromEntries(Object.entries(ENDINGS).filter(([k]) => !/archive consent/.test(k)).map(([k, [end]]) => [k, end])),
  "the sharing consent is withdrawn": (w) => B.revokeConsent(w.db, { user_id: "owner", scope: "client_share", book_id: "bk", now: w.now() }),
  "the link is revoked": (w, _j, link) => revokeGrant(w.db, { grant_id: link.grant_id, now: w.now() }),
  "the link's time runs out": (w) => { w.ms += 7 * DAY; },
  "the copy is withdrawn": (w, _j, _l, a) => correct(w.db, { correction_id: "co_w", artifact_id: a.artifact_id, kind: "withdrawal", reason: "fixture", now: w.now() }),
};
for (const [name, end] of Object.entries(READ_ENDINGS)) {
  const { w, j, a, link } = await readable();
  const ok = await w.read(link.token);
  const during = await w.read(link.token, { r2: { get: async (k) => { const o = await w.r2.get(k); await end(w, j, link, a); return o; } } });
  const receipt = w.receipt();
  const after = [await w.read(link.token), await w.read(link.token, { etag: `"${a.sha256}"` }), await history(w.db, { token: link.token, now: w.now, keyring })];
  check(`${name}: no file during the read, and afterwards no file, no "unchanged" answer and no history`,
    ok.status === 200 && during.status === 404 && during.body === null && receipt === "denied" && after.every((r) => r.status === 404 && r.body === null && !r.headers.etag), [ok.status, during.status, receipt, after.map((r) => r.status)]);
}
{
  const { w, a, link } = await readable();
  const wrap = (sql) => ({ prepare: (q) => { if (/FROM subscriptions/.test(q)) throw new Error("billing is out"); return w.db.prepare(q); }, batch: (s) => w.db.batch(s), sql });
  const r = await retrieve(wrap(), w.r2, { token: link.token, now: w.now, keyring });
  check("a plan that cannot be read is 503 with no file, not a dead link", r.status === 503 && !(r.body instanceof Uint8Array) && (await w.read(link.token)).status === 200, r);
  const made = await w.link(a.artifact_id); await B.removeMember(w.db, { book_id: "bk", user_id: "reviewer", now: w.now() });
  const refused = await w.link(a.artifact_id);
  check("no new link can be made once the reviewer is removed", made.ok && !refused.ok && refused.reason === "reviewer_not_authorized", refused);
}
{
  // A corrected report: the old copy stays readable, marked, while the new one stands behind it.
  const { w, j, a, link } = await readable();
  await B.invalidateOnChange(w.db, { book_id: "bk", old_digest: j.digest, actor: "analyst", now: w.now() });
  const between = await w.read(link.token);
  const k = await w.job(await w.review(), ["json"]); await w.issue(k);
  const b = w.one("SELECT * FROM pro_issued WHERE job_id = ?", k.id);
  await correct(w.db, { correction_id: "co_1", artifact_id: a.artifact_id, replacement_id: b.artifact_id, kind: "correction", reason: "source corrected", now: w.now() });
  const old = await w.read(link.token), h = await history(w.db, { token: link.token, now: w.now, keyring });
  check("after a correction the old copy is served as superseded and names its replacement", between.status === 404 && old.status === 200 && old.headers["x-report-status"] === "superseded" && h.body.replaced_by === b.artifact_id, [between.status, old.status, h.body]);
  await B.removeMember(w.db, { book_id: "bk", user_id: "reviewer", now: w.now() });
  check("and the old copy closes too when the reviewer is removed", (await w.read(link.token)).status === 404, null);
}
{
  const { w, a, link } = await readable();
  const replaced = await w.read(link.token, { r2: { get: async (key) => { const o = await w.r2.get(key); w.run("UPDATE pro_issued SET status = 'superseded' WHERE artifact_id = ?", a.artifact_id); return o; } } });
  check("a copy replaced during the read is served as superseded, not as current", replaced.status === 200 && replaced.headers["x-report-status"] === "superseded", replaced.headers);
}

console.log("reading: damaged records");
{
  const cases = { "a manifest that cannot be read": "manifest_json = '{'", "a manifest for other bytes": `sha256 = '${"0".repeat(64)}'`, "another revision": `revision_digest = 'sha256:${"e".repeat(64)}'`, "a changed signature": `signature = '${"00".repeat(64)}'`, "another file's place": "object_key = 'issued/other/job/json'", "another issue time": "issued_at = '2020-01-01T00:00:00.000Z'" };
  const out = {};
  for (const [name, set] of Object.entries(cases)) {
    const { w, a, link } = await readable(); w.db.db.exec("DROP TRIGGER pro_issued_is_fixed"); w.run(`UPDATE pro_issued SET ${set} WHERE artifact_id = ?`, a.artifact_id);
    const rs = [await w.read(link.token), await w.read(link.token, { etag: `"${a.sha256}"` }), await history(w.db, { token: link.token, now: w.now, keyring })];
    out[name] = rs.map((r) => (r.body instanceof Uint8Array ? "FILE" : r.status)).join();
  }
  // A changed revision no longer matches the approval, so that one is a refusal.
  check("no damaged copy is served, reported unchanged or described", Object.entries(out).every(([k, v]) => v === (k === "another revision" ? "404,404,404" : "503,503,503")), out);
  const { w, a, link } = await readable(); w.objects.set(a.object_key, { bytes: new TextEncoder().encode("changed") });
  const bad = await w.read(link.token), gone = await w.read(link.token, { r2: { get: async () => null } });
  check("changed bytes and a missing file are each 503 with a reason", bad.status === 503 && bad.body.error === "checksum_mismatch" && gone.status === 503 && gone.body.error === "object_unavailable", [bad, gone]);
  const row = { ...a, review_id: w.one("SELECT review_id FROM pro_issue_jobs WHERE job_id = ?", a.job_id).review_id };
  check("a key this server does not know is not called damage", recordRefusal(row, {}) === null && recordRefusal(row, keyring) === null, null);
}

console.log("a client's list, and the paid plan");
{
  const { w } = await readable();
  const list = async (uid) => { const r = await handleReportsV2(new Request("https://x.test/api/v2/reports/books/bk/issued"), w.env, { session: async () => ({ user: { id: uid } }), now: w.now }); return { status: r.status, body: await r.json() }; };
  const before = await list("client"); await ENDINGS["the reviewer is removed"][0](w);
  const after = await list("client"), own = await list("owner");
  check("a client viewer's list follows the same rule; the owner still sees their own record", before.body.issued.length === 1 && after.body.issued.length === 0 && own.body.issued.length === 1 && !/review_id|book_owner|book_id/.test(JSON.stringify([before, own])), [before, after, own]);
  const all = { "issued.reports": { remaining: 1 }, "archive.bytes": { remaining: 1 }, "sync.objects": { remaining: 1 } };
  const ctx = (plan) => ({ account: { id: "owner", plan, plan_status: "active" }, flags: { ...FLAGS, report_sync: true }, quota: all, grants: { sync: true, client_mandate: true, issuance: true, archive_consent: true, recipient_share: true } });
  const actions = ["sync", "client_review", "sign", "archive", "share"];
  check("client work needs a paid plan: every grant on a Free plan opens nothing", actions.every((a) => can(ctx("free"), a).reason === "plan_required" && ["pro", "plus", "enterprise"].every((p) => can(ctx(p), a).ok)), actions.map((a) => can(ctx("free"), a)));
  const plan = w.db.db.prepare(`EXPLAIN QUERY PLAN SELECT 1 WHERE ${HELD_SQL}`).all("x", 1, "x", "x", 1).map((r) => r.detail).join("; ");
  check("the final write looks everything up by index", !/SCAN (j|v|e|m|s|c)\b/.test(plan), plan);
}
console.log("the wired routes and queue");
{
  const KEY = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
  const bucketOf = (w, onGet = async () => {}) => ({ put: (k, b, m) => w.r2.put(k, b, m), head: (k) => w.r2.head(k), delete: (k) => w.r2.delete(k), get: async (k) => { const o = await w.r2.get(k); await onGet(); return o; } });
  const wired = (w, extra = {}) => ({ ...w.env, PRO_REPORTS_SIGNING_KEY: KEY, PRO_REPORTS_SIGNING_KEY_ID: "key_fixture", PRO_REPORTS_R2: bucketOf(w), ...extra });
  const file = (w, env, token) => handleReportsV2(new Request("https://x.test/api/v2/reports/shared/files/json", { headers: { authorization: `Bearer ${token}` } }), env, { now: w.now });
  {
    const { w, link } = await readable();
    const slow = await file(w, wired(w, { PRO_REPORTS_R2: bucketOf(w, async () => { w.ms += 7 * DAY; }) }), link.token);
    check("the route reads the time again after a slow file read: an expired link gets nothing", slow.status === 404 && w.receipt() === "denied", slow.status);
    const v = await readable(); v.w.db.db.exec("DROP TRIGGER pro_issued_is_fixed"); v.w.run("UPDATE pro_issued SET signature = ?", "00".repeat(64));
    check("the route checks the signature with its own key before it serves a file", (await file(v.w, wired(v.w), v.link.token)).status === 503, null);
  }
  {
    // The issuance grant is configuration, which the final write cannot ask for: only the last recheck sees it end.
    const w = await world(), j = await w.job(await w.review()), env = { ...w.env };
    const r = await w.issue(j, { recheck: issueRecheck(env, w.now), signer: { key_id: signer.key_id, sign: async (m) => { env.PRO_ISSUANCE_ACCOUNTS = "[]"; return signer.sign(m); } } });
    check("the issuance grant removed while signing releases nothing", r.reason === "grant_missing" && w.left(j) === "0,0,0", r);
    const k = await w.job(await w.review()); let signed = 0;
    await w.issue(k, { signer: { key_id: signer.key_id, sign: (m) => { signed++; return signer.sign(m); } }, render: async (_j, f) => { if (f === "json") await ENDINGS["the reviewer is removed"][0](w); return new TextEncoder().encode(f); } });
    check("nothing is signed for a report whose reviewer was removed while the files were made", signed === 0 && w.left(k) === "0,0,0", signed);
  }
  {
    const w = await world(), j = await w.job(await w.review());
    for (let i = 0; i < 3; i++, w.ms += 16 * MIN) await w.issue(j, { signer: { key_id: "key_fixture", sign: async () => { throw new Error("stopped"); } } }).catch(() => {});
    const v = await world(), k = await v.job(await v.review());
    for (let i = 0; i < 3; i++, v.ms += 16 * MIN) await v.issue(k, { render: async (_j, f) => new TextEncoder().encode(f), r2: { ...v.r2, head: async (key) => { if (key.endsWith("json")) throw Object.assign(new Error("stopped"), {}); return v.r2.head(key); } } }).catch(() => {});
    const c = await world(), l = await c.job(await c.review()); let calls = 0;
    for (let i = 0; i < 3; i++, c.ms += 16 * MIN) { calls = 0; await c.issue(l, { recheck: async () => { if (++calls === 2) throw new Error("worker stopped"); return { ok: true }; } }).catch(() => {}); }
    const stored = c.left(l); await c.issue(l);
    check("a job out of attempts leaves no stored file, however it stopped", w.left(j) === "0,0,0" && v.left(k) === "0,0,0" && stored === "0,1,0" && c.left(l) === "0,0,0" && c.state(l).last_error === "interrupted", [w.left(j), v.left(k), stored, c.left(l)]);
  }
  {
    const w = await world(), rv = await w.review(), quota = { "issued.reports": { remaining: 5 }, "archive.bytes": { remaining: 1e6 } }, sent = [];
    const ask = async (key) => { const r = await handleReportsV2(new Request("https://x.test/api/v2/reports", { method: "POST", body: JSON.stringify({ idempotency_key: key, book_id: "bk", review_id: rv.review_id, formats: ["json"], archive: true }) }), w.env, { session: async () => ({ user: { id: "owner" } }), now: w.now, quota, queue: { send: async (m) => sent.push(m) } }); return { status: r.status, body: await r.json() }; };
    const good = await ask("gate-route-1"); await ENDINGS["the reviewer is removed"][0](w); const bad = await ask("gate-route-2");
    check("a request is refused at once when the reviewer is no longer authorized, and nothing is queued", good.status === 202 && bad.status === 409 && bad.body.error === "reviewer_not_authorized" && sent.length === 1, [good, bad]);
  }
  {
    const { w } = await readable(); const db = { prepare: (q) => { if (/FROM subscriptions/.test(q)) throw new Error("billing is out"); return w.db.prepare(q); }, batch: (s) => w.db.batch(s) };
    const r = await handleReportsV2(new Request("https://x.test/api/v2/reports/books/bk/issued"), { ...w.env, HEALTH_DB: db }, { session: async () => ({ user: { id: "client" } }), now: w.now });
    check("a client's list is unavailable, not empty, while the plan cannot be read", r.status === 503, r.status);
    const u = await readable(); u.w.run("UPDATE pro_issued SET status = 'withdrawn'");
    const l = await handleReportsV2(new Request("https://x.test/api/v2/reports/books/bk/issued"), u.w.env, { session: async () => ({ user: { id: "client" } }), now: u.w.now });
    check("a withdrawn copy is not in it", (await l.json()).issued.length === 0, null);
  }
  {
    // The live consumer has no test clock: move the real one while the file is made.
    const w = await world(), RealDate = Date; let shift = 0;
    const j = await w.job(await w.review(), ["json"]); w.run("UPDATE pro_mandates SET expires_at = ? WHERE user_id = 'reviewer'", iso(RealDate.now() + 60 * MIN)); w.run("UPDATE subscriptions SET current_period_end = ?", RealDate.now() + 40 * DAY);
    globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [RealDate.now() + shift])); } static now() { return RealDate.now() + shift; } };
    try { await runIssueQueue({ messages: [{ body: { job_id: j.id }, ack() {}, retry() {} }] }, wired(w), { render: async () => { shift = 61 * MIN; return new Uint8Array([1]); } }); } finally { globalThis.Date = RealDate; }
    check("the live queue reads the time at every step", w.state(j).last_error === "reviewer_not_authorized" && w.left(j) === "0,0,0", w.state(j));
  }
}
console.log(`\nrelease-gate: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
