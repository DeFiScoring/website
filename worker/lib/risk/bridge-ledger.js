// worker/lib/risk/bridge-ledger.js
// ----------------------------------------------------------------------------
// Risk R6 (#765): a read-only fixture ledger that conserves a cross-chain
// claim through finality, proof, delivery and beneficiary receipt.
// Contract: docs/data-contracts/risk-bridge-ledger.md. Pure, exact (Q), no RPC,
// no live route. Events are keyed by route version, canonical source event,
// message id and beneficiary; replaying an event is a no-op.
// ----------------------------------------------------------------------------

import { Q } from "./liquidation-journal.js";

export const BRIDGE_LEDGER_VERSION = "bridge-ledger/1";

/** Claim states, in lifecycle order. Only `usable` funds may cover a bill. */
export const CLAIM_STATE = Object.freeze({
  PENDING: "pending", CHALLENGE: "challenge", ELIGIBLE: "eligible", DELIVERED: "delivered",
  RESTRICTED: "restricted", USABLE: "usable", REFUNDED: "refunded", UNRESOLVED: "unresolved",
});

/** Evidence states for a receipt that does not verify. Each is distinct. */
export const EVIDENCE = Object.freeze({
  VERIFIED: "verified",
  AWAITING_DESTINATION: "finalized_origin_awaiting_destination",
  PROOF_AT_BOUNDARY: "proof_at_strict_boundary",
  PROOF_REPLACED: "proof_replaced",
  RECIPIENT_MISMATCH: "recipient_mismatch",
  WRONG_TOKEN: "wrong_token",
  SOURCE_REVERTED: "source_reverted",
  ORIGIN_NOT_FINAL: "origin_not_final",
  RECEIPT_INCOMPLETE: "receipt_incomplete",
  UNSUPPORTED_DESTINATION: "unsupported_destination_unverified",
});

const within = (name, v, ok) => { const x = Q.of(v); if (!ok(x)) throw new RangeError(`${name} is out of range`); return x; };
const notNegative = (x) => x.cmp(0) >= 0;
const key = (e) => [e.route_version, e.source_event, e.message_id, e.beneficiary].join("|");

/**
 * policy: { strict: true, supported_destinations: ["chainB"], challenge_until? }
 * opening: { source: "10000", destination: "1000" } (native units)
 */
export function openLedger({ route_version, source_chain, destination_chain, token, opening, policy }) {
  return {
    version: BRIDGE_LEDGER_VERSION, route_version, source_chain, destination_chain, token,
    policy: { strict: true, supported_destinations: [], ...policy },
    source: Q.of(opening.source), usable: Q.of(opening.destination),
    claims: new Map(), seen: new Set(), entries: [], exceptions: [],
  };
}

/**
 * A source-chain send: debits the source and opens a pending claim. More than
 * the source holds, or the same event with another amount, contradicts the
 * ledger: it becomes an exception and moves nothing.
 */
export function send(L, e) {
  const k = key(e);
  const amount = within("amount", e.amount, notNegative);
  if (e.deadline != null && Number.isNaN(Date.parse(e.deadline))) throw new RangeError("deadline is not a date");
  if (L.seen.has("send:" + k)) {
    if (L.claims.get(k).amount.cmp(amount) !== 0) L.exceptions.push({ kind: "conflicting_send", key: k });
    return L;
  }
  if (amount.cmp(L.source) > 0) { L.exceptions.push({ kind: "send_exceeds_source", key: k }); return L; }
  L.seen.add("send:" + k);
  L.source = L.source.sub(amount);
  L.claims.set(k, { key: k, message_id: e.message_id, beneficiary: e.beneficiary, amount, state: CLAIM_STATE.PENDING,
    sent_at: e.at, deadline: e.deadline ?? null, evidence: [], received: Q.of(0), late: null, bank_credit: false });
  L.entries.push({ kind: "send", key: k, amount: amount.toString(), at: e.at });
  return L;
}

/**
 * A destination receipt observation. `checks` is what the indexer saw:
 * { origin_finalized, proof_at, boundary_at, proof_replaced, recipient, token, source_reverted, received, fee, rate }
 * The claim is credited only when every check passes; otherwise the evidence
 * state is recorded and the claim stays pending (never usable, never a bill credit).
 * When the source event is reverted after a credit, the credit is taken back:
 * the same funds are never both usable and unresolved. No other later
 * observation changes a credited claim.
 */
export function receipt(L, e) {
  const k = key(e);
  const c = L.claims.get(k);
  if (!c) { L.exceptions.push({ kind: "receipt_without_send", key: k }); return L; }
  const idem = "rcpt:" + k + ":" + (e.receipt_id ?? "");
  if (L.seen.has(idem)) return L; // repeated indexing: no change
  L.seen.add(idem);
  const ev = classifyReceipt(L, c, e);
  c.evidence.push({ state: ev, at: e.at, receipt_id: e.receipt_id ?? null });
  if (ev !== EVIDENCE.VERIFIED) {
    if (ev === EVIDENCE.SOURCE_REVERTED) { if (c.state === CLAIM_STATE.USABLE) reverseCredit(L, c, e.at); c.state = CLAIM_STATE.UNRESOLVED; }
    else if (ev === EVIDENCE.PROOF_AT_BOUNDARY && c.state === CLAIM_STATE.PENDING) c.state = CLAIM_STATE.CHALLENGE;
    return L;
  }
  if (c.state === CLAIM_STATE.USABLE) return L; // already credited under another receipt id
  const received = within("received", e.received ?? c.amount, notNegative);
  const fee = within("fee", e.fee ?? "0", notNegative);
  // Fees and conversion differences are separate entries; they never vanish into the credit.
  const conversion = c.amount.sub(received).sub(fee);
  if (!fee.isZero()) L.entries.push({ kind: "fee", key: k, amount: fee.toString(), at: e.at });
  if (!conversion.isZero()) L.entries.push({ kind: "conversion_difference", key: k, amount: conversion.toString(), at: e.at });
  L.usable = L.usable.add(received);
  c.received = received; c.deductions = { fee, conversion_difference: conversion };
  c.state = CLAIM_STATE.USABLE;
  // Fixed at first credit: stays late on replay. A deadline met at an unreadable time is not known to be met.
  if (c.late == null) c.late = c.deadline == null ? false : Number.isNaN(Date.parse(e.at)) ? null : Date.parse(e.at) > Date.parse(c.deadline);
  L.entries.push({ kind: "receipt", key: k, amount: received.toString(), at: e.at, late: c.late });
  return L;
}

/** Undo a credit with opposite entries; the claim is owed in full again. */
function reverseCredit(L, c, at) {
  L.usable = L.usable.sub(c.received);
  for (const [kind, x] of [["receipt", c.received], ...Object.entries(c.deductions)])
    if (!x.isZero()) L.entries.push({ kind: `${kind}_reversed`, key: c.key, amount: x.mul(-1).toString(), at });
  c.received = Q.of(0); // a bank credit is its own observation and stays recorded
}

function classifyReceipt(L, c, e) {
  const p = L.policy;
  if (e.source_reverted) return EVIDENCE.SOURCE_REVERTED;
  if (p.strict && !p.supported_destinations.includes(e.destination_chain ?? L.destination_chain)) return EVIDENCE.UNSUPPORTED_DESTINATION;
  // Each criterion must be shown, not merely not contradicted (#765): origin
  // finality, delivery at the destination, and a receipt naming recipient and token.
  if (e.origin_finalized !== true) return EVIDENCE.ORIGIN_NOT_FINAL;
  if (e.destination_seen !== true) return EVIDENCE.AWAITING_DESTINATION;
  if (e.proof_replaced) return EVIDENCE.PROOF_REPLACED;
  if (p.strict && [e.proof_at, e.boundary_at].some((x) => x != null && Number.isNaN(Date.parse(x)))) return EVIDENCE.RECEIPT_INCOMPLETE;
  if (e.proof_at != null && e.boundary_at != null && Date.parse(e.proof_at) === Date.parse(e.boundary_at) && p.strict) return EVIDENCE.PROOF_AT_BOUNDARY;
  if (e.recipient != null && e.recipient !== c.beneficiary) return EVIDENCE.RECIPIENT_MISMATCH;
  if (e.token != null && e.token !== L.token) return EVIDENCE.WRONG_TOKEN;
  if (e.recipient == null || e.token == null) return EVIDENCE.RECEIPT_INCOMPLETE;
  return EVIDENCE.VERIFIED;
}

/** Bank credit is a separate observation; a token receipt never establishes it. */
export function bankCredit(L, e) {
  const c = L.claims.get(key(e));
  if (c && c.state === CLAIM_STATE.USABLE && e.bank_reference) c.bank_credit = { reference: e.bank_reference, at: e.at };
  return L;
}

export function balances(L) {
  let pending = Q.of(0), challenge = Q.of(0), unresolved = Q.of(0);
  for (const c of L.claims.values()) {
    if (c.state === CLAIM_STATE.PENDING) pending = pending.add(c.amount);
    else if (c.state === CLAIM_STATE.CHALLENGE) challenge = challenge.add(c.amount);
    else if (c.state === CLAIM_STATE.UNRESOLVED) unresolved = unresolved.add(c.amount);
  }
  return { source: L.source.toString(), pending: pending.toString(), challenge: challenge.toString(),
    unresolved: unresolved.toString(), usable: L.usable.toString() };
}

/** Bill coverage counts only usable destination funds. Pending/challenge/unresolved are never credited. */
export function billCoverage(L, bill) {
  const amount = Q.of(bill.amount), usable = L.usable;
  return { bill_id: bill.id, amount: amount.toString(), covered_by_usable: usable.min(amount).toString(),
    shortfall: amount.sub(usable.min(amount)).toString(), excluded: ["pending", "challenge", "unresolved"] };
}

/**
 * Competing instructions: proposals sharing one nonce are mutually exclusive.
 * At most one branch can execute, so exposure is bounded by the largest; every
 * obligation stays open until reconciled independently.
 */
export function competingInstructions(proposals, reconciled = {}) {
  const byNonce = new Map();
  for (const p of proposals) {
    if (!byNonce.has(p.nonce)) byNonce.set(p.nonce, []);
    byNonce.get(p.nonce).push(p);
  }
  return [...byNonce.entries()].map(([nonce, ps]) => {
    const max = ps.reduce((m, p) => m.max(p.amount), Q.of(0));
    return { nonce, mutually_exclusive: ps.length > 1, branch_bound: max.toString(),
      obligations: ps.map((p) => ({ id: p.id, amount: Q.of(p.amount).toString(), status: reconciled[p.id] ? "reconciled" : "open" })) };
  });
}

/** Legacy route support statement: recorded, not inferred. */
export const LEGACY_ROUTES = Object.freeze({ supported: [], note: "No legacy transfer route is supported by this ledger; any legacy event is recorded as an exception." });
