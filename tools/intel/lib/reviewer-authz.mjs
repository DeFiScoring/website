// Reviewer authorization and separation of duties (INT-026, #1094).
//
// Internal engineering-intelligence system only. Pure ESM: no I/O, no clock,
// no import from worker/. It adds a person layer on top of two things that
// already exist, without changing either:
//
//   - INT-004 (identities.mjs): the `reviewer` SERVICE identity may perform
//     `admission.decide` on `intel-admission` with a valid, unrevoked,
//     unexpired credential. That says the call came through the reviewer
//     channel; it does not say which person may decide what.
//   - INT-025 (admission.mjs): the state machine already refuses illegal
//     transitions and non-independent reviewers. Its `authorizeDecision`
//     hook is where this module plugs in (reviewerGate).
//
// This module answers: may THIS person, holding THESE scoped roles, make THIS
// decision on THIS item now? Default deny; every answer is audited.
//
//   validateContract(contract)                  -> { ok, errors }
//   validateRegistry(contract, registry)        -> { ok, errors }
//   authorizeDecision(contract, registry, ctx, opts) -> { allow, reason, role?, detail? }
//   reviewerGate(contract, registry, opts)      -> INT-025 authorizeDecision hook
//   createAuthzAudit() / verifyAuthzAudit(log)  -> hash-chained decision log
//   roleMatrix(contract) / roleMatrixMarkdown(contract)

import { canonicalJson, sha256Hex } from "./crosswalk.js";
import { authorize as authorizeService } from "./identities.mjs";
import { sameActor } from "./identity.mjs";

export const REVIEWER_AUTHZ_CONTRACT = "intel.reviewer-authz.v1";
export const REVIEWER_AUTHZ_VERSION = 1;

export const DECISION_COMMANDS = Object.freeze(["open_review", "approve", "reject", "revoke"]);
export const DUTIES = Object.freeze(["release-signer", "collector-operator", "processor-operator", "rights-steward"]);
// Duties a reviewer may never also hold (identities.v1 separation_of_duties,
// applied to people): whoever operates the collector or the processor, or
// signs releases, never admits.
export const CONFLICTING_DUTIES = Object.freeze(["release-signer", "collector-operator", "processor-operator"]);

export const REASONS = Object.freeze([
  "allowed",
  "malformed-request",
  "not-a-reviewer",
  "service-identity-denied",
  "unknown-reviewer",
  "grant-not-yet-valid",
  "grant-expired",
  "grant-revoked",
  "conflicting-duties",
  "self-approval",
  "separation-of-duties",
  "out-of-scope",
  "unknown-kind",
  "registry-invalid",
]);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const IDENT = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;
const ROLE = /^[a-z][a-z0-9-]{0,63}$/;
const DAY_MS = 86_400_000;
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isTime = (t) => typeof t === "string" && ISO.test(t) && !Number.isNaN(Date.parse(t));
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const strList = (x) => Array.isArray(x) && x.every((s) => typeof s === "string");

export function validateContract(c) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!isObj(c)) return { ok: false, errors: ["contract is not an object"] };
  if (c.contract !== REVIEWER_AUTHZ_CONTRACT) err(`contract must be ${REVIEWER_AUTHZ_CONTRACT}`);
  if (c.version !== REVIEWER_AUTHZ_VERSION) err(`version must be ${REVIEWER_AUTHZ_VERSION}`);
  if (!strList(c.knowledge_kinds) || c.knowledge_kinds.length === 0) err("knowledge_kinds must be a non-empty list");
  if (!strList(c.data_classes) || c.data_classes.length === 0) err("data_classes must be a non-empty list");
  if (!Number.isInteger(c.max_grant_days) || c.max_grant_days < 1 || c.max_grant_days > 366) err("max_grant_days must be 1..366");
  if (!isObj(c.service) || c.service.identity !== "reviewer" || c.service.action !== "admission.decide" || typeof c.service.resource !== "string") err("service must name the reviewer identity, admission.decide and its resource");
  if (!isObj(c.roles) || Object.keys(c.roles).length === 0) { err("roles must be a non-empty object"); return { ok: false, errors }; }
  for (const [name, r] of Object.entries(c.roles)) {
    if (!ROLE.test(name)) err(`role ${name}: bad name`);
    if (!isObj(r)) { err(`role ${name}: not an object`); continue; }
    if (!strList(r.commands) || r.commands.length === 0 || r.commands.some((x) => !DECISION_COMMANDS.includes(x))) err(`role ${name}: commands must be from ${DECISION_COMMANDS.join(", ")}`);
    if (!strList(r.kinds) || r.kinds.length === 0 || r.kinds.some((k) => !c.knowledge_kinds?.includes(k))) err(`role ${name}: kinds must be listed knowledge_kinds (no wildcard)`);
    if (!strList(r.data_classes) || r.data_classes.length === 0 || r.data_classes.some((k) => !c.data_classes?.includes(k))) err(`role ${name}: data_classes must be listed data_classes`);
    if (r.data_classes?.some((k) => k === "restricted" || k === "customer-data")) err(`role ${name}: restricted and customer-data are never reviewable`);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * registry: { version: 1, grants: [{ id, roles, duties?, granted_by, granted_at, expires_at, revoked_at? }] }
 * Granting real reviewers is an owner action; tests use synthetic registries.
 */
export function validateRegistry(contract, reg) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!isObj(reg) || reg.version !== 1 || !Array.isArray(reg.grants)) return { ok: false, errors: ["registry must be { version: 1, grants: [] }"] };
  const ids = [];
  const reviewers = reg.grants.filter((g) => isObj(g) && Array.isArray(g.roles) && g.roles.length).map((g) => String(g.id));
  for (const [i, g] of reg.grants.entries()) {
    const at = `grants[${i}]`;
    if (!isObj(g)) { err(`${at}: not an object`); continue; }
    const extra = Object.keys(g).filter((k) => !["id", "roles", "duties", "granted_by", "granted_at", "expires_at", "revoked_at"].includes(k));
    if (extra.length) err(`${at}: unknown field ${extra[0]}`);
    if (typeof g.id !== "string" || !IDENT.test(g.id)) { err(`${at}: bad id`); continue; }
    if (ids.some((x) => same(x, g.id))) err(`${at}: duplicate id ${g.id}`);
    // Two grants under two names would let one person hold duties that exclude each other.
    else if (ids.some((x) => sameActor(x, g.id))) err(`${at}: ${g.id} is another name of a person already listed`);
    ids.push(g.id);
    if (!strList(g.roles) || g.roles.some((r) => !Object.hasOwn(contract.roles, r))) err(`${at}: unknown role`);
    const duties = g.duties ?? [];
    if (!strList(duties) || duties.some((d) => !DUTIES.includes(d))) err(`${at}: unknown duty`);
    if (g.roles?.length && duties.some((d) => CONFLICTING_DUTIES.includes(d))) err(`${at}: conflicting-duties: a reviewer cannot also be ${duties.filter((d) => CONFLICTING_DUTIES.includes(d)).join(", ")}`);
    if (typeof g.granted_by !== "string" || !IDENT.test(g.granted_by)) err(`${at}: bad granted_by`);
    else if (sameActor(g.granted_by, g.id)) err(`${at}: self-grant`);
    else if (reviewers.some((r) => sameActor(r, g.granted_by))) err(`${at}: granted by a reviewer (grants come from the owner's designate, who holds no reviewer role)`);
    if (!isTime(g.granted_at) || !isTime(g.expires_at) || Date.parse(g.expires_at) <= Date.parse(g.granted_at)) err(`${at}: bad grant window`);
    else if (Date.parse(g.expires_at) - Date.parse(g.granted_at) > contract.max_grant_days * DAY_MS) err(`${at}: grant longer than ${contract.max_grant_days} days`);
    if (g.revoked_at !== undefined && g.revoked_at !== null && !isTime(g.revoked_at)) err(`${at}: bad revoked_at`);
  }
  return { ok: errors.length === 0, errors };
}

const deny = (reason, extra = {}) => ({ allow: false, reason, ...extra });

/**
 * ctx: { command, at, item_id?, digest?, actor: { role, id },
 *        item: { subject: { kind, data_class }, submitter: { id }, processors: [id], reviewer_must_not_be: [id] },
 *        environment, credential: { name, key_id, issued_at } }
 * opts: { identities (INT-004 contract), revocations? (INT-004 shape) }
 */
export function authorizeDecision(contract, registry, ctx, opts = {}) {
  if (!isObj(ctx) || !DECISION_COMMANDS.includes(ctx.command) || !isTime(ctx.at) || !isObj(ctx.actor) || typeof ctx.actor.id !== "string" || !IDENT.test(ctx.actor.id)) return deny("malformed-request");
  const item = ctx.item;
  if (!isObj(item) || !isObj(item.subject) || typeof item.subject.kind !== "string" || typeof item.subject.data_class !== "string" || !isObj(item.submitter) || typeof item.submitter.id !== "string") return deny("malformed-request");
  if (ctx.actor.role !== "reviewer") return deny("not-a-reviewer");

  // Service layer (INT-004): the call came through the reviewer channel with a live credential.
  if (!isObj(opts.identities)) return deny("service-identity-denied", { detail: "no identities contract" });
  const svc = authorizeService(opts.identities, {
    identity: contract.service.identity, action: contract.service.action, resource: contract.service.resource,
    environment: ctx.environment, credential: ctx.credential,
  }, { now: ctx.at, revocations: opts.revocations });
  if (!svc.allow) return deny("service-identity-denied", { detail: svc.reason });

  // Person layer: a live, scoped grant.
  const g = registry?.grants?.find((x) => isObj(x) && same(x.id, ctx.actor.id));
  if (!g) return deny("unknown-reviewer");
  const t = Date.parse(ctx.at);
  if (g.revoked_at && Date.parse(g.revoked_at) <= t) return deny("grant-revoked");
  if (t < Date.parse(g.granted_at)) return deny("grant-not-yet-valid");
  if (t >= Date.parse(g.expires_at)) return deny("grant-expired");
  if ((g.duties ?? []).some((d) => CONFLICTING_DUTIES.includes(d))) return deny("conflicting-duties");

  // Separation of duties on the item (also enforced by INT-025; checked here
  // so that the hook alone never lets a submitter or processor decide).
  if (sameActor(ctx.actor.id, item.submitter.id)) return deny("self-approval");
  const others = [...(item.processors ?? []), ...(item.reviewer_must_not_be ?? [])];
  if (others.some((x) => sameActor(x, ctx.actor.id))) return deny("separation-of-duties");

  // Scope.
  if (!contract.knowledge_kinds.includes(item.subject.kind)) return deny("unknown-kind");
  const role = [...g.roles].sort().find((r) => {
    const s = contract.roles[r];
    return s && s.commands.includes(ctx.command) && s.kinds.includes(item.subject.kind) && s.data_classes.includes(item.subject.data_class);
  });
  if (!role) return deny("out-of-scope");
  return { allow: true, reason: "allowed", role };
}

// ── Audit ────────────────────────────────────────────────────────────────────
const GENESIS = "0".repeat(64);
const entryHash = (e) => { const { hash, ...rest } = e; return sha256Hex(canonicalJson(rest)); };

export function createAuthzAudit() { return { log: [] }; }

export function recordDecision(audit, ctx, decision) {
  const prev = audit.log.length ? audit.log[audit.log.length - 1].hash : GENESIS;
  const e = {
    seq: audit.log.length + 1, prev,
    at: isTime(ctx?.at) ? ctx.at : null,
    command: DECISION_COMMANDS.includes(ctx?.command) ? ctx.command : null,
    item_id: typeof ctx?.item_id === "string" && /^adm_[0-9a-f]{32}$/.test(ctx.item_id) ? ctx.item_id : null,
    digest: typeof ctx?.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(ctx.digest) ? ctx.digest : null,
    actor_id: typeof ctx?.actor?.id === "string" && IDENT.test(ctx.actor.id) ? ctx.actor.id : null,
    key_id: typeof ctx?.credential?.key_id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(ctx.credential.key_id) ? ctx.credential.key_id : null,
    allow: decision.allow === true,
    reason: REASONS.includes(decision.reason) ? decision.reason : "malformed-request",
    role: decision.role ?? null,
    detail: typeof decision.detail === "string" && /^[a-z-]{1,40}$/.test(decision.detail) ? decision.detail : null,
  };
  e.hash = entryHash(e);
  audit.log.push(Object.freeze(e));
  return e;
}

export function verifyAuthzAudit(log) {
  const problems = [];
  let prev = GENESIS;
  (Array.isArray(log) ? log : []).forEach((e, i) => {
    if (!isObj(e) || e.seq !== i + 1) problems.push({ seq: i + 1, problem: "sequence-gap" });
    if (e?.prev !== prev) problems.push({ seq: i + 1, problem: "chain-broken" });
    if (!isObj(e) || entryHash(e) !== e.hash) problems.push({ seq: i + 1, problem: "hash-mismatch" });
    prev = e?.hash;
  });
  return { ok: Array.isArray(log) && problems.length === 0, problems };
}

const registryUsable = (contract, registry) => { try { return validateRegistry(contract, registry).ok; } catch { return false; } };

/**
 * The INT-025 `authorizeDecision` hook. It allows nothing while the registry
 * fails validateRegistry: a duplicate id or a self-grant would otherwise decide.
 * opts: { identities, revocations?,
 * environment, credentialFor(actor) -> credential, audit }. Every decision,
 * allowed or refused, is recorded in opts.audit before it is returned.
 */
export function reviewerGate(contract, registry, opts = {}) {
  if (!opts.audit) throw new Error("reviewerGate needs an audit log (createAuthzAudit())");
  return (ctx) => {
    let full = { ...ctx, item_id: ctx?.item?.item_id, environment: opts.environment };
    let d;
    try {
      full = { ...full, credential: typeof opts.credentialFor === "function" ? opts.credentialFor(ctx?.actor) : undefined };
      // Checked on every call, because the caller may update the registry (for example revoked_at).
      d = registryUsable(contract, registry) ? authorizeDecision(contract, registry, full, opts) : deny("registry-invalid");
    } catch { d = deny("service-identity-denied", { detail: "credential-missing" }); }
    recordDecision(opts.audit, full, d);
    return d;
  };
}

// ── Role matrix ──────────────────────────────────────────────────────────────
export function roleMatrix(contract) {
  const rows = [];
  for (const [role, s] of Object.entries(contract.roles)) {
    for (const kind of contract.knowledge_kinds) {
      rows.push({ role, kind, commands: DECISION_COMMANDS.filter((c) => s.kinds.includes(kind) && s.commands.includes(c)), data_classes: s.kinds.includes(kind) ? [...s.data_classes] : [] });
    }
  }
  return rows;
}

export function roleMatrixMarkdown(contract) {
  const roles = Object.keys(contract.roles);
  const head = `| Kind | ${roles.map((r) => `\`${r}\``).join(" | ")} |`;
  const sep = `| --- | ${roles.map(() => "---").join(" | ")} |`;
  const body = contract.knowledge_kinds.map((k) => `| \`${k}\` | ${roles.map((r) => {
    const s = contract.roles[r];
    return s.kinds.includes(k) ? s.commands.join(", ") : "—";
  }).join(" | ")} |`);
  const cls = `| data classes | ${roles.map((r) => contract.roles[r].data_classes.join(", ")).join(" | ")} |`;
  return [head, sep, ...body, cls].join("\n");
}
