/* DeFiScoring – ERC-20 approval log scanner
 *
 * Feeds the `approval_change` alert evaluator. Scans Approval events granted
 * BY the wallet (topic1 = owner) over a block range, so the cron can ask
 * "what did this wallet approve since the last tick?" for one getLogs call
 * per chain instead of enumerating allowances token by token.
 *
 * Deliberately event-based rather than state-based: we report approvals
 * *granted in the range*, not the wallet's full standing allowance set. Of
 * several events for one token and spender only the last one counts, so that
 * nobody is told of an approval that is already gone. The cron's block cursor
 * (see fetchNewApprovals) makes the normal case "new events only". A range that
 * is read twice is recognised by the evaluator (lib/alerts.js).
 */

import { approvalPair } from './alerts.js';
import { etherscanCall } from './providers.js';

// keccak256("Approval(address,address,uint256)")
export const APPROVAL_TOPIC =
  '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';

// Anything at or above 2^255 is treated as an unlimited allowance. Wallets
// sign these as "max uint256", but some UIs shave a few low bits, so an
// exact-max check would miss real unlimited grants.
const UNLIMITED_FLOOR = 1n << 255n;
const FAILED = { ok: false, approvals: [], revoked: [], ids: [] };
const PAGE = 1000; // the most events one answer of the explorer holds

/** The log filter for approvals granted by `wallet`. */
export const approvalTopics = (wallet) => [APPROVAL_TOPIC, '0x' + '0'.repeat(24) + wallet.toLowerCase().slice(2)];

/**
 * The approvals in a list of logs, oldest first: { approvals, revoked, ids }.
 * Each approval has one id. A block that replaces another can hold the same
 * transaction at another height and log index, so the id is made of what stays
 * the same. It is not in the approval, because a rule stores that.
 */
export function readApprovalLogs(chain, logs) {
  const last = new Map(); // pair → its last event, or null when that was a revocation
  for (const log of logs) {
    const topics = log.topics || [];
    // ERC-721 Approval shares the signature but indexes the tokenId as a
    // fourth topic; ERC-20 has exactly three topics with the amount in data.
    if (topics.length !== 3) continue;
    if (String(topics[0] || '').toLowerCase() !== APPROVAL_TOPIC) continue;
    let amount = 0n;
    try { amount = BigInt(log.data || '0x0'); } catch { continue; }
    const event = {
      chain: chain.id,
      token: String(log.address || '').toLowerCase(),
      spender: ('0x' + String(topics[2] || '').slice(-40)).toLowerCase(),
    };
    const pair = approvalPair(event);
    last.delete(pair); // the list keeps the order of the last events
    // A zero-amount Approval is a revocation — good news, not an alert.
    if (amount === 0n) { last.set(pair, null); continue; }
    const unlimited = amount >= UNLIMITED_FLOOR, blockNumber = Number(log.blockNumber) || null;
    last.set(pair, {
      approval: {
        ...event,
        unlimited,
        // The evaluator surfaces high+medium by default and drops 'low';
        // any non-zero grant to a spender is at least worth mentioning.
        risk: unlimited ? 'high' : 'medium',
        blockNumber,
      },
      id: `${String(log.transactionHash || `block-${blockNumber}`).toLowerCase()}:${pair}`,
    });
  }
  const kept = [...last.values()].filter(Boolean);
  return { approvals: kept.map((e) => e.approval), ids: kept.map((e) => e.id), revoked: [...last.keys()].filter((pair) => !last.get(pair)) };
}

/**
 * Scan one chain for ERC-20 approvals granted by `wallet` in [fromBlock, toBlock].
 *
 * Returns { ok, approvals, revoked, ids, readTo }. `readTo` is the last block that was
 * read in full: a full answer holds only the oldest events, and any token
 * contract can write such events, so the rest is for the next scan. `revoked` names the pairs whose last
 * event took the approval back, as approvalPair() writes them. ok:false means
 * the scan itself failed (the caller should keep its cursor and retry), while
 * ok:true with an empty list is a real "nothing new". The two must not be
 * conflated: treating a failed scan as "no new approvals" would silently
 * advance past events.
 */
export async function scanApprovalLogs(chain, env, wallet, fromBlock, toBlock) {
  const [topic0, topic1] = approvalTopics(wallet);
  try {
    const r = await etherscanCall(chain, env, {
      module: 'logs', action: 'getLogs',
      fromBlock, toBlock,
      topic0, topic1, topic0_1_opr: 'and',
    });
    if (!Array.isArray(r)) return FAILED;
    let readTo = toBlock, events = r;
    if (r.length >= PAGE) {
      const block = (log) => Number(log.blockNumber) || 0;
      const newest = r.reduce((n, log) => Math.max(n, block(log)), 0);
      if (!newest) return FAILED;
      const whole = r.filter((log) => block(log) < newest);
      // One block with more events than an answer holds cannot be read further.
      if (whole.length) { events = whole; readTo = newest - 1; } else readTo = newest;
    }
    return { ok: true, ...readApprovalLogs(chain, events), readTo };
  } catch (e) {
    return { ...FAILED, error: String((e && e.message) || e) };
  }
}
