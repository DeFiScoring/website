// worker/lib/identity-link.js
// ----------------------------------------------------------------------------
// Verified identity link (#238): an option-neutral contract.
// Design: docs/architecture/verified-identity.md.
//
// A privileged principal needs an *active link* between its SIWE principal id
// and a person verified independently against the private record (#237). The
// owner chose option A, a passkey bound at enrollment (2026-12-24, on #238);
// B is a second independent signer and C an external identity provider. This
// module is the part every option shares:
//
//   - the link lifecycle: none → pending → active → expired | suspended |
//     revoked, with the allowed transitions as data;
//   - expiry evaluated on read (an active link past expires_at is expired);
//   - the decision `linkDecision(link, now)` with stable 403 reason codes;
//   - `requireActiveLink(env, store, principalId, action)`, the check that
//     goes after the role decision once the option is chosen and wired;
//   - the record a link keeps: a reference into the private record, the
//     option, the method class, the verifier and the times. Never a name,
//     contact address or document number.
//
// It refuses to link anyone until an option is recorded (IDENTITY_LINK_OPTION
// names one of the three). The option-specific step (registering a passkey,
// binding a second key, mapping a provider subject) is an adapter the chosen
// option supplies; the adapter must name the recorded option. The link
// lifetime is also an owner decision (IDENTITY_LINK_LIFETIME_MS); activation
// refuses while it is unset.
//
// Storage is a small interface (get/put); `memoryLinkStore` is the reference
// used by the tests. The D1 store, the passkey steps and the state that
// authorize() reads are in identity-store.js. IDENTITY_LINK_MODE defaults to
// "off".
// ----------------------------------------------------------------------------

import { needsIdentityLink } from "./permissions.js";

/** The owner's choice. The code has no default: each environment names it. */
export const IDENTITY_OPTION = Object.freeze({
  status: "decided", value: "passkey", decided_on: "2026-12-24", decided_by: "the designated owner", issue: "#238", config: "IDENTITY_LINK_OPTION",
  note: "until an environment sets it, no link can be created there",
});
/** The three options from the design, by id. Listing them decides nothing. */
export const IDENTITY_OPTIONS = Object.freeze({
  passkey:       { label: "A. Passkey (WebAuthn) bound at enrollment", method_classes: ["passkey_in_person", "passkey_remote"] },
  second_signer: { label: "B. Second independent signer",               method_classes: ["second_signer"] },
  external_idp:  { label: "C. External identity provider",              method_classes: ["external_idp"] },
});
/** Link lifetime before re-verification: an open owner decision. */
export const LINK_LIFETIME = Object.freeze({
  status: "unknown", decided_by: "the designated owner", issue: "#238", config: "IDENTITY_LINK_LIFETIME_MS",
});

export const LINK_STATES = Object.freeze(["none", "pending", "active", "expired", "suspended", "revoked"]);
/** Allowed transitions. Anything else is refused. `revoked` is terminal; an expired link is re-verified as a new pending link. */
export const LINK_TRANSITIONS = Object.freeze({
  none:      ["pending"],
  pending:   ["pending", "active", "revoked"],     // a second try replaces the first
  active:    ["pending", "expired", "suspended", "revoked"],   // pending: verified again, for example after a lost device
  suspended: ["pending", "active", "revoked"],
  expired:   ["pending", "revoked"],
  revoked:   [],
});
export const IDENTITY_LINK_MODES = Object.freeze(["off", "warn", "enforce"]);

/** Stable reason codes for a refused privileged action (403). */
export const LINK_REFUSALS = Object.freeze({
  none:      "identity_link_required",
  pending:   "identity_link_pending",
  expired:   "identity_link_expired",
  suspended: "identity_link_suspended",
  revoked:   "identity_link_revoked",
});

export class IdentityLinkError extends Error {
  constructor(code, status = 400, detail) { super(code); this.code = code; this.status = status; this.detail = detail; }
}

/** The recorded option id, or null while the owner has not recorded one. */
export function recordedOption(env) {
  const v = String((env && env.IDENTITY_LINK_OPTION) || "").trim();
  return Object.prototype.hasOwnProperty.call(IDENTITY_OPTIONS, v) ? v : null;
}
/** The link lifetime in ms, or null while unset or invalid. */
export function linkLifetimeMs(env) {
  const raw = env && env.IDENTITY_LINK_LIFETIME_MS;
  if (raw == null || String(raw).trim() === "") return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
/** off (default: today's behaviour) | warn | enforce. Unknown values are treated as enforce (fail closed). */
export function linkMode(env) {
  const v = String((env && env.IDENTITY_LINK_MODE) || "off").trim().toLowerCase();
  return IDENTITY_LINK_MODES.includes(v) ? v : "enforce";
}

/**
 * The reference into the private record is opaque: letters, digits and
 * `._:-`, 8–128 characters. Anything that looks like a contact address
 * (contains "@"), a wallet address or a long digit run (a document number) is
 * refused, so personal data cannot be stored here by mistake.
 */
export function validRecordRef(ref) {
  if (typeof ref !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(ref)) return false;
  if (/0x[0-9a-fA-F]{40}/.test(ref)) return false;
  if (/\d{6,}/.test(ref)) return false;
  return true;
}

/** Effective state at `now`: an active link past its expiry reads as expired. */
export function effectiveState(link, now = Date.now()) {
  if (!link) return "none";
  if (link.status === "active" && link.expires_at != null && now >= link.expires_at) return "expired";
  return link.status;
}

/** { ok: true } or { ok: false, status: 403, code } for a privileged action. */
export function linkDecision(link, now = Date.now()) {
  const st = effectiveState(link, now);
  if (st === "active") return { ok: true, state: st };
  return { ok: false, status: 403, code: LINK_REFUSALS[st] || "identity_link_required", state: st };
}

/** Privileged = mutating, until permissions.js marks `requires_identity_link` per action (requested). */
export const requiresLink = needsIdentityLink;

/**
 * The check for a privileged action, after the role decision allowed it.
 *   { required: false }                       mode off, or a read-only action
 *   { required: false, warning }              mode warn and the link is not active
 *   { required: true, ok: true }              active link
 *   { required: true, ok: false, status, body } refuse with a stable code
 */
export async function requireActiveLink(env, store, principalId, action, now = Date.now()) {
  const mode = linkMode(env);
  if (mode === "off" || !requiresLink(action)) return { required: false };
  const link = store ? await store.get(String(principalId)) : null;
  const d = linkDecision(link, now);
  if (d.ok) return { required: true, ok: true };
  if (mode === "warn") return { required: false, warning: d.code };
  return { required: true, ok: false, status: 403, body: { success: false, error: d.code, action } };
}

/** The store gets the audit record with the write, so both commit or neither does. */
async function committed(store, link, cur, audit) {
  await store.put(link, cur ? cur.version : null, audit);
  return { link, audit };
}
function transition(link, to) {
  const from = link ? link.status : "none";
  if (!(LINK_TRANSITIONS[from] || []).includes(to)) throw new IdentityLinkError("invalid_transition", 409, { from, to });
}
function requireOption(env, adapter) {
  const opt = recordedOption(env);
  if (!opt) throw new IdentityLinkError("identity_option_unrecorded", 503);
  if (adapter && adapter.option !== opt) throw new IdentityLinkError("identity_option_mismatch", 409);
  return opt;
}
function requireReasonText(reason) {
  if (typeof reason !== "string" || !reason.trim()) throw new IdentityLinkError("reason_required", 400);
  return reason.trim().slice(0, 500);
}
const auditOf = (action, link, actorId, reason, now, extra = {}) => ({
  action, actor_id: String(actorId), target_id: link.principal_id, reason, at: now,
  after: { status: link.status, option: link.option, method_class: link.method_class, expires_at: link.expires_at ?? null, ...extra },
});

/**
 * Open a pending link after the out-of-band verification. The verifier is
 * never the candidate. `adapter` is the chosen option's step:
 * { option, methodClass, verify(evidence) → boolean }.
 * Returns { link, audit } — `audit` is the durable row to commit with the write.
 */
export async function proposeLink(env, store, { principalId, verifierId, recordRef, adapter, evidence, reason, now = Date.now() }) {
  const option = requireOption(env, adapter);
  if (!adapter || typeof adapter.verify !== "function") throw new IdentityLinkError("identity_method_unavailable", 503);
  if (!IDENTITY_OPTIONS[option].method_classes.includes(adapter.methodClass)) throw new IdentityLinkError("method_class_not_in_option", 409);
  if (!principalId || !verifierId) throw new IdentityLinkError("principal_required", 400);
  if (String(principalId) === String(verifierId)) throw new IdentityLinkError("verifier_is_candidate", 403);
  if (!validRecordRef(recordRef)) throw new IdentityLinkError("record_ref_invalid", 400);
  const why = requireReasonText(reason);
  const cur = await store.get(String(principalId));
  transition(cur && effectiveState(cur, now) === "expired" ? { status: "expired" } : cur, "pending");
  if (!(await adapter.verify(evidence))) throw new IdentityLinkError("verification_failed", 403);
  const link = {
    principal_id: String(principalId), record_ref: recordRef, option, method_class: adapter.methodClass,
    verifier_id: String(verifierId), status: "pending", verified_at: null, expires_at: null,
    version: cur ? (cur.version || 0) + 1 : 1, updated_at: now,
  };
  return committed(store, link, cur, auditOf("identity.link_propose", link, verifierId, why, now));
}

/**
 * Activate a pending link. Second party only, under step-up (#242): the
 * caller passes the result of checkStepUp for this change. Refuses while the
 * option or the link lifetime is unrecorded.
 */
export async function activateLink(env, store, { principalId, actorId, stepUp, version, reason, now = Date.now() }) {
  requireOption(env);
  const lifetime = linkLifetimeMs(env);
  if (lifetime == null) throw new IdentityLinkError("link_lifetime_unset", 503);
  if (String(principalId) === String(actorId)) throw new IdentityLinkError("verifier_is_candidate", 403);
  if (!stepUp || stepUp.ok !== true) throw new IdentityLinkError("step_up_required", 403);
  const why = requireReasonText(reason);
  const cur = await store.get(String(principalId));
  // The step-up names one version of the link. A later proposal, with another passkey, was not signed.
  if (version != null && cur?.version !== version) throw new IdentityLinkError("version_conflict", 409);
  transition(cur, "active");
  if (cur.status === "pending" && String(cur.verifier_id) !== String(actorId)) throw new IdentityLinkError("activator_not_verifier", 403);
  // Lifting a suspension verifies nobody, so it keeps the end date it had.
  const expires_at = cur.status === "suspended" ? cur.expires_at : now + lifetime;
  if (!(expires_at > now)) throw new IdentityLinkError("invalid_transition", 409, { from: "expired", to: "active" });
  const link = { ...cur, status: "active", verified_at: cur.verified_at ?? now, expires_at, version: cur.version + 1, updated_at: now };
  return committed(store, link, cur, auditOf("identity.link_activate", link, actorId, why, now, { step_up: stepUp.audit || null }));
}

/** Mark an active link expired once its time has passed (audited as system:expiry). */
export async function expireLink(env, store, { principalId, now = Date.now() }) {
  const cur = await store.get(String(principalId));
  if (!cur || effectiveState(cur, now) !== "expired" || cur.status !== "active") return null;
  const link = { ...cur, status: "expired", version: cur.version + 1, updated_at: now };
  return committed(store, link, cur, auditOf("identity.link_expire", link, "system:expiry", "link lifetime reached", now));
}

/** Suspend or revoke, by a principal other than the link holder, with a reason. Never needs an option to be recorded: removal always works. */
export async function endLink(env, store, { principalId, actorId, to, version, reason, now = Date.now() }) {
  if (!["suspended", "revoked"].includes(to)) throw new IdentityLinkError("invalid_transition", 409, { to });
  if (String(principalId) === String(actorId)) throw new IdentityLinkError("self_change", 403);
  const why = requireReasonText(reason);
  const cur = await store.get(String(principalId));
  if (version != null && cur?.version !== version) throw new IdentityLinkError("version_conflict", 409);
  const from = cur ? effectiveState(cur, now) : "none";
  transition(from === "expired" ? { status: "expired" } : cur, to);
  const link = { ...cur, status: to, version: cur.version + 1, updated_at: now };
  return committed(store, link, cur, auditOf(to === "revoked" ? "identity.link_revoke" : "identity.link_suspend", link, actorId, why, now));
}

/**
 * A wallet change does not move a link: links are keyed by principal id, and
 * a new principal starts at "none". Exposed for the contract test.
 */
export function linkForPrincipal(links, principalId) {
  return links.find((l) => l.principal_id === String(principalId)) || null;
}

/** Reference store with compare-and-set on version (the D1 table will do the same with WHERE version = ?). */
export function memoryLinkStore() {
  const m = new Map();
  return {
    async get(id) { const v = m.get(String(id)); return v ? { ...v } : null; },
    async put(link, expectVersion) {
      const cur = m.get(link.principal_id);
      if ((cur ? cur.version : null) !== (expectVersion ?? null)) throw new IdentityLinkError("version_conflict", 409);
      m.set(link.principal_id, { ...link });
    },
    all() { return [...m.values()].map((v) => ({ ...v })); },
  };
}
