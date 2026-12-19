/* Decision V3 (#834): one release decision per product and cohort.
 *
 * A single launch decision cannot approve networks, asset classes, rights and
 * AI features together. This module keeps a matrix of capabilities (personal
 * Pro reporting, advisor issue, institutional API, optional MCP and each
 * asset-class adapter), each with its own independent sign-off per gate, and
 * evaluates what a request may do.
 *
 * Rules:
 * - Each capability needs every gate (claims, readiness, data rights,
 *   freshness, user evidence, capacity, recovery) approved by someone other
 *   than its author, plus an off switch, rollback target, correction procedure
 *   and post-release measurement window.
 * - M0 and M1 are preserved; a change enables at most one reviewed class or
 *   integration beyond them.
 * - No external rating without the class gates, model review and validation.
 * - A planning-only change cannot start a trial, live activation, price
 *   change or purchase.
 * - Untested, failed and withdrawn are different states and all stay disabled.
 * - Missing mandatory evidence blocks the whole affected assessment.
 *
 * Pure functions over synthetic records. Nothing here enables a flag.
 */

import { writeFileSync as _write } from 'node:fs';
import { fileURLToPath as _path } from 'node:url';

export const MATRIX_VERSION = 'release-matrix/1';

export const PRODUCTS = ['personal_pro_report', 'advisor_issue', 'institutional_api', 'mcp'];
export const GATES = ['claims', 'readiness', 'data_rights', 'freshness', 'user_evidence', 'capacity', 'recovery'];
export const OPERATIONS = ['off_switch', 'rollback_target', 'correction_procedure', 'measurement_window'];
/** Gates a class adapter needs before any external rating (#527, #254). */
export const CLASS_GATES = ['class_gates', 'model_review', 'validation'];
export const STATES = ['untested', 'failed', 'withdrawn', 'rejected', 'qualified', 'released'];
/** Milestones kept whatever a change does. */
export const PRESERVED = ['M0', 'M1'];
const FORBIDDEN_FROM_PLANNING = ['trial', 'live_activation', 'price_change', 'purchase'];

const nonEmpty = (s) => typeof s === 'string' && s.trim().length > 0;
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** A gate passes only with an approval by someone other than its author. */
export function gateState(g) {
  if (!g || g.state === 'untested' || g.state == null) return 'untested';
  if (g.state === 'failed') return 'failed';
  if (g.state === 'withdrawn') return 'withdrawn';
  if (g.state !== 'approved') return 'untested';
  if (!nonEmpty(g.approved_by) || g.approved_by === g.author || !isDate(g.approved_on)) return 'not_independent';
  return 'approved';
}

/** State of one capability (product or class adapter) for one cohort. */
export function capabilityState(cap) {
  if (cap.withdrawn) return { state: 'withdrawn', reasons: [cap.withdrawn.reason ?? 'withdrawn'] };
  if (cap.rejection) return { state: 'rejected', reasons: [cap.rejection.reason] };
  const gates = cap.kind === 'class' ? [...GATES, ...CLASS_GATES] : GATES;
  const states = Object.fromEntries(gates.map((g) => [g, gateState(cap.gates?.[g])]));
  const failed = gates.filter((g) => states[g] === 'failed' || states[g] === 'withdrawn');
  const open = gates.filter((g) => !['approved', 'failed', 'withdrawn'].includes(states[g]));
  const ops = OPERATIONS.filter((o) => !nonEmpty(cap.operations?.[o]));
  if (failed.length) return { state: 'failed', reasons: failed.map((g) => `${g}:${states[g]}`), gates: states };
  if (open.length || ops.length) return { state: 'untested', reasons: [...open.map((g) => `${g}:${states[g]}`), ...ops.map((o) => `missing_${o}`)], gates: states };
  if (!nonEmpty(cap.signoff?.by) || !isDate(cap.signoff?.on) || cap.signoff?.cohort !== cap.cohort) {
    return { state: 'untested', reasons: ['no_signoff_for_cohort'], gates: states };
  }
  return { state: cap.released ? 'released' : 'qualified', reasons: [], gates: states };
}

/** Validate a proposed change against the matrix. */
export function checkChange(matrix, change) {
  const problems = [];
  if (change.planning_only) {
    const bad = (change.actions ?? []).filter((a) => FORBIDDEN_FROM_PLANNING.includes(a));
    if (bad.length) problems.push({ code: 'planning_only_cannot_activate', actions: bad });
  }
  for (const m of PRESERVED) if (!(change.preserves ?? []).includes(m)) problems.push({ code: 'milestone_not_preserved', milestone: m });
  const newly = (change.enable ?? []).filter((id) => {
    const cap = matrix.capabilities.find((c) => c.id === id);
    return cap && (cap.kind === 'class' || cap.kind === 'integration');
  });
  if (newly.length > 1) problems.push({ code: 'more_than_one_class_or_integration', enable: newly });
  for (const id of change.enable ?? []) {
    const cap = matrix.capabilities.find((c) => c.id === id);
    if (!cap) { problems.push({ code: 'unknown_capability', id }); continue; }
    const st = capabilityState(cap);
    if (st.state !== 'qualified' && st.state !== 'released') problems.push({ code: 'capability_not_qualified', id, state: st.state, reasons: st.reasons });
  }
  if (change.external_rating) {
    const cap = matrix.capabilities.find((c) => c.id === change.external_rating);
    const st = cap ? capabilityState(cap) : null;
    const missing = cap ? CLASS_GATES.filter((g) => gateState(cap.gates?.[g]) !== 'approved') : CLASS_GATES;
    if (!cap || cap.kind !== 'class' || missing.length || !['qualified', 'released'].includes(st.state)) {
      problems.push({ code: 'external_rating_without_class_gates', id: change.external_rating, missing });
    }
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Evaluate one assessment request for a product.
 * inputs: [{ id, restricted, mandatory, present }]. A missing mandatory input
 * blocks the whole assessment. Restricted inputs are excluded from a personal
 * report, and they stop a client issue and partner redistribution.
 */
export function evaluateRequest(matrix, req) {
  const cap = matrix.capabilities.find((c) => c.id === req.product && c.cohort === req.cohort);
  if (!cap) return { decision: 'blocked', reasons: ['no_capability_for_cohort'] };
  const st = capabilityState(cap);
  if (!['qualified', 'released'].includes(st.state)) return { decision: 'blocked', reasons: [`capability_${st.state}`, ...st.reasons] };
  const missingMandatory = req.inputs.filter((i) => i.mandatory && !i.present).map((i) => i.id);
  if (missingMandatory.length) return { decision: 'blocked', reasons: ['missing_mandatory_evidence'], missing: missingMandatory };
  const restricted = req.inputs.filter((i) => i.restricted && i.present).map((i) => i.id);
  if (req.redistribution === 'partner' && !cap.permits_partner_redistribution) {
    return { decision: 'stopped', reasons: ['partner_redistribution_unsupported'] };
  }
  if (restricted.length) {
    if (req.product === 'personal_pro_report' && !req.redistribution) {
      return { decision: 'permitted', excluded: restricted, reasons: ['restricted_inputs_excluded'], included: req.inputs.filter((i) => i.present && !i.restricted).map((i) => i.id) };
    }
    return { decision: 'stopped', reasons: ['restricted_inputs_in_issued_output'], restricted };
  }
  return { decision: 'permitted', excluded: [], reasons: [], included: req.inputs.filter((i) => i.present).map((i) => i.id) };
}

/** Before broader expansion: the evidence review in #834's last criterion. */
export const EXPANSION_EVIDENCE = ['repeat_use', 'willingness_to_continue', 'servicing_costs', 'transferability', 'open_safety_or_method_concerns'];
export function expansionReview(ev) {
  const missing = EXPANSION_EVIDENCE.filter((k) => !ev[k] || !nonEmpty(ev[k].location));
  const negative = (ev.negative_evidence ?? []);
  const problems = [];
  if (ev.negative_evidence_dropped) problems.push({ code: 'negative_evidence_dropped' });
  if (!ev.support_burden || ev.support_burden.measured !== true) problems.push({ code: 'support_burden_not_measured' });
  if (ev.open_safety_or_method_concerns?.count > 0) problems.push({ code: 'unresolved_safety_or_method_concern', count: ev.open_safety_or_method_concerns.count });
  return { ready: !missing.length && !problems.length, missing, problems, negative_evidence_kept: negative.length };
}

/** The matrix on this revision: every product and class untested, nothing enabled. */
export function seedMatrix() {
  const untested = Object.fromEntries(GATES.map((g) => [g, { state: 'untested' }]));
  const P = (id, cohort) => ({ id, kind: 'product', cohort, gates: untested, operations: {}, signoff: null, released: false, permits_partner_redistribution: false });
  return {
    version: MATRIX_VERSION, issue: 834, preserved: PRESERVED,
    capabilities: [
      P('personal_pro_report', 'pro_personal'),
      P('advisor_issue', 'pro_advisor'),
      P('institutional_api', 'institutional'),
      P('mcp', 'institutional'),
      { id: 'class:lending', kind: 'class', cohort: 'all', gates: { ...untested, ...Object.fromEntries(CLASS_GATES.map((g) => [g, { state: 'untested' }])) }, operations: {}, signoff: null, released: false },
    ],
    note: 'No product or class is qualified on this revision. Sign-offs are owner decisions (#898 R31).',
  };
}

export const MATRIX_PATH = 'docs/decisions/release-matrix.json';
/* node scripts/validation/release-matrix.mjs [--write]: print or write the seed matrix with each state. */
if (process.argv[1] && _path(import.meta.url) === process.argv[1]) {
  const m = seedMatrix();
  const out = { ...m, states: Object.fromEntries(m.capabilities.map((c) => [c.id, capabilityState(c).state])) };
  if (process.argv.includes('--write')) _write(MATRIX_PATH, JSON.stringify(out, null, 2) + '\n');
  console.log(JSON.stringify(out.states));
}
