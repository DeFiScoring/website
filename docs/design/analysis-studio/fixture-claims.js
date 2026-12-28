// The preview build verifies the redacted fixture with the same Worker rules.
import { verifyClaims, checkEditor, RISK_LEDGER_SCHEMA } from '../../../worker/lib/claim-verify.js';
import { SPECIALISTS } from '../../../assets/js/pro/analysis-studio-view.js';
const BOOK = 'book_north';
const CUTOFF = Date.parse('2026-12-15T12:00:00Z');
const BASIS = { unit: 'ratio', denominator: 'debt_value_usd', method: 'loan-health/1', as_of: CUTOFF };
const FLOW_BASIS = { unit: 'USD', denominator: 'book', method: 'flow-reconcile/1', as_of: CUTOFF };
const FLOW = { net: '17.4', internal_transfers: '200' };

function typedResults(tasks, rejected) {
  const ledger = { schema: RISK_LEDGER_SCHEMA, book_id: BOOK, cutoff: CUTOFF,
    loans: { 'P-02': { ...BASIS, hf: '0.8', evidence_refs: ['loan-P02-rev7'] } }, pnl: { ...FLOW_BASIS, ...FLOW, evidence_refs: ['flow-F07-rev7'] },
    sources: Object.fromEntries(['notice-1', 'notice-2'].map((id) => [id, { book_id: BOOK, allowed_use: true, as_of: CUTOFF - 3_600_000 }])),
    coverage_statement: 'Coverage: 2 of 3 loan scopes assessed.', abstentions: ['P-03 is missing a collateral price'] };
  const authored = {
    portfolio: [{ id: 'loan-P02', kind: 'health_factor', account_scope: 'P-02', book_id: BOOK, value: '0.8', direction: 'higher_is_safer', ...BASIS }],
    trade_flow: [{ id: 'flow-net', kind: 'net_pnl', book_id: BOOK, value: rejected ? '217.4' : '17.4', ...FLOW_BASIS }],
    source: [{ id: 'source-P02', kind: 'health_factor', account_scope: 'P-02', book_id: BOOK, value: '0.95', direction: 'higher_is_safer', sources: ['notice-2'], ...BASIS }],
  };
  const verification = verifyClaims(tasks.filter((t) => authored[t.task]).map((t) => ({ task: t.task, claims: authored[t.task] })), ledger);
  const supported = verification.results.filter((r) => r.class === 'supported');
  const narrative = tasks.some((t) => t.task === 'editor') ? checkEditor('', verification, {
    highlights: supported.map((r) => ({ task: r.task, claim_id: r.claim_id })),
  }) : null;
  const blocked = verification.blocked || !supported.length;
  return { status: blocked ? 'fallback' : 'complete',
    deterministic: 'The frozen book keeps the two loan scopes separate. P-03 remains unassessed.',
    narrative: narrative?.accepted ? narrative.text : null, narrative_digest: narrative?.accepted ? narrative.text_digest : null,
    verification: { ...verification, supported },
    tasks: tasks.map((t) => ({ task: t.task,
      state: blocked ? 'waived' : supported.some((c) => c.task === t.task) || t.task === 'editor' ? 'accepted' : 'contested' })),
  };
}

export function fixtureEvidence() {
  const cases = {};
  for (let selection = 1; selection < 8; selection++) {
    const chosen = SPECIALISTS.filter((_, i) => selection & (1 << i));
    const tasks = [...chosen, ...(chosen.length > 1 ? ['editor'] : [])].map((task) => ({ task }));
    for (const rejected of [false, true]) cases[`${tasks.map((t) => t.task).sort().join(',')}/${rejected}`] = typedResults(tasks, rejected);
  }
  return cases;
}
