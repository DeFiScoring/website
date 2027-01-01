// Revocation after replay and restore on the Pro recipient path (#751; S12
// finding 25 on #779). Adversarial fixtures only: synthetic aliases, the D1
// shim over node:sqlite, an in-memory R2 stand-in. No network.
//
// A real backup is taken with VACUUM INTO and reopened as the restored
// database, so the restore case is not hand-edited rows.
//
// Expected values are written here independently of the implementation:
// each check states the outcome the #751 criteria require, not the module's output.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { D1 } from "./d1.mjs";
import { paidPlan } from "./lib/paid-plan.mjs";
import * as B from "../worker/lib/pro/books.js";
import { createIssueJob, processIssueJob, ed25519Signer, approvalRecheck } from "../worker/lib/pro/issuance.js";
import {
  createGrant, revokeGrant, retrieve, history, correct,
  reconcileAfterRestore, revocationLogDigest, restoreReport, grantRefusal, REVOCATION_KINDS,
} from "../worker/lib/pro/distribution.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
function freshDb() {
  return new D1(path.join(here, "..", "migrations"));
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pro-restore-"));
let backups = 0;
/** Take a real backup of the whole database file. */
function backup(db) {
  const file = path.join(tmp, `backup-${++backups}.sqlite`);
  db.db.exec(`VACUUM INTO '${file}'`);
  return file;
}
/** Open a backup as the restored database (a fresh D1 handle over the file). */
function restore(file) {
  const copy = path.join(tmp, `restored-${++backups}.sqlite`);
  fs.copyFileSync(file, copy);   // each restore starts from the untouched backup
  const db = freshDb();
  db.db = new DatabaseSync(copy);
  return db;
}
const readLog = async (db) => (await db.prepare("SELECT seq, kind, ref_id, at, detail FROM pro_revocation_log ORDER BY seq").all()).results;
const attest = (log) => ({ count: log.length, digest: revocationLogDigest(log) });

const T0 = "2026-12-10T09:00:00Z";   // set-up
const T1 = "2026-12-10T10:00:00Z";   // backup point
const T2 = "2026-12-10T11:00:00Z";   // withdrawals after the backup
const T3 = "2026-12-10T12:00:00Z";   // restore and reads
const EXP = "2026-12-31T00:00:00Z";

const bucket = new Map();
const r2 = {
  async put(k, bytes, meta) { bucket.set(k, { bytes, sha256: meta.sha256 }); },
  async delete(k) { bucket.delete(k); },
  async head(k) { const o = bucket.get(k); return o ? { sha256: o.sha256 } : null; },
  async get(k) { const o = bucket.get(k); return o ? { bytes: o.bytes } : null; },
};
const signer = ed25519Signer("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "test-key-1"); // RFC 8032 test vector 1
let seq = 0;
const rnd = () => `tok_${(++seq).toString(36)}_${"z".repeat(20)}`;

/** Two tenants, each with a client book, an approved review and an issued, archived copy. */
async function world(db) {
  const tenants = {};
  for (const [t, org] of [["a", "org_a"], ["b", "org_b"]]) {
    const book = `bk_${t}`, owner = `own_${t}`, rev = `rev_${t}`;
    paidPlan(db, owner);
    await B.createBook(db, { book_id: book, org_id: org, owner_user_id: owner, kind: "client", client_alias: `Synthetic client ${t.toUpperCase()}`, purpose: "client_review", now: T0 });
    await B.grantMandate(db, { mandate_id: `md_${t}`, book_id: book, user_id: rev, role: "reviewer", purpose: "client_review", expires_at: EXP, now: T0 });
    await B.recordConsent(db, { receipt_id: `cr_arch_${t}`, user_id: owner, book_id: book, scope: "archive", now: T0 });
    const digest = "sha256:" + (t === "a" ? "aa" : "bb").repeat(32);
    const { review_id } = await B.openReview(db, { book_id: book, revision_digest: digest, manifest_digest: digest, author: owner, now: T0 });
    await B.transition(db, { review_id, to: "submitted", actor: owner, now: T0 });
    await B.transition(db, { review_id, to: "approved", actor: rev, now: T0 });
    const arts = [];
    for (const k of ["1", "2"]) {
      const job = await createIssueJob(db, { org_id: owner, idempotency_key: `idem-${t}-000${k}`, book_id: book, review_id, revision_digest: digest, formats: ["json"], archive: true, now: T0 });
      // Recheck at the same simulated instant as issuance, not today's clock.
      const done = await processIssueJob(db, job.job.id, { now: T0, r2, signer, recheck: approvalRecheck(db, T0), render: async () => new TextEncoder().encode(JSON.stringify({ synthetic: t, copy: k })) });
      const row = await db.prepare("SELECT artifact_id FROM pro_issued WHERE job_id = ?").bind(job.job.id).first();
      arts.push({ done, id: row?.artifact_id });
    }
    tenants[t] = { book, owner, review_id, digest, arts };
  }
  return tenants;
}

/* ================= 1. Consent withdrawal closes recipient links (S12 finding 25) ================= */
{
  const db = freshDb();
  const W = await world(db);
  const A = W.a;
  check("set-up: both tenants issue two archived copies through approval", Object.values(W).every((w) => w.arts.every((x) => x.done.ok && x.id)), W);

  const noConsent = await createGrant(db, { artifact_id: A.arts[0].id, book_id: A.book, recipient_ref: "rcp_1", expires_at: EXP, now: T0, random: rnd });
  check("no client_share consent → no link is issued", noConsent.ok === false && noConsent.reason === "share_consent_required", noConsent);

  await B.recordConsent(db, { receipt_id: "cr_share_a", user_id: A.owner, book_id: A.book, scope: "client_share", now: T0 });
  const g = await createGrant(db, { artifact_id: A.arts[0].id, book_id: A.book, recipient_ref: "rcp_1", expires_at: EXP, now: T0, random: rnd });
  const ok = await retrieve(db, r2, { token: g.token, format: "json", now: T1 });
  check("with consent the recipient reads the copy (200, no-store)", ok.status === 200 && ok.headers["cache-control"].includes("no-store"), ok.status);

  const w = await B.revokeConsent(db, { user_id: A.owner, scope: "client_share", book_id: A.book, now: T2 });
  check("withdrawing client_share revokes the consent and the book's live link", w.revoked === 1 && w.grants_revoked === 1, w);
  const after = await retrieve(db, r2, { token: g.token, format: "json", now: T3 });
  const cond = await retrieve(db, r2, { token: g.token, format: "json", if_none_match: ok.headers.etag, now: T3 });
  const hist = await history(db, { token: g.token, now: T3 });
  check("after withdrawal: file 404, conditional request 404 (no 304 from a cached etag), history 404",
    after.status === 404 && cond.status === 404 && !cond.headers.etag && hist.status === 404 && hist.body === null, { a: after.status, c: cond.status, h: hist.status });

  const log = await readLog(db);
  check("the withdrawal is logged as one consent entry and one grant entry, opaque ids only",
    log.filter((r) => r.kind === "consent" && r.ref_id === "cr_share_a").length === 1 && log.filter((r) => r.kind === "grant" && r.ref_id === g.grant_id).length === 1 &&
    !JSON.stringify(log).includes(A.owner) && !JSON.stringify(log).includes("Synthetic client"), log);

  await B.recordConsent(db, { receipt_id: "cr_share_a2", user_id: A.owner, book_id: A.book, scope: "client_share", now: T3 });
  check("a later consent does not re-open the old link", (await retrieve(db, r2, { token: g.token, format: "json", now: T3 })).status === 404);
  const g2 = await createGrant(db, { artifact_id: A.arts[0].id, book_id: A.book, recipient_ref: "rcp_1", expires_at: EXP, now: T3, random: rnd });
  check("…but a new link made after it works", (await retrieve(db, r2, { token: g2.token, format: "json", now: T3 })).status === 200);

  // Defence in depth: a consent withdrawn by a direct row change (no grant revocation) still closes the link.
  await db.prepare("UPDATE pro_consent_receipts SET revoked_at = ? WHERE receipt_id = 'cr_share_a2'").bind(T3).run();
  check("the read path itself checks consent, not only the revocation side effect", (await retrieve(db, r2, { token: g2.token, format: "json", now: T3 })).status === 404);
}

/* ================= 2. Tenant isolation ================= */
{
  const db = freshDb();
  const W = await world(db);
  await B.recordConsent(db, { receipt_id: "cr_share_b", user_id: W.b.owner, book_id: W.b.book, scope: "client_share", now: T0 });
  const cross = await createGrant(db, { artifact_id: W.a.arts[0].id, book_id: W.b.book, recipient_ref: "rcp_x", expires_at: EXP, now: T0, random: rnd });
  check("tenant B's consent cannot issue a link to tenant A's copy", cross.ok === false && cross.reason === "artifact_not_in_book", cross);

  // A restored or tampered row naming the wrong book is refused on read too.
  const tok = rnd();
  const { sha256Hex } = await import("../assets/js/pro/canon.js");
  const gid = "gr_" + sha256Hex("grant:" + tok).slice(0, 32);
  await db.prepare("INSERT INTO pro_access_grants (grant_id, artifact_id, book_id, recipient_ref, expires_at, created_at) VALUES (?,?,?,?,?,?)").bind(gid, W.a.arts[0].id, W.b.book, "rcp_x", EXP, T0).run();
  const r = await retrieve(db, r2, { token: tok, format: "json", now: T1 });
  const row = await db.prepare("SELECT g.*, i.book_id AS artifact_book_id FROM pro_access_grants g JOIN pro_issued i ON i.artifact_id = g.artifact_id WHERE grant_id = ?").bind(gid).first();
  check("a grant row whose book differs from its copy's book reads 404 (book_mismatch)", r.status === 404 && grantRefusal({ ...row, book_owner: "x", share_consents: 1 }, T1) === "book_mismatch", r.status);

  // Consent given by someone other than the book's owner does not count.
  await B.recordConsent(db, { receipt_id: "cr_share_intruder", user_id: "own_b", book_id: W.a.book, scope: "client_share", now: T0 });
  const byOther = await createGrant(db, { artifact_id: W.a.arts[0].id, book_id: W.a.book, recipient_ref: "rcp_y", expires_at: EXP, now: T0, random: rnd });
  check("a consent receipt held by another tenant's user for this book is not the owner's consent", byOther.ok === false && byOther.reason === "share_consent_required", byOther);

  // A missing book row (restored out of order) fails closed.
  check("a grant whose book row is missing is refused", grantRefusal({ revoked_at: null, expires_at: EXP, artifact_status: "issued", book_id: "bk_a", artifact_book_id: "bk_a", book_owner: null, share_consents: 1 }, T1) === "book_unknown");
  check("an unknown grant is refused", grantRefusal(null, T1) === "unknown_grant");
}

/* ================= 3. Replay after revocation (criterion 2) ================= */
{
  const db = freshDb();
  const W = await world(db);
  const A = W.a;
  let charges = 0;
  const deps = { now: T2, r2, signer, recheck: approvalRecheck(db, T2), charge: async () => { charges++; }, render: async () => new TextEncoder().encode("{}") };
  const before = bucket.size;
  const job = await createIssueJob(db, { org_id: A.owner, idempotency_key: "idem-a-replay", book_id: A.book, review_id: A.review_id, revision_digest: A.digest, formats: ["json", "csv"], archive: true, now: T1 });
  await B.revokeConsent(db, { user_id: A.owner, scope: "archive", book_id: A.book, now: T2 });
  const p1 = await processIssueJob(db, job.job.id, deps);
  const p2 = await processIssueJob(db, job.job.id, deps);
  const rows = (await db.prepare("SELECT * FROM pro_issue_jobs WHERE job_id = ?").bind(job.job.id).all()).results;
  check("archive consent withdrawn after enqueue: the job ends denied with an attributable reason", p1.state === "denied" && p1.reason === "archive_consent_withdrawn", p1);
  check("replaying the job: no second disposition, no stored object, no issued row, no charge",
    p2.duplicate === true && p2.state === "denied" && rows.length === 1 && rows[0].last_error === "archive_consent_withdrawn" && bucket.size === before && charges === 0 &&
    !(await db.prepare("SELECT 1 FROM pro_issued WHERE job_id = ?").bind(job.job.id).first()), { p2, rows, size: bucket.size, before, charges });

  // Withdrawal between render and release (second recheck) also wins.
  await B.recordConsent(db, { receipt_id: "cr_arch_a2", user_id: A.owner, book_id: A.book, scope: "archive", now: T2 });
  const j2 = await createIssueJob(db, { org_id: A.owner, idempotency_key: "idem-a-replay-2", book_id: A.book, review_id: A.review_id, revision_digest: A.digest, formats: ["json"], archive: true, now: T2 });
  const racing = { ...deps, render: async () => { await B.revokeConsent(db, { user_id: A.owner, scope: "archive", book_id: A.book, now: T2 }); return new TextEncoder().encode("{}"); } };
  const pr = await processIssueJob(db, j2.job.id, racing);
  const pr2 = await processIssueJob(db, j2.job.id, deps);
  check("consent withdrawn during render: denied at the release recheck, nothing issued, replay is a duplicate",
    pr.state === "denied" && pr.reason === "archive_consent_withdrawn" && pr2.duplicate && !(await db.prepare("SELECT 1 FROM pro_issued WHERE job_id = ?").bind(j2.job.id).first()), { pr, pr2 });
  const orphan = [...bucket.keys()].filter((k) => k.includes(j2.job.id));
  check("a withdrawal during render removes the file it had already stored", orphan.length === 0, orphan);
}

/* ================= 4. Restore of a backup taken before withdrawal (criterion 3) ================= */
const R = {};
{
  const db = freshDb();
  const W = await world(db);
  const A = W.a;
  await B.recordConsent(db, { receipt_id: "cr_share_a", user_id: A.owner, book_id: A.book, scope: "client_share", now: T0 });
  await B.recordConsent(db, { receipt_id: "cr_share_b", user_id: W.b.owner, book_id: W.b.book, scope: "client_share", now: T0 });
  const gShare = await createGrant(db, { artifact_id: A.arts[0].id, book_id: A.book, recipient_ref: "rcp_1", expires_at: EXP, now: T0, random: rnd });
  const gB = await createGrant(db, { artifact_id: W.b.arts[0].id, book_id: W.b.book, recipient_ref: "rcp_b", expires_at: EXP, now: T0, random: rnd });
  const gB2 = await createGrant(db, { artifact_id: W.b.arts[1].id, book_id: W.b.book, recipient_ref: "rcp_b2", expires_at: EXP, now: T0, random: rnd });
  const downloaded = await retrieve(db, r2, { token: gShare.token, format: "json", now: T0 });
  check("set-up: the recipient downloaded the copy before the backup", downloaded.status === 200);
  const etag = downloaded.headers.etag;
  const logAtBackup = await readLog(db);
  const file = backup(db);

  // After the backup point: consent withdrawn (book A), a copy withdrawn and a grant revoked (book B), a mandate revoked, a correction.
  await B.revokeConsent(db, { user_id: A.owner, scope: "client_share", book_id: A.book, now: T2 });
  await correct(db, { correction_id: "corr_b", artifact_id: W.b.arts[0].id, kind: "withdrawal", reason: "synthetic withdrawal", now: T2 });
  await revokeGrant(db, { grant_id: gB2.grant_id, now: T2 });
  await B.revokeMandate(db, { mandate_id: "md_a", now: T2 });
  const log = await readLog(db);
  const head = attest(log);   // kept outside the restored D1 (#941: append-only R2 ledger)
  check("the log after the backup point carries consent, grant, artifact and mandate entries",
    ["consent", "grant", "artifact", "mandate"].every((k) => log.slice(logAtBackup.length).some((r) => r.kind === k)), log);

  const restored = restore(file);
  const stale = await retrieve(restored, r2, { token: gShare.token, format: "json", now: T3 });
  check("(hazard shown) before reconciliation the restored database would serve the withdrawn link", stale.status === 200, stale.status);

  const rec = await reconcileAfterRestore(restored, log, { attested: head });
  check("reconciliation against the attested head is verified and refuses nothing", rec.ok && rec.reasons.length === 0 && rec.rejected.length === 0, rec);
  const reads = await Promise.all([
    retrieve(restored, r2, { token: gShare.token, format: "json", now: T3 }),
    retrieve(restored, r2, { token: gShare.token, format: "json", if_none_match: etag, now: T3 }),
    history(restored, { token: gShare.token, now: T3 }),
    retrieve(restored, r2, { token: gB.token, format: "json", now: T3 }),
    retrieve(restored, r2, { token: gB2.token, format: "json", now: T3 }),
  ]);
  check("after reconciliation: withdrawn consent, withdrawn copy and revoked grant all read 404, stale etag included",
    reads.every((x) => x.status === 404), reads.map((x) => x.status));
  check("the revoked mandate is closed again", (await B.authorizeBook(restored, { user_id: "rev_a", book_id: A.book, action: "read", now: T3 })).ok !== true);
  check("the restored consent row is revoked again", !(await B.activeConsent(restored, { user_id: A.owner, scope: "client_share", book_id: A.book })));
  const again = await reconcileAfterRestore(restored, log, { attested: head });
  check("replaying the reconciliation changes nothing and stays verified", again.ok && again.applied === 0, again);
  Object.assign(R, { file, log, head, gShare, gB, gB2 });
}

/* ================= 5. Missing, older or inconsistent records keep access closed (criterion 3) ================= */
{
  const { file, log, head } = R;
  const cases = [
    ["no attested head", log, undefined, "no_attested_head"],
    ["a truncated (older) log", log.slice(0, -1), head, "log_older_than_attested"],
    ["an attestation older than the log", log, { count: log.length - 1, digest: revocationLogDigest(log.slice(0, -1)) }, "attestation_older_than_log"],
    ["an edited entry", log.map((r, i) => (i === log.length - 1 ? { ...r, at: "2026-12-10T10:59:00Z" } : r)), head, "log_digest_mismatch"],
    ["entries out of order", [...log].reverse(), { count: log.length, digest: revocationLogDigest([...log].reverse()) }, "log_order_invalid"],
    ["an unknown kind", [...log, { seq: 999, kind: "client", ref_id: "x", at: T2 }], attest([...log, { seq: 999, kind: "client", ref_id: "x", at: T2 }]), "entries_rejected"],
    ["a correction without detail", [...log, { seq: 999, kind: "correction", ref_id: "art_x", at: T2, detail: "{" }], attest([...log, { seq: 999, kind: "correction", ref_id: "art_x", at: T2, detail: "{" }]), "entries_rejected"],
    ["an entry without a time", [...log, { seq: 999, kind: "grant", ref_id: "gr_x", at: "" }], attest([...log, { seq: 999, kind: "grant", ref_id: "gr_x", at: "" }]), "entries_rejected"],
    ["an unreadable log", null, head, "log_unreadable"],
  ];
  for (const [label, entries, attested, reason] of cases) {
    const db = restore(file);
    const rec = await reconcileAfterRestore(db, entries, { attested });
    check(`${label}: not ok (${reason})`, rec.ok === false && rec.reasons.includes(reason), rec.reasons);
  }
  // Even an unverified log is applied: it only narrows access.
  const db = restore(file);
  const partial = await reconcileAfterRestore(db, log, { attested: undefined });
  check("an unverified log is still applied (revocations only narrow access)", partial.ok === false && partial.applied > 0 &&
    (await retrieve(db, r2, { token: R.gShare.token, format: "json", now: T3 })).status === 404, partial);
  check("the module recognises exactly five revocation kinds", REVOCATION_KINDS.join() === "grant,artifact,mandate,correction,consent");
}

/* ================= 6. Offline reconciliation record (criterion 5) ================= */
{
  const { file, log, head } = R;
  let t = 1000;
  const clock = () => (t += 7);
  const db = restore(file);
  const rep = await restoreReport(db, log, { attested: head, now: T3, clock });
  check("report: verified log, every affected read denied, zero unauthorized open reads, resume allowed",
    rep.log.verified && rep.reads.unauthorized_open === 0 && rep.reads.denied === rep.reads.checked && rep.reads.checked >= 4 && rep.resume_allowed === true, rep);
  check("report: affected objects counted per class", rep.affected.consent === 1 && rep.affected.artifact === 1 && rep.affected.mandate === 1 && rep.affected.grant >= 2, rep.affected);
  check("report: a copy downloaded before revocation is counted as beyond service control (lower bound)",
    rep.unresolved_copies.served_before_revocation === 1 && rep.unresolved_copies.lower_bound === true && /cannot be recalled/.test(rep.unresolved_copies.note), rep.unresolved_copies);
  check("report: elapsed reconciliation time is recorded", rep.elapsed_ms > 0, rep.elapsed_ms);
  const text = JSON.stringify(rep);
  check("report carries no token, recipient, owner or client alias", !/tok_|rcp_|own_a|own_b|Synthetic client/.test(text), text.slice(0, 200));

  // A log missing the consent entry (and the reviewer's removal, which would close the link too): nothing looks open (the link is not even "affected"), so only the attestation catches it.
  const dbMiss = restore(file);
  const missing = log.filter((r) => !["consent", "mandate"].includes(r.kind) && !(r.kind === "grant" && r.ref_id === R.gShare.grant_id));
  const repMiss = await restoreReport(dbMiss, missing, { attested: head, now: T3, clock });
  check("a log that lost the consent withdrawal: resume refused by the attestation although no affected read looks open",
    repMiss.resume_allowed === false && repMiss.reads.unauthorized_open === 0 && repMiss.log.verified === false, repMiss.log);
  check("…and the withdrawn link is indeed still open on that database (why resume must stay refused)",
    (await retrieve(dbMiss, r2, { token: R.gShare.token, format: "json", now: T3 })).status === 200);

  // A revocation whose target row is already gone after restore still reports, with nothing reopened.
  const dbOpen = restore(file);
  await reconcileAfterRestore(dbOpen, log, { attested: head });
  dbOpen.db.exec("DROP TRIGGER pro_access_grants_stay_revoked"); // the database itself refuses this; test the reconciliation without that guard
  await dbOpen.prepare("UPDATE pro_access_grants SET revoked_at = NULL WHERE grant_id = ?").bind(R.gB2.grant_id).run(); // a stale writer re-opens one grant
  // Re-running the report re-applies the log first, so the stale write is closed again before counting.
  const repOpen = await restoreReport(dbOpen, log, { attested: head, now: T3, clock });
  check("a stale writer re-opening a grant is closed again by the next reconciliation", repOpen.reads.unauthorized_open === 0 && repOpen.applied_by_kind.grant === 1, repOpen.applied_by_kind);
}

/* ================= 7. Corrections and withdrawals keep their record and notices through a restore (#781) ================= */
{
  const db = freshDb();
  const W = await world(db);
  const [c1, c2] = W.a.arts.map((x) => x.id), [b1, b2] = W.b.arts.map((x) => x.id);
  for (const t of ["a", "b"]) await B.recordConsent(db, { receipt_id: `cr_share_${t}`, user_id: W[t].owner, book_id: W[t].book, scope: "client_share", now: T0 });
  const link = (t, artifact_id, ref, now = T0) => createGrant(db, { artifact_id, book_id: W[t].book, recipient_ref: ref, expires_at: EXP, now, random: rnd });
  const g1 = await link("a", c1, "rcp_1"), g2 = await link("a", c1, "rcp_2"), g3 = await link("a", c1, "rcp_3"), gone = await link("a", c1, "rcp_4");
  const w1 = await link("b", b1, "rcp_5"), w2 = await link("b", b1, "rcp_6");
  for (const g of [g1, gone]) await retrieve(db, r2, { token: g.token, format: "json", now: T0 });
  await revokeGrant(db, { grant_id: gone.grant_id, now: T0 });
  const file = backup(db);
  const fixed = await correct(db, { correction_id: "co_a", artifact_id: c1, replacement_id: c2, kind: "correction", reason: "price source corrected", now: T2 });
  await revokeGrant(db, { grant_id: g3.grant_id, now: T2 });
  await correct(db, { correction_id: "co_b", artifact_id: b1, kind: "withdrawal", reason: "issued in error", now: T2 });
  const after = backup(db);
  const log = await readLog(db), head = attest(log);
  const issueCopy = async (d, key, review_id, revision_digest) => {
    const { job } = await createIssueJob(d, { org_id: W.a.owner, idempotency_key: `idem-a-${key}`, book_id: W.a.book, review_id, revision_digest, formats: ["json"], archive: true, now: T0 });
    await processIssueJob(d, job.id, { now: T0, r2, signer, recheck: approvalRecheck(d, T0), render: async () => new TextEncoder().encode(JSON.stringify({ synthetic: "a", copy: key })) });
    return (await d.prepare("SELECT artifact_id FROM pro_issued WHERE job_id = ?").bind(job.id).first()).artifact_id;
  };
  const notices = async (d) => (await d.prepare("SELECT notice_id, correction_id, grant_id, state FROM pro_notices ORDER BY notice_id").all()).results;
  const records = async (d) => (await d.prepare("SELECT * FROM pro_corrections ORDER BY correction_id").all()).results;
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const live = await notices(db), open = live.filter((n) => n.grant_id !== g3.grant_id);

  const back = restore(file);
  const rep = await restoreReport(back, log, { attested: head, now: T3 });
  const h1 = await history(back, { token: g1.token, now: T3 });
  check("a restore brings back one pending notice per open link of the corrected and the withdrawn copy, under the same ids", open.length === 4 && same(await notices(back), open), await notices(back));
  check("…the reader of the corrected copy sees one pending notice again", h1.body.pending_notices === 1 && h1.body.status === "superseded", h1.body);
  check("…a link the log or the backup shows as revoked gets no notice", !(await notices(back)).some((n) => [g3.grant_id, gone.grant_id].includes(n.grant_id)));
  check("…the correction and the withdrawal keep their id, reason and time", same(await records(back), await records(db)), await records(back));
  check("…and the withdrawn copy stays closed", (await history(back, { token: w1.token, now: T3 })).status === 404 && (await retrieve(back, r2, { token: w2.token, format: "json", now: T3 })).status === 404);
  check("report: links, pending notices and downloads of corrected and withdrawn copies are counted; a link stopped before the correction counts only for the file its reader still has",
    same(rep.corrected, { copies: 1, links: 3, pending_notices: 2, downloaded_links: 2, without_record: 0, not_in_database: 0 }) && fixed.notices === 3 && same(rep.withdrawn, { copies: 1, links: 2, pending_notices: 2, downloaded_links: 0, without_record: 0, not_in_database: 0 }) && rep.notices_restored === 4 && rep.resume_allowed, rep);
  check("report: it never says that a downloaded copy was deleted", /cannot be recalled or deleted/.test(rep.unresolved_copies.note) && !/(was|were|been) (deleted|removed|recalled)/.test(JSON.stringify(rep)));
  const twice = await reconcileAfterRestore(back, log, { attested: head });
  check("replaying again adds no notice and no record", twice.applied === 0 && twice.notices_restored === 0 && (await notices(back)).length === 4 && (await records(back)).length === 2, twice);

  // The backup already holds the correction; one person was told, and a link was made after it.
  const shown = restore(after);
  await shown.prepare("UPDATE pro_notices SET state = 'shown' WHERE grant_id = ?").bind(g1.grant_id).run();
  await shown.prepare("INSERT INTO pro_access_grants (grant_id, artifact_id, book_id, recipient_ref, expires_at, created_at) VALUES ('gr_later', ?, ?, 'rcp_7', ?, ?)").bind(c1, W.a.book, EXP, T3).run();
  const before = await notices(shown), told = await restoreReport(shown, log, { attested: head, now: T3 });
  check("a notice already shown stays shown, and a link made after the correction gets none", same(await notices(shown), before) && told.notices_restored === 0 && told.corrected.pending_notices === 1 && told.corrected.links === 3, told.corrected);

  // The replacement was issued after the backup, so the restored database does not have it.
  const lost = restore(file);
  const other = log.map((r) => (r.kind === "correction" ? { ...r, detail: JSON.stringify({ ...JSON.parse(r.detail), replacement_id: "art_after_backup" }) } : r));
  await reconcileAfterRestore(lost, other, { attested: attest(other) });
  const hl = await history(lost, { token: g1.token, now: T3 });
  check("a replacement that is not in the backup: still marked as replaced, with the reason and the notice, and no replacement is named",
    hl.body.status === "superseded" && hl.body.pending_notices === 1 && hl.body.corrections[0]?.reason === "price source corrected" && hl.body.replacement === null && hl.body.replaced_by === null, hl.body);

  // Entries written before a withdrawal carried its detail.
  const old = log.map((r) => (r.kind === "artifact" ? { ...r, detail: null } : r)), odb = restore(file);
  const orep = await restoreReport(odb, old, { attested: attest(old), now: T3 });
  check("an older withdrawal entry without detail closes the copy, does not block, and is counted as without a record",
    orep.resume_allowed && orep.withdrawn.without_record === 1 && orep.withdrawn.pending_notices === 0 && orep.withdrawn.links === 2 && (await history(odb, { token: w1.token, now: T3 })).status === 404, orep);
  const bad = log.map((r) => (r.kind === "artifact" ? { ...r, detail: "{" } : r)), bdb = restore(file);
  const brep = await restoreReport(bdb, bad, { attested: attest(bad), now: T3 });
  check("an unreadable withdrawal detail still closes the copy, and resume is refused", brep.resume_allowed === false && brep.rejected[0]?.reason === "withdrawal_detail_invalid" && (await history(bdb, { token: w1.token, now: T3 })).status === 404, brep.rejected);
  const empty = freshDb(), erep = await reconcileAfterRestore(empty, log, { attested: head });
  check("entries of copies that are gone, as after an account deletion, write nothing and stop nothing", erep.ok && (await records(empty)).length === 0 && (await notices(empty)).length === 0, erep);
  const nrep = await restoreReport(freshDb(), log, { attested: head, now: T3 });
  check("report: a copy that is not in the database is counted as that, not as an entry without a record", [nrep.corrected, nrep.withdrawn].every((x) => same(x, { copies: 1, links: 0, pending_notices: 0, downloaded_links: 0, without_record: 0, not_in_database: 1 })), nrep);

  // A log that names a copy of another book as the replacement.
  const cross = log.map((r) => (r.kind === "correction" ? { ...r, detail: JSON.stringify({ ...JSON.parse(r.detail), replacement_id: b2 }) } : r)), xdb = restore(file);
  await reconcileAfterRestore(xdb, cross, { attested: attest(cross) });
  const xrow = await xdb.prepare("SELECT i.status, i.replaced_by, c.replacement_id FROM pro_issued i JOIN pro_corrections c ON c.artifact_id = i.artifact_id WHERE i.artifact_id = ?").bind(c1).first();
  check("a replayed correction never points to a copy of another book", same(xrow, { status: "superseded", replaced_by: null, replacement_id: null }), xrow);

  // A copy already replaced is withdrawn after the backup: the replacement it names afterwards is the same as before the restore.
  const again = restore(after), c3 = await issueCopy(again, "0003", W.a.review_id, W.a.digest), third = backup(again);
  for (const [name, replacement_id, want] of [["names another copy", c3, c3], ["names none", null, c2]]) {
    const live = restore(third), late = restore(third);
    await correct(live, { correction_id: "co_d", artifact_id: c1, replacement_id, kind: "withdrawal", reason: "both wrong", now: T3 });
    const l = await readLog(live), by = async (d) => (await d.prepare("SELECT status, replaced_by FROM pro_issued WHERE artifact_id = ?").bind(c1).first());
    await reconcileAfterRestore(late, l, { attested: attest(l) });
    check(`a replayed withdrawal that ${name} leaves the same replacement on record as the withdrawal itself`, same(await by(late), { status: "withdrawn", replaced_by: want }) && same(await by(live), await by(late)), await by(late));
  }

  /* what the reader of a replaced copy learns about the replacement */
  const rowOf = (id) => db.prepare("SELECT * FROM pro_issued WHERE artifact_id = ?").bind(id).first();
  const next = await rowOf(c2), read = async (d = db, token = g1.token) => (await history(d, { token, now: T3 }));
  const want = (status) => ({ artifact_id: c2, format: "json", sha256: next.sha256, issued_at: next.issued_at, status });
  check("the reader of a replaced copy gets the replacement's fingerprint, date and state, and no other field", same((await read()).body.replacement, want("issued")), (await read()).body.replacement);
  const foreign = restore(after), fb = (await foreign.prepare("SELECT sha256 FROM pro_issued WHERE artifact_id = ?").bind(b2).first()).sha256;
  await foreign.prepare("UPDATE pro_issued SET replaced_by = ? WHERE artifact_id = ?").bind(b2, c1).run();
  await foreign.prepare("UPDATE pro_corrections SET replacement_id = ? WHERE correction_id = 'co_a'").bind(b2).run();
  const hf = await read(foreign);
  check("a row that points to a copy of another book names nothing of it", hf.status === 200 && hf.body.replacement === null && hf.body.replaced_by === null && !JSON.stringify(hf.body).includes(b2) && !JSON.stringify(hf.body).includes(fb), hf.body);
  const damaged = restore(after);
  damaged.db.exec("DROP TRIGGER pro_issued_is_fixed");
  await damaged.prepare("UPDATE pro_issued SET sha256 = ? WHERE artifact_id = ?").bind("0".repeat(64), c2).run();
  check("a replacement whose record is damaged is not named", (await read(damaged)).body.replacement === null);

  /* the replacement has a review of its own, and that approval is withdrawn */
  const own = restore(file), dig = "sha256:" + "cc".repeat(32);
  const { review_id } = await B.openReview(own, { book_id: W.a.book, revision_digest: dig, manifest_digest: dig, author: W.a.owner, now: T0 });
  await B.transition(own, { review_id, to: "submitted", actor: W.a.owner, now: T0 });
  await B.transition(own, { review_id, to: "approved", actor: "rev_a", now: T0 });
  const c4 = await issueCopy(own, "0004", review_id, dig);
  await correct(own, { correction_id: "co_e", artifact_id: c1, replacement_id: c4, kind: "correction", reason: "price source corrected", now: T2 });
  const stateOf = async (d) => { const h = await history(d, { token: g1.token, now: T3 }); return [h.status, h.body?.replacement?.artifact_id, h.body?.replacement?.status]; };
  const linkable = () => createGrant(own, { artifact_id: c4, book_id: W.a.book, recipient_ref: "rcp_8", expires_at: EXP, now: T3, random: rnd });
  const open1 = await stateOf(own), link1 = await linkable();
  // The plan cannot be read when the replacement is checked, after the reader's own copy was.
  let reads = 0;
  const flaky = { prepare: (q) => { if (/FROM subscriptions/.test(q) && ++reads > 1) throw new Error("synthetic read failure"); return own.prepare(q); } };
  const unsure = await stateOf(flaky);
  await B.transition(own, { review_id, to: "withdrawn", actor: "rev_a", now: T3 });
  const shut = await stateOf(own), link2 = await linkable(), named = (await history(own, { token: g1.token, now: T3 })).body.replacement;
  check("a replacement is called issued only while a link to it could open; otherwise it is unavailable, without the reason",
    same(open1, [200, c4, "issued"]) && link1.ok && same(shut, [200, c4, "unavailable"]) && link2.reason === "withdrawn" && same(Object.keys(named), ["artifact_id", "format", "sha256", "issued_at", "status"]), { open1, shut, link2, named });
  check("a replacement that cannot be checked just now is unconfirmed, not issued", reads === 2 && same(unsure, [200, c4, "unconfirmed"]), { reads, unsure });

  await correct(db, { correction_id: "co_c", artifact_id: c2, kind: "withdrawal", reason: "second error", now: T3 });
  const hw = await read();
  check("a replacement that was withdrawn later says so, without its reason", same(hw.body.replacement, want("withdrawn")) && !JSON.stringify(hw.body).includes("second error"), hw.body);
  const denied = [await read(db, g3.token), await read(db, w1.token), await read(db, "tok_unknown")];
  check("a stopped link, a withdrawn copy and an unknown link learn nothing about a replacement", denied.every((x) => x.status === 404 && x.body === null), denied);
}

fs.rmSync(tmp, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok).length;
console.log(`\npro-revocation-restore: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
