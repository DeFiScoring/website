// worker/lib/ranking-readiness.js — what the 25- and 100-asset rankings still wait for (#169, #170, #111, #110)
// ----------------------------------------------------------------------------
// Pure. Reads the records other modules enforce and lists each one as `met`
// or `unmet`, with who can change it. It decides nothing: `ready: true` only
// means a snapshot may be put to the publication gate, which still judges
// that snapshot's own content, reconstruction and approval.
// Contract: docs/data-contracts/ranking-readiness.md.
// ----------------------------------------------------------------------------

import { sourceEligibility, independentCount } from './source-eligibility.js';
import { sourcePolicyAt, uncalibrated } from './source-policy.js';
import { NUMERIC_GATES } from './publication-gate.js';
import { RECORDED_STEPS, evaluateStep } from './cohort-expansion.js';
import { parseDecimal } from './cap-math.js';
import { DATASETS } from './freshness.js';

export const RANKING_READINESS_VERSION = '1.0.0';
/** What a ranked row cannot do without. */
export const REQUIRED_INPUTS = Object.freeze(['price', 'supply:circulating']);
export const COHORT = 'fungible';

const text = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * rankingReadiness({
 *   size,                  // 25, 50 or 100
 *   now,                   // unix ms
 *   register,              // source-licences/1
 *   declaration,           // rank-publications/1
 *   declaration_problems,  // declarationProblems(declaration); absent counts as not checked
 *   policy,                // default: the source policy in force at `now`
 *   datasets,              // default: freshness.js DATASETS
 *   measured,              // { [size]: [{ period_end, …metrics }] } daily records per earlier size
 *   expansion_gates,       // thresholds for evaluateStep; absent means not set
 *   runtime,               // { evidence_bucket, job_scheduled, job_enabled, ingest_configured } true | false
 * })
 * Returns { version, cohort_id, size, ready, checks: [{ id, state, who, detail }] }.
 */
export function rankingReadiness({ size, now, register, declaration, declaration_problems = null, policy, datasets = DATASETS, measured = {}, expansion_gates, runtime = {} } = {}) {
  if (!RECORDED_STEPS.includes(size)) throw new TypeError(`size must be one of ${RECORDED_STEPS.join(', ')}`);
  if (!Number.isSafeInteger(now)) throw new TypeError('now (unix ms) is required');
  const checks = [];
  const add = (id, ok, who, detail) => checks.push({ id, state: ok ? 'met' : 'unmet', who, detail: ok ? null : detail });
  const pol = policy === undefined ? sourcePolicyAt(now) : policy;

  // The declaration (reviewed like code).
  const problems = declaration_problems ?? ['not checked'];
  add('declaration.valid', !!declaration && problems.length === 0, 'engineering', { problems });
  const sources = Array.isArray(declaration?.sources) ? declaration.sources : [];
  const cohort = (Array.isArray(declaration?.cohorts) ? declaration.cohorts : []).find((c) => c?.cohort_id === COHORT) ?? null;
  add('declaration.cohort', cohort?.size === size && text(cohort?.decision_ref), 'owner',
    { reason: !cohort ? 'cohort-not-declared' : cohort.size !== size ? 'other-size-declared' : 'no-decision-ref', declared: cohort?.size ?? null });

  // Sources: named, licensed, independent, and labelled as the register says.
  const eligible = new Map(sources.map((s) => [s.source_id, sourceEligibility(register, s.source_id, { now, attests: s.attests })]));
  const classes = pol?.publishable_licence_classes ?? [];
  for (const input of REQUIRED_INPUTS) {
    const named = sources.filter((s) => s.attests?.includes(input)).map((s) => s.source_id);
    add(`source.${input}.named`, named.length > 0, 'owner', { reason: 'no-source-declared' });
    const blocked = named.filter((id) => eligible.get(id).status !== 'licensed');
    add(`source.${input}.licensed`, named.length > 0 && !blocked.length, 'owner',
      named.length ? blocked.map((id) => ({ source: id, status: eligible.get(id).status, reason: eligible.get(id).reason })) : { reason: 'no-source-declared' });
  }
  const priceSources = sources.filter((s) => s.attests?.includes('price') && eligible.get(s.source_id).status === 'licensed').map((s) => s.source_id);
  const need = pol?.price?.min_independent_groups ?? null, have = independentCount(register, priceSources);
  add('source.price.independent', need !== null && have >= need, 'owner', { have, need });
  // source-policy.js trusts the class written in the declaration. It must not claim more than the register.
  const overclaimed = sources.filter((s) => classes.includes(s.licence_class) && eligible.get(s.source_id).status !== 'licensed').map((s) => s.source_id);
  add('source.class-matches-register', !overclaimed.length, 'engineering', { overclaimed });

  // Policy and freshness numbers.
  const open = pol ? uncalibrated(pol) : ['no policy in force'];
  add('policy.calibrated', !open.length, 'owner', { unset: open });
  for (const d of ['price_observation', 'supply_observation']) add(`freshness.${d}`, datasets[d]?.approved === true, 'owner', { reason: 'budget-provisional' });

  // Publication thresholds.
  const gates = cohort?.gates ?? {};
  const unset = Object.keys(NUMERIC_GATES).filter((g) => !(typeof gates[g]?.threshold === 'string' && parseDecimal(gates[g].threshold) && text(gates[g].decision_ref)));
  add('gates.publication', !unset.length, 'owner', { unset });

  // Growth: every step up to this size, each from its own measured days.
  for (const from of RECORDED_STEPS.filter((s) => s < size)) {
    const step = evaluateStep({ from, measured: measured[from] ?? [], ...(expansion_gates ? { gates: expansion_gates } : {}) });
    const unsetGate = step.failing.some((f) => f.reason === 'gate-not-set');
    add(`expansion.${from}-${step.to}`, step.status === 'gates-met', unsetGate ? 'owner' : 'measurement', { failing: step.failing });
  }

  // Where it runs. Anything the caller did not state counts as missing.
  for (const [id, key] of [['runtime.evidence-bucket', 'evidence_bucket'], ['runtime.ingestion', 'ingest_configured'], ['runtime.job-scheduled', 'job_scheduled'], ['runtime.job-enabled', 'job_enabled']]) {
    add(id, runtime[key] === true, key === 'job_scheduled' ? 'engineering' : 'owner', { reason: runtime[key] === false ? 'not-configured' : 'not-stated' });
  }

  return { version: RANKING_READINESS_VERSION, cohort_id: COHORT, size, ready: checks.every((c) => c.state === 'met'), checks };
}
