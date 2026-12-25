// worker/lib/pro/issuance.js
// ----------------------------------------------------------------------------
// Opted-in issued copies (#780): POST /v2/reports creates a job; a Queue
// consumer renders, signs and finalizes it. Contract: docs/data-contracts/reports-v2.md.
//
//   createIssueJob(db, req)          idempotency key + payload digest; reuse with a different payload → 409
//   processIssueJob(db, job_id, deps) recheck everything, render (bounded), checksum, store (archive consent only), sign, finalize
//   signManifest / verifyIssued       ed25519 over the canonical manifest; unknown key ≠ altered bytes
//   approvalRecheck(db)               deps.recheck for the consumer: still approved, same revision
//
// deps = {
//   now, recheck(job) → { ok, reason? },          role, policy, evidence status, revision and approval
//   render(job, format) → Promise<Uint8Array>,      bounded Cloudflare Browser Run job, or throws {code:"unavailable"}
//   r2: { put(key, bytes, meta), head(key), delete(key) },   reportStore(bucket); private, never a public URL
//   signer: { key_id, sign(bytes) → Uint8Array } | null   held only by the issuance service
//   charge(job) → Promise<void>                      usage counter, at most once per job
//   maxAttempts = 3, leaseMs = 15 minutes
// }
// No external renderer and no upload without archive consent: without it the
// rendered bytes are hashed, signed and returned once, and no object is stored.
//
// One delivery works on a job at a time. A claim takes a lease and a new attempt
// number, and every later write names that attempt, so a delivery that lost its
// lease can change and release nothing. A crashed attempt can be claimed again
// once its lease has passed, within the same limit of attempts.
// ----------------------------------------------------------------------------

import { canonicalJson, digestOf, sha256Hex } from "../../../assets/js/pro/canon.js";
import { ed25519 } from "@noble/curves/ed25519";
import { activeConsent } from "./books.js";

export const MANIFEST_SCHEMA = "issued-manifest/1";
export const FORMATS = Object.freeze(["pdf", "csv", "json"]);
export const ISSUER_ATTESTATION =
  "The issuer attests only that these bytes were produced from the stated revision, template and schema after the stated approval. It does not attest that the underlying data is correct, complete or current.";

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s) => Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16));

/** Where an archived copy is stored. Account deletion uses the same key. */
export const issuedObjectKey = (job, format) => `issued/${job.book_id}/${job.job_id}/${format}`;

export async function createIssueJob(db, { org_id, idempotency_key, book_id, review_id, revision_digest, formats, archive, now }) {
  if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(idempotency_key || "")) return { ok: false, status: 400, reason: "idempotency_key_required" };
  const fm = [...new Set(formats || [])].sort();
  if (!fm.length || !fm.every((f) => FORMATS.includes(f))) return { ok: false, status: 400, reason: "invalid_formats" };
  const payload_digest = digestOf({ book_id, review_id, revision_digest, formats: fm, archive: !!archive });
  const job_id = "job_" + digestOf({ org_id, idempotency_key }).slice(7, 31);
  const ins = await db.prepare(
    `INSERT OR IGNORE INTO pro_issue_jobs (job_id, org_id, idempotency_key, payload_digest, book_id, review_id, revision_digest, formats, archive, state, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?, 'queued', ?, ?)`).bind(job_id, org_id, idempotency_key, payload_digest, book_id, review_id, revision_digest, JSON.stringify(fm), archive ? 1 : 0, now, now).run();
  const job = await db.prepare(`SELECT * FROM pro_issue_jobs WHERE org_id = ? AND idempotency_key = ?`).bind(org_id, idempotency_key).first();
  if (job.payload_digest !== payload_digest) return { ok: false, status: 409, reason: "idempotency_key_reused_with_different_payload" };
  return { ok: true, status: ins.meta.changes === 1 ? 202 : 200, job: publicJob(job), created: ins.meta.changes === 1 };
}

export function publicJob(j) {
  return { id: j.job_id, state: j.state, attempts: j.attempts, revision_digest: j.revision_digest, formats: JSON.parse(j.formats), archive: !!j.archive, last_error: j.last_error, updated_at: j.updated_at };
}

const LEASE_MS = 15 * 60 * 1000; // the longest a queue consumer can run
const CLOSED = ["finalized", "withdrawn", "denied"];

/** Take the job for one attempt. Null when another delivery holds it, or it is closed or out of attempts. */
async function claimJob(db, job_id, { now, max, leaseMs }) {
  const until = new Date(Date.parse(now) + leaseMs).toISOString();
  return db.prepare(
    `UPDATE pro_issue_jobs SET state = 'rendering', last_error = NULL, attempts = attempts + 1, lease_until = ?, updated_at = ?
      WHERE job_id = ? AND (state = 'queued' OR state = 'unavailable' OR (state = 'failed' AND attempts < ?)
        OR (state IN ('rendering','signing') AND attempts < ? AND (lease_until IS NULL OR lease_until <= ?)))
      RETURNING *`).bind(until, now, job_id, max, max, now).first();
}

/** Move the job on, only while this attempt still holds it. An unavailable service does not use up an attempt. */
async function setState(db, job, from, to, error, now) {
  const r = await db.prepare(`UPDATE pro_issue_jobs SET state = ?, last_error = ?, lease_until = CASE WHEN ? = 'signing' THEN lease_until END,
                                 attempts = attempts - (? = 'unavailable'), updated_at = ?
                               WHERE job_id = ? AND state = ? AND attempts = ?`)
    .bind(to, error ?? null, to, to, now, job.job_id, from, job.attempts).run();
  return r.meta.changes === 1;
}

export async function processIssueJob(db, job_id, deps) {
  const now = deps.now;
  const max = deps.maxAttempts ?? 3;
  const job = await claimJob(db, job_id, { now, max, leaseMs: deps.leaseMs ?? LEASE_MS });
  if (!job) {
    const other = await db.prepare(`SELECT * FROM pro_issue_jobs WHERE job_id = ?`).bind(job_id).first();
    if (!other) return { ok: false, reason: "not_found" };
    if (CLOSED.includes(other.state)) return { ok: true, state: other.state, duplicate: true };
    if (other.lease_until > now) return { ok: true, state: "in_progress_elsewhere", duplicate: true };
    // The last allowed attempt stopped without an answer: close it, so it is not left "in progress".
    if (other.state !== "failed") await setState(db, other, other.state, "failed", "interrupted", now);
    return { ok: false, state: "failed", reason: "attempts_exhausted" };
  }

  const formats = JSON.parse(job.formats);
  const retryable = job.attempts < max;
  const removeFiles = async () => { if (job.archive) for (const f of formats) await deps.r2.delete(issuedObjectKey(job, f)); };
  const seen = () => db.prepare(`SELECT attempts FROM pro_issue_jobs WHERE job_id = ?`).bind(job_id).first();
  // This attempt no longer holds the job. If the job is gone, its account was deleted meanwhile and took the
  // files it knew of: remove any stored since. Otherwise the files belong to the newer attempt.
  const lost = async () => {
    if (!(await seen())) await removeFiles();
    return { ok: false, state: "conflict" };
  };
  const fail = async (from, reason) => {
    if (!(await setState(db, job, from, "failed", reason, now))) return lost();
    return { ok: false, state: "failed", reason, retryable };
  };
  const unavailable = async (reason) => {
    if (!(await setState(db, job, "rendering", "unavailable", reason, now))) return lost();
    return { ok: false, state: "unavailable", reason };
  };
  // A refused job leaves no stored file. If a file cannot be removed the job stays open for another try.
  const refuse = async (from, reason) => {
    if ((await seen())?.attempts !== job.attempts) return lost();
    try { await removeFiles(); } catch { return fail(from, "stored_file_not_removed"); }
    const to = reason === "withdrawn" ? "withdrawn" : "denied";
    if (!(await setState(db, job, from, to, reason, now))) return lost();
    return { ok: false, state: to, reason };
  };

  const check = await deps.recheck(job);
  if (!check.ok) return refuse("rendering", check.reason);
  if (!deps.signer) return unavailable("signing_unavailable");
  if (job.archive && !deps.r2) return unavailable("storage_unavailable");

  const rendered = [];
  for (const f of formats) {
    let bytes;
    try { bytes = await deps.render(job, f); }
    catch (e) { return e?.code === "unavailable" ? unavailable("renderer_unavailable") : fail("rendering", "render_failed"); }
    const sha = sha256Hex(bytes);
    let object_key = null;
    if (job.archive) {
      object_key = issuedObjectKey(job, f);
      let head;
      try { await deps.r2.put(object_key, bytes, { sha256: sha }); head = await deps.r2.head(object_key); }
      catch { return fail("rendering", "storage_failed"); }
      if (!head) return fail("rendering", "object_missing");
      if (head.sha256 !== sha) return fail("rendering", "checksum_mismatch");
    }
    rendered.push({ format: f, bytes, sha, object_key });
  }

  if (!(await setState(db, job, "rendering", "signing", null, now))) return lost();
  // The writes themselves ask for the approval, the requester's current role and the archive consent,
  // so one that ends after the last recheck still releases nothing.
  const held = `EXISTS (SELECT 1 FROM pro_issue_jobs j JOIN pro_reviews v ON v.review_id = j.review_id
                         WHERE j.job_id = ? AND j.state = 'signing' AND j.attempts = ? AND v.state = 'approved' AND v.revision_digest = j.revision_digest
                           AND (SELECT m.revoked_at IS NULL FROM pro_mandates m WHERE m.user_id = j.org_id AND m.book_id = j.book_id ORDER BY m.grant_revision DESC LIMIT 1)
                           AND (j.archive = 0 OR EXISTS (SELECT 1 FROM pro_consent_receipts c WHERE c.user_id = j.org_id AND c.scope = 'archive'
                                                           AND (c.book_id IS NULL OR c.book_id = j.book_id) AND c.revoked_at IS NULL)))`;
  const artifacts = [];
  const stmts = [];
  for (const r of rendered) {
    const manifest = {
      schema: MANIFEST_SCHEMA, artifact_sha256: r.sha, format: r.format, revision_digest: job.revision_digest,
      review_id: job.review_id, report_schema: "report-export/1", template: deps.template || "pro-report/1",
      key_id: deps.signer.key_id, issued_at: now, attestation: ISSUER_ATTESTATION,
    };
    let sig;
    try { sig = await signManifest(deps.signer, manifest); }
    catch { return fail("signing", "signing_interrupted"); }
    const artifact_id = "art_" + digestOf({ job: job.job_id, format: r.format }).slice(7, 31);
    artifacts.push({ artifact_id, format: r.format, manifest, signature: sig, bytes: job.archive ? undefined : r.bytes });
    stmts.push(db.prepare(`INSERT OR IGNORE INTO pro_issued (artifact_id, job_id, book_id, revision_digest, format, object_key, sha256, manifest_json, signature, key_id, status, issued_at)
                           SELECT ?,?,?,?,?,?,?,?,?,?, 'issued', ? WHERE ${held}`)
      .bind(artifact_id, job.job_id, job.book_id, job.revision_digest, r.format, r.object_key, r.sha, canonicalJson(manifest), sig, deps.signer.key_id, now, job.job_id, job.attempts));
  }
  stmts.push(db.prepare(`UPDATE pro_issue_jobs SET state = 'finalized', lease_until = NULL, updated_at = ? WHERE job_id = ? AND ${held}`).bind(now, job.job_id, job.job_id, job.attempts));
  // Recheck everything right before release: whatever ended while rendering or signing wins.
  const late = await deps.recheck(job);
  if (!late.ok) return refuse("signing", late.reason);
  const done = await db.batch(stmts);
  if (done[done.length - 1].meta.changes !== 1) {
    const last = await deps.recheck(job);
    return last.ok ? { ok: false, state: "conflict" } : refuse("signing", last.reason);
  }
  // One usage charge per job, whatever the number of deliveries.
  const ch = await db.prepare(`UPDATE pro_issue_jobs SET usage_charged = 1 WHERE job_id = ? AND usage_charged = 0 AND state = 'finalized'`).bind(job.job_id).run();
  if (ch.meta.changes === 1 && deps.charge) await deps.charge(job);
  return { ok: true, state: "finalized", artifacts };
}

/**
 * The approval check a queue consumer passes as deps.recheck. processIssueJob
 * calls it before rendering and again after signing, right before release, so a copy is issued only
 * while the review is still approved for the job's exact revision: a
 * withdrawal ends the job as withdrawn; anything else (invalidated, a new
 * revision, a review that is gone, archive consent withdrawn) ends it as denied.
 */
export function approvalRecheck(db) {
  return async (job) => {
    const rv = await db.prepare("SELECT state, revision_digest, book_id FROM pro_reviews WHERE review_id = ?").bind(job.review_id).first();
    if (!rv || rv.book_id !== job.book_id) return { ok: false, reason: "approval_missing" };
    if (rv.state === "withdrawn") return { ok: false, reason: "withdrawn" };
    if (rv.state !== "approved") return { ok: false, reason: "approval_required" };
    if (rv.revision_digest !== job.revision_digest) return { ok: false, reason: "revision_changed" };
    // An archived job needs the requester's archive consent still in force at render and at release:
    // a withdrawal after enqueue leaves no stored copy (#751). job.org_id is the requesting account.
    if (job.archive && !(await activeConsent(db, { user_id: job.org_id, scope: "archive", book_id: job.book_id }))) return { ok: false, reason: "archive_consent_withdrawn" };
    return { ok: true };
  };
}

/* ---------------- signing ---------------- */

export async function signManifest(signer, manifest) {
  const sig = await signer.sign(new TextEncoder().encode(canonicalJson(manifest)));
  return hex(sig);
}

export function ed25519Signer(secretHex, key_id) {
  const sk = unhex(secretHex);
  return { key_id, publicKeyHex: hex(ed25519.getPublicKey(sk)), sign: (msg) => ed25519.sign(msg, sk) };
}

/**
 * Local verification of an issued copy. keyring = { [key_id]: publicKeyHex }.
 * Results are kept apart: unknown_key (cannot verify) vs bytes_mismatch (altered
 * file) vs bad_signature (altered manifest) vs ok.
 */
export function verifyIssued({ bytes, manifest, signature }, keyring) {
  const pub = keyring[manifest.key_id];
  if (!pub) return { ok: false, result: "unknown_key", message: "The signing key is not known to this verifier; the file cannot be verified." };
  let good = false;
  try { good = ed25519.verify(unhex(signature), new TextEncoder().encode(canonicalJson(manifest)), unhex(pub)); } catch { good = false; }
  if (!good) return { ok: false, result: "bad_signature", message: "The manifest signature does not verify; the manifest was altered or not issued by this key." };
  if (sha256Hex(bytes) !== manifest.artifact_sha256) return { ok: false, result: "bytes_mismatch", message: "The file differs from the one that was issued." };
  return { ok: true, result: "verified", message: "Verified: these bytes match the issued manifest.", attestation: ISSUER_ATTESTATION };
}

/* ---------------- queue ---------------- */

const JOB_ID = /^job_[0-9a-f]{24}$/;

/**
 * Queue consumer. A message holds only a job id; everything else is read again.
 * depsFor() → the processIssueJob deps, or null while issuance is switched off.
 * Only an outcome worth another try is retried. A job that was unavailable waits
 * for the member, who sends the same request again.
 */
export async function consumeIssueQueue(batch, db, depsFor) {
  const deps = await depsFor();
  for (const message of batch.messages) {
    const id = message.body?.job_id;
    if (typeof id !== "string" || !JOB_ID.test(id)) { message.ack(); continue; }
    if (!deps) { message.retry({ delaySeconds: 3600 }); continue; }
    try {
      const r = await processIssueJob(db, id, deps);
      if (r.state === "in_progress_elsewhere" || r.state === "conflict") message.retry({ delaySeconds: 900 });
      else if (r.retryable) message.retry({ delaySeconds: 60 });
      else message.ack();
    } catch { message.retry({ delaySeconds: 60 }); }
  }
}
