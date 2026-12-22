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

export const VERSION_COMPAT_VERSION = "1.1.0";

export const DISPOSITION = Object.freeze({
  APPLIED: "applied",
  HELD: "held",               // supported but not yet orderable
  QUARANTINED: "quarantined", // unsupported / malformed, with a stable reason
});

export const HELD_REASON = Object.freeze({
  OUT_OF_ORDER: "out_of_order",
  INCOMPARABLE: "incomparable_revisions",
  BEYOND_REDRIVE_WINDOW: "beyond_redrive_window",
  EXPIRED: "expired",
  OLD_GENERATION: "old_recovery_generation",
});

export const QUARANTINE_REASON = Object.freeze({
  UNSUPPORTED_VERSION: "unsupported_version",
  MALFORMED: "malformed_record",
  CONFLICT_REUSED_IDENTITY: "conflict_reused_identity",
  DIGEST_MISMATCH: "payload_digest_mismatch",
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
// nothing about attempt 1 of event B. A transport attempt is identified
// within its message, never across messages.
export function attemptKey(msg) {
  return `${msg.id}#${msg.attempt}`;
}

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
  }
  // A transport redelivery is a no-op, including the ordering watermark.
  // Only a newly applied logical event may advance lastSeq.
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

// ----------------------------------------------------------------------------
// 1.1.0: versioned outbox envelope, compatibility table, deploy and rollback
// rules, expiry, recovery generation, dead-letter redrive and the redrive
// window arithmetic (#756 scope).
// ----------------------------------------------------------------------------

export const ENVELOPE_SCHEMA = "outbox-envelope/1";

/** Deterministic, dependency-free digest of a canonical JSON payload (FNV-1a 64). */
export function payloadDigest(payload) {
  const canon = (v) => (v === null || typeof v !== "object") ? JSON.stringify(v)
    : Array.isArray(v) ? `[${v.map(canon).join(",")}]`
    : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
  let h = 0xcbf29ce484222325n;
  for (const ch of new TextEncoder().encode(canon(payload))) { h ^= BigInt(ch); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
  return "fnv1a64:" + h.toString(16).padStart(16, "0");
}

/**
 * Build the envelope for one ingestion job's event. `id` is the stable
 * logical event; `attempt` is the transport attempt and changes on every send.
 */
export function makeEnvelope({ id, job, version, payload, seq = null, predecessor = null, source_revision = null, attempt, expires_at, recovery_generation, reader_min, reader_max }) {
  return Object.freeze({
    schema: ENVELOPE_SCHEMA, id, job, version, seq, predecessor, source_revision, attempt,
    expires_at, recovery_generation,
    reader_compat: Object.freeze({ min: reader_min ?? version - 1, max: reader_max ?? version + 1 }),
    payload, digest: payloadDigest(payload), bytes: payloadDigest(payload),
  });
}

/** Check an envelope's shape and digest. Returns null when valid, else a reason. */
export function envelopeProblem(env) {
  if (!env || env.schema !== ENVELOPE_SCHEMA) return QUARANTINE_REASON.MALFORMED;
  for (const k of ["id", "job", "version", "attempt", "expires_at", "recovery_generation"]) if (env[k] == null) return QUARANTINE_REASON.MALFORMED;
  if (typeof env.expires_at !== "string" || !Number.isFinite(Date.parse(env.expires_at))
    || (env.seq != null && !Number.isSafeInteger(env.seq))
    || env.payload === undefined) return QUARANTINE_REASON.MALFORMED;
  // The classifier uses bytes for event identity: it must agree with the
  // checked digest, not an independent transport-supplied value.
  let digest;
  try { digest = payloadDigest(env.payload); }
  catch { return QUARANTINE_REASON.MALFORMED; }
  if (digest !== env.digest || env.bytes !== env.digest) return QUARANTINE_REASON.DIGEST_MISMATCH;
  return null;
}

/**
 * The checked compatibility table. Writers and readers are listed by schema
 * version; each cell says whether the reader can apply the writer's events.
 */
export function compatibilityTable(writers, readers) {
  const rows = [];
  for (const w of writers) for (const r of readers) rows.push({ writer: w, reader: r, compatible: supportedPair(w, r) });
  return rows;
}

/** A new writer may deploy only once every running reader can read it. */
export function writerDeployAllowed({ writer, readers }) {
  const blocking = readers.filter((r) => !supportedPair(writer, r));
  return blocking.length ? { allowed: false, reason: "reader_not_ready", blocking } : { allowed: true };
}

/**
 * Rolling back to `to_reader` is prohibited while new work it cannot read is
 * outstanding (queued, held, dead-lettered or within its redrive window).
 */
export function rollbackAllowed({ to_reader, outstanding }) {
  const unreadable = outstanding.filter((m) => !supportedPair(m.version, to_reader));
  return unreadable.length ? { allowed: false, reason: "incompatible_work_outstanding", count: unreadable.length } : { allowed: true };
}

/**
 * The retry and redrive window must fit inside the retained deduplication
 * state, or a late redrive could apply twice. All values in milliseconds.
 */
export function redriveWindowFits({ max_retry_ms, max_redrive_ms, dedup_retention_ms, clock_skew_ms = 0 }) {
  const window_ms = max_retry_ms + max_redrive_ms + clock_skew_ms;
  return { fits: window_ms < dedup_retention_ms, window_ms, dedup_retention_ms, margin_ms: dedup_retention_ms - window_ms };
}

/** Redacted operator procedure for work held beyond the window: ids and digests only, never payloads. */
export function reconciliationProcedure(env, reason) {
  return {
    reason,
    id: env.id, job: env.job, digest: env.digest, recovery_generation: env.recovery_generation,
    steps: [
      "Confirm from the ledger whether this logical event id already has an applied effect.",
      "If it has, mark the held message resolved_duplicate; do not apply.",
      "If it has not, compare the digest with the source revision named in the event; re-ingest from source rather than applying the held copy.",
      "Record the decision with the reviewer, time and comparator version.",
    ],
  };
}

/**
 * A consumer that processes envelopes end to end: validation, compatibility,
 * expiry, recovery generation, redrive window, exactly-once and conflicts;
 * plus a dead-letter queue and redrive. `publish()` only ever sees applied,
 * supported messages.
 */
export function makeConsumer({ consumerVersion, generation, dedup_retention_ms }) {
  let known = { seenBytes: new Map(), seenAttempts: new Set(), lastSeq: null, appliedCount: 0, consumerVersion };
  const firstSeen = new Map();
  const outcomes = [];
  const published = [];
  const deadLetters = [];
  const effects = new Map();
  function receive(env, { now, failBeforeAck = false } = {}) {
    const problem = envelopeProblem(env);
    let cls;
    if (problem) cls = { disposition: DISPOSITION.QUARANTINED, reason: problem };
    else if (Date.parse(env.expires_at) <= Date.parse(now) && !known.seenBytes.has(env.id)) cls = { disposition: DISPOSITION.HELD, reason: HELD_REASON.EXPIRED };
    else if (env.recovery_generation < generation && !known.seenBytes.has(env.id)) cls = { disposition: DISPOSITION.HELD, reason: HELD_REASON.OLD_GENERATION };
    else {
      if (!firstSeen.has(env.id)) firstSeen.set(env.id, Date.parse(now));
      const withinRedriveWindow = Date.parse(now) - firstSeen.get(env.id) < dedup_retention_ms;
      cls = classify(env, { ...known, withinRedriveWindow });
    }
    const r = applyMessage(known, env ?? {}, cls);
    known = r.known;
    if (r.effect) { effects.set(env.id, (effects.get(env.id) ?? 0) + 1); published.push({ id: env.id, seq: env.seq, value: env.payload?.value, version: env.version }); }
    if (cls.disposition === DISPOSITION.QUARANTINED) deadLetters.push({ env, reason: cls.reason });
    const out = { id: env?.id ?? null, ...cls, effect: r.effect, acked: !failBeforeAck };
    if (cls.disposition === DISPOSITION.HELD && cls.reason === HELD_REASON.BEYOND_REDRIVE_WINDOW) out.procedure = reconciliationProcedure(env, cls.reason);
    outcomes.push(out);
    return out;
  }
  return {
    receive,
    /** Redrive dead letters through the same path; a fixed message applies once. */
    redrive(fix, { now }) {
      const queue = deadLetters.splice(0);
      return queue.map(({ env }) => receive(fix(env), { now }));
    },
    effects: () => new Map(effects),
    published: () => published.slice(),
    deadLetters: () => deadLetters.slice(),
    outcomes: () => outcomes.slice(),
  };
}

/**
 * Feed a stream of envelopes through a consumer and converge the subject's
 * value from what was applied. Out-of-order arrivals are held, then offered
 * again once (a delayed message is never dropped).
 */
export function convergeStream(envelopes, { consumerVersion = 2, generation = 1, now, dedup_retention_ms = 86400000 } = {}) {
  const c = makeConsumer({ consumerVersion, generation, dedup_retention_ms });
  const candidates = new Map();
  const held = [];
  for (const env of envelopes) {
    const o = c.receive(env, { now });
    if (o.effect) candidates.set(env.id, { seq: env.seq, value: env.payload.value, authorised: env.payload.authorised === true, reversal: env.payload.reversal === true, etag: env.digest });
    if (o.disposition === DISPOSITION.HELD && o.reason === HELD_REASON.OUT_OF_ORDER) held.push(env);
  }
  // A held older event still counts as evidence for ordering; it is recorded, never re-applied as newer.
  for (const env of held) if (!candidates.has(env.id)) candidates.set(env.id, { seq: env.seq, value: env.payload.value, authorised: env.payload.authorised === true, reversal: env.payload.reversal === true, etag: env.digest, held: true });
  return { result: converge([...candidates.values()]), effects: c.effects(), outcomes: c.outcomes() };
}
