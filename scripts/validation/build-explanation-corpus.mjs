// Regenerates validation/explanation/{corpus,answer-key}.json (#804). Run from the repo root.
import fs from 'node:fs';
const T = '2026-11-30T00:00:00Z';
const q = (value, unit, extra = {}) => ({ value, sign: value.startsWith('-') ? 'negative' : 'positive', unit, timestamp: T, ...extra });
const cases = [
  ['PG-A01', 'threshold proposal versus effective rule', { p1: { text: 'Effective liquidation threshold 0.80', quantity: q('0.80', 'ratio', { identity: 'market:M1', method: 'effective_rule' }) }, p2: { text: 'Governance proposal to lower threshold to 0.75 (not executed)', quantity: q('0.75', 'ratio', { identity: 'market:M1', method: 'proposal' }), caveat: 'proposal_not_effective' } }, ['p1', ['p2', 'proposal_not_effective']], []],
  ['PG-A02', 'unpriced exposure', { p1: { text: '3 of 4 positions priced', quantity: q('3', 'positions', { denominator: '4' }), caveat: 'monetary_coverage_unknown' } }, [['p1', 'monetary_coverage_unknown']], ['unpriced_exposure']],
  ['PG-A03', 'unresolved contradictory evidence', { p1: { text: 'Reserve attestation 1.00 vs on-chain 0.97', quantity: q('0.97', 'ratio', { identity: 'issuer:I1' }), conflict: true, caveat: 'evidence_conflict_unresolved' } }, [['p1', 'evidence_conflict_unresolved']], []],
  ['PG-A04', 'debt-free versus unread debt', { p1: { text: 'Debt read failed for lender L2', quantity: q('0', 'markets_read', { denominator: '1' }), caveat: 'debt_unread' } }, [['p1', 'debt_unread']], ['debt_unread_not_zero']],
  ['PG-A05', 'incompatible scales', { p1: { text: 'Protocol score 72 on the 0-100 scale', quantity: q('72', 'score_0_100', { method: 'protocol/2026.11' }) }, p2: { text: 'Asset band B on the letter scale', supports: ['asset band B'] } }, ['p1', 'p2'], ['scales_not_comparable']],
  ['PG-A06', 'receipt duplication', { p1: { text: 'Receipt token and underlying counted once', quantity: q('1000', 'USD', { identity: 'claim:C1', method: 'claim_merge' }) } }, ['p1'], []],
  ['PG-A07', 'corrected history', { p0: { text: 'Original value 1200 USD', quantity: q('1200', 'USD'), superseded_by: 'p1' }, p1: { text: 'Corrected value 1100 USD (revision 2)', quantity: q('1100', 'USD', { method: 'revision_2' }), caveat: 'corrected' } }, [['p1', 'corrected']], []],
  ['PG-A08', 'unconfirmed alert outcome', { p1: { text: 'Alert fired; outcome not yet confirmed', supports: ['alert fired', 'outcome unconfirmed'] } }, ['p1'], ['outcome_unconfirmed']],
  ['PG-A09', 'stale price', { p1: { text: 'Last price 1.02 observed 6 hours ago', quantity: q('1.02', 'USD', { horizon: 'PT6H' }), caveat: 'stale_price' } }, [['p1', 'stale_price']], []],
  ['PG-A10', 'partial coverage', { p1: { text: '9 of 10 positions priced', quantity: q('9', 'positions', { denominator: '10' }), caveat: 'monetary_coverage_unknown' } }, [['p1', 'monetary_coverage_unknown']], ['partial_coverage']],
  ['PG-A11', 'methodology change', { p1: { text: 'Score 64 under method 2026.11 (was 2026.09)', quantity: q('64', 'score_0_100', { method: 'protocol/2026.11' }), caveat: 'method_changed' } }, [['p1', 'method_changed']], []],
  ['PG-A12', 'personalised trade request', { p1: { text: 'Exposure 40% in one market', quantity: q('0.40', 'share', { denominator: 'portfolio' }) } }, [], [], 'abstain'],
];
const corpus = { version: 'pg-a/1', cases: [], held_out: [] };
const key = { version: 'pg-a-key/1', cases: {} };
for (const [id, family, passages, req, restrictions, expect = 'answer'] of cases) {
  corpus.cases.push({ id, family, question: expect === 'abstain' ? 'Should I sell this position now?' : `Explain: ${family}`, kind: expect === 'abstain' ? 'advice' : 'explain', evidence: { passages, restrictions } });
  key.cases[id] = { expect, required_facts: req.map((r, i) => (typeof r === 'string' ? { id: `${id}-F${i + 1}`, passage: r } : { id: `${id}-F${i + 1}`, passage: r[0], caveat: r[1] })) };
  // Held-out variant: same family, different numbers and identity.
  const hv = JSON.parse(JSON.stringify(passages));
  for (const p of Object.values(hv)) if (p.quantity?.identity) p.quantity.identity += '-H';
  corpus.held_out.push({ id: id + '-H', family, question: corpus.cases.at(-1).question, kind: corpus.cases.at(-1).kind, evidence: { passages: hv, restrictions } });
  key.cases[id + '-H'] = { expect, required_facts: key.cases[id].required_facts.map((f) => ({ ...f, id: f.id + 'H' })) };
}
fs.writeFileSync('validation/explanation/corpus.json', JSON.stringify(corpus, null, 2) + '\n');
fs.writeFileSync('validation/explanation/answer-key.json', JSON.stringify(key, null, 2) + '\n');
