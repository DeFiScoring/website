// Skill registry shared by research-gap discovery (INT-068, #1136) and the
// curriculum (INT-069, #1137).
//
//   { schema: "intel.skill-registry/1", skills: [{ skill, risk, prerequisites }], digest }
//
// Prerequisites form a directed acyclic graph over registered skills. Pure.
import { createHash } from "node:crypto";

export const SCHEMA = "intel.skill-registry/1";
export const RISKS = Object.freeze({ high: 3, medium: 2, low: 1 });
const SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const sha = (s) => createHash("sha256").update(s).digest("hex");
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const exactKeys = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));

const content = (r) => ({ schema: SCHEMA, skills: [...r.skills].map((s) => ({ ...s, prerequisites: [...s.prerequisites].sort() })).sort((a, b) => (a.skill < b.skill ? -1 : 1)) });
/** Seals a registry: sorts skills and prerequisites and sets its digest. */
export function sealRegistry(r) { const c = content(r); return { ...c, digest: sha(canon(c)) }; }

/**
 * Checks a registry. Returns { ok, code, detail } with code one of
 * registry_malformed, registry_digest_mismatch, duplicate_skill,
 * unknown_prerequisite, prerequisite_cycle.
 */
export function checkRegistry(r) {
  if (!exactKeys(r, ["schema", "skills", "digest"]) || r.schema !== SCHEMA || !Array.isArray(r.skills) || !r.skills.length || r.skills.length > 10_000) return { ok: false, code: "registry_malformed" };
  for (const s of r.skills) {
    if (!exactKeys(s, ["skill", "risk", "prerequisites"]) || !SLUG.test(s.skill) || !Object.hasOwn(RISKS, s.risk) || !Array.isArray(s.prerequisites) || !s.prerequisites.every((p) => SLUG.test(p))) return { ok: false, code: "registry_malformed" };
    if (new Set(s.prerequisites).size !== s.prerequisites.length || s.prerequisites.includes(s.skill)) return { ok: false, code: "prerequisite_cycle", detail: s.skill };
  }
  const names = new Set(r.skills.map((s) => s.skill));
  if (names.size !== r.skills.length) return { ok: false, code: "duplicate_skill" };
  for (const s of r.skills) for (const p of s.prerequisites) if (!names.has(p)) return { ok: false, code: "unknown_prerequisite", detail: `${s.skill}->${p}` };
  if (r.digest !== sha(canon(content(r)))) return { ok: false, code: "registry_digest_mismatch" };
  if (!topoOrder(r)) return { ok: false, code: "prerequisite_cycle" };
  return { ok: true, code: null };
}

/** Skills in prerequisite order (prerequisites first, ties by name); null when there is a cycle. */
export function topoOrder(r) {
  const pre = new Map(r.skills.map((s) => [s.skill, new Set(s.prerequisites)]));
  const out = [];
  const done = new Set();
  while (out.length < pre.size) {
    const ready = [...pre.keys()].filter((k) => !done.has(k) && [...pre.get(k)].every((p) => done.has(p))).sort();
    if (!ready.length) return null;
    for (const k of ready) { done.add(k); out.push(k); }
  }
  return out;
}

/** Transitive dependents of each skill: the skills that need it, directly or not. */
export function dependents(r) {
  const direct = new Map(r.skills.map((s) => [s.skill, []]));
  for (const s of r.skills) for (const p of s.prerequisites) direct.get(p).push(s.skill);
  const out = new Map();
  for (const k of direct.keys()) {
    const seen = new Set(), stack = [...direct.get(k)];
    while (stack.length) { const x = stack.pop(); if (!seen.has(x)) { seen.add(x); stack.push(...direct.get(x)); } }
    out.set(k, [...seen].sort());
  }
  return out;
}

/** Transitive prerequisites of one skill. */
export function prerequisitesOf(r, skill) {
  const m = new Map(r.skills.map((s) => [s.skill, s.prerequisites]));
  const seen = new Set(), stack = [...(m.get(skill) || [])];
  while (stack.length) { const x = stack.pop(); if (!seen.has(x)) { seen.add(x); stack.push(...(m.get(x) || [])); } }
  return [...seen].sort();
}
