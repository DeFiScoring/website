/* Comparative evaluation, promotion and rollback (INT-072, #1140).
 *
 * Internal engineering-intelligence tooling. Pure module: no I/O, no model,
 * no deployment. It decides whether a candidate (an INT-070 experience
 * generation or an INT-071 model adapter) may replace the current one, and
 * keeps an append-only, hash-chained promotion log from which it rolls back
 * to the last eligible generation.
 *
 * decide() blocks promotion on any of:
 *   - a candidate that fails verification, or that contains revoked lessons
 *     or revoked sources under the current revocation notice (INT-029);
 *   - evidence that is revoked, stale, for another candidate or baseline, or
 *     not measured;
 *   - an INT-067 comparison that is not `improved` (regressed, no significant
 *     change, insufficient data or drift);
 *   - a mandatory INT-064 gate or INT-066 negative test that failed or did not
 *     run; any INT-040 regression fixture that is not reproduced, open or
 *     pending;
 *   - an approval that is missing, for another candidate or evidence set,
 *     expired, or given by the builder, the evaluator or the requester;
 *   - the INT-064 qualification contract still being provisional. Then the
 *     result is a rehearsal at most: `effective: false`, and an effective log
 *     refuses it.
 *
 * rollback()/reconcile() pick the most recent previously promoted entry that
 * is still eligible under the newest notice (candidate verifies, nothing in it
 * revoked, its evidence not revoked), or the baseline when none is.
 */
import { createHash } from "node:crypto";
import { verifyGeneration, validateNotice } from "./consolidate.mjs";
import { adaptNotice, noticeExpired } from "./notice-adapter.mjs";
import { utcMs } from "../lib/utc-time.mjs";
import { isActor, sameActor as same } from "../lib/identity.mjs";

// The INT-064 contract is absent on older standalone stacks. Missing policy permits rehearsals only.
const qualificationContract = await import("../contracts/qualification.v1.json", { with: { type: "json" } }).catch((error) => {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return null;
});
/** INT-064 marks a policy the owner has approved `accepted` (tools/intel/qualify/gates.mjs). */
export const policyAccepted = (contract) => contract?.schema === "intel.qualification.v1" && contract.status === "accepted";

export const DECISION_SCHEMA = "intel.promotion-decision/1";
/** Qualification evidence counts only under an accepted contract, and only when it was assessed with that very contract. */
export const qualifiedUnder = (contract, q) => policyAccepted(contract) && q?.contract_status === "qualified" && q.contract_digest === digestOf(contract);
const sourcesOf = (e) => [e?.source_digest, ...(Array.isArray(e?.input_digests) ? e.input_digests : [])].filter((d) => typeof d === "string");
export const LOG_SCHEMA = "intel.promotion-log/1";
export const CANDIDATE_KINDS = Object.freeze(["experience_generation", "model_adapter"]);
export const BLOCKERS = Object.freeze([
  "candidate_invalid", "candidate_contains_revoked", "evidence_missing", "evidence_invalid", "evidence_revoked", "evidence_stale",
  "evidence_for_other_candidate", "comparison_not_measured", "comparison_regressed", "comparison_not_improved",
  "gate_failed", "gate_not_run", "negative_test_failed", "negative_test_not_run", "fixture_not_passing",
  "approval_missing", "approval_for_other_decision", "approval_expired", "approval_before_evidence", "approver_not_independent", "contract_provisional",
  "notice_invalid",
]);
export const MAX_EVIDENCE_AGE_DAYS = 90; // INT-064 evidence.max_age_days
const OK_FIXTURE = new Set(["reproduced", "open", "pending"]);
// A real UTC instant to the second; NaN for 31 November, 24:00 or an offset.
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const instant = (x) => (typeof x === "string" && ISO.test(x) ? utcMs(x) : NaN);
const DIG = /^sha256:[0-9a-f]{64}$/;
const plain = (o) => o !== null && typeof o === "object" && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const snapshot = (o) => { try { return JSON.parse(JSON.stringify(o)); } catch { return null; } };
const arrOfPlain = (a) => Array.isArray(a) && a.every(plain);

export function canonicalJson(v) {
  if (v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError("non-finite number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}
const sha = (s) => createHash("sha256").update(s).digest("hex");
export const digestOf = (o) => { const { digest, ...rest } = o; return "sha256:" + sha(canonicalJson(rest)); };

/** Candidate digest and the set of revocable ids it carries. */
export function candidateInfo(c) {
  if (!plain(c) || !CANDIDATE_KINDS.includes(c.kind)) return { ok: false };
  if (c.kind === "experience_generation") {
    const g = c.generation;
    if (!plain(g) || !arrOfPlain(g.lessons) || !g.lessons.every((e) => typeof e.id === "string" && Array.isArray(e.sources))) return { ok: false };
    return { ok: true, digest: g.digest, label: `generation ${g.generation}`, builder: g.built_by,
      revocable: [g.digest, ...g.lessons.flatMap((e) => [e.id, ...e.sources, ...(Array.isArray(e.record_ids) ? e.record_ids : [])])] };
  }
  const a = c.adapter; // INT-071 adapter descriptor
  if (!plain(a) || !DIG.test(a.digest || "") || a.digest !== digestOf(a) || !DIG.test(a.protocol_digest || "") || !DIG.test(a.trained_from || "") || !Array.isArray(a.lessons)) return { ok: false };
  return { ok: true, digest: a.digest, label: `adapter ${a.id}`, builder: a.built_by, revocable: [a.digest, a.protocol_digest, a.trained_from, ...a.lessons] };
}

/** Problems with a candidate under a notice. Empty = eligible. */
export function eligibility(candidate, suppliedNotice = null) {
  const notice = adaptNotice(suppliedNotice);
  if (validateNotice(notice).length) return ["notice_invalid"];
  const info = candidateInfo(candidate);
  if (!info.ok) return ["candidate_invalid"];
  const out = [];
  if (candidate.kind === "experience_generation") {
    const p = verifyGeneration(candidate.generation, notice);
    if (notice?.revoked.includes(info.digest) || p.some((x) => /revoked/.test(x))) out.push("candidate_contains_revoked");
    if (p.some((x) => !/revoked/.test(x))) out.push("candidate_invalid");
  } else if (notice && info.revocable.some((id) => notice.revoked.includes(id))) out.push("candidate_contains_revoked");
  return out;
}

const evDigestOk = (e) => plain(e) && DIG.test(e.digest || "") && e.digest === digestOf(e);

/**
 * decide({ candidate, baseline, evidence, approval, notice, now, requester })
 * baseline: { digest } of the current promoted entry (or "baseline:unchanged")
 * evidence: { comparison, qualification, negative_tests, regression_fixtures } each digest-bound
 *   comparison            INT-067: { schema: intel.longitudinal-report/1, candidate_digest, baseline_digest, verdict, source_kinds: [a, b], evaluator, produced_at, digest }
 *   qualification         INT-064: { contract_status, gates: [{ id, mandatory, status }], produced_at, digest }
 *   negative_tests        INT-066: { details: [{ id, mandatory, status }], produced_at, digest }
 *   regression_fixtures   INT-040: { results: [{ slug, verdict }], produced_at, digest }
 * approval: { decision_digest, approver, role: "owner", approved_at, expires_at }
 */
export function decide(input) {
  const x = snapshot(input) || {};
  const { candidate, baseline, evidence: suppliedEvidence = {}, approval = null, now, requester = null } = x;
  const notice = adaptNotice(x.notice ?? null);
  const evidence = plain(suppliedEvidence) ? suppliedEvidence : {};
  const blockers = [];
  const block = (code, detail) => blockers.push(detail === undefined ? { code } : { code, detail });
  if (!plain(suppliedEvidence)) block("evidence_invalid");
  const nowMs = instant(now);
  let newest = -Infinity;
  const noticeOk = validateNotice(notice).length === 0;
  for (const p of eligibility(candidate, notice)) block(p);
  if (noticeOk && noticeExpired(notice, now)) block("notice_invalid", "expired");
  const info = candidateInfo(candidate);
  const revoked = new Set(noticeOk ? notice?.revoked || [] : []);
  const parts = ["comparison", "qualification", "negative_tests", "regression_fixtures"];
  for (const k of parts) {
    const e = evidence[k];
    if (!e) { block("evidence_missing", k); continue; }
    if (!evDigestOk(e)) { block("evidence_invalid", k); continue; }
    const listKey = { qualification: "gates", negative_tests: "details", regression_fixtures: "results" }[k];
    if (listKey && !arrOfPlain(e[listKey])) { block("evidence_invalid", k); continue; }
    if ([e.digest, ...sourcesOf(e)].some((d) => revoked.has(d))) block("evidence_revoked", k);
    const made = instant(e.produced_at);
    newest = Math.max(newest, made);
    if (!(made <= nowMs && nowMs - made <= MAX_EVIDENCE_AGE_DAYS * 86400000)) block("evidence_stale", k);
    if (k !== "comparison" && info.ok && e.candidate_digest !== info.digest) block("evidence_for_other_candidate", k);
  }
  const c = evidence.comparison;
  if (evDigestOk(c)) {
    if (info.ok && (c.candidate_digest !== info.digest || c.baseline_digest !== baseline?.digest)) block("evidence_for_other_candidate", "comparison");
    if (!(Array.isArray(c.source_kinds) && c.source_kinds.length === 2 && c.source_kinds.every((s) => s === "measured"))) block("comparison_not_measured");
    if (c.verdict === "regressed") block("comparison_regressed");
    else if (c.verdict !== "improved") block("comparison_not_improved", c.verdict);
  }
  const q = evidence.qualification;
  if (evDigestOk(q) && arrOfPlain(q.gates)) {
    const mandatory = q.gates.filter((g) => g.mandatory !== false);
    if (!mandatory.length) block("gate_not_run", "no mandatory gates");
    for (const g of mandatory) {
      if (g.status === "failed") block("gate_failed", g.id);
      else if (g.status !== "passed") block("gate_not_run", g.id);
    }
  }
  const n = evidence.negative_tests;
  if (evDigestOk(n) && arrOfPlain(n.details)) {
    const mandatory = n.details.filter((t) => t.mandatory !== false);
    for (const t of mandatory) {
      if (t.status === "failed") block("negative_test_failed", t.id);
      else if (t.status !== "passed") block("negative_test_not_run", t.id);
    }
    if (!mandatory.length) block("negative_test_not_run", "no mandatory tests");
  }
  const f = evidence.regression_fixtures;
  if (evDigestOk(f) && arrOfPlain(f.results)) {
    for (const r of f.results) if (!OK_FIXTURE.has(r.verdict)) block("fixture_not_passing", r.slug);
    if (!(f.results || []).length) block("fixture_not_passing", "no fixtures");
  }
  const noticeSequence = noticeOk ? notice?.sequence ?? 0 : 0;
  const noticeDigest = noticeOk && notice ? digestOf({ sequence: noticeSequence, revoked: [...revoked].sort() }) : null;
  const body = { schema: DECISION_SCHEMA, candidate_digest: info.ok ? info.digest : null, candidate_label: info.ok ? info.label : null, baseline_digest: baseline?.digest ?? null,
    evidence_digests: Object.fromEntries(parts.map((k) => [k, evidence[k]?.digest ?? null])), notice_sequence: noticeSequence, notice_digest: noticeDigest };
  const decision_digest = "sha256:" + sha(canonicalJson(body));
  // approval: bound to this exact decision body, independent of builder, evaluator and requester
  const a = approval;
  if (!plain(a)) block("approval_missing");
  else {
    if (a.decision_digest !== decision_digest || a.role !== "owner") block("approval_for_other_decision");
    // builder, evaluator and requester must all be known; an unknown party could be the approver
    const others = [info.builder, plain(c) ? c.evaluator : undefined, requester];
    const known = others.every(isActor);
    if (!isActor(a.approver) || !known || others.some((o) => same(o, a.approver))) block("approver_not_independent", known ? undefined : "builder, evaluator or requester unknown");
    const from = instant(a.approved_at), until = instant(a.expires_at);
    if (!(from <= nowMs && nowMs < until)) block("approval_expired");
    if (from < newest) block("approval_before_evidence"); // nobody can approve a result that did not exist yet
  }
  const provisional = !evDigestOk(q) || !qualifiedUnder(qualificationContract?.default, q);
  if (provisional) block("contract_provisional");
  const hard = blockers.filter((b) => b.code !== "contract_provisional");
  return {
    ...body, decision_digest,
    // The producer reports behind the evidence and what went into them, so that revoking one later is noticed too.
    evidence_sources: [...new Set(parts.flatMap((k) => sourcesOf(evidence[k])))],
    decision: hard.length ? "blocked" : "promote",
    effective: !blockers.length, // a provisional contract allows a rehearsal at most
    blockers,
  };
}

/* ---------- append-only, hash-chained promotion log ---------- */
export function newLog(mode) {
  if (!["effective", "rehearsal"].includes(mode)) throw new RangeError("mode is effective or rehearsal");
  return { schema: LOG_SCHEMA, mode, entries: [] };
}
// The hash covers the JSON-normalised entry, so a log survives a JSON round trip.
const entryHash = (e) => { const { hash, ...rest } = snapshot(e) || {}; return "sha256:" + sha(canonicalJson(rest)); };
function append(log, e) {
  const prev = log.entries.length ? log.entries[log.entries.length - 1].hash : null;
  const entry = snapshot({ seq: log.entries.length + 1, prev, mode: log.mode, ...e });
  entry.hash = entryHash(entry);
  return { ...log, entries: [...log.entries, entry] };
}
/** The log head, to be kept outside the log (with its signature, once INT-029 exists). */
export const head = (log) => ({ length: log.entries.length, hash: log.entries.length ? log.entries[log.entries.length - 1].hash : null });

/**
 * Problems with a log. Edits, reordering and removal inside the chain are always reported.
 * Removal of trailing entries, or a rewrite of the whole chain, is reported only against an
 * anchor: a head recorded earlier outside the log.
 */
export function verifyLog(log, anchor = null) {
  const p = [];
  if (!plain(log) || log.schema !== LOG_SCHEMA || !["effective", "rehearsal"].includes(log.mode) || !Array.isArray(log.entries)) return ["log: malformed"];
  let lastNotice = 0;
  log.entries.forEach((e, i) => {
    if (!plain(e)) { p.push(`entry ${i + 1}: malformed`); return; }
    if (e.seq !== i + 1) p.push(`entry ${i + 1}: sequence`);
    if (e.prev !== (i && plain(log.entries[i - 1]) ? log.entries[i - 1].hash : null)) p.push(`entry ${i + 1}: chain broken`);
    if (e.hash !== entryHash(e)) p.push(`entry ${i + 1}: hash`);
    if (e.mode !== log.mode) p.push(`entry ${i + 1}: mode`);
    if (e.action === "promote" && log.mode === "effective" && e.effective !== true) p.push(`entry ${i + 1}: not effective`);
    if (e.notice_sequence !== undefined) {
      if (!Number.isSafeInteger(e.notice_sequence) || e.notice_sequence < lastNotice) p.push(`entry ${i + 1}: notice sequence`);
      else lastNotice = e.notice_sequence;
    }
    if (e.revoked !== undefined && (!Array.isArray(e.revoked) || !e.revoked.every((id) => typeof id === "string" && id.length > 0))) {
      p.push(`entry ${i + 1}: malformed revocation history`);
    }
    if (e.action === "rollback" && e.to_seq !== undefined) {
      const target = Number.isSafeInteger(e.to_seq) && e.to_seq > 0 && e.to_seq <= i ? log.entries[e.to_seq - 1] : null;
      if (e.to === BASELINE.digest ? e.to_seq !== null : target?.action !== "promote" || target.candidate_digest !== e.to) {
        p.push(`entry ${i + 1}: invalid rollback target`);
      }
    }
  });
  if (anchor) {
    const at = log.entries[anchor.length - 1];
    if (!(Number.isSafeInteger(anchor.length) && anchor.length >= 0 && anchor.length <= log.entries.length
      && (anchor.length === 0 ? anchor.hash === null : at?.hash === anchor.hash))) p.push("log: does not extend the recorded head");
  }
  return p;
}

function noticeFor(log, suppliedNotice, at) {
  const notice = adaptNotice(suppliedNotice);
  if (validateNotice(notice).length) return { refusal: "notice_invalid" };
  let priorSequence = 0;
  let requiresCompleteNotice = false;
  const revoked = new Set();
  for (const entry of log.entries) {
    priorSequence = Math.max(priorSequence, entry.notice_sequence ?? 0);
    if (entry.revoked !== undefined) requiresCompleteNotice = false;
    else if (entry.notice_sequence > 0) requiresCompleteNotice = true;
    for (const id of entry.revoked ?? []) revoked.add(id);
  }
  if (requiresCompleteNotice && !notice) return { refusal: "notice_required" };
  if (notice && notice.sequence < priorSequence) return { refusal: "notice_sequence_regressed" };
  const priorCount = revoked.size;
  for (const id of notice?.revoked ?? []) revoked.add(id);
  const sequence = notice?.sequence ?? priorSequence;
  const fields = { notice_sequence: sequence, revoked: [...revoked].sort() };
  const merged = notice || sequence > 0 || revoked.size
    ? { schema: "intel.revocation-notice.v1", sequence, issued_at: notice?.issued_at ?? at, revoked: fields.revoked,
      ...(notice?.expires_at === undefined ? {} : { expires_at: notice.expires_at }) }
    : null;
  return { notice: merged, fields, advanced: requiresCompleteNotice || sequence > priorSequence || revoked.size > priorCount };
}

/**
 * Record a promotion. promote() runs decide() itself on the given inputs, so a decision object
 * cannot be forged. An effective log accepts only effective decisions; a rehearsal log accepts
 * promote decisions. The decision's baseline must be the entry in force.
 */
export function promote(log, input, at, { anchor = null } = {}) {
  if (verifyLog(log, anchor).length) return { ok: false, refusal: "log_invalid" };
  if (!Number.isFinite(instant(at))) return { ok: false, refusal: "at_invalid" };
  const x = snapshot(input) || {};
  // decide() judged ages and expiry at `now`, so that has to be the time of the entry.
  if (x.now !== at) return { ok: false, refusal: "decided_at_another_time" };
  const revocations = noticeFor(log, x.notice ?? null, at);
  if (revocations.refusal) return { ok: false, refusal: revocations.refusal };
  const decision = decide({ ...x, notice: revocations.notice });
  if (decision.decision !== "promote") return { ok: false, refusal: "decision_blocked", decision };
  if (log.mode === "effective" && !decision.effective) return { ok: false, refusal: "decision_not_effective", decision };
  // The same decision again, after a rollback, needs an approval given since then.
  if (log.entries.some((e) => e.action === "promote" && e.decision_digest === decision.decision_digest)
    && !(instant(x.approval.approved_at) > instant(log.entries.at(-1).at))) return { ok: false, refusal: "approval_reused", decision };
  const cur = current(log);
  if ((cur ? cur.candidate_digest : BASELINE.digest) !== decision.baseline_digest) return { ok: false, refusal: "baseline_not_current", decision };
  return { ok: true, decision, log: append(log, { action: "promote", at, candidate_digest: decision.candidate_digest, label: decision.candidate_label,
    baseline_digest: decision.baseline_digest, decision_digest: decision.decision_digest, effective: decision.effective,
    evidence_digests: decision.evidence_digests, evidence_sources: decision.evidence_sources, candidate: x.candidate, ...revocations.fields }) };
}

export const BASELINE = Object.freeze({ digest: "baseline:unchanged", label: "baseline (no experience, unchanged base model)" });

function replayPromotions(log) {
  let cur = null;
  const promoted = new Map();
  const predecessors = new Map();
  for (const e of log.entries) {
    if (e.action === "promote") {
      predecessors.set(e, cur);
      cur = e;
      promoted.set(e.candidate_digest, e);
    } else if (e.action === "rollback") {
      if (e.to === BASELINE.digest) cur = null;
      else cur = (e.to_seq === undefined ? promoted.get(e.to) : log.entries[e.to_seq - 1]) ?? null;
    }
  }
  return { cur, predecessors };
}

/** The entry currently in force, or null for the baseline. */
export function current(log) {
  return replayPromotions(log).cur;
}

/** Is a previously promoted entry still eligible under a notice? */
export function entryEligible(e, suppliedNotice) {
  const notice = adaptNotice(suppliedNotice);
  if (!plain(e?.evidence_digests) || eligibility(e.candidate, notice).length) return false;
  const rev = new Set(notice?.revoked || []);
  return ![...Object.values(e.evidence_digests), ...(Array.isArray(e.evidence_sources) ? e.evidence_sources : [])].some((d) => rev.has(d));
}

/**
 * Roll back along the chain of entries actually in force: from the current entry to the one it
 * replaced (its baseline), and so on, to the first that is still eligible, else the baseline.
 */
export function rollback(log, { notice = null, reason, at, anchor = null } = {}) {
  if (verifyLog(log, anchor).length) return { ok: false, refusal: "log_invalid" };
  if (!Number.isFinite(instant(at))) return { ok: false, refusal: "at_invalid" };
  const revocations = noticeFor(log, notice, at);
  if (revocations.refusal) return { ok: false, refusal: revocations.refusal };
  const { cur, predecessors } = replayPromotions(log);
  if (!cur) return { ok: false, refusal: "already_at_baseline" };
  let target = null;
  const skipped = [];
  for (let prev = predecessors.get(cur); prev; prev = predecessors.get(prev)) {
    if (prev.candidate_digest !== cur.candidate_digest && entryEligible(prev, revocations.notice)) { target = prev; break; }
    skipped.push(prev.candidate_digest);
  }
  const to = target?.candidate_digest ?? BASELINE.digest;
  return { ok: true, to, skipped, log: append(log, { action: "rollback", at, from: cur.candidate_digest, to,
    to_seq: target?.seq ?? null, reason: String(reason || "unspecified"), ...revocations.fields, skipped }) };
}

/** Apply a newer notice: if the entry in force is no longer eligible, roll back. */
export function reconcile(log, notice, at, { anchor = null } = {}) {
  if (verifyLog(log, anchor).length) return { ok: false, refusal: "log_invalid" };
  if (!Number.isFinite(instant(at))) return { ok: false, refusal: "at_invalid" };
  const revocations = noticeFor(log, notice, at);
  if (revocations.refusal) return { ok: false, refusal: revocations.refusal };
  const cur = current(log);
  if (!cur || entryEligible(cur, revocations.notice)) {
    const next = revocations.advanced ? append(log, { action: "notice", at, ...revocations.fields }) : log;
    return { ok: true, changed: false, log: next };
  }
  const r = rollback(log, { notice: revocations.notice, reason: "current entry no longer eligible under revocation notice", at, anchor });
  return r.ok ? { ...r, changed: true } : r;
}
