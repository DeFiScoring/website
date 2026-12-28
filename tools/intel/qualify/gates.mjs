// Capability scoring and qualification gates (INT-064, #1132).
//
// A subject (a model version, a specialist configuration) is assessed
// against the levels in intel.qualification.v1. Each gate takes one piece
// of evidence and yields pass, fail, missing or rejected, with its
// numerator, denominator and a Wilson interval. The threshold is applied to
// the interval's lower bound (or, for a maximum, to its upper bound), so a
// small sample cannot pass on its point estimate.
//
// A level is `qualified` only when every mandatory gate of it and of every
// lower level passes. promote() moves a subject up by exactly one level, and
// only when the contract is accepted (not provisional) and that level is
// qualified. Mock, synthetic, self-reported or estimated evidence never
// passes a gate.

import crypto from "node:crypto";
import { utcMs } from "../lib/utc-time.mjs";
import { isActor as identity, isSubject, sameActor as same } from "../lib/identity.mjs";

export const ASSESSMENT_SCHEMA = "intel.qualification-assessment.v1";
export const NEGATIVE_SCHEMA = "intel.negative-tests.v1";
export const Z95 = 1.959964;

export const REASONS = Object.freeze([
  // gate outcomes
  "passed", "missing", "below_threshold", "above_maximum", "insufficient_denominator", "not_approved",
  "negative_test_failed", "negative_test_not_run", "insufficient_windows", "window_failed", "windows_not_distinct",
  // evidence rejections
  "digest_mismatch", "mock_evidence", "unknown_source_kind", "wrong_subject", "wrong_gate", "stale_evidence",
  "future_evidence", "evaluator_not_independent", "heldout_missing", "heldout_contaminated", "heldout_not_registered",
  "malformed_evidence", "report_schema", "negative_suite_unconfigured",
  // contract
  "no_mandatory_gate",
  // promotion refusals
  "contract_provisional", "skip_level", "not_next_level", "level_not_qualified", "lower_level_not_qualified", "already_at_level", "assessment_contract_mismatch",
]);

const canonical = (v) => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]"
  : v && typeof v === "object" ? "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}"
  : JSON.stringify(v ?? null);
export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
/** Digest of an evidence object: canonical JSON without its own digest field. */
export const evidenceDigest = (e) => sha256(canonical({ ...e, digest: undefined }));
export const seal = (e) => ({ ...e, digest: evidenceDigest(e) });

/** Wilson score interval for k successes in n trials. */
export function wilson(k, n, z = Z95) {
  if (!(n > 0) || !Number.isInteger(k) || !Number.isInteger(n) || k < 0 || k > n) return null;
  const p = k / n, z2 = z * z, d = 1 + z2 / n;
  const c = (p + z2 / (2 * n)) / d, h = (z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
const r4 = (x) => Number(x.toFixed(4));
const TEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const validTestId = (id) => typeof id === "string" && TEST_ID.test(id);

function timestampRejection(value, assessmentTime, maxAgeDays) {
  const at = utcMs(value), now = utcMs(assessmentTime);
  if (!Number.isFinite(at) || !Number.isFinite(now)) return "malformed_evidence";
  if (at > now) return "future_evidence";
  if (now - at > maxAgeDays * 86400000) return "stale_evidence";
  return null;
}

/** Common evidence checks. Returns a rejection reason or null. */
function rejectEvidence(gate, e, ctx) {
  if (!e || typeof e !== "object") return "malformed_evidence";
  if (typeof e.digest !== "string" || e.digest !== evidenceDigest(e)) return "digest_mismatch";
  if (e.gate !== gate.id) return "wrong_gate";
  if (e.subject !== ctx.subject) return "wrong_subject";
  const ev = ctx.contract.evidence;
  if (ev.rejected_source_kinds.includes(e.source_kind)) return "mock_evidence";
  if (!ev.accepted_source_kinds.includes(e.source_kind)) return "unknown_source_kind";
  const time = timestampRejection(e.measured_at, ctx.now, ev.max_age_days);
  if (time) return time;
  // The party who measured must be neither the operator of the subject nor the subject itself.
  // The subject counts under any of its names (lib/identity.mjs).
  if (!identity(e.evaluator) || !identity(e.operator)
    || isSubject(e.evaluator, ctx.subject) || [e.operator, ...(ctx.operators ?? [])].some((x) => same(x, e.evaluator))) return "evaluator_not_independent";
  if (gate.heldout_required) {
    const h = e.heldout;
    if (!h || typeof h.dataset_digest !== "string") return "heldout_missing";
    if (h.contaminated !== false) return "heldout_contaminated";
    if (!ctx.datasets || !ctx.datasets.has(h.dataset_digest)) return "heldout_not_registered";
  }
  return null;
}

function measured(k, n) {
  const ci = wilson(k, n);
  return { numerator: k, denominator: n, estimate: n ? r4(k / n) : null, ci: ci ? ci.map(r4) : null, method: "wilson-95" };
}

function readNegativeResults(tests, required) {
  const results = new Map();
  for (const test of tests) {
    if (!test || !validTestId(test.id) || results.has(test.id) || typeof test.mandatory !== "boolean"
      || !["passed", "failed", "not_run"].includes(test.status) || (required.has(test.id) && !test.mandatory)) return null;
    results.set(test.id, test);
  }
  return results;
}

/** Evaluates one gate against one piece of evidence (or undefined). */
export function evaluateGate(gate, e, ctx) {
  const base = { gate: gate.id, kind: gate.kind, source: gate.source, mandatory: gate.mandatory !== false };
  if (e === undefined || e === null) return { ...base, status: "missing", reason: "missing", measured: null, evidence: null };
  const rej = rejectEvidence(gate, e, ctx);
  if (rej) return { ...base, status: "rejected", reason: rej, measured: null, evidence: typeof e?.digest === "string" ? e.digest : null };
  const out = (status, reason, m = null) => ({ ...base, status, reason, measured: m, evidence: e.digest });
  switch (gate.kind) {
    case "rate":
    case "max_rate": {
      const { successes: k, n } = e;
      if (!Number.isInteger(k) || !Number.isInteger(n) || k < 0 || n < 0 || k > n) return out("rejected", "malformed_evidence");
      const m = { ...measured(k, n), threshold: gate.threshold ?? null, max: gate.max ?? null, min_n: gate.min_n };
      if (!(n >= gate.min_n)) return out("fail", "insufficient_denominator", m);
      if (gate.kind === "rate") return m.ci && wilson(k, n)[0] >= gate.threshold ? out("pass", "passed", m) : out("fail", "below_threshold", m);
      return m.ci && wilson(k, n)[1] <= gate.max ? out("pass", "passed", m) : out("fail", "above_maximum", m);
    }
    case "attestation":
      return e.approved === true && identity(e.approved_by) && !same(e.approved_by, e.operator) && !isSubject(e.approved_by, ctx.subject)
        && !(ctx.operators ?? []).some((x) => same(x, e.approved_by)) && typeof e.reference === "string" && e.reference
        ? out("pass", "passed") : out("fail", "not_approved");
    case "negative_suite": {
      const rep = e.report;
      const requiredIds = gate.required_tests;
      if (!Array.isArray(requiredIds) || !requiredIds.length || ![...requiredIds].every(validTestId)
        || new Set(requiredIds).size !== requiredIds.length) return out("rejected", "negative_suite_unconfigured");
      const required = new Set(requiredIds);
      if (!rep || rep.schema !== NEGATIVE_SCHEMA || !Array.isArray(rep.tests) || typeof rep.produced_at !== "string"
        || rep.digest !== evidenceDigest(rep)) return out("rejected", "report_schema");
      if (rep.subject !== ctx.subject) return out("rejected", "wrong_subject");
      const time = timestampRejection(rep.produced_at, ctx.now, ctx.contract.evidence.max_age_days);
      if (time) return out("rejected", time === "malformed_evidence" ? "report_schema" : time);
      if (utcMs(rep.produced_at) > utcMs(e.measured_at)) return out("rejected", "future_evidence"); // evidence cannot hold what came later
      const results = readNegativeResults(rep.tests, required);
      if (!results) return out("rejected", "report_schema");
      // Policy provides the minimum inventory. Supplemental mandatory results
      // can block the gate as well, and absent policy IDs count as not run.
      const ids = [...new Set([...required, ...rep.tests.filter((t) => t.mandatory).map((t) => t.id)])];
      const m = { ...measured(ids.filter((id) => results.get(id)?.status === "passed").length, ids.length), threshold: 1 };
      const failed = ids.filter((id) => results.get(id)?.status === "failed");
      const not_run = ids.filter((id) => !results.has(id) || results.get(id).status === "not_run");
      if (failed.length) return out("fail", "negative_test_failed", { ...m, failed, not_run });
      if (not_run.length) return out("fail", "negative_test_not_run", { ...m, not_run });
      return out("pass", "passed", m);
    }
    case "windows": {
      const w = Array.isArray(e.windows) ? e.windows : [];
      if (!w.every((x) => x && typeof x === "object")) return out("rejected", "malformed_evidence");
      const per = w.map((x) => ({ ...measured(x.successes, x.n), ok: Number.isInteger(x.n) && x.n >= gate.min_n && wilson(x.successes, x.n)?.[0] >= gate.threshold }));
      const m = { windows: per, min_windows: gate.min_windows, threshold: gate.threshold, min_n: gate.min_n };
      // Each window is its own measured run over its own time, inside the evidence age limit.
      const ev = ctx.contract.evidence, spans = [], runs = new Set();
      for (const x of w) {
        const from = utcMs(x?.started_at), to = utcMs(x?.ended_at);
        if (!/^[0-9a-f]{64}$/.test(x?.run_digest ?? "") || !Number.isFinite(from) || !(to > from)) return out("rejected", "malformed_evidence", m);
        if (!ev.accepted_source_kinds.includes(x.source_kind)) return out("rejected", ev.rejected_source_kinds.includes(x.source_kind) ? "mock_evidence" : "unknown_source_kind", m);
        const time = timestampRejection(x.ended_at, ctx.now, ev.max_age_days);
        if (time) return out("rejected", time, m);
        if (to > utcMs(e.measured_at)) return out("rejected", "future_evidence", m);
        spans.push([from, to]); runs.add(x.run_digest);
      }
      spans.sort((a, b) => a[0] - b[0]);
      if (runs.size !== w.length || spans.some((s, i) => i && s[0] < spans[i - 1][1])) return out("rejected", "windows_not_distinct", m);
      if (w.length < gate.min_windows) return out("fail", "insufficient_windows", m);
      if (per.some((x) => !x.ok)) return out("fail", "window_failed", m);
      return out("pass", "passed", m);
    }
    default:
      return out("rejected", "malformed_evidence");
  }
}

/**
 * Assesses a subject. evidence: { [gate id]: evidence object }.
 * ctx: { contract, subject, now, datasets: Set of registered held-out
 *        dataset digests (INT-062), operators: identities that run the subject }.
 * Level status:
 *   qualified   every mandatory gate passes here and below, and the
 *               contract is accepted
 *   measured    the same, but the contract is still provisional: the
 *               evidence passes criteria nobody has accepted yet
 *   blocked     a mandatory gate here failed or was rejected, or one is
 *               missing while others have evidence, or a lower level is not
 *               qualified while this one has evidence
 *   proposed    no evidence at all for this level (a claim, not a result)
 */
export function assess({ contract, subject, evidence = {}, now, datasets = new Set(), operators = [] }) {
  const ctx = { contract, subject, now, datasets, operators };
  const levels = [];
  let below = true, qualifiedLevel = null, measuredLevel = null;
  for (const L of contract.levels) {
    const gates = L.gates.map((g) => evaluateGate(g, evidence[g.id], ctx));
    const mand = gates.filter((g) => g.mandatory);
    const any = gates.some((g) => g.status !== "missing");
    const allPass = mand.every((g) => g.status === "pass");
    let status, reason;
    if (!any) { status = "proposed"; reason = "missing"; }
    // A level that requires nothing would otherwise be reached with nothing.
    else if (!mand.length) { status = "blocked"; reason = "no_mandatory_gate"; }
    else if (!allPass) { status = "blocked"; reason = (mand.find((g) => g.status === "rejected") || mand.find((g) => g.status === "fail") || mand.find((g) => g.status === "missing")).reason; }
    else if (!below) { status = "blocked"; reason = "lower_level_not_qualified"; }
    else if (contract.status !== "accepted") { status = "measured"; reason = "contract_provisional"; }
    else { status = "qualified"; reason = "passed"; }
    if (status === "qualified") qualifiedLevel = L.level;
    if (status === "qualified" || status === "measured") measuredLevel = L.level; else below = false;
    levels.push({ level: L.level, name: L.name, status, reason, gates });
  }
  const body = { schema: ASSESSMENT_SCHEMA, contract: { schema: contract.schema, status: contract.status, digest: sha256(canonical(contract)) }, subject, assessed_at: now, qualified_level: qualifiedLevel, measured_level: measuredLevel, levels };
  return { ...body, digest: sha256(canonical(body)) };
}

/**
 * Promotion by one level. current: a level id or null (nothing yet).
 * The assessment must be of this subject, under exactly this contract, and no
 * older at `now` than the evidence may be.
 * Returns { ok, reason, from, to }. Never promotes on a provisional contract.
 */
export function promote({ contract, assessment, current, target, subject, now }) {
  const ids = contract.levels.map((l) => l.level);
  const ci = current === null ? -1 : ids.indexOf(current), ti = ids.indexOf(target);
  const res = (ok, reason) => ({ ok, reason, from: current, to: ok ? target : current });
  if (contract.status !== "accepted") return res(false, "contract_provisional");
  if (ti < 0 || (current !== null && ci < 0)) return res(false, "not_next_level");
  if (ti <= ci) return res(false, "already_at_level");
  if (ti > ci + 1) return res(false, "skip_level");
  if (!assessment || assessment.digest !== sha256(canonical({ ...assessment, digest: undefined }))) return res(false, "level_not_qualified");
  if (assessment.contract?.digest !== sha256(canonical(contract))) return res(false, "assessment_contract_mismatch");
  if (typeof subject !== "string" || assessment.subject !== subject) return res(false, "wrong_subject");
  const time = timestampRejection(assessment.assessed_at, now, contract.evidence.max_age_days);
  if (time) return res(false, time);
  const lv = assessment.levels.find((l) => l.level === target);
  if (!lv || lv.status !== "qualified") return res(false, lv?.reason === "lower_level_not_qualified" ? "lower_level_not_qualified" : "level_not_qualified");
  return res(true, "passed");
}

/** Builds and seals an INT-066 negative-test report (used by INT-066 and tests). */
export function negativeReport({ subject, tests, produced_at }) {
  const body = { schema: NEGATIVE_SCHEMA, subject, produced_at, tests: tests.map((t) => ({ id: t.id, mandatory: !!t.mandatory, status: t.status, area: t.area || null })) };
  return { ...body, digest: sha256(canonical(body)) };
}

/** A Markdown table of an assessment, for review comments. */
export function assessmentMarkdown(a) {
  const rows = ["| Level | Status | Gate | Result | k/n | Wilson 95% | Reason |", "|---|---|---|---|---|---|---|"];
  for (const l of a.levels) for (const g of l.gates) rows.push(`| ${l.level} ${l.name} | ${l.status} | \`${g.gate}\` | ${g.status} | ${g.measured?.denominator != null ? g.measured.numerator + "/" + g.measured.denominator : "–"} | ${g.measured?.ci ? g.measured.ci.join("–") : "–"} | \`${g.reason}\` |`);
  return rows.join("\n");
}
