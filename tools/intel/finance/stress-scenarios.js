/* Stress scenario specification and seeded small-network generator (INT-047, DeFiScoring/website#1115).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 *
 * A scenario is
 *   { id, family, seed, params, assumptions[], expected, expected_sha256,
 *     provenance, status: "synthetic" }
 * family is contagion, liquidity or solvency (./stress-oracles.js). params
 * follow PARAM_FIELDS and the bounds in BOUNDS (3–8 nodes, non-negative exact
 * values ≤ 1e12, ≤ 18 decimal places). assumptions[] lists, explicitly and in
 * full, the vocabulary entries the family's rules rest on (FAMILY_ASSUMPTIONS).
 * expected is derived independently of the engines it is used to check: by
 * hand for the canonical cases (docs/intel/stress-benchmarks.md) and by the
 * exact oracles in ./stress-oracles.js for the seeded cases, pinned with a
 * SHA-256 of the canonical JSON of { family, params, expected }.
 *
 * Generators reuse the seeded PRNG and generators of ./prng.js (#1114): a
 * scenario replays from (family, seed) alone. They are `rnd => params`, so
 * they plug into checkProperty (./property.js) unchanged.
 *
 * The numerical reference is injected (REFERENCE_INTERFACE): the default is
 * ./stress-oracles.js, PROVISIONAL UNTIL DeFiScoring/website#1112 (INT-044)
 * supplies the qualified one. Chain-state scenario sources are injected
 * (FIXTURE_INTERFACE), PROVISIONAL UNTIL DeFiScoring/website#1113 (INT-045);
 * only synthetic sources exist today, and a non-synthetic one is refused.
 *
 * Synthetic benchmarks with no predictive claim: nothing here is a
 * probability, a forecast or an expected loss.
 */
import { createHash } from "node:crypto";
import { G, mulberry32, caseSeed, formatScaled } from "./prng.js";
import { FAMILIES, BOUNDS, PARAM_FIELDS, ORACLES_VERSION, validateParams, runOracle, ORACLES } from "./stress-oracles.js";

export const SCENARIOS_VERSION = "stress-scenarios/1";
export const SCENARIO_SCHEMA = "intel.stress-scenario/1";
export const BENCHMARK_SCHEMA = "intel.stress-benchmarks/1";
export const STATUSES = Object.freeze(["synthetic"]);
export const DERIVATIONS = Object.freeze(["hand", "oracle"]);
export const DEFAULT_SEED = 1115;
export { FAMILIES, BOUNDS, PARAM_FIELDS };

/** Assumption vocabulary: every rule a family's expected outcome rests on. */
export const ASSUMPTIONS = Object.freeze({
  "common.synthetic": "Every node, value and parameter is invented; it describes no real institution, protocol or asset.",
  "common.exact-rational": "All arithmetic is exact (BigInt rationals); comparisons are exact.",
  "common.single-period": "One period: obligations, sales and shocks are simultaneous; no time value, no new funding.",
  "common.no-predictive-claim": "The outcome is a scenario result for the stated inputs and rules, not a probability, forecast or expected loss.",
  "contagion.limited-liability": "A node never pays more than it owes nor more than it has (external assets after the shock plus what it receives).",
  "contagion.pro-rata": "A defaulting node pays every creditor, inside and outside the network, the same fraction of what it owes (equal priority).",
  "contagion.no-default-costs": "Default destroys no value: no bankruptcy or liquidation costs, no recovery delay.",
  "contagion.greatest-clearing-vector": "Where clearing payments are not unique, the greatest clearing vector is reported (the fixed point reached from full payment downward).",
  "contagion.proportional-shock": "The shock removes the stated fraction of a node's external assets: e' = e·(1 − s).",
  "contagion.strict-default": "A node defaults when what it has is strictly less than what it owes; exactly enough is not a default.",
  "liquidity.uniform-clearing-price": "Every unit sold in the period clears at one price, read from the ladder at the total quantity sold.",
  "liquidity.step-ladder": "The price is p0 when nothing is sold, p0·f_k on ladder level k (the first whose cumulative capacity covers the total sold), and p0·floor beyond the ladder.",
  "liquidity.sell-to-meet-withdrawals": "A node sells just enough units to meet withdrawals not covered by cash, capped at its holdings; it has no other source of funds.",
  "liquidity.greatest-equilibrium": "The reported price is the greatest equilibrium, reached by iterating from p0 downward.",
  "solvency.mark-to-market": "Assets are holdings times prices after the per-asset proportional shock: A = Σ h·p·(1 − s).",
  "solvency.strict-breach": "A node breaches when capital is strictly below the threshold share of its assets (C < τ·A); exactly at the threshold is not a breach.",
  "solvency.no-contagion": "Nodes do not hold claims on each other here; a breach does not propagate.",
});
const COMMON = ["common.synthetic", "common.exact-rational", "common.single-period", "common.no-predictive-claim"];
export const FAMILY_ASSUMPTIONS = Object.freeze({
  contagion: Object.freeze([...COMMON, "contagion.limited-liability", "contagion.pro-rata", "contagion.no-default-costs", "contagion.greatest-clearing-vector", "contagion.proportional-shock", "contagion.strict-default"]),
  liquidity: Object.freeze([...COMMON, "liquidity.uniform-clearing-price", "liquidity.step-ladder", "liquidity.sell-to-meet-withdrawals", "liquidity.greatest-equilibrium"]),
  solvency: Object.freeze([...COMMON, "solvency.mark-to-market", "solvency.strict-breach", "solvency.no-contagion"]),
});

/** Fields every computed oracle result carries, per family (the result schema). */
export const RESULT_FIELDS = Object.freeze({
  contagion: Object.freeze(["clearing", "default_set", "default_rounds", "rounds", "total_shortfall", "equity", "external_recovery", "uniqueness"]),
  liquidity: Object.freeze(["price", "rounds", "units_sold", "total_sold", "proceeds", "illiquid_set", "shortfall", "total_shortfall"]),
  solvency: Object.freeze(["assets_after", "capital", "breach_set", "insolvent_set", "capital_shortfall", "insolvency_shortfall"]),
});

export const PROVISIONAL = Object.freeze({ reference: "DeFiScoring/website#1112", fixtures: "DeFiScoring/website#1113" });
export const REFERENCE_INTERFACE = Object.freeze({ id: "string", provisional_until: "array", contagion: "function", liquidity: "function", solvency: "function" });
export const FIXTURE_INTERFACE = Object.freeze({ id: "string", provisional_until: "array", synthetic: "boolean", scenarios: "function" });
/** The default numerical reference: the exact oracles, provisional until #1112. */
export const defaultReference = Object.freeze({ id: ORACLES_VERSION, provisional_until: [PROVISIONAL.reference], ...ORACLES });

function shapeProblems(obj, iface, at) {
  if (!obj || typeof obj !== "object") return [`${at} must be an object`];
  return Object.entries(iface).flatMap(([k, t]) => (t === "array" ? Array.isArray(obj[k]) : typeof obj[k] === t) ? [] : [`${at}.${k} must be ${t}`]);
}
export function validateReference(ref) {
  const p = shapeProblems(ref, REFERENCE_INTERFACE, "reference");
  if (!p.length && !ref.provisional_until.includes(PROVISIONAL.reference) && ref.id === ORACLES_VERSION) p.push(`reference: the built-in oracles are provisional until ${PROVISIONAL.reference}`);
  return p;
}
/** A scenario source (chain-state fixtures, #1113). Only synthetic sources are accepted until #1113 qualifies one. */
export function validateFixtureSource(src) {
  const p = shapeProblems(src, FIXTURE_INTERFACE, "fixtures");
  if (p.length) return p;
  if (src.synthetic !== true) p.push(`fixtures: only synthetic sources are accepted until ${PROVISIONAL.fixtures}`);
  if (!src.provisional_until.includes(PROVISIONAL.fixtures)) p.push(`fixtures: must be marked provisional until ${PROVISIONAL.fixtures}`);
  return p;
}

// ---------------------------------------------------------------- canonical JSON and hashing

export function canonicalJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
}
/** SHA-256 of the canonical JSON of { family, params, expected }: pins an expected outcome. */
export const scenarioHash = ({ family, params, expected }) => createHash("sha256").update(canonicalJson({ family, params, expected })).digest("hex");

/** The expected block of a scenario: the result fields of a computed oracle run (no version, basis or diagnostics). */
export function expectedOf(family, result) {
  if (result.state !== "computed") return { state: result.state, problems: result.problems ?? [] };
  return Object.fromEntries(RESULT_FIELDS[family].map((f) => [f, result[f]]));
}

// ---------------------------------------------------------------- generators (rnd => params)

const ids = (n, prefix = "N") => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
/** A non-negative decimal with up to `places` decimals and an integer part up to `max`, edges over-sampled. */
const amount = (max, places = 2, edges = []) => G.map(G.int(0, max * 10 ** places, { edges: edges.map((e) => e * 10 ** places) }), (n) => trim(formatScaled(BigInt(n), places)));
const posAmount = (max, places = 2) => G.map(G.int(1, max * 10 ** places), (n) => trim(formatScaled(BigInt(n), places)));
/** A fraction k/100 in [lo, hi] (percent steps), as a decimal string. */
const pct = (lo, hi, edges = []) => G.map(G.int(lo, hi, { edges }), (n) => trim(formatScaled(BigInt(n), 2)));
function trim(s) { return s.includes(".") ? s.replace(/\.?0+$/, "") : s; }

/** Contagion params: shocked external assets stay positive (shock ≤ 0.99), so clearing is unique (see contagionUniqueness). */
export function contagionGen({ minNodes = BOUNDS.min_nodes, maxNodes = BOUNDS.max_nodes, density = 0.5 } = {}) {
  return G.chain(G.int(minNodes, maxNodes), (n) => (rnd) => {
    const nodes = ids(n);
    const external_assets = nodes.map(() => posAmount(100)(rnd));
    const shock = nodes.map(() => pct(0, 99, [0, 50, 99])(rnd));
    const liabilities = nodes.map((_, i) => nodes.map((__, j) => (i !== j && rnd() < density ? posAmount(60, 1)(rnd) : "0")));
    const external_liabilities = nodes.map(() => (rnd() < 0.6 ? amount(40, 1)(rnd) : "0"));
    return { nodes, external_assets, shock, liabilities, external_liabilities };
  });
}

/** Liquidity params: a 1–4 level ladder, fractions non-increasing, floor at most the last fraction. */
export function liquidityGen({ minNodes = BOUNDS.min_nodes, maxNodes = BOUNDS.max_nodes } = {}) {
  return G.chain(G.int(minNodes, maxNodes), (n) => (rnd) => {
    const nodes = ids(n);
    const levels = G.int(1, BOUNDS.max_ladder_levels)(rnd);
    const fr = Array.from({ length: levels }, () => G.int(1, 100, { edges: [100, 50] })(rnd)).sort((a, b) => b - a);
    const ladder = fr.map((f) => ({ quantity: posAmount(50, 1)(rnd), price_fraction: trim(formatScaled(BigInt(f), 2)) }));
    const floor_fraction = trim(formatScaled(BigInt(G.int(1, fr[fr.length - 1])(rnd)), 2));
    return {
      nodes, cash: nodes.map(() => amount(500, 2, [0])(rnd)), holdings: nodes.map(() => amount(50, 1, [0])(rnd)),
      withdrawals: nodes.map(() => amount(3000, 2, [0])(rnd)), price: posAmount(1000)(rnd), ladder, floor_fraction,
    };
  });
}

/** Solvency params: 1–3 assets, threshold τ in [0, 0.99]. */
export function solvencyGen({ minNodes = BOUNDS.min_nodes, maxNodes = BOUNDS.max_nodes, assets: nAssets = null } = {}) {
  return G.chain(G.int(minNodes, maxNodes), (n) => (rnd) => {
    const nodes = ids(n);
    const k = nAssets ?? G.int(1, BOUNDS.max_assets)(rnd);
    const assets = ["X", "Y", "Z"].slice(0, k);
    return {
      nodes, assets, prices: assets.map(() => posAmount(1000)(rnd)),
      holdings: nodes.map(() => assets.map(() => amount(100, 1, [0])(rnd))),
      liabilities: nodes.map(() => amount(50_000, 2, [0])(rnd)),
      shock: assets.map(() => pct(0, 100, [0, 100, 30])(rnd)),
      threshold: pct(0, 99, [0, 10])(rnd),
    };
  });
}

export const GENERATORS = Object.freeze({
  contagion: (o) => contagionGen(o), liquidity: (o) => liquidityGen(o), solvency: (o) => solvencyGen(o),
});
export const paramsGen = (family, opts = {}) => {
  if (!GENERATORS[family]) throw new RangeError(`paramsGen: unknown family ${family}`);
  return GENERATORS[family](opts);
};

// ---------------------------------------------------------------- scenarios

/** A seeded scenario: params from mulberry32(seed), expected from the reference, pinned with a hash. */
export function generateScenario(family, seed, { id = null, reference = defaultReference, opts = {} } = {}) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new TypeError("generateScenario: seed must be a uint32");
  const params = paramsGen(family, opts)(mulberry32(seed));
  const problems = validateParams(family, params);
  if (problems.length) throw new Error(`generateScenario: generator produced invalid params: ${problems.join("; ")}`);
  const expected = expectedOf(family, reference[family](params));
  return {
    id: id ?? `${family}-gen-${seed.toString(16).padStart(8, "0")}`,
    family, seed, params, assumptions: [...FAMILY_ASSUMPTIONS[family]], expected,
    expected_sha256: scenarioHash({ family, params, expected }),
    provenance: {
      derivation: "oracle", generator: SCENARIOS_VERSION, oracle: reference.id, prng: "mulberry32 (tools/intel/finance/prng.js, #1114)",
      replay: `generateScenario("${family}", ${seed})`, reference_provisional_until: PROVISIONAL.reference, fixtures_provisional_until: PROVISIONAL.fixtures,
    },
    status: "synthetic",
  };
}

/** `perFamily` seeded scenarios per family; seed of case i is caseSeed(seed, i) (#1114). */
export function generatedSuite({ seed = DEFAULT_SEED, perFamily = 5, reference = defaultReference } = {}) {
  return FAMILIES.flatMap((family, f) => Array.from({ length: perFamily }, (_, i) => {
    const s = caseSeed(seed, f * 1000 + i);
    return generateScenario(family, s, { id: `${family}-gen-${String(i + 1).padStart(2, "0")}`, reference });
  }));
}

const SCENARIO_KEYS = ["id", "family", "seed", "params", "assumptions", "expected", "expected_sha256", "provenance", "status"];
const OPTIONAL_SCENARIO_KEYS = ["title"];
/**
 * Problems with a scenario's shape, bounds and assumptions ([] when valid).
 * Does not run the oracle. A hand case (derivation "hand") must have seed
 * null; expected must hold exactly the family's result fields (or
 * { state, problems } for a refused case); unknown top-level keys are refused.
 * File-level rules (unique ids, seeded replay) are in validateBenchmarkFile.
 */
export function validateScenario(s) {
  try { return scenarioProblems(s); } catch { return ["scenario could not be read (a getter or Proxy threw)"]; }
}
function scenarioProblems(s) {
  const p = [];
  if (!s || typeof s !== "object" || Array.isArray(s)) return ["scenario must be an object"];
  for (const k of SCENARIO_KEYS) if (!(k in s)) p.push(`${k} missing`);
  const unknownKeys = Object.keys(s).filter((k) => !SCENARIO_KEYS.includes(k) && !OPTIONAL_SCENARIO_KEYS.includes(k));
  if (unknownKeys.length) p.push(`unknown scenario keys: ${unknownKeys.join(", ")}`);
  if (typeof s.id !== "string" || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(s.id)) p.push("id must be a lower-case slug");
  if (!FAMILIES.includes(s.family)) { p.push("family"); return p; }
  if (s.seed !== null && !(Number.isInteger(s.seed) && s.seed >= 0 && s.seed <= 0xffffffff)) p.push("seed must be a uint32 or null (hand cases)");
  p.push(...validateParams(s.family, s.params).map((x) => `params: ${x}`));
  const need = FAMILY_ASSUMPTIONS[s.family];
  if (!Array.isArray(s.assumptions)) p.push("assumptions must be an array");
  else {
    const unknown = s.assumptions.filter((a) => !Object.hasOwn(ASSUMPTIONS, a));
    if (unknown.length) p.push(`assumptions: not in the vocabulary: ${unknown.join(", ")}`);
    const missing = need.filter((a) => !s.assumptions.includes(a));
    if (missing.length) p.push(`assumptions: the family's rules need ${missing.join(", ")}`);
  }
  if (!s.expected || typeof s.expected !== "object" || Array.isArray(s.expected)) p.push("expected must be an object");
  else {
    const want = "state" in s.expected ? ["state", "problems"] : RESULT_FIELDS[s.family];
    const keys = Object.keys(s.expected);
    if (want.some((f) => !keys.includes(f)) || keys.some((f) => !want.includes(f))) p.push(`expected: must hold exactly ${want.join(", ")}`);
  }
  if (typeof s.expected_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(s.expected_sha256)) p.push("expected_sha256 must be 64 hex characters");
  else if (s.expected && s.params && scenarioHash(s) !== s.expected_sha256) p.push("expected_sha256 does not match { family, params, expected }");
  if (!s.provenance || !DERIVATIONS.includes(s.provenance.derivation)) p.push(`provenance.derivation must be one of ${DERIVATIONS.join(", ")}`);
  if (s.provenance?.derivation === "oracle" && s.seed == null) p.push("an oracle-derived scenario needs its seed");
  if (s.provenance?.derivation === "hand" && s.seed !== null) p.push("a hand-derived scenario must have seed null (it does not replay from a seed)");
  if (s.status !== "synthetic") p.push("status must be synthetic");
  return p;
}

/**
 * Check a scenario's expected block against a reference: { ok, diff[] }, plus
 * problems[] when the scenario cannot be checked (not an object, unknown
 * family, no expected block, a reference that is missing the family or throws).
 * Refuses rather than throws.
 */
export function checkScenario(s, reference = defaultReference) {
  const refuse = (problem) => ({ ok: false, diff: [], problems: [problem] });
  if (!s || typeof s !== "object") return refuse("scenario must be an object");
  if (!FAMILIES.includes(s.family)) return refuse(`family must be one of ${FAMILIES.join(", ")}`);
  if (!s.expected || typeof s.expected !== "object") return refuse("expected must be an object");
  if (!reference || typeof reference[s.family] !== "function") return refuse(`reference has no ${s.family} function`);
  let got;
  try { got = expectedOf(s.family, reference[s.family](s.params)); } catch (e) { return refuse(`reference threw: ${e instanceof Error ? e.message : "non-Error value"}`); }
  const keys = [...new Set([...Object.keys(s.expected), ...Object.keys(got)])];
  const diff = keys.filter((k) => canonicalJson(s.expected[k]) !== canonicalJson(got[k])).map((k) => ({ field: k, expected: s.expected[k], got: got[k] }));
  return { ok: diff.length === 0, diff };
}

/**
 * File-level problems with a benchmark file ([] when valid): schema and status;
 * every case valid (validateScenario); ids unique across hand and generated
 * cases; hand cases have derivation "hand" and seed null; generated cases have
 * derivation "oracle" and replay from their seed (generateScenario) to the
 * same params and the same expected_sha256; hand cases give the reference's
 * result (checkScenario), so a wrong expected block that was hashed again is
 * found; neither list is empty; no two cases have the same family and params.
 * Refuses rather than throws.
 */
export function validateBenchmarkFile(file, options = {}) {
  try { return benchmarkProblems(file, options); } catch { return ["benchmark file could not be read (a getter or Proxy threw)"]; }
}
function benchmarkProblems(file, { reference = defaultReference }) {
  const p = [];
  if (!file || typeof file !== "object") return ["benchmark file must be an object"];
  if (file.schema !== BENCHMARK_SCHEMA) p.push(`schema must be ${BENCHMARK_SCHEMA}`);
  if (file.status !== "synthetic") p.push("status must be synthetic");
  const hand = Array.isArray(file.hand_cases) ? file.hand_cases : (p.push("hand_cases must be an array"), []);
  const gen = Array.isArray(file.generated_cases) ? file.generated_cases : (p.push("generated_cases must be an array"), []);
  for (const [name, list] of [["hand_cases", hand], ["generated_cases", gen]]) if (Array.isArray(file[name]) && !list.length) p.push(`${name} must not be empty`);
  const seen = new Map(), inputs = new Map();
  for (const [where, list] of [["hand_cases", hand], ["generated_cases", gen]]) {
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const at = `${where}[${i}]${c && typeof c.id === "string" ? ` (${c.id})` : ""}`;
      for (const x of validateScenario(c)) p.push(`${at}: ${x}`);
      if (!c || typeof c !== "object") continue;
      if (seen.has(c.id)) p.push(`${at}: duplicate id (also ${seen.get(c.id)})`);
      else seen.set(c.id, `${where}[${i}]`);
      const input = canonicalJson([c.family ?? null, c.params ?? null]);
      if (inputs.has(input)) p.push(`${at}: same family and params as ${inputs.get(input)}`);
      else inputs.set(input, `${where}[${i}]`);
      if (where === "hand_cases") {
        if (c.provenance?.derivation !== "hand") p.push(`${at}: a hand case must have provenance.derivation hand`);
        if (c.seed !== null) p.push(`${at}: a hand case must have seed null`);
        const r = checkScenario(c, reference);
        if (!r.ok) p.push(`${at}: expected differs from the reference: ${r.problems?.[0] ?? r.diff.map((d) => d.field).join(", ")}`);
      } else {
        if (c.provenance?.derivation !== "oracle") p.push(`${at}: a generated case must have provenance.derivation oracle`);
        if (!Number.isInteger(c.seed) || c.seed < 0 || c.seed > 0xffffffff || !FAMILIES.includes(c.family)) { p.push(`${at}: cannot replay (needs a uint32 seed and a known family)`); continue; }
        let again;
        try { again = generateScenario(c.family, c.seed, { reference }); } catch (e) { p.push(`${at}: replay threw: ${e instanceof Error ? e.message : "non-Error value"}`); continue; }
        if (canonicalJson(again.params) !== canonicalJson(c.params)) p.push(`${at}: params do not replay from seed ${c.seed}`);
        if (again.expected_sha256 !== c.expected_sha256) p.push(`${at}: expected_sha256 does not replay from seed ${c.seed}`);
      }
    }
  }
  return p;
}

// ---------------------------------------------------------------- relabelling

/**
 * Reorder a scenario's nodes by `perm` (new position j holds old node perm[j]),
 * carrying ids and every per-node value with them. Outputs keyed by id must not change.
 */
export function permuteParams(family, params, perm) {
  const pick = (a) => perm.map((i) => a[i]);
  const out = { ...params, nodes: pick(params.nodes) };
  if (family === "contagion") {
    for (const k of ["external_assets", "shock", "external_liabilities"]) out[k] = pick(params[k]);
    out.liabilities = perm.map((i) => perm.map((j) => params.liabilities[i][j]));
  } else if (family === "liquidity") {
    for (const k of ["cash", "holdings", "withdrawals"]) out[k] = pick(params[k]);
  } else {
    out.holdings = pick(params.holdings); out.liabilities = pick(params.liabilities);
  }
  return out;
}
/** Rename node ids by `names` (old id → new id), keeping positions. */
export const renameNodes = (params, names) => ({ ...params, nodes: params.nodes.map((id) => names[id]) });
