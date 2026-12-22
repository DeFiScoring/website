// worker/lib/ai-adapter.js — stub-first Workers AI adapter that records a
// usage receipt for every attempt (#857). Price logic: usage-pricebook.js.
// ----------------------------------------------------------------------------
// The adapter takes an injected binding with `run(model, input, { signal })`.
// Tests pass a mock; default CI has no AI binding, and nothing here falls
// back to any other provider. Only the two price-book models are allowed, and
// only through the binding: a URL or another model id is refused before any
// call.
//
// Receipt fields: model, api_variant, request_id, attempt, status,
// usage {prompt_tokens, completion_tokens, source}, reasoning_included,
// cache_hit, finish_reason, rate_revision, agreement_status,
// reconciliation (null until a provider count is matched), neurons (vendor).
//
// Reasoning tokens: the model pages (read 2026-12-16) do not document whether
// reasoning tokens are inside completion_tokens, so reasoning_included is
// 'unknown' and the route stays unqualified (nonbillable).
// ----------------------------------------------------------------------------

import { PRICE_BOOK } from './usage-pricebook.js';

export const API_VARIANT = 'binding:ai.run/messages';
export const AGREEMENT_STATUS = 'none';         // no customer tariff agreed for any route
export const NEURONS_PER_M = Object.freeze({     // published 2026-12-16, vendor cost only
  '@cf/openai/gpt-oss-20b': { input: 18182, output: 27273 },
  '@cf/openai/gpt-oss-120b': { input: 31818, output: 68182 },
});

const fail = (code) => ({ ok: false, code });

/** Conservative input-envelope bound used for quotes only, never for charging. */
export function inputEnvelope({ system = '', messages = [], evidence = '', tools = [] }) {
  const enc = new TextEncoder();
  const bytes = enc.encode(system).length + messages.reduce((a, m) => a + enc.encode(m.content || '').length, 0)
    + enc.encode(typeof evidence === 'string' ? evidence : JSON.stringify(evidence)).length + enc.encode(JSON.stringify(tools)).length;
  const overhead = 16 * (messages.length + 1) + 64;   // role markers and chat template, rounded up
  // One token per byte is the worst case for a byte-level BPE; it never undercounts.
  return { bytes, max_input_tokens: bytes + overhead, basis: 'upper bound: 1 token per UTF-8 byte + template overhead', estimate: true };
}

function vendorNeurons(model, usage) {
  const n = NEURONS_PER_M[model];
  if (!n || !usage) return null;
  return Math.ceil((usage.prompt_tokens * n.input + usage.completion_tokens * n.output) / 1e6);
}

/**
 * Run one attempt. Never throws for a provider failure: the failure is the
 * receipt. `timeout_ms` aborts and records timed_out; `signal` lets the
 * caller cancel (canceled).
 */
export async function runAttempt(binding, { model, messages, max_tokens, request_id, attempt = 1, timeout_ms = 30_000, signal = null, cache = null, now = Date.now(), rate_revision = PRICE_BOOK.revision }) {
  if (!binding || typeof binding.run !== 'function') return fail('no_binding');
  if (typeof model !== 'string' || /^https?:/i.test(model) || !PRICE_BOOK.models[model]) return fail('destination_not_allowed');
  if (!request_id) return fail('request_id_required');
  const base = { request_id, attempt, model, api_variant: API_VARIANT, rate_revision, agreement_status: AGREEMENT_STATUS,
    reasoning_included: 'unknown', reconciliation: null, started_at: new Date(now).toISOString() };
  const key = cache ? JSON.stringify([model, messages, max_tokens]) : null;
  if (cache && cache.has(key)) {
    return { ok: true, output: cache.get(key), receipt: { ...base, status: 'cached', cache_hit: true, usage: null, finish_reason: null, neurons: 0 } };
  }
  const ac = new AbortController();
  const onAbort = () => ac.abort('canceled');
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort); }
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => { ac.abort('timeout'); rej(Object.assign(new Error('timeout'), { timeout: true })); }, timeout_ms); });
  let res;
  try {
    res = await Promise.race([binding.run(model, { messages, max_tokens }, { signal: ac.signal }), timeout]);
  } catch (e) {
    const status = e && e.timeout ? 'timed_out' : ac.signal.reason === 'canceled' ? 'canceled' : 'rejected';
    return { ok: false, code: status, receipt: { ...base, status, cache_hit: false, usage: null, finish_reason: null, neurons: null, error_class: e?.name ?? 'Error' } };
  } finally { clearTimeout(timer); }
  const u = res && res.usage;
  const usage = u && Number.isInteger(u.prompt_tokens) && Number.isInteger(u.completion_tokens)
    ? { prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens, source: 'provider' } : null;
  const finish = res?.choices?.[0]?.finish_reason ?? res?.finish_reason ?? null;
  const status = !usage ? 'missing_usage' : finish === 'length' ? 'truncated' : 'complete';
  const output = res?.choices?.[0]?.message?.content ?? res?.response ?? null;
  if (cache && status === 'complete') cache.set(key, output);
  return { ok: true, output, receipt: { ...base, status, cache_hit: false, usage, finish_reason: finish, neurons: vendorNeurons(model, usage) } };
}

/** Mark earlier attempts of the same request as superseded internal retries. */
export function supersede(receipts) {
  const last = new Map();
  for (const r of receipts) if (!last.has(r.request_id) || r.attempt > last.get(r.request_id)) last.set(r.request_id, r.attempt);
  return receipts.map((r) => (r.attempt < last.get(r.request_id) && r.status !== 'cached' ? { ...r, status: 'retried' } : r));
}
