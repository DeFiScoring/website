// Reviewer incidents (#232): grouping, attribution, evidence diff, disposition.
//
// The #225 synthetic incident set: model-only, input-only, mixed, coverage
// loss, duplicate pair, pre-lineage snapshot; sessions for reviewer, ordinary
// user, revoked and expired. The model below is invented for the test.
import {
  STATUS, DISPOSITION_CODES, groupIncidents, attribute, evidenceDiff, applyAction,
  ASSIGN_POLICIES, DEFAULT_ASSIGN_POLICY,
} from "../worker/lib/incidents.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throws = (fn) => { try { fn(); return false; } catch (e) { return e instanceof TypeError; } };

/* ---------- invented linear model: missing inputs contribute nothing ---------- */
const WEIGHTS = { m1: { a: 5, b: 3, c: 2 }, m2: { a: 6, b: 3, c: 2 }, m3: { a: 5.25, b: 3.1, c: 2 } };
const DIM = { a: "liquidity", b: "oracle", c: "custody" };
function evaluate(model, inputs) {
  const w = WEIGHTS[model];
  if (!w) throw new Error(`unknown model ${model}`);
  const dimensions = {};
  let rating = 300;
  for (const k of Object.keys(w)) { const v = (inputs[k] ?? 0) * w[k]; dimensions[DIM[k]] = v; rating += v; }
  return { rating, dimensions };
}
const obs = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === null ? { value: null, status: "unavailable" } : { value: v, status: "observed" }]));
function snap(id, model, inputs) {
  const lineage = { inputs: obs(inputs) };
  const usable = Object.fromEntries(Object.entries(inputs).filter(([, v]) => v !== null));
  const { rating, dimensions } = evaluate(model, usable);
  return { snapshot_id: id, model_version: model, rating, dimensions, lineage };
}
const BEFORE = snap("snap_0", "m1", { a: 50, b: 40, c: 30 });   // 730

/* ---------- attribution ---------- */
{
  const r = attribute(BEFORE, snap("snap_1", "m2", { a: 50, b: 40, c: 30 }), evaluate);
  check("model-only: the whole delta (+50) is model change, zero input and coverage change",
    r.status === "complete" && r.total_delta === 50 && r.model_delta === 50 && r.input_delta === 0 && r.coverage_delta === 0, r);
  check("model-only: by dimension, liquidity carries the model change",
    eq(r.by_dimension.find((d) => d.dimension === "liquidity"),
      { dimension: "liquidity", status: "complete", total_delta: 50, model_delta: 50, coverage_delta: 0, input_delta: 0 }), r.by_dimension);
}
{
  const r = attribute(BEFORE, snap("snap_2", "m1", { a: 45, b: 40, c: 30 }), evaluate);
  check("input-only: the whole delta (−25) is input change, zero model change",
    r.status === "complete" && r.total_delta === -25 && r.input_delta === -25 && r.model_delta === 0 && r.coverage_delta === 0, r);
}
{
  const r = attribute(BEFORE, snap("snap_3", "m2", { a: 45, b: 40, c: null }), evaluate);
  check("mixed: model +50, coverage −60 (custody input lost), input −30; components sum to the total −40",
    r.total_delta === -40 && r.model_delta === 50 && r.coverage_delta === -60 && r.input_delta === -30 &&
    r.model_delta + r.coverage_delta + r.input_delta === r.total_delta, r);
  check("mixed: the lost input is named", eq(r.coverage_changes, { lost: ["c"], gained: [] }), r.coverage_changes);
  check("mixed: every dimension's components sum to its total",
    r.by_dimension.every((d) => d.model_delta + d.coverage_delta + d.input_delta === d.total_delta), r.by_dimension);
  check("the method is stated", r.method.startsWith("sequential"));
}
{
  // Fractional weights: components are computed at the stated precision and still sum exactly.
  const r = attribute(snap("s_a", "m1", { a: 51, b: 41, c: 31 }), snap("s_b", "m3", { a: 47, b: 43, c: 31 }), evaluate, { precision: 2 });
  const sum = Math.round((r.model_delta + r.coverage_delta + r.input_delta) * 100);
  check("fractional model: components sum to the total within the rating's precision (0.01)",
    r.status === "complete" && sum === Math.round(r.total_delta * 100), r);
}
{
  const pre = { ...BEFORE, lineage: null };
  const r = attribute(pre, snap("snap_4", "m2", { a: 45, b: 40, c: 30 }), evaluate);
  check("pre-lineage: 'cannot attribute' with a reason and no numbers",
    r.status === "unavailable" && r.reason.includes("lineage") && r.total_delta === null && r.model_delta === null &&
    r.input_delta === null && r.coverage_delta === null && r.by_dimension.length === 0, r);
  const wrong = { ...BEFORE, rating: 731 };
  check("lineage that does not reproduce the recorded rating is not used",
    attribute(wrong, snap("snap_5", "m1", { a: 50, b: 40, c: 30 }), evaluate).status === "unavailable");
  check("an unknown recorded model is reported, not guessed",
    attribute({ ...BEFORE, model_version: "m9" }, snap("snap_6", "m1", { a: 50, b: 40, c: 30 }), evaluate).reason.includes("could not be re-run"));
  const noDim = snap("snap_7", "m1", { a: 50, b: 40, c: 30 });
  const r2 = attribute({ ...BEFORE, dimensions: { liquidity: 250 } }, { ...noDim, dimensions: { liquidity: 250, extra: 1 } }, evaluate);
  check("a dimension present in only one snapshot makes the attribution partial, with that dimension unavailable",
    r2.status === "partial" && r2.by_dimension.find((d) => d.dimension === "extra").status === "unavailable", r2);
}

/* ---------- grouping ---------- */
const T0 = Date.parse("2026-12-01T00:00:00Z");
const MIN = 60_000;
{
  const e1 = { id: "ast:r1:breached:1", type: "breached", subject: "asset:ast_k1", at: T0, severity: "warning" };
  const dupPair = groupIncidents([e1, { ...e1 }, { id: "ast:r2:breached:2", type: "breached", subject: "asset:ast_k1", at: T0 + 5 * MIN, severity: "critical" }]);
  check("duplicate pair and a related event on one subject group into one incident",
    dupPair.length === 1 && dupPair[0].event_ids.length === 2 && dupPair[0].severity === "critical", dupPair);
  const apart = groupIncidents([e1, { ...e1, id: "x2", at: T0 + 2 * 3600_000 }]);
  check("events further apart than the window are separate incidents", apart.length === 2 && apart[0].id !== apart[1].id);
  const twoSubjects = groupIncidents([e1, { ...e1, id: "x3", subject: "asset:ast_k2" }]);
  check("different subjects are separate incidents", twoSubjects.length === 2);
  check("incident ids are deterministic", groupIncidents([e1])[0].id === groupIncidents([e1])[0].id && /^inc_[0-9a-f]{24}$/.test(dupPair[0].id));
  const cov = groupIncidents([{ id: "ast:r3:coverage_lost:3", type: "coverage_lost", subject: "cohort:c1", at: T0 }]);
  check("coverage-loss incident asserts no rating change", cov[0].kind === "coverage" && cov[0].rating_change_asserted === false, cov);
  check("a new incident is open at version 1 with empty history",
    dupPair[0].status === STATUS.OPEN && dupPair[0].version === 1 && dupPair[0].history.length === 0);
}

/* ---------- evidence diff ---------- */
{
  const before = [{ id: "ev1", value: 1, status: "observed" }, { id: "ev2", value: 2, status: "observed" }, { id: "ev3", value: 3, status: "observed" }];
  const after = [{ id: "ev2", value: 2, status: "stale" }, { id: "ev3", value: 4, status: "conflicting" }, { id: "ev4", value: 5, status: "observed" }];
  check("evidence diff: added, removed, aged out, changed, disagreeing",
    eq(evidenceDiff(before, after), { added: ["ev4"], removed: ["ev1"], aged_out: ["ev2"], changed: ["ev3"], disagreeing: ["ev3"] }),
    evidenceDiff(before, after));
}

/* ---------- disposition state machine ---------- */
const NOW = T0 + 3600_000;
const SESS = {
  reviewer: { user_id: "u_rev", role: "reviewer", expires_at: NOW + 3600_000 },
  reviewer2: { user_id: "u_rev2", role: "reviewer", expires_at: NOW + 3600_000 },
  user: { user_id: "u_plain", role: "user", expires_at: NOW + 3600_000 },
  revoked: { user_id: "u_rev", role: "reviewer", revoked: true, expires_at: NOW + 3600_000 },
  expired: { user_id: "u_rev", role: "reviewer", expires_at: NOW - 1 },
};
const audit = [];
const ctx = (session, if_match, extra = {}) => ({ session, now: NOW, if_match, writeAudit: (r) => audit.push(r), ...extra });
const inc0 = groupIncidents([{ id: "ev_a", type: "breached", subject: "asset:ast_k1", at: T0, severity: "warning" }])[0];
{
  for (const who of ["user", "revoked", "expired"]) {
    const results_ = ["acknowledge", "disposition", "reopen"].map((type) =>
      applyAction(inc0, { type, code: "market_movement", reason: "x" }, ctx(SESS[who], 1)));
    check(`${who} session: every action is denied and returns no incident data`,
      results_.every((r) => !r.ok && (r.http === 401 || r.http === 403) && !("incident" in r) && !JSON.stringify(r).includes("ast_k1")), results_);
  }
  check("no session at all: 401", applyAction(inc0, { type: "acknowledge" }, ctx(null, 1)).http === 401);

  const ack = applyAction(inc0, { type: "acknowledge" }, ctx(SESS.reviewer, 1));
  check("reviewer acknowledges: acknowledged, version 2, audit with actor, time, before/after",
    ack.ok && ack.incident.status === STATUS.ACKNOWLEDGED && ack.incident.version === 2 &&
    eq(ack.audit.before, { status: "open", version: 1 }) && eq(ack.audit.after, { status: "acknowledged", version: 2 }) &&
    ack.audit.actor === "u_rev" && ack.audit.at === NOW && audit.at(-1) === ack.audit, ack);

  const noReason = applyAction(ack.incident, { type: "disposition", code: "market_movement", reason: "  " }, ctx(SESS.reviewer, 2));
  const noCode = applyAction(ack.incident, { type: "disposition", reason: "looked at it" }, ctx(SESS.reviewer, 2));
  check("a disposition needs both a code and a reason (422)",
    noReason.http === 422 && noReason.error === "reason_required" && noCode.http === 422 && noCode.error === "code_required", [noReason, noCode]);

  const disp = applyAction(ack.incident, { type: "disposition", code: "model_revision", reason: "band moved by m2 recalibration",
    follow_up_at: NOW + 86400_000, links: ["issue:#176"] }, ctx(SESS.reviewer, 2));
  check("disposition recorded with code, reason, follow-up and links",
    disp.ok && disp.incident.status === STATUS.DISPOSITIONED && disp.incident.dispositions.length === 1 &&
    disp.audit.code === "model_revision" && disp.audit.links[0] === "issue:#176", disp);

  const staleAfter = applyAction(disp.incident, { type: "reopen", reason: "new data" }, ctx(SESS.reviewer2, 2));
  check("conflicting edit: acting on an older version gets 409 stale_version with the current version",
    staleAfter.http === 409 && staleAfter.error === "stale_version" && staleAfter.current_version === 3, staleAfter);
  // Two reviewers read version 2 at the same moment. The store commits with a
  // compare-and-set on version (the If-Match); the second commit is refused.
  const store = { v: ack.incident, commit(expected, next) { if (this.v.version !== expected) return false; this.v = next; return true; } };
  const r1 = applyAction(ack.incident, { type: "disposition", code: "market_movement", reason: "a" }, ctx(SESS.reviewer, 2));
  const r2 = applyAction(ack.incident, { type: "disposition", code: "false_positive", reason: "b" }, ctx(SESS.reviewer2, 2));
  const c1 = store.commit(r1.audit.before.version, r1.incident), c2 = store.commit(r2.audit.before.version, r2.incident);
  const retry = applyAction(ack.incident, { type: "disposition", code: "false_positive", reason: "b" }, { ...ctx(SESS.reviewer2, 2) });
  check("concurrent dispositions: compare-and-set on the version lets one commit; the other's retry is 409 against the store's copy",
    c1 && !c2 && store.v.dispositions[0].actor === "u_rev" &&
    applyAction(store.v, { type: "reopen", reason: "b" }, ctx(SESS.reviewer2, 2)).error === "stale_version" && retry.ok, store.v);

  const reopenNoReason = applyAction(disp.incident, { type: "reopen" }, ctx(SESS.reviewer, 3));
  check("reopen requires a reason", reopenNoReason.http === 422);
  const reopen = applyAction(disp.incident, { type: "reopen", reason: "issuer published a correction" }, ctx(SESS.reviewer2, 3));
  check("reopen keeps the earlier disposition in history",
    reopen.ok && reopen.incident.status === STATUS.REOPENED && reopen.incident.history.length === 3 &&
    reopen.incident.dispositions.length === 1 && reopen.incident.history[1].code === "model_revision", reopen.incident);
  check("an invalid transition is refused (acknowledge a dispositioned incident)",
    applyAction(disp.incident, { type: "acknowledge" }, ctx(SESS.reviewer, 3)).error === "invalid_transition");

  // Append-only: the history cannot be edited or shortened.
  check("history entries cannot be updated", throws(() => { reopen.incident.history[1].reason = "edited"; }));
  check("history cannot be deleted from or appended to in place",
    throws(() => { reopen.incident.history.pop(); }) && throws(() => { reopen.incident.history.push({}); }));
  check("the incident object itself cannot be changed in place", throws(() => { reopen.incident.status = "open"; }));

  const failing = ctx(SESS.reviewer, 1, { writeAudit: () => { throw new Error("D1 unavailable"); } });
  const before = JSON.stringify(inc0);
  const failed = applyAction(inc0, { type: "acknowledge" }, failing);
  check("audit write forced to fail: the action errors and the incident is unchanged",
    !failed.ok && failed.error === "audit_write_failed" && !("incident" in failed) && JSON.stringify(inc0) === before, failed);
  check("unknown action: 400", applyAction(inc0, { type: "delete" }, ctx(SESS.reviewer, 1)).http === 400);
  check("the disposition vocabulary is published", DISPOSITION_CODES.includes("unresolved") && DISPOSITION_CODES.length === 7);
}

/* ---------- assignment (#232/#225): policy parameter, least privilege by default ---------- */
{
  check("assign policies: self_only is the default", DEFAULT_ASSIGN_POLICY === "self_only" &&
    eq([...ASSIGN_POLICIES], ["self_only", "any_reviewer"]));
  for (const who of ["user", "revoked", "expired"]) {
    const r = applyAction(inc0, { type: "assign", assignee: SESS[who].user_id }, ctx(SESS[who], 1));
    check(`assign: ${who} session refused with no incident data`, !r.ok && (r.http === 401 || r.http === 403) && !("incident" in r), r);
  }
  const self = applyAction(inc0, { type: "assign", assignee: "u_rev" }, ctx(SESS.reviewer, 1));
  check("assign (self_only default): a reviewer takes an unassigned incident; status kept, version advances, audited with before/after assignee",
    self.ok && self.incident.assignee === "u_rev" && self.incident.status === STATUS.OPEN && self.incident.version === 2 &&
    eq(self.audit.before, { status: "open", version: 1, assignee: null }) &&
    eq(self.audit.after, { status: "open", version: 2, assignee: "u_rev" }) && audit.at(-1) === self.audit, self);
  const other = applyAction(inc0, { type: "assign", assignee: "u_rev2" }, ctx(SESS.reviewer, 1));
  check("assign (self_only): naming another reviewer is 403 assign_not_permitted", other.http === 403 && other.error === "assign_not_permitted", other);
  const takeover = applyAction(self.incident, { type: "assign", assignee: "u_rev2" }, ctx(SESS.reviewer2, 2));
  const clearOther = applyAction(self.incident, { type: "assign", assignee: null }, ctx(SESS.reviewer2, 2));
  check("assign (self_only): nobody takes over or clears another reviewer's incident (409 assigned_to_other, holder named)",
    takeover.error === "assigned_to_other" && takeover.assignee === "u_rev" && clearOther.error === "assigned_to_other", [takeover, clearOther]);
  const clear = applyAction(self.incident, { type: "assign", assignee: null, reason: "handing back" }, ctx(SESS.reviewer, 2));
  check("assign: the holder clears their own assignment, with the reason recorded",
    clear.ok && clear.incident.assignee === null && clear.audit.reason === "handing back" && clear.audit.after.assignee === null, clear);
  const stale = applyAction(self.incident, { type: "assign", assignee: null }, ctx(SESS.reviewer, 1));
  check("assign: compare-and-set on the version (409 stale_version)", stale.http === 409 && stale.error === "stale_version", stale);
  check("assign: no change and malformed assignees are 422",
    applyAction(self.incident, { type: "assign", assignee: "u_rev" }, ctx(SESS.reviewer, 2)).error === "no_change" &&
    applyAction(inc0, { type: "assign" }, ctx(SESS.reviewer, 1)).error === "assignee_invalid" &&
    applyAction(inc0, { type: "assign", assignee: "<script>" }, ctx(SESS.reviewer, 1)).error === "assignee_invalid");
  check("assign: an unknown policy fails closed",
    applyAction(inc0, { type: "assign", assignee: "u_rev" }, ctx(SESS.reviewer, 1, { assign_policy: "anyone" })).error === "assign_policy_invalid");
  const anyNoCheck = applyAction(inc0, { type: "assign", assignee: "u_rev2" }, ctx(SESS.reviewer, 1, { assign_policy: "any_reviewer" }));
  const anyNotEligible = applyAction(inc0, { type: "assign", assignee: "u_plain" }, ctx(SESS.reviewer, 1,
    { assign_policy: "any_reviewer", isAssignable: (u) => u === "u_rev2" }));
  const anyOk = applyAction(self.incident, { type: "assign", assignee: "u_rev2" }, ctx(SESS.reviewer2, 2,
    { assign_policy: "any_reviewer", isAssignable: (u) => u === "u_rev2" }));
  check("assign (any_reviewer): eligibility is injected; without it, or for an ineligible user, 422 assignee_not_eligible",
    anyNoCheck.error === "assignee_not_eligible" && anyNotEligible.error === "assignee_not_eligible", [anyNoCheck, anyNotEligible]);
  check("assign (any_reviewer): an eligible reviewer can take over", anyOk.ok && anyOk.incident.assignee === "u_rev2" &&
    anyOk.audit.before.assignee === "u_rev", anyOk);
  const disp = applyAction(applyAction(inc0, { type: "acknowledge" }, ctx(SESS.reviewer, 1)).incident,
    { type: "disposition", code: "market_movement", reason: "r" }, ctx(SESS.reviewer, 2)).incident;
  check("assign: a dispositioned incident must be reopened first (409 invalid_transition)",
    applyAction(disp, { type: "assign", assignee: "u_rev" }, ctx(SESS.reviewer, 3)).error === "invalid_transition");
  const failing = applyAction(inc0, { type: "assign", assignee: "u_rev" }, ctx(SESS.reviewer, 1, { writeAudit: () => { throw new Error("down"); } }));
  check("assign: audit write fails → error, nothing assigned", failing.error === "audit_write_failed" && !("incident" in failing) && inc0.assignee === undefined);
}

/* ---------- report attachment (#232 → #234) ---------- */
{
  const H = "sha256:" + "ab".repeat(32);
  const rid = "rpt_" + "0123456789abcdefghjkmnpqrs";
  const att = applyAction(inc0, { type: "attach_report", report: { id: rid, content_hash: H, incident_id: inc0.id } }, ctx(SESS.reviewer, 1));
  check("attach: the incident lists the report id with its content hash, who and when; status kept; audited",
    att.ok && att.incident.status === STATUS.OPEN && att.incident.version === 2 &&
    eq(att.incident.reports, [{ report_id: rid, content_hash: H, attached_at: NOW, attached_by: "u_rev" }]) &&
    att.audit.action === "attach_report" && att.audit.report_id === rid && att.audit.content_hash === H, att);
  check("attach: the same report twice is 409 already_attached",
    applyAction(att.incident, { type: "attach_report", report: { id: rid, content_hash: H, incident_id: inc0.id } }, ctx(SESS.reviewer, 2)).error === "already_attached");
  check("attach: a report that does not name this incident in its inputs is 422 report_not_for_incident",
    applyAction(inc0, { type: "attach_report", report: { id: rid, content_hash: H, incident_id: "inc_other" } }, ctx(SESS.reviewer, 1)).error === "report_not_for_incident");
  check("attach: a malformed id or hash is 422 report_required",
    applyAction(inc0, { type: "attach_report", report: { id: "rpt_x", content_hash: H, incident_id: inc0.id } }, ctx(SESS.reviewer, 1)).error === "report_required" &&
    applyAction(inc0, { type: "attach_report", report: { id: rid, content_hash: "md5:x", incident_id: inc0.id } }, ctx(SESS.reviewer, 1)).error === "report_required");
  check("attach: an ordinary session is refused", applyAction(inc0, { type: "attach_report", report: { id: rid, content_hash: H, incident_id: inc0.id } }, ctx(SESS.user, 1)).http === 403);
  check("attach: the original three actions keep their audit shape (no assignee or report fields)",
    !("assignee" in applyAction(inc0, { type: "acknowledge" }, ctx(SESS.reviewer, 1)).audit.before) &&
    !("report_id" in applyAction(inc0, { type: "acknowledge" }, ctx(SESS.reviewer, 1)).audit));
}

const failedCount = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failedCount}/${results.length} passed`);
process.exit(failedCount ? 1 : 0);
