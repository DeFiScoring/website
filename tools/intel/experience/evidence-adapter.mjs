/* Producer reports -> the evidence INT-072 promotion reads (#1140).
 *
 * Internal engineering-intelligence tooling only. INT-067, INT-064, INT-066
 * and INT-040 each have their own report shape, status words and digest form,
 * so promotion.mjs cannot read them directly. Each function here re-derives or
 * re-checks the producer's result, binds it to one candidate, and seals it.
 * Nothing is taken from a report that the producer's own module can recompute.
 *
 * Subject binding: a run's subject.version, and the subject of an assessment
 * or negative-test report, is the candidate digest. subjectVersion() gives the
 * form INT-067 accepts (no colon).
 *
 * Every function returns { ok: true, evidence } or { ok: false, code }.
 */
import { reproduce, DEFAULTS as EVAL_DEFAULTS, REPORT_SCHEMA } from "../eval/longitudinal.mjs";
import { assess, evidenceDigest } from "../qualify/gates.mjs";
import { TESTS } from "../assurance/negative-tests.mjs";
import { loadFixtures } from "../regression/replay.mjs";
import { digestOf } from "./consolidate.mjs";

export const ADAPTER_CODES = Object.freeze([
  "malformed", "not_reproducible", "other_candidate", "weaker_method", "evaluators_differ", "too_many_exclusions",
  "unknown_level", "report_invalid", "fixtures_missing",
]);

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const no = (code, detail) => ({ ok: false, code, ...(detail === undefined ? {} : { detail }) });
const seal = (e) => ({ ok: true, evidence: { ...e, digest: digestOf(e) } });
const unique = (x, i, a) => a.indexOf(x) === i;
const seconds = (iso) => iso.replace(/\.\d+Z$/, "Z");

/** "sha256:<hex>" -> "<hex>"; "baseline:unchanged" -> "baseline-unchanged". */
export const subjectVersion = (digest) => (DIGEST.test(digest) ? digest.slice(7) : String(digest).replace(/:/g, "-"));

/**
 * INT-067. The comparison is run again from both runs and the cohorts. It must
 * use the default statistics or stricter ones, or a loose alpha could turn
 * noise into `improved`. produced_at is the older run, so an old baseline
 * cannot look fresh.
 */
export function comparisonEvidence({ report, baseline, candidate, cohorts, candidate_digest, baseline_digest }) {
  if (!isObj(report) || report.schema !== REPORT_SCHEMA || !isObj(baseline) || !isObj(candidate) || !DIGEST.test(candidate_digest ?? "") || typeof baseline_digest !== "string") return no("malformed");
  let r;
  try { r = reproduce(report, baseline, candidate, { cohorts }); } catch { return no("not_reproducible"); }
  if (!r.ok) return no("not_reproducible", r.code);
  if (report.subject.candidate_version !== subjectVersion(candidate_digest) || report.subject.baseline_version !== subjectVersion(baseline_digest)) return no("other_candidate");
  const o = report.options;
  if (!(o.alpha > 0 && o.alpha <= EVAL_DEFAULTS.alpha) || !(o.min_pairs >= EVAL_DEFAULTS.min_pairs) || !(o.max_excluded_share >= 0 && o.max_excluded_share <= EVAL_DEFAULTS.max_excluded_share)) return no("weaker_method");
  // Promotion compares the approver with one evaluator, so there must be only one.
  if (report.baseline.evaluator !== report.candidate.evaluator) return no("evaluators_differ");
  // Tasks the candidate errored on are left out of the comparison, so many of them can hide a regression.
  if (report.splits.heldout.warnings.includes("exclusions_high")) return no("too_many_exclusions");
  if (report.splits.heldout.warnings.includes("heldout_tasks_dropped")) return no("heldout_tasks_dropped");
  const older = [report.baseline.started_at, report.candidate.started_at].sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  return seal({ schema: REPORT_SCHEMA, candidate_digest, baseline_digest, verdict: report.verdict, source_kinds: [report.baseline.source_kind, report.candidate.source_kind],
    evaluator: report.candidate.evaluator, produced_at: seconds(older), source_digest: `sha256:${report.digest}`,
    input_digests: [baseline.digest, candidate.digest, report.baseline.cohort.digest, report.candidate.cohort.digest].map((d) => `sha256:${d}`).filter(unique) });
}

const GATE_STATUS = { pass: "passed", fail: "failed", rejected: "failed", missing: "not_run" };
/**
 * INT-064. The assessment is computed here from the contract and the gate
 * evidence, for every level up to `level`. contract_status is `qualified` only
 * for an accepted contract. promotion.mjs also checks the installed one, and that
 * contract_digest is its digest: a contract the caller made up qualifies nothing.
 */
export function qualificationEvidence({ contract, evidence, level, now, datasets, operators, candidate_digest }) {
  if (!isObj(contract) || !Array.isArray(contract.levels) || !DIGEST.test(candidate_digest ?? "") || typeof now !== "string" || !ISO.test(now)) return no("malformed");
  const at = contract.levels.findIndex((l) => l.level === level);
  if (at < 0) return no("unknown_level");
  let a;
  try { a = assess({ contract, subject: candidate_digest, evidence, now, datasets, operators }); } catch { return no("malformed"); }
  const gates = a.levels.slice(0, at + 1).flatMap((l) => l.gates.map((g) => ({ id: `${l.level}:${g.gate}`, mandatory: g.mandatory, status: GATE_STATUS[g.status] ?? "failed", reason: g.reason })));
  return seal({ candidate_digest, level, contract_status: contract.status === "accepted" ? "qualified" : "provisional", gates, produced_at: seconds(now), source_digest: `sha256:${a.digest}`,
    contract_digest: digestOf(contract), input_digests: a.levels.slice(0, at + 1).flatMap((l) => l.gates.map((g) => g.evidence)).filter((d) => typeof d === "string").map((d) => `sha256:${d}`).filter(unique) });
}

/** INT-066. Every mandatory test of the installed suite must appear; one the report omits, or calls optional, is not_run. */
export function negativeEvidence({ report, candidate_digest }) {
  if (!isObj(report) || !Array.isArray(report.tests) || !report.tests.every(isObj) || !DIGEST.test(candidate_digest ?? "")) return no("malformed");
  if (report.schema !== "intel.negative-tests.v1" || report.digest !== evidenceDigest(report) || typeof report.produced_at !== "string" || !ISO.test(report.produced_at)) return no("report_invalid");
  if (report.subject !== candidate_digest) return no("other_candidate");
  if (new Set(report.tests.map((t) => t.id)).size !== report.tests.length) return no("report_invalid", "duplicate test");
  const required = new Set(TESTS.filter((t) => t.mandatory).map((t) => t.id));
  const details = report.tests.map((t) => ({ id: t.id, mandatory: t.mandatory === true || required.has(t.id), status: required.has(t.id) && t.mandatory !== true ? "not_run" : t.status }));
  for (const id of required) if (!details.some((t) => t.id === id)) details.push({ id, mandatory: true, status: "not_run" });
  return seal({ candidate_digest, details, produced_at: seconds(report.produced_at), source_digest: `sha256:${report.digest}` });
}

/** INT-040. `results` are replayFixture() outputs; every fixture in the installed library must have exactly one. */
export function fixtureEvidence({ results, replayed_at, candidate_digest }) {
  if (!Array.isArray(results) || !results.every(isObj) || !DIGEST.test(candidate_digest ?? "") || typeof replayed_at !== "string" || !ISO.test(replayed_at)) return no("malformed");
  const fixtures = loadFixtures().map((x) => x.fixture);
  const missing = fixtures.filter((f) => results.filter((r) => r.id === f.id && r.slug === f.slug).length !== 1).map((f) => f.slug);
  if (!fixtures.length || missing.length || results.length !== fixtures.length) return no("fixtures_missing", missing);
  return seal({ candidate_digest, results: results.map((r) => ({ slug: r.slug, id: r.id, verdict: r.verdict })), produced_at: seconds(replayed_at) });
}
