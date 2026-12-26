// worker/lib/risk/mandate.js
// ----------------------------------------------------------------------------
// Assurance X7 (#827): a versioned investment mandate (policy) editor and a
// review of multi-asset portfolio limits.
//
// It builds on the existing import (portfolio-import.js) and look-through
// results. A policy is typed: effective dates, scope, owner, denominator,
// threshold, severity, override expiry and required review. A revision is
// dry-run against a frozen portfolio before it is accepted. Limits are
// compared exactly, and a missing valuation or a changed denominator can
// make a result indeterminate instead of clear. Exceptions expire, and a
// rejected or expired exception never hides a breach. No trade is executed.
// Contract: docs/data-contracts/risk-mandate.md.
// ----------------------------------------------------------------------------

import { Q } from "./liquidation-journal.js";
import { parseImportFile, validateImport } from "../portfolio-import.js";
import { canonicalJson } from "../scenarios.js";

export const MANDATE_VERSION = "mandate/3";
const q = Q.of, ZERO = q(0);
const GROUPS = ["issuer", "custodian", "oracle", "bridge", "market", "asset"];
const DENOMS = ["portfolio_value", "assessed_value"];

export function validatePolicy(p) {
  const errs = [];
  if (!p.id || !p.version) errs.push("id_and_version_required");
  const start = Date.parse(p.effective_from);
  if (!Number.isFinite(start)) errs.push("effective_from_invalid");
  if (p.effective_to != null) {
    const end = Date.parse(p.effective_to);
    if (!Number.isFinite(end) || end <= start) errs.push("effective_to_invalid");
  }
  if (!GROUPS.includes(p.scope?.group_by)) errs.push("scope_group_by_invalid");
  if (!DENOMS.includes(p.denominator)) errs.push("denominator_invalid");
  if (!p.owner) errs.push("owner_required");
  if (!p.threshold || !/^\d+(\.\d+)?$/.test(String(p.threshold.percent)) || !["gt", "ge"].includes(p.threshold.op)) errs.push("threshold_invalid");
  if (!["info", "warn", "breach"].includes(p.severity)) errs.push("severity_invalid");
  if (!Number.isInteger(p.override_expiry_days) || p.override_expiry_days < 0) errs.push("override_expiry_days_invalid");
  if (typeof p.required_review !== "string" || !p.required_review.trim()) errs.push("required_review_missing");
  if (errs.length) return { ok: false, errors: errs };
  return {
    ok: true,
    policy: Object.freeze({
      ...p,
      scope: Object.freeze({ ...p.scope }),
      threshold: Object.freeze({ ...p.threshold }),
      schema: MANDATE_VERSION,
    }),
  };
}

/**
 * Review a local CSV against the existing import contract, inside an
 * editing session with undo and cancel. Nothing is committed until accept().
 * Unassessed positions (unknown asset, symbol needing a choice) are kept and listed.
 */
export function importSession(text, ctx) {
  const parsed = parseImportFile(text, { format: "csv" });
  if (!parsed.ok) return { ok: false, ...parsed };
  const v = validateImport(parsed.rows, { ...ctx, file_sha256: parsed.file_sha256 });
  if (!v.ok) return { ok: false, error: v.error, rows: v.rows };
  const history = [];
  let state = { positions: v.positions, needs_choice: v.needs_choice, warnings: v.warnings };
  return {
    ok: true,
    get state() { return state; },
    edit(fn) { history.push(state); state = fn(structuredClone(state)); return state; },
    undo() { if (history.length) state = history.pop(); return state; },
    cancel() { history.length = 0; state = null; return { cancelled: true, committed: false }; },
    accept() {
      if (!state) return { ok: false, error: "cancelled" };
      const unassessed = [...state.positions.filter((p) => !p.asset_id).map((p) => ({ position_id: p.position_id, reason: "unknown_asset" })),
        ...state.needs_choice.map((n) => ({ position_id: n.position_id, reason: "needs_choice" }))];
      return { ok: true, positions: state.positions, unassessed, warnings: state.warnings };
    },
  };
}

/** The bridge group of a holding known to use no bridge: part of the total, and never tested against a bridge limit. */
export const NOT_BRIDGED = "not_bridged";

/**
 * Evaluate one policy on a frozen portfolio.
 * positions: [{ position_id, value (decimal|null), groups: { issuer, custodian, ... }, assessed: bool }]
 * Returns one decision per group key with state clear / breach / indeterminate.
 * A position listed twice with the same terms counts once. A position listed
 * with different terms, or a value that is negative or unreadable, makes every
 * group indeterminate: a share of a net or disputed total is not a limit test.
 */
export function evaluatePolicy(policy, listed, { at }) {
  const by = policy.scope.group_by;
  const basis = { policy_id: policy.id, policy_version: policy.version, group_by: by, denominator: policy.denominator, at,
    override_expiry_days: policy.override_expiry_days ?? null, required_review: policy.required_review ?? null };
  const tested = (list) => [...new Set(list.map((p) => p.groups?.[by]).filter((k) => k && !(by === "bridge" && k === NOT_BRIDGED)))].sort();
  const cutoff = Date.parse(at);
  if (!Number.isFinite(cutoff)) return { ...basis, state: "indeterminate", reason: "invalid_cutoff", decisions: [] };
  if (Date.parse(policy.effective_from) > cutoff || (policy.effective_to && Date.parse(policy.effective_to) <= cutoff))
    return { ...basis, state: "not_effective", decisions: [] };
  const { positions, unusable } = checkPositions(listed);
  if (unusable.length) {
    const keys = tested(positions);
    return { ...basis, decisions: keys.map((key) => ({ key, state: "indeterminate", reason: unusable[0].reason })), unusable,
      unassessed: [...new Set(unusable.map((u) => u.position_id))] };
  }
  const group = (p) => p.assessed === false ? null : p.groups?.[by] || null;
  const unassessed = positions.filter((p) => p.value == null || !group(p)).map((p) => p.position_id);
  const inScope = policy.denominator === "assessed_value" ? positions.filter((p) => p.assessed !== false) : positions;
  const included = inScope.filter((p) => p.value != null), missing = inScope.filter((p) => p.value == null);
  const denomKnown = included.reduce((a, p) => a.add(p.value), ZERO);
  const unattributed = included.filter((p) => !group(p)).reduce((a, p) => a.add(p.value), ZERO);
  const pct = q(policy.threshold.percent).div(100);
  const keys = tested(positions);
  const decisions = keys.map((k) => {
    const num = included.filter((p) => group(p) === k).reduce((a, p) => a.add(p.value), ZERO);
    if (denomKnown.isZero()) return { key: k, state: "indeterminate", reason: "zero_or_unknown_denominator" };
    const share = num.div(denomKnown);
    const hit = (s) => (policy.threshold.op === "gt" ? s.cmp(pct) > 0 : s.cmp(pct) >= 0);
    // A missing value may be anything from zero up. Outside this group it can only lower the share, inside it can only
    // raise it. So a breach stands when every missing value is inside the group, and nothing else is certain. The rule is
    // the same for both denominators: a holding that cannot be assessed at all is outside assessed_value, one without a price is not.
    if (missing.length) {
      const known = { known_share: share.toString(), missing_positions: missing.length };
      return hit(share) && missing.every((p) => group(p) === k)
        ? { key: k, state: "breach", reason: "breach_whatever_the_missing_values", ...known, threshold: pct.toString(), op: policy.threshold.op }
        : { key: k, state: "indeterminate", reason: "missing_valuation", ...known };
    }
    if (!unattributed.isZero()) {
      const maximum = num.add(unattributed).div(denomKnown);
      if (hit(share) !== hit(maximum))
        return { key: k, state: "indeterminate", reason: "unattributed_exposure", known_share: share.toString(), maximum_share: maximum.toString() };
    }
    return { key: k, state: hit(share) ? "breach" : "clear", share: share.toString(), threshold: pct.toString(), op: policy.threshold.op };
  });
  return { ...basis, decisions, unassessed };
}

/** Positions counted once each, and those whose value or terms cannot be used. */
function checkPositions(listed) {
  const byId = new Map(), unusable = [];
  for (const p of listed) {
    const terms = canonicalJson(p), prior = byId.get(p.position_id);
    if (!prior) byId.set(p.position_id, { p, terms });
    else if (prior.terms !== terms) unusable.push({ position_id: p.position_id, reason: "conflicting_position" });
  }
  const positions = [...byId.values()].map((x) => x.p);
  for (const p of positions) {
    if (p.value == null) continue;
    let value = null;
    try { value = q(p.value); } catch { /* unreadable */ }
    if (!value || value.cmp(0) < 0) unusable.push({ position_id: p.position_id, reason: value ? "negative_value" : "invalid_value" });
  }
  unusable.sort((a, b) => (a.position_id + a.reason < b.position_id + b.reason ? -1 : 1));
  return { positions, unusable };
}

function comparisonRows(original, revised) {
  const rows = new Map();
  for (const [side, evaluation] of [["original", original], ["revised", revised]]) {
    for (const decision of evaluation.decisions) {
      const key = JSON.stringify([evaluation.group_by, decision.key]);
      if (!rows.has(key)) rows.set(key, { key: decision.key, group_by: evaluation.group_by });
      rows.get(key)[side] = decision;
    }
  }
  return [...rows.keys()].sort().map((key) => rows.get(key));
}

/** Dry run: the current policy and a proposed revision on the same frozen portfolio. */
export function dryRun(current, proposed, positions, { at }) {
  const a = evaluatePolicy(current, positions, { at }), b = evaluatePolicy(proposed, positions, { at });
  const changes = comparisonRows(a, b).map(({ key, group_by, original, revised }) => ({
    key, group_by, before: original?.state ?? null, after: revised?.state ?? null, changed: original?.state !== revised?.state,
  }));
  return { current: a, proposed: b, changes, accepted: false };
}

/** Why an exception does not excuse a breach at `now`, or null when it does. */
function exceptionProblem(ex, evaluation, now) {
  const expiry = Date.parse(ex.expires_at), checkedAt = Date.parse(now);
  if (!Number.isFinite(expiry) || !Number.isFinite(checkedAt)) return "expiry_unverifiable";
  if (expiry <= checkedAt) return "expired";
  if (ex.state !== "approved") return "not_approved";
  if (!ex.assigned_to) return "not_assigned";
  // The approval itself must be on record, by the review the policy requires.
  const approvals = (ex.trace ?? []).filter((t) => t.action === "approved" && t.role === evaluation.required_review && Date.parse(t.at) <= checkedAt);
  if (!evaluation.required_review || !approvals.length) return "required_review_not_recorded";
  const approvedAt = Math.max(...approvals.map((t) => Date.parse(t.at)));
  if (!Number.isInteger(evaluation.override_expiry_days) || expiry - approvedAt > evaluation.override_expiry_days * 864e5) return "expiry_beyond_policy_limit";
  return null;
}

/**
 * Decision with exceptions. exceptions: [{ id, key, policy_id, policy_version, assigned_to,
 *   state: "proposed"|"approved"|"rejected", expires_at, trace: [{ at, by, role?, action }] }]
 * A breach is always shown. It is marked excepted only by an exception for the
 * same policy and version that is approved, assigned, unexpired, approved on
 * record by the policy's required review, and within its expiry limit. An
 * unexpired rejection of the same breach overrides an approval. The answer does
 * not depend on the order of the list.
 */
export function withExceptions(evaluation, exceptions, { now }) {
  return {
    ...evaluation,
    decisions: evaluation.decisions.map((d) => {
      if (d.state !== "breach") return d;
      const rows = exceptions.filter((e) => e.key === d.key && e.policy_id === evaluation.policy_id && e.policy_version === evaluation.policy_version)
        .map((e) => ({ e, problem: exceptionProblem(e, evaluation, now) }))
        .sort((a, b) => (Date.parse(b.e.expires_at) || 0) - (Date.parse(a.e.expires_at) || 0) || (canonicalJson(a.e) < canonicalJson(b.e) ? -1 : 1));
      if (!rows.length) return { ...d, exception: null };
      const rejected = rows.find((r) => r.e.state === "rejected" && r.problem !== "expired");
      const { e: ex, problem } = rejected ?? rows.find((r) => !r.problem) ?? rows[0];
      return {
        ...d,
        excepted: problem === null,
        exception: {
          id: ex.id,
          state: problem === "expired" ? "expired" : ex.state,
          assigned_to: ex.assigned_to,
          expires_at: ex.expires_at,
          ...(problem && !["expired", "not_approved"].includes(problem) ? { reason: problem } : {}),
          trace: structuredClone(ex.trace ?? []),
        },
      };
    }),
  };
}

/** Export the original and revised decisions side by side, with reasons and evidence. */
export function exportDecisionPair(original, revised, evidence_ids = []) {
  const rows = comparisonRows(original, revised).map(({ key, group_by, original: o, revised: r }) => {
    return { key, group_by, original_version: original.policy_version, original_state: o?.state ?? null, original_reason: o?.reason ?? null,
      revised_version: revised.policy_version, revised_state: r?.state ?? null, revised_reason: r?.reason ?? null, excepted: r?.excepted ?? false,
      original_share: o?.share ?? null, revised_share: r?.share ?? null,
      original_known_share: o?.known_share ?? null, revised_known_share: r?.known_share ?? null,
      original_maximum_share: o?.maximum_share ?? null, revised_maximum_share: r?.maximum_share ?? null,
      original_exception: structuredClone(o?.exception ?? null),
      revised_exception: structuredClone(r?.exception ?? null) };
  });
  const basis = ({ decisions, ...rest }) => structuredClone(rest);
  return { evidence_ids: [...evidence_ids].sort(), original: basis(original), revised: basis(revised), rows, trade_execution: "none" };
}
