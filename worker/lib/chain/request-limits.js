// worker/lib/chain/request-limits.js
// ----------------------------------------------------------------------------
// The request limits of an endpoint while it serves (#212, scope 5). They come
// from the registry row. There is no default: a limit nobody set is not
// enforced, and `limitsOf` says that it is not set.
//
//   rate, concurrency   counted in this Worker instance (egress.js createBudget)
//   daily ceiling       counted by `counter`, which all instances share
//
// `counter.add({ endpointId, day, n })` adds n and returns the day's total with
// it, in one atomic step. There is none yet, and the registry has no field for a
// ceiling (docs/decisions/endpoint-request-ceiling.md). A ceiling without a
// counter that answers counts as spent: a limit that cannot be checked is not
// "no limit". The caller then asks the next source.
// ----------------------------------------------------------------------------
import { EgressError, createBudget } from "./egress.js";

const DAY_MS = 86_400_000;
const COUNTER_MS = 250;     // a counter that hangs must not use up the time of the read
const isLimit = (n) => Number.isSafeInteger(n) && n > 0;

/** The limits of a registry row. `null` is "not set"; `unset` names those. */
export function limitsOf(ep) {
  const rate = ep.rate_requests != null && ep.rate_interval_s != null ? { requests: ep.rate_requests, interval_s: ep.rate_interval_s, burst: ep.rate_burst ?? ep.rate_requests } : null;
  const out = { rate, concurrency: ep.rate_concurrency ?? null, batch: ep.batch_max ?? null, daily: ep.daily_request_ceiling ?? null };
  return { ...out, unset: Object.keys(out).filter((k) => out[k] === null) };
}

/**
 * createLimits({ clock, counterMs }) → { acquire(ep, { counter, signal }) → release }
 * One request: `acquire` before it, `release` after its whole answer was read.
 * The slot also ends with `signal`, the time limit of the request, and by
 * itself after a fixed time (egress.js createBudget). Throws an EgressError
 * rate_exhausted, concurrency_exhausted, daily_ceiling or timeout, and then
 * nothing may be sent.
 */
export function createLimits({ clock = Date.now, counterMs = COUNTER_MS } = {}) {
  const budget = createBudget({ clock });
  const spent = new Map();   // endpoint → the UTC day whose ceiling is used up, and that ceiling
  async function count(ep, counter) {
    const ceiling = ep.daily_request_ceiling, day = Math.floor(clock() / DAY_MS);
    const refuse = (reason) => { throw new EgressError("daily_ceiling", { endpoint_id: ep.id, reason }, 429); };
    if (!isLimit(ceiling)) refuse("invalid");
    const known = spent.get(ep.id);
    if (known?.day === day && known.ceiling >= ceiling) refuse("spent");
    if (typeof counter?.add !== "function") refuse("no_counter");
    let timer, total = null;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), counterMs); });
    try { total = await Promise.race([Promise.resolve(counter.add({ endpointId: ep.id, day, n: 1 })), late]); } catch { /* total stays null */ } finally { clearTimeout(timer); }
    if (!isLimit(total)) refuse("counter_unreadable");
    if (total > ceiling) { spent.set(ep.id, { day, ceiling }); refuse("spent"); }
  }
  return {
    async acquire(ep, { counter = null, signal = null } = {}) {
      const late = () => { if (signal?.aborted) throw new EgressError("timeout", { endpoint_id: ep.id }, 504); };
      late();
      const release = budget.acquire(ep);
      try { if (ep.daily_request_ceiling != null) await count(ep, counter); late(); }
      catch (e) { release(); throw e; }
      signal?.addEventListener("abort", release, { once: true });
      return release;
    },
    inflight: budget.inflight,
  };
}
