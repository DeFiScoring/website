// worker/lib/universe-change.js
// ----------------------------------------------------------------------------
// Universe configuration gate (#241): the write side of the data-steward
// console, as a pure decision. It neither routes, stores nor grants anything.
//
// A change is one of
//   subject.set      include, exclude or unrank one subject; becomes a steward
//                    override for inclusion.recordDecision (#117)
//   source.enable    let a source feed the universe for one use
//   source.disable   stop it
//
// What it refuses, in this order, each with one code:
//   malformed change, missing reason, authorization not checked or denied,
//   step-up not checked or not satisfied, stale base version (conflict),
//   and, for source.enable only, a source without a recorded basis. That
//   refusal names the missing field.
//
// Who may do it is not decided here. The caller passes the decision from the
// role model (#239, `authorize(principal, "universe.configure", ...)`) and
// the step-up check (#242, `checkStepUp`). Both live on the #359 stack; this
// module fails closed when either is absent, so it is safe before they land.
//
// An accepted change returns `before`, `after`, a field diff, and `audit`: the
// arguments for audit.buildAuditRow(). The audit action rows are listed in
// AUDIT_ACTIONS; adding them to audit.js ACTIONS goes with the route.
//
// "Recorded basis" means a licence register entry (#195) for this source
// that is in force for the use's channel and carries the owner decision,
// effective date and reviewer. It is a record that a review happened. It is
// not a statement that any use is lawful, and no text here says otherwise.
// ----------------------------------------------------------------------------

import { DECISIONS, EXCLUSION_REASONS, UNRANKED_REASONS } from "./inclusion.js";
import { effectiveState, REDISTRIBUTION } from "./licence-register.js";
import { evaluateSource, USES, USE_CHANNEL } from "./source-activation.js";
import { REASON_MAX } from "./audit.js";

export const UNIVERSE_CHANGE_VERSION = "universe-change/1";
export const PERMISSION = "universe.configure";
export const KINDS = Object.freeze(["subject.set", "source.enable", "source.disable"]);

/** Audit rows the route must add to audit.js ACTIONS. All critical: each needs a reason. */
export const AUDIT_ACTIONS = Object.freeze({
  "universe.subject.set":    { criticality: "critical", resource: "universe", fields: ["decision", "reason_code", "override_expires_at", "version"] },
  "universe.source.enable":  { criticality: "critical", resource: "universe", fields: ["enabled", "use", "licence_id", "version"] },
  "universe.source.disable": { criticality: "critical", resource: "universe", fields: ["enabled", "use", "licence_id", "version"] },
});
const ACTION_OF = { "subject.set": "universe.subject.set", "source.enable": "universe.source.enable", "source.disable": "universe.source.disable" };

/** Fields of the licence entry that make a recorded basis, in the order they are checked. */
export const BASIS_FIELDS = Object.freeze(["licence_id", "state", "redistribution", "decision_ref", "effective", "reviewer", "upstreams"]);

export const REFUSALS = Object.freeze([
  "malformed_change", "reason_required", "authorization_unchecked", "wrong_permission", "forbidden",
  "step_up_unchecked", "step_up_required", "conflict", "basis_missing", "activation_blocked", "no_change",
]);

const MAX_OVERRIDE_MS = 366 * 24 * 3600 * 1000;
const refuse = (code, extra = {}) => ({ status: "refused", code, ...extra });
const pick = (o, fields) => (o == null ? null : Object.fromEntries(fields.filter((k) => Object.hasOwn(o, k)).map((k) => [k, o[k]])));

/** The field-level difference between two snapshots: [{ field, before, after }]. */
export function diff(before, after) {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].sort();
  return keys.filter((k) => JSON.stringify(before?.[k] ?? null) !== JSON.stringify(after?.[k] ?? null))
    .map((k) => ({ field: k, before: before?.[k] ?? null, after: after?.[k] ?? null }));
}

/**
 * Why a source has no recorded basis for `use` at `now`, or null when it has.
 * Returns { missing_field, detail }. Checks BASIS_FIELDS in order and stops at the first gap.
 */
export function basisGap(source, register, use, now) {
  const channel = USE_CHANNEL[use];
  if (!source?.licence_id) return { missing_field: "licence_id", detail: "the source names no licence register entry" };
  const l = (register?.licences ?? []).find((x) => x.licence_id === source.licence_id);
  if (!l) return { missing_field: "licence_id", detail: "licence_unknown" };
  if (l.source !== source.source_id) return { missing_field: "licence_id", detail: "licence_names_another_source" };
  const st = effectiveState(l, now);
  if (st !== "active" && st !== "expiring") {
    // An active entry that is not yet in force is missing its effective date, not its state.
    if (l.state === "active" && !l.effective) return { missing_field: "effective", detail: "licence_under_review" };
    return { missing_field: "state", detail: `licence_${st}` };
  }
  if (channel && !(REDISTRIBUTION[l.redistribution] ?? []).includes(channel)) {
    return { missing_field: "redistribution", detail: `licence_${l.redistribution}_excludes_${channel}` };
  }
  if (!l.decision_ref) return { missing_field: "decision_ref", detail: "no owner decision is recorded" };
  if (!l.effective) return { missing_field: "effective", detail: "no effective date" };
  if (!l.reviewer) return { missing_field: "reviewer", detail: "no reviewer role is recorded" };
  if (!Array.isArray(l.upstreams) || !l.upstreams.length) return { missing_field: "upstreams", detail: "no upstream lineage" };
  return null;
}

function shapeProblem(c, now) {
  if (!c || !KINDS.includes(c.kind)) return "kind";
  if (!Number.isInteger(c.base_version) || c.base_version < 0) return "base_version";
  if (c.kind === "subject.set") {
    if (!c.subject?.subject_type || !c.subject?.subject_id) return "subject";
    if (!DECISIONS.includes(c.decision) || c.decision === "pending") return "decision";
    const codes = c.decision === "excluded" ? EXCLUSION_REASONS : c.decision === "unranked" ? UNRANKED_REASONS : [];
    if (c.decision !== "included" && !codes.includes(c.reason_code)) return "reason_code";
    if (c.decision === "included" && c.reason_code != null) return "reason_code";
    if (!Number.isInteger(c.expires_at) || c.expires_at <= now || c.expires_at - now > MAX_OVERRIDE_MS) return "expires_at";
  } else {
    if (!c.source_id || typeof c.source_id !== "string") return "source_id";
    if (!USES.includes(c.use)) return "use";
  }
  return null;
}

/**
 * Preview: the diff a change would make, and the refusal it would meet that
 * does not depend on who asks (shape, conflict, basis). Writes nothing and
 * needs only read access, so an analyst or auditor can see it.
 */
export function previewUniverseChange({ change, current, register, activation, now }) {
  const r = evaluate({ change, current, register, activation, now, reason: "preview", authz: { allow: true, permission: PERMISSION }, stepUp: { required: false } });
  return r.status === "accepted"
    ? { status: "preview", diff: r.diff, before: r.before, after: r.after }
    : { status: "preview_refused", code: r.code, ...(r.field ? { field: r.field } : {}), ...(r.missing_field ? { missing_field: r.missing_field, detail: r.detail } : {}), ...(r.blockers ? { blockers: r.blockers } : {}) };
}

/**
 * Decide one change.
 *   change   { kind, base_version, ...kind fields }
 *   current  the stored state: { version, subject?: {decision, reason_code, override_expires_at}, source?: {source_id, licence_id, enabled: {use: bool}} }
 *   reason   the steward's stated reason (required)
 *   actor    { id, role }  (role is the role in force, for the audit row)
 *   authz    the role model's decision for PERMISSION: { allow, reason, permission }
 *   stepUp   the step-up check: { required, ok }
 *   register the licence register (source-licences/1)
 *   activation  for source.enable: the source-activation context (admission, gates, packet)
 */
export function decideUniverseChange({ change, current, reason, actor, authz, stepUp, register, activation, now }) {
  if (!actor?.id) return refuse("malformed_change", { field: "actor" });
  return evaluate({ change, current, reason, actor, authz, stepUp, register, activation, now });
}

function evaluate({ change, current, reason, actor = { id: "preview", role: null }, authz, stepUp, register, activation, now }) {
  if (!Number.isFinite(now)) throw new TypeError("now (unix ms) is required");
  const bad = shapeProblem(change, now);
  if (bad) return refuse("malformed_change", { field: bad });
  const why = typeof reason === "string" ? reason.trim().slice(0, REASON_MAX) : "";
  if (!why) return refuse("reason_required");

  // Authorization and step-up come from the caller; absent means refused.
  if (!authz || typeof authz.allow !== "boolean") return refuse("authorization_unchecked");
  if (authz.permission !== PERMISSION) return refuse("wrong_permission", { permission: authz.permission ?? null });
  if (!authz.allow) return refuse("forbidden", { authz_reason: authz.reason ?? null });
  if (!stepUp || typeof stepUp.required !== "boolean") return refuse("step_up_unchecked");
  if (stepUp.required && stepUp.ok !== true) return refuse("step_up_required");

  const version = Number.isInteger(current?.version) ? current.version : 0;
  if (change.base_version !== version) return refuse("conflict", { current_version: version });

  let before, after, target, extra = {};
  if (change.kind === "subject.set") {
    const s = current?.subject ?? null;
    before = s ? { decision: s.decision ?? null, reason_code: s.reason_code ?? null, override_expires_at: s.override_expires_at ?? null, version } : { decision: null, reason_code: null, override_expires_at: null, version };
    after = { decision: change.decision, reason_code: change.reason_code ?? null, override_expires_at: change.expires_at, version: version + 1 };
    target = `${change.subject.subject_type}:${change.subject.subject_id}`;
    // The record inclusion.recordDecision() takes for a steward override.
    extra.override_record = {
      subject: { subject_type: change.subject.subject_type, subject_id: change.subject.subject_id },
      override: { decision: change.decision, reason: why, actor: `steward:${actor.id}`, expires_at: change.expires_at },
      decided_at: now,
    };
  } else {
    const src = current?.source;
    if (!src || src.source_id !== change.source_id) return refuse("malformed_change", { field: "source_id" });
    const was = !!src.enabled?.[change.use];
    const want = change.kind === "source.enable";
    if (was === want) return refuse("no_change");
    if (want) {
      const gap = basisGap(src, register, change.use, now);
      if (gap) return refuse("basis_missing", gap);
      // Reachability is never consulted; activation needs every owner decision and gate.
      const ev = evaluateSource({ ...(activation ?? {}), register, licence_id: src.licence_id }, { use: change.use, now });
      if (!ev.activation.allowed) return refuse("activation_blocked", { blockers: ev.activation.blockers });
    }
    before = { enabled: was, use: change.use, licence_id: src.licence_id ?? null, version };
    after = { enabled: want, use: change.use, licence_id: src.licence_id ?? null, version: version + 1 };
    target = `${change.source_id}:${change.use}`;
  }

  const action = ACTION_OF[change.kind];
  const fields = AUDIT_ACTIONS[action].fields;
  return {
    status: "accepted",
    version: UNIVERSE_CHANGE_VERSION,
    kind: change.kind,
    new_version: version + 1,
    before, after,
    diff: diff(before, after),
    ...extra,
    // Arguments for audit.buildAuditRow(env, ...) once ACTIONS has the row.
    audit: { actor: { id: String(actor.id), role: actor.role ?? null }, action, targetId: target, before: pick(before, fields), after: pick(after, fields), reason: why, now },
  };
}
