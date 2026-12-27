/* Queue processing, bounded retry, dead-letter handling, audited replay and
 * partial-write reconciliation (INT-017, DeFiScoring/website#1085).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 * Position: GitHub Actions -> trusted collector -> authenticated Worker ->
 * quarantine (tools/intel/lib/quarantine.js) -> QUEUE CONSUMER (this module)
 * -> independent admission -> signed releases -> local synchronisation.
 *
 * Delivery model emulated: Cloudflare Queues, at-least-once, batched. A message
 * is { id, body, attempts, ack(), retry({ delaySeconds }) }. A message may be
 * delivered more than once, concurrently, or after a consumer died mid-way.
 *
 * What it guarantees:
 *   - Strict message contract v1; anything malformed is poison: dead-lettered at
 *     once with a reason, never retried, never blocks the rest of the batch.
 *   - Idempotency on two keys: message_id (duplicate delivery) and the effect key
 *     "<kind>:<digest>:<provenance_id>" ("admit this artifact under this
 *     provenance", enqueued twice). A compare-and-set claim with a lease means
 *     exactly one holder runs the handler; a duplicate of finished work is
 *     acknowledged without running the handler again. A duplicate of dead work is
 *     acknowledged only once a DLQ record exists for that message (never silent).
 *   - Interrupted processing (crash, lost lease) is re-claimed after the lease
 *     expires and converges to the same final state as a clean run. A stale
 *     holder can never overwrite the outcome or the DLQ row (owner-checked
 *     completion; the ledger CAS runs before the DLQ write). Leases are NOT
 *     renewed: a handler slower than lease_s runs twice and uses two attempts.
 *   - Bounded retry: transient errors back off exponentially with deterministic
 *     jitter up to max_attempts (hard cap 10); then dead-letter. Permanent errors
 *     dead-letter immediately. A handler that crashes the consumer every time is
 *     dead-lettered by the claim counter, so crash loops are bounded too.
 *   - Dead-letter records carry the message, error class, truncated and redacted
 *     error text, attempts and first/last seen.
 *   - Replay is reviewer-only (default deny, hard refusal of local clients),
 *     needs a reason, is audited BEFORE any state change, is limited per effect,
 *     only runs when the effect is dead, keeps lineage (replay_of, replay_count)
 *     and is compensated or resumable when a step fails. Lineage fields on a
 *     message are only accepted when the ledger recorded that replay.
 *   - Reconciliation reports objects without manifest rows (never deletes, never
 *     invents provenance), dead-letters work whose object is missing (under the
 *     effect's current message id), and releases stale leases. An incomplete
 *     inventory listing changes nothing. Running it again changes nothing more.
 *
 * Worker compatible: no node: imports, no network. Uses globalThis.crypto and
 * TextEncoder/TextDecoder only. The contract is
 * tools/intel/contracts/queue-message.v1.json; test/intel-queue.mjs fails when
 * the two drift.
 */
import { IDENTITIES, LOCAL_CLIENT_IDENTITIES, PATTERNS as Q_PATTERNS, REASONS as Q_REASONS, sha256Hex, snapshotPlain } from "./quarantine.js";
import { classifyText } from "./redaction.js";

export const QUEUE_CONTRACT_VERSION = "1";
export const MESSAGE_VERSION = 1;
export const KINDS = Object.freeze(["artifact.ingested"]);
export const MESSAGE_FIELDS = Object.freeze(["v", "message_id", "kind", "digest", "provenance_id", "enqueued_at", "producer", "replay_of", "replay_count"]);
export const MESSAGE_REQUIRED = Object.freeze(["v", "message_id", "kind", "digest", "provenance_id", "enqueued_at", "producer"]);
export const FORBIDDEN_KEYS = Object.freeze(["__proto__", "constructor", "prototype"]);
export const MAX_BODY_BYTES = 2048;
export const MAX_RESULT_BYTES = 2048;
export const MAX_ERROR_CHARS = 512;
export const MAX_RAW_CHARS = 512;
export const MAX_REASON_CHARS = 500;
export const MAX_REPLAYS = 3;

export const QUEUE_PATTERNS = Object.freeze({
  message_id: "^(?:[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$",
  digest: Q_PATTERNS.digest,
  provenance_id: "^prov_[0-9a-f]{32}$",
  timestamp: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]{1,3})?Z$",
  producer: Q_PATTERNS.collector,
  effect_key: "^artifact\\.ingested:sha256:[0-9a-f]{64}:prov_[0-9a-f]{32}$",
  error_class: "^[A-Za-z][A-Za-z0-9_]{0,63}$",
});
const RX = Object.fromEntries(Object.entries(QUEUE_PATTERNS).map(([k, v]) => [k, new RegExp(v)]));
const RX_QKEY = new RegExp(Q_PATTERNS.key);

/* Retry policy: defaults and hard bounds. delaySeconds bound is the Cloudflare
 * Queues maximum (12 hours). */
export const POLICY_DEFAULTS = Object.freeze({ max_attempts: 5, base_delay_s: 10, max_delay_s: 600, lease_s: 120 });
export const POLICY_BOUNDS = Object.freeze({
  max_attempts: Object.freeze({ min: 1, max: 10 }),
  base_delay_s: Object.freeze({ min: 1, max: 3600 }),
  max_delay_s: Object.freeze({ min: 1, max: 43200 }),
  lease_s: Object.freeze({ min: 10, max: 900 }),
});

export const LEDGER_STATES = Object.freeze(["received", "processing", "retry", "done", "dead"]);
export const CLAIMABLE_STATES = Object.freeze(["received", "retry"]);
/* [from, to, by]. "(none)" = no ledger row yet; "processing*" = processing with an expired lease. */
export const TRANSITIONS = Object.freeze([
  ["(none)", "processing", "claim"],
  ["received", "processing", "claim"],
  ["retry", "processing", "claim"],
  ["processing*", "processing", "claim (lease expired; previous holder loses ownership)"],
  ["processing", "done", "complete (owner only)"],
  ["processing", "retry", "release after a transient error (owner only)"],
  ["processing", "dead", "permanent error, max attempts or bad result (owner only)"],
  ["processing*", "retry", "reconcile: stale lease released"],
  ["received", "dead", "reconcile: object missing / platform dead letter"],
  ["retry", "dead", "reconcile: object missing / platform dead letter"],
  ["processing*", "dead", "reconcile: object missing / platform dead letter"],
  ["dead", "received", "replay (reviewer, audited)"],
  ["(none)", "received", "replay of a record with no ledger row (reviewer, audited)"],
  ["received", "dead", "replay compensation: enqueue failed (unrevive)"],
].map((t) => Object.freeze(t)));

export const OUTCOMES = Object.freeze({
  DONE: "done",
  DUPLICATE: "duplicate",
  DEAD_DUPLICATE: "dead_duplicate",
  BUSY: "busy",
  RETRY: "retry",
  DEAD: "dead",
  POISON: "poison",
  LEASE_LOST: "lease_lost",
  STORE_ERROR: "store_error",
  SUPERSEDED: "superseded",
});

export const REASONS = Object.freeze({
  // poison (message contract)
  MALFORMED_BODY: "malformed_body",
  TOO_LARGE: "too_large",
  FORBIDDEN_KEY: "forbidden_key",
  UNKNOWN_FIELD: "unknown_field",
  MISSING_FIELD: "missing_field",
  BAD_VERSION: "bad_version",
  BAD_MESSAGE_ID: "bad_message_id",
  BAD_KIND: "bad_kind",
  BAD_DIGEST: "bad_digest",
  BAD_PROVENANCE_ID: "bad_provenance_id",
  BAD_TIMESTAMP: "bad_timestamp",
  BAD_PRODUCER: "bad_producer",
  BAD_REPLAY: "bad_replay",
  MESSAGE_ID_CONFLICT: "message_id_conflict",
  LINEAGE_FORGED: "lineage_forged",
  // dead-letter causes
  PERMANENT_ERROR: "permanent_error",
  MAX_ATTEMPTS_EXCEEDED: "max_attempts_exceeded",
  BAD_RESULT: "bad_result",
  ARTIFACT_MISSING: "artifact_missing",
  ARTIFACT_REJECTED: "artifact_rejected",
  PLATFORM_DEAD_LETTER: "platform_dead_letter",
  // error classification
  UNREADABLE_ERROR: "unreadable_error",
  // replay / reconcile refusals
  DENIED: "denied",
  LOCAL_CLIENT_DENIED: "local_client_denied",
  INVALID_IDENTITY: "invalid_identity",
  REASON_REQUIRED: "reason_required",
  NOT_IN_DLQ: "not_in_dlq",
  ALREADY_REPLAYED: "already_replayed",
  NOT_REPLAYABLE: "not_replayable",
  REPLAY_LIMIT: "replay_limit",
  EFFECT_DONE: "effect_done",
  EFFECT_IN_FLIGHT: "effect_in_flight",
  REPLAY_INCOMPLETE: "replay_incomplete",
  INVENTORY_INCOMPLETE: "inventory_incomplete",
  AUDIT_FAILED: "audit_failed",
  ENQUEUE_FAILED: "enqueue_failed",
  STORE_ERROR: "store_error",
});

export const DEFAULT_CONSUMER_IDENTITY = Object.freeze({ role: "processor", id: "intel-queue-consumer" });
export const QUEUE_ACTIONS = Object.freeze({ REPLAY: "queue.replay", RECONCILE: "queue.reconcile" });
/* Role ceiling for the gated operations. Consuming is not gated per call: it is
 * the Worker's queue binding acting as the processor identity. */
export const QUEUE_POLICY = Object.freeze({
  collector: Object.freeze([]),
  processor: Object.freeze(["queue.reconcile"]),
  reviewer: Object.freeze(["queue.replay", "queue.reconcile"]),
  release: Object.freeze([]),
  sync: Object.freeze([]),
});
export function defaultQueuePolicy(identity, action) {
  const role = identity && typeof identity === "object" && typeof identity.role === "string" ? identity.role : null;
  if (!role || !Object.prototype.hasOwnProperty.call(QUEUE_POLICY, role)) return false;
  return QUEUE_POLICY[role].includes(action);
}

/* How a quarantine read failure is classified when the handler uses ctx.readArtifact(). */
export const QUARANTINE_TRANSIENT = Object.freeze([Q_REASONS.STORE_ERROR, Q_REASONS.UNREGISTERED]);
export const QUARANTINE_MISSING = Object.freeze([Q_REASONS.MISSING, Q_REASONS.NOT_FOUND]);

export const DLQ_FIELDS = Object.freeze(["dlq_id", "message_id", "effect_key", "poison", "body", "raw", "reason", "error_class", "error_message", "attempts", "platform_attempts", "first_seen_at", "last_seen_at", "dead_at", "state", "replayed_by", "replayed_at", "replay_message_id"]);
export const DLQ_STATES = Object.freeze(["dead", "replayed", "superseded"]);
export const AUDIT_FIELDS = Object.freeze(["audit_id", "action", "actor_role", "actor_id", "at", "reason", "message_id", "effect_key", "prior_state", "replay_count", "new_message_id", "outcome", "step"]);
/* Ordered replay steps; a queue.replay.result row names the step that failed. */
export const REPLAY_STEPS = Object.freeze(["revive", "send", "mark_replayed"]);
export const AUDIT_ACTIONS = Object.freeze(["queue.replay", "queue.replay.denied", "queue.replay.result"]);
export const FINDING_KINDS = Object.freeze(["orphan_object", "missing_object", "missing_after_done", "foreign_key"]);

/* ---------------- errors ---------------- */

export class PermanentError extends Error {
  constructor(message, { reason } = {}) {
    super(message);
    this.name = "PermanentError";
    this.permanent = true;
    if (reason !== undefined) this.reason = reason;
  }
}
export class TransientError extends Error {
  constructor(message) { super(message); this.name = "TransientError"; }
}
const isPermanent = (e) => e instanceof PermanentError || !!(e && typeof e === "object" && e.permanent === true);
const DEAD_REASONS = new Set([REASONS.PERMANENT_ERROR, REASONS.BAD_RESULT, REASONS.ARTIFACT_MISSING, REASONS.ARTIFACT_REJECTED]);

/* ---------------- helpers ---------------- */

const fail = (reason, detail) => (detail === undefined ? { ok: false, reason } : { ok: false, reason, detail });
const enc = new TextEncoder();
const byteLen = (s) => enc.encode(s).byteLength;
const clone = (o) => (o === null || o === undefined ? null : JSON.parse(JSON.stringify(o)));
const iso = (ms) => new Date(ms).toISOString();

/* Identities are plain objects { role, id } (same shape as quarantine, #1072);
 * read once through snapshotPlain. Never throws. */
function snapIdentity(identity) {
  const s = snapshotPlain(identity);
  return s ? { role: typeof s.role === "string" ? s.role : null, id: typeof s.id === "string" ? s.id : null, snap: s } : { role: null, id: null, snap: null };
}
export const IDENTITY_ID_PATTERN = Q_PATTERNS.identity_id;
const RX_ID = new RegExp(IDENTITY_ID_PATTERN);

/* Keyword names whose value is a secret. Matched anywhere inside an identifier
 * (access_token, client_secret, aws_secret_access_key, x-api-key, ...). */
const SECRET_WORDS = "secret|token|passw(?:or)?d|pwd|api[_-]?key|apikey|access[_-]?key|auth|authorization|cookie|credential|private[_-]?key|privkey|signature|mnemonic|seed";
/* Header-style names that are also used with a bare space separator ("X-Api-Key abc"). */
const SECRET_HEADERS = "(?:x-)?api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|privkey";
/* Each rule is independently tested: test/intel-queue.mjs has a fixture that only
 * that rule catches (the mutation check comments each rule out in turn). Each is
 * linear in the text: the name in an assignment is read from its last secret
 * word, a JWT once per run of its characters. */
export const SECRET_RULES = Object.freeze([
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]"],
  [/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{9,}\.)[A-Za-z0-9_-]*?eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{6,}){2,}/g, "[redacted]"],
  [/\b((?:sk|rk|pk)_(?:live|test)_)[A-Za-z0-9]{8,}/g, "[redacted]"],
  [/([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[redacted]@"],
  // Provider RPC URLs carry the key as a path segment (alchemy /v2/<key>, infura /v3/<key>).
  [/(\/v[0-9]{1,2}\/)(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{8,}/g, "$1[redacted]"],
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [redacted]"],
  // Seed phrases: the words after a mnemonic/seed keyword (best effort, 12 to 24 words).
  [/\b(mnemonic|seed[ _-]?phrase|recovery[ _-]?phrase|seed[ _-]?words|seed)(\s*(?:["']\s*)?(?:[:=]\s*)?(?:["']\s*)?)(?:[a-z]+[\s,]+){11,23}[a-z]+/gi, "$1$2[redacted]"],
  [new RegExp(`((?:${SECRET_WORDS})(?:(?!${SECRET_WORDS})[A-Za-z0-9_.-])*)(\\s*(?:["']\\s*)?[:=]\\s*["']?)[^\\s"',;&]+`, "gi"), "$1$2[redacted]"],
  [new RegExp(`\\b(${SECRET_HEADERS})(\\s+)[^\\s"',;&:=]{6,}`, "gi"), "$1$2[redacted]"],
]);
const GIT_SHA = /^[0-9a-f]{40}$/;
/* Strips secret-looking substrings. JSON \uXXXX escapes are decoded first so an
 * escaped key name cannot hide a secret. Then every opaque run of 32+ characters
 * is redacted, which covers any 64-hex run (0x optional: the shape of a raw
 * private key; digests in free text included). The only exemption is a
 * 40-character lowercase hex git commit SHA. Structured fields (effect_key,
 * body.digest) are never passed through redact(). */
const MAX_REDACT_CHARS = 8192;
const decodeEscapes = (s) => s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
export function redact(text) {
  let s = decodeEscapes(String(text).slice(0, MAX_REDACT_CHARS));
  for (const [re, rep] of SECRET_RULES) s = s.replace(re, rep);
  s = s.replace(/[A-Za-z0-9+/_=-]{32,}/g, (m) => (GIT_SHA.test(m) ? m : "[redacted]"));
  return s;
}
function truncate(s, n) {
  s = String(s);
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
/* Free text as stored: redact(), then INT-015's detectors, which also know
 * customer data (e-mail and public IP addresses) and quoted values with spaces. */
const cleanText = (s, n) => truncate(classifyText(redact(s)).value, n);
/* The raw body of a poison message is a stranger's text. When INT-015 finds a
 * credential or customer data in it, none of it is kept: a detector may match
 * only part of the value. An uncertain token is masked by redact() instead. */
function rawAsStored(raw, kind) {
  const text = decodeEscapes(raw.slice(0, MAX_REDACT_CHARS));
  const by = [...new Set(classifyText(text).findings.filter((f) => f.class !== "ci-internal" && f.detector !== "high_entropy").map((f) => f.detector))];
  return by.length ? `(body withheld: ${by.join(", ")}; ${kind}, ${raw.length} characters)` : cleanText(raw, MAX_RAW_CHARS);
}

/* Classification reads arbitrary thrown values; a hostile one (throwing getters,
 * Proxy traps) makes these throw. classifyError() contains that. */
function errorClassOf(e) {
  if (!(e instanceof Error) && !(e && typeof e === "object")) return "NonError";
  const n = e && typeof e.name === "string" ? e.name : "Error";
  return RX.error_class.test(n) ? n : "Error";
}
function errorMessageOf(e) {
  if (e instanceof Error || (e && typeof e === "object" && "message" in e)) return cleanText(e.message, MAX_ERROR_CHARS);
  try { return cleanText(String(e), MAX_ERROR_CHARS); } catch { return "(unprintable)"; }
}
/* { permanent, reason, error_class, error_message }. Never throws: an error that
 * cannot be read is transient ("unreadable_error"), bounded by max_attempts. */
function classifyError(e) {
  try {
    const permanent = isPermanent(e);
    const r = permanent ? e.reason : undefined;
    const reason = permanent ? (typeof r === "string" && DEAD_REASONS.has(r) ? r : REASONS.PERMANENT_ERROR) : null;
    const error_class = errorClassOf(e);
    const error_message = errorMessageOf(e);
    if (typeof error_class !== "string" || typeof error_message !== "string") throw new TypeError("unreadable");
    return { permanent, reason, error_class, error_message };
  } catch {
    return { permanent: false, reason: null, error_class: "UnreadableError", error_message: REASONS.UNREADABLE_ERROR };
  }
}

/* ---------------- policy and backoff ---------------- */

/* Validates and fills a retry policy. Out-of-bounds values are a programming error
 * (throws TypeError) so a misconfigured consumer never starts. */
export function validatePolicy(p = {}) {
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new TypeError("policy must be an object");
  for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(POLICY_DEFAULTS, k)) throw new TypeError(`unknown policy field ${k}`);
  const out = { ...POLICY_DEFAULTS, ...p };
  for (const [k, b] of Object.entries(POLICY_BOUNDS)) {
    if (!Number.isInteger(out[k]) || out[k] < b.min || out[k] > b.max) throw new TypeError(`policy.${k} must be an integer in [${b.min}, ${b.max}]`);
  }
  if (out.max_delay_s < out.base_delay_s) throw new TypeError("policy.max_delay_s must be >= base_delay_s");
  return Object.freeze(out);
}

/* delay(n) = min(max_delay_s, base_delay_s * 2^(n-1) + floor(r * base_delay_s)), r in [0,1).
 * Non-decreasing in n for any r; jitter is deterministic given the injected random. */
export function backoffDelay(attempt, policy, random = Math.random) {
  const p = validatePolicy(policy);
  const n = Math.max(1, Math.min(Number.isInteger(attempt) ? attempt : 1, 31));
  let r = Number(random());
  if (!Number.isFinite(r) || r < 0) r = 0;
  if (r >= 1) r = 0.999999;
  return Math.min(p.max_delay_s, p.base_delay_s * 2 ** (n - 1) + Math.floor(r * p.base_delay_s));
}

/* ---------------- message contract ---------------- */

const dec = new TextDecoder("utf-8", { fatal: true });

/* Strict validation of a delivered body (object, JSON string or bytes). Returns
 * { ok: true, value } with a frozen canonical copy, or { ok: false, reason, detail }. */
export function validateMessage(body) {
  let obj = body;
  if (body instanceof ArrayBuffer || body instanceof Uint8Array) {
    const b = body instanceof Uint8Array ? body : new Uint8Array(body);
    if (b.byteLength > MAX_BODY_BYTES) return fail(REASONS.TOO_LARGE, { size: b.byteLength, max: MAX_BODY_BYTES });
    try { obj = dec.decode(b); } catch { return fail(REASONS.MALFORMED_BODY, "bytes are not UTF-8"); }
  }
  if (typeof obj === "string") {
    if (byteLen(obj) > MAX_BODY_BYTES) return fail(REASONS.TOO_LARGE, { size: byteLen(obj), max: MAX_BODY_BYTES });
    try { obj = JSON.parse(obj); } catch { return fail(REASONS.MALFORMED_BODY, "not JSON"); }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return fail(REASONS.MALFORMED_BODY, "not an object");
  let proto;
  try { proto = Reflect.getPrototypeOf(obj); } catch { return fail(REASONS.MALFORMED_BODY, "unreadable"); }
  if (proto !== Object.prototype && proto !== null) return fail(REASONS.FORBIDDEN_KEY, "non-plain prototype");
  // One read of own enumerable data properties (quarantine's snapshotPlain): getters,
  // symbol keys and Proxies are refused, later mutation cannot change what is validated.
  const snap = snapshotPlain(obj);
  if (!snap) return fail(REASONS.MALFORMED_BODY, "not a plain data object");
  obj = snap;
  const keys = Object.keys(obj);
  for (const k of keys) if (FORBIDDEN_KEYS.includes(k)) return fail(REASONS.FORBIDDEN_KEY, k);
  for (const k of keys) if (!MESSAGE_FIELDS.includes(k)) return fail(REASONS.UNKNOWN_FIELD, truncate(k, 64));
  for (const k of MESSAGE_REQUIRED) if (obj[k] === undefined || obj[k] === null) return fail(REASONS.MISSING_FIELD, k);
  if (obj.v !== MESSAGE_VERSION) return fail(REASONS.BAD_VERSION);
  if (typeof obj.message_id !== "string" || !RX.message_id.test(obj.message_id)) return fail(REASONS.BAD_MESSAGE_ID);
  if (typeof obj.kind !== "string" || !KINDS.includes(obj.kind)) return fail(REASONS.BAD_KIND);
  if (typeof obj.digest !== "string" || !RX.digest.test(obj.digest)) return fail(REASONS.BAD_DIGEST);
  if (typeof obj.provenance_id !== "string" || !RX.provenance_id.test(obj.provenance_id)) return fail(REASONS.BAD_PROVENANCE_ID);
  if (typeof obj.enqueued_at !== "string" || !RX.timestamp.test(obj.enqueued_at) || !Number.isFinite(Date.parse(obj.enqueued_at))) return fail(REASONS.BAD_TIMESTAMP);
  if (typeof obj.producer !== "string" || !RX.producer.test(obj.producer)) return fail(REASONS.BAD_PRODUCER);
  const hasOf = obj.replay_of !== undefined, hasN = obj.replay_count !== undefined;
  if (hasOf !== hasN) return fail(REASONS.BAD_REPLAY, "replay_of and replay_count go together");
  if (hasOf) {
    if (typeof obj.replay_of !== "string" || !RX.message_id.test(obj.replay_of) || obj.replay_of === obj.message_id) return fail(REASONS.BAD_REPLAY, "replay_of");
    if (!Number.isInteger(obj.replay_count) || obj.replay_count < 1 || obj.replay_count > MAX_REPLAYS) return fail(REASONS.BAD_REPLAY, "replay_count");
  }
  const v = {};
  for (const k of MESSAGE_FIELDS) if (obj[k] !== undefined) v[k] = obj[k];
  if (byteLen(JSON.stringify(v)) > MAX_BODY_BYTES) return fail(REASONS.TOO_LARGE);
  return { ok: true, value: Object.freeze(v) };
}

/* The unit of work: admit this artifact (kind, digest) under this provenance. Two
 * messages for the same digest with different provenance ids are different
 * effects, so a message with bad provenance can never dead-letter a good one. */
export const effectKeyOf = (m) => `${m.kind}:${m.digest}:${m.provenance_id}`;
const RX_EFFECT_PARTS = /^([^:]+):(sha256:[0-9a-f]{64}):(prov_[0-9a-f]{32})$/;
export function parseEffectKey(effect_key) {
  const x = typeof effect_key === "string" ? RX_EFFECT_PARTS.exec(effect_key) : null;
  return x ? { kind: x[1], digest: x[2], provenance_id: x[3] } : null;
}

/* Builds a v1 message for producers (the collector side, INT-013/014). */
export function buildMessage({ message_id, digest, provenance_id, producer, enqueued_at, kind = "artifact.ingested" }) {
  const v = validateMessage({ v: MESSAGE_VERSION, message_id, kind, digest, provenance_id, enqueued_at, producer });
  if (!v.ok) throw new TypeError(`invalid message: ${v.reason}`);
  return { ...v.value };
}

/* ULID (Crockford base32, 48-bit time + 80-bit random) from crypto.getRandomValues. */
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function newMessageId(nowMs = Date.now()) {
  let t = Math.max(0, Math.floor(nowMs));
  let time = "";
  for (let i = 0; i < 10; i++) { time = B32[t % 32] + time; t = Math.floor(t / 32); }
  const r = new Uint8Array(16);
  globalThis.crypto.getRandomValues(r);
  let rand = "";
  for (let i = 0; i < 16; i++) rand += B32[r[i] % 32];
  return time + rand;
}

function rawText(body) {
  try {
    if (typeof body === "string") return body.slice(0, 65536);
    if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
      const b = body instanceof Uint8Array ? body : new Uint8Array(body);
      return new TextDecoder().decode(b.slice(0, 65536));
    }
    const s = JSON.stringify(body);
    return typeof s === "string" ? s.slice(0, 65536) : String(typeof body);
  } catch {
    return Object.prototype.toString.call(body);
  }
}

/* Same order as quarantine's gate: shape, role, local-client hard rule, id,
 * injected authorizer (receives the frozen snapshot), role ceiling. */
function gateFor(identity, action, authorize) {
  const { role, id, snap } = snapIdentity(identity);
  if (!snap) return fail(REASONS.INVALID_IDENTITY, "identity must be a plain object { role, id }");
  if (!role || !IDENTITIES.includes(role)) return fail(REASONS.DENIED, "unknown identity");
  if (LOCAL_CLIENT_IDENTITIES.includes(role)) return fail(REASONS.LOCAL_CLIENT_DENIED);
  if (!id || !RX_ID.test(id)) return fail(REASONS.INVALID_IDENTITY, "bad id");
  if (typeof authorize !== "function") return fail(REASONS.DENIED, "no authorizer");
  let allowed = false;
  try { allowed = authorize(snap, action) === true; } catch { allowed = false; }
  if (!allowed) return fail(REASONS.DENIED);
  if (!QUEUE_POLICY[role].includes(action)) return fail(REASONS.DENIED, "role ceiling");
  return null;
}

function dlqRecord({ dlq_id, message_id = null, effect_key = null, poison = false, body = null, raw = null, reason, error_class = null, error_message = null, attempts = 0, platform_attempts = null, at, state = "dead" }) {
  return {
    dlq_id, message_id, effect_key, poison, body: body ? clone(body) : null, raw,
    reason, error_class, error_message, attempts, platform_attempts,
    first_seen_at: at, last_seen_at: at, dead_at: at, state,
    replayed_by: null, replayed_at: null, replay_message_id: null,
  };
}
const platformAttempts = (msg) => (Number.isInteger(msg && msg.attempts) ? msg.attempts : null);

/* Create-only: a dead effect's current message has a replayable DLQ row, rebuilt
 * from the ledger row if a writer died between markDead and the DLQ write. */
async function ensureEffectDeadRow(dlq, e, at, platform_attempts = null) {
  if (!e || e.state !== "dead" || typeof e.message_id !== "string" || !e.body) return false;
  if (await dlq.get(e.message_id)) return false;
  return dlq.insert(dlqRecord({
    dlq_id: e.message_id, message_id: e.message_id, effect_key: e.effect_key, body: e.body, reason: e.dead_reason || REASONS.PERMANENT_ERROR,
    error_class: e.last_error_class || "Error", error_message: e.last_error, attempts: e.attempts, platform_attempts, at,
  }));
}

/* ---------------- consumer ---------------- */

/**
 * createConsumer({ ledger, dlq, handler, audit, producer, quarantine, authorize, policy, now, random, ids })
 *   ledger    : idempotency ledger adapter (memoryLedger() shape; D1 owned by #1087)
 *   dlq       : dead-letter store adapter (memoryDlq() shape)
 *   handler   : async (ctx) => result. Must be idempotent for ctx.effect_key. Throw
 *               PermanentError (or return { permanent: true, reason }) for poison
 *               work; any other throw is transient.
 *   audit     : append-only audit adapter (memoryAudit() shape); required for replay
 *   producer  : { send(body, opts) } (Cloudflare Queue binding shape); required for replay
 *   quarantine: optional createQuarantine() instance; enables ctx.readArtifact()
 *   authorize : (identity, action) => true to allow replay/reconcile. Absent = deny.
 *   policy    : { max_attempts, base_delay_s, max_delay_s, lease_s } (bounded).
 *               Leases are not renewed: keep lease_s above the p99 handler time.
 *   now       : () => ISO timestamp; random: () => [0,1); ids: () => new message id
 *   identity  : the consumer's own { role: "processor", id } used for quarantine reads;
 *               quarantine's authorize must bind it to the Worker's authenticated principal.
 */
export function createConsumer({ ledger, dlq, handler, audit = null, producer = null, quarantine = null, authorize = null, policy = {}, now = () => new Date().toISOString(), random = Math.random, ids = null, identity = DEFAULT_CONSUMER_IDENTITY } = {}) {
  if (!ledger || !dlq || typeof handler !== "function") throw new TypeError("createConsumer requires ledger, dlq and handler");
  if (typeof now !== "function" || typeof random !== "function") throw new TypeError("createConsumer now and random must be functions");
  const self = snapshotPlain(identity);
  if (!self || self.role !== "processor" || typeof self.id !== "string" || !RX_ID.test(self.id)) throw new TypeError("createConsumer identity must be { role: \"processor\", id }");
  const pol = validatePolicy(policy);
  const nextId = typeof ids === "function" ? ids : () => newMessageId(Date.parse(now()));
  const instance = "c" + newMessageId(0).slice(10, 22).toLowerCase();
  let seq = 0;

  function clock() {
    const at = now();
    const t = Date.parse(at);
    if (!Number.isFinite(t)) throw new TypeError("now() must return an ISO timestamp");
    return { at: iso(t), t };
  }

  async function poison(msg, reason, detail, at, message_id = null) {
    const raw = rawText(msg.body);
    const dlq_id = "poison_" + (await sha256Hex(enc.encode(raw))).slice(0, 32);
    await dlq.put(dlqRecord({
      dlq_id, message_id, poison: true, raw: rawAsStored(raw, typeof msg.body), reason,
      error_class: "PoisonMessage", error_message: detail === undefined ? null : cleanText(typeof detail === "string" ? detail : JSON.stringify(detail), MAX_ERROR_CHARS),
      attempts: 0, platform_attempts: platformAttempts(msg), at,
    }));
    msg.ack();
    return { outcome: OUTCOMES.POISON, reason };
  }

  /* replay_of / replay_count are only accepted on a message the replay path made:
   * the ledger must have recorded this message id as replay number replay_count
   * of this effect, and replay_of must be a dead-letter record of the same effect. */
  async function lineageForged(m, effect_key) {
    if (m.replay_of === undefined) return null;
    const e = await ledger.getEffect(effect_key);
    const log = e && Array.isArray(e.replay_log) ? e.replay_log : [];
    const entry = log.find((x) => x && x.message_id === m.message_id);
    if (!entry || entry.count !== m.replay_count || entry.root !== m.replay_of) return "no replay of this message_id is recorded for the effect";
    const root = await dlq.get(m.replay_of);
    if (!root || root.poison || root.effect_key !== effect_key) return "replay_of is not a dead-letter record of this effect";
    return null;
  }

  /* Best-effort trail of what a holder that lost its lease saw; never touches the
   * outcome or the DLQ row. */
  async function logAttempt(rec) {
    if (typeof ledger.logAttempt !== "function") return;
    try { await ledger.logAttempt(rec); } catch { /* informational only */ }
  }

  /* Before a duplicate of dead work is acknowledged, a DLQ row for this message must
   * exist. Create-only: an existing row (dead, replayed or superseded) is never
   * changed. The effect's current message gets a replayable "dead" row rebuilt from
   * the ledger (covers a crash between markDead and the DLQ write); any other
   * message gets a "superseded" row pointing at the effect's dead-letter. */
  async function ensureDeadRecord(msg, m, effect_key, e, at) {
    await ensureEffectDeadRow(dlq, e, at, platformAttempts(msg));
    if (await dlq.get(m.message_id)) return;
    await dlq.insert(dlqRecord({
      dlq_id: m.message_id, message_id: m.message_id, effect_key, body: m, reason: e.dead_reason || REASONS.PERMANENT_ERROR,
      error_class: "DeadDuplicate", error_message: `effect already dead-lettered under message ${e.message_id}`,
      attempts: 0, platform_attempts: platformAttempts(msg), at, state: "superseded",
    }));
  }

  async function settleUnclaimed(msg, m, effect_key, c, t, at) {
    const entry = c.entry;
    if (c.superseded) { msg.ack(); return { outcome: OUTCOMES.SUPERSEDED, effect_state: entry.state }; }
    if (entry.state === "done") { msg.ack(); return { outcome: OUTCOMES.DUPLICATE }; }
    if (entry.state === "dead") {
      await ensureDeadRecord(msg, m, effect_key, entry, at);
      msg.ack();
      return { outcome: OUTCOMES.DEAD_DUPLICATE, reason: entry.dead_reason };
    }
    const remaining = entry.lease_until ? Math.ceil((Date.parse(entry.lease_until) - t) / 1000) : pol.base_delay_s;
    const delay = Math.min(pol.max_delay_s, Math.max(1, remaining));
    msg.retry({ delaySeconds: delay });
    return { outcome: OUTCOMES.BUSY, delay_s: delay };
  }

  async function leaseLost(msg, m, effect_key, owner, info) {
    const { at } = clock();
    await logAttempt({ effect_key, message_id: m.message_id, owner, outcome: OUTCOMES.LEASE_LOST, error_class: info ? info.error_class : null, error_message: info ? info.error_message : null, at });
    const e = await ledger.getEffect(effect_key);
    if (e && e.state === "done") { msg.ack(); return { outcome: OUTCOMES.LEASE_LOST, final_state: e.state }; }
    if (e && e.state === "dead") {
      await ensureDeadRecord(msg, m, effect_key, e, at);
      msg.ack();
      return { outcome: OUTCOMES.LEASE_LOST, final_state: e.state };
    }
    msg.retry({ delaySeconds: pol.base_delay_s });
    return { outcome: OUTCOMES.LEASE_LOST, final_state: e ? e.state : null, delay_s: pol.base_delay_s };
  }

  /* Owner check first (CAS on owner + lease), then the DLQ row, then the ack. A
   * holder that lost its lease never writes the row. A crash between the CAS and
   * the row leaves the message unacked; its redelivery is a dead_duplicate that
   * rebuilds the row from the ledger before acking. */
  async function deadLetter(msg, m, effect_key, owner, entry, { reason, error_class, error_message }) {
    const { at } = clock();
    const ok = await ledger.markDead({ effect_key, owner, reason, error_class, error_message, at });
    if (!ok) return leaseLost(msg, m, effect_key, owner, { error_class, error_message });
    await dlq.put(dlqRecord({
      dlq_id: m.message_id, message_id: m.message_id, effect_key, body: m, reason, error_class, error_message,
      attempts: entry.attempts, platform_attempts: platformAttempts(msg), at,
    }));
    msg.ack();
    return { outcome: OUTCOMES.DEAD, reason, attempts: entry.attempts };
  }

  function contextFor(m, effect_key, attempt) {
    const ctx = {
      message: m, message_id: m.message_id, kind: m.kind, digest: m.digest, provenance_id: m.provenance_id,
      effect_key, attempt, identity: self,
    };
    if (quarantine) {
      ctx.readArtifact = async () => {
        const r = await quarantine.read({ identity: self, digest: m.digest });
        if (!r.ok) {
          if (QUARANTINE_TRANSIENT.includes(r.reason)) throw new TransientError(`quarantine: ${r.reason}`);
          const missing = QUARANTINE_MISSING.includes(r.reason);
          // "no provenance recorded" can be a collector put interrupted between row writes: transient.
          if (r.reason === Q_REASONS.PROVENANCE_MISMATCH && r.detail === "no provenance recorded") throw new TransientError(`quarantine: ${r.reason}`);
          throw new PermanentError(`quarantine: ${r.reason}`, { reason: missing ? REASONS.ARTIFACT_MISSING : REASONS.ARTIFACT_REJECTED });
        }
        if (!r.provenance.some((p) => p.provenance_id === m.provenance_id)) {
          throw new PermanentError("quarantine: provenance_id not recorded for digest", { reason: REASONS.ARTIFACT_REJECTED });
        }
        return r;
      };
    }
    return Object.freeze(ctx);
  }

  /* Reads a handler result once; a hostile value (throwing getters, Proxy traps,
   * cycles, oversize) is a permanent bad_result, never a consumer crash. */
  function inspectResult(result) {
    try {
      if (result && typeof result === "object" && result.permanent === true) {
        const msgText = result.message, reason = result.reason;
        return { err: new PermanentError(typeof msgText === "string" ? msgText : "handler reported a permanent failure", { reason: typeof reason === "string" ? reason : undefined }) };
      }
      const s = JSON.stringify(result === undefined ? null : result);
      if (typeof s !== "string" || byteLen(s) > MAX_RESULT_BYTES) throw new Error("result too large");
      return { stored: JSON.parse(s) };
    } catch (e) {
      let why = "unreadable";
      try { why = String(e && e.message); } catch { /* keep default */ }
      return { err: new PermanentError("handler result is not storable: " + why, { reason: REASONS.BAD_RESULT }) };
    }
  }

  async function processMessage(msg) {
    let at, t;
    try { ({ at, t } = clock()); } catch (e) { msg.retry({ delaySeconds: pol.base_delay_s }); return { outcome: OUTCOMES.STORE_ERROR }; }
    try {
      const v = validateMessage(msg.body);
      if (!v.ok) return await poison(msg, v.reason, v.detail, at);
      const m = v.value;
      const effect_key = effectKeyOf(m);
      const idx = await ledger.indexMessage({ message_id: m.message_id, effect_key, at });
      if (!idx.ok) return await poison(msg, REASONS.MESSAGE_ID_CONFLICT, "message_id already bound to another effect", at, m.message_id);
      const forged = await lineageForged(m, effect_key);
      if (forged) return await poison(msg, REASONS.LINEAGE_FORGED, forged, at, m.message_id);

      const owner = `${instance}:${++seq}`;
      const c = await ledger.claim({ effect_key, message_id: m.message_id, owner, now: at, lease_until: iso(t + pol.lease_s * 1000), body: m });
      if (!c.ok) return Object.assign(await settleUnclaimed(msg, m, effect_key, c, t, at), { message_id: m.message_id });
      const entry = c.entry;
      if (entry.attempts > pol.max_attempts) {
        return Object.assign(await deadLetter(msg, m, effect_key, owner, entry, {
          reason: REASONS.MAX_ATTEMPTS_EXCEEDED, error_class: entry.last_error_class || "Interrupted",
          error_message: entry.last_error || "processing did not finish within max_attempts claims",
        }), { message_id: m.message_id });
      }

      let result, err = null;
      try { result = await handler(contextFor(m, effect_key, entry.attempts)); } catch (e) { err = e === undefined || e === null ? new Error("handler threw " + String(e)) : e; }
      let stored = null;
      if (!err) ({ err = null, stored = null } = inspectResult(result));
      if (!err) {
        const ok = await ledger.complete({ effect_key, owner, result: stored, at: clock().at });
        if (!ok) return Object.assign(await leaseLost(msg, m, effect_key, owner, null), { message_id: m.message_id });
        msg.ack();
        return { outcome: OUTCOMES.DONE, message_id: m.message_id, attempts: entry.attempts };
      }
      const k = classifyError(err);
      const info = { error_class: k.error_class, error_message: k.error_message };
      if (k.permanent) {
        return Object.assign(await deadLetter(msg, m, effect_key, owner, entry, { reason: k.reason, ...info }), { message_id: m.message_id });
      }
      if (entry.attempts >= pol.max_attempts) {
        return Object.assign(await deadLetter(msg, m, effect_key, owner, entry, { reason: REASONS.MAX_ATTEMPTS_EXCEEDED, ...info }), { message_id: m.message_id });
      }
      const rel = await ledger.release({ effect_key, owner, ...info, at: clock().at });
      if (!rel) return Object.assign(await leaseLost(msg, m, effect_key, owner, info), { message_id: m.message_id });
      const delay = backoffDelay(entry.attempts, pol, random);
      msg.retry({ delaySeconds: delay });
      return { outcome: OUTCOMES.RETRY, message_id: m.message_id, attempts: entry.attempts, delay_s: delay, error_class: info.error_class };
    } catch (e) {
      // An adapter failed. Never ack: the platform redelivers and the ledger converges.
      try { msg.retry({ delaySeconds: pol.base_delay_s }); } catch { /* platform retries the batch */ }
      let error = "store error";
      try { error = cleanText(e && e.message || e, MAX_ERROR_CHARS); } catch { /* keep default */ }
      return { outcome: OUTCOMES.STORE_ERROR, error };
    }
  }

  /* Cloudflare queue() handler body: processBatch({ messages }). Messages are
   * handled one by one; one message's failure never affects another's. */
  async function processBatch(batch) {
    const messages = batch && Array.isArray(batch.messages) ? batch.messages : [];
    const results = [];
    for (const msg of messages) results.push({ id: msg.id, ...(await processMessage(msg)) });
    const counts = {};
    for (const r of results) counts[r.outcome] = (counts[r.outcome] || 0) + 1;
    return { results, counts };
  }

  /* Consumer for the platform dead-letter queue (messages Cloudflare gave up on
   * after max_retries, e.g. a consumer that kept crashing). Records them in the
   * DLQ store so replay and reporting see one place. Same rules as the consumer:
   * ledger CAS before the DLQ row, the dead row is keyed by the effect's current
   * message id, and every acked message has a DLQ row. */
  async function intakeDeadLetters(batch) {
    const messages = batch && Array.isArray(batch.messages) ? batch.messages : [];
    const results = [];
    for (const msg of messages) {
      try {
        const { at } = clock();
        const v = validateMessage(msg.body);
        if (!v.ok) { results.push({ id: msg.id, ...(await poison(msg, v.reason, v.detail, at)) }); continue; }
        const m = v.value, effect_key = effectKeyOf(m);
        const forged = await lineageForged(m, effect_key);
        if (forged) { results.push({ id: msg.id, ...(await poison(msg, REASONS.LINEAGE_FORGED, forged, at, m.message_id)), message_id: m.message_id }); continue; }
        const e = await ledger.getEffect(effect_key);
        const done = (outcome, extra = {}) => { msg.ack(); results.push({ id: msg.id, outcome, message_id: m.message_id, ...extra }); };
        if (e && e.state === "done") { done(OUTCOMES.DUPLICATE); continue; }
        if (e && Array.isArray(e.replay_log) && e.replay_log.some((x) => x && x.parent === m.message_id)) { done(OUTCOMES.SUPERSEDED); continue; }
        if (e && e.state === "dead") { await ensureDeadRecord(msg, m, effect_key, e, at); done(OUTCOMES.DEAD_DUPLICATE, { reason: e.dead_reason }); continue; }
        const error_message = "delivered to the platform dead-letter queue";
        const base = { effect_key, reason: REASONS.PLATFORM_DEAD_LETTER, error_class: "PlatformDeadLetter", error_message, platform_attempts: platformAttempts(msg), at };
        if (!e) {
          // No ledger row (e.g. the ledger was down for every delivery): the DLQ row is the only record.
          await dlq.put(dlqRecord({ ...base, dlq_id: m.message_id, message_id: m.message_id, body: m, attempts: 0 }));
          done(OUTCOMES.DEAD, { reason: REASONS.PLATFORM_DEAD_LETTER });
          continue;
        }
        const ok = await ledger.markDead({ effect_key, owner: null, reason: REASONS.PLATFORM_DEAD_LETTER, error_class: "PlatformDeadLetter", error_message, at, now: at });
        if (!ok) {
          // A live holder owns the effect; it records the outcome. Keep a trail for this message.
          if (!(await dlq.get(m.message_id))) await dlq.insert(dlqRecord({ ...base, dlq_id: m.message_id, message_id: m.message_id, body: m, attempts: 0, state: "superseded" }));
          done(OUTCOMES.SUPERSEDED, { effect_state: e.state });
          continue;
        }
        const cur = e.message_id || m.message_id;
        await dlq.put(dlqRecord({ ...base, dlq_id: cur, message_id: cur, body: e.body || m, attempts: e.attempts }));
        if (cur !== m.message_id && !(await dlq.get(m.message_id))) {
          await dlq.insert(dlqRecord({ ...base, dlq_id: m.message_id, message_id: m.message_id, body: m, attempts: 0, state: "superseded", error_message: `effect dead-lettered under message ${cur}` }));
        }
        done(OUTCOMES.DEAD, { reason: REASONS.PLATFORM_DEAD_LETTER });
      } catch (e) {
        try { msg.retry({ delaySeconds: pol.base_delay_s }); } catch { /* ignore */ }
        results.push({ id: msg.id, outcome: OUTCOMES.STORE_ERROR });
      }
    }
    return { results };
  }

  async function auditSafe(rec) {
    try { return await audit.append(rec); } catch { return null; }
  }

  /* replay({ identity, message_id, reason }): reviewer-only, audited re-enqueue of a
   * dead-lettered message under a new message_id that keeps lineage.
   * Order: gate -> checks -> audit(queue.replay) -> ledger.revive (CAS dead -> received
   * under the new id) -> producer.send -> dlq.markReplayed -> audit(result). A failed
   * step is compensated where possible and always audited (outcome "failed", step).
   * A replay interrupted after revive is finished by calling replay again on the
   * same record (resume): it re-sends if the replay message was never claimed and
   * marks the record, without a second revive or a second replay count. */
  async function replay({ identity, message_id, reason } = {}) {
    const { at } = clock();
    const who = snapIdentity(identity);
    const base = {
      actor_role: who.role && IDENTITIES.includes(who.role) ? who.role : "unknown",
      actor_id: who.id && RX_ID.test(who.id) ? who.id : null,
      at, message_id: typeof message_id === "string" ? cleanText(message_id, 64) : null,
    };
    const deny = async (f) => {
      if (audit) await auditSafe({ action: "queue.replay.denied", ...base, reason: typeof reason === "string" ? cleanText(reason, MAX_REASON_CHARS) : null, outcome: f.reason });
      return f;
    };
    const g = gateFor(identity, QUEUE_ACTIONS.REPLAY, authorize);
    if (g) return deny(g);
    if (typeof reason !== "string" || reason.trim().length === 0) return deny(fail(REASONS.REASON_REQUIRED));
    if (reason.length > MAX_REASON_CHARS || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(reason)) return deny(fail(REASONS.REASON_REQUIRED, "reason too long or has control characters"));
    if (typeof message_id !== "string" || !RX.message_id.test(message_id)) return deny(fail(REASONS.BAD_MESSAGE_ID));
    if (!audit) return fail(REASONS.AUDIT_FAILED, "no audit adapter");
    if (!producer || typeof producer.send !== "function") return deny(fail(REASONS.ENQUEUE_FAILED, "no producer"));
    const result = (new_message_id, outcome, step = null, extra = {}) => auditSafe({ action: "queue.replay.result", ...base, new_message_id, outcome, step, ...extra });
    try {
      const rec = await dlq.get(message_id);
      if (!rec) return deny(fail(REASONS.NOT_IN_DLQ));
      if (rec.state === "replayed") return deny(fail(REASONS.ALREADY_REPLAYED));
      if (rec.state !== "dead") return deny(fail(REASONS.NOT_IN_DLQ, rec.state));
      if (rec.poison || !rec.body) return deny(fail(REASONS.NOT_REPLAYABLE));
      const prev = validateMessage(rec.body);
      if (!prev.ok || effectKeyOf(prev.value) !== rec.effect_key) return deny(fail(REASONS.NOT_REPLAYABLE));
      const effect = await ledger.getEffect(rec.effect_key);
      const log = effect && Array.isArray(effect.replay_log) ? effect.replay_log : [];
      const why = cleanText(reason.trim(), MAX_REASON_CHARS);
      const prior_state = { dlq: rec.state, effect: effect ? effect.state : null, dead_reason: rec.reason, attempts: rec.attempts };

      // Resume: this record was already replayed (revive happened) but a later step did not finish.
      const pending = log.find((x) => x && x.parent === message_id);
      if (pending) {
        const audit_id = await auditSafe({ action: "queue.replay", ...base, reason: why, effect_key: rec.effect_key, prior_state, replay_count: pending.count, new_message_id: pending.message_id, outcome: "resume" });
        if (!audit_id) return fail(REASONS.AUDIT_FAILED);
        const unsent = effect.state === "received" && effect.message_id === pending.message_id && effect.attempts === 0;
        if (unsent) {
          try { await producer.send(clone(effect.body)); } catch {
            await result(pending.message_id, "failed", "send", { replay_count: pending.count });
            return fail(REASONS.ENQUEUE_FAILED, "resume: send failed; call replay again");
          }
        }
        let marked = false;
        try { marked = await dlq.markReplayed(message_id, { replayed_by: pending.audit_id || audit_id, replayed_at: at, replay_message_id: pending.message_id }); } catch { marked = false; }
        if (!marked) {
          await result(pending.message_id, "failed", "mark_replayed", { replay_count: pending.count });
          return fail(REASONS.REPLAY_INCOMPLETE, { new_message_id: pending.message_id, step: "mark_replayed" });
        }
        await result(pending.message_id, "resumed", null, { replay_count: pending.count });
        return { ok: true, resumed: true, audit_id, message_id, new_message_id: pending.message_id, replay_of: effect.body && effect.body.replay_of, replay_count: pending.count, resent: unsent };
      }

      if (effect && effect.state === "done") return deny(fail(REASONS.EFFECT_DONE));
      if (effect && effect.state !== "dead") return deny(fail(REASONS.EFFECT_IN_FLIGHT, effect.state));
      if (effect && effect.message_id && effect.message_id !== message_id) return deny(fail(REASONS.NOT_REPLAYABLE, "not the effect's current dead-letter record"));
      const count = (effect && Number.isInteger(effect.replays) ? effect.replays : 0) + 1;
      if (count > MAX_REPLAYS) return deny(fail(REASONS.REPLAY_LIMIT, { max: MAX_REPLAYS }));
      const new_message_id = nextId();
      const root = prev.value.replay_of || prev.value.message_id;
      const body = validateMessage({ ...prev.value, message_id: new_message_id, enqueued_at: at, replay_of: root, replay_count: count });
      if (!body.ok) return fail(REASONS.STORE_ERROR, "replay body invalid: " + body.reason);
      let audit_id;
      try {
        audit_id = await audit.append({ action: "queue.replay", ...base, reason: why, effect_key: rec.effect_key, prior_state, replay_count: count, new_message_id, outcome: "authorized" });
      } catch (e) { return fail(REASONS.AUDIT_FAILED); }
      if (!audit_id) return fail(REASONS.AUDIT_FAILED);

      // Step 1: revive (CAS: dead or absent -> received under the new message id, replay count + 1).
      let revived = false;
      try {
        revived = await ledger.revive({ effect_key: rec.effect_key, expect: effect ? "dead" : "absent", replay_count: count, message_id: new_message_id, body: body.value, parent: message_id, root, audit_id, at });
      } catch { revived = false; }
      if (!revived) {
        await result(new_message_id, "failed", "revive", { replay_count: count });
        return fail(REASONS.STORE_ERROR, "revive failed or the effect changed; nothing was enqueued");
      }
      // Step 2: send. On failure undo step 1 (best effort; if that fails too, replay again resumes).
      try {
        await producer.send({ ...body.value });
      } catch (e) {
        let undone = false;
        try { undone = await ledger.unrevive({ effect_key: rec.effect_key, message_id: new_message_id, at }); } catch { undone = false; }
        await result(new_message_id, "failed", "send", { replay_count: count, prior_state: { compensated: undone } });
        return fail(REASONS.ENQUEUE_FAILED, undone ? undefined : "effect left received; call replay again to resume");
      }
      // Step 3: mark the record. The message is already enqueued; on failure replay again resumes.
      let marked = false;
      try { marked = await dlq.markReplayed(message_id, { replayed_by: audit_id, replayed_at: at, replay_message_id: new_message_id }); } catch { marked = false; }
      if (!marked) {
        await result(new_message_id, "failed", "mark_replayed", { replay_count: count });
        return fail(REASONS.REPLAY_INCOMPLETE, { new_message_id, step: "mark_replayed" });
      }
      await result(new_message_id, "enqueued", null, { replay_count: count });
      return { ok: true, audit_id, message_id, new_message_id, replay_of: root, replay_count: count };
    } catch (e) {
      return fail(REASONS.STORE_ERROR, cleanText(e && e.message || e, MAX_ERROR_CHARS));
    }
  }

  return Object.freeze({
    processBatch, intakeDeadLetters, replay,
    reconcile: (args = {}) => reconcile({ ledger, dlq, authorize, now, ...args }),
    policy: pol,
  });
}

/* ---------------- reconciliation ---------------- */

/* An inventory lister returns an array (complete) or { keys|rows, complete }.
 * Anything else, a throw, or complete !== true is an incomplete listing. */
async function readListing(fn, field) {
  let out;
  try { out = await fn(); } catch (e) { return { ok: false, detail: `${field} listing failed` }; }
  let items = out, complete = true;
  if (out && !Array.isArray(out) && typeof out === "object") { items = out[field]; complete = out.complete === true; }
  if (!Array.isArray(items)) return { ok: false, detail: `${field} listing is not a list` };
  if (!complete) return { ok: false, detail: `${field} listing is truncated or incomplete` };
  return { ok: true, items: [...items] };
}

/**
 * reconcile({ identity, authorize, inventory, ledger, dlq, now })
 *   inventory.objectExists(key), when given, is asked again before an object is called missing:
 *   a batch stored between the two listings has a row and no listed key.
 *   inventory: { listObjectKeys() -> string[] | { keys, complete }, listObjectRows() -> [{ digest, key, size }] | { rows, complete } }
 * The inventory is read first; if either listing failed or is incomplete nothing is
 * changed and the result is inventory_incomplete (a partial listing would make
 * every unlisted object look missing). Then: (c) stale leases -> retry;
 * (a) objects without manifest rows -> orphan findings (never deleted, no
 * provenance invented); (b) rows without objects -> finding, and pending work on
 * that digest is dead-lettered (artifact_missing) under the effect's current
 * message id as a new row. Idempotent.
 */
export async function reconcile({ identity, authorize, inventory, ledger, dlq, now = () => new Date().toISOString() } = {}) {
  const g = gateFor(identity, QUEUE_ACTIONS.RECONCILE, authorize);
  if (g) return g;
  if (!inventory || typeof inventory.listObjectKeys !== "function" || typeof inventory.listObjectRows !== "function" || !ledger || !dlq) {
    return fail(REASONS.STORE_ERROR, "reconcile requires inventory, ledger and dlq");
  }
  const t = Date.parse(now());
  if (!Number.isFinite(t)) return fail(REASONS.STORE_ERROR, "bad clock");
  const at = iso(t);
  const lk = await readListing(() => inventory.listObjectKeys(), "keys");
  if (!lk.ok) return fail(REASONS.INVENTORY_INCOMPLETE, lk.detail);
  const lr = await readListing(() => inventory.listObjectRows(), "rows");
  if (!lr.ok) return fail(REASONS.INVENTORY_INCOMPLETE, lr.detail);
  const keys = lk.items, rows = lr.items;
  if (!keys.every((k) => typeof k === "string") || !rows.every((r) => r && typeof r.digest === "string" && typeof r.key === "string")) {
    return fail(REASONS.INVENTORY_INCOMPLETE, "inventory entries are malformed");
  }
  const report = {
    ok: true, at,
    stale_leases: { found: 0, released: 0 },
    orphans: { found: 0, recorded: 0, items: [] },
    missing: { found: 0, recorded: 0, dead_lettered: 0, after_done: 0, deferred: 0, items: [] },
    foreign_keys: { found: 0, recorded: 0 },
  };
  try {
    // (c) leases that expired: the holder died; release for retry (attempt already counted).
    const released = await ledger.releaseExpired({ now: at });
    report.stale_leases.found = released.length;
    report.stale_leases.released = released.length;

    const keySet = new Set(keys);
    const rowDigests = new Set(rows.map((r) => r.digest));

    const foreign = [], orphans = [];
    for (const key of keys) {
      if (!RX_QKEY.test(key)) {
        report.foreign_keys.found++;
        foreign.push({ kind: "foreign_key", key, digest: null, at });
        continue;
      }
      const digest = "sha256:" + key.slice(key.lastIndexOf("/") + 1);
      if (rowDigests.has(digest)) continue;
      // (a) object without a manifest row: report only. Quarantine is immutable
      // (no delete) and provenance is never reconstructed here; the collector's
      // retry of the same upload completes the row.
      report.orphans.found++;
      report.orphans.items.push(digest);
      orphans.push({ kind: "orphan_object", key, digest, at });
    }
    // Together, not one by one: whoever can write to the bucket can make any number of these.
    report.foreign_keys.recorded = await ledger.recordFindings(foreign);
    report.orphans.recorded = await ledger.recordFindings(orphans);

    const effects = await ledger.listEffects();
    for (const row of rows) {
      if (keySet.has(row.key) || (await inventory.objectExists?.(row.key))) continue;
      // (b) manifest row without object.
      report.missing.found++;
      report.missing.items.push(row.digest);
      if (await ledger.recordFinding({ kind: "missing_object", key: row.key, digest: row.digest, at })) report.missing.recorded++;
      for (const e of effects.filter((x) => x.digest === row.digest)) {
        if (e.state === "dead") { await ensureEffectDeadRow(dlq, e, at); continue; }
        if (e.state === "done") {
          if (await ledger.recordFinding({ kind: "missing_after_done", key: e.effect_key, digest: row.digest, at })) report.missing.after_done++;
          continue;
        }
        if (e.state === "processing" && Date.parse(e.lease_until) > t) { report.missing.deferred++; continue; }
        const message = "quarantine object missing for a registered digest";
        // Ledger CAS first; the row goes under the effect's CURRENT message id (after a
        // replay that is the replay's id), as a new row: a replayed row is never touched.
        if (!(await ledger.markDead({ effect_key: e.effect_key, owner: null, reason: REASONS.ARTIFACT_MISSING, error_class: "ArtifactMissing", error_message: message, at, now: at }))) continue;
        report.missing.dead_lettered++;
        await ensureEffectDeadRow(dlq, { ...e, state: "dead", dead_reason: REASONS.ARTIFACT_MISSING, last_error_class: "ArtifactMissing", last_error: message }, at);
      }
    }
    return report;
  } catch (e) {
    return fail(REASONS.STORE_ERROR, cleanText(e && e.message || e, MAX_ERROR_CHARS));
  }
}

/* ---------------- adapters ---------------- */

/* In-memory idempotency ledger. Every method body runs without an await between
 * its read and its write, so each call is an atomic compare-and-set here. The D1
 * implementation (INT-019, #1087) maps each to one conditional statement, e.g.
 *   claim:    INSERT ... ON CONFLICT(effect_key) DO UPDATE SET state='processing', attempts=attempts+1, owner=?, lease_until=?
 *             WHERE (state IN ('received','retry') OR (state='processing' AND lease_until <= ?))
 *               AND NOT EXISTS (SELECT 1 FROM intel_queue_replays WHERE effect_key=? AND parent=?) RETURNING *
 *   complete: UPDATE intel_queue_effects SET state='done', result=?, owner=NULL WHERE effect_key=? AND state='processing' AND owner=?
 *   revive:   UPDATE intel_queue_effects SET state='received', attempts=0, replays=?, message_id=?, body=?
 *             WHERE effect_key=? AND state='dead' AND replays=?-1 (plus INSERT into intel_queue_replays in the same batch)
 * Proposed tables (no migration here):
 *   intel_queue_messages(message_id PK, effect_key, first_seen_at, last_seen_at, deliveries)
 *   intel_queue_effects(effect_key PK, kind, digest, provenance_id, state, attempts, owner, lease_until, message_id, body,
 *                       result, last_error_class, last_error, dead_reason, replays, first_seen_at, updated_at, done_at)
 *   intel_queue_replays(effect_key, message_id, count, parent, root, audit_id, at; PK(effect_key, count))
 *   intel_queue_attempts(effect_key, message_id, owner, outcome, error_class, error_message, at) append-only
 *   intel_queue_findings(kind, key, digest, first_seen_at, PRIMARY KEY(kind, key)) */
export function memoryLedger() {
  const effects = new Map();
  const messages = new Map();
  const findings = new Map();
  const attempts = [];
  const expired = (e, nowIso) => e.state === "processing" && Date.parse(e.lease_until) <= Date.parse(nowIso);
  let failing = false;
  const guard = () => { if (failing) throw new Error("ledger unavailable"); };
  const isParent = (e, message_id) => e.replay_log.some((x) => x.parent === message_id);
  function newEffect(effect_key, at) {
    const p = parseEffectKey(effect_key) || { kind: null, digest: null, provenance_id: null };
    return {
      effect_key, kind: p.kind, digest: p.digest, provenance_id: p.provenance_id, state: "received", attempts: 0, owner: null, lease_until: null,
      message_id: null, body: null, result: null, last_error_class: null, last_error: null, dead_reason: null,
      replays: 0, replay_log: [], first_seen_at: at, updated_at: at, done_at: null,
    };
  }
  return {
    async indexMessage({ message_id, effect_key, at }) {
      guard();
      const e = messages.get(message_id);
      if (!e) { messages.set(message_id, { message_id, effect_key, first_seen_at: at, last_seen_at: at, deliveries: 1 }); return { ok: true, created: true }; }
      if (e.effect_key !== effect_key) return { ok: false, effect_key: e.effect_key };
      e.last_seen_at = at; e.deliveries++;
      return { ok: true, created: false };
    },
    async getMessage(message_id) { guard(); return clone(messages.get(message_id)); },
    async getEffect(effect_key) { guard(); return clone(effects.get(effect_key)); },
    /* A message whose DLQ record was replayed (a replay parent) can no longer claim:
     * the replay message carries the effect. */
    async claim({ effect_key, message_id, owner, now, lease_until, body }) {
      guard();
      const e = effects.get(effect_key);
      if (!e) {
        const n = Object.assign(newEffect(effect_key, now), { state: "processing", attempts: 1, owner, lease_until, message_id, body: clone(body) });
        effects.set(effect_key, n);
        return { ok: true, entry: clone(n), prior_state: null };
      }
      if (isParent(e, message_id)) return { ok: false, entry: clone(e), superseded: true };
      if (!(CLAIMABLE_STATES.includes(e.state) || expired(e, now))) return { ok: false, entry: clone(e) };
      const prior_state = e.state;
      Object.assign(e, { state: "processing", attempts: e.attempts + 1, owner, lease_until, message_id, body: clone(body), updated_at: now });
      return { ok: true, entry: clone(e), prior_state };
    },
    async complete({ effect_key, owner, result, at }) {
      guard();
      const e = effects.get(effect_key);
      if (!e || e.state !== "processing" || e.owner !== owner) return false;
      Object.assign(e, { state: "done", result: clone(result), owner: null, lease_until: null, updated_at: at, done_at: at });
      return true;
    },
    async release({ effect_key, owner, error_class, error_message, at }) {
      guard();
      const e = effects.get(effect_key);
      if (!e || e.state !== "processing" || e.owner !== owner) return false;
      Object.assign(e, { state: "retry", owner: null, lease_until: null, last_error_class: error_class, last_error: error_message, updated_at: at });
      return true;
    },
    async markDead({ effect_key, owner, reason, error_class = null, error_message = null, at, now }) {
      guard();
      const e = effects.get(effect_key);
      if (!e) return false;
      if (owner !== null && owner !== undefined) {
        if (e.state !== "processing" || e.owner !== owner) return false;
      } else if (!(CLAIMABLE_STATES.includes(e.state) || expired(e, now || at))) {
        return false;
      }
      Object.assign(e, { state: "dead", owner: null, lease_until: null, dead_reason: reason, last_error_class: error_class, last_error: error_message, updated_at: at });
      return true;
    },
    /* CAS: (expect "dead": state dead) or (expect "absent": no row), and replays ===
     * replay_count - 1. Sets received under the replay's message id and records the
     * replay (message_id, count, parent, root, audit_id). */
    async revive({ effect_key, expect, replay_count, message_id, body, parent, root, audit_id = null, at }) {
      guard();
      let e = effects.get(effect_key);
      if (expect === "absent") {
        if (e) return false;
        e = newEffect(effect_key, at);
      } else if (!e || e.state !== "dead") {
        return false;
      }
      if (!Number.isInteger(replay_count) || e.replays !== replay_count - 1 || replay_count > MAX_REPLAYS) return false;
      const prior = clone({ ...e, replay_log: undefined });
      Object.assign(e, {
        state: "received", attempts: 0, owner: null, lease_until: null, dead_reason: null, message_id, body: clone(body), replays: replay_count, updated_at: at,
      });
      e.replay_log.push({ message_id, count: replay_count, parent, root, audit_id, at, prior: expect === "absent" ? null : prior });
      effects.set(effect_key, e);
      return true;
    },
    /* Compensation for a replay whose send failed. CAS: still received under that
     * replay's message id and never claimed. Restores the dead row (or removes a row
     * the replay created) and forgets the replay. */
    async unrevive({ effect_key, message_id, at }) {
      guard();
      const e = effects.get(effect_key);
      if (!e || e.state !== "received" || e.message_id !== message_id || e.attempts !== 0) return false;
      const last = e.replay_log.at(-1);
      if (!last || last.message_id !== message_id) return false;
      if (last.prior === null) { effects.delete(effect_key); return true; }
      e.replay_log.pop();
      const { replay_log: _ignored, ...prior } = last.prior;
      Object.assign(e, { ...prior, updated_at: at });
      return true;
    },
    async releaseExpired({ now }) {
      guard();
      const out = [];
      for (const e of effects.values()) {
        if (!expired(e, now)) continue;
        Object.assign(e, { state: "retry", owner: null, lease_until: null, last_error_class: "LeaseExpired", last_error: "processing lease expired before completion", updated_at: now });
        out.push(e.effect_key);
      }
      return out;
    },
    async listEffects() { guard(); return [...effects.values()].map(clone); },
    async logAttempt(rec) { guard(); attempts.push(clone(rec)); return true; },
    async listAttempts() { guard(); return attempts.map(clone); },
    async recordFinding({ kind, key, digest, at }) {
      guard();
      const id = kind + "|" + key;
      if (findings.has(id)) return false;
      findings.set(id, { kind, key, digest, first_seen_at: at });
      return true;
    },
    async recordFindings(list) { let n = 0; for (const f of list) if (await this.recordFinding(f)) n++; return n; },
    async listFindings() { guard(); return [...findings.values()].map(clone); },
    snapshot() { return { effects: [...effects.values()].map(clone).sort((a, b) => a.effect_key.localeCompare(b.effect_key)), messages: [...messages.values()].map(clone), findings: [...findings.values()].map(clone) }; },
    setFailing(v = true) { failing = v; },
  };
}

/* In-memory dead-letter store. D1 (INT-019): intel_queue_dlq(dlq_id PK, ...DLQ_FIELDS).
 *   insert(rec): create-only; false if the dlq_id exists.
 *   put(rec):    upsert keeping first_seen_at; refuses (false) to change a replayed
 *                row or to downgrade a dead row to superseded.
 *   markReplayed: CAS dead -> replayed. */
export function memoryDlq() {
  const rows = new Map();
  let failing = false;
  const guard = () => { if (failing) throw new Error("dlq unavailable"); };
  return {
    async insert(rec) {
      guard();
      if (rows.has(rec.dlq_id)) return false;
      rows.set(rec.dlq_id, clone(rec));
      return true;
    },
    async put(rec) {
      guard();
      const prev = rows.get(rec.dlq_id);
      if (!prev) { rows.set(rec.dlq_id, clone(rec)); return true; }
      if (prev.state === "replayed") return false;
      if (prev.state === "dead" && rec.state !== "dead") return false;
      rows.set(rec.dlq_id, { ...clone(rec), first_seen_at: prev.first_seen_at });
      return true;
    },
    async get(dlq_id) { guard(); return clone(rows.get(dlq_id)); },
    async markReplayed(dlq_id, { replayed_by, replayed_at, replay_message_id }) {
      guard();
      const r = rows.get(dlq_id);
      if (!r || r.state !== "dead") return false;
      Object.assign(r, { state: "replayed", replayed_by, replayed_at, replay_message_id });
      return true;
    },
    list() { return [...rows.values()].map(clone); },
    setFailing(v = true) { failing = v; },
  };
}

/* Append-only audit adapter. append() returns the new audit id. */
export function memoryAudit() {
  const rows = [];
  let failNext = 0;
  return {
    async append(rec) {
      if (failNext > 0) { failNext--; throw new Error("audit store unavailable"); }
      const audit_id = "aud_" + String(rows.length + 1).padStart(8, "0");
      rows.push(Object.freeze({ audit_id, ...clone(rec) }));
      return audit_id;
    },
    entries() { return rows.map((r) => ({ ...r })); },
    failNext(n = 1) { failNext = n; },
  };
}

/* Inventory over the quarantine memory adapters (memoryObjects/memoryManifest). */
export function memoryInventory(objects, manifest) {
  return {
    async listObjectKeys() { return objects.keys(); },
    async listObjectRows() { return manifest.objectRows(); },
  };
}

/* Inventory over an R2 bucket binding (paginated list on the quarantine prefix)
 * and a row lister supplied by the D1 manifest (INT-019). */
export function r2Inventory(bucket, listObjectRows, prefix = "quarantine/", maxPages = 10000) {
  return {
    /* { keys, complete }: complete is false when a page has no objects list, the
     * cursor is missing, or the page cap is hit; reconcile then changes nothing. */
    async listObjectKeys() {
      const keys = [];
      let cursor;
      for (let i = 0; i < maxPages; i++) {
        const page = await bucket.list({ prefix, cursor });
        if (!page || !Array.isArray(page.objects)) return { keys, complete: false };
        for (const o of page.objects) keys.push(o && o.key);
        if (!page.truncated) return { keys, complete: true };
        if (typeof page.cursor !== "string" || !page.cursor) return { keys, complete: false };
        cursor = page.cursor;
      }
      return { keys, complete: false };
    },
    listObjectRows,
  };
}

/* In-memory emulation of a Cloudflare queue: at-least-once, batched, delayed
 * retry, platform max_retries and dead-letter queue. The clock is the caller's
 * now(). A message neither acked nor retried is acked when processBatch returns
 * (platform behaviour); a throw from processBatch retries every unsettled message. */
export function memoryQueue({ now, batchSize = 10, maxRetries = 20 } = {}) {
  if (typeof now !== "function") throw new TypeError("memoryQueue requires now()");
  let seq = 0;
  const pending = [];
  const deadLetters = [];
  const acked = [];
  const copy = (b) => (typeof b === "string" || b === null || typeof b !== "object" ? b : structuredClone(b));
  const nowMs = () => Date.parse(now());
  function send(body, opts = {}) {
    const d = opts && Number.isInteger(opts.delaySeconds) ? opts.delaySeconds : 0;
    pending.push({ id: "q" + String(++seq).padStart(6, "0"), body: copy(body), attempts: 1, visible_at: nowMs() + d * 1000 });
  }
  function redeliver(id) {
    const src = [...pending, ...acked].find((m) => m.id === id);
    if (!src) return false;
    pending.push({ id: src.id, body: copy(src.body), attempts: 1, visible_at: nowMs() });
    return true;
  }
  function take() {
    const t = nowMs();
    pending.sort((a, b) => a.visible_at - b.visible_at);
    const ready = pending.filter((m) => m.visible_at <= t).slice(0, batchSize);
    for (const m of ready) pending.splice(pending.indexOf(m), 1);
    return ready;
  }
  function wrap(m) {
    const st = { acked: false, retry: null };
    return {
      st, src: m,
      msg: Object.freeze({
        id: m.id, timestamp: new Date(nowMs()), body: copy(m.body), attempts: m.attempts,
        ack() { if (st.retry === null) st.acked = true; },
        retry(o = {}) { if (!st.acked) st.retry = o && Number.isInteger(o.delaySeconds) ? o.delaySeconds : 0; },
      }),
    };
  }
  function settle(w, threw) {
    if (w.st.acked || (!threw && w.st.retry === null)) { acked.push(w.src); return; }
    const delay = w.st.retry === null ? 0 : w.st.retry;
    const next = { ...w.src, attempts: w.src.attempts + 1, visible_at: nowMs() + delay * 1000 };
    if (w.src.attempts > maxRetries) deadLetters.push(next); else pending.push(next);
  }
  async function deliver(consumer, messages = take()) {
    if (!messages.length) return null;
    const ws = messages.map(wrap);
    let res = null, threw = false;
    try { res = await consumer.processBatch({ queue: "intel-ingest", messages: ws.map((w) => w.msg) }); } catch { threw = true; }
    for (const w of ws) settle(w, threw);
    return res;
  }
  return {
    send, async sendBatch(items) { for (const it of items) send(it.body, it); },
    redeliver, take, deliver,
    /* Runs batches until nothing is pending, advancing the caller's clock with tick(ms). */
    async drain(consumer, tick, maxRounds = 200) {
      const out = [];
      for (let i = 0; i < maxRounds && pending.length; i++) {
        const t = nowMs();
        const soonest = Math.min(...pending.map((m) => m.visible_at));
        if (soonest > t) tick(soonest - t);
        const r = await deliver(consumer);
        if (r) out.push(r);
      }
      return out;
    },
    pendingCount: () => pending.length,
    pending: () => pending.map((m) => ({ ...m })),
    deadLetters: () => deadLetters.map((m) => ({ ...m })),
    acked: () => acked.map((m) => ({ ...m })),
  };
}
