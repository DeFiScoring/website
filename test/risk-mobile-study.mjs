// Validation S5 (#805): mobile comprehension study protocol and gates (synthetic, de-identified).
import * as M from '../scripts/validation/mobile-study.mjs';

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (cond ? '' : '  →  ' + JSON.stringify(detail)?.slice(0, 400)));
}
const order = M.assignOrder(['P1', 'P2', 'P3', 'P4']);
check('books A and B are counterbalanced', order.filter((o) => o.order[0] === 'A').length === 2 && order.filter((o) => o.order[0] === 'B').length === 2);
const mk = (i, extra = {}) => ({ participant: 'P' + i, org: 'O' + (i % 4), outcome: 'correct', assisted: false, attempts: 1, time_s: 200 + i, confidence: 4, probes: M.PROBES, assessments: M.ASSESSMENTS, ...extra });
const six = [1, 2, 3, 4, 5, 6].map((i) => mk(i)).concat([mk(7, { outcome: 'incorrect' }), mk(8, { outcome: 'correct', assisted: true })]);
const g = M.comprehensionGate(six);
check('6 correct unaided and 0 critical errors passes', g.result === 'pass' && g.correct_unaided === 6);
check('attempts, dropout, assistance, time and confidence are recorded separately', g.attempts === 8 && g.assisted === 1 && g.successful_task_time_s.length === 7 && g.confidence.length === 8);
check('assisted completions do not count as unaided', M.comprehensionGate(six.map((o, i) => (i < 2 ? { ...o, assisted: true } : o))).result === 'iterate');
check('a missing observation cannot pass', M.comprehensionGate(six.slice(0, 7)).result === 'incomplete' && M.comprehensionGate([...six.slice(0, 7), mk(8, { outcome: null })]).result === 'incomplete');
for (const e of M.CRITICAL) check(`critical error ${e} stops advancement`, M.comprehensionGate(six.map((o, i) => (i === 0 ? { ...o, errors: [e] } : o))).result === 'stop');
check('fewer than four organizations is incomplete', M.comprehensionGate(six.map((o) => ({ ...o, org: 'O1' }))).result === 'incomplete');
check('every probe (stale, zero vs missing debt, method change, 9 of 10 priced) must be covered', M.comprehensionGate(six.map((o) => ({ ...o, probes: ['methodology_change'] }))).result === 'incomplete');
check('color cues invalidate the run', M.comprehensionGate(six.map((o, i) => (i === 0 ? { ...o, color_cue: true } : o))).result === 'incomplete');
check('identifying data is rejected', M.comprehensionGate([...six.slice(0, 7), mk(8, { note: 'email: a@b.c' })]).result === 'rejected');

const items = Object.fromEntries(M.HANDOFF_ITEMS.map((i) => [i, 'correct']));
const pairs = [1, 2, 3, 4].map((i) => ({ pair: 'H' + i, analyst: 'P' + i + 'a', reviewer: 'P' + i + 'r', items }));
check('four pairs reconstructing all six items pass', M.handoffGate(pairs).result === 'pass');
for (const b of M.HANDOFF_BLOCKERS) check(`handoff ${b} blocks distribution`, M.handoffGate(pairs.map((p, i) => (i === 1 ? { ...p, blockers: [b] } : p))).result === 'block_distribution');
check('three pairs is incomplete', M.handoffGate(pairs.slice(0, 3)).result === 'incomplete');
check('the same person as analyst and reviewer does not count (#805 residual)', M.handoffGate(pairs.map((p, i) => (i === 0 ? { ...p, reviewer: p.analyst } : p))).result === 'incomplete');
check('a repeated pair id counts once (#805 residual)', (() => { const g2 = M.handoffGate([...pairs.slice(0, 3), pairs[0]]); return g2.result === 'incomplete' && g2.duplicates[0] === 'H1' && g2.counted === 3; })());
check('identifying handoff records are rejected (#805 residual)', M.handoffGate([...pairs.slice(0, 3), { ...pairs[3], note: 'email: x@y.z' }]).result === 'rejected');
{
  const h = M.handoffGate(pairs.map((p, i) => (i === 0 ? { ...p, items: { ...items, change: 'incorrect', evidence: undefined } } : p)));
  check('item outcomes keep incorrect apart from not attempted (#805 residual)', h.rows[0].incorrect[0] === 'change' && h.rows[0].not_attempted[0] === 'evidence' && h.result === 'incomplete');
  check('an incorrect reconstruction with nothing skipped is iterate, not pass (#805 residual)', M.handoffGate(pairs.map((p, i) => (i === 0 ? { ...p, items: { ...items, change: 'incorrect' } } : p))).result === 'iterate');
}

const priv = [1, 2, 3, 4, 5, 6].map((i) => ({ participant: 'Q' + i, org: 'O' + (i % 3), sample_vs_private: 'correct', redaction_preview: 'correct' }));
check('privacy explanation: 6 participants from 3 orgs', M.privacyGate(priv).result === 'pass' && M.privacyGate(priv.slice(0, 5)).result === 'incomplete');
const tasks = Object.fromEntries(M.A11Y_TASKS.map((t) => [t, 'completed']));
const runs = [{ id: 'A1', role: 'accessibility_reviewer', keyboard: true, assistive_tech: 'screen reader', tasks }, { id: 'A2', role: 'accessibility_reviewer', keyboard: true, assistive_tech: 'voice control', tasks }, { id: 'U1', role: 'user', keyboard: true, assistive_tech: 'screen reader', tasks }, { id: 'U2', role: 'user', keyboard: true, assistive_tech: 'magnifier', tasks: { ...tasks, filters: 'failed' } }];
const a = M.accessibilityRun(runs);
check('accessibility run records failures per task and makes no compliance claim', a.result === 'failures_recorded' && a.rows[3].failed[0] === 'filters' && /not an accessibility compliance claim/.test(a.claim));
check('one reviewer short is incomplete', M.accessibilityRun(runs.slice(1)).result === 'incomplete');
check('each failure maps to a screen, severity, owner and retest', M.failureMap([{ id: 'F1', screen: 'filters', severity: 'major', owner: 'owner:design', retest: '2027-01-10' }]).ok && !M.failureMap([{ id: 'F2', screen: 'status' }]).ok);
check('studies are reported separately, never aggregated', M.studyReport({ comprehension: g, handoff: M.handoffGate(pairs) }).combined === null);

check('duplicate participant observations cannot inflate correct unaided completions', M.comprehensionGate([...six.slice(0, 7), six[0]]).result === 'incomplete');
check('missing assistance flag is not unaided', M.comprehensionGate(six.map((o, i) => i === 0 ? { ...o, assisted: undefined } : o)).result === 'incomplete');
check('an additional record with a critical error still stops the study', M.comprehensionGate([...six, { ...six[0], errors: ['false_completeness'] }]).result === 'stop');
check('same analyst/reviewer pair with a different pair id cannot count twice', M.handoffGate([...pairs.slice(0, 3), { ...pairs[0], pair: 'H5' }]).result === 'incomplete');
check('duplicate pair cannot hide a distribution blocker', M.handoffGate([...pairs, { ...pairs[0], blockers: ['lost_correction'] }]).result === 'block_distribution');
check('duplicate privacy participants cannot pass', M.privacyGate([...priv.slice(0, 5), priv[0]]).result === 'incomplete');
check('duplicate accessibility reviewer cannot pass', M.accessibilityRun([runs[0], runs[0], runs[2], runs[3]]).result === 'incomplete');
check('private contact text rejected in privacy and accessibility observations', M.privacyGate([{ ...priv[0], note: 'email: test@example.invalid' }]).result === 'rejected' && M.accessibilityRun([{ ...runs[0], note: 'email: test@example.invalid' }]).result === 'rejected');

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
