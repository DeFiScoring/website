// worker/lib/usage-reconcile.js — provider usage against customer receipts (#857, #859).
// ----------------------------------------------------------------------------
// Steps 1–4 of the gross-to-invoice protocol in
// docs/data-contracts/workers-ai-usage.md, as one pure function over:
//
//   provider_rows  the provider's per-request usage for the window
//                  { request_id, attempt, model, prompt_tokens, completion_tokens, neurons }
//   receipts       the adapter's receipts, each tagged with the ledger key of
//                  its run: { job_key, request_id, attempt, model, status, usage, rate_revision }
//   ledger         the payer's PayerLedger (captures and refunds by job)
//   books          the price books by revision (immutable, usage-pricebook.js)
//
// For every captured job the charge is recomputed from the provider's counts at
// the job's own revision and tariff multiplier. Any of these freezes paid
// dispatch for the payer (with `apply: true`), because the customer could be
// charged for usage the provider did not record, or charged a different amount:
//
//   token_mismatch                 receipt counts differ from the provider's
//   charged_without_provider_row   a captured job has a billable receipt the provider never reported
//   unusable_provider_row          a billable receipt refers to a conflicting, invalid or wrong-model row
//   charge_mismatch                captured amount differs from the recomputation
//   unknown_revision               the job names a revision no book holds
//
// Reported but not frozen (no customer effect):
//   provider_row_without_receipt   vendor cost we absorbed; never billed afterwards
//   neuron_difference              recomputed neurons differ from the provider's by more than 1%
//
// Amounts are integer nano-USD. Nothing here calls a provider or moves money.
// ----------------------------------------------------------------------------

import { priceRun, validTokenCount } from './usage-pricebook.js';
import { expectedNeurons } from './ai-adapter.js';
export { expectedNeurons } from './ai-adapter.js';

const FREEZING = new Set(['token_mismatch', 'charged_without_provider_row', 'unusable_provider_row', 'charge_mismatch', 'unknown_revision']);
const k = (r) => `${r.request_id}#${r.attempt ?? 1}`;

export function reconcileProvider({ provider_rows, receipts, ledger, books, qualified_override = false, apply = false }) {
  const byRevision = new Map(books.map((b) => [b.revision, b]));
  const prov = new Map();
  const conflicting = new Set();
  const findings = [];
  for (const p of provider_rows) {
    const key = k(p);
    const prior = prov.get(key);
    if (!prior) { prov.set(key, p); continue; }
    const conflict = ['model', 'prompt_tokens', 'completion_tokens', 'neurons'].some((field) => prior[field] !== p[field]);
    if (conflict) conflicting.add(key);
    findings.push({ kind: conflict ? 'conflicting_provider_rows' : 'duplicate_provider_row', request: key });
  }

  const seenReceipt = new Set(receipts.map(k));
  for (const r of receipts) {
    const key = k(r);
    const p = prov.get(key);
    if (!p || conflicting.has(key) || r.model !== p.model || !validTokenCount(p.prompt_tokens) || !validTokenCount(p.completion_tokens)) continue;
    if (r.usage?.source === 'provider' && (r.usage.prompt_tokens !== p.prompt_tokens || r.usage.completion_tokens !== p.completion_tokens)) {
      findings.push({ kind: 'token_mismatch', job_key: r.job_key, request: key, receipt: r.usage, provider: { prompt_tokens: p.prompt_tokens, completion_tokens: p.completion_tokens } });
    }
  }

  // Wholesale is summed independently from the unique, unambiguous provider rows.
  let vendor_neurons = 0;
  for (const [key, p] of prov) {
    if (conflicting.has(key)) continue;
    if (validTokenCount(p.neurons)) vendor_neurons += p.neurons;
    else if (p.neurons != null) findings.push({ kind: 'invalid_provider_neurons', request: key });
    if (!seenReceipt.has(key)) findings.push({ kind: 'provider_row_without_receipt', request: key, neurons: p.neurons ?? null });
    const exp = expectedNeurons(p.model, p.prompt_tokens, p.completion_tokens);
    if (exp !== null && validTokenCount(p.neurons) && Math.abs(p.neurons - exp) > exp * 0.01) {
      findings.push({ kind: 'neuron_difference', request: key, provider: p.neurons, expected: exp });
    }
  }

  // Each settled or refunded job: recompute from the provider's counts.
  const jobs = [];
  let captured_total = 0n, recomputed_total = 0n;
  for (const j of ledger.jobs.values()) {
    if (!['settled', 'refunded'].includes(j.state)) continue;
    const mine = receipts.filter((r) => r.job_key === j.key);
    const book = byRevision.get(j.rate_revision);
    if (!book) { findings.push({ kind: 'unknown_revision', job_key: j.key, rate_revision: j.rate_revision }); continue; }
    const eligible = priceRun(mine, book, { qualified_override }).lines;
    const fromProvider = [];
    for (const [index, r] of mine.entries()) {
      // Provider exports can verify eligible receipt evidence, but cannot turn an
      // estimate, missing-usage receipt or superseded attempt into a debit.
      if (!eligible[index].billable) continue;
      const key = k(r);
      const p = prov.get(key);
      if (!p) {
        findings.push({ kind: 'charged_without_provider_row', job_key: j.key, request: key });
        continue;
      }
      if (conflicting.has(key) || r.model !== p.model || !validTokenCount(p.prompt_tokens) || !validTokenCount(p.completion_tokens)) {
        findings.push({ kind: 'unusable_provider_row', job_key: j.key, request: key });
        continue;
      }
      const usage = { prompt_tokens: p.prompt_tokens, completion_tokens: p.completion_tokens, source: 'provider' };
      const reconciliation = { request_id: p.request_id, attempt: p.attempt ?? 1, model: p.model, usage, neurons: p.neurons ?? null,
        counts_match: r.usage.prompt_tokens === p.prompt_tokens && r.usage.completion_tokens === p.completion_tokens };
      fromProvider.push({ ...r, usage, reconciliation });
    }
    const recomputed = priceRun(fromProvider, book, { qualified_override }).nano * BigInt(j.tariff_multiplier ?? ledger.tariff_multiplier);
    captured_total += j.captured_nano; recomputed_total += recomputed;
    const line = { job_key: j.key, job_id: j.job_id, rate_revision: j.rate_revision, captured_nano: j.captured_nano,
      recomputed_nano: recomputed, refunded_nano: j.refunded_nano, provider_evidence: fromProvider.map((r) => r.reconciliation) };
    jobs.push(line);
    if (recomputed !== j.captured_nano) findings.push({ kind: 'charge_mismatch', job_key: j.key, captured: j.captured_nano, recomputed });
  }

  const freeze = findings.some((f) => FREEZING.has(f.kind));
  if (freeze && apply) ledger.frozen = 'provider reconciliation difference';
  return {
    ok: !freeze, freeze, findings, jobs,
    totals: { captured_nano: captured_total, recomputed_nano: recomputed_total, vendor_neurons },
    journal: ledger.reconcile(),
  };
}
