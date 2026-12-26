/* Property checking, shrinking and counterexample register (INT-046, DeFiScoring/website#1114).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 *
 * checkProperty runs a property on `runs` generated cases from one seed. Each
 * case draws from its own generator stream, seeded by caseSeed(seed, index),
 * so a single case replays from (seed, case_index) alone, whatever ran before.
 *
 * Conditional properties: `assume(input)` returning false, or the property
 * returning { discard: true, reason }, discards a case. Discards are counted
 * per reason and reported. A run whose discard ratio exceeds maxDiscardRatio,
 * or that cannot reach `runs` tested cases within maxCases, FAILS: a property
 * that is almost never applicable gives false confidence, not a pass.
 *
 * A property returns true / { ok: true } (pass), false / { ok: false, reason }
 * (fail), or { ok: true, known_divergence: "<id>", detail } for an input in a
 * documented divergence of the system under test (counted and reported, never
 * silently passed). A thrown error is a failure.
 *
 * Shrinking is greedy and structural: numbers and BigInts toward 0 and 1,
 * decimal strings toward "0", "1", fewer fractional digits and a smaller
 * integer part, arrays by dropping elements, objects field by field. A
 * candidate is accepted only when it still satisfies assume() and still fails.
 * The result is a local minimum, not a global one.
 *
 * Pure apart from calling the injected property: no I/O, no clock.
 */
import { caseSeed, mulberry32 } from "./prng.js";

export const PROPERTY_VERSION = "1";
export const REGISTER_SCHEMA = "intel.financial-counterexamples/1";
export const DEFAULTS = Object.freeze({ runs: 200, maxDiscardRatio: 0.5, maxShrinkAttempts: 2000 });
export const FAILURES = Object.freeze({
  COUNTEREXAMPLE: "counterexample", TOO_MANY_DISCARDS: "too_many_discards", TOO_FEW_CASES: "too_few_cases",
  TOO_MANY_EXAMPLE_DISCARDS: "too_many_example_discards", DISCARD_BUDGET: "discard_budget_exceeded",
});
/* Where a counterexample came from. Register entries written by hand use "example". */
export const SOURCES = Object.freeze(["random", "example"]);
export const REGISTER_STATUSES = Object.freeze(["open", "known_divergence", "fixed"]);

// ---------------------------------------------------------------- JSON-safe values

/**
 * Lossless JSON form for generated inputs:
 *   BigInt            -> { "$bigint": "<digits>" }
 *   -0, NaN, ±Infinity -> { "$num": "-0" | "NaN" | "Infinity" | "-Infinity" }
 *   an object key that starts with "$" is escaped with one more "$" ("$bigint" -> "$$bigint"),
 *   so a user object can never be mistaken for a tag.
 * Not preserved (documented limitation): undefined values and object
 * fields set to undefined (dropped by JSON), functions, symbols, Maps, Sets,
 * Dates and prototypes. Generated inputs use none of them.
 */
export function encode(v) {
  if (typeof v === "bigint") return { $bigint: v.toString() };
  if (typeof v === "number" && (Object.is(v, -0) || !Number.isFinite(v))) return { $num: Object.is(v, -0) ? "-0" : String(v) };
  if (Array.isArray(v)) return v.map(encode);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.startsWith("$") ? "$" + k : k, encode(x)]));
  return v;
}
const NUMS = { "-0": -0, NaN: NaN, Infinity: Infinity, "-Infinity": -Infinity };
export function decode(v) {
  if (Array.isArray(v)) return v.map(decode);
  if (v && typeof v === "object") {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === "$bigint" && typeof v.$bigint === "string") return BigInt(v.$bigint);
    if (keys.length === 1 && keys[0] === "$num" && v.$num in NUMS) return NUMS[v.$num];
    return Object.fromEntries(keys.map((k) => [k.startsWith("$$") ? k.slice(1) : k, decode(v[k])]));
  }
  return v;
}

// ---------------------------------------------------------------- outcomes

/** Normalise what a property returned (or threw) to { status, reason, divergence, detail }. */
export function evaluate(prop, input) {
  let r;
  try { r = prop(input); } catch (e) { return { status: "fail", reason: `threw: ${e?.message ?? String(e)}` }; }
  if (r === true) return { status: "pass" };
  if (r === false || r == null) return { status: "fail", reason: r == null ? "property returned nothing" : "property returned false" };
  if (typeof r === "object") {
    if (r.discard) return { status: "discard", reason: String(r.reason ?? "discarded") };
    const tags = Array.isArray(r.tags) ? r.tags.map(String) : [];
    if (r.ok === true && r.known_divergence) return { status: "divergence", divergence: String(r.known_divergence), detail: r.detail ?? null, tags };
    if (r.ok === true) return { status: "pass", tags };
    return { status: "fail", reason: String(r.reason ?? "property failed"), detail: r.detail ?? null };
  }
  return { status: "fail", reason: `property returned ${typeof r}` };
}

// ---------------------------------------------------------------- shrinking

const DEC = /^(-)?(\d+)(?:\.(\d+))?$/;
/** BigInt candidates toward 0: 0, then v − d for d = v/2, v/4, …, 1 (logarithmic approach to a boundary). */
function* towardZero(v) {
  if (v === 0n) return;
  yield 0n;
  const neg = v < 0n, a = neg ? -v : v;
  for (let d = a / 2n; d > 0n; d /= 2n) yield neg ? -(a - d) : a - d;
  if (a > 1n) yield neg ? -(a - 1n) : a - 1n;
}
/** Smaller candidates for one value, simplest first. */
export function* shrinkValue(v) {
  if (typeof v === "bigint") { yield* towardZero(v); return; }
  if (typeof v === "number" && Number.isSafeInteger(v)) { for (const c of towardZero(BigInt(v))) yield Number(c); return; }
  if (v === true) { yield false; return; }
  if (typeof v === "string") {
    const m = DEC.exec(v);
    if (!m) return;
    const [, neg = "", int, frac = ""] = m;
    const seen = new Set([v]);
    const fresh = (x) => (seen.has(x) ? false : (seen.add(x), true));
    const cands = ["0", "1", neg ? `${int}${frac ? "." + frac : ""}` : null, frac ? `${neg}${int}` : null, frac.length > 1 ? `${neg}${int}.${frac.slice(0, -1)}` : null];
    for (const c of cands) if (c != null && fresh(c)) yield c;
    for (const c of towardZero(BigInt(int))) { const x = `${neg && c ? neg : ""}${c}${frac ? "." + frac : ""}`; if (fresh(x)) yield x; }
    return;
  }
  if (Array.isArray(v)) {
    for (let i = v.length - 1; i >= 0; i--) yield [...v.slice(0, i), ...v.slice(i + 1)];
    for (let i = 0; i < v.length; i++) for (const c of shrinkValue(v[i])) yield [...v.slice(0, i), c, ...v.slice(i + 1)];
    return;
  }
  if (v && typeof v === "object") {
    for (const k of Object.keys(v)) for (const c of shrinkValue(v[k])) yield { ...v, [k]: c };
  }
}

/** Greedy shrink of a failing input. Returns { value, steps, attempts, exhausted }. */
export function shrinkInput(input, { prop, assume = () => true, shrink = shrinkValue, maxAttempts = DEFAULTS.maxShrinkAttempts } = {}) {
  let current = input, steps = 0, attempts = 0, improved = true;
  while (improved && attempts < maxAttempts) {
    improved = false;
    for (const c of shrink(current)) {
      if (++attempts > maxAttempts) break;
      let ok;
      try { ok = assume(c); } catch { ok = false; }
      if (!ok) continue;
      if (evaluate(prop, c).status === "fail") { current = c; steps++; improved = true; break; }
    }
  }
  return { value: current, steps, attempts: Math.min(attempts, maxAttempts), exhausted: attempts >= maxAttempts };
}

// ---------------------------------------------------------------- running

/** The input of case `case_index` under `seed`: deterministic replay. */
export function replay({ gen, seed, case_index }) {
  return gen(mulberry32(caseSeed(seed, case_index)));
}

/**
 * Run one property.
 *   name, gen (rnd => input), prop (input => result), runs, seed (uint32),
 *   assume (input => boolean), shrink (value => iterable of candidates),
 *   examples (explicit inputs checked before the random cases),
 *   maxDiscardRatio, maxCases (default runs × 10), maxShrinkAttempts,
 *   maxExampleDiscardRatio (default maxDiscardRatio; examples are counted apart
 *   from random cases), discardBudgets ({ [reason]: max ratio of random cases },
 *   tested as a one-sided binomial bound at BUDGET_ALPHA, see overBudgetCount).
 * A passing result may carry tags ({ ok: true, tags: [...] }): they are counted
 * in report.tags, e.g. to show that a boundary was reached.
 * Returns the report described in tools/intel/contracts/financial-invariants.v1.json.
 */
export function checkProperty({ name, gen, prop, runs = DEFAULTS.runs, seed, assume = () => true, shrink = shrinkValue,
  examples = [], maxDiscardRatio = DEFAULTS.maxDiscardRatio, maxCases, maxShrinkAttempts = DEFAULTS.maxShrinkAttempts,
  maxExampleDiscardRatio = maxDiscardRatio, discardBudgets = {} } = {}) {
  if (typeof name !== "string" || !name) throw new TypeError("checkProperty: name");
  if (typeof gen !== "function" || typeof prop !== "function") throw new TypeError("checkProperty: gen and prop must be functions");
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new TypeError("checkProperty: seed must be a uint32");
  if (!Number.isSafeInteger(runs) || runs < 1) throw new TypeError("checkProperty: runs must be a positive integer");
  const limit = maxCases ?? runs * 10;
  const report = {
    property: name, seed, runs_requested: runs, passed: 0, discarded: 0, cases: 0, discard_ratio: 0, max_discard_ratio: maxDiscardRatio,
    examples_checked: 0, examples_discarded: 0, example_discard_reasons: {}, discard_reasons: {}, known_divergences: {}, divergence_samples: {}, tags: {},
    ok: true, failure: null, counterexample: null, failure_detail: null,
  };
  let inExamples = false;
  const discard = (reason) => {
    if (inExamples) { report.examples_discarded++; report.example_discard_reasons[reason] = (report.example_discard_reasons[reason] || 0) + 1; return; }
    report.discarded++; report.discard_reasons[reason] = (report.discard_reasons[reason] || 0) + 1;
  };
  const safeAssume = (x) => { try { return !!assume(x); } catch { return false; } };
  const fail = (input, case_index, source, r) => {
    const s = shrinkInput(input, { prop, assume: safeAssume, shrink, maxAttempts: maxShrinkAttempts });
    const after = evaluate(prop, s.value);
    report.ok = false;
    report.failure = FAILURES.COUNTEREXAMPLE;
    report.counterexample = {
      property: name, seed, case_index, source, input: encode(input), shrunk: encode(s.value),
      error: r.reason, shrunk_error: after.reason ?? r.reason, shrink_steps: s.steps, shrink_exhausted: s.exhausted,
    };
    return report;
  };
  const one = (input, case_index, source) => {
    if (!safeAssume(input)) { discard("assume"); return null; }
    const r = evaluate(prop, input);
    if (r.status === "discard") { discard(r.reason); return null; }
    if (r.status === "fail") return fail(input, case_index, source, r);
    if (r.status === "divergence") {
      report.known_divergences[r.divergence] = (report.known_divergences[r.divergence] || 0) + 1;
      if (!report.divergence_samples[r.divergence]) report.divergence_samples[r.divergence] = { case_index, source, input: encode(input), detail: r.detail ?? null };
    }
    for (const t of r.tags || []) report.tags[t] = (report.tags[t] || 0) + 1;
    report.passed++;
    return null;
  };
  inExamples = true;
  for (let j = 0; j < examples.length; j++) {
    report.examples_checked++;
    if (one(examples[j], j, "example")) return report;
  }
  inExamples = false;
  if (examples.length && report.examples_discarded / examples.length > maxExampleDiscardRatio) {
    report.ok = false; report.failure = FAILURES.TOO_MANY_EXAMPLE_DISCARDS;
    report.failure_detail = { examples_discarded: report.examples_discarded, examples: examples.length, max: maxExampleDiscardRatio };
    return report;
  }
  const passedBefore = report.passed, discardedBefore = report.discarded;
  let i = 0;
  for (; i < limit && report.passed - passedBefore < runs; i++) {
    if (one(replay({ gen, seed, case_index: i }), i, "random")) { report.cases = i + 1; return finish(report, discardedBefore); }
  }
  report.cases = i;
  finish(report, discardedBefore);
  const overBudget = Object.entries(discardBudgets).filter(([k, max]) => overBudgetCount(report.discard_reasons[k] || 0, report.cases, max));
  if (report.discard_ratio > maxDiscardRatio) { report.ok = false; report.failure = FAILURES.TOO_MANY_DISCARDS; }
  else if (overBudget.length) { report.ok = false; report.failure = FAILURES.DISCARD_BUDGET; report.failure_detail = Object.fromEntries(overBudget.map(([k, max]) => [k, { ratio: report.discard_reasons[k] / report.cases, max, count: report.discard_reasons[k], cases: report.cases, p_value: binomialUpperTail(report.discard_reasons[k], report.cases, max) }])); }
  else if (report.passed - passedBefore < runs) { report.ok = false; report.failure = FAILURES.TOO_FEW_CASES; }
  return report;
}
/* Significance level of a per-reason discard budget: one false alarm in 1000 runs of a property whose true rate is at the budget. */
export const BUDGET_ALPHA = 0.001;
/**
 * P(X >= k) for X ~ Binomial(n, p), summed in log space (exact enough for the
 * case counts a property run produces).
 */
export function binomialUpperTail(k, n, p) {
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const lf = [0];
  for (let i = 1; i <= n; i++) lf[i] = lf[i - 1] + Math.log(i);
  let sum = 0;
  for (let i = k; i <= n; i++) sum += Math.exp(lf[n] - lf[i] - lf[n - i] + i * Math.log(p) + (n - i) * Math.log1p(-p));
  return Math.min(1, sum);
}
/**
 * A reason is over its budget `max` (a share of the random cases) when its
 * count is above max·cases AND that count would be unlikely (p < BUDGET_ALPHA)
 * if the reason's true rate were max. A plain ratio test fails small runs by
 * chance: 3 discards in 24 cases is 12.5% against a 10% budget, yet happens
 * often at a true rate of 3%.
 */
export function overBudgetCount(count, cases, max) {
  if (!cases || count <= max * cases) return false;
  return binomialUpperTail(count, cases, max) < BUDGET_ALPHA;
}
function finish(report, discardedBefore) {
  report.discard_ratio = report.cases ? (report.discarded - discardedBefore) / report.cases : 0;
  return report;
}

// ---------------------------------------------------------------- counterexample register

/** A register entry from a counterexample record. */
export function toRegisterEntry(cx, { id, status = "open", reason = "", divergence_id = null, sut = null } = {}) {
  return { id, property: cx.property, status, divergence_id, reason, sut, seed: cx.seed, case_index: cx.case_index, source: cx.source, input: cx.shrunk ?? cx.input, error: cx.shrunk_error ?? cx.error };
}

/**
 * Problems with a register: [] when it is well formed. With a catalogue
 * ({ properties: { [id]: { known_divergences: [...] } }, divergences: { [id]: ... } })
 * every property and divergence id must exist there, and a known_divergence
 * entry's divergence must be one its property declares.
 */
export function validateRegister(reg, catalogue = null) {
  const p = [];
  if (!reg || reg.schema !== REGISTER_SCHEMA) p.push(`schema must be ${REGISTER_SCHEMA}`);
  if (!Array.isArray(reg?.entries)) { p.push("entries must be an array"); return p; }
  const ids = new Set();
  for (const [i, e] of reg.entries.entries()) {
    const at = `entries[${i}]`;
    if (typeof e.id !== "string" || !e.id) p.push(`${at}.id`);
    else if (ids.has(e.id)) p.push(`${at}.id duplicate ${e.id}`); else ids.add(e.id);
    if (typeof e.property !== "string" || !e.property) p.push(`${at}.property`);
    if (!REGISTER_STATUSES.includes(e.status)) p.push(`${at}.status`);
    if (e.status === "known_divergence" && !(typeof e.divergence_id === "string" && e.divergence_id)) p.push(`${at}.divergence_id required for known_divergence`);
    if (e.status !== "known_divergence" && e.divergence_id != null) p.push(`${at}.divergence_id only for known_divergence`);
    if (typeof e.reason !== "string" || !e.reason) p.push(`${at}.reason`);
    if (!("input" in e)) p.push(`${at}.input`);
    if (e.source != null && !SOURCES.includes(e.source)) p.push(`${at}.source must be one of ${SOURCES.join(", ")}`);
    if (e.seed != null && !(Number.isInteger(e.seed) && e.seed >= 0 && e.seed <= 0xffffffff)) p.push(`${at}.seed must be null or a uint32`);
    if (e.case_index != null && !(Number.isInteger(e.case_index) && e.case_index >= 0)) p.push(`${at}.case_index must be null or a non-negative integer`);
    if (catalogue) {
      const spec = catalogue.properties?.[e.property];
      if (!spec) p.push(`${at}.property ${e.property} is not in the catalogue`);
      if (e.divergence_id != null && !catalogue.divergences?.[e.divergence_id]) p.push(`${at}.divergence_id ${e.divergence_id} is not a documented divergence`);
      else if (spec && e.divergence_id != null && !(spec.known_divergences || []).includes(e.divergence_id)) p.push(`${at}.divergence_id ${e.divergence_id} is not declared by ${e.property}`);
    }
  }
  return p;
}

/**
 * Replay every register entry against its property: properties is
 * { [property]: { prop, assume? } }. Expectations by status:
 *   fixed            the property passes (a regression case);
 *   known_divergence the property still reports that divergence id; a clean
 *                    pass means the divergence is resolved and the register
 *                    must be updated, which is reported as not ok;
 *   open             the property still fails (an unresolved finding).
 * Returns [{ id, property, status, observed, ok, detail }].
 */
export function replayRegister(reg, properties) {
  const out = [];
  for (const e of reg.entries) {
    const p = properties[e.property];
    if (!p) { out.push({ id: e.id, property: e.property, status: e.status, observed: "missing_property", ok: false, detail: null }); continue; }
    const input = decode(e.input);
    const applicable = (() => { try { return p.assume ? !!p.assume(input) : true; } catch { return false; } })();
    const r = applicable ? evaluate(p.prop, input) : { status: "discard", reason: "assume" };
    const observed = r.status === "divergence" ? `divergence:${r.divergence}` : r.status;
    const ok = e.status === "fixed" ? r.status === "pass"
      : e.status === "known_divergence" ? r.status === "divergence" && r.divergence === e.divergence_id
        : r.status === "fail";
    out.push({ id: e.id, property: e.property, status: e.status, observed, ok, detail: r.reason ?? r.detail ?? null });
  }
  return out;
}
