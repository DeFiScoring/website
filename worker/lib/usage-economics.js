// worker/lib/usage-economics.js — per-run and monthly economics of metered AI (#857–#860).
// ----------------------------------------------------------------------------
// A model, not a meter: it reads no binding, opens no resource and changes no
// price. It answers "what does one accepted hosted run cost us, what would the
// customer be charged, and what is left", from parameters that each carry
// their source and date.
//
// Vendor inference cost is in neurons (ai-adapter.js NEURONS_PER_M, from the
// dated review in docs/data-contracts/workers-ai-usage.md). The infrastructure
// the ledger needs (one Durable Object request per ledger operation, its
// storage writes, and the D1 reporting projection) is counted in units. A unit
// whose price is not recorded here (null) is listed as `unpriced`, never
// guessed. The margin is null while any line is unpriced.
//
// Customer charges use the synthetic tariff and list rates (usage-pricebook.js).
// They are arithmetic for this model only: no tariff is agreed (AGREEMENT_STATUS
// 'none') and every route is `qualified: false`.
// ----------------------------------------------------------------------------

import { rateFor, PRICE_BOOK, usd, NANO_PER_USD } from './usage-pricebook.js';
import { NEURONS_PER_M } from './ai-adapter.js';
import { expectedNeurons } from './usage-reconcile.js';

/** Parameters with their provenance. Change a value only with a dated source. */
export const DEFAULT_PARAMS = Object.freeze({
  neuron_usd_per_1000: Object.freeze({ value: '0.011', source: 'developers.cloudflare.com/workers-ai/platform/pricing/ read 2026-12-16 (workers-ai-usage.md)' }),
  free_neurons_per_day: Object.freeze({ value: 10_000, source: 'same page, 2026-12-16' }),
  // Ledger operations per run: reserve, allocate, dispatch, settle (a cancel or refund adds one).
  do_requests_per_run: Object.freeze({ value: 4, source: 'PayerLedger call sequence (usage-ledger.js)' }),
  // Journal entries per settled run: hold, usage, capture, release; each becomes one D1 projection row.
  d1_rows_per_run: Object.freeze({ value: 4, source: 'PayerLedger.post() calls per settle (usage-ledger.js)' }),
  do_request_usd_per_million: Object.freeze({ value: null, source: 'not recorded here; owner pricing input (#793, #884 D10)' }),
  d1_rows_written_usd_per_million: Object.freeze({ value: null, source: 'not recorded here; owner pricing input (#793, #884 D10)' }),
});

const usdToNano = (s) => {
  const [i, f = ''] = String(s).split('.');
  return BigInt(i) * NANO_PER_USD + BigInt((f + '000000000').slice(0, 9));
};

/**
 * One run. tasks: [{ model, prompt_tokens, completion_tokens }] (provider counts of the accepted attempt).
 * opts: { tariff_multiplier, book, params, include_free_tier:false }
 */
export function runEconomics(tasks, { tariff_multiplier = 5n, book = PRICE_BOOK, params = DEFAULT_PARAMS } = {}) {
  let list = 0n, neurons = 0;
  const unpriced = [];
  for (const t of tasks) {
    const r = rateFor(book, t.model);
    if (!r) return { ok: false, code: 'model_not_in_price_book', model: t.model };
    list += BigInt(t.prompt_tokens) * r.input + BigInt(t.completion_tokens) * r.output;
    const n = expectedNeurons(t.model, t.prompt_tokens, t.completion_tokens);
    if (n === null) unpriced.push(`neurons for ${t.model}`);
    else neurons += n;
  }
  const customer = list * BigInt(tariff_multiplier);
  // Free daily neurons are a per-account allowance, not per run: the per-run model ignores them (conservative).
  const neuronCost = (BigInt(neurons) * usdToNano(params.neuron_usd_per_1000.value)) / 1000n;
  const infra = [];
  let infraNano = 0n;
  for (const [units, price, label] of [
    [params.do_requests_per_run.value, params.do_request_usd_per_million.value, 'durable_object_requests'],
    [params.d1_rows_per_run.value, params.d1_rows_written_usd_per_million.value, 'd1_rows_written'],
  ]) {
    if (price === null || price === undefined) { unpriced.push(label); infra.push({ meter: label, units, nano: null }); continue; }
    const n = (BigInt(units) * usdToNano(price)) / 1_000_000n;
    infraNano += n; infra.push({ meter: label, units, nano: n });
  }
  const cost = neuronCost + infraNano;
  return {
    ok: true,
    customer_charge: { nano: customer, usd: usd(customer), basis: `synthetic list rates × ${tariff_multiplier}; no tariff agreed` },
    vendor_inference: { neurons, nano: neuronCost, usd: usd(neuronCost) },
    infrastructure: infra,
    unpriced,
    margin_before_infrastructure: { nano: customer - neuronCost, usd: usd(customer - neuronCost) },
    margin: unpriced.length ? null : { nano: customer - cost, usd: usd(customer - cost) },
  };
}

/**
 * A month for one profile: runs × the per-run figures, plus included
 * (non-AI) work, which costs infrastructure only and never charges tokens.
 * profile: { runs, tasks, deterministic_reports, tariff_multiplier }
 */
export function monthEconomics(profile, opts = {}) {
  const one = runEconomics(profile.tasks, { ...opts, tariff_multiplier: profile.tariff_multiplier ?? opts.tariff_multiplier });
  if (!one.ok) return one;
  const n = BigInt(profile.runs);
  const mul = (x) => (x === null ? null : x * n);
  return {
    ok: true,
    runs: profile.runs,
    customer_charge_nano: mul(one.customer_charge.nano),
    vendor_inference_nano: mul(one.vendor_inference.nano),
    vendor_neurons: one.vendor_inference.neurons * profile.runs,
    infrastructure: one.infrastructure.map((m) => ({ ...m, units: m.units * profile.runs, nano: mul(m.nano) })),
    deterministic_reports: { count: profile.deterministic_reports ?? 0, inference_tokens: 0, customer_ai_charge_nano: 0n },
    unpriced: one.unpriced,
    margin_before_infrastructure_nano: one.margin_before_infrastructure.nano * n,
    margin_nano: one.margin === null ? null : one.margin.nano * n,
  };
}

export { NEURONS_PER_M };
