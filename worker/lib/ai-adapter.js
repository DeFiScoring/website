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

import { PRICE_BOOK, WORKERS_AI_VARIANT, validTokenCount } from './usage-pricebook.js';

export const API_VARIANT = WORKERS_AI_VARIANT;
export const AGREEMENT_STATUS = 'none';         // no customer tariff agreed for any route
export const NEURONS_PER_M = Object.freeze({     // published 2026-12-16, vendor cost only
  '@cf/openai/gpt-oss-20b': { input: 18182, output: 27273 },
  '@cf/openai/gpt-oss-120b': { input: 31818, output: 68182 },
});

const fail = (code) => ({ ok: false, code });

/** Count the complete serialized envelope and add an allowance for the unknown chat template. */
export function inputEnvelope(input) {
  const bytes = new TextEncoder().encode(JSON.stringify(input)).length;
  const template_allowance = 16 * ((input.messages?.length ?? 0) + 1) + 64;
  return { bytes, template_allowance, max_input_tokens: bytes + template_allowance, basis: '1 token per UTF-8 byte plus provisional template allowance', estimate: true };
}

export function expectedNeurons(model, pin, out) {
  const n = NEURONS_PER_M[model];
  if (!Object.hasOwn(NEURONS_PER_M, model) || !validTokenCount(pin) || !validTokenCount(out)) return null;
  const micro = BigInt(pin) * BigInt(n.input) + BigInt(out) * BigInt(n.output);
  return Number((micro + 999_999n) / 1_000_000n);
}

/**
 * Run one attempt. Never throws for a provider failure: the failure is the
 * receipt. `timeout_ms` aborts and records timed_out; `signal` lets the
 * caller cancel (canceled).
 */
export async function runAttempt(binding, { model, messages, max_tokens, request_id, attempt = 1, timeout_ms = 30_000, signal = null, cache = null, now = Date.now(), rate_revision = PRICE_BOOK.revision }) {
  if (!binding || typeof binding.run !== 'function') return fail('no_binding');
  if (typeof model !== 'string' || !Object.hasOwn(PRICE_BOOK.models, model)) return fail('destination_not_allowed');
  if (typeof request_id !== 'string' || !request_id.trim()) return fail('request_id_required');
  if (!Number.isSafeInteger(attempt) || attempt < 1) return fail('invalid_attempt');
  if (max_tokens !== undefined && (!validTokenCount(max_tokens) || max_tokens === 0)) return fail('invalid_max_tokens');
  const input = { messages, max_tokens };
  const started_at = new Date(now).toISOString();
  const base = { request_id, attempt, model, api_variant: API_VARIANT, rate_revision, agreement_status: AGREEMENT_STATUS,
    reasoning_included: 'unknown', provider_cache_included: 'unknown', reconciliation: null, started_at, requested_at: started_at,
    input_envelope: inputEnvelope(input), max_output_tokens: max_tokens ?? null };
  const interrupted = (status, error_class = 'Error') => ({ ok: false, code: status,
    receipt: { ...base, status, cache_hit: false, usage: null, finish_reason: null, neurons: null, error_class } });
  if (signal?.aborted) return interrupted('canceled', 'AbortError');
  const key = cache ? JSON.stringify([model, messages, max_tokens]) : null;
  if (cache && cache.has(key)) {
    return { ok: true, output: cache.get(key), receipt: { ...base, status: 'cached', cache_hit: true, usage: null, finish_reason: null, neurons: 0 } };
  }
  const ac = new AbortController();
  let stop;
  const interruption = new Promise((_, reject) => {
    stop = (status) => {
      ac.abort(status);
      reject(new Error(status));
    };
  });
  const onAbort = () => stop('canceled');
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => stop('timed_out'), timeout_ms);
  let res;
  try {
    const call = Promise.resolve().then(() => {
      ac.signal.throwIfAborted();
      return binding.run(model, input, { signal: ac.signal });
    });
    res = await Promise.race([interruption, call]);
  } catch (e) {
    return interrupted(ac.signal.reason ?? 'rejected', e?.name);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  const u = res && res.usage;
  const usage = u && validTokenCount(u.prompt_tokens) && validTokenCount(u.completion_tokens)
    ? { prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens, source: 'provider' } : null;
  const finish = res?.choices?.[0]?.finish_reason ?? res?.finish_reason ?? null;
  const receipt = { ...base, cache_hit: false, usage, finish_reason: finish, neurons: expectedNeurons(model, usage?.prompt_tokens, usage?.completion_tokens) };
  const exceedsCap = max_tokens !== undefined && usage && usage.completion_tokens > max_tokens;
  if (exceedsCap || (usage && finish !== 'stop' && finish !== 'length')) {
    return { ok: false, code: 'rejected', receipt: { ...receipt, status: 'rejected',
      rejection_reason: exceedsCap ? 'output_cap_exceeded' : 'unverified_finish' } };
  }
  const status = !usage ? 'missing_usage' : finish === 'length' ? 'truncated' : 'complete';
  const output = res?.choices?.[0]?.message?.content ?? res?.response ?? null;
  if (cache && status === 'complete') cache.set(key, output);
  return { ok: true, output, receipt: { ...receipt, status } };
}

/** Mark earlier attempts of the same request as superseded internal retries. */
export function supersede(receipts) {
  const last = new Map();
  for (const r of receipts) if (!last.has(r.request_id) || r.attempt > last.get(r.request_id)) last.set(r.request_id, r.attempt);
  return receipts.map((r) => (r.attempt < last.get(r.request_id) && r.status !== 'cached' ? { ...r, status: 'retried' } : r));
}
