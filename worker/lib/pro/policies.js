// worker/lib/pro/policies.js
// ----------------------------------------------------------------------------
// Investment policies and limit exceptions of a client book (#827), over
// migrations/0085_pro_policies.sql. The limit test itself is
// worker/lib/risk/mandate.js; this file only decides who may record what.
// Contract: docs/data-contracts/risk-mandate.md. Routes: worker/handlers/client-policies.js.
//
//   proposeRevision(db, { book_id, actor, policy, now })             a new version; nothing changes yet
//   previewRevision(db, { book_id, policy_id, version, actor, positions, at, now })   the dry run
//   acceptRevision(db, { ...the same, dry_run_digest })              a reviewer puts it in force
//   policyInForce(db, { book_id, policy_id, actor, now })          the version that applies now, and the next to start
//   listPolicies(db, { book_id, actor, now })                        in force, next to start, and still open to a decision
//   listExceptions(db, { book_id, actor, now })                      every request with its trace
//   requestException(db, { exception_id, book_id, policy_id, group_key, actor, assigned_to, expires_at, reason, evidence_ids, positions, at, now })
//   decideException(db, { exception_id, to, actor, reason, expected_version, now })
//   reviewPolicy(db, { book_id, policy_id, actor, positions, at, known_at?, now })   decisions with their exceptions
//
// Positions are passed in and never stored; their digest is. A person never
// accepts a revision or approves an exception of their own.
// ----------------------------------------------------------------------------

import { digestOf } from "../../../assets/js/pro/canon.js";
import { validatePolicy, evaluatePolicy, dryRun, withExceptions } from "../risk/mandate.js";
import { authorizeBook } from "./books.js";
import { instant, stillValid } from "./instant.js";

/** The only role in a book that reviews. A stored policy must ask for it: no other review could ever be recorded. */
export const REVIEW_ROLE = "reviewer";
const TEXT_MAX = 500, KEY_MAX = 128, EVIDENCE_MAX = 50;

const no = (status, reason, more = {}) => ({ ok: false, status, reason, ...more });
const text = (x, max) => (typeof x === "string" && x.trim() && x.length <= max ? x.trim() : null);
const frozen = (list) => Array.isArray(list) && list.length > 0 && list.every((p) => p && typeof p === "object" && text(p.position_id, KEY_MAX));
const conflict = (e) => /UNIQUE constraint|policy_revision_is_fixed|policy_exception_is_fixed/.test(String(e?.message));

/** Only the typed fields are kept, so nothing else a caller sends is stored. */
function typed(p, version) {
  return { id: p.id, version, effective_from: instant(p.effective_from), effective_to: p.effective_to == null ? null : instant(p.effective_to), owner: p.owner,
    scope: { group_by: p.scope.group_by }, denominator: p.denominator, threshold: { percent: String(p.threshold.percent), op: p.threshold.op },
    severity: p.severity, override_expiry_days: p.override_expiry_days, required_review: p.required_review };
}
const read = (r) => ({ policy: JSON.parse(r.policy_json), version: r.version, based_on: r.based_on, policy_digest: r.policy_digest, proposed_by: r.proposed_by, proposed_at: r.proposed_at,
  accepted_by: r.accepted_by, accepted_at: r.accepted_at, positions_digest: r.positions_digest, dry_run_digest: r.dry_run_digest });

/** The accepted versions, oldest first. The last one is what the next proposal is based on, whether or not it has started. */
async function accepted(db, book_id, policy_id) {
  return (await db.prepare("SELECT * FROM pro_policy_revisions WHERE book_id = ? AND policy_id = ? AND accepted_at IS NOT NULL ORDER BY version").bind(book_id, policy_id).all()).results.map(read);
}
/** The newest accepted version that has started at `at`. It replaces every older one from its start, also when it has since ended. */
export const startedAt = (list, at) => list.filter((r) => Date.parse(r.policy.effective_from) <= Date.parse(at)).at(-1) ?? null;
/** The version whose limit applies at `at`, or null. An ended version does not bring an older one back. */
export function inForceAt(list, at) {
  const r = startedAt(list, at);
  return r && (r.policy.effective_to == null || Date.parse(r.policy.effective_to) > Date.parse(at)) ? r : null;
}
/** The accepted version that starts next after `at`, or null. One that a newer version replaces before or as it starts never applies. */
export function nextAfter(list, at) {
  const from = (r) => Date.parse(r.policy.effective_from), t = Date.parse(at);
  const later = list.filter((r) => from(r) > t && !list.some((n) => n.version > r.version && from(n) <= from(r)));
  const r = later.sort((a, b) => from(a) - from(b))[0];
  return r ? { version: r.version, effective_from: r.policy.effective_from } : null;
}
const none = (list, at) => no(404, "no_policy_in_force", { next: nextAfter(list, at) });
/** A member who can work on the book now: a client viewer or an ended mandate does not count. */
async function works(db, user_id, book_id, now) {
  return typeof user_id === "string" && (await authorizeBook(db, { user_id, book_id, action: "read", now })).ok;
}

export async function proposeRevision(db, { book_id, actor, policy, now }) {
  const at = instant(now);
  if (!at) return no(400, "invalid_clock");
  const auth = await authorizeBook(db, { user_id: actor, book_id, action: "edit", now: at });
  if (!auth.ok) return auth;
  const v = validatePolicy({ ...policy, version: 1 });
  if (!v.ok) return no(400, "invalid_policy", { errors: v.errors });
  if (!text(policy.id, KEY_MAX)) return no(400, "invalid_policy", { errors: ["id_invalid"] });
  if (policy.required_review !== REVIEW_ROLE) return no(400, "required_review_is_not_a_book_role", { allowed: [REVIEW_ROLE] });
  if (!(await works(db, policy.owner, book_id, at))) return no(400, "policy_owner_has_no_access");
  const last = await db.prepare("SELECT MAX(version) AS v FROM pro_policy_revisions WHERE book_id = ? AND policy_id = ?").bind(book_id, policy.id).first();
  const version = (last?.v || 0) + 1, based_on = (await accepted(db, book_id, policy.id)).at(-1)?.version ?? 0;
  const stored = typed(policy, version), policy_digest = digestOf(stored);
  try {
    await db.prepare("INSERT INTO pro_policy_revisions (book_id, policy_id, version, based_on, policy_json, policy_digest, proposed_by, proposed_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(book_id, policy.id, version, based_on, JSON.stringify(stored), policy_digest, actor, at).run();
  } catch (e) { if (conflict(e)) return no(409, "revision_conflict"); throw e; }
  return { ok: true, policy_id: policy.id, version, based_on, policy_digest, accepted: false };
}

/**
 * The dry run of a proposed revision against the version it would replace, on
 * one frozen portfolio. A revision that starts after the portfolio's date is
 * tested as of its start (`tested_as_of`): before that it has no limit to show,
 * and every breach would seem to disappear.
 */
async function compare(db, { book_id, policy_id, version, positions, at }) {
  const row = await db.prepare("SELECT * FROM pro_policy_revisions WHERE book_id = ? AND policy_id = ? AND version = ?").bind(book_id, policy_id, version ?? null).first();
  if (!row) return no(404, "not_found");
  if (!frozen(positions)) return no(400, "positions_required");
  if (!instant(at)) return no(400, "invalid_cutoff");
  const revision = read(row), list = await accepted(db, book_id, policy_id), last = list.at(-1)?.version ?? 0;
  if (revision.accepted_at) return no(409, "already_accepted");
  if (last !== revision.based_on) return no(409, "policy_in_force_changed", { in_force: last || null });
  const cutoff = instant(at), from = revision.policy.effective_from, tested_as_of = Date.parse(from) > Date.parse(cutoff) ? from : cutoff;
  const replaced = startedAt(list, tested_as_of);
  const comparison = replaced ? dryRun(replaced.policy, revision.policy, positions, { at: tested_as_of })
    : { current: null, proposed: evaluatePolicy(revision.policy, positions, { at: tested_as_of }), changes: [], accepted: false };
  const positions_digest = digestOf(positions);
  return { ok: true, revision, comparison, tested_as_of, positions_digest, dry_run_digest: digestOf({ policy_digest: revision.policy_digest, based_on: revision.based_on, positions_digest, at: instant(at), comparison }) };
}

export async function previewRevision(db, { book_id, policy_id, version, actor, positions, at, now }) {
  const auth = await authorizeBook(db, { user_id: actor, book_id, action: "read", now });
  return auth.ok ? compare(db, { book_id, policy_id, version, positions, at }) : auth;
}

/** Puts a revision in force. The reviewer names the dry run they saw; a different portfolio or policy gives a different digest. */
export async function acceptRevision(db, { book_id, policy_id, version, actor, positions, at, dry_run_digest, now }) {
  const time = instant(now);
  if (!time) return no(400, "invalid_clock");
  const auth = await authorizeBook(db, { user_id: actor, book_id, action: "review", now: time });
  if (!auth.ok) return auth;
  const c = await compare(db, { book_id, policy_id, version, positions, at });
  if (!c.ok) return c;
  if (c.revision.proposed_by === actor) return no(403, "self_approval");
  // Checked when it was proposed too, but access can end while a proposal waits.
  if (!(await works(db, c.revision.policy.owner, book_id, time))) return no(409, "policy_owner_has_no_access");
  if (c.dry_run_digest !== dry_run_digest) return no(409, "dry_run_changed", { dry_run_digest: c.dry_run_digest });
  let r;
  try {
    r = await db.prepare(`UPDATE pro_policy_revisions SET accepted_by = ?, accepted_at = ?, positions_digest = ?, dry_run_digest = ?
       WHERE book_id = ? AND policy_id = ? AND version = ? AND accepted_at IS NULL`).bind(actor, time, c.positions_digest, c.dry_run_digest, book_id, policy_id, version).run();
  } catch (e) { if (conflict(e)) return no(409, "policy_in_force_changed"); throw e; }
  return r.meta.changes === 1 ? { ok: true, policy_id, version, accepted: true, dry_run_digest: c.dry_run_digest } : no(409, "already_accepted");
}

export async function policyInForce(db, { book_id, policy_id, actor, now }) {
  const auth = await authorizeBook(db, { user_id: actor, book_id, action: "read", now });
  if (!auth.ok) return auth;
  const time = instant(now), list = await accepted(db, book_id, policy_id), c = inForceAt(list, time);
  return c ? { ok: true, ...c, next: nextAfter(list, time) } : none(list, time);
}

export async function requestException(db, { exception_id, book_id, policy_id, group_key, actor, assigned_to, expires_at, reason, evidence_ids = [], positions, at, now }) {
  const time = instant(now), expiry = instant(expires_at), why = text(reason, TEXT_MAX), key = text(group_key, KEY_MAX);
  if (!time) return no(400, "invalid_clock");
  const auth = await authorizeBook(db, { user_id: actor, book_id, action: "edit", now: time });
  if (!auth.ok) return auth;
  if (!text(exception_id, KEY_MAX) || !key) return no(400, "invalid_id");
  if (!why) return no(400, "reason_required");
  if (!expiry || !stillValid(expiry, time)) return no(400, "invalid_expiry");
  if (!Array.isArray(evidence_ids) || evidence_ids.length > EVIDENCE_MAX || !evidence_ids.every((e) => text(e, KEY_MAX))) return no(400, "invalid_evidence");
  if (!(await works(db, assigned_to, book_id, time))) return no(400, "assignee_has_no_access");
  if (!frozen(positions)) return no(400, "positions_required");
  const list = await accepted(db, book_id, policy_id), inForce = inForceAt(list, time);
  if (!inForce) return none(list, time);
  if (Date.parse(expiry) - Date.parse(time) > inForce.policy.override_expiry_days * 864e5) return no(400, "expiry_beyond_policy_limit", { days: inForce.policy.override_expiry_days });
  const tested = evaluatePolicy(inForce.policy, positions, { at }), decision = tested.decisions.find((d) => d.key === key);
  // A portfolio from before today's limit started cannot show a breach of it.
  if (tested.state === "not_effective") return no(409, "portfolio_outside_policy_dates", { policy_version: inForce.version });
  if (decision?.state !== "breach") return no(409, "no_breach", { state: decision?.state ?? null });
  try {
    await db.batch([
      db.prepare(`INSERT INTO pro_policy_exceptions (exception_id, book_id, policy_id, policy_version, group_key, state, row_version, requested_by, assigned_to, expires_at, positions_digest, evidence_json, created_at, updated_at)
        VALUES (?,?,?,?,?,'proposed',1,?,?,?,?,?,?,?)`).bind(exception_id, book_id, policy_id, inForce.version, key, actor, assigned_to, expiry, digestOf(positions), JSON.stringify([...new Set(evidence_ids)].sort()), time, time),
      db.prepare("INSERT INTO pro_policy_exception_events (exception_id, row_version, action, actor_user_id, role, reason, at) VALUES (?,1,'proposed',?,?,?,?)").bind(exception_id, actor, auth.role, why, time),
    ]);
  } catch (e) { if (conflict(e)) return no(409, "exception_exists"); throw e; }
  return { ok: true, exception_id, policy_version: inForce.version, state: "proposed", version: 1 };
}

/** Approve or reject (a reviewer who did not ask for it), or withdraw. One winner per version. */
export async function decideException(db, { exception_id, to, actor, reason, expected_version, now }) {
  const time = instant(now), why = text(reason, TEXT_MAX);
  if (!time) return no(400, "invalid_clock");
  if (!["approved", "rejected", "withdrawn"].includes(to)) return no(400, "invalid_state");
  const ex = await db.prepare("SELECT * FROM pro_policy_exceptions WHERE exception_id = ?").bind(exception_id ?? null).first();
  if (!ex) return no(404, "not_found");
  const access = await authorizeBook(db, { user_id: actor, book_id: ex.book_id, action: "read", now: time });
  if (!access.ok) return access;
  const allowed = to === "withdrawn" ? ["owner", "analyst", ...(ex.state === "approved" ? [REVIEW_ROLE] : [])] : [REVIEW_ROLE];
  if (!allowed.includes(access.role)) return no(403, "role_not_permitted");
  if (!why) return no(400, "reason_required");
  if (!(ex.state === "proposed" || (ex.state === "approved" && to === "withdrawn"))) return no(409, "transition_not_allowed", { from: ex.state, to });
  if (to !== "withdrawn" && ex.requested_by === actor) return no(403, "self_approval");
  if (to === "approved") {
    if (!stillValid(ex.expires_at, time)) return no(409, "exception_expired");
    if (inForceAt(await accepted(db, ex.book_id, ex.policy_id), time)?.version !== ex.policy_version) return no(409, "policy_in_force_changed");
    if (!(await works(db, ex.assigned_to, ex.book_id, time))) return no(409, "assignee_has_no_access");
  }
  const v = expected_version ?? ex.row_version;
  const res = await db.batch([
    db.prepare("UPDATE pro_policy_exceptions SET state = ?, row_version = row_version + 1, updated_at = ? WHERE exception_id = ? AND row_version = ? AND state = ?").bind(to, time, exception_id, v, ex.state),
    db.prepare("INSERT INTO pro_policy_exception_events (exception_id, row_version, action, actor_user_id, role, reason, at) SELECT ?,?,?,?,?,?,? WHERE changes() = 1")
      .bind(exception_id, v + 1, to, actor, access.role, why, time),
  ]);
  return res[0].meta.changes === 1 ? { ok: true, exception_id, state: to, version: v + 1 } : no(409, "stale_version");
}

/** Each policy of the book: what is in force now, what starts next, and the proposals a reviewer could still accept. */
export async function listPolicies(db, { book_id, actor, now }) {
  const time = instant(now);
  if (!time) return no(400, "invalid_clock");
  const auth = await authorizeBook(db, { user_id: actor, book_id, action: "read", now: time });
  if (!auth.ok) return auth;
  const all = (await db.prepare("SELECT * FROM pro_policy_revisions WHERE book_id = ? ORDER BY policy_id, version").bind(book_id).all()).results.map((r) => ({ policy_id: r.policy_id, ...read(r) }));
  return { ok: true, policies: [...new Set(all.map((r) => r.policy_id))].map((policy_id) => {
    const mine = all.filter((r) => r.policy_id === policy_id), done = mine.filter((r) => r.accepted_at);
    return { policy_id, in_force: inForceAt(done, time), next: nextAfter(done, time), proposed: mine.filter((r) => !r.accepted_at && r.based_on === (done.at(-1)?.version ?? 0)) };
  }) };
}

/** The book's exception requests, newest first. `expired` is worked out now; the stored state is not changed by time. */
export async function listExceptions(db, { book_id, actor, now }) {
  const time = instant(now);
  if (!time) return no(400, "invalid_clock");
  const auth = await authorizeBook(db, { user_id: actor, book_id, action: "read", now: time });
  if (!auth.ok) return auth;
  const rows = (await db.prepare("SELECT * FROM pro_policy_exceptions WHERE book_id = ? ORDER BY created_at DESC, exception_id").bind(book_id).all()).results;
  const events = (await db.prepare(`SELECT v.* FROM pro_policy_exception_events v JOIN pro_policy_exceptions e ON e.exception_id = v.exception_id
    WHERE e.book_id = ? ORDER BY v.exception_id, v.row_version`).bind(book_id).all()).results;
  return { ok: true, exceptions: rows.map((r) => ({ exception_id: r.exception_id, policy_id: r.policy_id, policy_version: r.policy_version, group_key: r.group_key, state: r.state, version: r.row_version,
    requested_by: r.requested_by, assigned_to: r.assigned_to, expires_at: r.expires_at, expired: !stillValid(r.expires_at, time), evidence_ids: JSON.parse(r.evidence_json), trace: trace(events, r.exception_id) })) };
}
const trace = (events, exception_id) => events.filter((e) => e.exception_id === exception_id).map((e) => ({ at: e.at, by: e.actor_user_id, role: e.role, action: e.action, reason: e.reason }));

/**
 * Exceptions of one policy version as they stood at `known`, in the shape
 * withExceptions() reads. The state is the last entry of the trace by then, so
 * a later decision never changes an earlier answer. One not requested yet, or
 * withdrawn by then, is left out: it is history, not a pending or refused excuse.
 */
async function exceptionsOf(db, book_id, policy_id, version, known) {
  const rows = (await db.prepare("SELECT * FROM pro_policy_exceptions WHERE book_id = ? AND policy_id = ? AND policy_version = ? ORDER BY exception_id").bind(book_id, policy_id, version).all()).results;
  const events = (await db.prepare(`SELECT v.* FROM pro_policy_exception_events v JOIN pro_policy_exceptions e ON e.exception_id = v.exception_id
    WHERE e.book_id = ? AND e.policy_id = ? AND e.policy_version = ? ORDER BY v.exception_id, v.row_version`).bind(book_id, policy_id, version).all()).results;
  const by = events.filter((e) => Date.parse(e.at) <= Date.parse(known));
  return rows.map((r) => ({ id: r.exception_id, key: r.group_key, policy_id, policy_version: version, assigned_to: r.assigned_to, state: by.findLast((e) => e.exception_id === r.exception_id)?.action,
    expires_at: r.expires_at, evidence_ids: JSON.parse(r.evidence_json), trace: trace(by, r.exception_id) })).filter((e) => e.state && e.state !== "withdrawn");
}

/**
 * A frozen portfolio tested by the version that applied on the portfolio's own
 * date `at`, with the exceptions of that version as they stand at `now`. A
 * breach stays a breach. `known_at` asks what this review said on an earlier
 * day: only versions accepted and decisions made by then count.
 */
export async function reviewPolicy(db, { book_id, policy_id, actor, positions, at, known_at = null, now }) {
  const time = instant(now);
  if (!time) return no(400, "invalid_clock");
  const auth = await authorizeBook(db, { user_id: actor, book_id, action: "read", now: time });
  if (!auth.ok) return auth;
  if (!frozen(positions)) return no(400, "positions_required");
  if (!instant(at)) return no(400, "invalid_cutoff");
  const known = known_at === null ? time : instant(known_at);
  if (!known || Date.parse(known) > Date.parse(time) || Date.parse(known) < Date.parse(at)) return no(400, "invalid_known_at");
  const list = (await accepted(db, book_id, policy_id)).filter((r) => Date.parse(r.accepted_at) <= Date.parse(known)), p = inForceAt(list, at);
  if (!p) return none(list, at);
  const evaluation = evaluatePolicy(p.policy, positions, { at });
  // A limit accepted after the portfolio's date was not the limit people had then: the answer says so.
  return { ok: true, known_at: known, policy_digest: p.policy_digest, accepted_at: p.accepted_at, accepted_after_cutoff: Date.parse(p.accepted_at) > Date.parse(at), positions_digest: digestOf(positions), ...withExceptions(evaluation, await exceptionsOf(db, book_id, policy_id, p.version, known), { now: known }) };
}
