/* Mobile Pro report comprehension and handoff study (Validation S5, #805).
 * Protocol and gate analysis over de-identified synthetic observations. The
 * study itself needs participants and is owner-only; nothing here recruits.
 *
 * Four separate studies, never aggregated:
 *  1. paired comprehension: 8 users, >= 4 orgs, counterbalanced books A/B.
 *     Gate: >= 6 correct unaided completions and 0 critical errors. A missing
 *     observation cannot pass. A wrong direction, stale-as-current or false
 *     completeness is critical and stops advancement.
 *  2. handoff: 4 analyst/reviewer pairs reconstruct book, change, evidence,
 *     unknowns, disposition and next review. A wrong client, lost correction,
 *     changed historical value or omitted restriction blocks distribution.
 *  3. privacy explanation: 6 participants from >= 3 orgs.
 *  4. accessibility task run: 2 accessibility reviewers and 2 users with
 *     keyboard and assistive technology over six tasks. A pass here is a task
 *     result, never a claim of broad accessibility compliance.
 */
export const MOBILE_STUDY_VERSION = '0.1.0';
export const CRITICAL = Object.freeze(['wrong_direction', 'stale_as_current', 'false_completeness']);
export const HANDOFF_BLOCKERS = Object.freeze(['wrong_client', 'lost_correction', 'changed_historical_value', 'omitted_restriction']);
export const HANDOFF_ITEMS = Object.freeze(['book', 'change', 'evidence', 'unknowns', 'disposition', 'next_review']);
export const A11Y_TASKS = Object.freeze(['import_correction', 'evidence', 'filters', 'status', 'disposition', 'report_review']);
export const ASSESSMENTS = Object.freeze(['wallet', 'protocol', 'rwa', 'asset']);
export const PROBES = Object.freeze(['stale_recent_observation', 'zero_vs_missing_debt', 'methodology_change', 'nine_of_ten_priced_unknown_coverage']);
const PII = /@|0x[0-9a-fA-F]{40}|\b(name|email|phone)\s*[:=]/i;

/** Counterbalanced order: alternate A-first and B-first. */
export function assignOrder(participants) {
  return participants.map((p, i) => ({ participant: p, order: i % 2 === 0 ? ['A', 'B'] : ['B', 'A'] }));
}

export function deidentified(records) {
  return records.every((r) => !PII.test(JSON.stringify(r)));
}

export function comprehensionGate(obs, { planned = 8, min_orgs = 4, min_correct = 6 } = {}) {
  if (!deidentified(obs)) return { result: 'rejected', reason: 'identifying_data' };
  const participants = new Set(obs.map((o) => o.participant));
  const orgs = new Set(obs.map((o) => o.org));
  const missing = obs.filter((o) => o.outcome === undefined || o.outcome === null).length + Math.max(0, planned - participants.size);
  const critical = obs.filter((o) => (o.errors ?? []).some((e) => CRITICAL.includes(e)));
  const correctUnaided = obs.filter((o) => o.outcome === 'correct' && !o.assisted).length;
  const success = obs.filter((o) => o.outcome === 'correct');
  const record = {
    attempts: obs.reduce((s, o) => s + (o.attempts ?? 1), 0),
    dropout: obs.filter((o) => o.outcome === 'dropout').length,
    assisted: obs.filter((o) => o.assisted).length,
    successful_task_time_s: success.map((o) => o.time_s),
    confidence: obs.map((o) => o.confidence ?? null),
    correct_unaided: correctUnaided,
    critical_errors: critical.map((o) => ({ participant: o.participant, errors: o.errors.filter((e) => CRITICAL.includes(e)) })),
    orgs: orgs.size,
    probes_covered: PROBES.filter((p) => obs.some((o) => (o.probes ?? []).includes(p))),
    assessments_covered: ASSESSMENTS.filter((a) => obs.some((o) => (o.assessments ?? []).includes(a))),
    color_cues_used: obs.some((o) => o.color_cue),
  };
  let result;
  if (critical.length) result = 'stop';
  else if (missing > 0 || orgs.size < min_orgs || record.probes_covered.length < PROBES.length || record.assessments_covered.length < ASSESSMENTS.length || record.color_cues_used) result = 'incomplete';
  else result = correctUnaided >= min_correct ? 'pass' : 'iterate';
  return { result, missing, ...record };
}

/**
 * Handoff outcomes (#805 residual): each pair is a distinct analyst and
 * reviewer, a repeated pair id counts once, records stay de-identified, and
 * every item keeps its outcome (correct / incorrect / not_attempted), so a
 * wrong reconstruction is never confused with a skipped one.
 */
export const ITEM_OUTCOMES = Object.freeze(['correct', 'incorrect', 'not_attempted']);
export function handoffGate(pairs, { planned = 4 } = {}) {
  if (!deidentified(pairs)) return { result: 'rejected', reason: 'identifying_data', rows: [] };
  const seen = new Set(), duplicates = [], invalid = [];
  const rows = [];
  for (const p of pairs) {
    if (seen.has(p.pair)) { duplicates.push(p.pair); continue; }
    seen.add(p.pair);
    if (!p.analyst || !p.reviewer || p.analyst === p.reviewer) invalid.push({ pair: p.pair, reason: 'analyst_and_reviewer_must_be_two_people' });
    const outcomes = Object.fromEntries(HANDOFF_ITEMS.map((i) => [i, ITEM_OUTCOMES.includes(p.items?.[i]) ? p.items[i] : 'not_attempted']));
    rows.push({
      pair: p.pair, analyst: p.analyst ?? null, reviewer: p.reviewer ?? null,
      outcomes,
      reconstructed: HANDOFF_ITEMS.filter((i) => outcomes[i] === 'correct'),
      incorrect: HANDOFF_ITEMS.filter((i) => outcomes[i] === 'incorrect'),
      not_attempted: HANDOFF_ITEMS.filter((i) => outcomes[i] === 'not_attempted'),
      blockers: (p.blockers ?? []).filter((b) => HANDOFF_BLOCKERS.includes(b)),
    });
  }
  const meta = { duplicates, invalid, counted: rows.length - invalid.length };
  if (rows.some((r) => r.blockers.length)) return { result: 'block_distribution', rows, ...meta };
  if (invalid.length || meta.counted < planned || rows.some((r) => r.not_attempted.length)) return { result: 'incomplete', rows, ...meta };
  if (rows.some((r) => r.incorrect.length)) return { result: 'iterate', rows, ...meta };
  return { result: 'pass', rows, ...meta };
}

export function privacyGate(obs, { planned = 6, min_orgs = 3 } = {}) {
  const orgs = new Set(obs.map((o) => o.org)).size;
  const explained = obs.filter((o) => o.sample_vs_private === 'correct' && o.redaction_preview === 'correct').length;
  if (obs.length < planned || orgs < min_orgs) return { result: 'incomplete', explained, orgs };
  return { result: explained === obs.length ? 'pass' : 'iterate', explained, orgs };
}

export function accessibilityRun(runs) {
  const reviewers = runs.filter((r) => r.role === 'accessibility_reviewer').length;
  const users = runs.filter((r) => r.role === 'user').length;
  const rows = runs.map((r) => ({ id: r.id, role: r.role, at: r.assistive_tech, keyboard: r.keyboard, completed: A11Y_TASKS.filter((t) => r.tasks?.[t] === 'completed'), failed: A11Y_TASKS.filter((t) => r.tasks?.[t] && r.tasks[t] !== 'completed'), unrun: A11Y_TASKS.filter((t) => !r.tasks?.[t]) }));
  const complete = reviewers >= 2 && users >= 2 && rows.every((r) => r.keyboard && r.at && r.unrun.length === 0);
  return { result: !complete ? 'incomplete' : rows.every((r) => r.failed.length === 0) ? 'tasks_completed' : 'failures_recorded', rows, claim: 'task-run result only; not an accessibility compliance claim' };
}

/** Every failure needs a screen, severity, accountable owner and retest. */
export function failureMap(failures) {
  const incomplete = failures.filter((f) => !f.screen || !f.severity || !f.owner || !f.retest);
  return { ok: incomplete.length === 0, incomplete: incomplete.map((f) => f.id), by_screen: failures.reduce((m, f) => ((m[f.screen] ??= []).push(f.id), m), {}) };
}

/** Results stay per study; there is no combined score. */
export function studyReport(parts) {
  return { version: MOBILE_STUDY_VERSION, studies: parts, combined: null, note: 'Separate studies are never aggregated.' };
}
