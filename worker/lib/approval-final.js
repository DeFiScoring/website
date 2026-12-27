// Approval scans that read final blocks through the chain reader (#1720).
// Contract: docs/data-contracts/chain-reader.md
//
// The wallet's cursor stays a block number under the job "approval-scan", so a
// rollback still understands it. This file keeps a second row beside it:
//
//   { block, hash, final, logs: [{ id, block, since }] }
//
//   block, hash  the cursor and the hash of its block; null when the present
//                path set it, which names no hash and reads up to the newest block
//   final        up to where a scan has read final blocks, or null. When the hash does not match,
//                the scan goes back to it: no block up to there can have been replaced
//   logs         the approvals of the last scans. A rule has dealt with one when
//                its own cursor is at or past `since`: usually the block of the
//                log, and for one that a replaced block brought in, the end of
//                the scan that found it.
import { approvalTopics, readApprovalLogs } from "./approvals.js";
import { publishable, targetPointer } from "./chain/finality.js";
import { APPROVED_RULES } from "./chain/finality-policies.js";
import { planLogRanges } from "./chain/strict-gateway.js";
import { advanceCheckpoint, readCheckpoint } from "./jobs.js";

export const APPROVAL_FINAL_JOB = "approval-scan-final";
// A final block is normally about 13 to 20 minutes old. One this old says that the
// source or the network has stopped, and waiting for it would hold alerts back.
const FINAL_MAX_AGE_MS = 3600_000;
const HEAD_MAX_AGE_MS = 300_000;       // every tier-1 network makes a block within seconds
const MAX_RANGES = 10;                 // requests for logs in one scan
const KEEP_BLOCKS = 50_400, KEEP = 100; // about a week, longer than a rule waits after an alert

/** The approved rule of a chain that this reader may serve, or null. */
export function finalPolicy(reader, chainId, policies = APPROVED_RULES) {
  const policy = policies.get(chainId) || null;
  return reader?.modeOf?.(chainId) === "on" && publishable(policy).ok ? policy : null;
}

/** The block a scan goes up to: { number, hash }, or { reason }. */
export async function finalHead(reader, chainId, policy, now = Date.now()) {
  let failed = null;
  const ask = (op) => async (q) => { const r = await reader.read(chainId, op, q); if (!r.ok) failed = r.reason; return r; };
  const p = await targetPointer({ getHead: ask("getHead"), getBlock: ask("getBlock") }, policy, "published");
  if (!p.ok) return { reason: failed || "finality_unavailable" };
  const b = await reader.read(chainId, "getBlock", { block: p.number });
  if (!b.ok) return { reason: b.reason };
  if (b.value.hash.toLowerCase() !== p.hash.toLowerCase()) return { reason: "block_replaced" };
  if (now - b.value.timestamp * 1000 > FINAL_MAX_AGE_MS) return { reason: "final_block_too_old" };
  return { number: p.number, hash: p.hash.toLowerCase() };
}

/** Does the node a chain's state is read from follow the chain? One that stands still would show an old health factor. */
export async function headIsFresh(reader, chainId, now = Date.now()) {
  const h = await reader.read(chainId, "getHead", { tag: "latest" });
  const b = h.ok ? await reader.read(chainId, "getBlock", { block: h.value.number }) : h;
  return b.ok ? (now - b.value.timestamp * 1000 <= HEAD_MAX_AGE_MS ? null : "head_too_old") : b.reason;
}

/** Is `row` still the block at `base`? { same } or { reason } when that cannot be read. */
export async function sameBlock(reader, chainId, row, base) {
  if (!row || row.block !== base || !row.hash) return { same: false };
  const b = await reader.read(chainId, "getBlock", { block: base });
  return b.ok ? { same: b.value.hash.toLowerCase() === row.hash } : { reason: b.reason };
}

/**
 * How far a cursor whose block is not confirmed goes back: to the final block
 * its row names. Without one, by twice as many blocks as are not final now: the
 * cursor was at most the newest block when it was set, and that distance varies.
 */
export async function backTo(reader, chainId, row, base, final) {
  if (row && row.final !== null) return { block: Math.min(base, row.final) };
  const h = await reader.read(chainId, "getHead", { tag: "latest" });
  return h.ok ? { block: Math.max(0, base - 2 * Math.max(0, h.value.number - final)) } : { reason: h.reason };
}

/** The approvals in [from, to] from a node: { approvals, ids } or { reason }. */
export async function finalApprovals(reader, chain, wallet, from, to) {
  const width = await reader.logRange(chain.id);
  if (!width) return { reason: "no_recorded_log_range" };
  const ranges = planLogRanges(from, to, width);
  if (ranges.length > MAX_RANGES) return { reason: "log_range_too_long" };
  const logs = [];
  for (const [a, b] of ranges) {
    const r = await reader.read(chain.id, "getLogs", { fromBlock: a, toBlock: b, topics: approvalTopics(wallet) });
    if (!r.ok) return { reason: r.reason };
    logs.push(...r.value);
  }
  return readApprovalLogs(chain, logs);
}

/** The second row of a wallet: { version, row }. A row that cannot be understood counts as missing. */
export async function readFinalRow(env, chainId, wallet) {
  const cp = await readCheckpoint(env, APPROVAL_FINAL_JOB, `${chainId}:${wallet.toLowerCase()}`).catch(() => ({ available: false }));
  if (!cp.available) return null;
  if (cp.state !== "present") return { version: null, row: null };
  let row = null;
  try { const j = JSON.parse(cp.cursor); if (Number.isSafeInteger(j.block) && (j.final === null || Number.isSafeInteger(j.final)) && Array.isArray(j.logs)) row = j; } catch { /* missing */ }
  return { version: cp.version, row };
}

/** Store it. Null when it was not stored, also when another run was first. */
export async function writeFinalRow(env, chainId, wallet, had, row) {
  const cursor = JSON.stringify(row);
  if (had.row && JSON.stringify(had.row) === cursor) return had;
  const r = await advanceCheckpoint(env, APPROVAL_FINAL_JOB, `${chainId}:${wallet.toLowerCase()}`, { expectedVersion: had.version, cursor, asOf: Date.now() }).catch(() => null);
  return r?.ok ? { version: r.version, row } : null;
}

/** The first block a rule still needs, less one, when its own cursor is `done`: a log that came in later can lie below it. */
export const neededFrom = (done, logs) => logs.reduce((n, l) => (done < l.since && l.block <= done ? Math.min(n, l.block - 1) : n), done);

/**
 * `since` for each approval of a scan that ended at `to`, and the logs to keep.
 * `back` is the range (from, to] that was read again because its blocks may have been replaced.
 */
export function mergeLogs(kept, { approvals, ids }, { to, back = null }) {
  const known = new Map(kept.map((l) => [l.id, l]));
  const since = ids.map((id, i) => {
    const block = approvals[i].blockNumber;
    return known.get(id)?.since ?? (back && block > back.from && block <= back.to ? to : block);
  });
  const found = new Set(ids);
  // One that is gone stays too: its transaction can come back in a later block.
  const logs = [
    ...kept.filter((l) => !found.has(l.id)),
    ...ids.map((id, i) => ({ id, block: approvals[i].blockNumber, since: since[i] })),
  ].filter((l) => l.block > to - KEEP_BLOCKS).sort((a, b) => a.block - b.block).slice(-KEEP);
  return { since, logs };
}
