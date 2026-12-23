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

import { hashOf } from './pi-hash.js';

export const NANO_PER_USD = 1_000_000_000n;
export const WORKERS_AI_VARIANT = 'binding:ai.run/messages';
export const validTokenCount = (n) => Number.isSafeInteger(n) && n >= 0;

export const PRICE_BOOK = Object.freeze({
  revision: 'synthetic-2026-12-15',
  effective_from: '2026-12-15T00:00:00Z',
  note: 'Synthetic list rates for arithmetic tests only (#857). Not a published price.',
  models: Object.freeze({
    '@cf/openai/gpt-oss-20b': Object.freeze({ input_usd_per_m: '0.20', output_usd_per_m: '0.30', qualified: false }),
    '@cf/openai/gpt-oss-120b': Object.freeze({ input_usd_per_m: '0.35', output_usd_per_m: '0.75', qualified: false }),
  }),
});

/** USD per million tokens → integer nano-USD per token (exact, or throws). */
export function nanoPerToken(usdPerM) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(usdPerM));
  const fraction = match?.[2]?.replace(/0+$/, '') ?? '';
  if (!match || fraction.length > 3) throw new Error(`rate ${usdPerM} is not a whole nano-USD per token`);
  return BigInt(match[1]) * 1_000n + BigInt(fraction.padEnd(3, '0'));
}

export function rateFor(book, model) {
  if (!Object.hasOwn(book.models, model)) return null;
  const m = book.models[model];
  return { input: nanoPerToken(m.input_usd_per_m), output: nanoPerToken(m.output_usd_per_m), qualified: m.qualified, revision: book.revision };
}

export const RECEIPT_STATUSES = Object.freeze(['complete', 'truncated', 'canceled', 'timed_out', 'rejected', 'cached', 'retried', 'missing_usage']);

/**
 * Classify one receipt. Returns { billable, nano, reason, vendor_cost_record }.
 * Receipt: { request_id, attempt, model, api_variant, status, usage: { prompt_tokens, completion_tokens, source: 'provider'|'estimate' } | null,
 *            reasoning_included?, cache_hit?, rate_revision, finish_reason? }
 */
export function classifyReceipt(r, book = PRICE_BOOK, { qualified_override = false } = {}) {
  // Every classification names the price-book revision it was priced against (#857).
  const no = (reason) => ({ billable: false, nano: 0n, reason, price_book_revision: book.revision, receipt_rate_revision: r.rate_revision ?? null, vendor_cost_record: vendorRecord(r) });
  if (!RECEIPT_STATUSES.includes(r.status)) return no('unknown status');
  const rate = rateFor(book, r.model);
  if (!rate) return no('model not in price book');
  if (r.rate_revision !== book.revision) return no('rate revision mismatch');
  if (qualified_override !== true && (rate.qualified !== true || r.api_variant !== WORKERS_AI_VARIANT)) return no('route not qualified for billing');
  if (r.status === 'canceled' || r.status === 'timed_out' || r.status === 'rejected') return no(r.status);
  if (r.status === 'cached' || r.cache_hit === true) return no('served from cache: no inference');
  if (r.status === 'retried') return no('superseded internal retry: vendor cost only');
  if (r.status === 'missing_usage' || !r.usage) return no('provider usage missing');
  if (r.usage.source !== 'provider') return no('estimated token count');
  const pin = r.usage.prompt_tokens, out = r.usage.completion_tokens;
  if (!validTokenCount(pin) || !validTokenCount(out)) return no('invalid usage counters');
  if (r.max_output_tokens != null && (!validTokenCount(r.max_output_tokens) || out > r.max_output_tokens)) return no('output cap exceeded');
  const truncated = r.status === 'truncated';
  const expectedFinish = truncated ? 'length' : 'stop';
  if (r.finish_reason !== expectedFinish && !(qualified_override === true && r.finish_reason === undefined)) return no('unverified finish');
  if (truncated && r.output_accepted !== true) return { ...no('truncated output not accepted'), accept_required: true };
  const nano = BigInt(pin) * rate.input + BigInt(out) * rate.output;
  return { billable: true, nano, reason: truncated ? 'truncated: output accepted' : 'complete', accept_required: truncated, price_book_revision: book.revision, receipt_rate_revision: r.rate_revision, vendor_cost_record: vendorRecord(r) };
}

function vendorRecord(r) {
  return { request_id: r.request_id ?? null, attempt: r.attempt ?? null, model: r.model ?? null, neurons: r.neurons ?? null, kind: 'wholesale_cost', customer_tariff: false };
}

function receiptEvidence(r) {
  return [r.model, r.api_variant, r.rate_revision, r.status, r.finish_reason, r.cache_hit === true,
    r.output_accepted === true, r.max_output_tokens, r.usage?.source, r.usage?.prompt_tokens, r.usage?.completion_tokens];
}

/** Sum only the last attempt of each request. Conflicting copies of that attempt cannot be priced. */
export function priceRun(receipts, book = PRICE_BOOK, opts) {
  const last = new Map();
  for (const [index, r] of receipts.entries()) {
    const attempt = r.attempt ?? 1;
    if (typeof r.request_id !== 'string' || !r.request_id.trim() || !Number.isSafeInteger(attempt) || attempt < 1) continue;
    const prior = last.get(r.request_id);
    if (!prior || attempt > prior.attempt) {
      last.set(r.request_id, { attempt, index, evidence: receiptEvidence(r), conflict: false });
    } else if (attempt === prior.attempt && receiptEvidence(r).some((value, i) => !Object.is(value, prior.evidence[i]))) {
      prior.conflict = true;
    }
  }
  const lines = receipts.map((r, index) => {
    const attempt = r.attempt ?? 1;
    const line = { request_id: r.request_id, attempt, price_book_revision: book.revision };
    const no = (reason) => ({ ...line, billable: false, nano: 0n, reason, vendor_cost_record: vendorRecord(r) });
    const final = last.get(r.request_id);
    if (!final || !Number.isSafeInteger(attempt) || attempt < 1) return no('invalid receipt identity');
    if (attempt < final.attempt) return no('superseded internal retry: vendor cost only');
    if (final.conflict) return no('conflicting receipts');
    if (index !== final.index) return no('duplicate receipt');
    return { ...line, ...classifyReceipt(r, book, opts) };
  });
  const nano = lines.reduce((total, line) => total + line.nano, 0n);
  return { nano, lines, price_book_revision: book.revision };
}

/** Exact USD string from nano-USD (no rounding: 9 decimal places trimmed). */
export function usd(nano) {
  const neg = nano < 0n; const a = neg ? -nano : nano;
  const s = (a / NANO_PER_USD).toString() + '.' + (a % NANO_PER_USD).toString().padStart(9, '0');
  return (neg ? '-' : '') + s.replace(/0+$/, '').replace(/\.$/, '.0');
}

/**
 * Effective-dated price books (#857). Each book names `effective_from`; the
 * book in force at an instant is the one with the latest effective_from at or
 * before it. A revision published for a later date applies to nothing before
 * that date, and a new revision never reprices work requested earlier.
 * Two books with the same effective_from, or a book without one, are refused.
 */
export function bookAt(books, at) {
  const ts = books.map((b) => Date.parse(b.effective_from));
  if (ts.some((t) => !Number.isFinite(t))) throw new Error('price book without a valid effective_from');
  if (new Set(ts).size !== ts.length) throw new Error('two price books share an effective_from');
  let best = null, bestT = -Infinity;
  books.forEach((b, i) => { if (ts[i] <= at && ts[i] > bestT) { best = b; bestT = ts[i]; } });
  return best;
}

/**
 * Classify a receipt against the book in force when its request started
 * (`requested_at`, ISO). A receipt quoting any other revision, earlier or
 * later, is nonbillable; it is never silently repriced.
 */
export function classifyReceiptAt(r, books, opts) {
  const no = (reason) => ({ billable: false, nano: 0n, reason, vendor_cost_record: vendorRecord(r) });
  const at = Date.parse(r.requested_at);
  if (!Number.isFinite(at)) return no('request time missing');
  const book = bookAt(books, at);
  if (!book) return no('no price book in force at request time');
  if (r.rate_revision !== book.revision) return no('rate revision not in force at request time');
  return { ...classifyReceipt(r, book, opts), revision: book.revision };
}

/**
 * Immutable price-book records (#857). A revision, once registered, names one
 * content forever: registering the same revision with any different rate,
 * model, date or qualification is refused, and the stored record is deeply
 * frozen. A price change is a new revision with a later effective_from; it
 * never edits an old one, so a job always reprices to the amount it was quoted.
 */
export function bookDigest(book) {
  const models = Object.keys(book.models || {}).sort().map((m) => [m, book.models[m].input_usd_per_m, book.models[m].output_usd_per_m, book.models[m].qualified === true]);
  return hashOf({ revision: book.revision, effective_from: book.effective_from, models });
}

const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; };

export function createBookRegistry(books = [PRICE_BOOK]) {
  const byRevision = new Map();
  const reg = {
    register(book) {
      if (!book || typeof book.revision !== 'string' || !book.revision) return { ok: false, code: 'revision_missing' };
      const effectiveFrom = Date.parse(book.effective_from);
      if (!Number.isFinite(effectiveFrom)) return { ok: false, code: 'effective_from_missing' };
      for (const m of Object.values(book.models || {})) { try { nanoPerToken(m.input_usd_per_m); nanoPerToken(m.output_usd_per_m); } catch { return { ok: false, code: 'rate_not_whole_nano' }; } }
      const digest = bookDigest(book);
      const prior = byRevision.get(book.revision);
      if (prior) return prior.digest === digest ? { ok: true, duplicate: true, digest } : { ok: false, code: 'revision_content_changed', revision: book.revision };
      if ([...byRevision.values()].some((x) => Date.parse(x.book.effective_from) === effectiveFrom)) return { ok: false, code: 'effective_from_taken' };
      byRevision.set(book.revision, { book: deepFreeze(structuredClone(book)), digest });
      return { ok: true, digest };
    },
    get(revision) { return byRevision.get(revision)?.book ?? null; },
    digest(revision) { return byRevision.get(revision)?.digest ?? null; },
    list() { return [...byRevision.values()].map((x) => x.book); },
    at(ms) { return bookAt(reg.list(), ms); },
  };
  for (const b of books) { const r = reg.register(b); if (!r.ok) throw new Error(`price book ${b?.revision}: ${r.code}`); }
  return reg;
}
