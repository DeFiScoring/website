/* Blockchain state and protocol accounting (INT-045, DeFiScoring/website#1113).
 *
 * Internal engineering-intelligence system only. Pure ESM; its only import is
 * INT-043's finmath.js (rounding). No network, no clock: every input is a
 * synthetic or pinned fixture. Nothing here reads a chain, signs, or moves funds.
 *
 * All quantities are BigInt base units with explicit decimals. A JavaScript
 * number given for an amount is refused (it cannot carry 2^256 exactly).
 * Errors are ChainAcctError {code, detail}.
 *
 * Parts:
 *   1. Token amounts: parse, scale between decimals with a named rounding mode.
 *   2. Token ledger: mint/burn/transfer replay with per-event conservation.
 *   3. Lending pool: balance-sheet identity with protocol-favouring rounding,
 *      share-inflation (first depositor) defence, bad-debt absorption.
 *   4. Finality: canonical chain, latest/safe/finalized tags, reorg handling.
 *   5. Cross-chain: lock/mint/burn/release messages across decimals, escrow
 *      reconciliation with dust, replay and unbacked-mint detection.
 *   6. Double counting: look-through netting of wrapped, receipt and bridged
 *      claims, with cycle refusal.
 * Each invariant has two independent checkers (event replay and snapshot, or
 * look-through and base-asset census); the tests require them to agree.
 */

import { divRound } from "./finmath.js";

export const CONTRACT_VERSION = "intel-chainacct/1";

export class ChainAcctError extends Error {
  constructor(code, detail) { super(`${code}: ${detail}`); this.name = "ChainAcctError"; this.code = code; this.detail = detail; }
}
export const ERROR_CODES = Object.freeze([
  "invalid_amount", "invalid_decimals", "invalid_rounding", "unknown_token", "unit_mismatch", "insufficient_balance",
  "invalid_event", "conservation_violation", "zero_shares", "rounding_loss", "insufficient_liquidity", "insolvent",
  "unknown_block", "broken_chain", "reorg_below_finalized", "stale_branch",
  "duplicate_message", "unbacked_mint", "unknown_message", "escrow_mismatch", "cycle_detected", "unknown_claim",
]);
const fail = (code, detail) => { throw new ChainAcctError(code, detail); };

// Accounts and tokens are caller-chosen names, "__proto__" and "constructor"
// included, so maps keyed by them have no prototype.
const map = (from) => Object.assign(Object.create(null), from);
const own = (o, k) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
function account(x, where) { if (typeof x !== "string" || !x) fail("invalid_event", `${where} must name an account`); return x; }

/* ------------------------------------------------------------ 1. amounts */

export const MAX_DECIMALS = 36;          // same bound as worker/lib/cap-math.js
export const UINT256_MAX = (1n << 256n) - 1n;
const RAW_RE = /^(0|[1-9][0-9]{0,77})$/;

export function parseRaw(x, what = "amount") {
  let v;
  if (typeof x === "bigint") v = x;
  else if (typeof x === "string" && RAW_RE.test(x)) v = BigInt(x);
  else fail("invalid_amount", `${what} must be a base-unit integer string or BigInt (got ${typeof x === "number" ? "a JS number" : JSON.stringify(x)?.slice(0, 40)})`);
  if (v < 0n || v > UINT256_MAX) fail("invalid_amount", `${what} out of uint256 range`);
  return v;
}
export function checkDecimals(d) {
  if (!Number.isInteger(d) || d < 0 || d > MAX_DECIMALS) fail("invalid_decimals", `decimals must be an integer in [0, ${MAX_DECIMALS}], got ${d}`);
  return d;
}

export const SCALE_MODES = Object.freeze(["floor", "ceil", "exact"]);
// Rescale a raw amount between decimal bases. Up-scaling is exact, and refused
// when the result does not fit a uint256. Down-scaling
// drops digits: "floor"/"ceil" say which way, "exact" refuses any remainder.
// Returns { raw, dust } where dust is what was dropped (in the source base;
// negative for ceil).
export function rescaleRaw(raw, from, to, mode) {
  raw = parseRaw(raw); checkDecimals(from); checkDecimals(to);
  if (!SCALE_MODES.includes(mode)) fail("invalid_rounding", `mode must be one of ${SCALE_MODES.join(", ")}`);
  if (to >= from) return { raw: parseRaw(raw * 10n ** BigInt(to - from), `${raw} at ${to} decimals`), dust: 0n };
  const k = 10n ** BigInt(from - to);
  const r = raw % k;
  if (r !== 0n && mode === "exact") fail("invalid_amount", `rescaling ${raw} from ${from} to ${to} decimals loses ${r}`);
  const q = divRound(raw, k, mode === "exact" ? "floor" : mode); // INT-043 rounding
  return { raw: q, dust: raw - q * k };
}

export function formatUnits(raw, decimals) {
  raw = parseRaw(raw); checkDecimals(decimals);
  const s = raw.toString().padStart(decimals + 1, "0");
  return decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}` : s;
}

/* ------------------------------------------------------------ 2. token ledger */

function tokenOf(tokens, id) { const t = own(tokens, id); if (!t) fail("unknown_token", id); checkDecimals(t.decimals); return t; }

// Replay mint/burn/transfer events. Returns { balances, supply, checks } where
// checks records, per event, that sum(balances) === supply (checker A).
export function replayLedger(tokens, events) {
  const balances = map(), supply = map();
  const bal = (tok, acct) => (balances[tok]?.[acct] ?? 0n);
  const set = (tok, acct, v) => { (balances[tok] ||= map())[acct] = v; if (v === 0n) delete balances[tok][acct]; };
  let checked = 0;
  events.forEach((e, i) => {
    const t = tokenOf(tokens, e.token);
    const amt = parseRaw(e.amount, `events[${i}].amount`);
    if (amt === 0n) fail("invalid_event", `events[${i}] moves zero`);
    if (e.type !== "mint") account(e.from, `events[${i}].from`);
    if (e.type !== "burn") account(e.to, `events[${i}].to`);
    supply[e.token] ??= 0n;
    if (e.type === "mint") { set(e.token, e.to, bal(e.token, e.to) + amt); supply[e.token] += amt; }
    else if (e.type === "burn") {
      if (bal(e.token, e.from) < amt) fail("insufficient_balance", `events[${i}] burns ${amt} from ${e.from} holding ${bal(e.token, e.from)}`);
      set(e.token, e.from, bal(e.token, e.from) - amt); supply[e.token] -= amt;
    } else if (e.type === "transfer") {
      if (e.from === e.to) fail("invalid_event", `events[${i}] transfers to itself`);
      if (bal(e.token, e.from) < amt) fail("insufficient_balance", `events[${i}] moves ${amt} from ${e.from} holding ${bal(e.token, e.from)}`);
      set(e.token, e.from, bal(e.token, e.from) - amt); set(e.token, e.to, bal(e.token, e.to) + amt);
    } else fail("invalid_event", `events[${i}].type ${e.type}`);
    if (supply[e.token] > UINT256_MAX) fail("invalid_amount", `supply of ${e.token} overflows uint256`);
    const sum = Object.values(balances[e.token] || {}).reduce((a, b) => a + b, 0n);
    if (sum !== supply[e.token]) fail("conservation_violation", `after events[${i}] (${t.decimals} dp) balances ${sum} != supply ${supply[e.token]}`);
    checked++;
  });
  return { balances, supply, checked };
}

// Checker B: from a snapshot only (no events), each token's balances must add
// up to its reported supply, and no balance may be negative.
export function checkSnapshotConservation(tokens, snapshot) {
  const problems = [];
  for (const [tok, s] of Object.entries(snapshot.supply)) {
    tokenOf(tokens, tok);
    const sup = parseRaw(s, `supply.${tok}`);
    let sum = 0n;
    for (const [acct, v] of Object.entries(own(snapshot.balances, tok) || {})) sum += parseRaw(v, `balances.${tok}.${acct}`);
    if (sum !== sup) problems.push({ code: "conservation_violation", token: tok, balances: sum.toString(), supply: sup.toString(), diff: (sum - sup).toString() });
  }
  for (const tok of Object.keys(snapshot.balances)) if (own(snapshot.supply, tok) === undefined) tokenOf(tokens, tok) && problems.push({ code: "conservation_violation", token: tok, detail: "balances without a reported supply" });
  return problems;
}

export function snapshotOf(state) {
  const text = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.toString()])); // fromEntries defines "__proto__" as a plain key
  return { supply: text(state.supply), balances: Object.fromEntries(Object.entries(state.balances).map(([t, m]) => [t, text(m)])) };
}

/* ------------------------------------------------------------ 3. lending pool */
// A pooled lending market in one underlying token (synthetic, compound-style).
// State: cash, borrows, reserves (underlying base units), shares (claim units)
// and the share price `rate` as a RAY (1e27) fixed-point underlying-per-share.
// Identity: cash + borrows = shares*rate/RAY + reserves + dust, dust >= 0.
// `unowned` is the part of the dust that arrived while there were no shares. It
// belongs to nobody: it never raises the rate, and it absorbs losses after reserves.
// Rounding always favours the pool (dust >= 0): shares minted round down,
// underlying paid out rounds down, the rate rounds down after accrual or loss.

export const RAY = 10n ** 27n;
// minShares: the first deposit must mint at least this many shares.
// maxRoundingLossBps: a deposit is refused when rounding its shares down loses
// the depositor more than this fraction of the deposit (share-inflation
// defence: a donated balance makes each share huge, so floor() costs a lot).
// A misspelt option would leave the default in force without a word.
const onlyOptions = (rest) => { for (const k of Object.keys(rest)) fail("invalid_event", `unknown option ${k}`); };
export function newPool({ minShares = 1000n, maxRoundingLossBps = 10, ...rest } = {}) {
  onlyOptions(rest);
  if (!Number.isInteger(maxRoundingLossBps) || maxRoundingLossBps < 0 || maxRoundingLossBps > 10000) fail("invalid_event", "maxRoundingLossBps must be an integer in [0, 10000]");
  return { cash: 0n, borrows: 0n, reserves: 0n, shares: 0n, rate: RAY, unowned: 0n, minShares: parseRaw(minShares), maxRoundingLossBps: BigInt(maxRoundingLossBps), owners: map(), log: [] };
}
const shareRate = (p) => ((p.cash + p.borrows - p.reserves - p.unowned) * RAY) / p.shares; // rounds down
const depositorClaim = (p) => (p.shares * p.rate) / RAY; // rounds down
export function poolDust(p) { return p.cash + p.borrows - depositorClaim(p) - p.reserves; }

export function poolApply(p0, e) {
  const p = { ...p0, owners: map(p0.owners), log: [...p0.log, e.type] };
  const amt = e.amount !== undefined ? parseRaw(e.amount, `${e.type}.amount`) : 0n;
  switch (e.type) {
    case "deposit": {
      account(e.who, "deposit.who");
      if (amt === 0n) fail("invalid_event", "deposit of zero");
      if (p.rate === 0n) fail("insolvent", "a share is worth nothing after a total loss, so a deposit has no price");
      const minted = (amt * RAY) / p.rate; // round down: favours the pool
      if (minted === 0n) fail("zero_shares", `deposit of ${amt} at rate ${p.rate} mints no shares (share-inflation defence)`);
      if (p.shares === 0n && minted < p.minShares) fail("zero_shares", `first deposit must mint at least ${p.minShares} shares`);
      const loss = amt - (minted * p.rate) / RAY;
      if (loss * 10000n > p.maxRoundingLossBps * amt) fail("rounding_loss", `deposit of ${amt} would be worth ${amt - loss} after rounding (loss ${loss} > ${p.maxRoundingLossBps} bps)`);
      p.cash += amt; p.shares += minted; p.owners[e.who] = (p.owners[e.who] ?? 0n) + minted;
      break;
    }
    case "withdraw": { // amount in shares
      account(e.who, "withdraw.who");
      const have = p.owners[e.who] ?? 0n;
      if (amt === 0n || amt > have) fail("insufficient_balance", `${e.who} redeems ${amt} of ${have} shares`);
      const pay = (amt * p.rate) / RAY; // round down
      if (pay > p.cash) fail("insufficient_liquidity", `pay ${pay} > cash ${p.cash}`);
      p.cash -= pay; p.shares -= amt; p.owners[e.who] = have - amt;
      break;
    }
    case "borrow":
      if (amt === 0n || amt > p.cash) fail("insufficient_liquidity", `borrow ${amt} > cash ${p.cash}`);
      p.cash -= amt; p.borrows += amt; break;
    case "repay":
      if (amt === 0n || amt > p.borrows) fail("invalid_event", `repay ${amt} > borrows ${p.borrows}`);
      p.cash += amt; p.borrows -= amt; break;
    case "donate": // a direct transfer to the pool (the inflation-attack vector)
      if (amt === 0n) fail("invalid_event", "donate zero");
      p.cash += amt; if (p.shares > 0n) p.rate = shareRate(p); break;
    case "accrue": { // interest `amount` on borrows, reserveFactor in basis points
      const factor = e.reserveFactorBps;
      if (!Number.isInteger(factor) || factor < 0 || factor > 10000) fail("invalid_event", "reserveFactorBps is required and must be an integer in [0, 10000]");
      const bps = BigInt(factor);
      if (amt === 0n || p.borrows === 0n) fail("invalid_event", "interest accrues only on outstanding borrows");
      const toReserves = (amt * bps) / 10000n; // rounds down: depositors get the remainder
      p.borrows += amt; p.reserves += toReserves;
      // A loan can outlive the last share (repaid liquidity was withdrawn). With no
      // depositor, their part of the interest stays in the pool, owned by nobody.
      if (p.shares > 0n) p.rate = shareRate(p);
      break;
    }
    case "bad_debt": { // a borrow written off: reserves absorb first, then what nobody owns, then depositors
      if (amt === 0n || amt > p.borrows) fail("invalid_event", `bad debt ${amt} > borrows ${p.borrows}`);
      p.borrows -= amt;
      const fromReserves = amt < p.reserves ? amt : p.reserves;
      p.reserves -= fromReserves;
      const left = amt - fromReserves;
      p.unowned -= left < p.unowned ? left : p.unowned;
      if (p.shares > 0n) { const r = shareRate(p); if (r < p.rate) p.rate = r; } // a loss never releases rounding dust to depositors
      if (p.cash + p.borrows < p.reserves) fail("insolvent", "assets below reserves");
      break;
    }
    default: fail("invalid_event", `pool event ${e.type}`);
  }
  if (p.shares === 0n && p.cash + p.borrows >= p.reserves) p.unowned = p.cash + p.borrows - p.reserves;
  for (const k of ["cash", "borrows", "reserves", "shares"]) if (p[k] > UINT256_MAX) fail("invalid_amount", `after ${e.type}: ${k} overflows uint256`);
  const dust = poolDust(p);
  if (dust < 0n) fail("insolvent", `after ${e.type}: assets ${p.cash + p.borrows} < claims ${depositorClaim(p) + p.reserves} (dust ${dust})`);
  return p;
}
export function replayPool(events, opts) { return events.reduce(poolApply, newPool(opts)); }

/* ------------------------------------------------------------ 4. finality */
// blocks: [{ number, hash, parent }]; tags: { latest, safe, finalized } as
// hashes. The canonical chain is the ancestry of `latest`. Finalized must be
// on it; safe must be between finalized and latest.

// One block per hash. The same block listed twice is harmless; one hash with
// two contents is refused, because readers would otherwise disagree on which.
function index(blocks) {
  const byHash = new Map();
  for (const b of blocks) {
    if (typeof b?.hash !== "string" || !Number.isSafeInteger(b.number) || b.number < 0) fail("broken_chain", "a block needs a hash and a non-negative integer number");
    const seen = byHash.get(b.hash);
    if (seen && (seen.number !== b.number || (seen.parent ?? null) !== (b.parent ?? null))) fail("broken_chain", `${b.hash} is listed with two different contents`);
    if (!seen) byHash.set(b.hash, b);
  }
  return byHash;
}

export function canonical(blocks, head) {
  const byHash = index(blocks);
  const chain = [];
  let h = head;
  const seen = new Set();
  while (h != null) {
    const b = byHash.get(h);
    if (!b) { if (!chain.length) fail("unknown_block", h); break; } // ancestry beyond the fixture (pruned history)
    if (seen.has(h)) fail("broken_chain", `cycle at ${h}`);
    seen.add(h);
    if (chain.length && chain[chain.length - 1].number !== b.number + 1) fail("broken_chain", `${chain[chain.length - 1].hash} (#${chain[chain.length - 1].number}) has parent #${b.number}`);
    chain.push(b);
    h = b.parent;
  }
  return chain.reverse(); // oldest first
}

export function finalityView(blocks, tags) {
  const chain = canonical(blocks, tags.latest);
  const pos = new Map(chain.map((b, i) => [b.hash, i]));
  for (const tag of ["finalized", "safe"]) if (!pos.has(tags[tag])) fail("reorg_below_finalized", `${tag} block ${tags[tag]} is not an ancestor of latest ${tags.latest}`);
  if (pos.get(tags.safe) < pos.get(tags.finalized)) fail("broken_chain", "safe is older than finalized");
  return { chain, at: (tag) => { if (!["latest", "safe", "finalized"].includes(tag)) fail("unknown_block", `no tag ${tag}`); return chain[pos.get(tags[tag])]; }, onCanonical: (hash) => pos.has(hash), depthOf: (hash) => chain.length - 1 - pos.get(hash) };
}

// A new head must keep the previous finalized block in its ancestry.
export function acceptHead(blocks, prevTags, nextTags) {
  const next = finalityView(blocks, nextTags);
  if (!next.onCanonical(prevTags.finalized)) fail("reorg_below_finalized", `new head ${nextTags.latest} drops finalized ${prevTags.finalized}`);
  const byHash = index(blocks), prevFin = byHash.get(prevTags.finalized), nextFin = byHash.get(nextTags.finalized);
  if (nextFin.number < prevFin.number) fail("reorg_below_finalized", "finalized moved backwards");
  return next;
}

// Observations [{ block, ...value }] are usable at `tag` only if their block is
// on the canonical chain at or below that tag. A reorged observation is stale;
// one above the tag is pending. Every observation is in exactly one list.
export function observationsAt(blocks, tags, tag, observations) {
  const v = finalityView(blocks, tags);
  const limit = v.at(tag).number;
  const byHash = index(blocks);
  const ok = [], stale = [], pending = [];
  for (const o of observations) {
    if (!v.onCanonical(o.block)) stale.push({ ...o, code: "stale_branch" });
    else (byHash.get(o.block).number <= limit ? ok : pending).push(o);
  }
  return { ok, stale, pending, height: limit };
}

/* ------------------------------------------------------------ 5. cross-chain */
// One canonical token on the source chain (decimals ds) bridged to a
// destination representation (decimals dd). Messages:
//   lock    { id, amount (source units) }      source: user -> escrow
//   mint    { id }                             dest: mints rescaleRaw(lock, ds, dd, floor)
//   burn    { id, amount (dest units) }        dest: burns
//   release { id }                             source: escrow -> user, rescaleRaw(burn, dd, ds, exact)
// Invariant at any pair of heights: escrow = minted_supply (in source units)
// + pending locks + pending releases + dust, with dust the sub-unit remainder
// of locks that the destination cannot represent (it stays in escrow).

export function bridgeReplay({ ds, dd }, messages) {
  checkDecimals(ds); checkDecimals(dd);
  const locks = new Map(), burns = new Map();
  let escrow = 0n, supply = 0n, dust = 0n;
  for (const [i, m] of messages.entries()) {
    const where = `messages[${i}] (${m.type} ${m.id})`;
    // 7 and "7" are different keys, and a missing id is one key for all of them.
    if (typeof m.id !== "string" || !m.id) fail("invalid_event", `${where}: the id must be a non-empty string`);
    if (m.type === "lock") {
      if (locks.has(m.id)) fail("duplicate_message", where);
      const amt = parseRaw(m.amount, where);
      const { raw, dust: d } = rescaleRaw(amt, ds, dd, "floor");
      if (raw === 0n) fail("invalid_amount", `${where}: below one destination unit`);
      locks.set(m.id, { amt, mintable: raw, dust: d, minted: false });
      escrow += amt;
    } else if (m.type === "mint") {
      const l = locks.get(m.id);
      if (!l) fail("unbacked_mint", `${where}: no lock`);
      if (l.minted) fail("duplicate_message", `${where}: already minted`);
      l.minted = true; supply += l.mintable; dust += l.dust;
    } else if (m.type === "burn") {
      if (burns.has(m.id)) fail("duplicate_message", where);
      const amt = parseRaw(m.amount, where);
      if (amt === 0n) fail("invalid_event", `${where}: burns zero`);
      rescaleRaw(amt, dd, ds, "exact"); // a burn the source chain cannot pay out exactly is refused here, not at release
      if (amt > supply) fail("insufficient_balance", `${where}: burns more than the minted supply`);
      burns.set(m.id, { amt, released: false });
      supply -= amt;
    } else if (m.type === "release") {
      const b = burns.get(m.id);
      if (!b) fail("unknown_message", `${where}: no burn`);
      if (b.released) fail("duplicate_message", `${where}: already released`);
      const { raw } = rescaleRaw(b.amt, dd, ds, "exact");
      if (raw > escrow) fail("escrow_mismatch", `${where}: release exceeds escrow`);
      b.released = true; escrow -= raw;
    } else fail("invalid_event", where);
  }
  const pendingLocks = [...locks.values()].filter((l) => !l.minted).reduce((a, l) => a + l.amt, 0n);
  const pendingReleases = [...burns.values()].filter((b) => !b.released).reduce((a, b) => a + rescaleRaw(b.amt, dd, ds, "exact").raw, 0n);
  return { escrow, supply, dust, pendingLocks, pendingReleases };
}

// Checker B, snapshot only: observed escrow and destination supply (each at a
// finalized height) plus the pending-message sets reported by the indexer.
export function reconcileBridge({ ds, dd }, { escrow, destSupply, pendingLocks, pendingReleases, dust = "0", tolerance = "0" }) {
  const e = parseRaw(escrow), s = rescaleRaw(parseRaw(destSupply), dd, ds, "exact").raw;
  const expected = s + parseRaw(pendingLocks) + parseRaw(pendingReleases) + parseRaw(dust);
  const residual = e - expected;
  const tol = parseRaw(tolerance);
  return {
    residual: residual.toString(),
    status: residual === 0n ? "reconciled" : (residual < 0n ? -residual : residual) <= tol ? "within_tolerance" : residual < 0n ? "unbacked" : "over_collateralised",
  };
}

// Economic supply across chains counts the canonical supply once: bridged
// representations are claims on escrowed canonical tokens.
export function crossChainSupply({ canonicalSupply, escrow, bridged }) {
  const naive = parseRaw(canonicalSupply) + bridged.reduce((a, b) => a + rescaleRaw(parseRaw(b.supply), b.decimals, b.sourceDecimals, "exact").raw, 0n);
  const netted = parseRaw(canonicalSupply);
  const doubleCounted = naive - netted;
  const escrowed = parseRaw(escrow);
  return { naive: naive.toString(), netted: netted.toString(), doubleCounted: doubleCounted.toString(), backed: doubleCounted <= escrowed };
}

/* ------------------------------------------------------------ 6. double counting */
// tokens: { id: { decimals, kind: "base"|"wrapped"|"receipt"|"bridged", of, ratio } }
//   ratio = underlying base units per claim base unit, as { num, den } BigInts
//   (a receipt's exchange rate, a wrapper's ratio). Base tokens have no `of`.
// holdings: [{ holder, token, raw }]. A holder that is itself the issuer of a
// claim token (holder === token's issuer) holds the backing.

function ratioOf(t, id) {
  if (!t.ratio) return { num: 1n, den: 1n };
  const num = parseRaw(t.ratio.num, `ratio.num of ${id}`), den = parseRaw(t.ratio.den, `ratio.den of ${id}`);
  if (num === 0n || den === 0n) fail("invalid_amount", `ratio of ${id} must be positive`);
  return { num, den };
}

// Resolve a claim token down to its base token: [{ base, num, den }] (a single
// path; multi-asset LP tokens are out of scope and refused).
export function lookThrough(tokens, id, seen = []) {
  const t = own(tokens, id);
  if (!t) fail("unknown_token", id);
  if (seen.includes(id)) fail("cycle_detected", [...seen, id].join(" -> "));
  if (t.kind === "base") return { base: id, num: 1n, den: 1n, path: [...seen, id] };
  if (!["wrapped", "receipt", "bridged"].includes(t.kind) || !t.of) fail("unknown_claim", `${id} kind ${t.kind}`);
  const r = ratioOf(t, id);
  const inner = lookThrough(tokens, t.of, [...seen, id]);
  return { base: inner.base, num: r.num * inner.num, den: r.den * inner.den, path: inner.path };
}

// A holding is BACKING when its holder issues a claim token whose `of` is
// the held token (issuers: { claimToken: issuerAccount }). Backing and the claim
// are the same value; counting both is the double count.
function backingSet(tokens, issuers) {
  const set = new Set();
  for (const [claim, acct] of Object.entries(issuers)) {
    const t = own(tokens, claim);
    if (!t) fail("unknown_token", claim);
    if (!t.of) fail("unknown_claim", `${claim} has no underlying`);
    set.add(`${acct}\u0000${t.of}`);
  }
  return set;
}

// Checker A (look-through): convert every non-backing holding to its base
// token (floor per holding) and sum. naive also adds the backing.
export function aggregateExposure(tokens, holdings, { issuers = {}, ...rest } = {}) {
  onlyOptions(rest);
  const naive = map(), netted = map(), overlaps = [];
  const add = (m, k, v) => { m[k] = (m[k] ?? 0n) + v; };
  const backing = backingSet(tokens, issuers);
  let roundedHoldings = 0;
  for (const h of holdings) {
    const raw = parseRaw(h.raw, `${h.holder}.${h.token}`);
    const lt = lookThrough(tokens, h.token);
    const base = (raw * lt.num) / lt.den; // floor, in the base token's units
    if ((raw * lt.num) % lt.den !== 0n) roundedHoldings++;
    add(naive, lt.base, base);
    if (backing.has(`${h.holder}\u0000${h.token}`)) { overlaps.push({ holder: h.holder, token: h.token, raw: raw.toString(), base: lt.base }); continue; }
    add(netted, lt.base, base);
  }
  const s = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.toString()]));
  return { naive: s(naive), netted: s(netted), overlaps, roundedHoldings };
}

// Checker B (census): base tokens exist once, wherever they sit. Count every
// base-token holding (issuers' backing included) and ignore claims entirely.
// With every claim fully backed at its ratio, census = netted look-through
// (up to one base unit per rounded holding); census < netted means some claim
// is not backed (unbacked or under-collateralised).
export function baseCensus(tokens, holdings) {
  const out = map();
  for (const h of holdings) {
    const t = own(tokens, h.token);
    if (!t) fail("unknown_token", h.token);
    if (t.kind !== "base") continue;
    out[h.token] = (out[h.token] ?? 0n) + parseRaw(h.raw);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.toString()]));
}

/* ------------------------------------------------------------ contract */
export function contract() {
  return {
    contract: CONTRACT_VERSION,
    family: "intel.chainacct",
    status: "provisional",
    issue: "#1113",
    depends_on: ["#1111 (INT-043 rounding via finmath.divRound)", "#1112 (INT-044 exact rationals, test-only)", "#1093 (INT-025 knowledge admission)"],
    audited_at: "main 681edb54",
    conventions: {
      amount: "BigInt base units, or a canonical decimal integer string; JS numbers refused; range [0, 2^256 - 1]",
      decimals: `integer in [0, ${MAX_DECIMALS}]`,
      rescale: `named mode only: ${SCALE_MODES.join(", ")}; dust = what was dropped, in source units`,
      pool_rate: "underlying base units per share as a RAY (1e27) fixed point, rounded down",
      pool_rounding: "always in the pool's favour: shares minted, payouts and the rate round down; dust >= 0",
      finality: "canonical chain = ancestry of latest; finalized must stay in the ancestry of every accepted head; an observation is ok, pending (above the tag) or stale (off the chain)",
      bridge: "lock/mint/burn/release; escrow = minted supply (source units) + pending locks + pending releases + dust",
      exposure: "claims look through to one base token; issuer backing is netted; census of base tokens must equal netted look-through when every claim is backed",
    },
    invariants: [
      { id: "ledger_conservation", checker_a: "replayLedger (per event)", checker_b: "checkSnapshotConservation (snapshot only)" },
      { id: "pool_balance_sheet", checker_a: "poolApply dust >= 0 after every event", checker_b: "exact-rational replay in test/intel-chainacct.mjs (INT-044)" },
      { id: "finality", checker_a: "acceptHead / finalityView", checker_b: "observationsAt stale-branch classification" },
      { id: "bridge_escrow", checker_a: "bridgeReplay (messages)", checker_b: "reconcileBridge (observed snapshot)" },
      { id: "no_double_count", checker_a: "aggregateExposure (look-through netted)", checker_b: "baseCensus (base tokens only)" },
    ],
    out_of_scope: ["multi-asset LP claims (refused: unknown_claim)", "live chain reads, signing or fund movement", "interest-rate models (accrual amounts are inputs)", "oracle prices and valuation (see finmath and worker/lib/cap-math.js)"],
    error_codes: ERROR_CODES,
  };
}
