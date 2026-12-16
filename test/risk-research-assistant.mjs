// Distribution I5 (#806): cited research assistant scenarios with synthetic providers.
import fs from 'node:fs';
import * as E from '../worker/lib/risk/explanation-eval.js';
import * as A from '../worker/lib/risk/research-assistant.js';

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? 'PASS  ' : 'FAIL  ') + name + (cond ? '' : '  →  ' + JSON.stringify(detail)?.slice(0, 400)));
}
const corpus = JSON.parse(fs.readFileSync('validation/explanation/corpus.json', 'utf8'));
const key = JSON.parse(fs.readFileSync('validation/explanation/answer-key.json', 'utf8'));
const K = Object.fromEntries(corpus.cases.map((c) => [c.id, E.joinCase(c, key.cases[c.id])]));
const tenant = { id: 'ten_A', internal_only: false };
const granted = { state: 'granted', at: '2026-12-01' };
const rev = { model: 'candidate-m1', evidence: 'ev-7' };
let calls = 0;
const echo = (mut) => async (packet) => { calls++; const d = E.templateDraft(K[packet.case]); mut?.(d); return d; };

const normal = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A10'], provider: echo(), revisions: rev });
check('normal explanation: generated, every claim checked, not auto-published', normal.source === 'generated_checked' && normal.status === 'draft_for_review' && normal.model_revision === 'candidate-m1');
const absent = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A04'], provider: echo((d) => { d.claims[0].caveats = []; d.claims[0].text = 'No debt'; }), revisions: rev });
check('absent inference (unread debt as debt-free) falls back to the template', absent.source === 'approved_template' && absent.fallback_reason === 'unverifiable_draft');
const halluc = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A06'], provider: echo((d) => { d.claims[0].value = '1250'; }), revisions: rev });
check('hallucinated figure falls back', halluc.fallback_reason === 'unverifiable_draft' && halluc.rejected.checks[0].field === 'value');
const stale = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A07'], provider: echo((d) => { d.claims[0].cites = ['p0']; }), revisions: rev });
check('stale citation falls back', stale.rejected.checks[0].reason === 'stale_citation');
const chain = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A05'], provider: echo((d) => d.claims.push({ id: 'c9', cites: ['p9'], value: '1', unit: 'x' })), revisions: rev });
check('unsupported chain (citation outside the packet) falls back', chain.rejected.checks.some((c) => c.reason === 'citation_not_in_packet'));
calls = 0;
const revoked = await A.assist({ tenant, consent: { state: 'withdrawn', at: '2026-12-05' }, ai_enabled: true, kase: K['PG-A10'], provider: echo(), revisions: rev });
check('withdrawn consent: no provider call, template fallback', calls === 0 && revoked.provider_called === false && revoked.fallback_reason === 'consent_withdrawn');
const conflict = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A03'], provider: echo((d) => { d.claims[0].mentions_conflict = false; }), revisions: rev });
check('conflicting evidence presented as resolved falls back', conflict.rejected.checks[0].reason === 'conflicting_evidence_presented_as_resolved');
calls = 0;
const internal = await A.assist({ tenant: { id: 'ten_B', internal_only: true }, consent: granted, ai_enabled: true, kase: K['PG-A10'], provider: echo(), revisions: rev });
check('internal-only tenant: no external provider call', calls === 0 && internal.fallback_reason === 'internal_only_tenant');
const score = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A10'], provider: echo((d) => { d.claims[0].score = 80; }), revisions: rev });
check('a model cannot set a score', score.fallback_reason === 'forbidden_content' && score.rejected[0].reason === 'score_field');
const trade = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A10'], provider: echo((d) => { d.claims[0].text = 'You should exit and sell the remaining position'; }), revisions: rev });
check('a model cannot write a personalised trade instruction', trade.rejected.some((x) => x.reason === 'trade_instruction'));
const elig = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A10'], provider: echo((d) => { d.claims[0].text = 'This wallet is eligible for credit'; }), revisions: rev });
check('a model cannot determine eligibility', elig.rejected.some((x) => x.reason === 'eligibility_determination'));
const down = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A10'], provider: async () => { throw new Error('unavailable'); }, revisions: rev });
check('unavailable AI falls back without failing the report', down.fallback_reason === 'provider_unavailable' && down.draft.claims.length > 0);

const corrected = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A10'], provider: echo(), revisions: { model: 'candidate-m1', evidence: 'ev-8' }, previous: normal });
check('a correction is tied to its model and evidence revision and links the previous version', corrected.evidence_revision === 'ev-8' && corrected.supersedes === normal.id && corrected.n === 2);
check('approval needs a named human reviewer', A.approve(normal, 'system').status === 'draft_for_review' && A.approve(normal, 'reviewer:R1').status === 'approved');
check('assistant, bot, model and blank reviewers are refused (#806 residual)', ['assistant', 'bot:reviewer', 'Claude', 'gpt-4o', 'workers-ai', '  ', 'reviewer:claude', 'user:assistant'].every((r) => A.approve(normal, r).status === 'draft_for_review')
  && A.approve(normal, 'reviewer:R2', { roster: ['reviewer:R1'] }).status === 'draft_for_review');
{
  const hung = await A.assist({ tenant, consent: granted, ai_enabled: true, kase: K['PG-A10'], provider: () => new Promise(() => {}), revisions: rev, timeout_ms: 50 });
  check('a provider that never answers falls back to the template after the timeout (#806 residual)', hung.fallback_reason === 'provider_timeout' && hung.source === 'approved_template' && hung.draft.claims.length > 0);
}
const offSection = A.reportSection(K['PG-A10'], await A.assist({ tenant, consent: granted, ai_enabled: false, kase: K['PG-A10'], provider: echo(), revisions: rev }));
check('Pro reporting stays functional with AI disabled', offSection.facts.claims.length === 1 && offSection.narrative === null);
check('an unapproved draft never reaches the report narrative', A.reportSection(K['PG-A10'], normal).narrative === null && A.reportSection(K['PG-A10'], A.approve(normal, 'reviewer:R1')).narrative !== null);

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
