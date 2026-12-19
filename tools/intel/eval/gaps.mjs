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
//   failing_skill     a report shows a skill's held-out pass rate confidently
//                     below target: the Wilson upper bound is under `target`,
//                     with at least `min_n` tasks
//   unmeasured_skill  a registered skill with fewer than `min_n` held-out
//                     tasks in a subject's latest report: its state is unknown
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
import { REPORT_SCHEMA } from "./longitudinal.mjs";
import { checkRegistry, dependents, RISKS } from "./skills.mjs";

export const CONTRACT_ID = "intel.research-gaps.v1";
export const SCHEMA = "intel.research-gaps/1";
export const STATUS = "provisional";
export const KINDS = Object.freeze({ regressed_skill: 4, failing_skill: 3, missing_evidence: 2, stale_knowledge: 1, unmeasured_skill: 1 });
export const DEFAULTS = Object.freeze({ target: 0.8, min_n: 20, max_age_days: 90 });
export const WARNING_CODES = Object.freeze(["report_rejected", "knowledge_rejected", "unregistered_skill"]);

const sha = (s) => createHash("sha256").update(s).digest("hex");
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const exactKeys = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DAY = 86_400_000;

/** True when a report's digest matches its content (INT-067 digests). */
export function reportDigestOk(r) {
  if (!isObj(r) || r.schema !== REPORT_SCHEMA || typeof r.digest !== "string") return false;
  const { digest, ...content } = r;
  return sha(canon(content)) === digest;
}

function knowledgeOk(k) {
  if (!exactKeys(k, ["id", "skills", "admitted", "verified_at", "source", "revision"])) return false;
  if (!SLUG.test(k.id) || !Array.isArray(k.skills) || !k.skills.length || !k.skills.every((s) => SLUG.test(s)) || typeof k.admitted !== "boolean") return false;
  if (!(k.verified_at === null || ISO.test(k.verified_at))) return false;
  if (!(k.source === null || (exactKeys(k.source, ["kind", "system", "uri"]) && Object.values(k.source).every((v) => typeof v === "string" && v.length > 0 && v.length <= 512)))) return false;
  return k.revision === null || (typeof k.revision === "string" && k.revision.length > 0 && k.revision.length <= 128);
}

/** Digest of the knowledge set, as cited by absence evidence. */
export const knowledgeDigest = (items) => sha(canon([...items].sort((a, b) => (a.id < b.id ? -1 : 1))));

/**
 * Discovers gaps. Returns { ok: true, result } or { ok: false, code } when
 * the registry or the arguments are unusable.
 */
export function discover({ registry, reports = [], knowledge = [], now, resolveSource = null, ...options } = {}) {
  const opts = { ...DEFAULTS, ...options };
  const rc = checkRegistry(registry);
  if (!rc.ok) return { ok: false, code: rc.code };
  if (typeof now !== "string" || !ISO.test(now) || !Array.isArray(reports) || !Array.isArray(knowledge)) return { ok: false, code: "malformed" };
  if (!(opts.target > 0 && opts.target <= 1) || !Number.isInteger(opts.min_n) || opts.min_n < 1 || !(opts.max_age_days > 0)) return { ok: false, code: "malformed" };
  if (resolveSource !== null && typeof resolveSource !== "function") return { ok: false, code: "malformed" };

  const skills = new Map(registry.skills.map((s) => [s.skill, s]));
  const deps = dependents(registry);
  const warnings = [];
  const warn = (code, ref) => warnings.push({ code, ref });

  // Latest valid report per subject (by candidate start time, then digest).
  const latest = new Map();
  reports.forEach((r, i) => {
    if (!reportDigestOk(r)) { warn("report_rejected", `reports[${i}]`); return; }
    const key = `${r.subject.kind}:${r.subject.id}`;
    const prev = latest.get(key);
    if (!prev || r.candidate.started_at > prev.candidate.started_at || (r.candidate.started_at === prev.candidate.started_at && r.digest > prev.digest)) latest.set(key, r);
  });
  const items = [];
  knowledge.forEach((k, i) => { if (knowledgeOk(k)) items.push(k); else warn("knowledge_rejected", `knowledge[${i}]`); });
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
  for (const r of [...latest.values()].sort((a, b) => (a.digest < b.digest ? -1 : 1))) {
    const subject = `${r.subject.kind}:${r.subject.id}@${r.subject.candidate_version}`;
    const per = r.by_skill.skills;
    for (const sk of Object.keys(per).sort()) if (!skills.has(sk)) unregistered.add(sk);
    for (const sk of [...skills.keys()].sort()) {
      const c = per[sk];
      const ref = (fields) => ({ type: "report", digest: r.digest, path: `by_skill.skills.${sk}`, ...fields });
      if (!c || c.pairs < opts.min_n) {
        add("unmeasured_skill", sk, subject, [{ type: "absence", searched: "report", digest: r.digest, path: `by_skill.skills.${sk}`, pairs: c ? c.pairs : 0, min_n: opts.min_n }],
          `${sk}: ${c ? c.pairs : 0} held-out pairs for ${subject}, fewer than ${opts.min_n}; its state is unknown`);
        continue;
      }
      if (c.verdict === "regressed") {
        add("regressed_skill", sk, subject, [ref({ verdict: c.verdict, fixed: c.fixed, broken: c.broken, broken_tasks: c.broken_tasks, p_two_sided: c.sign_test.p_two_sided, exploratory: true })],
          `${sk}: ${c.broken} held-out tasks broken and ${c.fixed} fixed for ${subject} (p ${c.sign_test.p_two_sided}, exploratory)`);
      }
      if (c.candidate.n >= opts.min_n && c.candidate.ci && c.candidate.ci[1] < opts.target) {
        add("failing_skill", sk, subject, [ref({ k: c.candidate.k, n: c.candidate.n, ci: c.candidate.ci, target: opts.target })],
          `${sk}: ${c.candidate.k}/${c.candidate.n} held-out tasks pass for ${subject}; the 95% upper bound ${c.candidate.ci[1]} is below the target ${opts.target}`);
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
      const reasons = [];
      const ev = { type: "knowledge", id: k.id, verified_at: k.verified_at, revision: k.revision };
      if (k.verified_at === null) reasons.push("never_verified");
      else if (Date.parse(now) - Date.parse(k.verified_at) > opts.max_age_days * DAY) reasons.push("age");
      if (k.source && resolveSource) {
        const res = resolveSource(k.source);
        const status = isObj(res) && ["resolved", "pending", "unknown"].includes(res.status) ? res.status : "unknown";
        ev.source_status = status;
        if (status === "resolved") {
          if (typeof res.revision === "string" && k.revision !== null && res.revision !== k.revision) { reasons.push("source_superseded"); ev.current_revision = res.revision; }
        } else reasons.push("source_unresolved");
      }
      if (reasons.length) {
        ev.reasons = reasons;
        add("stale_knowledge", sk, null, [ev], `${sk}: admitted item ${k.id} is stale (${reasons.join(", ")})`);
      }
    }
  }

  gaps.sort((a, b) => b.priority - a.priority || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || (a.skill < b.skill ? -1 : a.skill > b.skill ? 1 : 0) || ((a.subject ?? "") < (b.subject ?? "") ? -1 : 1) || (a.id < b.id ? -1 : 1));
  const content = {
    schema: SCHEMA,
    contract: CONTRACT_ID,
    now,
    options: { target: opts.target, min_n: opts.min_n, max_age_days: opts.max_age_days, source_resolution: resolveSource ? "adapter" : "none" },
    inputs: { registry: registry.digest, reports: [...latest.values()].map((r) => r.digest).sort(), knowledge: kDigest },
    gaps,
    warnings,
  };
  return { ok: true, result: { ...content, digest: sha(canon(content)) } };
}

/**
 * Checks that every reference in a result resolves to the inputs and that
 * the copied values and stated absences are true. Returns { ok, problems }.
 */
export function checkCitations(result, { reports = [], knowledge = [] } = {}) {
  const problems = [];
  const byDigest = new Map(reports.filter(reportDigestOk).map((r) => [r.digest, r]));
  const items = knowledge.filter(knowledgeOk);
  const byId = new Map(items.map((k) => [k.id, k]));
  const kd = knowledgeDigest(items);
  const at = (obj, path) => path.split(".").reduce((o, p) => (o == null ? undefined : o[p]), obj);
  for (const g of result.gaps) {
    for (const e of g.evidence) {
      if (e.type === "report") {
        const r = byDigest.get(e.digest);
        const c = r && at(r, e.path);
        if (!c) { problems.push({ gap: g.id, problem: "report_not_in_inputs" }); continue; }
        for (const [k, v] of Object.entries(e)) {
          if (["type", "digest", "path", "target", "exploratory"].includes(k)) continue;
          const actual = { k: c.candidate.k, n: c.candidate.n, ci: c.candidate.ci, verdict: c.verdict, fixed: c.fixed, broken: c.broken, broken_tasks: c.broken_tasks, p_two_sided: c.sign_test.p_two_sided }[k];
          if (canon(actual) !== canon(v)) problems.push({ gap: g.id, problem: `value_differs:${k}` });
        }
      } else if (e.type === "knowledge") {
        const k = byId.get(e.id);
        if (!k || !k.admitted || k.verified_at !== e.verified_at || k.revision !== e.revision) problems.push({ gap: g.id, problem: "knowledge_not_in_inputs" });
      } else if (e.type === "absence" && e.searched === "knowledge") {
        const mine = items.filter((k) => k.skills.includes(e.skill));
        if (e.digest !== kd || mine.filter((k) => k.admitted).length !== e.admitted_found || mine.length !== e.unadmitted_found) problems.push({ gap: g.id, problem: "absence_false" });
      } else if (e.type === "absence" && e.searched === "report") {
        const r = byDigest.get(e.digest);
        const c = r && at(r, e.path);
        if (!r || (c ? c.pairs : 0) !== e.pairs) problems.push({ gap: g.id, problem: "absence_false" });
      } else problems.push({ gap: g.id, problem: "unknown_evidence_type" });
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
      reports: "intel.longitudinal-report/1 (INT-067); digest re-checked; latest per subject",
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
    gap_fields: ["id", "kind", "skill", "subject", "status", "risk", "dependents", "priority", "evidence", "summary"],
    status_values: ["proposed"],
    warning_codes: WARNING_CODES,
  };
}
