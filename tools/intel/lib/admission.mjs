// Independent knowledge admission state machine (INT-025, #1093).
//
// Internal engineering-intelligence system only: no customer data, no route on
// the site, no import from worker/. Pure ESM with no I/O and no clock: every
// command carries its own time, and every external check (identity, usage
// rights, reviewer authorization) is a function the caller injects.
//
// States (intel.admission-state.v1):
//
//   quarantine ──promote──▶ candidate ──open_review──▶ review ──approve──▶ approved ──revoke──▶ revoked
//        │                     ▲  │                      │  │
//        │                     └──┴────── revise ────────┘  │
//        └────────── reject ──────┴─────── reject ──────────┴──▶ rejected
//
//   rejected and revoked are terminal. A rejected or revoked subject is never
//   reopened; a corrected artifact is a new subject.
//
// Rules:
//   - Default deny. A command not in TRANSITIONS for the item's state, from a
//     role not listed for it, is refused with a reason code.
//   - Evidence. promote, revise and approve need at least one cited evidence
//     digest (sha256:<hex>); approve also needs a rationale.
//   - Independence. The reviewer who opens a review, approves or revokes is
//     never the submitter, never a processor that acted on the item, and
//     never anyone named in reviewer_must_not_be. Self-approval is refused.
//   - Digest binding. approve names the content digest it approves; if the
//     item was revised since, the old digest is refused (superseded).
//   - Retired subjects. promote and approve are refused while another item for
//     the same subject, or for one the crosswalk resolves to the same identity,
//     is rejected or revoked: another kind or a merged id does not reopen it.
//   - External gates. promote needs the subject's identity to resolve
//     (crosswalk, INT-022) and approve needs the usage rights (INT-023) and,
//     when given, the reviewer authorization hook (INT-026). A missing gate
//     function denies: nothing is admitted because a check was not wired.
//   - Audit. Every command, applied or refused, is appended to a hash-chained
//     log. replay(log) rebuilds the same state; verifyAudit(log) finds any
//     edited, removed, reordered or inserted entry.
//
// Record vocabulary: INT-019's ei_admission_decisions and the provisional
// consumers on main (rejected-solution, repair-replay) call an approved item
// `admitted`. admissionRecord() emits that form; D1_DECISION maps the states.

import { canonicalJson, sha256Hex } from "./crosswalk.js";
import { containsSecretMaterial } from "./identities.mjs";
import { sameActor } from "./identity.mjs";

export const ADMISSION_CONTRACT = "intel.admission-state.v1";
export const ADMISSION_VERSION = 1;

export const STATES = Object.freeze(["quarantine", "candidate", "review", "approved", "rejected", "revoked"]);
export const TERMINAL = Object.freeze(["rejected", "revoked"]);

// command -> { from: [states], to, roles: [actor roles] }
export const TRANSITIONS = Object.freeze({
  promote: Object.freeze({ from: Object.freeze(["quarantine"]), to: "candidate", roles: Object.freeze(["processor"]) }),
  open_review: Object.freeze({ from: Object.freeze(["candidate"]), to: "review", roles: Object.freeze(["reviewer"]) }),
  revise: Object.freeze({ from: Object.freeze(["candidate", "review"]), to: "candidate", roles: Object.freeze(["processor"]) }),
  approve: Object.freeze({ from: Object.freeze(["review"]), to: "approved", roles: Object.freeze(["reviewer"]) }),
  reject: Object.freeze({ from: Object.freeze(["quarantine", "candidate", "review"]), to: "rejected", roles: Object.freeze(["processor", "reviewer"]) }),
  revoke: Object.freeze({ from: Object.freeze(["approved"]), to: "revoked", roles: Object.freeze(["reviewer"]) }),
});
// The processor may reject only out of quarantine (failed validation); after
// that a rejection is a review decision.
export const PROCESSOR_REJECT_FROM = Object.freeze(["quarantine"]);

export const D1_DECISION = Object.freeze({ approved: "admitted", rejected: "rejected", revoked: "revoked" });

// Data classes from docs/intel/architecture.md. Only these may leave quarantine.
export const ADMISSIBLE_CLASSES = Object.freeze(["ci-public", "ci-internal", "knowledge-candidate"]);
export const DATA_CLASSES = Object.freeze(["ci-public", "ci-internal", "knowledge-candidate", "admitted-knowledge", "restricted", "customer-data"]);
// Uses checked against INT-023 before approval (rag implies storage and indexing there).
export const DEFAULT_REQUIRED_USES = Object.freeze(["storage", "indexing", "rag"]);

export const REASONS = Object.freeze([
  "applied",
  "malformed-command",
  "unknown-command",
  "invalid-time",
  "time-went-backwards",
  "invalid-actor",
  "unknown-item",
  "duplicate-subject",
  "invalid-submission",
  "data-class-not-admissible",
  "illegal-transition",
  "terminal-state",
  "role-not-allowed",
  "evidence-required",
  "invalid-evidence",
  "evidence-not-collected",
  "evidence-check-unavailable",
  "evidence-incomplete",
  "rationale-required",
  "rationale-contains-secret",
  "self-approval",
  "reviewer-not-independent",
  "digest-mismatch",
  "digest-unchanged",
  "identity-unresolved",
  "identity-check-unavailable",
  "rights-not-permitted",
  "rights-check-unavailable",
  "reviewer-not-authorized",
]);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const IDENT = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;
const KIND = /^[a-z][a-z0-9-]{0,63}$/;
const SUBJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,199}$/;
const ROLES = ["processor", "reviewer", "collector", "release", "sync"];
const GENESIS = "0".repeat(64);
const ITEM_ID = /^adm_[0-9a-f]{32}$/;
const MAX_TEXT = 2000;

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isTime = (t) => typeof t === "string" && ISO.test(t) && !Number.isNaN(Date.parse(t));
const text = (s) => typeof s === "string" && s.trim().length > 0 && s.length <= MAX_TEXT && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s);
const actorOk = (a) => isObj(a) && ROLES.includes(a.role) && typeof a.id === "string" && IDENT.test(a.id);
// One party under two names (`agent@v1`, `agent:agent`) is still one party.
const sameId = sameActor;

function evidenceOk(list) {
  if (!Array.isArray(list) || list.length === 0) return "evidence-required";
  if (list.length > 256) return "invalid-evidence";
  const seen = new Set();
  for (const e of list) {
    if (!isObj(e) || typeof e.kind !== "string" || !KIND.test(e.kind) || typeof e.digest !== "string" || !DIGEST.test(e.digest)) return "invalid-evidence";
    if (Object.keys(e).some((k) => k !== "kind" && k !== "digest")) return "invalid-evidence";
    if (seen.has(e.digest)) return "invalid-evidence";
    seen.add(e.digest);
  }
  return null;
}
const normEvidence = (list) => list.map((e) => ({ kind: e.kind, digest: e.digest })).sort((a, b) => (a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0));

/**
 * Validate a submission. Shape (coordinated with INT-039, #1183):
 *   { contract: "intel.admission-state.v1",
 *     subject: { kind, id, digest: "sha256:<hex>", data_class },
 *     initial_state: "quarantine",
 *     submitter: { role, id },                // who supplied the artifact
 *     evidence: [{ kind, digest }],           // may be empty while in quarantine
 *     reviewer_must_not_be: [id, ...] }       // extra exclusions, optional
 * Returns null or a reason code.
 */
export function validateSubmission(s) {
  if (!isObj(s)) return "invalid-submission";
  const allowed = ["contract", "subject", "initial_state", "submitter", "evidence", "reviewer_must_not_be"];
  if (Object.keys(s).some((k) => !allowed.includes(k))) return "invalid-submission";
  if (s.contract !== ADMISSION_CONTRACT || s.initial_state !== "quarantine") return "invalid-submission";
  const sub = s.subject;
  if (!isObj(sub) || Object.keys(sub).some((k) => !["kind", "id", "digest", "data_class"].includes(k))) return "invalid-submission";
  if (typeof sub.kind !== "string" || !KIND.test(sub.kind) || typeof sub.id !== "string" || !SUBJECT_ID.test(sub.id)) return "invalid-submission";
  if (typeof sub.digest !== "string" || !DIGEST.test(sub.digest) || !DATA_CLASSES.includes(sub.data_class)) return "invalid-submission";
  if (!actorOk(s.submitter)) return "invalid-submission";
  if (s.evidence !== undefined && !(Array.isArray(s.evidence) && s.evidence.length === 0) && evidenceOk(s.evidence)) return "invalid-submission";
  if (s.reviewer_must_not_be !== undefined && (!Array.isArray(s.reviewer_must_not_be) || s.reviewer_must_not_be.length > 64 || !s.reviewer_must_not_be.every((x) => typeof x === "string" && IDENT.test(x)))) return "invalid-submission";
  return null;
}

export const itemIdFor = (kind, subjectId) => `adm_${sha256Hex(canonicalJson({ kind, id: subjectId })).slice(0, 32)}`;

export function createAdmission() {
  return { contract: ADMISSION_CONTRACT, version: ADMISSION_VERSION, log: [], items: new Map() };
}

// Everyone the reviewer must not be, for one item.
function excluded(item) {
  const ids = new Set([item.submitter.id, ...item.reviewer_must_not_be, ...item.processors]);
  return [...ids];
}

function entryHash(e) {
  const { hash, ...rest } = e;
  return sha256Hex(canonicalJson(rest));
}

function append(adm, fields) {
  const prev = adm.log.length ? adm.log[adm.log.length - 1].hash : GENESIS;
  const e = { seq: adm.log.length + 1, prev, ...fields };
  e.hash = entryHash(e);
  Object.freeze(e);
  adm.log.push(e);
  return e;
}

function lastTime(adm) {
  for (let i = adm.log.length - 1; i >= 0; i--) if (adm.log[i].outcome === "applied") return adm.log[i].at;
  return null;
}

// Apply an accepted entry to the item map (shared by apply and replay).
function effect(adm, e) {
  if (e.command === "submit") {
    adm.items.set(e.item_id, {
      item_id: e.item_id, subject: e.subject, submitter: e.actor_submitter, state: "quarantine",
      digest: e.subject.digest, evidence: e.evidence, reviewer_must_not_be: e.reviewer_must_not_be,
      processors: [e.actor.id], reviewer: null, decided_by: null, decided_at: null, rationale: null,
      history: [e.seq],
    });
    return;
  }
  const item = adm.items.get(e.item_id);
  item.state = e.to;
  item.history.push(e.seq);
  if (e.actor.role === "processor" && !item.processors.includes(e.actor.id)) item.processors.push(e.actor.id);
  if (e.command === "promote" || e.command === "revise") { item.evidence = e.evidence; item.reviewer = null; }
  if (e.command === "revise") item.digest = e.digest;
  if (e.command === "open_review") item.reviewer = e.actor.id;
  if (e.command === "approve") item.evidence = e.evidence;
  if (["approve", "reject", "revoke"].includes(e.command)) { item.decided_by = e.actor; item.decided_at = e.at; item.rationale = e.rationale; }
}

/**
 * Run one command. Never throws for bad input: a refusal is returned and
 * logged. deps: {
 *   resolveIdentity(subject) -> { status: "resolved" | "pending" | "unknown" }   (INT-022)
 *   rightsPermit(subject, uses, at) -> { permitted: bool }                    (INT-023)
 *   evidenceCollected(evidence) -> { collected: bool }: every cited artifact is on record (INT-019)
 *   authorizeDecision({ command, actor, item, at }) -> { allow, reason }       (INT-026, optional)
 *   requiredUses: [use]                                                         (default storage, indexing, rag)
 * }
 * Returns { ok, reason, entry, item }.
 */
export function apply(adm, cmd, deps = {}) {
  const refuse = (reason, extra = {}) => {
    const entry = append(adm, {
      at: isTime(cmd?.at) ? cmd.at : null,
      command: cmd?.command === "submit" || Object.hasOwn(TRANSITIONS, cmd?.command ?? "") ? cmd.command : null,
      item_id: typeof cmd?.item_id === "string" && ITEM_ID.test(cmd.item_id) ? cmd.item_id : (extra.item_id ?? null),
      actor: actorOk(cmd?.actor) ? { role: cmd.actor.role, id: cmd.actor.id } : null,
      from: extra.from ?? null, to: null, outcome: "refused", reason,
    });
    return { ok: false, reason, entry, item: null };
  };
  if (!isObj(cmd) || typeof cmd.command !== "string") return refuse("malformed-command");
  if (cmd.command !== "submit" && !Object.hasOwn(TRANSITIONS, cmd.command)) return refuse("unknown-command");
  if (!isTime(cmd.at)) return refuse("invalid-time");
  const last = lastTime(adm);
  if (last && Date.parse(cmd.at) < Date.parse(last)) return refuse("time-went-backwards");
  if (!actorOk(cmd.actor)) return refuse("invalid-actor");
  const actor = { role: cmd.actor.role, id: cmd.actor.id };

  if (cmd.command === "submit") {
    if (actor.role !== "processor") return refuse("role-not-allowed");
    const bad = validateSubmission(cmd.submission);
    if (bad) return refuse(bad);
    const s = cmd.submission;
    const item_id = itemIdFor(s.subject.kind, s.subject.id);
    if (adm.items.has(item_id)) return refuse("duplicate-subject", { item_id });
    const entry = append(adm, {
      at: cmd.at, command: "submit", item_id, actor, from: null, to: "quarantine", outcome: "applied", reason: "applied",
      subject: { kind: s.subject.kind, id: s.subject.id, digest: s.subject.digest, data_class: s.subject.data_class },
      actor_submitter: { role: s.submitter.role, id: s.submitter.id },
      evidence: s.evidence && s.evidence.length ? normEvidence(s.evidence) : [],
      reviewer_must_not_be: [...new Set(s.reviewer_must_not_be || [])].sort(),
    });
    effect(adm, entry);
    return { ok: true, reason: "applied", entry, item: snapshotItem(adm.items.get(item_id)) };
  }

  const item = typeof cmd.item_id === "string" ? adm.items.get(cmd.item_id) : undefined;
  if (!item) return refuse("unknown-item");
  const t = TRANSITIONS[cmd.command];
  const from = item.state;
  if (TERMINAL.includes(from)) return refuse("terminal-state", { from });
  if (!t.from.includes(from)) return refuse("illegal-transition", { from });
  if (!t.roles.includes(actor.role)) return refuse("role-not-allowed", { from });
  if (cmd.command === "reject" && actor.role === "processor" && !PROCESSOR_REJECT_FROM.includes(from)) return refuse("role-not-allowed", { from });

  // Independence of every reviewer action on the item.
  if (actor.role === "reviewer") {
    if (sameId(actor.id, item.submitter.id)) return refuse("self-approval", { from });
    if (excluded(item).some((x) => sameId(x, actor.id))) return refuse("reviewer-not-independent", { from });
  }

  const fields = { at: cmd.at, command: cmd.command, item_id: item.item_id, actor, from, to: t.to, outcome: "applied", reason: "applied" };

  if (cmd.command === "promote" || cmd.command === "revise" || cmd.command === "approve") {
    const ev = evidenceOk(cmd.evidence);
    if (ev) return refuse(ev, { from });
    // A digest is only a claim until the artifact it names is on record.
    if (typeof deps.evidenceCollected !== "function") return refuse("evidence-check-unavailable", { from });
    if (safeCall(() => deps.evidenceCollected(normEvidence(cmd.evidence)))?.collected !== true) return refuse("evidence-not-collected", { from });
    fields.evidence = normEvidence(cmd.evidence);
    fields.gates = { evidence: "collected" };
  }
  if (["approve", "reject", "revoke"].includes(cmd.command)) {
    if (!text(cmd.rationale)) return refuse("rationale-required", { from });
    if (containsSecretMaterial(cmd.rationale)) return refuse("rationale-contains-secret", { from });
    fields.rationale = cmd.rationale;
  }

  if (cmd.command === "promote") {
    if (!ADMISSIBLE_CLASSES.includes(item.subject.data_class)) return refuse("data-class-not-admissible", { from });
    if (typeof deps.resolveIdentity !== "function") return refuse("identity-check-unavailable", { from });
    const r = safeCall(() => deps.resolveIdentity(item.subject));
    if (!r || r.status !== "resolved") return refuse("identity-unresolved", { from });
    if (retiredElsewhere(adm, item, deps)) return refuse("duplicate-subject", { from });
    fields.gates = { ...fields.gates, identity: "resolved" };
  }
  if (cmd.command === "revise") {
    if (typeof cmd.digest !== "string" || !DIGEST.test(cmd.digest)) return refuse("malformed-command", { from });
    if (cmd.digest === item.digest) return refuse("digest-unchanged", { from });
    fields.digest = cmd.digest;
  }
  if (cmd.command === "approve") {
    if (cmd.digest !== item.digest) return refuse("digest-mismatch", { from });
    if (dropsEvidence(cmd.evidence, item)) return refuse("evidence-incomplete", { from });
    fields.digest = item.digest;
    if (retiredElsewhere(adm, item, deps)) return refuse("duplicate-subject", { from });
    if (typeof deps.rightsPermit !== "function") return refuse("rights-check-unavailable", { from });
    const uses = Array.isArray(deps.requiredUses) && deps.requiredUses.length ? [...deps.requiredUses] : [...DEFAULT_REQUIRED_USES];
    const r = safeCall(() => deps.rightsPermit(item.subject, uses, cmd.at));
    if (!r || r.permitted !== true) return refuse("rights-not-permitted", { from });
    fields.gates = { ...fields.gates, rights: "permitted", uses };
  }
  if (actor.role === "reviewer" && typeof deps.authorizeDecision === "function") {
    const r = safeCall(() => deps.authorizeDecision({ command: cmd.command, actor, item: snapshotItem(item), at: cmd.at, digest: cmd.digest ?? item.digest }));
    if (!r || r.allow !== true) return refuse("reviewer-not-authorized", { from });
    fields.gates = { ...(fields.gates || {}), reviewer: r.reason || "allowed" };
  }

  const entry = append(adm, fields);
  effect(adm, entry);
  return { ok: true, reason: "applied", entry, item: snapshotItem(item) };
}

/** An approval may add evidence, but not pass over what the item was proposed with. */
const dropsEvidence = (cited, item) => item.evidence.some((e) => !cited.some((c) => c.kind === e.kind && c.digest === e.digest));

/** Is another item for this subject, under another kind or a merged identity, rejected or revoked? */
function retiredElsewhere(adm, item, deps) {
  const canonical = (s) => (typeof deps.resolveIdentity === "function" ? safeCall(() => deps.resolveIdentity(s))?.canonical_id ?? null : null);
  const mine = canonical(item.subject);
  return [...adm.items.values()].some((x) => x !== item && TERMINAL.includes(x.state) && (x.subject.id === item.subject.id || (mine !== null && canonical(x.subject) === mine)));
}

function safeCall(fn) {
  try { const r = fn(); return isObj(r) ? r : null; } catch { return null; }
}

export function snapshotItem(item) {
  return item ? JSON.parse(JSON.stringify(item)) : null;
}

export const getItem = (adm, itemId) => snapshotItem(adm.items.get(itemId));
export const itemsIn = (adm, state) => [...adm.items.values()].filter((i) => i.state === state).map(snapshotItem).sort((a, b) => a.item_id.localeCompare(b.item_id));

/** The audit trail of one item, in order (applied and refused entries). */
export const auditTrail = (adm, itemId) => adm.log.filter((e) => e.item_id === itemId).map((e) => ({ ...e }));

/**
 * The admission record consumers read (rejected-solution, repair-replay,
 * INT-027 releases). Only an approved item gives state "admitted".
 */
export function admissionRecord(adm, itemId) {
  const item = adm.items.get(itemId);
  if (!item) return null;
  const head = item.history[item.history.length - 1];
  return {
    contract: ADMISSION_CONTRACT,
    item_id: item.item_id,
    id: item.subject.id,
    kind: item.subject.kind,
    digest: item.digest,
    data_class: item.subject.data_class,
    state: item.state === "approved" ? "admitted" : item.state,
    submitter: item.submitter.id,
    reviewer: item.decided_by && item.decided_by.role === "reviewer" ? item.decided_by.id : null,
    decided_at: item.decided_at,
    evidence: item.evidence.map((e) => ({ ...e })),
    audit_seq: head,
    audit_hash: adm.log[head - 1].hash,
  };
}

/** What an applied entry must record for its command, or the first thing it lacks. The rules of apply(). */
function entryGap(e, item) {
  if (["promote", "revise", "approve"].includes(e.command)) {
    const ev = evidenceOk(e.evidence);
    if (ev) return ev;
    if (e.gates?.evidence !== "collected") return "evidence-not-collected";
  }
  if (["approve", "reject", "revoke"].includes(e.command) && !text(e.rationale)) return "rationale-required";
  if (e.command === "promote") {
    if (!ADMISSIBLE_CLASSES.includes(item.subject.data_class)) return "data-class-not-admissible";
    if (e.gates?.identity !== "resolved") return "identity-unresolved";
  }
  if (e.command === "revise") {
    if (typeof e.digest !== "string" || !DIGEST.test(e.digest)) return "malformed-command";
    if (e.digest === item.digest) return "digest-unchanged";
  }
  if (e.command === "approve") {
    if (e.digest !== item.digest) return "digest-mismatch";
    if (dropsEvidence(e.evidence, item)) return "evidence-incomplete";
    if (e.gates?.rights !== "permitted" || !Array.isArray(e.gates.uses) || !e.gates.uses.length) return "rights-not-permitted";
  }
  return null;
}

/**
 * Check a log on its own: chain, sequence, time order, and that every applied
 * entry is a legal transition by an allowed, independent actor and records the
 * evidence, rationale and gate answers apply() asks for. A cut-off end cannot
 * be seen here: compare with a head recorded elsewhere. Returns
 * { ok, problems: [{ seq, problem }] }.
 */
export function verifyAudit(log) {
  const problems = [];
  if (!Array.isArray(log)) return { ok: false, problems: [{ seq: null, problem: "not-a-log" }] };
  const shadow = createAdmission();
  let prev = GENESIS;
  let last = null;
  log.forEach((e, i) => {
    const p = (problem) => problems.push({ seq: e?.seq ?? i + 1, problem });
    if (!isObj(e)) { p("not-an-entry"); return; }
    if (e.seq !== i + 1) p("sequence-gap");
    if (e.prev !== prev) p("chain-broken");
    if (entryHash(e) !== e.hash) p("hash-mismatch");
    prev = e.hash;
    if (e.outcome === "refused") { if (e.to !== null) p("refused-entry-changes-state"); return; }
    if (e.outcome !== "applied") { p("unknown-outcome"); return; }
    if (!isTime(e.at) || (last && Date.parse(e.at) < Date.parse(last))) p("time-order");
    last = e.at;
    if (e.command === "submit") {
      if (shadow.items.has(e.item_id) || e.actor?.role !== "processor" || e.to !== "quarantine" || !actorOk(e.actor)
        || validateSubmission({ contract: ADMISSION_CONTRACT, subject: e.subject, initial_state: "quarantine", submitter: e.actor_submitter, evidence: e.evidence, reviewer_must_not_be: e.reviewer_must_not_be })
        || e.item_id !== itemIdFor(e.subject.kind, e.subject.id)) { p("illegal-submit"); return; }
      effect(shadow, e);
      return;
    }
    const t = TRANSITIONS[e.command];
    const item = shadow.items.get(e.item_id);
    if (!t || !item) { p("unknown-item-or-command"); return; }
    if (item.state !== e.from || !t.from.includes(e.from) || e.to !== t.to) { p("illegal-transition"); return; }
    if (!actorOk(e.actor) || !t.roles.includes(e.actor.role) || (e.command === "reject" && e.actor.role === "processor" && !PROCESSOR_REJECT_FROM.includes(e.from))) { p("role-not-allowed"); return; }
    if (e.actor.role === "reviewer" && excluded(item).some((x) => sameId(x, e.actor.id))) { p("reviewer-not-independent"); return; }
    const gap = entryGap(e, item);
    if (gap) { p(gap); return; }
    effect(shadow, e);
  });
  return { ok: problems.length === 0, problems };
}

/** Rebuild state from a log. Throws if the log does not verify. */
export function replay(log) {
  const v = verifyAudit(log);
  if (!v.ok) throw new Error(`admission log does not verify: ${v.problems.map((x) => `${x.seq}:${x.problem}`).join(", ")}`);
  const adm = createAdmission();
  for (const e of log) {
    adm.log.push(Object.freeze({ ...e }));
    if (e.outcome === "applied") effect(adm, e);
  }
  return adm;
}

/** Deterministic snapshot of all items, for comparing a replay with the original. */
export function snapshot(adm) {
  return canonicalJson([...adm.items.values()].map(snapshotItem).sort((a, b) => a.item_id.localeCompare(b.item_id)));
}

/** D1 rows (INT-019 ei_admission_decisions) for an item's decisions, in order. */
export function d1DecisionRows(adm, itemId) {
  let seq = 0;
  return adm.log
    .filter((e) => e.item_id === itemId && e.outcome === "applied" && ["approve", "reject", "revoke"].includes(e.command) && e.actor.role === "reviewer")
    .map((e) => ({ seq: ++seq, decision: D1_DECISION[e.to], reviewer_role: "reviewer", reviewer_id: e.actor.id, reason: e.rationale, decided_at: Date.parse(e.at) }));
}
