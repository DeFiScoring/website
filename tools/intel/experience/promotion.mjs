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
import { verifyGeneration } from "./consolidate.mjs";

export const DECISION_SCHEMA = "intel.promotion-decision/1";
export const LOG_SCHEMA = "intel.promotion-log/1";
export const CANDIDATE_KINDS = Object.freeze(["experience_generation", "model_adapter"]);
export const BLOCKERS = Object.freeze([
  "candidate_invalid", "candidate_contains_revoked", "evidence_missing", "evidence_invalid", "evidence_revoked", "evidence_stale",
  "evidence_for_other_candidate", "comparison_not_measured", "comparison_regressed", "comparison_not_improved",
  "gate_failed", "gate_not_run", "negative_test_failed", "negative_test_not_run", "fixture_not_passing",
  "approval_missing", "approval_for_other_decision", "approval_expired", "approver_not_independent", "contract_provisional",
]);
export const MAX_EVIDENCE_AGE_DAYS = 90; // INT-064 evidence.max_age_days
const OK_FIXTURE = new Set(["reproduced", "open", "pending"]);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, DIG = /^sha256:[0-9a-f]{64}$/;
const plain = (o) => o !== null && typeof o === "object" && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const snapshot = (o) => { try { return JSON.parse(JSON.stringify(o)); } catch { return null; } };
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();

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
    if (!plain(g) || !Array.isArray(g.lessons)) return { ok: false };
    return { ok: true, digest: g.digest, label: `generation ${g.generation}`, builder: g.built_by,
      revocable: [g.digest, ...g.lessons.flatMap((e) => [e.id, ...e.sources])] };
  }
  const a = c.adapter; // INT-071 adapter descriptor
  if (!plain(a) || !DIG.test(a.digest || "") || a.digest !== digestOf(a) || !DIG.test(a.protocol_digest || "") || !DIG.test(a.trained_from || "") || !Array.isArray(a.lessons)) return { ok: false };
  return { ok: true, digest: a.digest, label: `adapter ${a.id}`, builder: a.built_by, revocable: [a.digest, a.protocol_digest, a.trained_from, ...a.lessons] };
}

/** Problems with a candidate under a notice. Empty = eligible. */
export function eligibility(candidate, notice = null) {
  const info = candidateInfo(candidate);
  if (!info.ok) return ["candidate_invalid"];
  const out = [];
  if (candidate.kind === "experience_generation") {
    const p = verifyGeneration(candidate.generation, notice);
    if (p.some((x) => /revoked/.test(x))) out.push("candidate_contains_revoked");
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
  const { candidate, baseline, evidence = {}, approval = null, notice = null, now, requester = null } = x;
  const blockers = [];
  const block = (code, detail) => blockers.push(detail === undefined ? { code } : { code, detail });
  const nowMs = typeof now === "string" && ISO.test(now) ? Date.parse(now) : NaN;
  for (const p of eligibility(candidate, notice)) block(p);
  const info = candidateInfo(candidate);
  const revoked = new Set(notice?.revoked || []);
  const parts = ["comparison", "qualification", "negative_tests", "regression_fixtures"];
  for (const k of parts) {
    const e = evidence[k];
    if (!e) { block("evidence_missing", k); continue; }
    if (!evDigestOk(e)) { block("evidence_invalid", k); continue; }
    if (revoked.has(e.digest)) block("evidence_revoked", k);
    if (!(typeof e.produced_at === "string" && ISO.test(e.produced_at) && Number.isFinite(nowMs) && Date.parse(e.produced_at) <= nowMs &&
      nowMs - Date.parse(e.produced_at) <= MAX_EVIDENCE_AGE_DAYS * 86400000)) block("evidence_stale", k);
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
  if (evDigestOk(q)) {
    for (const g of (q.gates || []).filter((g) => g.mandatory !== false)) {
      if (g.status === "failed") block("gate_failed", g.id);
      else if (g.status !== "passed") block("gate_not_run", g.id);
    }
  }
  const n = evidence.negative_tests;
  if (evDigestOk(n)) {
    for (const t of (n.details || []).filter((t) => t.mandatory !== false)) {
      if (t.status === "failed") block("negative_test_failed", t.id);
      else if (t.status !== "passed") block("negative_test_not_run", t.id);
    }
    if (!(n.details || []).length) block("negative_test_not_run", "empty suite");
  }
  const f = evidence.regression_fixtures;
  if (evDigestOk(f)) {
    for (const r of f.results || []) if (!OK_FIXTURE.has(r.verdict)) block("fixture_not_passing", r.slug);
    if (!(f.results || []).length) block("fixture_not_passing", "no fixtures");
  }
  const body = { schema: DECISION_SCHEMA, candidate_digest: info.ok ? info.digest : null, candidate_label: info.ok ? info.label : null, baseline_digest: baseline?.digest ?? null,
    evidence_digests: Object.fromEntries(parts.map((k) => [k, evidence[k]?.digest ?? null])), notice_sequence: notice?.sequence ?? 0 };
  const decision_digest = "sha256:" + sha(canonicalJson(body));
  // approval: bound to this exact decision body, independent of builder, evaluator and requester
  const a = approval;
  if (!plain(a)) block("approval_missing");
  else {
    if (a.decision_digest !== decision_digest || a.role !== "owner") block("approval_for_other_decision");
    const others = [info.builder, c?.evaluator, requester].filter(Boolean);
    if (!(typeof a.approver === "string" && a.approver.trim()) || others.some((o) => same(o, a.approver))) block("approver_not_independent");
    if (!(Number.isFinite(nowMs) && ISO.test(a.approved_at || "") && ISO.test(a.expires_at || "") && Date.parse(a.approved_at) <= nowMs && nowMs < Date.parse(a.expires_at))) block("approval_expired");
  }
  const provisional = !evDigestOk(q) || q.contract_status !== "qualified";
  if (provisional) block("contract_provisional");
  const hard = blockers.filter((b) => b.code !== "contract_provisional");
  return {
    ...body, decision_digest,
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
const entryHash = (e) => "sha256:" + sha(canonicalJson({ ...e, hash: undefined }));
function append(log, e) {
  const prev = log.entries.length ? log.entries[log.entries.length - 1].hash : null;
  const entry = { seq: log.entries.length + 1, prev, ...e };
  entry.hash = entryHash(entry);
  return { ...log, entries: [...log.entries, entry] };
}
export function verifyLog(log) {
  const p = [];
  if (!plain(log) || log.schema !== LOG_SCHEMA || !Array.isArray(log.entries)) return ["log: malformed"];
  log.entries.forEach((e, i) => {
    if (e.seq !== i + 1) p.push(`entry ${i + 1}: sequence`);
    if (e.prev !== (i ? log.entries[i - 1].hash : null)) p.push(`entry ${i + 1}: chain broken`);
    if (e.hash !== entryHash(e)) p.push(`entry ${i + 1}: hash`);
  });
  return p;
}

/** Record a promotion. An effective log accepts only effective decisions; a rehearsal log accepts promote decisions only. */
export function promote(log, decision, candidate, at) {
  if (verifyLog(log).length) return { ok: false, refusal: "log_invalid" };
  if (decision.decision !== "promote") return { ok: false, refusal: "decision_blocked" };
  if (log.mode === "effective" && !decision.effective) return { ok: false, refusal: "decision_not_effective" };
  if (candidateInfo(candidate).digest !== decision.candidate_digest) return { ok: false, refusal: "candidate_mismatch" };
  if (current(log)?.candidate_digest !== decision.baseline_digest && !(current(log) === null && decision.baseline_digest === BASELINE.digest)) return { ok: false, refusal: "baseline_not_current" };
  return { ok: true, log: append(log, { action: "promote", at, candidate_digest: decision.candidate_digest, label: decision.candidate_label,
    decision_digest: decision.decision_digest, evidence_digests: decision.evidence_digests, candidate: snapshot(candidate) }) };
}

export const BASELINE = Object.freeze({ digest: "baseline:unchanged", label: "baseline (no experience, unchanged base model)" });

/** The entry currently in force, or null for the baseline. */
export function current(log) {
  let cur = null;
  const promoted = new Map();
  for (const e of log.entries) {
    if (e.action === "promote") { cur = e; promoted.set(e.candidate_digest, e); }
    else if (e.action === "rollback") cur = e.to === BASELINE.digest ? null : promoted.get(e.to) || null;
  }
  return cur;
}

/** Is a previously promoted entry still eligible under a notice? */
export function entryEligible(e, notice) {
  if (eligibility(e.candidate, notice).length) return false;
  const rev = new Set(notice?.revoked || []);
  return !Object.values(e.evidence_digests).some((d) => rev.has(d));
}

/** Roll back to the most recent earlier promoted entry that is still eligible, else the baseline. */
export function rollback(log, { notice = null, reason, at }) {
  if (verifyLog(log).length) return { ok: false, refusal: "log_invalid" };
  const cur = current(log);
  if (!cur) return { ok: false, refusal: "already_at_baseline" };
  const seen = new Set([cur.candidate_digest]);
  const prior = log.entries.filter((e) => e.action === "promote" && e.seq < cur.seq).reverse();
  let target = BASELINE.digest, skipped = [];
  for (const e of prior) {
    if (seen.has(e.candidate_digest)) continue;
    seen.add(e.candidate_digest);
    if (entryEligible(e, notice)) { target = e.candidate_digest; break; }
    skipped.push(e.candidate_digest);
  }
  return { ok: true, to: target, skipped, log: append(log, { action: "rollback", at, from: cur.candidate_digest, to: target, reason: String(reason || "unspecified"), notice_sequence: notice?.sequence ?? 0, skipped }) };
}

/** Apply a newer notice: if the entry in force is no longer eligible, roll back. */
export function reconcile(log, notice, at) {
  const cur = current(log);
  if (!cur || entryEligible(cur, notice)) return { ok: true, changed: false, log };
  const r = rollback(log, { notice, reason: "current entry no longer eligible under revocation notice", at });
  return r.ok ? { ...r, changed: true } : r;
}
