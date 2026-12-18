// Strict single-source reads for Cloudflare qualification C3 (#787, pilot #712).
//
// Under the strict source policy (#785) a network has exactly one approved
// Cloudflare-native source. This wrapper sits on one #212 HTTPS RPC adapter
// and adds what that policy needs and the default router (#205/#258) does not:
//
//   - no alternate provider: a failure is retried against the same source
//     with bounded, deterministic backoff, then reported; never re-routed;
//   - no client-supplied destination: the reader is built from a
//     server-held adapter and refuses any URL, endpoint or fallback option;
//   - failures classified into the cases C3 distinguishes (HTTP 200 carrying
//     an RPC error, HTTP 429, unsupported method, malformed response,
//     incomplete history, ...);
//   - hash-pinned reads that re-check the block hash after the read and
//     refuse the result on a before/after disagreement;
//   - log pagination bounded by the demonstrated range, never a guess;
//   - a proof-assurance label: a proof anchored to a header from the same
//     gateway is self-consistency, not independent consensus.
//
// Separate instances serve chain 1 and Sepolia; the adapter's identity gate
// (chain id + genesis hash) refuses the other network.

export const FAILURE_CLASSES = Object.freeze([
  "http_200_rpc_error", "http_429", "rpc_rate_limit", "unsupported_method", "malformed",
  "incomplete_history", "range_too_large", "timeout", "wrong_network", "transport_unavailable",
  "budget_exhausted", "hash_disagreement",
]);
export const RETRYABLE_CLASSES = Object.freeze(["http_429", "rpc_rate_limit", "timeout", "transport_unavailable"]);
export const ASSURANCE = Object.freeze(["independent_consensus", "same_source_consistency", "unverified"]);
export const STRICT_NETWORKS = Object.freeze({ ethereum: "eip155:1", sepolia: "eip155:11155111" });
const FORBIDDEN_OPTIONS = Object.freeze(["url", "endpoint", "destination", "fallback", "alternates", "router", "rpcUrl"]);

/** Map an adapter error { code, detail } to the C3 failure classes. */
export function classifyFailure(error) {
  const code = error?.code, detail = String(error?.detail ?? "");
  if (code === "rate_limited") return detail === "daily_ceiling" ? "budget_exhausted" : detail.startsWith("rpc_") ? "rpc_rate_limit" : "http_429";
  if (code === "timeout") return "timeout";
  if (code === "unsupported") return "unsupported_method";
  if (code === "malformed") return "malformed";
  if (code === "range_too_large") return "range_too_large";
  if (code === "wrong_network") return "wrong_network";
  if (code === "unavailable") {
    if (["no_archive", "rpc_-32000"].includes(detail)) return "incomplete_history";
    if (detail.startsWith("rpc_")) return "http_200_rpc_error";
    return "transport_unavailable";
  }
  return "malformed";
}

/** Deterministic exponential backoff (no jitter, so a replay is identical). */
export function backoffSchedule(retries, baseMs, capMs) {
  return Array.from({ length: Math.max(0, retries) }, (_, i) => Math.min(capMs, baseMs * 2 ** i));
}

/** Split [from, to] into ranges no wider than the demonstrated maximum. */
export function planLogRanges(from, to, maxRange) {
  if (!Number.isSafeInteger(maxRange) || maxRange < 1) throw new RangeError("no_demonstrated_range");
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) throw new RangeError("invalid_range");
  const out = [];
  for (let a = from; a <= to; a += maxRange) out.push([a, Math.min(to, a + maxRange - 1)]);
  return out;
}

/**
 * Proof assurance. Only a proof checked against a finalized header from an
 * independent trust domain, at a known depth, is independent consensus. A
 * header from the same gateway that served the proof proves self-consistency
 * only; an unknown depth or a missing finality marker blocks stronger claims.
 */
export function proofAssurance({ proofSource, anchorSource, anchorIndependent = false, proofDepth = null, finalized = false } = {}) {
  const reasons = [];
  if (!proofSource || !anchorSource) reasons.push("source_unknown");
  if (!Number.isSafeInteger(proofDepth) || proofDepth < 1) reasons.push("proof_depth_unknown");
  if (finalized !== true) reasons.push("finality_missing");
  if (reasons.length) return { level: "unverified", reasons };
  if (proofSource === anchorSource || anchorIndependent !== true) return { level: "same_source_consistency", reasons: ["anchor_same_source"] };
  return { level: "independent_consensus", reasons: [] };
}

/**
 * createStrictReader({ adapter, network, sleep, maxRetries, baseDelayMs, maxDelayMs, maxPages })
 * `adapter` is one #212 adapter; `sleep(ms)` is injected (tests pass a recorder).
 */
export function createStrictReader(opts = {}) {
  for (const k of FORBIDDEN_OPTIONS) if (k in opts) throw new TypeError(`strict reader takes no ${k}: the source is fixed server-side`);
  const { adapter, network, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxRetries = 3, baseDelayMs = 250, maxDelayMs = 4000, maxPages = 50 } = opts;
  if (!adapter || typeof adapter.getBlock !== "function") throw new TypeError("adapter required");
  if (!(network in STRICT_NETWORKS)) throw new TypeError(`network must be one of ${Object.keys(STRICT_NETWORKS).join(", ")}`);
  const schedule = backoffSchedule(maxRetries, baseDelayMs, maxDelayMs);

  async function read(op, request) {
    if (typeof adapter[op] !== "function") throw new TypeError(`unknown operation ${op}`);
    const waits = [];
    for (let attempt = 0; ; attempt++) {
      const env = await adapter[op](request);
      if (env.ok) return { ...env, network, attempts: attempt + 1, backoff_ms: waits, alternate_provider: false };
      const failure_class = classifyFailure(env.error);
      if (!RETRYABLE_CLASSES.includes(failure_class) || attempt >= schedule.length) {
        return { ...env, network, failure_class, attempts: attempt + 1, backoff_ms: waits, alternate_provider: false, exhausted: RETRYABLE_CLASSES.includes(failure_class) };
      }
      waits.push(schedule[attempt]);
      await sleep(schedule[attempt]);
    }
  }

  /** Read at `block` by hash, then confirm the hash still holds at that height. */
  async function pinnedRead(op, request) {
    const before = await read("getBlock", { block: request.block });
    if (!before.ok) return before;
    const r = await read(op, { ...request, block: undefined, blockHash: before.value.hash });
    if (!r.ok) return r;
    const after = await read("getBlock", { block: request.block });
    if (!after.ok) return after;
    if (after.value.hash !== before.value.hash) {
      return { ok: false, network, failure_class: "hash_disagreement", error: { code: "unavailable", detail: "hash_disagreement" },
        pinned: { number: request.block, before: before.value.hash, after: after.value.hash }, alternate_provider: false };
    }
    return { ...r, pinned: { number: request.block, hash: before.value.hash, rechecked: true } };
  }

  /** Logs over [fromBlock, toBlock], paged at the demonstrated range. */
  async function getLogsPaged({ fromBlock, toBlock, address } = {}, { maxRange }) {
    let ranges;
    try { ranges = planLogRanges(fromBlock, toBlock, maxRange); }
    catch (e) { return { ok: false, network, failure_class: "range_too_large", error: { code: "range_too_large", detail: e.message }, pages: 0, alternate_provider: false }; }
    if (ranges.length > maxPages) return { ok: false, network, failure_class: "range_too_large", error: { code: "range_too_large", detail: "max_pages" }, pages: 0, alternate_provider: false };
    const logs = [];
    for (const [a, b] of ranges) {
      const r = await read("getLogs", { fromBlock: a, toBlock: b, ...(address ? { address } : {}) });
      if (!r.ok) return { ...r, pages: logs.length, partial: true };
      logs.push(...r.value);
    }
    return { ok: true, network, value: logs, pages: ranges.length, ranges, alternate_provider: false };
  }

  return Object.freeze({ network, networkId: STRICT_NETWORKS[network], read, pinnedRead, getLogsPaged });
}

/**
 * Narrow the demonstrated log range between a span that worked and one that
 * was refused, by binary search with `tryRange(span) → Promise<boolean>`.
 * The result is the widest span observed to work, never wider.
 */
export async function refineLogRange(tryRange, { accepted, refused }) {
  let lo = accepted, hi = refused, probes = 0;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    probes += 1;
    if (await tryRange(mid)) lo = mid; else hi = mid;
  }
  return { max_log_range: lo, probes };
}
