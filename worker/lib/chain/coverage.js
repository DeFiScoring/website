// worker/lib/chain/coverage.js
// ----------------------------------------------------------------------------
// Which blocks an endpoint can answer for, per kind of read (#1874).
//
// A node may keep receipts and have deleted state, or have a gap in the middle
// of its history. So there is no single "archive from block N". Each method has
// its own intervals, and a hole stays a hole.
//
// An interval is made from points that were checked against a known, non-empty
// answer with independent evidence. It joins two neighbouring points only when
// both passed, they are at most `maxGap` blocks apart, and no format or storage
// boundary (`epochs`) lies unchecked between them. It is a sample, and says so:
// `basis: "sampled"`. One point covers one block. A wrong answer withdraws the
// method as a whole: a source that is wrong once is not trusted in between.
//
// Pure: no storage and no clock. `maxGap` and `ttlMs` have no default, because
// how dense the sample must be and how long it holds are owner decisions.
// ----------------------------------------------------------------------------
import { OPERATIONS, defineAdapter, ChainError } from "./interface.js";

/** What can be missing by itself, and the operations that show it. */
export const COVERAGE_METHODS = Object.freeze({
  headers: ["getBlock"], bodies: ["getBlockTransactions"], transactions: ["getTransaction"], receipts: ["getReceipt"],
  logs: ["getLogs"], state: ["getBalanceAt", "getNonceAt", "getCodeAt", "getStorageAt"], calls: ["callAt"],
});
const METHOD_OF = new Map(Object.entries(COVERAGE_METHODS).flatMap(([m, ops]) => ops.map((op) => [op, m])));
const isNo = (n) => Number.isSafeInteger(n) && n >= 0;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** An answer that a node without the data could also give. It proves nothing. */
function isEmpty(v) {
  if (v == null || v === 0 || v === "" || v === "0") return true;
  if (typeof v === "string") return /^0x0*$/.test(v);
  if (Array.isArray(v)) return v.length === 0;
  return typeof v === "object" && (v.none === true || Object.keys(v).length === 0);
}
/** Every field the vector names, exactly. Fields it does not name (`raw`) are not compared. */
function matches(got, want) {
  if (Array.isArray(want)) return Array.isArray(got) && got.length === want.length && want.every((w, i) => matches(got[i], w));
  if (want && typeof want === "object") return !!got && typeof got === "object" && Object.keys(want).every((k) => matches(got[k], want[k]));
  return got === want;
}

function problemOf(v, endpointId, { from, to }) {
  if (!v || !COVERAGE_METHODS[v.method]?.includes(v.op)) return "method";
  if (!isNo(v.block) || v.block < from || v.block > to) return "outside_range";
  if (typeof v.hash !== "string" || !v.hash) return "no_block_hash";
  if (!v.evidence || typeof v.evidence.source !== "string" || !v.evidence.source || typeof v.evidence.locator !== "string" || !v.evidence.locator) return "no_evidence";
  if (v.evidence.source === endpointId) return "evidence_not_independent";
  if (isEmpty(v.expect)) return "empty_vector";
  if (!OPERATIONS[v.op].request(v.request)) return "request";
  // The request must read the block the vector is about.
  if (v.op === "getLogs" ? v.request.fromBlock !== v.block || v.request.toBlock !== v.block : "block" in v.request && v.request.block !== v.block) return "request_block";
  return null;
}

/**
 * Check an endpoint against known answers.
 *   vectors  [{ method, op, block, hash, request, expect, evidence: { source, locator } }]
 *   range    { from, to }: the claimed first block and a recent final block
 *   epochs   blocks where a format or the storage changes; the two sides, e-1 and e, are checked apart
 * Returns { endpoint_id, range, max_gap, finalized, checked_at, expires_at, methods: { <method>: { state, intervals, holes, points } } }.
 * `finalized` is the endpoint's final block at the time of the check, or null when it gave none.
 * state: qualified (the whole range) | partial | none | mismatch | not_checked.
 */
export async function checkCoverage({ adapter, vectors, range, epochs = [], maxGap, ttlMs, now }) {
  if (!isNo(range?.from) || !isNo(range?.to) || range.from > range.to) throw new TypeError("checkCoverage: range");
  if (!isNo(maxGap) || maxGap < 1) throw new TypeError("checkCoverage: maxGap must be set");
  if (!isNo(ttlMs) || ttlMs < 1) throw new TypeError("checkCoverage: ttlMs must be set");
  if (!Number.isFinite(now)) throw new TypeError("checkCoverage: now");
  if (!epochs.every(isNo)) throw new TypeError("checkCoverage: epochs");
  for (const [i, v] of vectors.entries()) { const p = problemOf(v, adapter.id, range); if (p) throw new TypeError(`checkCoverage: vector ${i}: ${p}`); }

  const head = await adapter.getHead({ tag: "finalized" });
  const methods = {};
  for (const method of Object.keys(COVERAGE_METHODS)) {
    const points = new Map();   // block → { block, hash, result, evidence }; a block passes when all its vectors do
    for (const v of vectors.filter((x) => x.method === method)) {
      const r = await adapter[v.op](v.request);
      const result = !r.ok ? `${r.error.code}${r.error.detail ? ":" + r.error.detail : ""}` : !same(r.block?.hash, v.hash) || r.block.number !== v.block || !matches(r.value, v.expect) ? "mismatch" : "pass";
      const before = points.get(v.block);
      if (!before || before.result === "pass" || (result === "mismatch" && before.result !== "mismatch")) points.set(v.block, { block: v.block, hash: v.hash, result, evidence: { ...v.evidence } });
    }
    methods[method] = intervalsOf([...points.values()].sort((a, b) => a.block - b.block), range, epochs, maxGap);
  }
  return deepFreeze({ endpoint_id: adapter.id, range: { ...range }, max_gap: maxGap, finalized: head.ok ? head.value.number : null, checked_at: now, expires_at: now + ttlMs, methods });
}

function intervalsOf(points, { from, to }, epochs, maxGap) {
  const all = (reason) => [{ from, to, reason }];
  if (!points.length) return { state: "not_checked", intervals: [], holes: all("not_checked"), points };
  if (points.some((p) => p.result === "mismatch")) return { state: "mismatch", intervals: [], holes: all("mismatch"), points };
  // Malformed answers are wrong answers too: the source does not say it lacks the data.
  if (points.some((p) => p.result.startsWith("malformed"))) return { state: "mismatch", intervals: [], holes: all("malformed"), points };
  const intervals = [], reasons = [];   // reasons[i]: why interval i does not reach interval i + 1
  let failed = null, last = null;
  for (const p of points) {
    if (p.result !== "pass") { failed ??= p.result; continue; }
    const open = intervals.at(-1);
    const why = !open ? null : failed ?? (p.block - last > maxGap ? "sample_too_sparse" : epochs.some((e) => e > last && e <= p.block && !(last === e - 1 && p.block === e)) ? "boundary_not_checked" : null);
    if (open && !why) { open.to = p.block; open.points += 1; } else {
      reasons.push(open ? why : failed ?? "not_checked");
      intervals.push({ from: p.block, to: p.block, points: 1, basis: "sampled" });
    }
    failed = null; last = p.block;
  }
  if (!intervals.length) return { state: "none", intervals, holes: all(failed), points };
  const holes = [];
  const hole = (a, b, reason) => { if (a <= b) holes.push({ from: a, to: b, reason }); };
  hole(from, intervals[0].from - 1, reasons[0]);
  for (let i = 1; i < intervals.length; i++) hole(intervals[i - 1].to + 1, intervals[i].from - 1, reasons[i]);
  hole(intervals.at(-1).to + 1, to, failed ?? "not_checked");
  return { state: holes.length || intervals.length > 1 ? "partial" : "qualified", intervals, holes, points };
}
const deepFreeze = (o) => { for (const v of Object.values(o)) if (v && typeof v === "object") deepFreeze(v); return Object.freeze(o); };

/** May a read of this method over [from, to] be answered? → { ok: true } | { ok: false, reason } */
export function covers(coverage, method, from, to, now) {
  const m = coverage?.methods?.[method];
  if (!m) return { ok: false, reason: "not_checked" };
  if (!(now < coverage.expires_at)) return { ok: false, reason: "expired" };
  if (m.state === "mismatch") return { ok: false, reason: "mismatch" };
  return isNo(from) && isNo(to) && from <= to && m.intervals.some((i) => i.from <= from && to <= i.to) ? { ok: true } : { ok: false, reason: m.state === "not_checked" ? "not_checked" : "outside_coverage" };
}

/**
 * Does this endpoint have the method's history from block `from` on? → { ok: true } | { ok: false, reason }
 * The check must reach the end of its range, and that end must have been recent: no further from the final
 * block of then than two points may lie apart. Blocks that became final since are new, not history; how long
 * the check holds for them is `ttlMs`.
 */
export function reachesBack(coverage, method, from, now) {
  const c = covers(coverage, method, from, coverage?.range?.to, now);
  if (!c.ok) return c;
  return isNo(coverage.finalized) && coverage.finalized - coverage.range.to <= coverage.max_gap ? c : { ok: false, reason: "range_end_not_recent" };
}

/** The first block of the interval that reaches the end of the checked range, or null. */
export function floorOf(coverage, method, now) {
  const last = coverage?.methods?.[method]?.intervals.at(-1);
  return last && now < coverage.expires_at && last.to === coverage.range.to ? last.from : null;
}

/**
 * The same adapter, held to its coverage: a read outside it is refused, with
 * no value, and where the request names its blocks nothing is sent. Blocks
 * after the checked range are not covered either. `coverage` is a function, so
 * a new check or a withdrawal holds from the next read on.
 */
export function coveredAdapter(adapter, { coverage, clock = () => Date.now() }) {
  const own = () => { const c = coverage(); return c?.endpoint_id === adapter.id ? c : null; };   // another endpoint's check says nothing about this one
  const need = (method, from, to) => { const c = covers(own(), method, from, to, clock()); if (!c.ok) throw new ChainError("unavailable", "coverage:" + c.reason); };
  const operations = {};
  for (const op of Object.keys(OPERATIONS)) {
    if (!adapter.supports(op)) continue;
    const method = METHOD_OF.get(op);
    operations[op] = async (request, ctx) => {
      if (method === "logs") need(method, request.fromBlock, request.toBlock);
      else if (method && request.block != null) need(method, request.block, request.block);
      const r = await adapter[op](request, ctx);
      if (!r.ok) throw new ChainError(r.error.code, r.error.detail);
      if (method && method !== "logs") need(method, r.block?.number, r.block?.number);  // a hash does not say which block it is
      return { value: r.value, block: r.block, finality: r.finality };
    };
  }
  return defineAdapter({ id: adapter.id, operations, clock });
}
