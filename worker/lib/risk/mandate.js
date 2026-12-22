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

export const MANDATE_VERSION = "mandate/1";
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

/**
 * Evaluate one policy on a frozen portfolio.
 * positions: [{ position_id, value (decimal|null), groups: { issuer, custodian, ... }, assessed: bool }]
 * Returns one decision per group key with state clear / breach / indeterminate.
 */
export function evaluatePolicy(policy, positions, { at }) {
  if (Date.parse(policy.effective_from) > Date.parse(at) || (policy.effective_to && Date.parse(policy.effective_to) <= Date.parse(at)))
    return { policy_id: policy.id, policy_version: policy.version, state: "not_effective", decisions: [] };
  const by = policy.scope.group_by;
  const unassessed = positions.filter((p) => p.value == null || p.assessed === false || p.groups?.[by] == null).map((p) => p.position_id);
  const valued = positions.filter((p) => p.value != null);
  const denomKnown = (policy.denominator === "assessed_value" ? valued.filter((p) => p.assessed !== false) : valued).reduce((a, p) => a.add(p.value), ZERO);
  const missingCount = positions.filter((p) => p.value == null).length;
  const pct = q(policy.threshold.percent).div(100);
  const keys = [...new Set(positions.map((p) => p.groups?.[by]).filter(Boolean))].sort();
  const decisions = keys.map((k) => {
    const num = valued.filter((p) => p.groups?.[by] === k && (policy.denominator !== "assessed_value" || p.assessed !== false)).reduce((a, p) => a.add(p.value), ZERO);
    if (denomKnown.isZero()) return { key: k, state: "indeterminate", reason: "zero_or_unknown_denominator" };
    const share = num.div(denomKnown);
    const hit = (s) => (policy.threshold.op === "gt" ? s.cmp(pct) > 0 : s.cmp(pct) >= 0);
    // Missing valuations: the true share lies between num/(den+M) and (num+M)/(den+M) for unknown M ≥ 0.
    // If any position's value is missing, a clear result cannot be confirmed (adding value to this group could breach,
    // and adding elsewhere could clear a breach), so the result is indeterminate unless the policy's denominator excludes them.
    if (missingCount > 0 && policy.denominator === "portfolio_value")
      return { key: k, state: "indeterminate", reason: "missing_valuation", known_share: share.toString(), missing_positions: missingCount };
    return { key: k, state: hit(share) ? "breach" : "clear", share: share.toString(), threshold: pct.toString(), op: policy.threshold.op };
  });
  return { policy_id: policy.id, policy_version: policy.version, denominator: policy.denominator, at, decisions, unassessed };
}

/** Dry run: the current policy and a proposed revision on the same frozen portfolio. */
export function dryRun(current, proposed, positions, { at }) {
  const a = evaluatePolicy(current, positions, { at }), b = evaluatePolicy(proposed, positions, { at });
  const changes = b.decisions.map((d) => {
    const prev = a.decisions.find((x) => x.key === d.key);
    return { key: d.key, before: prev?.state ?? null, after: d.state, changed: prev?.state !== d.state };
  });
  return { current: a, proposed: b, changes, accepted: false };
}

/**
 * Decision with exceptions. exceptions: [{ id, key, policy_version, assigned_to, state: "proposed"|"approved"|"rejected", expires_at, trace: [] }]
 * A breach is always shown. Only an approved, unexpired exception for the
 * same policy version marks it excepted.
 */
export function withExceptions(evaluation, exceptions, { now }) {
  return {
    ...evaluation,
    decisions: evaluation.decisions.map((d) => {
      if (d.state !== "breach") return d;
      const ex = exceptions.find((e) => e.key === d.key && e.policy_version === evaluation.policy_version);
      if (!ex) return { ...d, exception: null };
      const expiry = Date.parse(ex.expires_at);
      const checkedAt = Date.parse(now);
      const knownExpiry = Number.isFinite(expiry) && Number.isFinite(checkedAt);
      const expired = knownExpiry && expiry <= checkedAt;
      const excepted = ex.state === "approved" && knownExpiry && !expired;
      return {
        ...d,
        excepted,
        exception: {
          id: ex.id,
          state: expired ? "expired" : ex.state,
          assigned_to: ex.assigned_to,
          expires_at: ex.expires_at,
          ...(knownExpiry ? {} : { reason: "expiry_unverifiable" }),
          trace: structuredClone(ex.trace ?? []),
        },
      };
    }),
  };
}

/** Export the original and revised decisions side by side, with reasons and evidence. */
export function exportDecisionPair(original, revised, evidence_ids = []) {
  const rows = [...new Set([...original.decisions, ...revised.decisions].map((d) => d.key))].sort().map((k) => {
    const o = original.decisions.find((d) => d.key === k), r = revised.decisions.find((d) => d.key === k);
    return { key: k, original_version: original.policy_version, original_state: o?.state ?? null, original_reason: o?.reason ?? null,
      revised_version: revised.policy_version, revised_state: r?.state ?? null, revised_reason: r?.reason ?? null, excepted: r?.excepted ?? false,
      original_exception: structuredClone(o?.exception ?? null),
      revised_exception: structuredClone(r?.exception ?? null) };
  });
  return { evidence_ids: [...evidence_ids].sort(), rows, trade_execution: "none" };
}
