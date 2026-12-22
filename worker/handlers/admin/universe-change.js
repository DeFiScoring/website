/* DeFiScoring – Admin: universe configuration changes (#241)
 *
 *   POST /api/admin/universe/changes/preview   universe.read        { change }
 *   POST /api/admin/universe/changes           universe.configure   { change, reason, step_up_grant? }
 *
 * The write side of #241 at API level. The console stays read-only (owner
 * decision, docs/dev/node-ops-role-decision.md: actions are exercised at API
 * level; universe-read.js renders no control), so nothing here adds a control.
 *
 * Every change is decided by lib/universe-change.js (permission, reason,
 * step-up, version, recorded basis, activation) and, when accepted, is
 * committed in ONE batch with its admin_audit_log row through recordAudited
 * (#236), with a compare-and-swap guard (batch_guards, migration 0035): a
 * stale write aborts the change and its audit row together (409
 * version_conflict).
 *
 *   subject.set     a steward override, written by inclusion.prepareDecision()
 *                   (the same statements recordDecision() commits)
 *   source.enable   a universe_source_uses row (migration 0063) switched on
 *   source.disable  switched off
 *
 * The #195 licence register and the source-activation context have no store
 * yet, so they are injected (deps). Without them the gate refuses every
 * source.enable (basis_missing / activation_blocked): nothing is enabled until
 * #195 provides them. In AUTHZ_MODE=legacy `universe.configure` is a planned
 * permission and is refused until the permissions owner marks it existing.
 *
 * Contract: docs/data-contracts/universe-change.md. Route wiring in
 * worker/index.js is requested through #200 (S03).
 */

import { requirePermission, recordAudited, readReason, readStepUpGrant } from "../../lib/admin.js";
import { authorize } from "../../lib/permissions.js";
import { checkStepUp } from "../../lib/step-up.js";
import { AuditError, auditErrorResponse } from "../../lib/audit.js";
import { prepareDecision, currentDecision, decisionCount } from "../../lib/inclusion.js";
import { decideUniverseChange, previewUniverseChange, PERMISSION } from "../../lib/universe-change.js";

export const UNIVERSE_ROUTE_VERSION = "1.0.0";

// Gate refusal → HTTP status. A missing decision (authorization_unchecked,
// step_up_unchecked, wrong_permission) cannot happen here: this handler always
// passes both. If it ever did, it is our fault, so it is a 500.
export const REFUSAL_STATUS = Object.freeze({
  malformed_change: 400, reason_required: 400, forbidden: 403, step_up_required: 403,
  conflict: 409, no_change: 409, activation_blocked: 409, basis_missing: 422,
  authorization_unchecked: 500, wrong_permission: 500, step_up_unchecked: 500,
});

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
async function readBody(request) { try { const b = await request.json(); return b && typeof b === "object" ? b : {}; } catch { return {}; } }
const isSubject = (c) => c && c.kind === "subject.set" && typeof c.subject?.subject_type === "string" && typeof c.subject?.subject_id === "string";
const isSource = (c) => c && (c.kind === "source.enable" || c.kind === "source.disable") && typeof c.source_id === "string" && typeof c.use === "string";

/**
 * The stored state a change is decided against: { version, subject? | source? },
 * plus `provider` for a source. Returns { missing } when the target does not exist.
 */
export async function loadCurrent(db, change) {
  if (isSubject(change)) {
    const version = await decisionCount(db, change.subject);
    if (version === 0) return { missing: "subject_not_catalogued" };
    const row = await currentDecision(db, change.subject);
    let reasons = [];
    try { reasons = row ? JSON.parse(row.reasons) : []; } catch { reasons = []; }
    return { version, subject: row ? { decision: row.decision, reason_code: reasons[0] ?? null, override_expires_at: row.override_expires_at ?? null } : null };
  }
  if (isSource(change)) {
    const provider = await db.prepare("SELECT id, licence_id, status FROM providers WHERE id = ?").bind(change.source_id).first();
    if (!provider) return { missing: "source_not_found" };
    const use = await db.prepare("SELECT enabled, version FROM universe_source_uses WHERE source_id = ? AND use = ?").bind(change.source_id, change.use).first();
    return {
      version: use ? use.version : 0, provider,
      source: { source_id: provider.id, licence_id: provider.licence_id ?? null, enabled: { [change.use]: !!(use && use.enabled) } },
    };
  }
  return { version: 0 };   // malformed: the gate names the field
}

/** Compare-and-swap guard: aborts the batch with cas_conflict unless the subject still has `version` decisions. */
export function subjectGuard(db, subject, version) {
  return db.prepare(
    "INSERT INTO batch_guards (ok) SELECT (SELECT COUNT(*) FROM inclusion_decisions WHERE subject_type = ? AND subject_id = ?) = ?",
  ).bind(subject.subject_type, subject.subject_id, version);
}

/** The override's statements (inclusion.prepareDecision), led by the version guard for `base_version`. */
export async function subjectStatements(db, subject, base_version, record) {
  const p = await prepareDecision(db, record);
  return p.result === "ready" ? { ...p, statements: [subjectGuard(db, subject, base_version), ...p.statements] } : p;
}

/** The write for one (source, use) from base_version, followed by its guard (one row changed, or abort). */
export function sourceStatements(db, { source_id, use, enabled, licence_id, base_version, actor_id, now }) {
  const write = base_version === 0
    ? db.prepare(`INSERT INTO universe_source_uses (source_id, use, enabled, licence_id, version, updated_at, updated_by)
                  VALUES (?, ?, ?, ?, 1, ?, ?) ON CONFLICT(source_id, use) DO NOTHING`)
        .bind(source_id, use, enabled ? 1 : 0, licence_id, now, actor_id)
    : db.prepare(`UPDATE universe_source_uses SET enabled = ?, licence_id = ?, version = version + 1, updated_at = ?, updated_by = ?
                  WHERE source_id = ? AND use = ? AND version = ?`)
        .bind(enabled ? 1 : 0, licence_id, now, actor_id, source_id, use, base_version);
  return [write, db.prepare("INSERT INTO batch_guards (ok) SELECT changes() = 1")];
}

const targetOf = (c) => (isSubject(c) ? { kind: c.kind, subject_type: c.subject.subject_type, subject_id: c.subject.subject_id }
  : isSource(c) ? { kind: c.kind, source_id: c.source_id, use: c.use } : { kind: String(c?.kind ?? "") });

export async function handleAdminUniversePreview(request, env, deps = {}) {
  const auth = await requirePermission(request, env, "universe.read");
  if (auth instanceof Response) return auth;
  const b = await readBody(request);
  const now = deps.now ?? Date.now();
  const current = await loadCurrent(env.HEALTH_DB, b.change);
  if (current.missing) return json({ success: false, error: current.missing }, 404);
  return json({ success: true, ...previewUniverseChange({ change: b.change, current, register: deps.register ?? null, activation: deps.activation ?? null, now }) });
}

export async function handleAdminUniverseChange(request, env, deps = {}) {
  const auth = await requirePermission(request, env, "universe.configure");
  if (auth instanceof Response) return auth;
  const db = env.HEALTH_DB;
  const b = await readBody(request);
  const change = b.change;
  const now = deps.now ?? Date.now();

  const current = await loadCurrent(db, change);
  if (current.missing) return json({ success: false, error: current.missing }, 404);
  if (change?.kind === "source.enable" && current.provider.status !== "active") return json({ success: false, error: "source_not_active" }, 409);

  const target = targetOf(change);
  const authz = { ...authorize(auth.principal, PERMISSION, target, { mode: auth.mode }), permission: PERMISSION };
  // Step-up (#242): bound to this exact change. Whether universe.configure
  // needs it is STEP_UP_POLICY's row (an owner decision); the check runs either way.
  const su = await (deps.checkStepUp ?? checkStepUp)(env, {
    principal: auth.user, action: PERMISSION, resource: target, payload: change, grantId: readStepUpGrant(request, b), now,
  });
  if (su.required && !su.ok) return json(su.body ?? { success: false, error: "step_up_required" }, su.status ?? 403);

  const decided = decideUniverseChange({
    change, current, reason: readReason(request, b), actor: { id: auth.user.id, role: auth.user.role ?? null },
    authz, stepUp: { required: !!su.required, ok: su.ok === true },
    register: deps.register ?? null, activation: deps.activation ?? null, now,
  });
  if (decided.status !== "accepted") {
    const { status, code, ...detail } = decided;
    return json({ success: false, error: code, ...detail }, REFUSAL_STATUS[code] ?? 500);
  }

  let statements;
  if (change.kind === "subject.set") {
    const p = await subjectStatements(db, change.subject, current.version, decided.override_record);
    if (p.result === "no-op") return json({ success: false, error: "no_change" }, 409);
    if (p.result !== "ready") return json({ success: false, error: "conflict", detail: p.result }, 409);
    statements = p.statements;
  } else {
    statements = sourceStatements(db, {
      source_id: change.source_id, use: change.use, enabled: change.kind === "source.enable",
      licence_id: current.source.licence_id, base_version: current.version, actor_id: String(auth.user.id), now,
    });
  }

  const a = decided.audit;
  try {
    const row = await recordAudited(env, request, auth, {
      action: a.action, targetId: a.targetId, before: a.before, after: a.after, reason: a.reason, stepUp: su.required ? su : null,
    }, statements);
    return json({ success: true, kind: decided.kind, new_version: decided.new_version, diff: decided.diff, audit_seq: row?.chain_seq ?? null });
  } catch (e) {
    if (e instanceof AuditError) return auditErrorResponse(e);
    throw e;
  }
}
