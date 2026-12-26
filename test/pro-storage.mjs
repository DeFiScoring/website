// Storage for client books, issued copies, recipient access and schedules
// (migration 0070, #779 to #782): what the database itself refuses, and what
// account export and deletion do with the tables.
//
// Real migrations over the D1 shim and the real modules. Synthetic ids only.
// No network, no real bucket. Run: node test/pro-storage.mjs
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { paidPlan } from "./lib/paid-plan.mjs";
import * as B from "../worker/lib/pro/books.js";
import { createIssueJob, processIssueJob, ed25519Signer, verifyIssued, issuedObjectKey } from "../worker/lib/pro/issuance.js";
import { createGrant, revokeGrant, retrieve, correct } from "../worker/lib/pro/distribution.js";
import { createSchedule, tick } from "../worker/lib/pro/schedules.js";
import { eraseAccount, eraseAccountRiskData } from "../worker/lib/account-delete.js";
import { SECTIONS } from "../worker/lib/account-export.js";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)}`); };
const refused = async (fn) => { try { await fn(); return null; } catch (e) { return String(e.message); } };

const NOW = "2026-12-10T12:00:00.000Z", LATER = "2026-12-11T12:00:00.000Z", EXP = "2026-12-31T00:00:00.000Z";
const digest = (c) => "sha256:" + c.repeat(64);
const signer = ed25519Signer("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "key_fixture"); // RFC 8032 test vector 1
const PRO_TABLES = ["pro_books", "pro_mandates", "pro_reviews", "pro_review_events", "pro_consent_receipts", "pro_issue_jobs", "pro_issued",
  "pro_access_grants", "pro_access_receipts", "pro_corrections", "pro_notices", "pro_schedules", "pro_schedule_periods"];

const bucket = () => {
  const files = new Map();
  return { files, async put(k, bytes, meta) { files.set(k, { bytes, ...meta }); }, async head(k) { return files.get(k) ?? null; },
    async get(k) { return files.get(k) ?? null; }, async delete(k) { files.delete(k); } };
};

/** One advisor's book from draft to a corrected, shared copy. Every id carries the advisor's name. */
async function fill(db, r2, who, reviewer) {
  const book_id = `bk_${who}`;
  paidPlan(db, who);
  await B.createBook(db, { book_id, org_id: who, owner_user_id: who, kind: "client", client_alias: `Alias ${who}`, purpose: "client_review", now: NOW });
  await B.recordConsent(db, { receipt_id: `rc_arch_${who}`, user_id: who, book_id, scope: "archive", now: NOW });
  await B.grantMandate(db, { mandate_id: `md_${who}_${reviewer}`, book_id, user_id: reviewer, role: "reviewer", purpose: "client_review", expires_at: EXP, now: NOW });
  await B.recordConsent(db, { receipt_id: `cr_${who}`, user_id: who, book_id, scope: "client_share", now: NOW });
  const issue = async (c) => {
    const { review_id } = await B.openReview(db, { book_id, revision_digest: digest(c), manifest_digest: digest(c), author: who, now: NOW });
    await B.transition(db, { review_id, to: "submitted", actor: who, now: NOW });
    await B.transition(db, { review_id, to: "approved", actor: reviewer, now: NOW });
    const { job } = await createIssueJob(db, { org_id: who, idempotency_key: `idem-${who}-${c}`, book_id, review_id, revision_digest: digest(c), formats: ["csv"], archive: true, now: NOW });
    const out = await processIssueJob(db, job.id, { now: NOW, r2, signer, render: async () => new TextEncoder().encode(`report ${who} ${c}`), recheck: async () => ({ ok: true }) });
    return { review_id, job_id: job.id, ...out.artifacts[0] };
  };
  const first = await issue("a"), second = await issue("b");
  const link = await createGrant(db, { artifact_id: first.artifact_id, book_id, recipient_ref: `rcp_${who}`, expires_at: EXP, now: NOW, random: () => `token-${who}` });
  await retrieve(db, r2, { token: link.token, format: "csv", now: NOW });
  await correct(db, { correction_id: `co_${who}`, artifact_id: first.artifact_id, replacement_id: second.artifact_id, kind: "correction", reason: "source corrected", now: LATER });
  await createSchedule(db, { schedule_id: `sc_${who}`, book_id, owner_user_id: who, cadence: "weekly", tz: "Europe/Zurich", template_id: "personal_risk_review", now: NOW });
  await tick(db, { now: LATER, permitted: async () => ({ ok: true }), createDraft: async () => `dr_${who}` });
  return { book_id, first, second, link };
}
const counts = (db) => Object.fromEntries(PRO_TABLES.map((t) => [t, db.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));

console.log("the workflow over the migrated tables");
const db = new D1(MIGRATIONS), r2 = bucket();
const A = await fill(db, r2, "u-advisor", "u-reviewer");
check("a book goes from draft to a corrected, shared copy and fills every table", Object.values(counts(db)).every((n) => n > 0), counts(db));
{
  const bytes = r2.files.get(issuedObjectKey({ book_id: A.book_id, job_id: A.first.job_id }, "csv")).bytes;
  const good = verifyIssued({ bytes, manifest: A.first.manifest, signature: A.first.signature }, { [signer.key_id]: signer.publicKeyHex });
  const bad = verifyIssued({ bytes: new TextEncoder().encode("altered"), manifest: A.first.manifest, signature: A.first.signature }, { [signer.key_id]: signer.publicKeyHex });
  check("the issued copy verifies, and altered bytes do not", good.ok && !bad.ok, { good, bad });
}

console.log("what the database refuses, whatever code asks");
const run = (sql, ...a) => refused(() => db.prepare(sql).bind(...a).run());
for (const [column, value] of [["sha256", digest("f")], ["revision_digest", digest("f")], ["signature", "x"], ["manifest_json", "{}"], ["key_id", "other"], ["object_key", "elsewhere"], ["issued_at", LATER]]) {
  const e = await run(`UPDATE pro_issued SET ${column} = ? WHERE artifact_id = ?`, value, A.first.artifact_id);
  check(`an issued copy cannot change its ${column}`, /issued_copy_is_fixed/.test(e), e);
}
{
  await revokeGrant(db, { grant_id: A.link.grant_id, now: LATER });
  await B.revokeConsent(db, { user_id: "u-advisor", scope: "client_share", book_id: A.book_id, now: LATER });
  await B.revokeMandate(db, { mandate_id: "md_u-advisor_u-reviewer", now: LATER });
  for (const [table, id, ref] of [["pro_access_grants", "grant_id", A.link.grant_id], ["pro_consent_receipts", "receipt_id", "cr_u-advisor"], ["pro_mandates", "mandate_id", "md_u-advisor_u-reviewer"]]) {
    const reopened = await run(`UPDATE ${table} SET revoked_at = NULL WHERE ${id} = ?`, ref);
    const moved = await run(`UPDATE ${table} SET revoked_at = ? WHERE ${id} = ?`, EXP, ref);
    check(`${table}: withdrawn access cannot be reopened or re-dated`, /cannot_reopen/.test(reopened) && /cannot_reopen/.test(moved), { reopened, moved });
  }
  await correct(db, { correction_id: "co_withdraw", artifact_id: A.second.artifact_id, kind: "withdrawal", reason: "withdrawn", now: LATER });
  const e = await run("UPDATE pro_issued SET status = 'issued' WHERE artifact_id = ?", A.second.artifact_id);
  check("a withdrawn copy cannot be put back in circulation", /cannot_reopen/.test(e), e);
}
{
  const ev = db.db.prepare("SELECT * FROM pro_review_events ORDER BY event_id LIMIT 1").get();
  const lg = db.db.prepare("SELECT * FROM pro_revocation_log ORDER BY seq LIMIT 1").get();
  const before = JSON.stringify([db.db.prepare("SELECT * FROM pro_review_events").all(), db.db.prepare("SELECT * FROM pro_revocation_log").all()]);
  const tries = [
    await run("UPDATE pro_review_events SET actor_user_id = 'x'"), await run("DELETE FROM pro_review_events WHERE event_id = ?", ev.event_id),
    await run("INSERT OR REPLACE INTO pro_review_events (review_id, from_state, to_state, version, actor_user_id, at) VALUES (?, 'draft', 'approved', ?, 'x', ?)", ev.review_id, ev.version, NOW),
    await run("UPDATE pro_revocation_log SET ref_id = 'x'"), await run("DELETE FROM pro_revocation_log"),
    await run("INSERT OR REPLACE INTO pro_revocation_log (seq, kind, ref_id, at) VALUES (?, 'grant', 'x', ?)", lg.seq, NOW),
  ];
  const after = JSON.stringify([db.db.prepare("SELECT * FROM pro_review_events").all(), db.db.prepare("SELECT * FROM pro_revocation_log").all()]);
  check("approval history and the revocation log refuse update, delete and replace", tries.every((e) => /append-only/.test(e)) && before === after, tries);
}
{
  const { review_id } = await B.openReview(db, { book_id: A.book_id, revision_digest: digest("c"), manifest_digest: digest("c"), author: "u-advisor", now: NOW });
  const self = await B.transition(db, { review_id, to: "submitted", actor: "u-advisor", now: NOW }).then(() => B.transition(db, { review_id, to: "approved", actor: "u-advisor", now: NOW }));
  const late = await B.transition(db, { review_id, to: "approved", actor: "u-reviewer", now: LATER });
  check("neither the author nor a reviewer whose mandate was revoked can approve", !self.ok && !late.ok && late.reason === "not_found", { self, late });
}

console.log("export");
{
  const d = new D1(MIGRATIONS), files = bucket();
  const a = await fill(d, files, "u-advisor", "u-reviewer");
  await fill(d, files, "u-other", "u-advisor");
  const section = (k, u) => SECTIONS[k].read(d, u);
  const books = await section("report_books", "u-advisor"), access = await section("report_book_access", "u-advisor");
  const all = JSON.stringify([books, access, await section("report_consents", "u-advisor"), await section("report_schedules", "u-advisor")]);
  check("the owner gets the whole book: reviews, copies, corrections and links", books.length === 1 && books[0].reviews.length === 2 && books[0].issued_copies.length === 2 && books[0].corrections.length === 1 && books[0].recipient_links.length === 1, books);
  check("a review role in another owner's book is listed as access only", access.length === 2 && access.some((m) => m.book_id === "bk_u-other" && m.role === "reviewer"), access);
  check("no other owner's alias or recipient, no other member's id, link digest, file location or signature is exported",
    !/Alias u-other|rcp_u-other|u-reviewer|issued\//.test(all) && !all.includes(a.link.grant_id) && !all.includes(a.first.signature), all);
}

console.log("deletion");
for (const fk of ["ON", "OFF"]) {
  const d = new D1(MIGRATIONS), files = bucket();
  await fill(d, files, "u-advisor", "u-other");
  await fill(d, files, "u-other", "u-advisor");
  d.db.exec(`PRAGMA foreign_keys = ${fk}`);
  const log = d.db.prepare("SELECT COUNT(*) AS n FROM pro_revocation_log").get().n;

  const kept = counts(d);
  const noBucket = await refused(() => eraseAccountRiskData(d, "u-advisor"));
  const failing = await refused(() => eraseAccountRiskData(d, "u-advisor", { r2: { async delete() { throw new Error("bucket down"); } } }));
  check(`[foreign keys ${fk}] while an archived file cannot be removed nothing is deleted, so the owner can retry`, noBucket && failing && JSON.stringify(counts(d)) === JSON.stringify(kept), { noBucket, failing });

  const deleted = await eraseAccountRiskData(d, "u-advisor", { r2: files });
  const rest = counts(d);
  const alone = await (async () => { const x = new D1(MIGRATIONS); await fill(x, bucket(), "u-other", "u-advisor"); return counts(x); })();
  check(`[foreign keys ${fk}] the owner's books go with everything in them, and the counts are reported`, deleted.pro_books === 1 && deleted.pro_review_events === 4 && deleted.pro_issued === 2 && deleted.pro_notices === 1 && deleted.pro_schedule_periods === 1, deleted);
  check(`[foreign keys ${fk}] their archived files go too, and the other owner's stay`, files.files.size === 2 && [...files.files.keys()].every((k) => k.startsWith("issued/bk_u-other/")), [...files.files.keys()]);
  check(`[foreign keys ${fk}] the other owner keeps every record except the leaver's own access`,
    PRO_TABLES.every((t) => rest[t] === alone[t] - (t === "pro_mandates" ? 1 : 0)), { rest, alone });
  check(`[foreign keys ${fk}] the leaver can no longer open or review the other book`, (await B.authorizeBook(d, { user_id: "u-advisor", book_id: "bk_u-other", action: "read", now: NOW })).status === 404);
  check(`[foreign keys ${fk}] the revocation log is kept for a later restore`, d.db.prepare("SELECT COUNT(*) AS n FROM pro_revocation_log").get().n === log);
  const other = await refused(() => d.prepare("DELETE FROM pro_review_events").run());
  check(`[foreign keys ${fk}] the other owner's approval history is still append-only`, /append-only/.test(other), other);
  const again = await eraseAccount(d, { userId: "u-advisor" });
  check(`[foreign keys ${fk}] a repeated deletion finds nothing left and reports no error`, !Object.keys(again.errors).length && PRO_TABLES.every((t) => !again.deleted[t]), again);
}

console.log(`\npro-storage: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
