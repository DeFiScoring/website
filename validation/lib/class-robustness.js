// Relational robustness checks for class-model features (#250 extension to
// the stablecoin #189/#379, RWA #190/#383 and common-dimension #177/#395
// drafts, and the native #187, protocol-token #188, NFT #192 and derivative
// #191 libraries). Contract: docs/models/stability.md §6.
//
// The #250 checkers in invariants.js test a whole model through its #119
// inputs. Class drafts expose feature functions with their own input shapes
// (venue prices, dossiers, order books), so this file tests them through
// metamorphic relations instead: transform the input in a way that must not
// matter, or must only move the output one way, and compare.
//
// Every check takes a pure function `fn(input)`, a base input and a
// transform. It never throws on a defect in `fn`: failures come back as data,
// so one run reports every violation. Transforms are fixture code. This file
// carries no thresholds of its own, and nothing it reports is a rating.
import { canonicalJson, seededRandom } from "./canonical.js";

const enc = (x) => { try { return canonicalJson(x); } catch { return JSON.stringify(x, (k, v) => (typeof v === "number" && !Number.isFinite(v) ? String(v) : v)); } };
const same = (a, b) => enc(a) === enc(b);
const run = (fn, input) => {
  try { return { out: fn(input) }; } catch (e) { return { error: String(e && e.message || e) }; }
};

/** Fisher–Yates with a seeded generator, so a failure names its seed. */
export function shuffle(list, rand) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/**
 * Core relation: project(fn(base)) and project(fn(variant)) must satisfy
 * `relation` (default: equal). Returns { ok, failures, cells }.
 */
export function checkRelation(fn, base, variants, { project = (x) => x, relation = same, kind = "relation" } = {}) {
  const b = run(fn, base);
  const failures = [], cells = [];
  if (b.error) return { ok: false, failures: [{ kind: "base_threw", error: b.error }], cells };
  const pb = project(b.out);
  for (const { label, input } of variants) {
    const v = run(fn, input);
    const pv = v.error ? undefined : project(v.out);
    const ok = !v.error && relation(pb, pv);
    cells.push({ label, ok });
    if (!ok) failures.push({ kind, label, base: pb, variant: v.error ? { threw: v.error } : pv });
  }
  return { ok: failures.length === 0, failures, cells };
}

/** Order of an unordered collection must not matter. `field` names the list inside the input. */
export function checkPermutationInvariance(fn, base, { get, set, trials = 8, seed = 1, project } = {}) {
  const rand = seededRandom(seed);
  const list = get(base);
  const variants = [{ label: "reversed", input: set(base, [...list].reverse()) }];
  for (let t = 0; t < trials; t++) variants.push({ label: `shuffle#${t}@seed${seed}`, input: set(base, shuffle(list, rand)) });
  return checkRelation(fn, base, variants, { project, kind: "order_dependent" });
}

/** Redelivering an identical record must not change the result (#245 redelivery rule). */
export function checkRedeliveryInvariance(fn, base, { get, set, project } = {}) {
  const list = get(base);
  const variants = list.map((r, i) => ({ label: `duplicate[${i}]`, input: set(base, [...list.slice(0, i + 1), r, ...list.slice(i + 1)]) }));
  return checkRelation(fn, base, variants, { project, kind: "redelivery_changes_result" });
}

/**
 * Point in time: records dated after the evaluation time must be invisible.
 * `future` = [{ label, input }] built by the fixture (append one future record each).
 */
export function checkFutureInvisible(fn, base, future, { project } = {}) {
  return checkRelation(fn, base, future, { project, kind: "future_record_visible" });
}

/**
 * Unit invariance: rescaling every price and the reference together (a
 * different quote unit) must leave unit-free outputs unchanged, within a
 * relative tolerance for floating point. `scale(input, k)` is fixture code.
 */
export function checkScaleInvariance(fn, base, { scale, ks = [0.01, 3, 1000], project, rel = 1e-9 } = {}) {
  const close = (a, b) => {
    if (typeof a === "number" && typeof b === "number") return a === b || Math.abs(a - b) <= rel * Math.max(Math.abs(a), Math.abs(b), 1e-12);
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => close(x, b[i]));
    if (a && b && typeof a === "object" && typeof b === "object") {
      const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
      return same(ka, kb) && ka.every((k) => close(a[k], b[k]));
    }
    return same(a, b);
  };
  return checkRelation(fn, base, ks.map((k) => ({ label: `x${k}`, input: scale(base, k) })), { project, relation: close, kind: "unit_dependent" });
}

/**
 * Monotone response: along `steps` (inputs ordered by increasing stress, or
 * by a later clock with no new evidence), `score(output)` must never decrease.
 * Score is fixture code: an ordinal over states, or a severity.
 */
export function checkMonotone(fn, steps, { score, kind = "not_monotone" } = {}) {
  const failures = [], cells = [];
  let prev = -Infinity, prevLabel = null;
  for (const { label, input } of steps) {
    const r = run(fn, input);
    if (r.error) { failures.push({ kind: "threw", label, error: r.error }); continue; }
    const s = score(r.out);
    cells.push({ label, score: s });
    if (s < prev) failures.push({ kind, from: prevLabel, to: label, before: prev, after: s });
    prev = s; prevLabel = label;
  }
  return { ok: failures.length === 0, failures, cells };
}

/**
 * Run a named suite of cases and split failures into known (listed in a
 * findings file with a reference) and new. A known finding that no longer
 * reproduces is reported as resolved, not as an error.
 */
export function triage(results, known = []) {
  const knownIds = new Map(known.map((k) => [k.id, k]));
  const out = { passed: [], known: [], resolved: [], unexpected: [] };
  for (const [id, r] of Object.entries(results)) {
    if (r.ok) (knownIds.has(id) ? out.resolved : out.passed).push(id);
    else (knownIds.has(id) ? out.known : out.unexpected).push({ id, failures: r.failures.slice(0, 3) });
  }
  for (const k of known) if (!(k.id in results)) out.resolved.push(`${k.id} (case not run)`);
  return out;
}
