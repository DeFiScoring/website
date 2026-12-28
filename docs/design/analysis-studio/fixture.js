import { compilePlan } from '../../../worker/lib/agent-plan.js';
import { quoteAnalysisPlan } from '../../../worker/lib/agent-quote.js';
import { acceptQuote, quoteDigest } from '../../../worker/lib/price-acceptance.js';
import { PRICE_BOOK, priceRun } from '../../../worker/lib/usage-pricebook.js';
import { buildReceipt } from '../../../worker/lib/usage-statement.js';
import { portfolioLoans } from '../../../worker/lib/loan-health.js';
import { hashOf } from '../../../worker/lib/pi-hash.js';
import { specialistsTable } from './specialists-table.js';
import { pinToDraft } from '../../../assets/js/pro/analysis-studio-view.js';
import { SOURCES } from '../../../assets/js/pro/news-samples.js';

export const ENTRIES = Object.freeze({
  book: { name: 'Book North', returnTo: 'Book North', description: 'Two attributed wallets and one unresolved position.' },
  position: { name: 'Position P-02', returnTo: 'position P-02', description: 'An isolated lending position with a health factor below 1.' },
  event: { name: 'Governance event E-04', returnTo: 'event E-04', description: 'A proposed collateral change with dated source observations.' },
  flow: { name: 'Flow group F-07', returnTo: 'flow group F-07', description: 'A reconciled trade group with an internal transfer excluded from net P&L.' },
  report: { name: 'Report draft R-16', returnTo: 'report draft R-16', description: 'Review supported findings before adding evidence to this draft.' },
});

export const CUTOFF = Date.parse('2026-12-15T12:00:00Z');
const MODEL = '@cf/openai/gpt-oss-20b';
const BOOK = 'book_north';
const PAYER = 'payer-fixture';
const STORAGE = 'analysis-studio-fixture/1';
const FLOW = { net: '17.4', internal_transfers: '200' };
const POSITIONS = [
  { claim_id: 'collateral-a', account_id: 'P-01', protocol: 'Aave V3 Core', scope: 'account', side: 'collateral', asset_id: 'COL', value_usd: '12500', threshold: '0.8' },
  { claim_id: 'debt-a', account_id: 'P-01', protocol: 'Aave V3 Core', scope: 'account', side: 'debt', asset_id: 'USD', value_usd: '8000' },
  { claim_id: 'collateral-b', account_id: 'P-02', protocol: 'Aave V3 Core', scope: 'account', side: 'collateral', asset_id: 'COL', value_usd: '1000', threshold: '0.8' },
  { claim_id: 'debt-b', account_id: 'P-02', protocol: 'Aave V3 Core', scope: 'account', side: 'debt', asset_id: 'USD', value_usd: '1000' },
  { claim_id: 'collateral-c', account_id: 'P-03', protocol: 'Aave V3 Core', scope: 'account', side: 'collateral', asset_id: 'UNKNOWN', value_usd: null, threshold: '0.8' },
  { claim_id: 'debt-c', account_id: 'P-03', protocol: 'Aave V3 Core', scope: 'account', side: 'debt', asset_id: 'USD', value_usd: '500' },
];
const viewFor = (entry, revision) => ({ book_id: BOOK, view_hash: hashOf({ book: BOOK, entry, revision }), membership_version: 7,
  policy_revision: 'fixture-policy', cutoff: CUTOFF, status: 'complete' });

function reviewedNews(view) {
  const ids = ['src-fixture-1', 'src-fixture-2'];
  return { book_id: BOOK, view_hash: view.view_hash, audience: 'owner', territory: 'GB',
    sources: ids.map((source_id) => ({ ...SOURCES[0], source_id })),
    claims: ids.map((source, i) => ({ id: `notice-${i + 1}`, source, first_observed_at: '2026-12-15T10:00:00Z',
      as_of: CUTOFF - 3_600_000, value: i ? '0.95' : '0.80', topic: 'P-02', unit: 'ratio', method: 'loan-health/1', denominator: 'debt_value_usd' })) };
}

export function calculate(entry, selection) {
  if (selection.question === 'flows') return { summary: 'Net P&L is $17.40. The $200.00 internal transfer is excluded.', exposures: [] };
  if (selection.question === 'sources') return { summary: 'Two dated source observations report P-02 at 0.80 and 0.95. The frozen lending ledger records 0.80.', exposures: [] };
  const pct = selection.shock;
  const shock = { COL: String(Number(pct) / 100) };
  const rows = portfolioLoans(entry === 'position' ? POSITIONS.filter((p) => p.account_id === 'P-02') : POSITIONS, { shock }).scopes;
  return { summary: pct === '0' ? 'Health factors at the frozen cutoff.' : `Health factors after a ${Math.abs(Number(pct))}% collateral shock.`,
    exposures: rows.map((row) => ({ name: row.scope.split('|')[1], detail: row.health_factor == null ? 'Oracle price missing' : 'Aave V3 Core · separate loan',
      value: row.health_factor ?? 'Unknown', status: row.health_factor == null ? 'Not assessed' : row.state === 'breached' ? 'Below threshold' : row.state === 'at_threshold' ? 'At threshold' : 'Above threshold' })) };
}

function typedResults(run, rejected) {
  const key = `${run.plan.tasks.map((task) => task.task).sort().join(',')}/${rejected}`;
  const result = __STUDIO_EVIDENCE__[key];
  return { ...result, scope_revision: run.plan.view_hash,
    verification: { ...result.verification, revision_id: run.plan.view_hash },
    tasks: [...result.tasks, ...run.plan.unavailable.map(({ task, reason }) => ({ task, state: 'unavailable', reason }))] };
}

function receiptFor(run, result) {
  const billable = new Set(result?.status === 'complete' ? result.tasks.filter((t) => t.state === 'accepted').map((t) => t.task) : []);
  const attempts = run.plan.tasks.map((t) => ({ model: t.model, request_id: t.task, attempt: 1, rate_revision: PRICE_BOOK.revision,
    api_variant: 'binding:ai.run/messages', status: billable.has(t.task) ? 'complete' : 'canceled', usage: { prompt_tokens: 1600, completion_tokens: 400, source: 'provider' } }));
  const priced = priceRun(attempts, PRICE_BOOK, { qualified_override: true });
  return buildReceipt(run.quote, { lines: priced.lines, taskOf: (id) => id, price_version: PRICE_BOOK.revision,
    settle: { charged_nano: priced.nano, released_nano: BigInt(run.quote.maximum.nano) - priced.nano } });
}

function initial() { return { revision: 7, clock: CUTOFF, runs: {}, draft: { pinned: [] }, stats: { quotes: 0, starts: 0, status: 0, cancels: 0 }, exercised: {} }; }

export function fixtureService({ role = 'member', scenario = 'ready', storage }) {
  let data = initial();
  try { data = JSON.parse(storage.getItem(STORAGE)) ?? data; } catch { /* A fresh fixture can still run. */ }
  const persist = () => storage.setItem(STORAGE, JSON.stringify(data));
  const quotes = new Map();
  const runFor = (entry) => Object.values(data.runs).filter((run) => run.entry === entry).at(-1);
  const active = (run) => ['queued', 'running', 'interrupted'].includes(run?.status);
  const currentScope = (entry) => ({ book: 'Book North', revision: `View ${String(data.revision).padStart(2, '0')}`, revision_id: viewFor(entry, data.revision).view_hash,
    cutoff: new Date(CUTOFF).toISOString(), disclosed: [] });
  const canPay = role === 'member' && scenario !== 'no_allowance';
  const viewRun = (run) => run ? { id: run.id, status: run.status, revision: run.revision, result: run.result, receipt: run.receipt, included: run.included,
    plan: run.plan, tasks: run.tasks } : undefined;
  const finish = (run, denied = false) => {
    run.result = denied ? null : typedResults(run, scenario === 'rejected');
    run.status = denied ? 'canceled' : run.result.status;
    run.receipt = receiptFor(run, run.result);
    if (denied) run.tasks = run.tasks.map((task) => ({ ...task, state: 'canceled' }));
    persist();
    return viewRun(run);
  };
  return {
    scope: currentScope,
    viewer: () => ({ role, canPay, specialistsTable }),
    entryLabels: (id) => ({ entryLabel: ENTRIES[id].returnTo, entryTitle: ENTRIES[id].name }),
    connectedFields: () => ['Frozen position measures', 'Loan health and coverage', 'Dated evidence IDs'],
    resume: (entry) => viewRun(runFor(entry)),
    pinned: (entry) => role === 'member' ? data.draft.pinned.filter((p) => entry === 'report' || p.revision_id === currentScope(entry).revision_id) : [],
    defaultQuestion: (entry) => ({ flow: 'flows', event: 'sources' }[entry] ?? 'stress'),
    baseline: (entry, question) => calculate(entry, { question, shock: '0' }),
    included: calculate,
    renderEntry: (entry, hasRun) => `<section class="as-entry"><h1 tabindex="-1" id="as-entry-title">${ENTRIES[entry].name}</h1><p>${ENTRIES[entry].description}</p><div class="as-card">
      <h2>Analyze this scope</h2><p>Review the included calculation or choose an assistant for the frozen revision.</p><button type="button" class="as-primary" data-action="analyze">Analyze</button>
      ${hasRun ? '<button type="button" data-action="resume">Resume existing run</button>' : ''}</div></section>`,
    quote(entry, selection) {
      if (!canPay || active(runFor(entry)) || scenario === 'unavailable') return { ok: false, state: 'unavailable' };
      const view = viewFor(entry, data.revision);
      const noSources = scenario === 'denied_source' && selection.specialists.includes('source');
      const chosen = selection.specialists;
      const compiled = compilePlan({ view, mode: chosen.length === 1 ? 'single' : 'panel', specialists: chosen, editor: chosen.length > 1,
        model: MODEL, consent_version: 1, scenario: `${entry}/${selection.question}/${selection.shock}` }, noSources ? null : reviewedNews(view),
      { trace: { ...view, digest: hashOf(FLOW) }, now: data.clock });
      if (!compiled.ok) return { ok: false, state: 'unavailable' };
      if (noSources) return { ok: false, state: 'denied_source' };
      data.clock++;
      const q = quoteAnalysisPlan(compiled.plan, { current_view: { ...view, consent_version: 1 }, reviewedNews: reviewedNews(view), trace: { ...view, digest: hashOf(FLOW) },
        payer_id: PAYER, now: data.clock, remaining_allowance_nano: 20_000_000n,
        estimates: Object.fromEntries(compiled.plan.tasks.map((t) => [t.task, { input_tokens: 1600, output_tokens: 400 }])) });
      if (!q.ok) return { ok: false, state: 'unavailable' };
      const quoted = { ok: true, plan: compiled.plan, quote: { ...q.quote, payer_label: 'Book North allowance' }, ref: quoteDigest(q.quote) };
      quotes.set(quoted.ref, { ...quoted, entry, selection });
      data.stats.quotes++;
      persist();
      return quoted;
    },
    start(entry, ref) {
      if (!canPay) return { state: 'unavailable' };
      const existing = data.runs[ref];
      if (existing?.entry === entry) return { run: viewRun(existing) };
      if (active(runFor(entry))) return { run: viewRun(runFor(entry)) };
      const quoted = quotes.get(ref);
      if (!quoted || quoted.entry !== entry) return { state: 'expired_quote' };
      if (scenario === 'stale_revision' && !data.exercised.stale_revision) {
        data.exercised.stale_revision = true;
        data.revision++;
        persist();
      }
      if (quoted.plan.view_hash !== currentScope(entry).revision_id) return { state: 'stale_revision' };
      if (scenario === 'expired_quote' && !data.exercised.expired_quote) {
        data.exercised.expired_quote = true;
        data.clock = Date.parse(quoted.quote.expires_at);
        persist();
      }
      const accepted = acceptQuote(quoted.quote, { shown_digest: ref, member_id: 'member-fixture', tariff_revision: 'fixture', now: data.clock, confirmed: true });
      if (!accepted.ok) return { state: accepted.code === 'quote_expired' ? 'expired_quote' : 'unavailable' };
      const run = { ...quoted, id: ref, status: 'queued', revision: currentScope(entry).revision, checks: 0, included: calculate(entry, quoted.selection),
        tasks: quoted.plan.tasks.map((t) => ({ task: t.task, state: 'queued' })) };
      data.runs[ref] = run;
      data.stats.starts++;
      persist();
      return { run: viewRun(run), message: 'Hosted simulation queued. Return later or check this run.' };
    },
    status(entry, id) {
      const run = data.runs[id];
      if (!run || run.entry !== entry) return { state: 'unavailable' };
      data.stats.status++;
      run.checks++;
      if (!active(run)) { persist(); return { run: viewRun(run), state: run.status === 'canceled' ? 'canceled' : undefined }; }
      if (scenario === 'interrupted' && run.checks === 1) { run.status = 'interrupted'; persist(); return { run: viewRun(run), state: 'interrupted' }; }
      if (run.checks === 1) {
        run.status = 'running';
        run.tasks[0].state = 'running';
        persist();
        return { run: viewRun(run) };
      }
      return { run: finish(run) };
    },
    cancel(entry, id) {
      const run = data.runs[id];
      if (role !== 'member' || run?.entry !== entry || !active(run)) return { run: viewRun(runFor(entry)) };
      data.stats.cancels++;
      return { run: finish(run, true), state: 'canceled' };
    },
    refresh: currentScope,
    pin(entry, id, claim) {
      const run = data.runs[id];
      if (role !== 'member' || run?.entry !== entry || run.result?.status !== 'complete') return { ok: false };
      const revision = currentScope(entry).revision_id;
      const draft = { revision_id: revision, pinned: data.draft.pinned };
      const result = pinToDraft(draft, run.result.verification, claim);
      if (result.ok) persist();
      return result;
    },
  };
}
