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
//   charge_mismatch                captured amount differs from the recomputation
//   unknown_revision               the job names a revision no book holds
//
// Reported but not frozen (no customer effect):
//   provider_row_without_receipt   vendor cost we absorbed; never billed afterwards
//   neuron_difference              recomputed neurons differ from the provider's by more than 1%
//
// Amounts are integer nano-USD. Nothing here calls a provider or moves money.
// ----------------------------------------------------------------------------

import { priceRun } from './usage-pricebook.js';
import { NEURONS_PER_M } from './ai-adapter.js';

const FREEZING = new Set(['token_mismatch', 'charged_without_provider_row', 'charge_mismatch', 'unknown_revision']);
const k = (r) => `${r.request_id}#${r.attempt ?? 1}`;

/** Neurons a request should cost from its token counts (rounded up, per model). Null for an unlisted model. */
export function expectedNeurons(model, pin, pout) {
  const n = NEURONS_PER_M[model];
  if (!n) return null;
  const micro = BigInt(pin) * BigInt(n.input) + BigInt(pout) * BigInt(n.output);
  return Number((micro + 999_999n) / 1_000_000n);
}

export function reconcileProvider({ provider_rows, receipts, ledger, books, qualified_override = false, apply = false }) {
  const byRevision = new Map(books.map((b) => [b.revision, b]));
  const prov = new Map();
  const findings = [];
  for (const p of provider_rows) {
    if (prov.has(k(p))) { findings.push({ kind: 'duplicate_provider_row', request: k(p) }); continue; }
    prov.set(k(p), p);
  }
  const seenReceipt = new Set();
  let vendor_neurons = 0;

  // Receipts against provider rows, one request attempt at a time.
  for (const r of receipts) {
    const p = prov.get(k(r));
    if (!p) continue;
    seenReceipt.add(k(r));
    vendor_neurons += p.neurons ?? 0;
    if (r.usage && (r.usage.prompt_tokens !== p.prompt_tokens || r.usage.completion_tokens !== p.completion_tokens)) {
      findings.push({ kind: 'token_mismatch', job_key: r.job_key, request: k(r), receipt: r.usage, provider: { prompt_tokens: p.prompt_tokens, completion_tokens: p.completion_tokens } });
    }
    const exp = expectedNeurons(p.model, p.prompt_tokens, p.completion_tokens);
    if (exp !== null && p.neurons != null && Math.abs(p.neurons - exp) > exp * 0.01) {
      findings.push({ kind: 'neuron_difference', request: k(r), provider: p.neurons, expected: exp });
    }
  }
  for (const [key, p] of prov) {
    if (!seenReceipt.has(key)) { vendor_neurons += p.neurons ?? 0; findings.push({ kind: 'provider_row_without_receipt', request: key, neurons: p.neurons ?? null }); }
  }

  // Each settled or refunded job: recompute from the provider's counts.
  const jobs = [];
  let captured_total = 0n, recomputed_total = 0n;
  for (const j of ledger.jobs.values()) {
    if (!['settled', 'refunded'].includes(j.state)) continue;
    const mine = receipts.filter((r) => r.job_key === j.key);
    const book = byRevision.get(j.rate_revision);
    if (!book) { findings.push({ kind: 'unknown_revision', job_key: j.key, rate_revision: j.rate_revision }); continue; }
    const fromProvider = [];
    for (const r of mine) {
      const p = prov.get(k(r));
      if (!p) {
        // Not reported by the provider: never priced. If the receipt would have been billable, the capture has no evidence.
        const alone = priceRun([r], book, { qualified_override });
        if (alone.nano > 0n) findings.push({ kind: 'charged_without_provider_row', job_key: j.key, request: k(r) });
        continue;
      }
      fromProvider.push({ ...r, usage: { prompt_tokens: p.prompt_tokens, completion_tokens: p.completion_tokens, source: 'provider' } });
    }
    const recomputed = priceRun(fromProvider, book, { qualified_override }).nano * BigInt(j.tariff_multiplier ?? ledger.tariff_multiplier);
    captured_total += j.captured_nano; recomputed_total += recomputed;
    const line = { job_key: j.key, job_id: j.job_id, rate_revision: j.rate_revision, captured_nano: j.captured_nano, recomputed_nano: recomputed, refunded_nano: j.refunded_nano };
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
