// worker/lib/permissions.js
// ----------------------------------------------------------------------------
// Least-privilege role model for the control plane (#239).
// Rendered in docs/permissions.md; consumed by test/roles.mjs and the
// role × action fixture matrix (#240).
//
// Every control-plane action (existing and planned) appears exactly once in
// PERMISSIONS with its resource class and whether it mutates. MATRIX says
// which roles hold it. authorize() is the single decision point: deny by
// default, union of the principal's active, unexpired, in-scope assignments,
// then separation-of-duties constraints.
//
// Nothing here grants anyone anything: assignments live in D1
// (role_assignments) and are created only by an owner through an audited
// grant (lib/roles.js). No assignment is seeded.
// ----------------------------------------------------------------------------

export const ROLES = Object.freeze({
  // Super Admin (#214 design map, owner decisions 2026-12-10 and 2026-12-13):
  // governance plus every node action, each node action behind step-up.
  owner:          "Super Admin: role grants and revocations, recovery and policy, and every node action (register, verify, canary, allocation, drain, routing publish, rollback, quarantine, credential rotation, retire), each behind step-up.",
  infra_operator: "Node/provider registry: register a node, verify and start shadow. No canary, allocation, routing publish, rollback, quarantine, credential rotation or retire.",
  model_publisher:"Propose, promote and roll back model versions (never approves own promotion).",
  data_steward:   "Universe configuration, inclusion/exclusion, corrections, source licences, evidence overrides.",
  analyst:        "Reads console data and records dispositions. No configuration changes.",
  auditor:        "Read-only access to audit log, history and configuration. No mutation at all.",
  // Recorded decision (#239): the six roles do not cover customer-account
  // and billing actions (suspend, refund, cancel, tier override, lead
  // erasure). Giving them to the owner would make the owner a day-to-day
  // role; giving them to the infrastructure operator would mix duties. A
  // separate permission set is the least-privilege mapping.
  support:        "Customer accounts, subscriptions, alert replays and leads.",
});

// action → { resource class, mutates, status }. status: "existing" routes
// today; "planned" belongs to a later issue but is decided here so the
// matrix is complete before it is built.
export const PERMISSIONS = Object.freeze({
  // Accounts and billing (existing /api/admin/*)
  "users.read":                { resource: "users",         mutates: false, status: "existing" },
  "users.suspend":             { resource: "users",         mutates: true,  status: "existing" },
  "users.note":                { resource: "users",         mutates: true,  status: "existing" },
  "users.admin_flag":          { resource: "roles",         mutates: true,  status: "existing" },
  "subscriptions.read":        { resource: "billing",       mutates: false, status: "existing" },
  "subscriptions.cancel":      { resource: "billing",       mutates: true,  status: "existing" },
  "subscriptions.refund":      { resource: "billing",       mutates: true,  status: "existing" },
  "subscriptions.tier_override": { resource: "billing",     mutates: true,  status: "existing" },
  "alerts.read":               { resource: "alerts",        mutates: false, status: "existing" },
  "alerts.replay":             { resource: "alerts",        mutates: true,  status: "existing" },
  "leads.read":                { resource: "leads",         mutates: false, status: "existing" },
  "leads.opt_out":             { resource: "leads",         mutates: true,  status: "existing" },
  "leads.delete":              { resource: "leads",         mutates: true,  status: "existing" },
  "retention.run":             { resource: "operations",    mutates: true,  status: "existing" },
  "backfill.read":             { resource: "operations",    mutates: false, status: "existing" },
  "backfill.run":              { resource: "operations",    mutates: true,  status: "existing" },
  "health.read":               { resource: "operations",    mutates: false, status: "existing" },
  "audit.read":                { resource: "audit",         mutates: false, status: "existing" },
  // Nodes and sources (#204, #210, #214, #258, #259)
  "registry.read":             { resource: "registry",      mutates: false, status: "existing" },
  "registry.endpoint.update":  { resource: "registry",      mutates: true,  status: "planned" },
  // Retire is its own permission (owner decision 2026-12-10): the operator
  // may register but not retire. Referenced as RETIRE_PERMISSION.
  "registry.endpoint.retire":  { resource: "registry",      mutates: true,  status: "planned" },
  "credentials.rotate":        { resource: "credentials",   mutates: true,  status: "planned" },
  "routing.publish":           { resource: "routing",       mutates: true,  status: "planned" },
  "traffic.allocate":          { resource: "routing",       mutates: true,  status: "planned" },
  "endpoint.quarantine":       { resource: "registry",      mutates: true,  status: "planned" },
  // Models (#112, #185)
  "model.read":                { resource: "models",        mutates: false, status: "planned" },
  "model.propose":             { resource: "models",        mutates: true,  status: "planned" },
  "model.promote":             { resource: "models",        mutates: true,  status: "planned" },
  "model.rollback":            { resource: "models",        mutates: true,  status: "planned" },
  // Data stewardship (#110, #195, #235)
  "universe.read":             { resource: "universe",      mutates: false, status: "planned" },
  "universe.configure":        { resource: "universe",      mutates: true,  status: "planned" },
  "corrections.apply":         { resource: "corrections",   mutates: true,  status: "planned" },
  "licences.manage":           { resource: "licences",      mutates: true,  status: "planned" },
  "evidence.override":         { resource: "evidence",      mutates: true,  status: "planned" },
  "disposition.record":        { resource: "dispositions",  mutates: true,  status: "planned" },
  // Governance (#239, #243)
  "roles.read":                { resource: "roles",         mutates: false, status: "existing" },
  "roles.grant":               { resource: "roles",         mutates: true,  status: "existing" },
  "roles.revoke":              { resource: "roles",         mutates: true,  status: "existing" },
  "recovery.execute":          { resource: "roles",         mutates: true,  status: "planned" },
  "policy.update":             { resource: "policy",        mutates: true,  status: "planned" },
});

const READS = ["users.read", "subscriptions.read", "alerts.read", "leads.read", "health.read",
  "audit.read", "registry.read", "model.read", "universe.read", "roles.read"];

/**
 * The permission a node retire checks. Retire is separate from register
 * (`registry.endpoint.update`): the owner decision of 2026-12-10 on #214 says
 * "Retire needs its own permission. Today it shares registry.endpoint.update
 * with register, and the operator may register but not retire."
 * Consumers (worker/lib/chain/enrollment.js TRANSITIONS.retire) import this
 * constant rather than spelling the string.
 */
export const RETIRE_PERMISSION = "registry.endpoint.retire";

// Node actions by permission, as decided on #214 (owner decisions 2026-12-10,
// answer 1a, and 2026-12-13). Super Admin (`owner`) holds all of them; the
// infrastructure operator holds register/verify/start shadow only.
export const NODE_PERMISSIONS = Object.freeze({
  read: "registry.read",
  register: "registry.endpoint.update",      // register, pairing code, verify, start shadow
  retire: RETIRE_PERMISSION,
  allocate: "traffic.allocate",              // approve canary, change allocation, drain
  routing: "routing.publish",
  quarantine: "endpoint.quarantine",         // roll back, quarantine
  credentials: "credentials.rotate",         // rotate a reference, revoke one connector instance
});

// role → actions. Kept literal so a reviewer reads the policy, not code.
export const MATRIX = Object.freeze({
  owner: ["roles.read", "roles.grant", "roles.revoke", "users.admin_flag", "recovery.execute", "policy.update", "audit.read", "health.read",
    // Owner decision 2026-12-10 (#214, answer 1a): "`owner` gains `registry.read`, `registry.endpoint.update`,
    // `traffic.allocate`, `endpoint.quarantine` and `credentials.rotate`, all behind step-up", and retire.
    // Owner decision 2026-12-13 (#214): "`owner` gains `routing.publish`".
    "registry.read", "registry.endpoint.update", "registry.endpoint.retire", "traffic.allocate", "routing.publish",
    "endpoint.quarantine", "credentials.rotate"],
  // Owner decision 2026-12-10: "`infra_operator` loses `traffic.allocate`, `endpoint.quarantine` and
  // `credentials.rotate`"; 2026-12-13: "`infra_operator` loses `routing.publish`".
  infra_operator: ["registry.read", "registry.endpoint.update", "health.read", "retention.run", "backfill.read", "backfill.run", "audit.read"],
  model_publisher: ["model.read", "model.propose", "model.promote", "model.rollback", "registry.read", "universe.read"],
  data_steward: ["universe.read", "universe.configure", "corrections.apply", "licences.manage", "evidence.override",
    "registry.read", "model.read"],
  analyst: ["users.read", "subscriptions.read", "alerts.read", "health.read", "registry.read", "model.read",
    "universe.read", "disposition.record"],
  auditor: READS.filter((a) => a !== "leads.read"),
  support: ["users.read", "users.suspend", "users.note", "subscriptions.read", "subscriptions.cancel",
    "subscriptions.refund", "subscriptions.tier_override", "alerts.read", "alerts.replay",
    "leads.read", "leads.opt_out", "leads.delete"],
});

// Separation of duties, as data. Each names the action, the field of the
// resource it compares, and what must differ.
export const CONSTRAINTS = Object.freeze([
  { action: "model.promote", rule: "actor_not", field: "proposer_id", reason: "own_proposal" },
  { action: "roles.grant",   rule: "actor_not", field: "principal_id", reason: "self_grant" },
  { action: "roles.revoke",  rule: "actor_not", field: "principal_id", reason: "self_revoke" },
]);

// What the legacy `users.is_admin = 1` flag allows: every action an
// /api/admin/* route performs today. Used in legacy and dual modes.
export const LEGACY_ADMIN_ACTIONS = Object.freeze(Object.entries(PERMISSIONS)
  .filter(([a, p]) => p.status === "existing" && !a.startsWith("roles."))
  .map(([a]) => a));

export const AUTHZ_MODES = Object.freeze(["legacy", "dual", "roles"]);

/** Does an assignment's scope cover the resource? Unscoped covers all. */
export function scopeCovers(scope, resource = {}) {
  if (!scope) return true;
  for (const [k, v] of Object.entries(scope)) {
    if (v == null || v === "*") continue;
    const want = resource[k];
    if (want == null) return false;   // scoped grant cannot serve an unscoped request
    if (Array.isArray(v) ? !v.includes(want) : v !== want) return false;
  }
  return true;
}

function parseScope(s) {
  if (s == null || s === "") return null;
  if (typeof s === "object") return s;
  try { return JSON.parse(s); } catch { return { invalid: true }; }
}

/**
 * The decision. `principal` = { id, assignments: [{ role_id, status,
 * expires_at, scope_json }] }. `resource` carries the scope fields (env,
 * chain, …) and any SoD fields (proposer_id, principal_id, …).
 * Returns { allow, reason, roles } — reason is a stable machine string.
 */
export function authorizeRoles(principal, action, resource = {}, { now = Date.now() } = {}) {
  if (!principal || !principal.id) return { allow: false, reason: "no_principal", roles: [] };
  const perm = PERMISSIONS[action];
  if (!perm) return { allow: false, reason: "unknown_action", roles: [] };
  const live = (principal.assignments || []).filter((a) =>
    a.status === "active" && (a.expires_at == null || Number(a.expires_at) > now) && ROLES[a.role_id]);
  if (!live.length) {
    const expired = (principal.assignments || []).some((a) => a.status === "active" && a.expires_at != null && Number(a.expires_at) <= now);
    return { allow: false, reason: expired ? "assignment_expired" : "no_role", roles: [] };
  }
  const holding = live.filter((a) => (MATRIX[a.role_id] || []).includes(action));
  if (!holding.length) return { allow: false, reason: "not_permitted", roles: live.map((a) => a.role_id) };
  const inScope = holding.filter((a) => scopeCovers(parseScope(a.scope_json), resource));
  if (!inScope.length) return { allow: false, reason: "scope_mismatch", roles: holding.map((a) => a.role_id) };
  for (const c of CONSTRAINTS) {
    if (c.action !== action || c.rule !== "actor_not") continue;
    if (resource[c.field] != null && String(resource[c.field]) === String(principal.id)) {
      return { allow: false, reason: "separation_of_duties:" + c.reason, roles: inScope.map((a) => a.role_id) };
    }
  }
  return { allow: true, reason: "role", roles: [...new Set(inScope.map((a) => a.role_id))] };
}

function authorizeLegacy(principal, action) {
  if (!PERMISSIONS[action]) return { allow: false, reason: "unknown_action" };
  if (!principal || principal.is_admin !== 1) return { allow: false, reason: "not_admin" };
  return LEGACY_ADMIN_ACTIONS.includes(action) ? { allow: true, reason: "legacy_flag" } : { allow: false, reason: "not_permitted" };
}

/**
 * authorize(principal, action, resource, { mode }) — the one entry point.
 *   legacy: the is_admin flag decides (today's behaviour); the role decision
 *           is computed and returned for logging only.
 *   dual:   both must allow; a disagreement is denied and flagged.
 *   roles:  role assignments decide; the flag is not read.
 */
export function authorize(principal, action, resource = {}, opts = {}) {
  const d = decide(principal, action, resource, opts);
  // The verified identity link (#238): requirePrincipal() puts its state here
  // when IDENTITY_LINK_MODE asks for it. It can only refuse, never allow.
  const link = principal && principal.identity_link;
  if (!d.allow || !link || link.ok === true || (link.reads && !needsIdentityLink(action))) return d;
  return link.warn ? { ...d, identity_link_warning: link.code } : { ...d, allow: false, reason: link.code };
}

/** Actions that need an active identity link: those marked, else every one that changes something. Unknown actions do. */
export function needsIdentityLink(action) {
  const p = PERMISSIONS[action];
  if (!p) return true;
  return typeof p.requires_identity_link === "boolean" ? p.requires_identity_link : !!p.mutates;
}

function decide(principal, action, resource = {}, { mode = "legacy", now } = {}) {
  // A mode nobody defined decides nothing. Reading it as "legacy" would hand
  // every action back to the admin flag after a typing error (#239).
  if (!AUTHZ_MODES.includes(mode)) return { allow: false, reason: "authz_mode_invalid", mode: "invalid" };
  const m = mode;
  const byRole = authorizeRoles(principal, action, resource, { now });
  if (m === "roles") return { ...byRole, mode: m };
  const byFlag = authorizeLegacy(principal, action);
  if (m === "legacy") {
    // SoD constraints already apply to legacy admins for the actions that have one.
    if (byFlag.allow) {
      for (const c of CONSTRAINTS) {
        if (c.action === action && resource[c.field] != null && String(resource[c.field]) === String(principal.id)) {
          return { allow: false, reason: "separation_of_duties:" + c.reason, mode: m, shadow: byRole };
        }
      }
    }
    return { ...byFlag, mode: m, shadow: byRole };
  }
  const allow = byFlag.allow && byRole.allow;
  const disagree = byFlag.allow !== byRole.allow;
  return {
    allow, mode: m, disagreement: disagree,
    reason: allow ? "dual_agree" : (disagree ? "dual_disagree:" + (byRole.allow ? byFlag.reason : byRole.reason) : byRole.reason),
    roles: byRole.roles,
  };
}

/** Effective permissions for UI rendering only; the server never trusts them back. */
export function effectivePermissions(principal, { mode = "legacy", now } = {}) {
  return Object.keys(PERMISSIONS).filter((a) => authorize(principal, a, {}, { mode, now }).allow);
}

/**
 * Console sections and the permissions behind them (#240 UI parity, #244).
 * A section is shown only when the caller holds its `read` permission, and
 * offers only the `actions` the caller holds. `nodes` (admin/nodes.html) is
 * read-only for every role (owner decision on #244), so it has no actions.
 * The console renders from GET /api/admin/roles/me through consoleView(); the
 * server still decides every request.
 */
export const CONSOLE_SECTIONS = Object.freeze({
  users:         { read: "users.read",         actions: ["users.suspend", "users.note", "users.admin_flag"] },
  subscriptions: { read: "subscriptions.read", actions: ["subscriptions.cancel", "subscriptions.refund", "subscriptions.tier_override"] },
  alerts:        { read: "alerts.read",        actions: ["alerts.replay"] },
  leads:         { read: "leads.read",         actions: ["leads.opt_out", "leads.delete"] },
  retention:     { read: "retention.run",      actions: ["retention.run"] },
  health:        { read: "health.read",        actions: [] },
  audit:         { read: "audit.read",         actions: [] },
  nodes:         { read: "registry.read",      actions: [] },
  // Everyone with a role reaches their own identity and passkey (#238), so there is no read permission.
  identity:      { read: null,                 actions: ["roles.grant", "roles.revoke"] },
});

/** The sections (and actions within them) a permission list may see. Unknown permissions are ignored. */
export function consoleView(permissions = []) {
  const held = new Set(permissions);
  return Object.entries(CONSOLE_SECTIONS)
    .filter(([, s]) => (s.read === null ? held.size > 0 : held.has(s.read)))
    .map(([section, s]) => ({ section, actions: s.actions.filter((a) => held.has(a)) }));
}
