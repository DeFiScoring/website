// Human-approved pull request submission (INT-065, #1133).
//
// submitPullRequest() opens ONE draft pull request from a new branch under
// intel/ against an allowed base, and only when all of these hold:
//   1. policy      repository, base, head name, paths, sizes, title, body
//   2. patch       the files hash to request.patch_digest, and an
//                  independent verification (INT-063) of that digest passed
//   3. approval    a registered human approver, not the submitter, signed
//                  (Ed25519) an approval over the exact repository, base,
//                  base commit, head and patch digest; unexpired; unused
//   4. GitHub      the base is still at base_sha; the head does not exist
// The client exposes only getRef, createRef, createCommit, updateRef
// (never forced, never a base branch) and createPull (always draft). It
// has no merge, delete or settings operation. Every attempt, allowed or
// refused, is appended to a hash-chained audit log.

import crypto from "node:crypto";

export const AUDIT_SCHEMA = "intel.pr-audit.v1";
export const APPROVAL_SCHEMA = "intel.pr-approval.v1";

export const REASONS = Object.freeze([
  "submitted",
  // policy
  "repository_not_allowed", "base_not_allowed", "head_not_allowed", "head_is_protected", "path_denied", "path_invalid",
  "too_many_files", "too_large", "title_invalid", "body_invalid", "no_changes",
  // patch
  "patch_digest_mismatch", "not_verified", "verification_digest_mismatch", "verifier_not_independent",
  // approval
  "approval_missing", "approval_schema", "approver_unknown", "approver_not_authorized", "approver_is_submitter",
  "approval_signature_invalid", "approval_mismatch", "approval_expired", "approval_not_yet_valid", "approval_reused",
  // GitHub and client
  "stale_base", "head_exists", "operation_not_allowed", "github_error", "token_scope_excessive", "token_scope_missing",
]);

const canonical = (v) => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]"
  : v && typeof v === "object" ? "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}"
  : JSON.stringify(v ?? null);
export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** The digest a patch is verified and approved under. */
export function patchDigest({ repository, base, base_sha, files }) {
  const list = [...files].map((f) => ({ path: f.path, content_sha256: f.content === null ? null : sha256(f.content) })).sort((a, b) => a.path.localeCompare(b.path));
  return sha256(canonical({ repository, base, base_sha, files: list }));
}
export const sealVerification = (v) => ({ ...v, digest: sha256(canonical({ ...v, digest: undefined })) });

/** The exact bytes an approver signs. */
export const approvalPayload = (a) => canonical({ schema: APPROVAL_SCHEMA, approval_id: a.approval_id, approver: a.approver, repository: a.repository, base: a.base, base_sha: a.base_sha, head: a.head, patch_digest: a.patch_digest, approved_at: a.approved_at, expires_at: a.expires_at });
export function signApproval(a, privateKey) {
  return { ...a, schema: APPROVAL_SCHEMA, signature: crypto.sign(null, Buffer.from(approvalPayload(a)), privateKey).toString("base64") };
}

// ---------- audit ----------

export function createAudit() {
  const entries = [];
  return {
    entries,
    append(e) {
      const prev = entries.length ? entries[entries.length - 1].hash : "0".repeat(64);
      const body = { schema: AUDIT_SCHEMA, seq: entries.length, prev, ...e };
      entries.push({ ...body, hash: sha256(canonical(body)) });
    },
  };
}
export function verifyAudit(entries) {
  let prev = "0".repeat(64);
  for (const [i, e] of entries.entries()) {
    const { hash, ...body } = e;
    if (e.seq !== i || e.prev !== prev || sha256(canonical(body)) !== hash) return { ok: false, at: i };
    prev = hash;
  }
  return { ok: true, length: entries.length };
}

// ---------- the restricted client ----------

/**
 * Wraps a GitHub transport (the mock in tests; a real one is an owner
 * decision) so that only the allowed operations exist, a base or
 * protected branch is never written, a ref is never forced, and pull
 * requests are always drafts.
 */
export function restrictedClient(transport, token, policy) {
  const bases = new Set(policy.base_branches);
  const guard = (ref) => { if (bases.has(ref) || !ref.startsWith(policy.head_prefix)) throw Object.assign(new Error("operation_not_allowed"), { code: "operation_not_allowed" }); };
  const api = {
    getRef: (a) => transport.getRef(token, a),
    createRef: (a) => { guard(a.ref); return transport.createRef(token, a); },
    createCommit: (a) => transport.createCommit(token, a),
    updateRef: (a) => { guard(a.ref); return transport.updateRef(token, { ...a, force: false }); },
    createPull: (a) => transport.createPull(token, { ...a, draft: true }),
  };
  return new Proxy(Object.freeze(api), {
    get(t, k) { if (typeof k === "string" && !Object.prototype.hasOwnProperty.call(t, k)) throw Object.assign(new Error("operation_not_allowed"), { code: "operation_not_allowed" }); return t[k]; },
  });
}

/** Checks a token's declared permissions against the policy (least privilege). */
export function checkTokenScope(permissions, policy) {
  for (const [p, lvl] of Object.entries(policy.token.required)) if (permissions?.[p] !== lvl) return { ok: false, reason: "token_scope_missing", permission: p };
  for (const p of policy.token.forbidden) if (permissions?.[p] && permissions[p] !== "none") return { ok: false, reason: "token_scope_excessive", permission: p };
  for (const p of Object.keys(permissions || {})) if (!(p in policy.token.required) && !["metadata"].includes(p) && permissions[p] !== "none" && permissions[p] !== "read") return { ok: false, reason: "token_scope_excessive", permission: p };
  return { ok: true };
}

// ---------- policy ----------

const SAFE_PATH = /^[A-Za-z0-9_.@+\-][A-Za-z0-9_.@+\-\/]*$/;
export function checkPolicy(req, policy) {
  if (!policy.allowed_repositories.includes(req.repository)) return "repository_not_allowed";
  if (!policy.base_branches.includes(req.base)) return "base_not_allowed";
  if (typeof req.head !== "string" || !new RegExp(policy.head_pattern).test(req.head)) return "head_not_allowed";
  if (policy.base_branches.includes(req.head)) return "head_is_protected";
  if (!Array.isArray(req.files) || !req.files.length) return "no_changes";
  if (req.files.length > policy.limits.files) return "too_many_files";
  let bytes = 0;
  const seen = new Set();
  for (const f of req.files) {
    if (typeof f.path !== "string" || !SAFE_PATH.test(f.path) || f.path.split("/").some((s) => s === "" || s === "." || s === "..") || seen.has(f.path)) return "path_invalid";
    seen.add(f.path);
    if (policy.denied_paths.some((r) => new RegExp(r).test(f.path))) return "path_denied";
    if (f.content !== null && typeof f.content !== "string") return "path_invalid";
    bytes += f.content === null ? 0 : Buffer.byteLength(f.content);
  }
  if (bytes > policy.limits.bytes) return "too_large";
  if (typeof req.title !== "string" || !req.title.trim() || req.title.length > policy.limits.title || /[\u0000-\u001f]/.test(req.title)) return "title_invalid";
  if (typeof req.body !== "string" || req.body.length > policy.limits.body || /@(?!example\b)[A-Za-z0-9-]+/.test(req.body)) return "body_invalid";
  return null;
}

function checkApproval(req, approval, { approvers, submitter, now, used, policy }) {
  if (!approval) return "approval_missing";
  if (approval.schema !== APPROVAL_SCHEMA || typeof approval.signature !== "string" || typeof approval.approval_id !== "string") return "approval_schema";
  const who = approvers[approval.approver];
  if (!who) return "approver_unknown";
  if (!(who.roles || []).includes("pr-approver")) return "approver_not_authorized";
  if (approval.approver === submitter) return "approver_is_submitter";
  let ok = false;
  try { ok = crypto.verify(null, Buffer.from(approvalPayload(approval)), who.public_key, Buffer.from(approval.signature, "base64")); } catch { ok = false; }
  if (!ok) return "approval_signature_invalid";
  for (const k of ["repository", "base", "base_sha", "head", "patch_digest"]) if (approval[k] !== req[k]) return "approval_mismatch";
  const t = Date.parse(now), a = Date.parse(approval.approved_at), x = Date.parse(approval.expires_at);
  if (!Number.isFinite(a) || !Number.isFinite(x) || x - a > policy.approval.max_age_minutes * 60000) return "approval_schema";
  if (t < a) return "approval_not_yet_valid";
  if (t > x) return "approval_expired";
  if (used.has(approval.approval_id)) return "approval_reused";
  return null;
}

/**
 * submitPullRequest(request, { policy, approval, verification, approvers,
 *   submitter, client, now, audit, used })
 * request: { repository, base, base_sha, head, files: [{ path, content|null }],
 *            title, body, patch_digest }
 * used: a Set of approval ids already consumed (persisted by the caller).
 * Returns { ok, reason, pull?, commit? }.
 */
export function submitPullRequest(req, ctx) {
  const { policy, approval, verification, submitter, client, now, audit, used } = ctx;
  const record = (outcome, reason, extra = {}) => { audit.append({ at: now, actor: submitter, action: "submit_pull_request", repository: req.repository, base: req.base, head: req.head, patch_digest: req.patch_digest ?? null, approval_id: approval?.approval_id ?? null, approver: approval?.approver ?? null, outcome, reason, ...extra }); return { ok: outcome === "allowed", reason, ...extra }; };

  const p = checkPolicy(req, policy);
  if (p) return record("refused", p);
  if (patchDigest(req) !== req.patch_digest) return record("refused", "patch_digest_mismatch");
  if (!verification || verification.verified !== true || verification.patch_digest !== req.patch_digest) return record("refused", "not_verified");
  if (verification.digest !== sha256(canonical({ ...verification, digest: undefined }))) return record("refused", "verification_digest_mismatch");
  if (!verification.verifier || verification.verifier === submitter) return record("refused", "verifier_not_independent");
  const a = checkApproval(req, approval, { ...ctx, policy });
  if (a) return record("refused", a);
  // The approval is consumed before any write, so a failure below cannot be replayed.
  used.add(approval.approval_id);

  try {
    const cur = client.getRef({ repo: req.repository, ref: req.base });
    if (cur.sha !== req.base_sha) return record("refused", "stale_base");
    let exists = true;
    try { client.getRef({ repo: req.repository, ref: req.head }); } catch (e) { if (e.code === "ref_not_found") exists = false; else throw e; }
    if (exists) return record("refused", "head_exists");
    const changes = Object.fromEntries(req.files.map((f) => [f.path, f.content]));
    const commit = client.createCommit({ repo: req.repository, parent: req.base_sha, changes, message: req.title });
    client.createRef({ repo: req.repository, ref: req.head, sha: commit.sha });
    const pr = client.createPull({ repo: req.repository, head: req.head, base: req.base, title: req.title, body: req.body + "\n\nApproved by " + approval.approver + " (approval " + approval.approval_id + "), patch " + req.patch_digest + "." });
    return record("allowed", "submitted", { pull: pr.number, commit: commit.sha });
  } catch (e) {
    return record("refused", e.code === "operation_not_allowed" ? "operation_not_allowed" : "github_error", { github: e.code || String(e.message).slice(0, 200) });
  }
}
