// The issuance queue consumer (#780) over the real migrations and a real local R2 bucket: one delivery at a time,
// bounded retries, a crash in every step, withdrawal, and nothing left in storage. Synthetic; no network.
// node test/issue-queue.mjs
import path from "node:path";
import { D1 } from "./d1.mjs";
import * as H from "../scripts/workerd-harness.mjs";
import * as B from "../worker/lib/pro/books.js";
import { approvalRecheck, consumeIssueQueue, createIssueJob, ed25519Signer, issuedObjectKey, processIssueJob, verifyIssued } from "../worker/lib/pro/issuance.js";
import { reportStore } from "../worker/lib/pro/report-store.js";
import { correct, createGrant, retrieve } from "../worker/lib/pro/distribution.js";
import { handleReportsV2, issueRecheck, runIssueQueue } from "../worker/handlers/reports-v2.js";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + (JSON.stringify(detail) ?? "").slice(0, 600)}`); };
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
const mf = new Miniflare(convertV4MiniflareOptions({ ...H.OFFLINE_RUNTIME_OPTIONS, modules: true, compatibilityDate: "2025-01-01", script: "export default { fetch() { return new Response('ok') } }", r2Buckets: ["REPORTS"] }));
const bucket = await mf.getR2Bucket("REPORTS");
const r2 = reportStore(bucket);

const db = new D1("./migrations");
const one = (sql, ...a) => db.db.prepare(sql).get(...a);
const run = (sql, ...a) => db.db.prepare(sql).run(...a);
const T = Date.now(), MIN = 60e3, DAY = 864e5, at = (ms = 0) => new Date(T + ms).toISOString();
for (const uid of ["u-owner", "u-reviewer"]) {
  run("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)", uid, T, T);
  run("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, 'plus', 'active', ?, ?, ?)", uid, T + 40 * DAY, T, T);
}
await B.createBook(db, { book_id: "bk_q", org_id: "u-owner", owner_user_id: "u-owner", kind: "client", purpose: "client_review", now: at() });
await B.grantMandate(db, { mandate_id: "md_q", book_id: "bk_q", user_id: "u-reviewer", role: "reviewer", purpose: "client_review", expires_at: at(30 * DAY), now: at() });
let receipts = 0;
const giveArchive = () => B.recordConsent(db, { receipt_id: `cr_${++receipts}`, user_id: "u-owner", book_id: "bk_q", scope: "archive", now: at() });
await giveArchive();
await B.recordConsent(db, { receipt_id: "cr_share", user_id: "u-owner", book_id: "bk_q", scope: "client_share", now: at() });

const signer = ed25519Signer("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "key_fixture"); // RFC 8032 test vector 1
const keyring = { [signer.key_id]: signer.publicKeyHex };
let charges = 0, n = 0;
const render = async (job, f) => new TextEncoder().encode(`${f} of ${job.job_id}`);
const deps = (extra = {}) => ({ now: at(), recheck: approvalRecheck(db), render, r2, signer, charge: async () => { charges++; }, ...extra });
/** A new approved review and a job for it. */
async function job({ archive = true, formats = ["csv", "json"] } = {}) {
  const digest = "sha256:" + (++n).toString(16).padStart(64, "0");
  const { review_id } = await B.openReview(db, { book_id: "bk_q", revision_digest: digest, manifest_digest: digest, author: "u-owner", now: at() });
  await B.transition(db, { review_id, to: "submitted", actor: "u-owner", now: at() });
  await B.transition(db, { review_id, to: "approved", actor: "u-reviewer", now: at() });
  const r = await createIssueJob(db, { org_id: "u-owner", idempotency_key: `queue-${String(n).padStart(4, "0")}`, book_id: "bk_q", review_id, revision_digest: digest, formats, archive, now: at() });
  return { id: r.job.id, review_id };
}
const row = (id) => one("SELECT * FROM pro_issue_jobs WHERE job_id = ?", id);
const issued = (id) => db.db.prepare("SELECT * FROM pro_issued WHERE job_id = ? ORDER BY format").all(id);
const stored = async () => (await bucket.list()).objects.map((o) => o.key);
const files = async (id) => (await stored()).filter((k) => k.includes(id));
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
const withdraw = (j) => B.transition(db, { review_id: j.review_id, to: "withdrawn", actor: "u-reviewer", now: at() });
/** Deliver messages and report what became of each. */
async function deliver(bodies, over = {}, off = false) {
  const out = [];
  await consumeIssueQueue({ messages: bodies.map((body, i) => ({ body, ack: () => { out[i] = "ack"; }, retry: (o) => { out[i] = `retry ${o?.delaySeconds}`; } })) }, db, async () => (off ? null : deps(over)));
  return out;
}

try {
  // ── the real bucket ───────────────────────────────────────────────────────
  {
    const j = await job();
    const out = await deliver([{ job_id: j.id }]);
    const rows = issued(j.id);
    check("a delivery issues both files and closes the job", out[0] === "ack" && row(j.id).state === "finalized" && row(j.id).lease_until === null && rows.length === 2 && charges === 1, [out, row(j.id)]);
    const bytes = (await r2.get(rows[0].object_key)).bytes;
    check("the stored bytes read back from R2 verify against the signed manifest", verifyIssued({ bytes, manifest: JSON.parse(rows[0].manifest_json), signature: rows[0].signature }, keyring).ok, verifyIssued({ bytes, manifest: JSON.parse(rows[0].manifest_json), signature: rows[0].signature }, keyring));
    const g = await createGrant(db, { artifact_id: rows[0].artifact_id, book_id: "bk_q", recipient_ref: "rcp", expires_at: at(DAY), now: at(), random: () => "tok_" + "q".repeat(40) });
    const res = await handleReportsV2(new Request("https://x.test/api/v2/reports/a/files/csv", { headers: { authorization: `Bearer ${g.token}` } }), { HEALTH_DB: db, PRO_REPORT_FLAGS: '{"report_sharing":true}', PRO_REPORTS_R2: bucket }, { now: () => at() });
    check("a recipient link serves the file from the bucket itself", res.status === 200 && (await res.text()) === `csv of ${j.id}`, res.status);
    check("with no bucket configured the link answers 503, not an error", (await retrieve(db, null, { token: g.token, format: "csv", now: at() })).status === 503, null);
    const again = await deliver([{ job_id: j.id }, { job_id: j.id }]);
    check("redelivery changes nothing and charges nothing", again.join() === "ack,ack" && issued(j.id).length === 2 && charges === 1, again);
    let refused = false; try { await r2.put("x", new Uint8Array([1]), { sha256: "0".repeat(64) }); } catch { refused = true; }
    check("R2 refuses bytes that do not match the stated checksum", refused && (await r2.head("x")) === null, null);
  }

  // ── one delivery at a time ────────────────────────────────────────────────
  {
    const j = await job(), g = gate(); let renders = 0;
    const slow = processIssueJob(db, j.id, deps({ render: async (jb, f) => { renders++; await g.p; return render(jb, f); } }));
    await new Promise((r) => setTimeout(r, 5));
    const second = await deliver([{ job_id: j.id }], { render: async () => { renders++; return new Uint8Array(); } });
    g.open(); const first = await slow;
    check("a second delivery during the work renders nothing and is tried later", second[0] === "retry 900" && renders === 2 && first.ok && row(j.id).attempts === 1, [second, renders, first.state]);
  }
  {
    const j = await job(), g = gate(), before = charges;
    const stale = processIssueJob(db, j.id, deps({ render: async (jb, f) => { await g.p; return render(jb, f); } }));
    await new Promise((r) => setTimeout(r, 5));
    const taken = await processIssueJob(db, j.id, deps({ now: at(16 * MIN) }));
    const kept = JSON.stringify(issued(j.id)); g.open(); const late = await stale;
    check("after the lease has passed another delivery finishes the job; the old one can release nothing", taken.ok && late.state === "conflict" && JSON.stringify(issued(j.id)) === kept && charges === before + 1, [taken.state, late]);
  }
  {
    // The old attempt wakes up between signing and the final write.
    const j = await job({ formats: ["json"] }), g = gate();
    const stale = processIssueJob(db, j.id, deps({ signer: { key_id: signer.key_id, sign: async (m) => { await g.p; return signer.sign(m); } } }));
    while (row(j.id).state !== "signing") await new Promise((r) => setTimeout(r, 1));
    run("UPDATE pro_issue_jobs SET state = 'signing', attempts = attempts + 1 WHERE job_id = ?", j.id); // a newer attempt, also signing
    g.open(); const late = await stale;
    check("an old attempt that has already signed writes no issued copy", late.state === "conflict" && issued(j.id).length === 0 && row(j.id).state === "signing", [late, row(j.id)]);
  }

  {
    // The old attempt wakes up while a newer one is rendering.
    const j = await job({ formats: ["json"] }), g = gate();
    const stale = processIssueJob(db, j.id, deps({ render: async (jb, f) => { await g.p; return render(jb, f); } }));
    await new Promise((r) => setTimeout(r, 5));
    run("UPDATE pro_issue_jobs SET attempts = attempts + 1 WHERE job_id = ?", j.id);
    g.open(); const late = await stale;
    check("an old attempt cannot move a job that a newer one is rendering", late.state === "conflict" && row(j.id).state === "rendering", [late, row(j.id)]);
  }
  {
    // The old attempt is refused late, after a newer one has issued the copy.
    const j = await job({ formats: ["json"] }), g = gate();
    const stale = processIssueJob(db, j.id, deps({ recheck: async () => { await g.p; return { ok: false, reason: "mandate_expired" }; } }));
    await new Promise((r) => setTimeout(r, 5));
    const newer = await processIssueJob(db, j.id, deps({ now: at(16 * MIN) }));
    g.open(); const late = await stale;
    check("an old attempt that is refused late does not remove the issued file", newer.ok && late.state === "conflict" && (await files(j.id)).length === 1 && row(j.id).state === "finalized", [newer.state, late]);
  }
  {
    const outs = [];
    for (const step of ["render", "sign"]) {
      const j = await job({ formats: ["json"] }), gone = () => { const id = j.id; db.db.exec("PRAGMA foreign_keys = OFF"); run("DELETE FROM pro_issue_jobs WHERE job_id = ?", id); db.db.exec("PRAGMA foreign_keys = ON"); };
      const over = step === "render" ? { r2: { ...r2, head: async (k) => { const h = await r2.head(k); gone(); return h; } } } : { signer: { key_id: signer.key_id, sign: async (m) => { gone(); return signer.sign(m); } } };
      const res = await processIssueJob(db, j.id, deps({ ...over, recheck: async (jb) => (row(jb.job_id) ? { ok: true } : { ok: false, reason: "approval_missing" }) }));
      outs.push([res.ok, res.state, (await files(j.id)).length, issued(j.id).length].join());
    }
    check("a file stored while its account is being deleted is removed", outs.every((o) => o === "false,conflict,0,0"), outs);
  }

  // ── crashes and bounded retries ───────────────────────────────────────────
  {
    const j = await job(); let t = 0; const states = [];
    const crash = () => { throw new Error("worker stopped"); };
    for (let i = 0; i < 3; i++, t += 16 * MIN) { await processIssueJob(db, j.id, deps({ now: at(t), recheck: crash })).catch(() => {}); states.push(row(j.id).state); }
    const last = await processIssueJob(db, j.id, deps({ now: at(t) }));
    check("a job that crashes every time stops after three attempts and says so", states.join() === "rendering,rendering,rendering" && last.reason === "attempts_exhausted" && row(j.id).state === "failed" && row(j.id).last_error === "interrupted" && issued(j.id).length === 0, [states, last, row(j.id)]);
    const k = await job(); await processIssueJob(db, k.id, deps({ recheck: crash })).catch(() => {});
    const ok = await processIssueJob(db, k.id, deps({ now: at(16 * MIN) }));
    check("a job that crashed once is finished by a later delivery", ok.ok && row(k.id).attempts === 2, ok);
  }
  {
    const j = await job(); const outs = [];
    for (let i = 0; i < 4; i++) outs.push((await deliver([{ job_id: j.id }], { render: async () => { throw new Error("render"); } }))[0]);
    check("a failing render is retried twice, then dropped", outs.join() === "retry 60,retry 60,ack,ack" && row(j.id).state === "failed" && row(j.id).attempts === 3, [outs, row(j.id)]);
    const s = await job(); const outage = await deliver([{ job_id: s.id }], { r2: { ...r2, put: async () => { throw new Error("outage"); } } });
    check("a storage outage is a recorded, retried failure", outage[0] === "retry 60" && row(s.id).last_error === "storage_failed" && issued(s.id).length === 0, [outage, row(s.id)]);
    check("and the next delivery succeeds", (await deliver([{ job_id: s.id }]))[0] === "ack" && row(s.id).state === "finalized", row(s.id));
  }
  {
    const j = await job(); const outs = [];
    for (let i = 0; i < 5; i++) outs.push((await deliver([{ job_id: j.id }], { signer: null }))[0]);
    check("a missing signing key does not use up attempts, and the message is not looped", outs.every((o) => o === "ack") && row(j.id).state === "unavailable" && row(j.id).attempts === 0 && row(j.id).last_error === "signing_unavailable", [outs, row(j.id)]);
    check("nothing is stored while the key is missing", (await files(j.id)).length === 0, null);
    check("the same job is issued once the key is there", (await deliver([{ job_id: j.id }]))[0] === "ack" && issued(j.id).length === 2, row(j.id));
    const s = await job(); await deliver([{ job_id: s.id }], { r2: null });
    check("no bucket: the job waits as storage_unavailable", row(s.id).state === "unavailable" && row(s.id).last_error === "storage_unavailable", row(s.id));
  }

  // ── withdrawal ────────────────────────────────────────────────────────────
  {
    const j = await job(), before = charges; let had = 0;
    const r = await processIssueJob(db, j.id, deps({ render: async (jb, f) => { if (f === "json") { had = (await files(jb.job_id)).length; await withdraw(j); } return render(jb, f); } }));
    check("a withdrawal during rendering releases nothing and removes the stored file", r.state === "withdrawn" && had === 1 && (await files(j.id)).length === 0 && issued(j.id).length === 0 && charges === before, [r, had, await files(j.id)]);
    const w = await job();
    const late = await processIssueJob(db, w.id, deps({ signer: { key_id: signer.key_id, sign: async (m) => { await withdraw(w); return signer.sign(m); } } }));
    check("a withdrawal after the last recheck, before the final write, also releases nothing", late.state === "withdrawn" && issued(w.id).length === 0 && (await files(w.id)).length === 0, [late, row(w.id)]);
    const c = await job();
    const cons = await processIssueJob(db, c.id, deps({ render: async (jb, f) => { if (f === "json") await B.revokeConsent(db, { user_id: "u-owner", scope: "archive", book_id: "bk_q", now: at() }); return render(jb, f); } }));
    check("archive consent withdrawn during rendering: denied, and no copy stays in storage", cons.state === "denied" && cons.reason === "archive_consent_withdrawn" && (await files(c.id)).length === 0, [cons, await files(c.id)]);
    await giveArchive();
    // Something changes while the copy is being signed, after the last recheck.
    const whileSigning = async (change, undo, over = {}) => {
      const j = await job(), sum = charges;
      const r = await processIssueJob(db, j.id, deps({ ...over, signer: { key_id: signer.key_id, sign: async (m) => { await change(); return signer.sign(m); } } }));
      const out = [r.state, r.reason, issued(j.id).length, (await files(j.id)).length, charges - sum].join(); await undo(); return out;
    };
    const noConsent = await whileSigning(() => B.revokeConsent(db, { user_id: "u-owner", scope: "archive", book_id: "bk_q", now: at() }), giveArchive);
    check("archive consent withdrawn while signing: nothing is released and no file stays", noConsent === "denied,archive_consent_withdrawn,0,0,0", noConsent);
    const wired = { recheck: issueRecheck({ HEALTH_DB: db, PRO_ISSUANCE_ACCOUNTS: '["u-owner"]', PRO_REPORT_FLAGS: JSON.stringify({ pro_reports: true, client_books: true, report_issuance: true, report_sharing: true }) }, at()) };
    const endRole = () => run("UPDATE pro_mandates SET revoked_at = ? WHERE book_id = 'bk_q' AND user_id = 'u-owner' AND revoked_at IS NULL", at());
    const giveRole = () => B.grantMandate(db, { mandate_id: `md_again_${++n}`, book_id: "bk_q", user_id: "u-owner", role: "owner", purpose: "client_review", expires_at: "9999-12-31T00:00:00.000Z", now: at() });
    const noRole = await whileSigning(endRole, giveRole, wired);
    check("the requester's role ended while signing: nothing is released and no file stays", noRole === "denied,not_found,0,0,0", noRole);
    const noPlan = await whileSigning(() => run("UPDATE subscriptions SET status = 'canceled' WHERE user_id = 'u-owner'"), () => run("UPDATE subscriptions SET status = 'active' WHERE user_id = 'u-owner'"), wired);
    check("the plan ended while signing: nothing is released and no file stays", /^denied,[a-z_]+,0,0,0$/.test(noPlan), noPlan);

    // The same, after the last recheck: only the final write itself can still refuse.
    const atRelease = async (change, undo) => {
      const j = await job(), sum = charges;
      const racing = { prepare: (q) => db.prepare(q), batch: async (stmts) => { await change(j); return db.batch(stmts); } };
      const r = await processIssueJob(racing, j.id, deps(wired));
      const out = [r.state, issued(j.id).length, (await files(j.id)).length, charges - sum].join(); await undo(); return out;
    };
    const races = [await atRelease(withdraw, () => {}), await atRelease(() => B.revokeConsent(db, { user_id: "u-owner", scope: "archive", book_id: "bk_q", now: at() }), giveArchive), await atRelease(endRole, giveRole)];
    check("approval, consent or role ended between the last recheck and the final write: nothing is released", races.join(" ") === "withdrawn,0,0,0 denied,0,0,0 denied,0,0,0", races);

    // A recipient link that ends while the file is being read from storage.
    const during = async (change) => {
      const j = await job({ formats: ["json"] }); await deliver([{ job_id: j.id }]);
      const id = issued(j.id)[0].artifact_id, g = await createGrant(db, { artifact_id: id, book_id: "bk_q", recipient_ref: "rcp", expires_at: at(DAY), now: at(), random: () => "tok_" + String(++n).padStart(40, "w") });
      const slowStore = { ...r2, get: async (k) => { const o = await r2.get(k); await change(g.grant_id ?? g.id, id); return o; } };
      const res = await retrieve(db, slowStore, { token: g.token, format: "json", now: at() });
      return [res.status, res.body instanceof Uint8Array, one("SELECT outcome FROM pro_access_receipts WHERE grant_id = ? ORDER BY rowid DESC", g.grant_id ?? g.id)?.outcome].join();
    };
    const served = await during(async () => {});
    check("a link that is still good is served", served === "200,true,served", served);
    const revoked = await during((gid) => run("UPDATE pro_access_grants SET revoked_at = ? WHERE grant_id = ?", at(), gid));
    check("a link revoked while the file is read gives no file, and the receipt says denied", /^40[34],false,denied$/.test(revoked), revoked);
    const pulled = await during((_, id) => correct(db, { correction_id: `cor_${++n}`, artifact_id: id, kind: "withdrawal", reason: "fixture", now: at() }));
    check("a report withdrawn while the file is read gives no file", /^40[34],false,denied$/.test(pulled), pulled);
    const s = await job(); let broken = true;
    const flaky = { ...r2, delete: async (k) => { if (broken) throw new Error("outage"); return r2.delete(k); } };
    const stuck = await processIssueJob(db, s.id, deps({ r2: flaky, render: async (jb, f) => { if (f === "json") await withdraw(s); return render(jb, f); } }));
    const left = (await files(s.id)).length; broken = false;
    const cleaned = await processIssueJob(db, s.id, deps({ r2: flaky }));
    check("a file that cannot be removed keeps the job open until it is", stuck.reason === "stored_file_not_removed" && stuck.retryable && left > 0 && cleaned.state === "withdrawn" && (await files(s.id)).length === 0, [stuck, left, cleaned]);
  }

  // ── messages ──────────────────────────────────────────────────────────────
  {
    const j = await job();
    check("a malformed message is dropped", (await deliver([null, {}, { job_id: 7 }, { job_id: "job_x' OR 1=1" }, "text"])).every((x) => x === "ack"), null);
    check("an unknown job is dropped", (await deliver([{ job_id: "job_" + "0".repeat(24) }]))[0] === "ack", null);
    check("while issuance is off, messages wait and the job is untouched", (await deliver([{ job_id: j.id }], {}, true))[0] === "retry 3600" && row(j.id).state === "queued" && row(j.id).attempts === 0, row(j.id));
    const two = await job();
    const mixed = await deliver([{ job_id: j.id }, { job_id: two.id }], { recheck: async (jb) => { if (jb.job_id === j.id) throw new Error("database"); return { ok: true }; } });
    check("one job that throws does not stop the next", mixed.join() === "retry 60,ack" && row(two.id).state === "finalized", mixed);
  }

  // ── the wired consumer and route ──────────────────────────────────────────
  {
    const env = { HEALTH_DB: db, PRO_REPORTS_R2: bucket, PRO_ISSUANCE_ACCOUNTS: '["u-owner"]', PRO_REPORTS_SIGNING_KEY: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", PRO_REPORTS_SIGNING_KEY_ID: "key_fixture",
      PRO_REPORT_FLAGS: JSON.stringify({ pro_reports: true, client_books: true, report_issuance: true, report_sharing: true }) };
    const go = async (id, e = env, opts = { render }) => { let out; await runIssueQueue({ messages: [{ body: { job_id: id }, ack: () => { out = "ack"; }, retry: (o) => { out = `retry ${o.delaySeconds}`; } }] }, e, { now: at(), ...opts }); return out; };
    const a = await job();
    check("switched off: waits", (await go(a.id, { ...env, PRO_REPORT_FLAGS: undefined })) === "retry 3600" && row(a.id).state === "queued", row(a.id));
    await go(a.id, env, {});
    check("no renderer is wired, so nothing is issued: renderer_unavailable", row(a.id).last_error === "renderer_unavailable" && issued(a.id).length === 0, row(a.id));
    await go(a.id);
    check("with a renderer the wired consumer issues a verifiable copy", row(a.id).state === "finalized" && issued(a.id).every((x) => x.key_id === "key_fixture"), row(a.id));
    const deny = async (e, change, undo) => { const j = await job(); if (change) await change(); await go(j.id, e); const r = row(j.id); if (undo) await undo(); return [r.state, r.last_error, (await files(j.id)).length, issued(j.id).length].join(); };
    check("the issuance grant is read again when the job runs", (await deny({ ...env, PRO_ISSUANCE_ACCOUNTS: "[]" })) === "denied,grant_missing,0,0", null);
    const lapsed = await deny(env, () => run("UPDATE subscriptions SET status = 'canceled' WHERE user_id = 'u-owner'"), () => run("UPDATE subscriptions SET status = 'active' WHERE user_id = 'u-owner'"));
    check("so is the plan", /^denied,.*,0,0$/.test(lapsed), lapsed);
    check("a malformed signing key counts as none", await (async () => { const j = await job(); await go(j.id, { ...env, PRO_REPORTS_SIGNING_KEY: "short" }); return row(j.id).last_error === "signing_unavailable"; })(), null);
    const role = await deny(env, () => run("UPDATE pro_mandates SET expires_at = ? WHERE book_id = 'bk_q' AND role = 'owner'", at(-DAY)), () => run("UPDATE pro_mandates SET expires_at = '9999-12-31T00:00:00.000Z' WHERE book_id = 'bk_q' AND role = 'owner'"));
    check("and the requester's role on the book", role === "denied,mandate_expired,0,0", role);

    const j = await job(), sent = []; const rv = j.review_id;
    const post = async (key, queue) => { const r = await handleReportsV2(new Request("https://x.test/api/v2/reports", { method: "POST", body: JSON.stringify({ idempotency_key: key, book_id: "bk_q", review_id: rv, formats: ["json"], archive: true }) }), env, { session: async () => ({ user: { id: "u-owner" } }), now: () => at(), queue, quota: { "issued.reports": { remaining: 5 }, "archive.bytes": { remaining: 1e6 } } }); return { status: r.status, body: await r.json() }; };
    const queue = { send: async (m) => { sent.push(m); } };
    const count = () => one("SELECT COUNT(*) AS n FROM pro_issue_jobs").n, c0 = count();
    const none = await post("route-0001", undefined);
    check("without a queue the request is refused and no job is left waiting", none.status === 503 && none.body.error === "issuance_unavailable" && count() === c0, none);
    const down = await post("route-0001", { send: async () => { throw new Error("queue"); } });
    const up = await post("route-0001", queue);
    check("if queueing fails, sending the same request again queues the same job", down.status === 503 && up.status === 200 && sent.length === 1 && sent[0].job_id === down.body.id && count() === c0 + 1, [down, up, sent]);
    await go(up.body.id);
    const done = await post("route-0001", queue);
    check("a finished job is not queued again", done.body.state === "finalized" && sent.length === 1, done);
  }
  const listed = new Set(db.db.prepare("SELECT object_key FROM pro_issued").all().map((x) => x.object_key));
  const closed = db.db.prepare("SELECT * FROM pro_issue_jobs WHERE state IN ('withdrawn','denied')").all().flatMap((j) => JSON.parse(j.formats).map((f) => issuedObjectKey(j, f)));
  const keys = await stored();
  check("at the end no refused job has a file in the bucket, and every issued copy has one", closed.length > 5 && closed.every((k) => !keys.includes(k)) && [...listed].every((k) => keys.includes(k)), null);
  check("one charge for each issued job", charges <= one("SELECT COUNT(DISTINCT job_id) AS n FROM pro_issued").n && one("SELECT COUNT(*) AS n FROM pro_issue_jobs WHERE state = 'finalized' AND usage_charged <> 1").n === 0, charges);
} finally { await mf.dispose(); }
console.log(`\nissue-queue: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
