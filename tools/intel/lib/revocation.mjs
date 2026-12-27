/* Knowledge revocation and rollback propagation (INT-029, DeFiScoring/website#1097).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 * Contract: tools/intel/contracts/revocation-notice.v1.json.
 *
 * Publisher side (identity "release", grant revocation.publish):
 *   buildNotice(...)          the next cumulative notice, from the previous one
 *   signNotice(...)           the signed envelope (intel.revocation-notice.v1)
 *   dependentClosure(...)     records whose depends_on reaches a revoked record
 *   admissionPlan(...)        candidate ids for INT-025 (#1093) to move to "revoked"
 *
 * Client side (identity "sync", grant revocation.read), wired into the INT-028
 * client through revocationHooks(...):
 *   - The notice is fetched, verified and applied BEFORE any manifest. If it
 *     cannot be fetched or verified, no new release is activated that run.
 *   - Notices are cumulative and monotonic: a lower sequence, the same sequence
 *     with other bytes, a notice that drops an earlier entry, lowers
 *     min_generation or names another channel is refused.
 *   - Revoked records, by digest or by record id, and every record whose
 *     depends_on reaches one (transitively, inside the generation), are removed
 *     from retrieval.
 *   - A revoked generation, or one below min_generation, is never activated,
 *     never kept as a rollback target, and its directory is pruned.
 *   - If the active generation is revoked, the client rolls back to the
 *     notice's rollback_to when that generation is retained locally, verifies
 *     and is not itself revoked; otherwise it fails closed (no retrieval).
 *   - Staleness: once the applied notice passes its expires_at, retrieval fails
 *     closed ("stale") until a fresh notice is applied. A client that has never
 *     applied a notice serves nothing.
 *   - The applied notice is kept as its signed envelope and re-verified on
 *     every retrieval; state.json holds only its digest. When state.json has
 *     lost it (operator recovery, a local edit), the highest-sequence notice
 *     still stored and verifying is the floor, so an older notice cannot be
 *     replayed to un-revoke. Deleting the whole client directory resets the
 *     floor; a fresh device is protected from the first notice it applies.
 *   - A notice whose signing key has since been revoked or has ended serves
 *     nothing, but its entries and sequence stay the floor for the next one,
 *     which a usable key must have signed.
 *   - Suppression bound: a channel that keeps serving the last applied
 *     notice can delay a newer revocation by at most that notice's validity
 *     (max_notice_validity_s, default 2 days). Binding each manifest to a
 *     minimum notice sequence is proposed to INT-027.
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { verifyEnvelope, signEnvelope, sha256Hex, canonicalJson, REASONS as ENVELOPE_REASONS } from "./signed-envelope.mjs";

export const REVOCATION_CONTRACT_VERSION = 1;
export const NOTICE_SCHEMA = "intel.revocation-notice";
export const NOTICE_VERSION = 1;
export const NOTICE_PAYLOAD_TYPE = "intel.revocation-notice.v1";
export const NOTICE_PATH = "revocations/latest";
export const NOTICE_FIELDS = Object.freeze(["channel", "expires_at", "issued_at", "min_generation", "previous_notice_sha256", "revoked_generations", "revoked_records", "rollback_to", "schema", "sequence", "version"]);
export const GENERATION_ENTRY_FIELDS = Object.freeze(["generation", "reason_code"]);
export const RECORD_ENTRY_FIELDS = Object.freeze(["digest", "reason_code", "record_id"]);
export const REASON_CODES = Object.freeze(["poisoned", "secret-leak", "rights-withdrawn", "incorrect", "superseded", "compromised-key", "other"]);

export const POLICY_DEFAULTS = Object.freeze({ max_notice_bytes: 1024 * 1024, max_notice_validity_s: 2 * 86400, max_entries: 10000, clock_skew_s: 300 });
export const POLICY_CAPS = Object.freeze({ max_notice_bytes: 4 * 1024 * 1024, max_notice_validity_s: 30 * 86400, max_entries: 100000, clock_skew_s: 900 });

export const REASONS = Object.freeze({
  NOTICE_MALFORMED: "notice-malformed",
  NOTICE_WRONG_CHANNEL: "notice-wrong-channel",
  NOTICE_EXPIRED: "notice-expired",
  NOTICE_NOT_YET_VALID: "notice-not-yet-valid",
  NOTICE_VALIDITY_TOO_LONG: "notice-validity-too-long",
  NOTICE_OVER_LIMITS: "notice-over-limits",
  NOTICE_ROLLBACK: "notice-rollback",
  NOTICE_EQUIVOCATION: "notice-equivocation",
  NOTICE_DROPS_ENTRY: "notice-drops-entry",
  NOTICE_MIN_LOWERED: "notice-min-generation-lowered",
  NOTICE_CHAIN: "notice-chain-mismatch",
  NOTICE_MISSING: "notice-missing",
  NOTICE_OLDER_THAN_RELEASE: "notice-older-than-release",
  REVOKED: "revoked",
  STALE: "stale",
  TAMPERED: "local-tampered",
});

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const posInt = (n) => Number.isSafeInteger(n) && n >= 1;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const isoS = (s) => (typeof s === "string" && ISO_RE.test(s) && Number.isFinite(Date.parse(s)) ? Math.floor(Date.parse(s) / 1000) : NaN);
const HEX_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const RECORD_ID_RE = /^[a-z][a-z0-9_.:-]{2,127}$/;
const CHANNEL_RE = /^[a-z][a-z0-9-]{1,63}$/;
const enc = new TextEncoder();
function keysExactly(o, fields) {
  const k = Object.keys(o).sort();
  return k.length === fields.length && k.every((x, i) => x === fields[i]);
}
const recKey = (e) => `${e.record_id}\u0000${e.digest ?? "*"}`;

export function resolvePolicy(p = {}) {
  if (!isObj(p)) throw new TypeError("policy must be an object");
  const out = { ...POLICY_DEFAULTS };
  for (const [k, v] of Object.entries(p)) {
    if (!(k in POLICY_DEFAULTS)) throw new TypeError(`unknown policy field ${k}`);
    if (!Number.isSafeInteger(v) || v < 1 || v > POLICY_CAPS[k]) throw new RangeError(`policy ${k} must be an integer in 1..${POLICY_CAPS[k]}`);
    out[k] = v;
  }
  return Object.freeze(out);
}

/** Shape and time checks of one verified notice payload. */
export function validateNotice(n, { channel, nowS, policy = POLICY_DEFAULTS }) {
  const bad = (detail, reason = REASONS.NOTICE_MALFORMED) => ({ ok: false, reason, detail });
  if (!isObj(n) || !keysExactly(n, NOTICE_FIELDS)) return bad("fields");
  if (n.schema !== NOTICE_SCHEMA || n.version !== NOTICE_VERSION) return bad("schema");
  if (typeof n.channel !== "string" || !CHANNEL_RE.test(n.channel)) return bad("channel");
  if (n.channel !== channel) return bad("channel", REASONS.NOTICE_WRONG_CHANNEL);
  if (!posInt(n.sequence)) return bad("sequence");
  if (!posInt(n.min_generation)) return bad("min_generation");
  if (n.previous_notice_sha256 !== null && !(typeof n.previous_notice_sha256 === "string" && HEX_RE.test(n.previous_notice_sha256))) return bad("previous_notice_sha256");
  if ((n.sequence === 1) !== (n.previous_notice_sha256 === null)) return bad("previous_notice_sha256");
  const i = isoS(n.issued_at), e = isoS(n.expires_at);
  if (!Number.isFinite(i) || !Number.isFinite(e) || e <= i) return bad("dates");
  if (e - i > policy.max_notice_validity_s) return bad("validity", REASONS.NOTICE_VALIDITY_TOO_LONG);
  if (i > nowS + policy.clock_skew_s) return bad("issued_at", REASONS.NOTICE_NOT_YET_VALID);
  if (nowS >= e) return bad("expires_at", REASONS.NOTICE_EXPIRED);
  if (!Array.isArray(n.revoked_generations) || !Array.isArray(n.revoked_records)) return bad("lists");
  if (n.revoked_generations.length + n.revoked_records.length > policy.max_entries) return bad("entries", REASONS.NOTICE_OVER_LIMITS);
  let prevG = 0;
  for (const g of n.revoked_generations) {
    if (!isObj(g) || !keysExactly(g, GENERATION_ENTRY_FIELDS) || !posInt(g.generation) || !REASON_CODES.includes(g.reason_code)) return bad("generation-entry");
    if (g.generation <= prevG) return bad("generations-not-sorted-unique");
    prevG = g.generation;
  }
  let prevR = "";
  for (const r of n.revoked_records) {
    if (!isObj(r) || !keysExactly(r, RECORD_ENTRY_FIELDS) || typeof r.record_id !== "string" || !RECORD_ID_RE.test(r.record_id) || !REASON_CODES.includes(r.reason_code)) return bad("record-entry");
    if (r.digest !== null && !(typeof r.digest === "string" && DIGEST_RE.test(r.digest))) return bad("record-digest");
    const k = recKey(r);
    if (k <= prevR) return bad("records-not-sorted-unique");
    prevR = k;
  }
  if (n.rollback_to !== null) {
    if (!isObj(n.rollback_to) || !keysExactly(n.rollback_to, ["generation", "manifest_sha256"]) || !posInt(n.rollback_to.generation) || !HEX_RE.test(n.rollback_to.manifest_sha256)) return bad("rollback_to");
    if (n.rollback_to.generation < n.min_generation || n.revoked_generations.some((g) => g.generation === n.rollback_to.generation)) return bad("rollback_to-revoked");
  }
  return { ok: true };
}

/** Is `next` an acceptable successor of the applied notice `prev`? */
export function checkSuccession(prev, prevSha, next, nextSha) {
  // Notices are cumulative: with nothing applied yet, the latest valid notice is accepted as is.
  if (!prev) return { ok: true };
  if (next.sequence < prev.sequence) return { ok: false, reason: REASONS.NOTICE_ROLLBACK };
  if (next.sequence === prev.sequence) return nextSha === prevSha ? { ok: true, same: true } : { ok: false, reason: REASONS.NOTICE_EQUIVOCATION };
  if (next.sequence === prev.sequence + 1 && next.previous_notice_sha256 !== prevSha) return { ok: false, reason: REASONS.NOTICE_CHAIN };
  if (next.min_generation < prev.min_generation) return { ok: false, reason: REASONS.NOTICE_MIN_LOWERED };
  const gens = new Set(next.revoked_generations.map((g) => g.generation));
  if (prev.revoked_generations.some((g) => !gens.has(g.generation))) return { ok: false, reason: REASONS.NOTICE_DROPS_ENTRY };
  const recs = new Set(next.revoked_records.map(recKey));
  if (prev.revoked_records.some((r) => !recs.has(recKey(r)))) return { ok: false, reason: REASONS.NOTICE_DROPS_ENTRY };
  return { ok: true };
}

/** A view of one verified notice used by the filters. */
export function noticeView(n, sha) {
  return Object.freeze({
    sequence: n.sequence,
    notice_sha256: sha,
    expires_at: n.expires_at,
    min_generation: n.min_generation,
    generations: new Set(n.revoked_generations.map((g) => g.generation)),
    digests: new Set(n.revoked_records.filter((r) => r.digest !== null).map((r) => r.digest)),
    ids: new Set(n.revoked_records.filter((r) => r.digest === null).map((r) => r.record_id)),
    rollback_to: n.rollback_to,
  });
}

export function generationRevoked(view, generation) {
  return generation < view.min_generation || view.generations.has(generation);
}

/**
 * Records ({ record, digest }) minus the revoked ones and every record whose
 * depends_on reaches a revoked or missing record (fixed point, so cycles and
 * long chains terminate).
 */
export function filterRecords(records, view) {
  if (!view) return [];
  const byId = new Map(records.map((x) => [x.record.record_id, x]));
  const dead = new Set();
  for (const x of records) if (view.digests.has(x.digest) || view.ids.has(x.record.record_id)) dead.add(x.record.record_id);
  for (let changed = true; changed;) {
    changed = false;
    for (const x of records) {
      const id = x.record.record_id;
      if (dead.has(id)) continue;
      if (x.record.depends_on.some((d) => dead.has(d) || (view.ids.has(d)) || !byId.has(d))) { dead.add(id); changed = true; }
    }
  }
  return records.filter((x) => !dead.has(x.record.record_id));
}

/** Publisher: ids of records whose depends_on reaches one of `revokedIds` (transitively). */
export function dependentClosure(records, revokedIds) {
  const dead = new Set(revokedIds);
  for (let changed = true; changed;) {
    changed = false;
    for (const r of records) if (!dead.has(r.record_id) && r.depends_on.some((d) => dead.has(d))) { dead.add(r.record_id); changed = true; }
  }
  return [...dead].filter((id) => !revokedIds.includes(id)).sort();
}

/** Publisher: the INT-025 candidates to move to "revoked" (closure included). */
export function admissionPlan(records, revokedIds) {
  const ids = new Set([...revokedIds, ...dependentClosure(records, revokedIds)]);
  return records.filter((r) => ids.has(r.record_id)).map((r) => ({ record_id: r.record_id, candidate_id: r.provenance.candidate_id, decision_id: r.provenance.decision_id, dependent: !revokedIds.includes(r.record_id) })).sort((a, b) => (a.record_id < b.record_id ? -1 : 1));
}

/**
 * Publisher: the next cumulative notice. Every entry of `previous` is kept;
 * dependents of newly revoked records are added with reason "incorrect"
 * unless listed. Pure: same inputs, same bytes.
 */
export function buildNotice({ previous = null, previousSha = null, channel, issuedAt, ttlS, addGenerations = [], addRecords = [], records = [], minGeneration, rollbackTo = null }) {
  const gens = new Map((previous?.revoked_generations || []).map((g) => [g.generation, g]));
  for (const g of addGenerations) if (!gens.has(g.generation)) gens.set(g.generation, { generation: g.generation, reason_code: g.reason_code });
  const recs = new Map((previous?.revoked_records || []).map((r) => [recKey(r), r]));
  for (const r of addRecords) { const e = { record_id: r.record_id, digest: r.digest ?? null, reason_code: r.reason_code }; if (!recs.has(recKey(e))) recs.set(recKey(e), e); }
  const newIds = addRecords.map((r) => r.record_id);
  for (const id of dependentClosure(records, newIds)) {
    const e = { record_id: id, digest: null, reason_code: "incorrect" };
    if (!recs.has(recKey(e))) recs.set(recKey(e), e);
  }
  const issued = typeof issuedAt === "string" ? issuedAt : new Date(issuedAt).toISOString().replace(/\.\d{3}Z$/, "Z");
  const expires = new Date(Date.parse(issued) + ttlS * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  return {
    schema: NOTICE_SCHEMA, version: NOTICE_VERSION, channel,
    sequence: previous ? previous.sequence + 1 : 1,
    previous_notice_sha256: previous ? previousSha : null,
    issued_at: issued, expires_at: expires,
    min_generation: Math.max(previous?.min_generation || 1, minGeneration || 1),
    revoked_generations: [...gens.values()].sort((a, b) => a.generation - b.generation),
    revoked_records: [...recs.values()].sort((a, b) => (recKey(a) < recKey(b) ? -1 : 1)),
    rollback_to: rollbackTo,
  };
}

export async function noticeSha(notice) { return sha256Hex(enc.encode(canonicalJson(notice))); }

/** Publisher: sign with the release identity's key (supplied by the caller; never stored here). */
export function signNotice(notice, { privateKey, keyId }) {
  return signEnvelope({ payloadType: NOTICE_PAYLOAD_TYPE, payload: notice, privateKey, keyId });
}

// ---------------------------------------------------------------- client hooks

function writeNoticeFile(dir, sha, bytes) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `notice-${sha}.json`);
  const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

/**
 * Hooks for createSyncClient({ revocation }). keyring and channel must be the
 * ones given to the client. policy: see POLICY_DEFAULTS.
 */
export function revocationHooks({ keyring, channel, root, policy }) {
  const pol = resolvePolicy(policy || {});
  const noticeDir = path.join(root, "revocations");

  /** asFloor: only to compare the next notice with, so an expired notice and one whose key has ended both count. */
  async function loadApplied(s, nowS, { allowExpired = false, asFloor = false } = {}) {
    if (!s.revocation) return { ok: false, reason: REASONS.STALE };
    const sha = s.revocation.notice_sha256;
    let bytes;
    try { bytes = new Uint8Array(fs.readFileSync(path.join(noticeDir, `notice-${sha}.json`))); } catch { return { ok: false, reason: REASONS.TAMPERED }; }
    const v = await verifyEnvelope(bytes, { keyring, expectType: NOTICE_PAYLOAD_TYPE, nowS, maxBytes: pol.max_notice_bytes, anyKeyState: asFloor });
    if (!v.ok) return { ok: false, reason: [ENVELOPE_REASONS.BAD_SIGNATURE, ENVELOPE_REASONS.MALFORMED, ENVELOPE_REASONS.NON_CANONICAL].includes(v.reason) ? REASONS.TAMPERED : v.reason };
    if (v.payload_sha256 !== sha) return { ok: false, reason: REASONS.TAMPERED };
    const nv = validateNotice(v.payload, { channel, nowS, policy: pol });
    if (!nv.ok) {
      if (nv.reason === REASONS.NOTICE_EXPIRED) return allowExpired || asFloor ? { ok: true, notice: v.payload, sha, expired: true } : { ok: false, reason: REASONS.STALE };
      if (nv.reason !== REASONS.NOTICE_NOT_YET_VALID) return { ok: false, reason: REASONS.TAMPERED };
    }
    return { ok: true, notice: v.payload, sha };
  }

  /**
   * The highest-sequence notice stored locally whose signature verifies, as a floor: expired or with an ended key too.
   * { ok: false, reason } when the keyring cannot check one of them: it may be the newest, so nothing older may pass for it.
   */
  async function bestStored(nowS) {
    let best = null;
    let names = [];
    try { names = fs.readdirSync(noticeDir).filter((n) => /^notice-[0-9a-f]{64}\.json$/.test(n)); } catch { return null; }
    for (const n of names) {
      const sha = n.slice(7, 71);
      const a = await loadApplied({ revocation: { notice_sha256: sha, failed_closed: false } }, nowS, { asFloor: true });
      if (!a.ok && a.reason.startsWith("key-")) return a;
      if (a.ok && (!best || a.notice.sequence > best.notice.sequence)) best = a;
    }
    return best;
  }

  return Object.freeze({
    /** For recoverState(): the revocation state rebuilt from stored notices, or null. */
    async recover(nowS) {
      const b = await bestStored(nowS);
      return b?.ok ? { notice_sha256: b.sha, failed_closed: true } : null;
    },

    validState(r) {
      return r === null || (isObj(r) && keysExactly(r, ["failed_closed", "notice_sha256"]) && typeof r.failed_closed === "boolean" && HEX_RE.test(r.notice_sha256));
    },

    async check(s, nowS) {
      const a = await loadApplied(s, nowS);
      if (!a.ok) return a;
      if (s.revocation.failed_closed) return { ok: false, reason: REASONS.REVOKED };
      return { ok: true, view: noticeView(a.notice, a.sha) };
    },

    activeAllowed(active, view) {
      return !!view && !generationRevoked(view, active.generation);
    },

    filter(records, view) { return filterRecords(records, view); },

    async admitManifest(m, sha, s, nowS) {
      const a = await loadApplied(s, nowS);
      if (!a.ok) return { ok: false, reason: a.reason };
      // Current revocations override old snapshots: a release is activated only under a notice issued
      // no earlier than the release itself, so a channel that withholds a newer notice cannot also
      // deliver newer releases. The publisher issues (or re-issues) a notice with every release.
      if (isoS(m.created_at) > isoS(a.notice.issued_at) + pol.clock_skew_s) return { ok: false, reason: REASONS.NOTICE_OLDER_THAN_RELEASE };
      const view = noticeView(a.notice, a.sha);
      if (generationRevoked(view, m.generation)) return { ok: false, reason: REASONS.REVOKED };
      if (m.objects.some((o) => view.digests.has(o.digest) || view.ids.has(o.record_id))) return { ok: false, reason: REASONS.REVOKED };
      return { ok: true };
    },

    pruneNotices(dirs, s) {
      try {
        for (const n of fs.readdirSync(noticeDir)) {
          if (!s.revocation || n !== `notice-${s.revocation.notice_sha256}.json`) fs.rmSync(path.join(noticeDir, n), { force: true });
        }
      } catch { /* no directory yet */ }
    },

    /**
     * Fetch, verify and apply the latest notice. Returns { ok, state?, reason?, outcome? }.
     * A returned state is saved by the client (atomic) before anything else runs.
     */
    async fetchAndApply({ state: s, transport, nowS, step, openGeneration }) {
      const r = await transport.get(NOTICE_PATH, { maxBytes: pol.max_notice_bytes });
      if (!r.ok) {
        const offline = r.reason === "transport-unavailable";
        return { ok: false, outcome: offline ? "offline" : "refused", reason: r.reason === "not-found" ? REASONS.NOTICE_MISSING : r.reason };
      }
      const v = await verifyEnvelope(r.bytes, { keyring, expectType: NOTICE_PAYLOAD_TYPE, nowS, maxBytes: pol.max_notice_bytes });
      if (!v.ok) return { ok: false, reason: v.reason };
      const n = v.payload;
      const nv = validateNotice(n, { channel, nowS, policy: pol });
      if (!nv.ok) return { ok: false, reason: nv.reason, detail: nv.detail };
      let prev = null;
      if (s.revocation) {
        const a = await loadApplied(s, nowS, { asFloor: true });
        if (!a.ok) return { ok: false, reason: a.reason };
        prev = a;
      } else {
        // state.json lost the applied notice: the stored notices are the floor.
        prev = await bestStored(nowS);
        if (prev && !prev.ok) return { ok: false, reason: prev.reason };
      }
      const succ = checkSuccession(prev?.notice, prev?.sha, n, v.payload_sha256);
      if (!succ.ok) return { ok: false, reason: succ.reason };
      // Stored is not applied: a client killed before state.json was written has the file but no
      // record of it. Without one the same notice is applied again, against the active release too.
      if (succ.same && s.revocation) {
        // The same notice signed again by another key: keep the envelope that verifies now.
        if (!(await loadApplied(s, nowS, { allowExpired: true })).ok) writeNoticeFile(noticeDir, v.payload_sha256, r.bytes);
        return { ok: true };
      }

      step("apply-revocation");
      writeNoticeFile(noticeDir, v.payload_sha256, r.bytes);
      const view = noticeView(n, v.payload_sha256);
      const retained = s.retained.filter((g) => !generationRevoked(view, g.generation));
      let active = s.active;
      let failed = s.revocation ? s.revocation.failed_closed : false;
      if ((active && generationRevoked(view, active.generation)) || (!active && failed)) {
        // The active generation is revoked, or the client already failed closed:
        // roll back when the notice names a retained, verified, unrevoked target.
        active = null;
        failed = true;
        const to = n.rollback_to;
        if (to && retained.some((g) => g.generation === to.generation && g.manifest_sha256 === to.manifest_sha256)) {
          const o = await openGeneration(to);
          if (o.ok) { active = { generation: to.generation, manifest_sha256: to.manifest_sha256 }; failed = false; }
        }
      }
      const next = { ...s, active, retained: retained.filter((g) => !active || g.generation !== active.generation || g.manifest_sha256 !== active.manifest_sha256), revocation: { notice_sha256: v.payload_sha256, failed_closed: failed } };
      return { ok: true, state: next };
    },
  });
}
