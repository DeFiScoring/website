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
//   r2: { put(key, bytes, meta), head(key) },       private bucket; never a public URL
//   signer: { key_id, sign(bytes) → Uint8Array } | null   held only by the issuance service
//   charge(job) → Promise<void>                      usage counter, at most once per job
//   maxAttempts = 3
// }
// No external renderer and no upload without archive consent: without it the
// rendered bytes are hashed, signed and returned once, and no object is stored.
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

async function setState(db, job_id, from, to, extra = {}, now) {
  const r = await db.prepare(`UPDATE pro_issue_jobs SET state = ?, last_error = ?, attempts = attempts + ?, updated_at = ? WHERE job_id = ? AND state = ?`)
    .bind(to, extra.error ?? null, extra.attempt ? 1 : 0, now, job_id, from).run();
  return r.meta.changes === 1;
}

export async function processIssueJob(db, job_id, deps) {
  const now = deps.now;
  const max = deps.maxAttempts ?? 3;
  const job = await db.prepare(`SELECT * FROM pro_issue_jobs WHERE job_id = ?`).bind(job_id).first();
  if (!job) return { ok: false, reason: "not_found" };
  if (["finalized", "withdrawn", "denied"].includes(job.state)) return { ok: true, state: job.state, duplicate: true };
  if (job.attempts >= max && job.state === "failed") return { ok: false, state: "failed", reason: "attempts_exhausted" };

  // Claim: only one consumer moves queued/failed → rendering.
  const claimed = await setState(db, job_id, job.state, "rendering", { attempt: true }, now);
  if (!claimed) return { ok: true, state: "in_progress_elsewhere", duplicate: true };

  const check = await deps.recheck(job);
  if (!check.ok) {
    const to = check.reason === "withdrawn" ? "withdrawn" : "denied";
    await setState(db, job_id, "rendering", to, { error: check.reason }, now);
    return { ok: false, state: to, reason: check.reason };
  }
  if (!deps.signer) { await setState(db, job_id, "rendering", "unavailable", { error: "signing_unavailable" }, now); return { ok: false, state: "unavailable", reason: "signing_unavailable" }; }

  const formats = JSON.parse(job.formats);
  const rendered = [];
  for (const f of formats) {
    let bytes;
    try { bytes = await deps.render(job, f); }
    catch (e) {
      const unavailable = e && e.code === "unavailable";
      await setState(db, job_id, "rendering", unavailable ? "unavailable" : "failed", { error: unavailable ? "renderer_unavailable" : "render_failed" }, now);
      return { ok: false, state: unavailable ? "unavailable" : "failed", reason: unavailable ? "renderer_unavailable" : "render_failed", retryable: !unavailable && job.attempts + 1 < max };
    }
    const sha = sha256Hex(bytes);
    let object_key = null;
    if (job.archive) {
      object_key = issuedObjectKey(job, f);
      await deps.r2.put(object_key, bytes, { sha256: sha });
      const head = await deps.r2.head(object_key);
      if (!head) { await setState(db, job_id, "rendering", "failed", { error: "object_missing" }, now); return { ok: false, state: "failed", reason: "object_missing", retryable: job.attempts + 1 < max }; }
      if (head.sha256 !== sha) { await setState(db, job_id, "rendering", "failed", { error: "checksum_mismatch" }, now); return { ok: false, state: "failed", reason: "checksum_mismatch", retryable: job.attempts + 1 < max }; }
    }
    rendered.push({ format: f, bytes, sha, object_key });
  }

  if (!(await setState(db, job_id, "rendering", "signing", {}, now))) return { ok: false, state: "conflict" };
  // Recheck again right before release: a withdrawal during render wins.
  const late = await deps.recheck(job);
  if (!late.ok) { await setState(db, job_id, "signing", late.reason === "withdrawn" ? "withdrawn" : "denied", { error: late.reason }, now); return { ok: false, state: late.reason === "withdrawn" ? "withdrawn" : "denied", reason: late.reason }; }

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
    catch { await setState(db, job_id, "signing", "failed", { error: "signing_interrupted" }, now); return { ok: false, state: "failed", reason: "signing_interrupted", retryable: true }; }
    const artifact_id = "art_" + digestOf({ job: job.job_id, format: r.format }).slice(7, 31);
    artifacts.push({ artifact_id, format: r.format, manifest, signature: sig, bytes: job.archive ? undefined : r.bytes });
    stmts.push(db.prepare(`INSERT OR IGNORE INTO pro_issued (artifact_id, job_id, book_id, revision_digest, format, object_key, sha256, manifest_json, signature, key_id, status, issued_at)
                           VALUES (?,?,?,?,?,?,?,?,?,?, 'issued', ?)`)
      .bind(artifact_id, job.job_id, job.book_id, job.revision_digest, r.format, r.object_key, r.sha, canonicalJson(manifest), sig, deps.signer.key_id, now));
  }
  stmts.push(db.prepare(`UPDATE pro_issue_jobs SET state = 'finalized', updated_at = ? WHERE job_id = ? AND state = 'signing'`).bind(now, job.job_id));
  await db.batch(stmts);
  // One usage charge per job, whatever the number of deliveries.
  const ch = await db.prepare(`UPDATE pro_issue_jobs SET usage_charged = 1 WHERE job_id = ? AND usage_charged = 0 AND state = 'finalized'`).bind(job.job_id).run();
  if (ch.meta.changes === 1 && deps.charge) await deps.charge(job);
  return { ok: true, state: "finalized", artifacts };
}

/**
 * The approval check a queue consumer passes as deps.recheck. processIssueJob
 * calls it before rendering and again before signing, so a copy is issued only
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
