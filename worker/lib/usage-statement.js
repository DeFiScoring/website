// worker/lib/usage-statement.js — quote, run receipt and monthly statement (#860).
// ----------------------------------------------------------------------------
// Pure builders over the price book (#857) and the payer journal (#858/#859).
// Amounts are integer nano-USD; USD strings are exact (no rounding) except on
// the statement's rounded total. A cost below one cent is shown exactly and
// labelled "less than one cent", never as free. Synthetic balances only;
// collection, top-up and checkout are disabled (collect() always refuses).
// ----------------------------------------------------------------------------

import { rateFor, usd, PRICE_BOOK } from './usage-pricebook.js';

const ONE_CENT = 10_000_000n;
const fail = (code, extra = {}) => ({ ok: false, code, ...extra });
const money = (nano) => ({ nano: nano.toString(), usd: usd(nano), label: nano > 0n && nano < ONE_CENT ? 'less than one cent' : null });

/** A whole amount of zero or more: BigInt, safe integer or decimal digits. Anything else is null. BigInt("") would read a blank as zero, and BigInt(true) as one. */
function whole(v) {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  return typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null;
}

function taskNano(rate, inTok, outTok, mult) {
  return (BigInt(inTok) * rate.input + BigInt(outTok) * rate.output) * mult;
}

/**
 * tasks: [{ task, model, est_in, est_out, max_in, max_out }]
 * ctx:   { payer_id, book_id, tariff_multiplier, remaining_allowance_nano, now, ttl_ms, book }
 */
export function buildQuote(tasks, ctx) {
  if (!Array.isArray(tasks) || !tasks.length) return fail('invalid_quote_tasks');
  if (!ctx || !Number.isFinite(ctx.now)) return fail('invalid_quote_context');
  const book = ctx.book || PRICE_BOOK;
  const mult = whole(ctx.tariff_multiplier ?? 1), remaining = whole(ctx.remaining_allowance_nano), ttl = ctx.ttl_ms ?? 10 * 60_000;
  if (mult === null || remaining === null || !Number.isFinite(ttl)) return fail('invalid_quote_context');
  const expires = new Date(ctx.now + ttl);
  if (mult === 0n || !Number.isFinite(expires.getTime()) || expires.getTime() <= ctx.now) return fail('invalid_quote_context');
  let est = 0n, max = 0n;
  const lines = [];
  for (const t of tasks) {
    if (!t || typeof t.task !== 'string' || !t.task.trim() || typeof t.model !== 'string') return fail('invalid_quote_tasks');
    if (!Object.hasOwn(book.models ?? {}, t.model)) return fail('model_not_in_price_book', { model: t.model });
    let rate;
    try { rate = rateFor(book, t.model); } catch { return fail('invalid_price_book', { model: t.model }); } // a rate that is missing or not a whole nano-USD per token
    if (!rate) return fail('model_not_in_price_book', { model: t.model });
    if (![t.est_in, t.est_out, t.max_in, t.max_out].every((n) => Number.isSafeInteger(n) && n >= 0)
      || t.est_in > t.max_in || t.est_out > t.max_out) return fail('invalid_token_bounds', { task: t.task });
    const e = taskNano(rate, t.est_in, t.est_out, mult);
    const m = taskNano(rate, t.max_in, t.max_out, mult);
    est += e; max += m;
    lines.push({ task: t.task, model: t.model, rates_usd_per_m: { input: book.models[t.model].input_usd_per_m, output: book.models[t.model].output_usd_per_m },
      estimated_tokens: { input: t.est_in, output: t.est_out }, max_tokens: { input: t.max_in, output: t.max_out }, estimate: money(e), maximum: money(m) });
  }
  const quote = {
    payer_id: ctx.payer_id, book_id: ctx.book_id, rate_revision: book.revision, tariff_multiplier: mult.toString(),
    ...(ctx.plan_hash && { plan_hash: ctx.plan_hash }),
    lines, estimate: money(est), maximum: money(max), expires_at: expires.toISOString(),
    remaining_allowance: money(remaining), no_ai_alternative: 'Included deterministic calculation: no model call, no charge.',
    sufficient: max <= remaining,
  };
  if (!quote.sufficient && quote.plan_hash) {
    quote.offer = 'included_calculation_only';
    return { ok: true, quote };
  }
  if (!quote.sufficient) {
    // Offer a smaller fresh quote: drop the editor first, then the most expensive specialist, until it fits.
    const order = [...tasks].sort((a, b) => (a.task === 'editor' ? -1 : b.task === 'editor' ? 1 : 0));
    let smaller = [...tasks];
    for (const drop of order) {
      smaller = smaller.filter((t) => t !== drop);
      if (!smaller.length) break;
      const q = buildQuote(smaller, { ...ctx, remaining_allowance_nano: remaining });
      if (q.ok && q.quote.sufficient) { quote.smaller_quote = q.quote; break; }
    }
    quote.offer = quote.smaller_quote ? 'smaller_quote_or_included_calculation' : 'included_calculation_only';
  }
  return { ok: true, quote };
}

/** Run receipt after settlement. lines: priceRun lines (with task and attempt); settle: ledger settle result. */
export function buildReceipt(quote, { lines, taskOf, settle, price_version }) {
  const mult = BigInt(quote.tariff_multiplier);
  const byTask = new Map();
  const waived = [];
  for (const l of lines) {
    const task = taskOf(l.request_id);
    if (!l.billable) { waived.push({ task, request_id: l.request_id, attempt: l.attempt ?? 1, reason: l.reason }); continue; }
    const t = byTask.get(task) || { task, input_tokens: 0, output_tokens: 0, nano: 0n };
    t.input_tokens = addReportedTokens(t.input_tokens, l.usage?.prompt_tokens);
    t.output_tokens = addReportedTokens(t.output_tokens, l.usage?.completion_tokens);
    t.nano += l.nano * mult;
    byTask.set(task, t);
  }
  const charged = BigInt(settle.charged_nano);
  return {
    specialists: [...byTask.values()].filter((t) => t.task !== 'editor').map((t) => ({ ...t, nano: t.nano.toString(), usd: usd(t.nano) })),
    shared_editor: byTask.has('editor') ? { ...byTask.get('editor'), nano: byTask.get('editor').nano.toString(), usd: usd(byTask.get('editor').nano) } : null,
    waived_attempts: waived,
    billable_total: money(charged),
    unused_hold: money(BigInt(settle.released_nano)),
    no_charge_reason: settle.reason ?? null,
    final_price_version: price_version,
    quote_maximum: quote.maximum,
  };
}

function addReportedTokens(total, count) {
  return total !== null && Number.isSafeInteger(count) && count >= 0 && Number.isSafeInteger(total + count) ? total + count : null;
}

/**
 * Monthly statement for one payer. The viewer must be the payer (or its
 * finance role); anyone else gets no financial detail.
 */
export function buildStatement(ledger, { viewer, subscription, api_quota, credits_nano = 0n, invoices = [], disputes = [] }) {
  if (viewer.payer_id !== ledger.payer_id || !['payer_owner', 'finance'].includes(viewer.role)) {
    return { ok: false, code: 'not_payer', visible: { payer: 'another payer', period: ledger.period } };
  }
  const held = [...ledger.jobs.values()].filter((j) => ['reserved', 'dispatched', 'uncertain'].includes(j.state));
  const lines = [];
  for (const e of ledger.journal) {
    if (!['capture', 'reversal', 'adjustment'].includes(e.kind)) continue;
    const d = e.kind === 'capture' ? disputes.find((x) => x.job_id === e.job_id) : undefined;
    lines.push({ seq: e.seq, kind: e.kind === 'capture' ? 'billed_usage' : e.kind, job_id: e.job_id, amount: money(e.nano),
      rate_revision: e.rate_revision, disputed: d ? { reference: d.reference, state: d.state } : null });
  }
  const st = ledger.statement();
  return {
    ok: true,
    payer_id: ledger.payer_id, period: ledger.period,
    subscription: { plan: subscription.plan, state: subscription.state, note: 'monthly membership; separate from usage' },
    api_data_quota: { used: api_quota.used, limit: api_quota.limit, billed: false },
    held: { jobs: held.length, amount: money(held.reduce((t, j) => t + j.max_nano, 0n)), pending_reconciliation: held.filter((j) => j.state === 'uncertain').map((j) => j.job_id) },
    billed_usage: lines,
    credits: money(BigInt(credits_nano)),
    outstanding_invoices: invoices.map((i) => ({ id: i.id, state: i.state ?? 'unknown', amount: i.amount_nano == null ? null : money(BigInt(i.amount_nano)) })),
    total: { exact: money(st.exact_nano), rounded_usd: st.total_usd, rounding: 'statement boundary only' },
    frozen: ledger.frozen,
    collection: 'disabled: no settlement route, legal terms or production approval',
  };
}

export function statementCsv(s) {
  if (!s.ok) return null;
  const rows = [['seq', 'kind', 'job_id', 'amount_usd', 'rate_revision', 'disputed']];
  for (const l of s.billed_usage) rows.push([l.seq, l.kind, l.job_id, l.amount.usd, l.rate_revision, l.disputed ? l.disputed.reference : '']);
  rows.push(['', 'total_exact', '', s.total.exact.usd, '', '']);
  rows.push(['', 'total_rounded', '', s.total.rounded_usd, '', '']);
  return rows.map((r) => r.map((c) => /[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c)).join(',')).join('\n') + '\n';
}

/** Automatic collection and top-up are disabled until settlement, terms and approval exist. */
export function collect() { return fail('collection_disabled'); }
export function topUp() { return fail('collection_disabled'); }
