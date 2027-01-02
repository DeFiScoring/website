// Limits of one gateway (#1881). None has a default: a missing one keeps the
// service off. The numbers need a measurement (#1884) and the owner.
//
// createLimiter counts in memory, which is right inside one Durable Object and
// for tests. Several isolates that each count for themselves would multiply
// every limit, so the gateway takes the limiter as a part. Every answer of it may
// be a promise, and the gateway waits for none of them without an end.

export const LIMIT_NAMES = Object.freeze([
  "deadline_ms",            // reading the body, the key check and all reads of one request
  "settle_ms",              // one step that books, frees or looks up a charge, gives a place back, or checks the key at the end
  "response_bytes",
  "organization_open", "global_open",                                    // requests at the same time
  "project_per_minute", "organization_per_minute", "global_per_minute",   // members asked, charged or not
  "organization_failed_per_minute",                                       // reads that cost a source and were free
  "peer_refused_per_minute",                                              // refused keys from one address, and those being looked up
]);
const WINDOW = 60_000;
/** Names of limits that are missing or impossible ([] when usable). */
export function limitProblems(l) {
  const bad = LIMIT_NAMES.filter((k) => !(Number.isSafeInteger(l?.[k]) && l[k] > 0));
  // A hold of the ledger lives two minutes. A request has to be over before that.
  if (!bad.length && l.deadline_ms + 8 * l.settle_ms > 100_000) bad.push("deadline_ms");
  // Both also count what is still running. Below the places of one organization they would refuse customers who do nothing wrong.
  for (const k of ["organization_failed_per_minute", "peer_refused_per_minute"]) if (!bad.length && l[k] < l.organization_open) bad.push(k);
  return bad;
}

export function createLimiter({ limits, now = () => Date.now() }) {
  const open = new Map(); let counts = new Map(), window = -1;
  const roll = () => { const w = Math.floor(now() / WINDOW); if (w !== window) { window = w; counts = new Map(); } };
  const wait = () => Math.max(1, Math.ceil(((window + 1) * WINDOW - now()) / 1000));
  /** All or nothing, so that a refused request does not use up a limit. */
  function add(rows, n) {
    roll();
    const over = rows.find(([key, max]) => (counts.get(key) ?? 0) + n > max);
    if (over) return { ok: false, code: over[2] ?? "rate_limited", retry_after_s: wait() };
    for (const [key] of rows) counts.set(key, (counts.get(key) ?? 0) + n);
    return { ok: true };
  }
  const full = (key, max) => { roll(); return (counts.get(key) ?? 0) >= max; };
  /** Counted before the work and taken back after it, so that many at the same moment cannot pass the limit. */
  function place(key, max) {
    const r = add([[key, max]], 1), c = counts; let held = r.ok;
    return r.ok ? { ok: true, back() { if (!held) return; held = false; c.set(key, c.get(key) - 1); } } : r;
  }
  return {
    /** One place among the requests that run. back() gives it back once. */
    async open({ organization }) {
      const rows = [[`o:${organization}`, limits.organization_open, "rate_limited"], ["all", limits.global_open, "at_capacity"]];
      const over = rows.find(([k, max]) => (open.get(k) ?? 0) >= max);
      if (over) return { ok: false, code: over[2], retry_after_s: 1 };
      for (const [k] of rows) open.set(k, (open.get(k) ?? 0) + 1);
      let held = true;
      return { ok: true, back() { if (!held) return; held = false; for (const [k] of rows) { const n = open.get(k) - 1; if (n) open.set(k, n); else open.delete(k); } } };
    },
    async members({ organization, project }, n) {
      if (full(`f:${organization}`, limits.organization_failed_per_minute)) return { ok: false, code: "rate_limited", retry_after_s: wait() };
      return add([[`p:${organization}/${project}`, limits.project_per_minute], [`o:${organization}`, limits.organization_per_minute], ["all", limits.global_per_minute, "at_capacity"]], n);
    },
    /** Before a source is asked. back() when an answer came of it: what stays are reads that cost a source and were free. */
    async reading({ organization }) { return place(`f:${organization}`, limits.organization_failed_per_minute); },
    /** Before a key is looked up. back() when the key works: what stays are refused keys. */
    async peer(peer) { return place(`x:${peer}`, limits.peer_refused_per_minute); },
  };
}
