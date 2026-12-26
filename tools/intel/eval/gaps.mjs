// Automatic research-gap discovery (INT-068, #1136).
//
// Derives research gaps from three inputs and prioritises them by risk and
// impact. A gap only cites what the inputs contain: every reference resolves
// to an input object, values are copied from it, and an absence is stated as
// the query that found nothing, never as invented items.
//
//   regressed_skill   an INT-067 report shows a skill's held-out tasks
//                     significantly worse than before (per-skill signal,
//                     marked exploratory as INT-067 does)
//   failing_skill     the pass rate over ALL the candidate's held-out tasks of a
//                     skill, new ones included, is confidently below target:
//                     the Wilson upper bound is under `target`, with at least
//                     `min_n` scored tasks
//   unmeasured_skill  a registered skill with fewer than `min_n` scored held-out
//                     tasks in a subject's latest run, or too many errors: its
//                     state is unknown
//   missing_evidence  a registered skill with no admitted knowledge item
//                     (candidates awaiting admission do not count)
//   stale_knowledge   an admitted item that is older than `max_age_days`,
//                     whose source has a newer revision, or whose source does
//                     not resolve (resolution through an injected adapter shaped
//                     like INT-022's crosswalk resolve(): resolved | pending |
//                     unknown)
//
// priority = risk weight (high 3, medium 2, low 1)
//          × (1 + number of skills that depend on this one, transitively)
//          × kind weight (regressed 4, failing 3, missing evidence 2, stale 1,
//            unmeasured 1)
//
// Reports whose digest does not match their content, knowledge items that are
// malformed and skills outside the registry are reported as warnings and
// contribute nothing. Pure: no I/O, no clock (`now` is an input), no network.
// Status: provisional.
import { createHash } from "node:crypto";
import { utcMs } from "../lib/utc-time.mjs";
import { DEFAULTS as COMPARE_DEFAULTS, REPORT_SCHEMA, wilson, signTest } from "./longitudinal.mjs";
import { checkRegistry, dependents, RISKS } from "./skills.mjs";

export const CONTRACT_ID = "intel.research-gaps.v1";
export const SCHEMA = "intel.research-gaps/1";
export const STATUS = "provisional";
export const KINDS = Object.freeze({ regressed_skill: 4, failing_skill: 3, missing_evidence: 2, stale_knowledge: 1, unmeasured_skill: 1 });
export const DEFAULTS = Object.freeze({ target: 0.8, min_n: 20, max_age_days: 90 });
export const WARNING_CODES = Object.freeze(["report_rejected", "report_outdated", "report_not_qualifying", "report_method_weaker", "knowledge_rejected", "unregistered_skill"]);

const sha = (s) => createHash("sha256").update(s).digest("hex");
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const exactKeys = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const DAY = 86_400_000;
const ascending = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const subjectOf = (r) => `${r.subject.kind}:${r.subject.id}@${r.subject.candidate_version}`;
const skillPath = (skill) => `by_skill.skills.${skill}`;

function skillResult(report, skill) {
  const skills = report?.by_skill?.skills;
  return skills && Object.hasOwn(skills, skill) ? skills[skill] : undefined;
}

const r4 = (x) => Number(x.toFixed(4));

/** Every held-out result of the candidate on a skill, new tasks included. */
function candidateTotals(report, skill) {
  const all = report?.heldout_totals?.candidate;
  const t = all && Object.hasOwn(all, skill) ? all[skill] : { passed: 0, scored: 0, total: 0 };
  return { ...t, excluded: t.total - t.scored };
}

// Too many tasks that errored or were skipped: what is left does not measure the skill.
export function measuredSkill(report, skill, minN) {
  const t = candidateTotals(report, skill);
  return t.scored >= minN && t.excluded / t.total <= COMPARE_DEFAULTS.max_excluded_share
    && !(skillResult(report, skill)?.warnings ?? []).includes("exclusions_high");
}

/** Significantly worse than before: a regression, or a re-run of one version that lost significantly more than it gained. */
function regressed(result, minPairs) {
  return !!result && result.pairs >= minPairs && (result.verdict === "regressed"
    || (result.verdict === "drift_detected" && result.broken + result.passes_unscored > result.fixed
      && signTest(result.fixed, result.broken + result.passes_unscored) < COMPARE_DEFAULTS.alpha));
}

function regressionFields(result) {
  return {
    verdict: result.verdict, fixed: result.fixed, broken: result.broken, passes_unscored: result.passes_unscored,
    broken_tasks: result.broken_tasks, p_two_sided: result.sign_test.p_two_sided, exploratory: true,
  };
}

function failureFields(totals, target) {
  const ci = wilson(totals.passed, totals.scored);
  return { k: totals.passed, n: totals.scored, ci: ci && ci.map(r4), target };
}

function belowTarget(totals, minN, target) {
  const ci = wilson(totals.passed, totals.scored);
  return totals.scored >= minN && !!ci && r4(ci[1]) < target;
}

/** A report counts when both runs are measured, whatever it says about itself, and its method can see what the default one sees. */
function reportRefusal(r) {
  if (r.qualifying !== true || [r.baseline, r.candidate].some((x) => x?.source_kind !== "measured")) return "report_not_qualifying";
  const o = r.options, d = COMPARE_DEFAULTS;
  if (!isObj(o) || !(o.alpha >= d.alpha && o.alpha < 1) || !(o.min_pairs >= 1 && o.min_pairs <= d.min_pairs)
    || !(o.max_excluded_share >= 0 && o.max_excluded_share <= d.max_excluded_share)) return "report_method_weaker";
  return null;
}

/** True when a report's digest matches its content (INT-067 digests). */
export function reportDigestOk(r) {
  if (!isObj(r) || r.schema !== REPORT_SCHEMA || typeof r.digest !== "string") return false;
  const { digest, ...content } = r;
  return sha(canon(content)) === digest;
}

function knowledgeOk(k, nowMs) {
  if (!exactKeys(k, ["id", "skills", "admitted", "verified_at", "source", "revision"])) return false;
  if (!SLUG.test(k.id) || !Array.isArray(k.skills) || !k.skills.length || !k.skills.every((s) => SLUG.test(s)) || typeof k.admitted !== "boolean") return false;
  if (!(k.verified_at === null || utcMs(k.verified_at) <= nowMs)) return false; // a real UTC time, not in the future
  if (!(k.source === null || (exactKeys(k.source, ["kind", "system", "uri"]) && Object.values(k.source).every((v) => typeof v === "string" && v.length > 0 && v.length <= 512)))) return false;
  return k.revision === null || (typeof k.revision === "string" && k.revision.length > 0 && k.revision.length <= 128);
}

/** Digest of the knowledge set, as cited by absence evidence. */
export const knowledgeDigest = (items) => sha(canon([...items].sort((a, b) => (a.id < b.id ? -1 : 1))));

function staleness(item, now, maxAgeDays, resolveSource) {
  const reasons = [];
  const evidence = { type: "knowledge", id: item.id, verified_at: item.verified_at, revision: item.revision };
  if (item.verified_at === null) reasons.push("never_verified");
  else if (utcMs(now) - utcMs(item.verified_at) > maxAgeDays * DAY) reasons.push("age");
  if (item.source && resolveSource) {
    const resolved = resolveSource(item.source);
    const status = isObj(resolved) && ["resolved", "pending", "unknown"].includes(resolved.status) ? resolved.status : "unknown";
    evidence.source_status = status;
    if (status !== "resolved") reasons.push("source_unresolved");
    else if (typeof resolved.revision === "string" && item.revision !== null && resolved.revision !== item.revision) {
      reasons.push("source_superseded");
      evidence.current_revision = resolved.revision;
    }
  }
  return reasons.length ? { ...evidence, reasons } : null;
}

/**
 * Discovers gaps. Returns { ok: true, result } or { ok: false, code } when
 * the registry or the arguments are unusable.
 */
export function discover({ registry, reports = [], knowledge = [], now, resolveSource = null, ...options } = {}) {
  const opts = { ...DEFAULTS, ...options };
  const rc = checkRegistry(registry);
  if (!rc.ok) return { ok: false, code: rc.code };
  if (!Number.isFinite(utcMs(now)) || !Array.isArray(reports) || !Array.isArray(knowledge)) return { ok: false, code: "malformed" };
  if (!(opts.target > 0 && opts.target <= 1) || !Number.isInteger(opts.min_n) || opts.min_n < 1 || !(opts.max_age_days > 0)) return { ok: false, code: "malformed" };
  if (resolveSource !== null && typeof resolveSource !== "function") return { ok: false, code: "malformed" };

  const skills = new Map(registry.skills.map((s) => [s.skill, s]));
  const deps = dependents(registry);
  const warnings = [];
  const warn = (code, ref) => warnings.push({ code, ref });

  // Latest valid report per subject (by candidate start time, then digest), one of
  // each kind: a re-run of the same version compares it with itself, so it cannot
  // clear a regression against the version before.
  const latest = new Map();
  reports.forEach((r, i) => {
    const time = utcMs(r?.candidate?.started_at);
    if (!reportDigestOk(r) || !(time <= utcMs(now)) || !isObj(r.subject) || !isObj(r.by_skill?.skills)) {
      warn("report_rejected", `reports[${i}]`);
      return;
    }
    if (!isObj(r.heldout_totals?.candidate)) { warn("report_outdated", `reports[${i}]`); return; }
    // Otherwise a later mock report would hide a measured regression.
    const refusal = reportRefusal(r);
    if (refusal) { warn(refusal, `reports[${i}]`); return; }
    const key = `${r.subject.kind}:${r.subject.id} ${r.kind}`;
    const prev = latest.get(key);
    if (!prev || time > prev.time || (time === prev.time && r.digest > prev.report.digest)) latest.set(key, { time, report: r });
  });
  // The state of a skill comes from the newest run of either kind.
  const newest = new Map();
  for (const x of latest.values()) {
    const key = `${x.report.subject.kind}:${x.report.subject.id}`, prev = newest.get(key);
    if (!prev || x.time > prev.time || (x.time === prev.time && x.report.digest > prev.report.digest)) newest.set(key, x);
  }
  // A later version has been measured: how a re-run of an older one went no longer matters.
  for (const [key, { report: r }] of latest) {
    if (r.kind === "drift" && newest.get(`${r.subject.kind}:${r.subject.id}`).report.subject.candidate_version !== r.subject.candidate_version) latest.delete(key);
  }
  const current = new Set([...newest.values()].map(({ report }) => report.digest));
  const selected = [...latest.values()].map(({ report }) => report).sort((a, b) => ascending(a.digest, b.digest));
  const items = [];
  knowledge.forEach((k, i) => { if (knowledgeOk(k, utcMs(now))) items.push(k); else warn("knowledge_rejected", `knowledge[${i}]`); });
  const kDigest = knowledgeDigest(items);

  const gaps = [];
  const add = (kind, skill, subject, evidence, summary) => {
    const s = skills.get(skill);
    const id = `gap_${sha(canon([kind, skill, subject, evidence])).slice(0, 24)}`;
    gaps.push({
      id, kind, skill, subject, status: "proposed",
      risk: s.risk, dependents: deps.get(skill), priority: RISKS[s.risk] * (1 + deps.get(skill).length) * KINDS[kind],
      evidence, summary,
    });
  };

  // From reports.
  const unregistered = new Set();
  for (const r of selected) {
    const subject = subjectOf(r);
    for (const sk of Object.keys(r.by_skill.skills).sort()) if (!skills.has(sk)) unregistered.add(sk);
    for (const sk of [...skills.keys()].sort()) {
      const c = skillResult(r, sk);
      const path = skillPath(sk);
      const ref = (fields) => ({ type: "report", digest: r.digest, path, ...fields });
      const t = candidateTotals(r, sk);
      if (regressed(c, opts.min_n)) {
        const errors = c.passes_unscored ? `, ${c.passes_unscored} passed before and now have no result` : "";
        add("regressed_skill", sk, subject, [ref(regressionFields(c))],
          `${sk}: ${c.broken} held-out tasks broken and ${c.fixed} fixed for ${subject}${errors} (p ${c.sign_test.p_two_sided}, exploratory)`);
      }
      if (!current.has(r.digest)) continue;
      if (!measuredSkill(r, sk, opts.min_n)) {
        add("unmeasured_skill", sk, subject, [{ type: "absence", searched: "report", digest: r.digest, path, scored: t.scored, excluded: t.excluded, min_n: opts.min_n }],
          `${sk}: ${t.scored} held-out results for ${subject}${t.scored >= opts.min_n ? `, with ${t.excluded} left out` : `, fewer than ${opts.min_n}`}; its state is unknown`);
        continue;
      }
      if (belowTarget(t, opts.min_n, opts.target)) {
        const f = failureFields(t, opts.target);
        add("failing_skill", sk, subject, [ref(f)],
          `${sk}: ${f.k}/${f.n} held-out tasks pass for ${subject}; the 95% upper bound ${f.ci[1]} is below the target ${opts.target}`);
      }
    }
  }
  for (const sk of [...unregistered].sort()) warn("unregistered_skill", sk);

  // From knowledge.
  for (const sk of [...skills.keys()].sort()) {
    const mine = items.filter((k) => k.skills.includes(sk));
    const admitted = mine.filter((k) => k.admitted);
    if (!admitted.length) {
      add("missing_evidence", sk, null, [{ type: "absence", searched: "knowledge", digest: kDigest, skill: sk, admitted_found: 0, unadmitted_found: mine.length }],
        `${sk}: no admitted knowledge item${mine.length ? ` (${mine.length} awaiting admission, which do not count)` : ""}`);
    }
    for (const k of admitted.sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const evidence = staleness(k, now, opts.max_age_days, resolveSource);
      if (evidence) add("stale_knowledge", sk, null, [evidence], `${sk}: admitted item ${k.id} is stale (${evidence.reasons.join(", ")})`);
    }
  }

  gaps.sort((a, b) => b.priority - a.priority || ascending(a.kind, b.kind) || ascending(a.skill, b.skill)
    || ascending(a.subject ?? "", b.subject ?? "") || ascending(a.id, b.id));
  const content = {
    schema: SCHEMA,
    contract: CONTRACT_ID,
    now,
    options: { target: opts.target, min_n: opts.min_n, max_age_days: opts.max_age_days, source_resolution: resolveSource ? "adapter" : "none" },
    inputs: { registry: registry.digest, reports: selected.map((r) => r.digest), knowledge: kDigest },
    gaps,
    warnings,
  };
  return { ok: true, result: { ...content, digest: sha(canon(content)) } };
}

/**
 * Checks that every reference in a result resolves to the inputs and that
 * the copied values and stated absences are true. Returns { ok, problems }.
 */
export function checkCitations(result, { reports = [], knowledge = [], resolveSource = null } = {}) {
  const problems = [];
  const selected = new Set(result.inputs.reports);
  const byDigest = new Map(reports.filter((r) => selected.has(r?.digest) && reportDigestOk(r)).map((r) => [r.digest, r]));
  const items = knowledge.filter((k) => knowledgeOk(k, utcMs(result.now)));
  const byId = new Map(items.map((k) => [k.id, k]));
  const kd = knowledgeDigest(items);
  const { target, min_n, max_age_days, source_resolution } = result.options;
  for (const g of result.gaps) {
    const problem = (reason) => problems.push({ gap: g.id, problem: reason });
    const e = g.evidence?.[0];
    if (!isObj(e) || g.evidence.length !== 1) { problem("invalid_evidence_count"); continue; }
    if (g.kind === "missing_evidence" && e.type === "absence" && e.searched === "knowledge") {
      const mine = items.filter((k) => k.skills.includes(g.skill));
      if (g.subject !== null || e.skill !== g.skill || e.digest !== kd || e.admitted_found !== 0
          || mine.some((k) => k.admitted) || mine.length !== e.unadmitted_found) problem("absence_false");
    } else if (g.kind === "stale_knowledge" && e.type === "knowledge") {
      const k = byId.get(e.id);
      if (g.subject !== null || !k?.admitted || !k.skills.includes(g.skill)) { problem("knowledge_not_in_inputs"); continue; }
      const needsResolver = k.source && source_resolution === "adapter";
      if (needsResolver && typeof resolveSource !== "function") { problem("source_unverified"); continue; }
      const expected = staleness(k, result.now, max_age_days, needsResolver ? resolveSource : null);
      if (canon(e) !== canon(expected)) problem("knowledge_evidence_differs");
    } else if (g.kind === "unmeasured_skill" && e.type === "absence" && e.searched === "report") {
      const r = byDigest.get(e.digest);
      const t = candidateTotals(r, g.skill);
      if (!r || e.path !== skillPath(g.skill) || g.subject !== subjectOf(r) || e.min_n !== min_n
          || e.scored !== t.scored || e.excluded !== t.excluded || measuredSkill(r, g.skill, min_n)) problem("absence_false");
    } else if (["regressed_skill", "failing_skill"].includes(g.kind) && e.type === "report") {
      const r = byDigest.get(e.digest);
      const c = skillResult(r, g.skill), t = candidateTotals(r, g.skill);
      const regression = g.kind === "regressed_skill";
      if (!r || (regression && !c) || reportRefusal(r) || e.path !== skillPath(g.skill) || g.subject !== subjectOf(r)) { problem("report_not_in_inputs"); continue; }
      if (regression ? !regressed(c, min_n) : !belowTarget(t, min_n, target)) {
        problem("report_criterion_not_met");
        continue;
      }
      const expected = { type: "report", digest: r.digest, path: skillPath(g.skill),
        ...(regression ? regressionFields(c) : failureFields(t, target)) };
      for (const key of new Set([...Object.keys(expected), ...Object.keys(e)])) {
        if (canon(expected[key]) !== canon(e[key])) problem(`value_differs:${key}`);
      }
    } else {
      problem("unknown_evidence_type");
    }
  }
  return { ok: problems.length === 0, problems };
}

/** The machine-readable contract (tools/intel/contracts/research-gaps.v1.json). */
export function describe() {
  return {
    $comment: "Generated by tools/intel/eval/gaps.mjs describe(); do not edit by hand. INT-068 (#1136).",
    id: CONTRACT_ID,
    status: STATUS,
    schema: SCHEMA,
    inputs: {
      registry: "intel.skill-registry/1 (tools/intel/eval/skills.mjs)",
      reports: "intel.longitudinal-report/1 (INT-067); digest re-checked; measured runs and a method no weaker than the default only; latest improvement report and latest re-run per subject by UTC instant, then digest",
      knowledge: "items { id, skills, admitted, verified_at, source{kind, system, uri}|null, revision }; only admitted items count",
      resolveSource: "optional adapter (source) -> { status: resolved | pending | unknown, revision? }, shaped like INT-022 crosswalk resolve()",
      now: "caller-supplied ISO time",
    },
    kinds: Object.keys(KINDS),
    kind_weights: KINDS,
    risk_weights: RISKS,
    priority: "risk weight × (1 + transitive dependents) × kind weight; ties by kind, skill, subject, id",
    defaults: DEFAULTS,
    evidence_types: ["report (digest, path, copied values)", "knowledge (id, verified_at, revision, reasons)", "absence (searched, digest, counts)"],
    citation_verification: "one citation per gap; confirms input, gap skill and criterion; source claims require the discovery resolver",
    gap_fields: ["id", "kind", "skill", "subject", "status", "risk", "dependents", "priority", "evidence", "summary"],
    status_values: ["proposed"],
    warning_codes: WARNING_CODES,
  };
}
