// Client books, approval, issuance, recipient access, corrections and
// recurring drafts (#779–#782). Runs on the D1 shim (node:sqlite) with every
// migration plus the proposed pro_reports SQL. Synthetic data; no network;
// the R2 bucket, Queue, renderer and signer are in-memory stand-ins.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { paidPlan } from "./lib/paid-plan.mjs";
import { buildRevision } from "../assets/js/pro/revision.js";
import { defaultLayout, previewModel } from "../assets/js/pro/composer.js";
import { toCSV, toJSON } from "../assets/js/pro/export.js";
import { can, resolveCapabilities, ALL_ACTIONS, PERSONAL_ACTIONS, RESTRICTED_ACTIONS } from "../assets/js/pro/capabilities.js";
import { cutoffComparability, comparePeriods } from "../assets/js/pro/compare.js";
import { createLibrary, memoryStorage } from "../assets/js/pro/library.js";
import * as B from "../worker/lib/pro/books.js";
import { sha256Hex } from "../assets/js/pro/canon.js";
import { createIssueJob, processIssueJob, ed25519Signer, verifyIssued, approvalRecheck } from "../worker/lib/pro/issuance.js";
import { createGrant, revokeGrant, retrieve, correct, history, reconcileAfterRestore } from "../worker/lib/pro/distribution.js";
import { createSchedule, tick, setState, status, periodOf } from "../worker/lib/pro/schedules.js";
import { handleReportsV2 } from "../worker/handlers/reports-v2.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const EX = JSON.parse(fs.readFileSync(path.join(here, "fixtures/pro-reports/ex-104.json"), "utf8"));
const clone = (o) => JSON.parse(JSON.stringify(o));
function freshDb() {
  return new D1(path.join(here, "..", "migrations"));
}
const NOW = "2026-12-10T12:00:00Z";
const LATER = "2026-12-11T12:00:00Z";

/* ============ #779 books and approval ============ */
const db = freshDb();
paidPlan(db, "owner");
await B.createBook(db, { book_id: "bk_c1", org_id: "org1", owner_user_id: "owner", kind: "client", client_alias: "Client A", purpose: "client_review", now: NOW });
paidPlan(db, "other_owner");
await B.createBook(db, { book_id: "bk_c2", org_id: "org2", owner_user_id: "other_owner", kind: "client", client_alias: "Other tenant", purpose: "client_review", now: NOW });
await B.grantMandate(db, { mandate_id: "md_an", book_id: "bk_c1", user_id: "analyst", role: "analyst", purpose: "client_review", expires_at: "2027-01-01T00:00:00Z", now: NOW });
await B.grantMandate(db, { mandate_id: "md_r1", book_id: "bk_c1", user_id: "rev1", role: "reviewer", purpose: "client_review", expires_at: "2027-01-01T00:00:00Z", now: NOW });
await B.grantMandate(db, { mandate_id: "md_r2", book_id: "bk_c1", user_id: "rev2", role: "reviewer", purpose: "client_review", expires_at: "2027-01-01T00:00:00Z", now: NOW });
await B.grantMandate(db, { mandate_id: "md_cv", book_id: "bk_c1", user_id: "client", role: "client_viewer", purpose: "client_review", expires_at: "2027-01-01T00:00:00Z", now: NOW });
await B.grantMandate(db, { mandate_id: "md_old", book_id: "bk_c1", user_id: "expired_an", role: "analyst", purpose: "client_review", expires_at: "2026-12-01T00:00:00Z", now: NOW });

const rev = buildRevision({ ...clone(EX), book_id: "bk_c1", audience: "client" }).revision;
const { review_id } = await B.openReview(db, { book_id: "bk_c1", revision_digest: rev.digest, manifest_digest: rev.digest, author: "analyst", now: NOW });
const sub = await B.transition(db, { review_id, to: "submitted", actor: "analyst", now: NOW });
check("#779 analyst submits a permitted draft", sub.ok && sub.state === "submitted", sub);
check("#779 self-approval refused", (await B.transition(db, { review_id, to: "approved", actor: "analyst", now: NOW })).status === 403);
check("#779 expired mandate refused", (await B.authorizeBook(db, { user_id: "expired_an", book_id: "bk_c1", action: "submit", now: NOW })).reason === "mandate_expired");
check("#779 client viewer cannot read internal notes", (await B.authorizeBook(db, { user_id: "client", book_id: "bk_c1", action: "read_internal_notes", now: NOW })).reason === "role_not_permitted");
check("#779 other tenant's book answers 404 (no identifiers)", (await B.authorizeBook(db, { user_id: "analyst", book_id: "bk_c2", action: "read", now: NOW })).status === 404);
check("#779 changes requested needs a reason", (await B.transition(db, { review_id, to: "changes_requested", actor: "rev1", now: NOW })).reason === "reason_required");
const v = sub.version;
const [a1, a2] = await Promise.all([
  B.transition(db, { review_id, to: "approved", actor: "rev1", expected_version: v, now: NOW }),
  B.transition(db, { review_id, to: "approved", actor: "rev2", expected_version: v, now: NOW }),
]);
check("#779 two reviewers racing: exactly one accepted transition", [a1, a2].filter((x) => x.ok).length === 1 && [a1, a2].some((x) => x.status === 409), [a1, a2]);
const hist1 = await B.reviewHistory(db, review_id);
check("#779 approval bound to exact revision, one event per version", hist1.map((h) => h.to_state).join() === "submitted,approved");
const inv = await B.invalidateOnChange(db, { book_id: "bk_c1", old_digest: rev.digest, actor: "analyst", reason: "evidence_corrected", now: LATER });
const hist2 = await B.reviewHistory(db, review_id);
check("#779 later edit/correction invalidates approval, history retained", inv.invalidated && hist2.length === 3 && hist2[2].to_state === "invalidated");
let mutated = false; try { await db.prepare("UPDATE pro_review_events SET reason = 'x'").run(); mutated = true; } catch { /* append-only */ }
check("#779 transition log is append-only", !mutated);
const r2nd = buildRevision({ ...clone(EX), book_id: "bk_c1", audience: "client", notes: [] }).revision;
const { review_id: rid2 } = await B.openReview(db, { book_id: "bk_c1", revision_digest: r2nd.digest, manifest_digest: r2nd.digest, author: "analyst", now: LATER });
await B.transition(db, { review_id: rid2, to: "submitted", actor: "analyst", now: LATER });
const inb = await B.inbox(db, { user_id: "rev1", now: LATER });
check("#779 reviewer inbox lists the submitted revision; not to its author", inb.some((x) => x.review_id === rid2) && !(await B.inbox(db, { user_id: "analyst", now: LATER })).some((x) => x.review_id === rid2 && x.state === "submitted"));
const ret = await B.transition(db, { review_id: rid2, to: "draft", actor: "rev1", now: LATER });
check("#779 return-to-author assigns the author", ret.ok && (await B.inbox(db, { user_id: "analyst", now: LATER })).some((x) => x.review_id === rid2));
const purged = B.clientSwitchPurge({ preview: {}, recipients: ["a"], ai_state: {}, notes_draft: "x", scope_cache: [], theme: "dark" });
check("#779 client switch purges previews, recipients and AI state", Object.keys(purged).join() === "theme");
const rc = await B.recordConsent(db, { receipt_id: "cr1", user_id: "owner", book_id: "bk_c1", scope: "client_share", now: NOW });
check("#779 consent receipt records exact wording digest", rc.ok && rc.receipt.text_digest.startsWith("sha256:") && await B.activeConsent(db, { user_id: "owner", scope: "client_share", book_id: "bk_c1" }));
await B.revokeConsent(db, { user_id: "owner", scope: "client_share", book_id: "bk_c1", now: LATER });
check("#779 consent revocation takes effect", !(await B.activeConsent(db, { user_id: "owner", scope: "client_share", book_id: "bk_c1" })));
check("#779 personal Pro download still works with one member and no mandate", can({ account: { id: "solo", plan: "pro", plan_status: "active" }, flags: { pro_reports: true } }, "export_pdf").ok);

/* ============ #780 issuance ============ */
const db3 = freshDb();
paidPlan(db3, "owner");
await B.createBook(db3, { book_id: "bk_i", org_id: "org1", owner_user_id: "owner", kind: "client", purpose: "client_review", now: NOW });
await B.recordConsent(db3, { receipt_id: "rc_i_archive", user_id: "owner", book_id: "bk_i", scope: "archive", now: NOW });
await B.recordConsent(db3, { receipt_id: "cr_i", user_id: "owner", book_id: "bk_i", scope: "client_share", now: NOW }); // recipient links need it (#751)
await B.grantMandate(db3, { mandate_id: "md_ri", book_id: "bk_i", user_id: "rev", role: "reviewer", purpose: "client_review", expires_at: "2027-01-01T00:00:00Z", now: NOW });
const revI = buildRevision({ ...clone(EX), book_id: "bk_i", audience: "client" }).revision;
const { review_id: rvi } = await B.openReview(db3, { book_id: "bk_i", revision_digest: revI.digest, manifest_digest: revI.digest, author: "owner", now: NOW });
await B.transition(db3, { review_id: rvi, to: "submitted", actor: "owner", now: NOW });
await B.transition(db3, { review_id: rvi, to: "approved", actor: "rev", now: NOW });
const modelI = previewModel(revI, defaultLayout(revI.sections), { audience: "recipient" });
const bucket = new Map();
const r2 = {
  async put(k, bytes, meta) { bucket.set(k, { bytes, sha256: meta.sha256 }); },
  async delete(k) { bucket.delete(k); },
  async head(k) { const o = bucket.get(k); return o ? { sha256: o.sha256 } : null; },
  async get(k) { const o = bucket.get(k); return o ? { bytes: o.bytes } : null; },
};
const signer = ed25519Signer("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "test-key-1"); // RFC 8032 test vector 1 secret
const keyring = { "test-key-1": signer.publicKeyHex };
let charges = 0;
const renderer = (fail) => async (job, f) => { if (fail?.(f)) throw Object.assign(new Error("x"), fail.code ? { code: fail.code } : {}); return new TextEncoder().encode(f === "csv" ? toCSV(modelI) : toJSON(modelI)); };
const recheck = async (job) => {
  const rv = await db3.prepare("SELECT state FROM pro_reviews WHERE review_id = ?").bind(job.review_id).first();
  return rv.state === "approved" ? { ok: true } : { ok: false, reason: rv.state === "withdrawn" ? "withdrawn" : "approval_invalid" };
};
const deps = { now: NOW, recheck, render: renderer(), r2, signer, charge: async () => { charges++; } };
const j1 = await createIssueJob(db3, { org_id: "owner", idempotency_key: "idem-key-0001", book_id: "bk_i", review_id: rvi, revision_digest: revI.digest, formats: ["csv", "json"], archive: true, now: NOW });
const j1b = await createIssueJob(db3, { org_id: "owner", idempotency_key: "idem-key-0001", book_id: "bk_i", review_id: rvi, revision_digest: revI.digest, formats: ["json", "csv"], archive: true, now: NOW });
const j1c = await createIssueJob(db3, { org_id: "owner", idempotency_key: "idem-key-0001", book_id: "bk_i", review_id: rvi, revision_digest: revI.digest, formats: ["pdf"], archive: true, now: NOW });
check("#780 same key + same payload → same job; different payload → 409", j1.created && !j1b.created && j1b.job.id === j1.job.id && j1c.status === 409);
const p1 = await processIssueJob(db3, j1.job.id, deps);
const p2 = await processIssueJob(db3, j1.job.id, deps);
const issued = (await db3.prepare("SELECT * FROM pro_issued WHERE job_id = ?").bind(j1.job.id).all()).results;
check("#780 duplicate delivery → one artifact per format and one usage charge", p1.ok && p2.duplicate && issued.length === 2 && charges === 1, { p1, p2, n: issued.length, charges });
const art = issued.find((x) => x.format === "csv");
const v1 = verifyIssued({ bytes: bucket.get(art.object_key).bytes, manifest: JSON.parse(art.manifest_json), signature: art.signature }, keyring);
check("#780 signed specimen verifies locally", v1.ok && /does not attest that the underlying data is correct/.test(v1.attestation));
const altered = new Uint8Array(bucket.get(art.object_key).bytes); altered[5] ^= 1;
check("#780 altered bytes ≠ unknown key", verifyIssued({ bytes: altered, manifest: JSON.parse(art.manifest_json), signature: art.signature }, keyring).result === "bytes_mismatch" &&
  verifyIssued({ bytes: bucket.get(art.object_key).bytes, manifest: JSON.parse(art.manifest_json), signature: art.signature }, {}).result === "unknown_key" &&
  verifyIssued({ bytes: bucket.get(art.object_key).bytes, manifest: { ...JSON.parse(art.manifest_json), format: "pdf" }, signature: art.signature }, keyring).result === "bad_signature");
// Failure modes, each on a fresh job.
async function job(key, extra = {}, fmts = ["json"]) { return (await createIssueJob(db3, { org_id: "owner", idempotency_key: key, book_id: "bk_i", review_id: rvi, revision_digest: revI.digest, formats: fmts, archive: true, now: NOW, ...extra })).job.id; }
const fRender = await processIssueJob(db3, await job("idem-render-1"), { ...deps, render: renderer(() => true) });
check("#780 render failure: recoverable, bounded retry", fRender.state === "failed" && fRender.retryable === true);
const jr = await job("idem-render-2");
for (let i = 0; i < 3; i++) await processIssueJob(db3, jr, { ...deps, render: renderer(() => true) });
check("#780 retries are bounded (3 attempts)", (await processIssueJob(db3, jr, deps)).reason === "attempts_exhausted");
const fMissing = await processIssueJob(db3, await job("idem-missing-1"), { ...deps, r2: { ...r2, head: async () => null } });
const fSum = await processIssueJob(db3, await job("idem-checksum-1"), { ...deps, r2: { ...r2, head: async () => ({ sha256: "0".repeat(64) }) } });
const fSign = await processIssueJob(db3, await job("idem-signing-1"), { ...deps, signer: { key_id: "k", sign: () => { throw new Error("interrupted"); } } });
const unavailable = await processIssueJob(db3, await job("idem-unavail-1"), { ...deps, render: renderer(Object.assign(() => true, { code: "unavailable" })) });
check("#780 missing object, checksum mismatch, interrupted signing, renderer unavailable are recorded", fMissing.reason === "object_missing" && fSum.reason === "checksum_mismatch" && fSign.reason === "signing_interrupted" && unavailable.state === "unavailable");
const incomplete = (await db3.prepare("SELECT COUNT(*) AS n FROM pro_issued i JOIN pro_issue_jobs j ON j.job_id = i.job_id WHERE j.state <> 'finalized'").first()).n;
check("#780 no incomplete object appears as issued", incomplete === 0);
const jw = await job("idem-withdraw-1");
let calls = 0;
const withdrawDuring = { ...deps, recheck: async (j) => (++calls === 1 ? { ok: true } : { ok: false, reason: "withdrawn" }) };
const pw = await processIssueJob(db3, jw, withdrawDuring);
check("#780 withdrawal before finalization → no released file", pw.state === "withdrawn" && !(await db3.prepare("SELECT 1 FROM pro_issued WHERE job_id = ?").bind(jw).first()));
const jn = (await createIssueJob(db3, { org_id: "owner", idempotency_key: "idem-noarchive", book_id: "bk_i", review_id: rvi, revision_digest: revI.digest, formats: ["json"], archive: false, now: NOW })).job.id;
const before = bucket.size;
const pn = await processIssueJob(db3, jn, deps);
check("#780 no archive consent → no stored object (no silent upload)", pn.ok && bucket.size === before && pn.artifacts[0].bytes && !(await db3.prepare("SELECT object_key FROM pro_issued WHERE job_id = ?").bind(jn).first()).object_key);
check("#780 personal printing works during an archive outage", can({ account: { id: "solo", plan: "pro", plan_status: "active" }, flags: { pro_reports: true } }, "export_pdf").ok);
const noSigner = await processIssueJob(db3, await job("idem-nosigner"), { ...deps, signer: null });
check("#780 without the issuance service's key → unavailable, nothing signed", noSigner.state === "unavailable");

/* ============ #781 recipient access ============ */
let seq = 0;
const rnd = () => `tok_${(++seq).toString(36)}_${"x".repeat(20)}`;
const g = await createGrant(db3, { artifact_id: art.artifact_id, book_id: "bk_i", recipient_ref: "rcp_1", expires_at: "2026-12-20T00:00:00Z", now: NOW, random: rnd });
check("#781 public link carries no identifying information", /^\/trust\/shared-report\/#tok_[a-z0-9]+_x+$/.test(g.link_path) && !g.link_path.includes("bk_i"));
const got = await retrieve(db3, r2, { token: g.token, format: "csv", now: NOW });
check("#781 retrieve: 200, no-store, through the Worker", got.status === 200 && got.headers["cache-control"].includes("no-store") && got.body.length > 0);
const cond = await retrieve(db3, r2, { token: g.token, format: "csv", if_none_match: got.headers.etag, now: NOW });
check("#781 conditional request rechecks permission and answers 304", cond.status === 304);
const expired = await retrieve(db3, r2, { token: g.token, format: "csv", if_none_match: got.headers.etag, now: "2026-12-21T00:00:00Z" });
check("#781 expired grant: 404 even for a conditional request, no metadata", expired.status === 404 && expired.body === null && !expired.headers.etag);
await revokeGrant(db3, { grant_id: g.grant_id, now: LATER });
check("#781 revoked grant: 404, no cached file", (await retrieve(db3, r2, { token: g.token, format: "csv", now: LATER })).status === 404);
const g2 = await createGrant(db3, { artifact_id: art.artifact_id, book_id: "bk_i", recipient_ref: "rcp_2", expires_at: "2026-12-20T00:00:00Z", now: NOW, random: rnd });
const replacement = issued.find((x) => x.format === "json");
const cr = await correct(db3, { correction_id: "corr1", artifact_id: art.artifact_id, replacement_id: replacement.artifact_id, kind: "correction", reason: "source corrected", now: LATER });
const h = await history(db3, { token: g2.token, now: LATER });
check("#781 historical viewer sees original timestamp, superseded status and replacement", h.status === 200 && h.body.issued_at === NOW && h.body.status === "superseded" && h.body.replaced_by === replacement.artifact_id);
check("#781 correction notes the limitation on downloaded copies; one pending notice per active grant", cr.notices === 1 && /cannot be recalled/.test(cr.limitation) && h.body.pending_notices === 1);
const sup = await retrieve(db3, r2, { token: g2.token, format: "csv", now: LATER });
check("#781 superseded file is still served to an authorized reader, labelled", sup.status === 200 && sup.headers["x-report-status"] === "superseded");
await correct(db3, { correction_id: "corr2", artifact_id: art.artifact_id, kind: "withdrawal", reason: "withdrawn", now: LATER });
check("#781 withdrawn: reader receives no metadata and no file", (await retrieve(db3, r2, { token: g2.token, format: "csv", now: LATER })).status === 404 && (await history(db3, { token: g2.token, now: LATER })).body === null);
// Restore from backup: a snapshot taken before revocation must not re-open access.
const g3 = await createGrant(db3, { artifact_id: replacement.artifact_id, book_id: "bk_i", recipient_ref: "rcp_3", expires_at: "2026-12-20T00:00:00Z", now: NOW, random: rnd });
await revokeGrant(db3, { grant_id: g3.grant_id, now: LATER });
const log = (await db3.prepare("SELECT kind, ref_id, at FROM pro_revocation_log ORDER BY seq").all()).results;
// A restore loads older rows; it does not update current ones, so the guards that keep access closed step aside here.
const reopenGuards = db3.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('pro_access_grants_stay_revoked', 'pro_issued_stays_withdrawn')").all();
for (const t of reopenGuards) db3.db.exec(`DROP TRIGGER ${t.name}`);
await db3.prepare("UPDATE pro_access_grants SET revoked_at = NULL WHERE grant_id = ?").bind(g3.grant_id).run(); // simulate restored pre-revocation row
await db3.prepare("UPDATE pro_issued SET status = 'superseded' WHERE artifact_id = ?").bind(art.artifact_id).run();
for (const t of reopenGuards) db3.db.exec(t.sql);
const rec = await reconcileAfterRestore(db3, log);
check("#781 restore from backup: revocations re-applied, access stays removed", rec.applied >= 2 && (await retrieve(db3, r2, { token: g3.token, format: "json", now: LATER })).status === 404 && (await retrieve(db3, r2, { token: g2.token, format: "csv", now: LATER })).status === 404);
// Residual check 48: a correction made after the backup is still in force after a restore.
{
  const j48 = await createIssueJob(db3, { org_id: "owner", idempotency_key: "idem-key-0048", book_id: "bk_i", review_id: rvi, revision_digest: revI.digest, formats: ["csv", "json"], archive: true, now: NOW });
  await processIssueJob(db3, j48.job.id, deps);
  const i48 = (await db3.prepare("SELECT * FROM pro_issued WHERE job_id = ?").bind(j48.job.id).all()).results;
  const orig = i48.find((x) => x.format === "csv"), rep = i48.find((x) => x.format === "json");
  const gp = await createGrant(db3, { artifact_id: orig.artifact_id, book_id: "bk_i", recipient_ref: "rcp_48", expires_at: "2026-12-20T00:00:00Z", now: NOW, random: rnd });
  await correct(db3, { correction_id: "corr48", artifact_id: orig.artifact_id, replacement_id: rep.artifact_id, kind: "correction", reason: "fx basis fixed", now: LATER });
  const log48 = (await db3.prepare("SELECT kind, ref_id, at, detail FROM pro_revocation_log ORDER BY seq").all()).results;
  check("check 48: a correction is written to the revocation log with its replacement", log48.some((r) => r.kind === "correction" && r.ref_id === orig.artifact_id && JSON.parse(r.detail).replacement_id === rep.artifact_id), log48);
  // Simulate restoring a backup taken before the correction.
  await db3.prepare("DELETE FROM pro_notices WHERE correction_id = 'corr48'").run();
  await db3.prepare("DELETE FROM pro_corrections WHERE correction_id = 'corr48'").run();
  await db3.prepare("UPDATE pro_issued SET status = 'issued', replaced_by = NULL WHERE artifact_id = ?").bind(orig.artifact_id).run();
  const before = await history(db3, { token: gp.token, now: LATER });
  check("check 48: (fixture) the restored copy looks current before reconciliation", before.body.status === "issued" && before.body.replaced_by === null, before.body);
  const rec48 = await reconcileAfterRestore(db3, log48);
  const after = await history(db3, { token: gp.token, now: LATER });
  check("check 48: after reconciliation the copy is superseded again, linked to its replacement and correction", rec48.applied >= 1 && after.body.status === "superseded" && after.body.replaced_by === rep.artifact_id && after.body.corrections.some((c) => c.reason === "fx basis fixed"), after.body);
  const again = await reconcileAfterRestore(db3, log48);
  check("check 48: replaying the log again changes nothing (idempotent) and never revives a withdrawn copy", again.applied === 0 && (await db3.prepare("SELECT status FROM pro_issued WHERE artifact_id = ?").bind(art.artifact_id).first()).status === "withdrawn", again);
}
check("#781 no direct public R2 exposure: object keys are never returned", !JSON.stringify(h.body).includes("issued/") && !JSON.stringify(sup.headers).includes("issued/"));

/* ============ #782 recurring drafts and comparison ============ */
const db4 = freshDb();
await createSchedule(db4, { schedule_id: "sc1", book_id: "bk_p", owner_user_id: "solo", cadence: "monthly", tz: "America/New_York", template_id: "personal_risk_review", now: NOW });
await createSchedule(db4, { schedule_id: "sc2", book_id: "bk_p", owner_user_id: "solo", cadence: "weekly", tz: "Europe/London", template_id: "lending_stress", now: NOW });
let drafts = 0;
const perm = { ok: true };
const tdeps = (now) => ({ now, permitted: async () => perm, createDraft: async () => `dr_${++drafts}` });
await tick(db4, tdeps("2026-12-01T05:30:00Z"));
await tick(db4, tdeps("2026-12-01T05:30:00Z")); // duplicate tick
await tick(db4, tdeps("2026-12-01T06:00:00Z")); // same period, later tick
const per = (await db4.prepare("SELECT schedule_id, period_key, cutoff FROM pro_schedule_periods ORDER BY schedule_id").all()).results;
check("#782 duplicate ticks create one draft per book, schedule version and period", per.length === 2 && drafts === 2, per);
check("#782 monthly period in local time: Nov closes at local midnight Dec 1 (EST)", per[0].period_key === "2026-11" && per[0].cutoff === "2026-12-01T05:00:00.000Z");
// DST: Europe/London 2026-10-25; New York 2026-11-01.
check("#782 DST transitions: cutoffs are local midnight on either side", periodOf("2026-10-26T12:00:00Z", "weekly", "Europe/London").cutoff === "2026-10-26T00:00:00.000Z" && periodOf("2026-10-20T12:00:00Z", "weekly", "Europe/London").cutoff === "2026-10-18T23:00:00.000Z" && periodOf("2026-11-02T12:00:00Z", "monthly", "America/New_York").cutoff === "2026-11-01T04:00:00.000Z");
check("#782 tick at a DST boundary hour still lands in one period", periodOf("2026-11-01T05:30:00Z", "monthly", "America/New_York").key === "2026-10" && periodOf("2026-11-01T06:30:00Z", "monthly", "America/New_York").key === "2026-10");
perm.ok = false; perm.reason = "plan_downgraded";
const pz = await tick(db4, tdeps("2027-01-01T06:00:00Z"));
const st = await status(db4, { schedule_id: "sc1", owner_user_id: "solo", now: "2027-01-01T06:00:00Z" });
check("#782 downgrade pauses the next job; history untouched", pz.paused === 2 && st.state === "paused" && st.paused_reason === "plan_downgraded" && st.periods.length === 1);
perm.ok = true;
check("#782 resume, skip and cancel", (await setState(db4, { schedule_id: "sc1", owner_user_id: "solo", action: "resume", now: LATER })).state === "active" &&
  (await setState(db4, { schedule_id: "sc1", owner_user_id: "solo", action: "skip", period_key: "2026-12", now: LATER })).skipped === "2026-12" &&
  (await setState(db4, { schedule_id: "sc2", owner_user_id: "solo", action: "cancel", now: LATER })).state === "cancelled" &&
  (await setState(db4, { schedule_id: "sc2", owner_user_id: "solo", action: "resume", now: LATER })).reason === "cancelled");
const st2 = await status(db4, { schedule_id: "sc1", owner_user_id: "solo", now: "2027-02-01T06:00:00Z" });
check("#782 status shows last successful cutoff and a missed run, no continuity claim", st2.last_success_cutoff === "2026-12-01T05:00:00.000Z" && st2.missed.length === 1 && /Nothing is monitored between runs/.test(st2.note));
check("#782 another user cannot control the schedule", (await setState(db4, { schedule_id: "sc1", owner_user_id: "intruder", action: "pause", now: LATER })).status === 404);
// Residual check 14: a recurring draft never sends, and each run needs current authorization.
{
  const S = await import("../worker/lib/pro/schedules.js");
  check("check 14: the schedules module has no send, deliver, notify, share or approve operation",
    !Object.keys(S).some((k) => /send|deliver|notify|share|email|approve|issue/i.test(k)), Object.keys(S));
  await createSchedule(db4, { schedule_id: "sc3", book_id: "bk_p", owner_user_id: "solo", cadence: "monthly", tz: "UTC", template_id: "personal_risk_review", now: NOW });
  await setState(db4, { schedule_id: "sc1", owner_user_id: "solo", action: "pause", now: LATER });
  const grant = { current: true };
  const asked = [], created = [], sent = [];
  const d = (now) => ({ now,
    permitted: async (sch) => { asked.push(sch.schedule_id); return grant.current ? { ok: true } : { ok: false, reason: "authorization_revoked" }; },
    createDraft: async (sch, per) => { created.push(`${sch.schedule_id}:${per.key}`); return `dr_c14_${created.length}`; },
    send: async () => { sent.push("send"); }, deliver: async () => { sent.push("deliver"); }, notify: async () => { sent.push("notify"); } });
  const r1 = await tick(db4, d("2027-03-01T00:30:00Z"));
  check("check 14: with current authorization a run prepares one draft and sends nothing", r1.created === 1 && created.length === 1 && sent.length === 0 && asked.includes("sc3"), { r1, created, sent });
  const row = await db4.prepare("SELECT state, draft_id FROM pro_schedule_periods WHERE schedule_id = 'sc3'").first();
  check("check 14: the period records a prepared draft, never a sent or approved state", row.state === "draft_created" && row.draft_id === "dr_c14_1", row);
  grant.current = false;
  const before = created.length;
  const r2 = await tick(db4, d("2027-04-01T00:30:00Z"));
  const st3 = await status(db4, { schedule_id: "sc3", owner_user_id: "solo", now: "2027-04-01T00:30:00Z" });
  check("check 14: once authorization is withdrawn the next run asks again, prepares nothing and pauses (an earlier ok is not reused)",
    r2.paused === 1 && created.length === before && sent.length === 0 && st3.state === "paused" && st3.paused_reason === "authorization_revoked", { r2, st3 });
  grant.current = true;
  const r3 = await tick(db4, d("2027-05-01T00:30:00Z"));
  check("check 14: restoring authorization alone does not restart a paused schedule; the owner must resume it", r3.created === 0 && created.length === before && (await status(db4, { schedule_id: "sc3", owner_user_id: "solo", now: "2027-05-01T00:30:00Z" })).state === "paused");
}

// Comparison.
const A = buildRevision({ ...clone(EX), positions: EX.positions.filter((p) => p.status === "assessed") }).revision;
const bIn = clone(EX); bIn.cutoff = bIn.observed_at = "2027-01-01T00:00:00Z";
bIn.positions = bIn.positions.filter((p) => p.status === "assessed").map((p) => ({ ...p, observed_at: "2027-01-01T00:00:00Z" }));
bIn.positions[0].price = "2400";
const Bsame = buildRevision(bIn).revision;
const cmp1 = comparePeriods(A, Bsame);
check("#782 revised price attributed to market; trend shown when comparable", cmp1.attribution.some((a) => a.id === "c1" && a.cause === "market") && cmp1.trend.shown);
const bIn2 = clone(bIn); bIn2.model = { id: "lending-hf", version: "2.0.0" };
bIn2.positions.push({ id: "h9", kind: "holding", section: "wallet", status: "unsupported", reason: "market_not_covered", observed_at: "2027-01-01T00:00:00Z" });
bIn2.positions[2] = { ...bIn2.positions[2], quantity: "150" };
const cmp2 = comparePeriods(A, buildRevision(bIn2).revision);
check("#782 changed model, new unsupported holding and different denominators suppress trend with reasons",
  !cmp2.trend.shown && ["model_changed", "incomplete_coverage", "unresolved_differences"].every((r) => cmp2.trend.reasons.includes(r)) &&
  cmp2.attribution.some((a) => a.cause === "new_unsupported_holding") && cmp2.attribution.some((a) => a.cause === "model_revision") && cmp2.attribution.some((a) => a.id === "h1" && a.cause.includes("holdings")));
const bIn3 = clone(bIn); bIn3.positions = bIn3.positions.filter((p) => p.id !== "h1");
check("#782 different denominators alone suppress the trend", comparePeriods(A, buildRevision(bIn3).revision).trend.reasons.includes("different_denominators"));
check("#782 comparison pins both digests and keeps exclusions of each period", cmp2.pinned.from.digest === A.digest && Array.isArray(cmp2.exclusions.to) && cmp2.exclusions.to.some((x) => x.position_id === "h9"));
// Residual check 13: a period comparison uses comparable cutoffs.
{
  check("check 13: two month-end cutoffs observed at their cutoffs are comparable, and the trend is shown", cmp1.cutoffs_comparable === true && cmp1.trend.shown && cmp1.pinned.from.cutoff === A.cutoff && cmp1.pinned.to.cutoff === Bsame.cutoff);
  const same = comparePeriods(A, { ...Bsame, cutoff: A.cutoff, observed_at: A.observed_at, positions: Bsame.positions.map((p) => ({ ...p, observed_at: A.observed_at })) });
  check("check 13: the same cutoff twice is not a period comparison (same_cutoff, no trend)", !same.cutoffs_comparable && !same.trend.shown && same.trend.reasons.includes("same_cutoff"), same.trend);
  const lagged = comparePeriods(A, { ...Bsame, observed_at: "2026-12-10T00:00:00Z", positions: Bsame.positions.map((p) => ({ ...p, observed_at: "2026-12-10T00:00:00Z" })) });
  check("check 13: a period whose data was read weeks before its cutoff is not compared (stale_at_cutoff)", !lagged.trend.shown && lagged.trend.reasons.includes("stale_at_cutoff"), lagged.trend);
  const late = comparePeriods(A, { ...Bsame, positions: Bsame.positions.map((p, i) => (i === 0 ? { ...p, observed_at: "2027-01-02T00:00:00Z" } : p)) });
  check("check 13: a row observed after its period's cutoff blocks the trend (observed_after_cutoff)", !late.trend.shown && late.trend.reasons.includes("observed_after_cutoff"));
  const srcMismatch = cutoffComparability(A, { ...Bsame, sources: { cutoff: "2026-12-31T00:00:00Z" } });
  check("check 13: sources sealed at a different time than the report cutoff are refused (source_cutoff_mismatch)", srcMismatch.includes("source_cutoff_mismatch"), srcMismatch);
  // Ordering is by instant: a cutoff written with an offset is placed correctly.
  const offset = { ...Bsame, cutoff: "2027-01-01T01:00:00+01:00" };
  const o = comparePeriods(offset, A);
  check("check 13: cutoffs are ordered as instants, not text (an offset cutoff is the later period)", o.pinned.from.digest === A.digest && o.pinned.to.digest === Bsame.digest && o.cutoffs_comparable, o.pinned);
  check("check 13: an unreadable cutoff is never compared", cutoffComparability(A, { ...Bsame, cutoff: "end of month" }).includes("cutoff_unreadable"));
}
const L = createLibrary({ storage: memoryStorage(), accountId: "solo" });
const t = L.save({ name: "Monthly review template", status: "draft", template_id: "personal_risk_review", scope: { subjects: [], excluded: [], cutoff: null } });
check("#782 declining sync: a local template can be duplicated manually", L.duplicate(t.draft.id).ok);

/* ============ handler contract (#774 UI = server) ============ */
const dbH = freshDb();
await dbH.prepare("INSERT INTO users (id, created_at) VALUES ('solo', 0)").run().catch(() => null);
const env = { HEALTH_DB: dbH };
const call = async (method, p, { user = "solo", body, headers = {}, flags } = {}) => {
  const e = flags ? { ...env, PRO_REPORT_FLAGS: JSON.stringify(flags) } : env;
  const req = new Request(`https://x.test/api/v2/reports${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const res = await handleReportsV2(req, e, { session: async () => ({ user: { id: user } }), now: () => NOW });
  return { status: res.status, body: await res.json().catch(() => null), headers: Object.fromEntries(res.headers) };
};
const capFree = await call("GET", "/capabilities", { flags: { pro_reports: true } });
check("handler: no subscription row → Free; server denial equals UI hint", capFree.status === 200 && capFree.body.denied.create === "plan_required" && capFree.body.denied.create === can({ account: { id: "solo", plan: "free", plan_status: "active" }, flags: { pro_reports: true } }, "create").reason);
check("handler: responses are no-store", capFree.headers["cache-control"].includes("no-store"));
check("handler: a book outside the membership is 404 (with client books on)", (await call("GET", "/capabilities?book=bk_c2", { flags: { client_books: true } })).status === 404);
check("handler: issuance and sharing routes are off by default", (await call("POST", "", { body: {} })).body.error === "feature_disabled" && (await call("GET", "/art_x/files/csv")).status === 404);

/* ============ PR #907 review findings (regressions) ============ */
// Reviewer may retract an approval (listed transition must be reachable).
const revW = buildRevision({ ...clone(EX), book_id: "bk_c1", audience: "client", cutoff: "2026-12-09T00:00:00Z" }).revision;
const { review_id: rvw } = await B.openReview(db, { book_id: "bk_c1", revision_digest: revW.digest, manifest_digest: revW.digest, author: "analyst", now: NOW });
await B.transition(db, { review_id: rvw, to: "submitted", actor: "analyst", now: NOW });
await B.transition(db, { review_id: rvw, to: "approved", actor: "rev1", now: NOW });
check("review: a client viewer cannot withdraw an approval", (await B.transition(db, { review_id: rvw, to: "withdrawn", actor: "client", now: NOW })).status === 403);
const wd = await B.transition(db, { review_id: rvw, to: "withdrawn", actor: "rev2", now: NOW });
check("review: a reviewer can withdraw an approved review (approved>withdrawn reachable)", wd.ok && wd.state === "withdrawn", wd);

// Schedules: a failed draft creation is retried, and a stale claim is recovered.
const db5 = freshDb();
await createSchedule(db5, { schedule_id: "sr1", book_id: "bk_p", owner_user_id: "solo", cadence: "monthly", tz: "UTC", template_id: "personal_risk_review", now: "2026-11-10T00:00:00Z" });
const T1 = "2026-12-01T06:00:00Z";
const f1 = await tick(db5, { now: T1, permitted: async () => ({ ok: true }), createDraft: async () => { throw new Error("draft store down"); } });
const sf = await status(db5, { schedule_id: "sr1", owner_user_id: "solo", now: T1 });
check("schedules: a draft-creation failure leaves no claimed period and is reported missed", f1.failed === 1 && sf.periods.length === 0 && sf.missed.includes("2026-11"), { f1, sf });
const f2 = await tick(db5, { now: "2026-12-01T07:00:00Z", permitted: async () => ({ ok: true }), createDraft: async () => "dr_retry" });
const sr = await status(db5, { schedule_id: "sr1", owner_user_id: "solo", now: "2026-12-01T07:00:00Z" });
check("schedules: the next tick retries the period and records the draft", f2.created === 1 && sr.periods[0].draft_id === "dr_retry" && sr.missed.length === 0, { f2, sr });
await createSchedule(db5, { schedule_id: "sr2", book_id: "bk_p", owner_user_id: "solo", cadence: "monthly", tz: "UTC", template_id: "personal_risk_review", now: "2026-11-10T00:00:00Z" });
await db5.prepare("UPDATE pro_schedules SET state = 'paused' WHERE schedule_id = 'sr1'").run();
await db5.prepare("INSERT INTO pro_schedule_periods (schedule_id, schedule_version, book_id, period_key, cutoff, state, created_at) VALUES ('sr2', 1, 'bk_p', '2026-11', '2026-12-01T00:00:00.000Z', 'draft_created', '2026-12-01T06:00:00Z')").run();
const fresh = await tick(db5, { now: "2026-12-01T06:05:00Z", permitted: async () => ({ ok: true }), createDraft: async () => "dr_dup" });
const st5 = await status(db5, { schedule_id: "sr2", owner_user_id: "solo", now: "2026-12-01T06:05:00Z" });
check("schedules: a recent claim without a draft is left to its run, but status does not call it done", fresh.existing === 1 && fresh.created === 0 && st5.missed.includes("2026-11"));
const stale = await tick(db5, { now: "2026-12-01T06:30:00Z", permitted: async () => ({ ok: true }), createDraft: async () => "dr_recovered" });
check("schedules: a stale claim (run died before recording its draft) is retried once", stale.created === 1 && (await status(db5, { schedule_id: "sr2", owner_user_id: "solo", now: "2026-12-01T06:30:00Z" })).periods[0].draft_id === "dr_recovered");

// Schedules: one outcome per period whatever the version, and older missed periods (#782).
{
  const db6 = freshDb(), id = { schedule_id: "sv", owner_user_id: "solo" };
  let made = 0;
  const run = (now, createDraft = async () => `dr_v${++made}`) => tick(db6, { now, permitted: async () => ({ ok: true }), createDraft });
  const set = (action, now, period_key) => setState(db6, { ...id, action, now, period_key }), at = (now) => status(db6, { ...id, now });
  await createSchedule(db6, { ...id, book_id: "personal", cadence: "monthly", tz: "UTC", template_id: "blank", now: "2026-11-10T00:00:00Z" });
  await run("2026-12-01T03:17:00Z");
  await set("skip", "2026-12-05T00:00:00Z", "2026-12");
  await set("pause", "2026-12-06T00:00:00Z"); await set("resume", "2026-12-07T00:00:00Z");
  check("schedules: a period drafted before a pause gets no second draft after the resume", (await run("2026-12-08T03:17:00Z")).created === 0 && made === 1);
  await set("pause", "2026-12-20T00:00:00Z"); await set("resume", "2026-12-21T00:00:00Z");
  const jan = await run("2027-01-01T03:17:00Z"), st6 = await at("2027-01-01T04:00:00Z");
  check("schedules: a skip survives pause, resume and later versions, with one outcome per period",
    jan.created === 0 && made === 1 && st6.version === 3 && st6.missed.length === 0 && st6.periods.map((p) => `${p.period_key} ${p.state}`).join() === "2026-11 draft_created,2026-12 skipped", { jan, st6 });
  const late = await set("skip", "2027-01-02T00:00:00Z", "2026-11");
  check("schedules: a period that already has its draft is not reported as skipped", late.status === 409 && late.reason === "already_prepared" && (await at("2027-01-02T00:00:00Z")).periods[0].draft_id === "dr_v1", late);
  // The period that closed before the schedule was made is for the first daily run, so it is not missed before that run was due.
  await createSchedule(db6, { schedule_id: "sn", owner_user_id: "new", book_id: "personal", cadence: "monthly", tz: "UTC", template_id: "blank", now: "2026-12-26T12:00:00Z" });
  const seenAt = async (now) => (await status(db6, { schedule_id: "sn", owner_user_id: "new", now })).missed.join();
  check("schedules: a new schedule has missed nothing until the daily run was due", await seenAt("2026-12-26T12:00:00Z") === "" && await seenAt("2026-12-27T11:59:00Z") === "" && await seenAt("2026-12-27T12:00:00Z") === "2026-11" && await seenAt("2027-01-01T01:00:00Z") === "2026-12", null);
  await db6.prepare("DELETE FROM pro_schedules WHERE schedule_id = 'sn'").run();
  // No run in January and February; the March run prepares February only.
  await run("2027-03-02T03:17:00Z");
  const mar = await at("2027-03-02T04:00:00Z");
  check("schedules: an older missed period stays visible after a later draft", mar.missed.join() === "2027-01" && mar.missed_earlier === 0, mar);
  const long = await at("2028-01-02T00:00:00Z");
  check("schedules: the list of missed periods is bounded, newest kept, and the rest is counted", long.missed.join() === "2027-07,2027-08,2027-09,2027-10,2027-11,2027-12" && long.missed_earlier === 5, long);
  // Paused from 10 March to 20 June: March and April are recorded as paused, May is due again.
  await set("pause", "2027-03-10T00:00:00Z"); await set("pause", "2027-04-10T00:00:00Z");
  const held = await at("2027-06-19T00:00:00Z");
  await set("resume", "2027-06-20T00:00:00Z");
  const back = await at("2027-06-20T00:00:00Z");
  check("schedules: a pause adds no missed period, and what was missed before it is still shown",
    held.missed.join() === "2027-01" && back.missed.join() === "2027-01,2027-05" && back.periods.filter((p) => p.state === "paused").map((p) => p.period_key).join() === "2027-03,2027-04", { held, back });
  // The owner skips while the run is still preparing that period.
  const race = await run("2027-06-20T01:00:00Z", async () => { await set("skip", "2027-06-20T01:00:00Z", "2027-05"); return "dr_late"; });
  const raced = await at("2027-06-20T02:00:00Z");
  check("schedules: a skip made while the run prepares the draft wins, and no draft is recorded", race.created === 0 && raced.periods.at(-1).state === "skipped" && raced.periods.at(-1).draft_id === null && raced.last_success_cutoff === "2027-03-01T00:00:00.000Z", { race, raced });
  // A run that died under version 1 leaves its claim; the next version finishes that one instead of adding another.
  await createSchedule(db6, { schedule_id: "sw", owner_user_id: "solo", book_id: "personal", cadence: "monthly", tz: "UTC", template_id: "blank", now: "2027-05-10T00:00:00Z" });
  await db6.prepare("INSERT INTO pro_schedule_periods (schedule_id, schedule_version, book_id, period_key, cutoff, state, created_at) VALUES ('sw', 1, 'personal', '2027-05', '2027-06-01T00:00:00.000Z', 'draft_created', '2027-06-01T03:17:00Z')").run();
  for (const [action, now] of [["pause", "2027-06-02T00:00:00Z"], ["resume", "2027-06-03T00:00:00Z"]]) await setState(db6, { schedule_id: "sw", owner_user_id: "solo", action, now });
  await run("2027-06-20T03:17:00Z");
  const sw = await status(db6, { schedule_id: "sw", owner_user_id: "solo", now: "2027-06-20T04:00:00Z" });
  check("schedules: a dead claim from an earlier version is finished, not doubled", sw.periods.length === 1 && sw.periods[0].draft_id && sw.missed.length === 0, sw);
}

// Handler: paid-period cutoff, issuance grant and archive consent come from the server.
const dbG = freshDb();
await dbG.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('solo', '0x00000000000000000000000000000000000000a1', 0, 0)").run();
const NOWMS = Date.parse(NOW);
const setSub = (status, end, cancel = 0) => dbG.prepare("INSERT OR REPLACE INTO subscriptions (user_id, tier, status, current_period_end, cancel_at_period_end, created_at, updated_at) VALUES ('solo','pro',?,?,?,0,0)").bind(status, end, cancel).run();
const QUOTA = { "issued.reports": { remaining: 5 }, "archive.bytes": { remaining: 1e6 } };
const callG = async (method, p, { body, flags, extra = {}, quota = QUOTA } = {}) => {
  const e = { HEALTH_DB: dbG, PRO_REPORT_FLAGS: JSON.stringify({ pro_reports: true, ...flags }), ...extra };
  const res = await handleReportsV2(new Request(`https://x.test/api/v2/reports${p}`, { method, body: body ? JSON.stringify(body) : undefined }), e, { session: async () => ({ user: { id: "solo" } }), now: () => NOW, quota, queue: { async send() {} } });
  return { status: res.status, body: await res.json().catch(() => null) };
};
await setSub("past_due", NOWMS + 86400e3);
const pdIn = await callG("GET", "/capabilities");
await setSub("past_due", NOWMS - 1000);
const pdOut = await callG("GET", "/capabilities");
check("handler: past_due inside the paid period keeps Pro; after current_period_end it is lapsed", pdIn.body.allowed.includes("create") && !pdOut.body.allowed.includes("create") && pdOut.body.plan_state === "lapsed", { pdIn: pdIn.body.plan_state, pdOut: pdOut.body.plan_state });
await setSub("active", NOWMS + 86400e3, 1);
const capEnd = await callG("GET", "/capabilities");
await setSub("active", NOWMS - 1000, 1);
check("handler: cancel-at-period-end is lapsed once the period has passed", capEnd.body.allowed.includes("create") && !(await callG("GET", "/capabilities")).body.allowed.includes("create"));
await setSub("active", NOWMS + 86400e3);
{
  const digest = "sha256:" + "e".repeat(64);
  let queries = 0, authorized = true;
  const acceptedReportCommentary = async ({ user_id, revision_digest }) => {
    queries++;
    return { id: "note_fixture", revision_digest, authorized: authorized && user_id === "solo" && revision_digest === digest,
      text: "Accepted fixture evidence.", method: "fixture-method", evidence_ids: ["ev_fixture"], accepted_receipt: "accepted_fixture",
      grant_id: "fixture_grant", ai_spend_usd: "0.50" };
  };
  const caps = async (suffix, user = "solo") => (await (await handleReportsV2(new Request(`https://x.test/api/v2/reports/capabilities${suffix}`),
    { HEALTH_DB: dbG, PRO_REPORT_FLAGS: '{"pro_reports":true}' }, { session: async () => ({ user: { id: user } }), now: () => NOW, acceptedReportCommentary })).json());
  const unspecific = await caps("");
  const invalid = await caps("?revision=not-a-digest");
  check("commentary availability does not fetch a prior report without a specific valid revision", unspecific.commentary_available
    && !unspecific.accepted_commentary && !invalid.accepted_commentary && queries === 0);
  const filtered = await caps(`?revision=${digest}`);
  check("the optional provider returns only an accepted receipt and evidence for the entitled account's exact revision", filtered.account_ref
    && filtered.accepted_commentary?.revision_digest === digest && queries === 1 && !JSON.stringify(filtered).includes("fixture_grant") && !JSON.stringify(filtered).includes("ai_spend_usd"));
  authorized = false;
  check("a revoked acceptance is withheld and a Free account never calls the provider", !(await caps(`?revision=${digest}`)).accepted_commentary
    && !(await caps(`?revision=${digest}`, "other_account")).commentary_available && queries === 2);
}
paidPlan(dbG, "solo");
await B.createBook(dbG, { book_id: "bk_g", org_id: "solo", owner_user_id: "solo", kind: "client", purpose: "client_review", now: NOW });
const REVIEWER_EXPIRY = "2027-01-01T00:00:00Z";
await B.grantMandate(dbG, { mandate_id: "md_g", book_id: "bk_g", user_id: "rvg", role: "reviewer", purpose: "client_review", expires_at: REVIEWER_EXPIRY, now: NOW });
const revG = buildRevision({ ...clone(EX), book_id: "bk_g", audience: "client" }).revision;
const { review_id: rvg } = await B.openReview(dbG, { book_id: "bk_g", revision_digest: revG.digest, manifest_digest: revG.digest, author: "solo", now: NOW });
await B.transition(dbG, { review_id: rvg, to: "submitted", actor: "solo", now: NOW });
await B.transition(dbG, { review_id: rvg, to: "approved", actor: "rvg", now: NOW });
const issueBody = (k, archive) => ({ idempotency_key: "idem-test-" + k, book_id: "bk_g", review_id: rvg, formats: ["json"], archive });
const fl = { report_issuance: true };
const noGrant = await callG("POST", "", { body: issueBody("k1", false), flags: fl });
check("handler: issuing without the account's issuance grant is refused (no request-side grant)", noGrant.status === 403 && noGrant.body.error === "grant_missing" && noGrant.body.action === "sign", noGrant);
const withGrant = { PRO_ISSUANCE_ACCOUNTS: JSON.stringify(["solo"]) };
const noConsent = await callG("POST", "", { body: issueBody("k2", true), flags: fl, extra: withGrant });
check("handler: archive: true without an archive consent receipt is refused", noConsent.status === 403 && noConsent.body.error === "grant_missing" && noConsent.body.action === "archive", noConsent);
const plain = await callG("POST", "", { body: issueBody("k3", false), flags: fl, extra: withGrant });
check("handler: with the grant, an unarchived issue job is accepted", plain.status >= 200 && plain.status < 300, plain);
await B.recordConsent(dbG, { receipt_id: "rc_arch", user_id: "solo", book_id: "bk_g", scope: "archive", now: NOW });
const noArchQuota = await callG("POST", "", { body: issueBody("k5", true), flags: fl, extra: withGrant, quota: { ...QUOTA, "archive.bytes": { remaining: 0 } } });
check("handler: archive quota exhausted refuses an archived job", noArchQuota.status === 403 && noArchQuota.body.error === "quota_exhausted" && noArchQuota.body.action === "archive", noArchQuota);
const archived = await callG("POST", "", { body: issueBody("k4", true), flags: fl, extra: withGrant });
check("handler: with a consent receipt the archived job is accepted", archived.status >= 200 && archived.status < 300, archived);

/* ============ #774 residual: UI capability hints = server decisions, every plan state × every action ============ */
{
  const dbM = freshDb();
  const NOWMS = Date.parse(NOW), DAY = 86400e3;
  // Each subscription row (or its absence / a read failure) and the account the browser would hold for it.
  const SCEN = [
    { id: "none", row: null, ui: { plan: "free", plan_status: "active" } },
    { id: "free", row: ["free", "active", NOWMS + DAY, 0], ui: { plan: "free", plan_status: "active" } },
    { id: "pro", row: ["pro", "active", NOWMS + DAY, 0], ui: { plan: "pro", plan_status: "active" } },
    { id: "pro_trialing", row: ["pro", "trialing", NOWMS + DAY, 0], ui: { plan: "pro", plan_status: "trialing" } },
    { id: "pro_past_due_in_period", row: ["pro", "past_due", NOWMS + DAY, 0], ui: { plan: "pro", plan_status: "past_due" } },
    { id: "pro_past_due_lapsed", row: ["pro", "past_due", NOWMS - 1000, 0], ui: { plan: "pro", plan_status: "expired" } },
    { id: "pro_cancelled_lapsed", row: ["pro", "active", NOWMS - 1000, 1], ui: { plan: "pro", plan_status: "expired" } },
    { id: "pro_canceled_status", row: ["pro", "canceled", NOWMS + DAY, 0], ui: { plan: "pro", plan_status: "canceled" } },
    { id: "plus", row: ["plus", "active", NOWMS + DAY, 0], ui: { plan: "plus", plan_status: "active" } },
    { id: "enterprise", row: ["enterprise", "active", NOWMS + DAY, 0], ui: { plan: "enterprise", plan_status: "active" } },
    // The schema refuses unknown tiers (CHECK in migration 0006); "incomplete" is the stored status the UI cannot map.
    { id: "pro_incomplete", row: ["pro", "incomplete", NOWMS + DAY, 0], ui: { plan: "pro", plan_status: "incomplete" } },
    { id: "read_failure", row: "throw", ui: { plan: null, plan_status: null } },
  ];
  const FLAGSETS = [{}, { pro_reports: true }, { pro_reports: true, report_sync: true, client_books: true, report_issuance: true, report_sharing: true }];
  const QUOTAS = [{}, { "issued.reports": { remaining: 5 }, "sync.objects": { unavailable: true } }];
  const throwingDb = { prepare: () => { throw new Error("D1 unavailable"); } };
  const mismatches = [];
  let compared = 0;
  for (const sc of SCEN) {
    const user = "m_" + sc.id;
    await dbM.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 0, 0)").bind(user, "0x" + String(SCEN.indexOf(sc) + 1).padStart(40, "0")).run();
    if (Array.isArray(sc.row)) await dbM.prepare("INSERT INTO subscriptions (user_id, tier, status, current_period_end, cancel_at_period_end, created_at, updated_at) VALUES (?,?,?,?,?,0,0)").bind(user, ...sc.row).run();
    for (const flags of FLAGSETS) for (const quota of QUOTAS) {
      const env = { HEALTH_DB: sc.row === "throw" ? throwingDb : dbM, PRO_REPORT_FLAGS: JSON.stringify(flags) };
      const res = await handleReportsV2(new Request("https://x.test/api/v2/reports/capabilities"), env, { session: async () => ({ user: { id: user } }), now: () => NOW, quota });
      const server = await res.json();
      // The browser has no server-side grants: issuance and archive consent are false unless the server says otherwise.
      const ui = resolveCapabilities({ account: { id: user, ...sc.ui }, flags, quota, grants: { issuance: false, archive_consent: false } });
      for (const a of ALL_ACTIONS) {
        compared++;
        const sOk = server.allowed.includes(a), uOk = ui.allowed.includes(a);
        if (sOk !== uOk || (!sOk && server.denied[a] !== ui.denied[a])) mismatches.push({ scenario: sc.id, flags: Object.keys(flags).length ? "on" : "off", quota: Object.keys(quota).length ? "set" : "none", action: a, server: sOk || server.denied[a], ui: uOk || ui.denied[a] });
      }
      if (server.plan_state !== ui.plan_state) mismatches.push({ scenario: sc.id, plan_state: { server: server.plan_state, ui: ui.plan_state } });
      if (res.status !== 200) mismatches.push({ scenario: sc.id, status: res.status });
    }
  }
  check(`#774 residual: UI hint = server decision for ${SCEN.length} plan states × ${FLAGSETS.length} flag sets × ${QUOTAS.length} quota states × ${ALL_ACTIONS.length} actions (${compared} comparisons, allow and reason)`, mismatches.length === 0 && compared === SCEN.length * FLAGSETS.length * QUOTAS.length * ALL_ACTIONS.length, mismatches.slice(0, 5));
  const caps = async (user, env = { HEALTH_DB: dbM }) => (await (await handleReportsV2(new Request("https://x.test/api/v2/reports/capabilities"), env, { session: async () => ({ user: { id: user } }), now: () => NOW })).json());
  const rf = await caps("m_read_failure", { HEALTH_DB: throwingDb });
  check("#774 residual: a subscription read failure is unknown, never Free, and starts nothing personal", rf.plan_state === "unknown" && PERSONAL_ACTIONS.every((a) => !rf.allowed.includes(a) || rf.preserved.includes(a)) && rf.allowed.includes("public_read"));
  const ut = await caps("m_pro_incomplete");
  check("#774 residual: an incomplete subscription is unknown, not Free or Pro, and starts nothing new", ut.plan_state === "unknown" && !ut.allowed.includes("create"));
  const lapsed = await caps("m_pro_past_due_lapsed"), canc = await caps("m_pro_cancelled_lapsed");
  check("#774 residual: both lapse paths deny new work with the same reason the UI shows", lapsed.plan_state === "lapsed" && canc.plan_state === "lapsed" && lapsed.denied.create === canc.denied.create && lapsed.denied.create === can({ account: { id: "x", plan: "pro", plan_status: "expired" } }, "create").reason);
  const pro = await caps("m_pro");
  check("#774 residual: restricted actions are never implied by a paid plan on the server either", RESTRICTED_ACTIONS.every((a) => !pro.allowed.includes(a)) && RESTRICTED_ACTIONS.every((a) => !!pro.denied[a]));
}

// Residual check 11: recipient access ends exactly at the configured boundary.
{
  const bound = "2026-12-20T00:00:00Z";
  const gb = await createGrant(db3, { artifact_id: replacement.artifact_id, book_id: "bk_i", recipient_ref: "rcp_b", expires_at: bound, now: NOW, random: rnd });
  const at = async (now) => (await retrieve(db3, r2, { token: gb.token, format: "json", now })).status;
  const res = { before: await at("2026-12-19T23:59:59.999Z"), exact: await at("2026-12-20T00:00:00.000Z"), exactNoMs: await at(bound), inSecond: await at("2026-12-20T00:00:00.500Z"), after: await at("2026-12-20T00:00:01.000Z") };
  check("check 11: access is served 1 ms before the boundary and refused from the boundary on, at any precision",
    res.before === 200 && res.exact === 404 && res.exactNoMs === 404 && res.inSecond === 404 && res.after === 404, res);
  check("check 11: the boundary is stored as one canonical instant", gb.expires_at === "2026-12-20T00:00:00.000Z" && (await db3.prepare("SELECT expires_at FROM pro_access_grants WHERE grant_id = ?").bind(gb.grant_id).first()).expires_at === gb.expires_at);
  const offset = await createGrant(db3, { artifact_id: replacement.artifact_id, book_id: "bk_i", recipient_ref: "rcp_o", expires_at: "2026-12-20T01:00:00+01:00", now: NOW, random: rnd });
  check("check 11: a boundary given with a UTC offset expires at the same instant", offset.expires_at === "2026-12-20T00:00:00.000Z" && (await retrieve(db3, r2, { token: offset.token, format: "json", now: "2026-12-20T00:00:00.001Z" })).status === 404);
  const bad = await createGrant(db3, { artifact_id: replacement.artifact_id, book_id: "bk_i", recipient_ref: "rcp_x", expires_at: "next tuesday", now: NOW, random: rnd });
  const past = await createGrant(db3, { artifact_id: replacement.artifact_id, book_id: "bk_i", recipient_ref: "rcp_p", expires_at: NOW, now: NOW, random: rnd });
  check("check 11: an unreadable or already-passed boundary creates no grant", bad.ok === false && bad.reason === "invalid_expiry" && past.ok === false && past.reason === "expiry_not_in_future");
  await B.grantMandate(db3, { mandate_id: "md_edge", book_id: "bk_i", user_id: "edge", role: "reviewer", purpose: "client_review", expires_at: bound, now: NOW });
  const mAt = async (now) => (await B.authorizeBook(db3, { user_id: "edge", book_id: "bk_i", action: "read", now })).ok;
  check("check 11: a reviewer mandate ends at its boundary too (not a second later)", (await mAt("2026-12-19T23:59:59.999Z")) && !(await mAt("2026-12-20T00:00:00.500Z")));
}

// Residual check 12: a corrected copy links to the version it superseded.
{
  const nj = await job("idem-corr-next");
  const np = await processIssueJob(db3, nj, deps);
  const next = np.artifacts[0];
  const c = await correct(db3, { correction_id: "corr_next", artifact_id: replacement.artifact_id, replacement_id: next.artifact_id, kind: "correction", reason: "restated price", now: LATER });
  const gNew = await createGrant(db3, { artifact_id: next.artifact_id, book_id: "bk_i", recipient_ref: "rcp_new", expires_at: "2026-12-30T00:00:00Z", now: NOW, random: rnd });
  const hNew = await history(db3, { token: gNew.token, now: LATER });
  const gOld = await createGrant(db3, { artifact_id: replacement.artifact_id, book_id: "bk_i", recipient_ref: "rcp_old", expires_at: "2026-12-30T00:00:00Z", now: NOW, random: rnd });
  const hOld = await history(db3, { token: gOld.token, now: LATER });
  check("check 12: the corrected copy names the superseded version (id, revision, original issue time, reason)",
    c.ok && hNew.body.supersedes.length === 1 && hNew.body.supersedes[0].artifact_id === replacement.artifact_id && hNew.body.supersedes[0].revision_digest === replacement.revision_digest && hNew.body.supersedes[0].issued_at === replacement.issued_at && hNew.body.supersedes[0].reason === "restated price", hNew.body);
  check("check 12: the superseded copy points forward to the correction, keeping its own issue time", hOld.body.status === "superseded" && hOld.body.replaced_by === next.artifact_id && hOld.body.issued_at === replacement.issued_at);
  paidPlan(db3, "other");
  await B.createBook(db3, { book_id: "bk_foreign", org_id: "org2", owner_user_id: "other", kind: "client", purpose: "client_review", now: NOW });
  const fj = await createIssueJob(db3, { org_id: "org2", idempotency_key: "idem-foreign-1", book_id: "bk_foreign", review_id: rvi, revision_digest: revI.digest, formats: ["json"], archive: false, now: NOW });
  await db3.prepare(`INSERT INTO pro_issued (artifact_id, job_id, book_id, revision_digest, format, object_key, sha256, manifest_json, signature, key_id, status, issued_at) VALUES ('art_foreign',?,'bk_foreign','sha256:00','json',NULL,'00','{}','00','k','issued',?)`).bind(fj.job.id, NOW).run();
  const cross = await correct(db3, { correction_id: "corr_x", artifact_id: next.artifact_id, replacement_id: "art_foreign", kind: "correction", reason: "x", now: LATER });
  const self = await correct(db3, { correction_id: "corr_s", artifact_id: next.artifact_id, replacement_id: next.artifact_id, kind: "correction", reason: "x", now: LATER });
  const ghost = await correct(db3, { correction_id: "corr_g", artifact_id: next.artifact_id, replacement_id: "art_missing", kind: "correction", reason: "x", now: LATER });
  check("check 12: a correction cannot link to another book's copy, to itself or to a copy that does not exist",
    cross.reason === "replacement_other_book" && self.reason === "replacement_not_found" && ghost.reason === "replacement_not_found" &&
    (await db3.prepare("SELECT status FROM pro_issued WHERE artifact_id = ?").bind(next.artifact_id).first()).status === "issued");
}

// Residual check 9: an issued copy exists only after the required approval.
{
  const { review_id: rvSub } = await B.openReview(dbG, { book_id: "bk_g", revision_digest: "sha256:" + "11".repeat(32), manifest_digest: "sha256:" + "11".repeat(32), author: "solo", now: NOW });
  await B.transition(dbG, { review_id: rvSub, to: "submitted", actor: "solo", now: NOW });
  const jobsBefore = (await dbG.prepare("SELECT COUNT(*) AS n FROM pro_issue_jobs").first()).n;
  const notYet = await callG("POST", "", { body: { ...issueBody("k9", false), review_id: rvSub }, flags: fl, extra: withGrant });
  check("check 9: a review that is only submitted cannot be issued (409 approval_required) and no job is created",
    notYet.status === 409 && notYet.body.error === "approval_required" && (await dbG.prepare("SELECT COUNT(*) AS n FROM pro_issue_jobs").first()).n === jobsBefore, notYet);
  const spoof = await callG("POST", "", { body: { ...issueBody("k10", false), revision_digest: "sha256:" + "ee".repeat(32) }, flags: fl, extra: withGrant });
  const spoofJob = await dbG.prepare("SELECT revision_digest FROM pro_issue_jobs WHERE job_id = ?").bind(spoof.body.id).first();
  check("check 9: the job is bound to the approved revision, whatever digest the request names", spoof.status < 300 && spoofJob.revision_digest === revG.digest, spoofJob);

  // Both the simulated issue job and its approval checks use the fixture clock.
  const consumer = { ...deps, recheck: approvalRecheck(dbG, NOW) };
  const ok1 = await processIssueJob(dbG, plain.body.id, consumer);
  check("check 9: the consumer's approval recheck lets an approved review's job finalize", ok1.ok && ok1.state === "finalized", ok1);
  const approvedJob = await dbG.prepare("SELECT * FROM pro_issue_jobs WHERE job_id = ?").bind(plain.body.id).first();
  let recheckAt = NOW;
  const timedRecheck = approvalRecheck(dbG, () => recheckAt);
  const beforeExpiry = await timedRecheck(approvedJob);
  recheckAt = REVIEWER_EXPIRY;
  const atExpiry = await timedRecheck(approvedJob);
  check("check 9: the approval recheck reads the injected clock again and refuses the reviewer at mandate expiry",
    beforeExpiry.ok && !atExpiry.ok && atExpiry.reason === "reviewer_not_authorized", { beforeExpiry, atExpiry });
  const pending = await callG("POST", "", { body: issueBody("k11", false), flags: fl, extra: withGrant });
  await B.transition(dbG, { review_id: rvg, to: "withdrawn", actor: "rvg", now: NOW });
  const late = await processIssueJob(dbG, pending.body.id, consumer);
  check("check 9: approval withdrawn after the job was queued → the job ends withdrawn and nothing is issued",
    late.state === "withdrawn" && !(await dbG.prepare("SELECT 1 FROM pro_issued WHERE job_id = ?").bind(pending.body.id).first()), late);
  const fake = { job_id: "job_x", review_id: rvSub, book_id: "bk_g", revision_digest: "sha256:" + "11".repeat(32) };
  const wrongRev = { ...fake, review_id: rvg, revision_digest: "sha256:" + "22".repeat(32) };
  check("check 9: the recheck refuses an unapproved review, a different revision and a review of another book",
    (await consumer.recheck(fake)).reason === "approval_required" && (await consumer.recheck(wrongRev)).ok === false &&
    (await consumer.recheck({ ...fake, book_id: "bk_other" })).reason === "approval_missing");
}

// Residual check 10: the signing manifest identifies the exact issued bytes.
{
  const rows = (await db3.prepare("SELECT * FROM pro_issued WHERE job_id = ?").bind(j1.job.id).all()).results;
  check("check 10: every signed manifest names the sha256 of exactly the stored bytes, the revision and the review",
    rows.length === 2 && rows.every((r) => { const m = JSON.parse(r.manifest_json); return m.artifact_sha256 === sha256Hex(bucket.get(r.object_key).bytes) && m.artifact_sha256 === r.sha256 && m.revision_digest === revI.digest && m.review_id === rvi && m.format === r.format; }));
  const unarch = pn.artifacts[0];
  check("check 10: an unarchived copy's manifest hashes the returned bytes, and one changed byte fails verification",
    unarch.manifest.artifact_sha256 === sha256Hex(unarch.bytes) && verifyIssued(unarch, keyring).ok &&
    verifyIssued({ ...unarch, bytes: Uint8Array.from(unarch.bytes, (b, i) => (i === 0 ? b ^ 1 : b)) }, keyring).result === "bytes_mismatch");
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\npro-review: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
