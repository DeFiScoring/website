// worker/lib/risk/governed-change.js
// ----------------------------------------------------------------------------
// Risk R4 (#763): reassess only the positions a governed rule change affects.
// Contract: docs/data-contracts/risk-governed-change.md.
//
// An unchanged market price can hide a loss of headroom when a liquidation
// threshold moves. This maps a versioned control event to the deployments,
// asset categories, account modes and positions it affects, applies it only
// from its effective time, and produces a deterministic reassessment keyed by
// policy revision and affected snapshot, with pre/post evidence and cause.
//
// Pure: no D1, KV, fetch or clock. Exact decimals. Events come from the #508
// collector shape (worker/lib/control-events.js) mapped by the caller to
// { parameter, old, new, lifecycle }.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";
import * as D from "../decimal.js";

export const GOVERNED_CHANGE_VERSION = "governed-change/1";

// Only an executed event changes effective state. Proposed, queued and
// canceled events never do; a retracted one is undone by a correction.
export const EFFECTIVE_STATUSES = Object.freeze(["executed"]);
// Parameters that move the liquidation boundary. A borrowing-LTV change limits
// new borrowing only; it cannot create a threshold breach on its own.
export const THRESHOLD_PARAMETERS = Object.freeze(["liquidation_threshold"]);

export const EXCLUSION = Object.freeze({
  NOT_EFFECTIVE: "event_not_effective",               // proposed / queued / canceled / not yet effective
  DEPLOYMENT_UNCHANGED: "deployment_unchanged",
  CATEGORY_UNCHANGED: "asset_category_unchanged",
  ACCOUNT_MODE_EXCEPTION: "account_mode_exception",
  NOT_A_THRESHOLD_PARAMETER: "not_a_threshold_parameter",
});

const ms = (t) => (t == null ? null : typeof t === "number" ? t : Date.parse(t));
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const h = (s) => hex(sha256(new TextEncoder().encode(s))).slice(0, 24);

/** headroom = collateral × LT − debt (exact). Equality is its own status. */
export function headroom(collateral, debt, lt) {
  const v = D.sub(D.mul(collateral, lt), debt);
  const c = D.cmp(v, "0");
  return { value: D.normalize(v), status: c < 0 ? "breach" : c === 0 ? "at_threshold" : "clear" };
}

/**
 * The rule set in effect at `at` for one deployment and category: base values
 * overwritten by executed events whose effective_at ≤ at, in effective order.
 * Returns { rules, applied: [event ids], unknown_version: [event ids] }.
 */
export function effectiveRules(base, events, { deployment_id, asset_category, at }) {
  const t = ms(at);
  const rules = { ...base };
  const applied = [], unknown = [];
  const mine = events.filter((e) => e.deployment_id === deployment_id && (!e.asset_category || e.asset_category === asset_category))
    .sort((a, b) => (ms(a.lifecycle?.effective_at) ?? Infinity) - (ms(b.lifecycle?.effective_at) ?? Infinity) || (a.id < b.id ? -1 : 1));
  for (const e of mine) {
    if (!EFFECTIVE_STATUSES.includes(e.status)) continue;
    if (e.effective_version == null) { unknown.push(e.id); continue; }
    const eff = ms(e.lifecycle?.effective_at);
    if (eff == null || eff > t) continue;
    rules[e.parameter] = e.new;
    applied.push(e.id);
  }
  return { rules, applied, unknown_version: unknown };
}

/**
 * Advance warning: only an observation of the change before it is effective
 * (proposal or queue publicly observed) gives a window. An execution cooldown
 * alone never does.
 */
export function advanceWarning(event) {
  const l = event.lifecycle || {};
  const obs = ms(l.observed_at), eff = ms(l.effective_at), prop = ms(l.proposed_at);
  const firstSeen = [obs, prop].filter((x) => x != null && (l.proposal_public !== false || x === obs)).sort((a, b) => a - b)[0];
  if (eff == null) return { window_ms: null, reason: "effective_time_unknown" };
  if (firstSeen == null || firstSeen >= eff) return { window_ms: null, reason: event.cooldown_secs ? "cooldown_only" : "observed_after_effect" };
  return { window_ms: eff - firstSeen, evidence: l.proposal_public === false ? "observed_at" : "proposed_at", reason: null };
}

/**
 * Reassess one event's impact.
 * input: { event, at? (snapshot time; an event effective later is excluded), positions: [{ id, deployment_id, asset_category, account_mode, collateral, debt }],
 *          base_rules: { [deployment_id]: { liquidation_threshold, ltv, ... } },
 *          policy_revision, snapshot_id }
 * Returns { job_id, assessed: [...], excluded: [{ position_id, reason }], suspended: [...], alerts: [...] }.
 */
export function reassess({ event, positions, base_rules, policy_revision, snapshot_id, at = null, seen = new Set() }) {
  const job_id = "rsa_" + h(`${GOVERNED_CHANGE_VERSION}|${policy_revision}|${snapshot_id}|${event.id}`);
  const out = { version: GOVERNED_CHANGE_VERSION, job_id, policy_revision, snapshot_id, event_id: event.id, cause: cause(event),
    assessed: [], excluded: [], suspended: [], alerts: [] };
  for (const p of [...positions].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const why = exclusionFor(event, p, at);
    if (why) { out.excluded.push({ position_id: p.id, reason: why }); continue; }
    if (event.effective_version == null) { out.suspended.push({ position_id: p.id, reason: "effective_version_unknown" }); continue; }
    const base = base_rules[p.deployment_id];
    if (!base || base.liquidation_threshold == null) { out.suspended.push({ position_id: p.id, reason: "base_rule_unknown" }); continue; }
    const before = headroom(p.collateral, p.debt, event.old ?? base.liquidation_threshold);
    const after = headroom(p.collateral, p.debt, event.new);
    const row = { position_id: p.id, before: { lt: event.old ?? base.liquidation_threshold, ...before }, after: { lt: event.new, ...after },
      change: D.normalize(D.sub(after.value, before.value)) };
    out.assessed.push(row);
    if (after.status !== before.status && after.status !== "clear") {
      const alert_id = "gca_" + h(`${policy_revision}|${snapshot_id}|${event.id}|${p.id}`);
      if (!seen.has(alert_id)) {
        seen.add(alert_id);
        out.alerts.push({ id: alert_id, position_id: p.id, cause: out.cause, before: row.before, after: row.after,
          warning: advanceWarning(event), evidence_ids: [...(event.evidence_ids || [])] });
      }
    }
  }
  return out;
}

function exclusionFor(event, p, at) {
  if (!EFFECTIVE_STATUSES.includes(event.status)) return EXCLUSION.NOT_EFFECTIVE;
  const eff = ms(event.lifecycle?.effective_at);
  if (at != null && eff != null && eff > ms(at)) return EXCLUSION.NOT_EFFECTIVE;
  if (!THRESHOLD_PARAMETERS.includes(event.parameter)) return EXCLUSION.NOT_A_THRESHOLD_PARAMETER;
  if (event.deployment_id !== p.deployment_id) return EXCLUSION.DEPLOYMENT_UNCHANGED;
  if (event.asset_category && event.asset_category !== p.asset_category) return EXCLUSION.CATEGORY_UNCHANGED;
  if ((event.account_modes_excluded || []).includes(p.account_mode)) return EXCLUSION.ACCOUNT_MODE_EXCEPTION;
  return null;
}

function cause(e) {
  const l = e.lifecycle || {};
  return { event_id: e.id, deployment_id: e.deployment_id, parameter: e.parameter, old: e.old ?? null, new: e.new,
    effective_version: e.effective_version ?? null,
    times: { proposed_at: l.proposed_at ?? null, authorized_at: l.authorized_at ?? null, executed_at: l.executed_at ?? null,
      effective_at: l.effective_at ?? null, observed_at: l.observed_at ?? null } };
}

/**
 * A retracted event: the original report is kept untouched; a correction
 * links to it and carries the re-evaluation without the event.
 */
export function correctForRetraction(original, retraction, input) {
  const re = reassess({ ...input, event: { ...input.event, status: "retracted" } });
  return {
    original, // unchanged
    correction: { id: "gcc_" + h(`${original.job_id}|${retraction.id}`), corrects: original.job_id,
      retraction_id: retraction.id, reason: retraction.reason ?? null,
      withdrawn_alerts: original.alerts.map((a) => a.id), reevaluation: re },
  };
}

/**
 * Attribution of a headroom change when price and rule change together.
 * method "sequential": the order given (default price → rule) is applied step
 * by step. method "interaction": price effect at the old rule, rule effect at
 * the old price, and an explicit interaction term. Both reconcile exactly to
 * the total.
 */
export function attributeHeadroom({ units, debt, price_before, price_after, lt_before, lt_after }, { method = "sequential", order = ["price", "rule"] } = {}) {
  const H = (p, lt) => D.sub(D.mul(D.mul(units, p), lt), debt);
  const h0 = H(price_before, lt_before), h1 = H(price_after, lt_after);
  const total = D.sub(h1, h0);
  if (method === "interaction") {
    const price = D.sub(H(price_after, lt_before), h0);
    const rule = D.sub(H(price_before, lt_after), h0);
    const interaction = D.sub(D.sub(total, price), rule);
    return { method, total: D.normalize(total), components: { price: D.normalize(price), rule: D.normalize(rule), interaction: D.normalize(interaction) } };
  }
  const comps = {};
  let p = price_before, lt = lt_before, cur = h0;
  for (const step of order) {
    if (step === "price") p = price_after; else if (step === "rule") lt = lt_after; else throw new TypeError("unknown step " + step);
    const next = H(p, lt);
    comps[step] = D.normalize(D.sub(next, cur));
    cur = next;
  }
  return { method, order: [...order], total: D.normalize(total), components: comps };
}
