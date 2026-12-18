// worker/lib/reliability/version-compat.js — Reliability E4 (#756).
// ----------------------------------------------------------------------------
// Prove mixed-version job compatibility and correction order across retries
// and rollback. Each message is applied exactly once, explicitly held, or
// quarantined with a stable reason; no unsupported message reaches
// publication. Corrections converge to the latest *ordered* value, and a
// reused identity with changed bytes is a conflict, never a silent overwrite.
//
// Pure functions; the suite replays producer/consumer version pairs and the
// six correction permutations against an independent ordering oracle.
// ----------------------------------------------------------------------------

export const VERSION_COMPAT_VERSION = "1.0.0";

export const DISPOSITION = Object.freeze({
  APPLIED: "applied",
  HELD: "held",               // supported but not yet orderable
  QUARANTINED: "quarantined", // unsupported / malformed, with a stable reason
});

export const HELD_REASON = Object.freeze({
  OUT_OF_ORDER: "out_of_order",
  INCOMPARABLE: "incomparable_revisions",
  BEYOND_REDRIVE_WINDOW: "beyond_redrive_window",
});

export const QUARANTINE_REASON = Object.freeze({
  UNSUPPORTED_VERSION: "unsupported_version",
  MALFORMED: "malformed_record",
  CONFLICT_REUSED_IDENTITY: "conflict_reused_identity",
});

/**
 * @typedef {object} Message
 * @property {string} id            stable dedup/identity key
 * @property {number} version       producer schema version
 * @property {any} payload
 * @property {number} seq           producer sequence (ordering), if known
 * @property {string} bytes         content identity (for conflict detection)
 * @property {number} attempt       transport attempt id (a fresh attempt does not re-apply)
 */

// Attempt ids are scoped to their logical event: attempt 1 of event A says
// nothing about attempt 1 of event B.
const attemptKey = (msg) => `${msg.id}#${msg.attempt}`;

/** The set of producer→consumer version pairs this build supports. */
export function supportedPair(producer, consumer) {
  // Current and previous major versions inter-operate; anything older is not.
  return Math.abs(producer - consumer) <= 1;
}

/**
 * Classify one incoming message. Pure: it never mutates state. The caller
 * supplies what it already knows (seen identities and their bytes, the last
 * applied sequence, the dedup window).
 *
 * @param {Message} msg
 * @param {object} known
 * @param {Map<string,string>} known.seenBytes  id -> bytes already applied/held
 * @param {Set<number>} known.seenAttempts      transport attempt ids already applied
 * @param {number|null} known.lastSeq           last applied producer sequence
 * @param {number} known.producerVersion        expected producer version
 * @param {number} known.consumerVersion
 * @param {boolean} known.withinRedriveWindow
 */
export function classify(msg, known) {
  if (msg == null || typeof msg !== "object" || msg.id == null || msg.version == null) {
    return { disposition: DISPOSITION.QUARANTINED, reason: QUARANTINE_REASON.MALFORMED };
  }
  if (!supportedPair(msg.version, known.consumerVersion)) {
    return { disposition: DISPOSITION.QUARANTINED, reason: QUARANTINE_REASON.UNSUPPORTED_VERSION, version: msg.version };
  }
  const prior = known.seenBytes.get(msg.id);
  if (prior !== undefined && prior !== msg.bytes) {
    return { disposition: DISPOSITION.QUARANTINED, reason: QUARANTINE_REASON.CONFLICT_REUSED_IDENTITY, id: msg.id };
  }
  if (known.seenAttempts.has(attemptKey(msg)) || (prior !== undefined && prior === msg.bytes)) {
    return { disposition: DISPOSITION.APPLIED, already: true }; // exactly once: a duplicate is a no-op
  }
  if (!known.withinRedriveWindow) {
    return { disposition: DISPOSITION.HELD, reason: HELD_REASON.BEYOND_REDRIVE_WINDOW };
  }
  if (known.lastSeq != null && msg.seq != null && msg.seq <= known.lastSeq && prior === undefined) {
    return { disposition: DISPOSITION.HELD, reason: HELD_REASON.OUT_OF_ORDER, seq: msg.seq, lastSeq: known.lastSeq };
  }
  return { disposition: DISPOSITION.APPLIED, already: false };
}

/**
 * Apply a classified message to a ledger, enforcing exactly-once and the
 * conflict rules. Returns the new known-state and whether a business effect
 * occurred (so an inject-failure-then-reprocess leaves one effect).
 */
export function applyMessage(known, msg, cls) {
  const seenBytes = new Map(known.seenBytes);
  const seenAttempts = new Set(known.seenAttempts);
  let { lastSeq, appliedCount } = known;
  let effect = false;
  if (cls.disposition === DISPOSITION.APPLIED && !cls.already) {
    seenBytes.set(msg.id, msg.bytes);
    seenAttempts.add(attemptKey(msg));
    if (msg.seq != null) lastSeq = msg.seq;
    appliedCount++;
    effect = true;
  } else if (cls.disposition === DISPOSITION.APPLIED && cls.already) {
    if (msg.seq != null && (lastSeq == null || msg.seq > lastSeq)) lastSeq = msg.seq;
  }
  return { known: { ...known, seenBytes, seenAttempts, lastSeq, appliedCount }, effect };
}

/**
 * Order a set of corrections for one subject. Ordered evidence converges to
 * the highest authorised sequence; an explicit later authorised reversal wins
 * with separate lineage. ETags and arrival timestamps alone cannot order
 * incomparable revisions — both candidates are preserved for review.
 *
 * @param {Array<{seq?, value, authorised?, reversal?, etag?, arrived_at?}>} candidates
 */
export function converge(candidates) {
  const authorised = candidates.filter((c) => c.authorised);
  const preserved = (rows) => rows.map((c) => ({ etag: c.etag, value: c.value, seq: c.seq ?? null }));
  if (authorised.length === 0 || authorised.some((c) => c.seq == null)) {
    return { decided: false, reason: HELD_REASON.INCOMPARABLE, preserved: preserved(authorised) };
  }
  const maxSeq = Math.max(...authorised.map((c) => c.seq));
  const top = authorised.filter((c) => c.seq === maxSeq);
  if (top.length !== 1) {
    return { decided: false, reason: HELD_REASON.INCOMPARABLE, preserved: preserved(top) };
  }
  const winner = top[0];
  return { decided: true, value: winner.value, seq: winner.seq, reversal: !!winner.reversal, lineage: winner.reversal ? "separate" : "correction" };
}
