// Workers AI usage receipts and a versioned two-model price book (#857, parent #843).
//
// Stub-first: nothing here calls an AI binding. It decides, from a receipt the
// adapter recorded, how many tokens may be charged and at what rate, in
// integer nano-USD. A tokenizer estimate or a successful HTTP status is never
// enough for a customer debit.
//
// Rates below are SYNTHETIC LIST RATES from #857, used as arithmetic only.
// They are not Cloudflare's prices and not a customer tariff. Every route is
// `qualified: false` until a separately approved pilot reconciles provider
// counts (#857 acceptance 4); an unqualified route is nonbillable.
// Wholesale cost (neurons) is a separate record and never a user tariff.

export const NANO_PER_USD = 1_000_000_000n;

export const PRICE_BOOK = Object.freeze({
  revision: 'synthetic-2026-12-15',
  note: 'Synthetic list rates for arithmetic tests only (#857). Not a published price.',
  models: Object.freeze({
    '@cf/openai/gpt-oss-20b': Object.freeze({ input_usd_per_m: '0.20', output_usd_per_m: '0.30', qualified: false }),
    '@cf/openai/gpt-oss-120b': Object.freeze({ input_usd_per_m: '0.35', output_usd_per_m: '0.75', qualified: false }),
  }),
});

/** USD per million tokens → integer nano-USD per token (exact, or throws). */
export function nanoPerToken(usdPerM) {
  const [i, f = ''] = String(usdPerM).split('.');
  const nanoPerM = BigInt(i) * NANO_PER_USD + BigInt((f + '000000000').slice(0, 9));
  if (nanoPerM % 1_000_000n !== 0n) throw new Error(`rate ${usdPerM} is not a whole nano-USD per token`);
  return nanoPerM / 1_000_000n;
}

export function rateFor(book, model) {
  const m = book.models[model];
  if (!m) return null;
  return { input: nanoPerToken(m.input_usd_per_m), output: nanoPerToken(m.output_usd_per_m), qualified: m.qualified, revision: book.revision };
}

export const RECEIPT_STATUSES = Object.freeze(['complete', 'truncated', 'canceled', 'timed_out', 'rejected', 'cached', 'retried', 'missing_usage']);

/**
 * Classify one receipt. Returns { billable, nano, reason, vendor_cost_record }.
 * Receipt: { request_id, attempt, model, api_variant, status, usage: { prompt_tokens, completion_tokens, source: 'provider'|'estimate' } | null,
 *            reasoning_included?, cache_hit?, rate_revision, finish_reason? }
 */
export function classifyReceipt(r, book = PRICE_BOOK, { qualified_override = false } = {}) {
  const no = (reason) => ({ billable: false, nano: 0n, reason, vendor_cost_record: vendorRecord(r) });
  if (!RECEIPT_STATUSES.includes(r.status)) return no('unknown status');
  const rate = rateFor(book, r.model);
  if (!rate) return no('model not in price book');
  if (r.rate_revision !== book.revision) return no('rate revision mismatch');
  if (!(rate.qualified || qualified_override)) return no('route not qualified for billing');
  if (r.status === 'canceled' || r.status === 'timed_out' || r.status === 'rejected') return no(r.status);
  if (r.status === 'cached' || r.cache_hit === true) return no('served from cache: no inference');
  if (r.status === 'retried') return no('superseded internal retry: vendor cost only');
  if (r.status === 'missing_usage' || !r.usage) return no('provider usage missing');
  if (r.usage.source !== 'provider') return no('estimated token count');
  const pin = r.usage.prompt_tokens, out = r.usage.completion_tokens;
  if (!Number.isInteger(pin) || !Number.isInteger(out) || pin < 0 || out < 0) return no('invalid usage counters');
  const nano = BigInt(pin) * rate.input + BigInt(out) * rate.output;
  return { billable: true, nano, reason: r.status === 'truncated' ? 'truncated: billable only if the output is accepted' : 'complete', accept_required: r.status === 'truncated', vendor_cost_record: vendorRecord(r) };
}

function vendorRecord(r) {
  return { request_id: r.request_id ?? null, attempt: r.attempt ?? null, model: r.model ?? null, neurons: r.neurons ?? null, kind: 'wholesale_cost', customer_tariff: false };
}

/** Sum a run's receipts, counting each request_id once. */
export function priceRun(receipts, book = PRICE_BOOK, opts) {
  const seen = new Set();
  let nano = 0n;
  const lines = [];
  const billed = new Set();
  for (const r of receipts) {
    const k = `${r.request_id}#${r.attempt ?? 1}`;
    if (seen.has(k)) { lines.push({ request_id: r.request_id, attempt: r.attempt ?? 1, billable: false, nano: 0n, reason: 'duplicate receipt' }); continue; }
    seen.add(k);
    const c = classifyReceipt(r, book, opts);
    // At most one attempt per request is ever charged.
    if (c.billable && billed.has(r.request_id)) { lines.push({ request_id: r.request_id, attempt: r.attempt ?? 1, billable: false, nano: 0n, reason: 'request already charged' }); continue; }
    lines.push({ request_id: r.request_id, attempt: r.attempt ?? 1, ...c });
    if (c.billable) { nano += c.nano; billed.add(r.request_id); }
  }
  return { nano, lines };
}

/** Exact USD string from nano-USD (no rounding: 9 decimal places trimmed). */
export function usd(nano) {
  const neg = nano < 0n; const a = neg ? -nano : nano;
  const s = (a / NANO_PER_USD).toString() + '.' + (a % NANO_PER_USD).toString().padStart(9, '0');
  return (neg ? '-' : '') + s.replace(/0+$/, '').replace(/\.$/, '.0');
}
