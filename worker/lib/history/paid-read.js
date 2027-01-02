// worker/lib/history/paid-read.js — one paid history answer, end to end (#1882)
// ----------------------------------------------------------------------------
// Joins the rights gate (#1872) and the credit ledger:
//
//   rights → hold → source or cache → check → charge → rights again → send
//
// Without a right no hold is made. Every way out that sends nothing gives the
// hold back. A batch is a list of these calls: each member has its own key, its
// own price and its own outcome.
//
//   ledger     async { quote, reserve, capture, release, reverse, status }
//   check      (value) → true when the answer is complete and valid. A cached
//              answer that fails it counts as a miss.
//   candidates as for the rights gate. However many are tried, one price counts.
// ----------------------------------------------------------------------------

import { createRightsGate } from './rights-gate.js';

const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
/** sha256 over JSON with sorted keys. */
export async function digestOf(value) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(sorted(value)) ?? 'undefined'));
  return 'sha256:' + [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
/** Key of one batch member. Its fingerprint must cover the whole batch, so that a changed batch conflicts. */
export const memberKey = (key, index) => `${key}#${index}`;

const NOT_CHARGED = Object.freeze({ charged: false, units: '0' });

export function createPaidRead({ ledger, policy, cache = null, check, now = () => Date.now() }) {
  /** input: { key, project, method, tariff_version, request, call, candidates, cache_key } — `call` is everything the customer sent, for the fingerprint. */
  return async function paidRead(input) {
    const fingerprint = await digestOf({ method: input.method, project: input.project, request: { ...input.request, parts: undefined }, call: input.call });
    let hold = null, refused = null, receipt = null, paid = null, unsure = false;

    // Made once, on the first step that costs something. A refusal stops every later step.
    const reserve = async () => {
      if (refused) throw new Error(refused.code);
      if (hold || paid) return;
      let r;
      try { r = await ledger.reserve({ key: input.key, environment: input.request.environment, fingerprint, project: input.project, method: input.method, tariff_version: input.tariff_version }); }
      catch { refused = { code: 'ledger_unavailable' }; throw new Error(refused.code); }
      if (!r.ok) { refused = r; throw new Error(r.code); }
      if (r.replay) { if (r.receipt.state === 'captured') paid = r.receipt; else { refused = { code: 'charge_reversed', receipt: r.receipt }; throw new Error(refused.code); } } else hold = r;
    };

    /** What the ledger knows about this key. A failed repeat must not say "not charged". null: nobody could say, or an attempt is still open. */
    const known = async () => {
      let r = paid ?? refused?.receipt;
      if (!r) {
        let s;
        try { s = await ledger.status({ key: input.key }); } catch { return { usage: null }; }
        if (!s?.ok) return { usage: s?.code === 'hold_unknown' ? NOT_CHARGED : null };
        r = s.receipt;
      }
      if (r.state === 'held') return { usage: null };
      // Another project's receipt is not shown, also when the key is the same.
      return { usage: r.usage, ...(r.state !== 'released' && r.project === input.project ? { receipt: r } : {}) };
    };

    const gate = createRightsGate({
      policy, cache, now, usable: check,
      charge: async ({ from }, value) => {
        await reserve();
        if (!(await check(value))) { refused = { code: 'result_invalid' }; throw new Error(refused.code); }
        const result = await digestOf(value);
        // Paid before, response lost: the same answer goes out again without a charge, another one does not.
        if (paid) { if (paid.result !== result) { refused = { code: 'result_changed', receipt: paid }; throw new Error(refused.code); } receipt = paid; return; }
        const args = { key: input.key, attempt: hold.attempt, result, from_cache: from === 'cache' };
        let c;
        // The reply of the ledger can be lost after it has charged. The same capture again finds that out.
        try { c = await ledger.capture(args); } catch { try { c = await ledger.capture(args); } catch { unsure = true; throw new Error('ledger_unavailable'); } }
        if (!c.ok) { refused = c; throw new Error(c.code); }
        receipt = c.receipt;
      },
    });

    const out = await gate({
      key: input.cache_key, request: input.request,
      candidates: input.candidates.map((c) => ({ ...c, read: async () => {
        await reserve();
        const value = await c.read();
        if (!(await check(value))) throw new Error('result_invalid'); // the next candidate may still answer
        return value;
      } })),
    });

    if (out.ok) return { ok: true, value: out.value, usage: receipt.usage, receipt, replay: paid !== null };
    if (out.reverse_charge && !paid) {
      // The right ended while the charge was booked. If this fails, the answer stays unsent and the charge is listed for a person.
      let back = null;
      try { back = await ledger.reverse({ key: input.key, reason: out.reason }); } catch { /* reported below */ }
      return { ok: false, reason: out.reason, ...(back?.ok ? { usage: NOT_CHARGED, receipt: back.receipt } : { usage: receipt.usage, reversal_pending: true, receipt }) };
    }
    // If this is lost too, the hold ends by itself after its lifetime.
    let released = false;
    if (hold) { try { released = (await ledger.release({ key: input.key, attempt: hold.attempt, reason: refused?.code ?? out.reason })).ok; } catch { /* expires */ } }
    // Nobody confirmed whether the charge was booked. Nothing was sent, and the same key finds out without a second charge.
    if (unsure && !released) return { ok: false, reason: 'charge_unconfirmed', usage: null, retry_same_key: true };
    // A right that ends during a repeat stops the repeat. The first answer was sent, so its charge stays.
    return { ok: false, reason: refused?.code ?? out.reason, ...(released ? { usage: NOT_CHARGED } : await known()), ...(refused?.quote ? { quote: refused.quote } : {}), ...(refused?.retry_at ? { retry_at: refused.retry_at } : {}) };
  };
}
