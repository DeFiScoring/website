// test/stress-propagation.mjs — #520 rule-based stress propagation prototype.
// Fixture-only: every id, edge, exposure and rule below is invented. No
// network, no D1. Hand computations are in docs/models/research/stress-propagation.md.
import { readFileSync } from "node:fs";
import * as D from "../worker/lib/decimal.js";
import { graphAsOf } from "../worker/lib/dependency-graph.js";
import {
  PROPAGATION_VERSION, EDGE_RULE_SPEC, validateRules, propagate, singleStep, lookThroughExposure, compareMethods, entryConditions,
} from "../scripts/validation/stress-propagation.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const canon = (v) => (v === null || typeof v !== "object" ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(canon).join(",")}]`
  : `{${Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",")}}`);

/* ---------- fixtures ---------- */
const T0 = 1_700_000_000_000;
const prov = { source_ref: "src:fixture-graph-1", observed_at: T0, recorded_at: T0 + 1, recorded_by: "steward:fixture", evidence_locator: "fixture://graph/1" };
let seq = 0;
const exp = (amount) => ({ amount, unit: "USD", source_ref: "src:fixture-exposure", as_of: T0 });
const dep = (kind, from_id, to_id, extra = {}) => ({ id: ++seq, kind, from_id, to_id, state: "current", valid_from: T0, valid_to: null, basis: "source_declared", ...prov, ...extra });
const BRIDGE = "ent_br1", W = "ast_w1", LEND = "dep_8nd1", VAULT = "ast_v1t", X = "ast_x1", X2 = "ast_x2", G = "ast_g1";
const CHAIN_DEPS = [
  dep("depends_on", W, BRIDGE, { dependency_type: "bridge", exposure: exp("1000") }),
  dep("collateralised_by", LEND, W, { exposure: exp("800") }),
  dep("depends_on", VAULT, LEND, { dependency_type: "upstream_protocol", exposure: exp("500") }),
  dep("depends_on", X, BRIDGE, { dependency_type: "bridge" }),                                    // no exposure recorded
  dep("depends_on", X2, BRIDGE, { dependency_type: "bridge", state: "disputed", exposure: exp("9999") }), // disputed: never followed
  dep("governed_by", G, LEND),                                                                        // no rule for governed_by
];
const view = (deps) => graphAsOf({ relationships: [], dependencies: deps }, T0 + 1000).view;
const CHAIN = view(CHAIN_DEPS);
const rule = (transmission, threshold, delay, extra = {}) => ({ transmission, threshold, delay, feedback: false, requires_exposure: true, source: "fixture assumption (no observed transmission data)", ...extra });
const RULES = {
  "depends_on:bridge": rule("1", "0.1", 0),
  collateralised_by: rule("0.5", "0.2", 1),
  "depends_on:upstream_protocol": rule("0.5", "0.1", 0),
};

/* ---------- rules ---------- */
check("the spec gives a mechanism and availability-tagged inputs for every edge kind it uses",
  Object.values(EDGE_RULE_SPEC).every((s) => s.mechanism && ["exposure", "transmission", "threshold", "delay"].every((k) => /observed|assumed|unavailable/.test(s.inputs[k]))) &&
  ["depends_on:bridge", "collateralised_by", "depends_on:upstream_protocol", "settles_on", "priced_by", "governed_by"].every((k) => EDGE_RULE_SPEC[k]));
check("rules are validated: no source, a transmission of 0 or an unknown kind is refused",
  validateRules(RULES).length === 0 &&
  validateRules({ collateralised_by: { ...RULES.collateralised_by, source: "" } }).length === 1 &&
  validateRules({ collateralised_by: { ...RULES.collateralised_by, transmission: "0" } }).length === 1 &&
  validateRules({ made_up: RULES.collateralised_by }).length === 1);
check("propagate refuses invalid rules with the problems, and no result", (() => { const r = propagate(CHAIN, { node: BRIDGE, stress: "0.8" }, { collateralised_by: { ...RULES.collateralised_by, delay: -1 } }); return !r.ok && r.problems.length === 1 && !r.result; })());

/* ---------- reference case: a chain of three mechanisms ---------- */
const ref = propagate(CHAIN, { node: BRIDGE, stress: "0.8" }, RULES, { depth_evidence: { [W]: { value: "500", as_of: "2026-01-01T00:00:00Z", source: "fixture depth" } } });
check("reference case runs", ref.ok, ref);
const R = ref.result;
const row = (n) => R.subjects.find((s) => s.node === n);
check("chain: bridge 0.8 → W 0.8 (×1) at step 1 → lending 0.4 (×0.5, delay 1) at step 3 → vault 0.2 (×0.5) at step 4",
  eq([W, LEND, VAULT].map((n) => [row(n).stress_level, row(n).step, row(n).depth]), [["0.8", 1, 1], ["0.4", 3, 2], ["0.2", 4, 3]]), R.subjects);
check("chain vector: direct 1000, indirect 800 + 500 = 1300, three subjects reached",
  R.vector.directly_affected_value === "1000" && R.vector.indirectly_affected_value === "1300" && R.vector.subjects_reached === 3 &&
  eq(R.vector.steps_to_reach, { [VAULT]: 4, [W]: 1, [LEND]: 3 }) && eq(R.vector.unvalued_subjects, []), R.vector);
check("chain paths are recorded node by node", eq(row(VAULT).paths, [[BRIDGE, W, LEND, VAULT].join(">")]), row(VAULT));
check("an edge without exposure stops propagation and says why; a disputed edge is never followed; an edge kind without a rule says so",
  R.stopped.some((s) => s.edge.from === X && s.reason === "no_exposure") && !R.subjects.some((s) => s.node === X || s.node === X2) &&
  R.stopped.some((s) => s.edge.kind === "governed_by" && s.reason === "no_rule"), R.stopped);
check("liquidity shortfall only where depth evidence exists: W forced exit 1000 × 0.8 = 800 against depth 500 → 300; others not available",
  R.vector.liquidity_shortfall.total === "300" && eq(R.vector.liquidity_shortfall.by_node.map((x) => [x.node, x.forced_exit, x.shortfall]), [[W, "800", "300"]]) &&
  eq(R.vector.liquidity_shortfall.not_available_for, [VAULT, LEND]), R.vector.liquidity_shortfall);
{
  const noDepth = propagate(CHAIN, { node: BRIDGE, stress: "0.8" }, RULES).result;
  check("without any depth evidence the shortfall is null with the reason, never 0", noDepth.vector.liquidity_shortfall.total === null && /no depth evidence/.test(noDepth.vector.liquidity_shortfall.reason));
}

/* ---------- capacity not exceeded ---------- */
{
  const r = propagate(CHAIN, { node: BRIDGE, stress: "0.05" }, RULES).result;
  check("capacity not exceeded: a stress of 0.05 below the bridge threshold 0.1 transmits nothing",
    r.vector.subjects_reached === 0 && r.vector.directly_affected_value === "0" && r.stopped.filter((s) => s.reason === "below_threshold").length === 2, r);
  const mid = propagate(CHAIN, { node: BRIDGE, stress: "0.3" }, RULES).result;
  check("a stress of 0.3 reaches W (0.3) and the lending deployment (0.15); 0.15 ≥ 0.1 reaches the vault at 0.075",
    eq(mid.subjects.map((s) => [s.node, s.stress_level]), [[VAULT, "0.075"], [W, "0.3"], [LEND, "0.15"]]), mid.subjects);
  const stopLend = propagate(CHAIN, { node: BRIDGE, stress: "0.15" }, RULES).result;
  check("a stress of 0.15 reaches W but is absorbed at the collateral threshold 0.2", stopLend.vector.subjects_reached === 1 && stopLend.stopped.some((s) => s.edge.kind === "collateralised_by" && s.reason === "below_threshold"));
}

/* ---------- cycles ---------- */
const A = "ast_a1", B = "ast_b1", C = "ast_c1";
{
  const cyc = view([dep("collateralised_by", A, B, { exposure: exp("100") }), dep("collateralised_by", B, A, { exposure: exp("100") })]);
  const noDamp = propagate(cyc, { node: A, stress: "1" }, { collateralised_by: rule("1", "0", 0, { feedback: true }) }).result;
  check("cycle without damping, feedback allowed: terminates because feedback must raise stress by min_increment",
    noDamp.vector.subjects_reached === 1 && eq(noDamp.cycles, [[A, B, A].join(">")]) && noDamp.stopped.some((s) => s.reason === "feedback_below_min_increment") &&
    noDamp.termination.events === 2, noDamp);
  const noFb = propagate(cyc, { node: A, stress: "1" }, { collateralised_by: rule("1", "0", 0) }).result;
  check("cycle with feedback not allowed: stops at the cycle with the reason", noFb.stopped.some((s) => s.reason === "cycle_no_feedback") && noFb.termination.events === 2);
  const damped = view([dep("collateralised_by", A, C, { exposure: exp("100") }), dep("collateralised_by", B, A, { exposure: exp("60") }), dep("collateralised_by", A, B, { exposure: exp("40") })]);
  const d = propagate(damped, { node: C, stress: "1" }, { collateralised_by: rule("0.5", "0", 0, { feedback: true }) }).result;
  check("damped cycle C → A ⇄ B: A 0.5 (step 1), B 0.25 (step 2); the return to A at 0.125 is absorbed; values A max(100, 40) = 100 direct, B 60 indirect",
    eq(d.subjects.map((s) => [s.node, s.stress_level, s.step, s.value]), [[A, "0.5", 1, "100"], [B, "0.25", 2, "60"]]) &&
    d.vector.directly_affected_value === "100" && d.vector.indirectly_affected_value === "60" && eq(d.cycles, [[C, A, B, A].join(">")]), d.subjects);
  // Dense cyclic graph: every pair linked both ways, no damping, feedback on.
  const N = ["ast_d1", "ast_d2", "ast_d3", "ast_d4", "ast_d5", "ast_d6"];
  const dense = view(N.flatMap((a) => N.filter((b) => b !== a).map((b) => dep("collateralised_by", a, b, { exposure: exp("10") }))));
  const dn = propagate(dense, { node: N[0], stress: "1" }, { collateralised_by: rule("0.9", "0", 0, { feedback: true }) }, { max_steps: 50, max_depth: 50, min_increment: "0.05" }).result;
  check("dense cyclic graph terminates within the tested bound (each node processed ≤ 1 + ⌈1 / 0.05⌉ = 21 times; events ≤ 6 × 21)",
    dn.termination.per_node_bound === 21 && dn.termination.max_processed_per_node <= 21 && dn.termination.events <= 6 * 21 && dn.vector.subjects_reached === 5, dn.termination);
}

/* ---------- bounds ---------- */
{
  const L = ["ast_e1", "ast_e2", "ast_e3", "ast_e4", "ast_e5", "ast_e6", "ast_e7", "ast_e8"];
  const line = view(L.slice(1).map((n, i) => dep("collateralised_by", n, L[i], { exposure: exp("1") })));
  const r = propagate(line, { node: L[0], stress: "1" }, { collateralised_by: rule("1", "0", 0) }, { max_steps: 3 }).result;
  check("step bound: a chain of 8 with max_steps 3 reaches 3 subjects and records step_bound", r.vector.subjects_reached === 3 && r.stopped.some((s) => s.reason === "step_bound"), r);
  const dlim = propagate(line, { node: L[0], stress: "1" }, { collateralised_by: rule("1", "0", 0) }, { max_depth: 2 }).result;
  check("depth bound: max_depth 2 reaches 2 subjects and records depth_bound", dlim.vector.subjects_reached === 2 && dlim.stopped.some((s) => s.reason === "depth_bound"));
}

/* ---------- determinism, comparison, wording ---------- */
{
  const a = propagate(view(CHAIN_DEPS), { node: BRIDGE, stress: "0.8" }, RULES).result;
  const b = propagate(view([...CHAIN_DEPS].reverse()), { node: BRIDGE, stress: "0.8" }, RULES).result;
  check("same inputs in any edge order → identical result", canon(a) === canon(b) && a.version === PROPAGATION_VERSION);
  const cmp = compareMethods(CHAIN, { node: BRIDGE, stress: "0.8" }, RULES);
  check("comparison on the reference case: single-step reaches 2 (W, X; value 1000), look-through 5 (value 2300; G has no exposure), propagation 3 (value 2300)",
    eq(cmp.rows.map((r) => [r.method, r.subjects_reached, r.affected_value]), [["single_step", 2, "1000"], ["lookthrough_exposure", 5, "2300"], ["propagation", 3, "2300"]]), cmp.rows);
  check("comparison reports a null result too: propagation adds no value over plain look-through here",
    cmp.adds_over_single_step === true && cmp.same_subjects_as_lookthrough === false && cmp.rows[1].affected_value === cmp.rows[2].affected_value);
  check("single-step and look-through baselines agree with hand counts on the damped cycle", (() => {
    const v = view([dep("collateralised_by", A, C, { exposure: exp("100") }), dep("collateralised_by", B, A, { exposure: exp("60") })]);
    return eq(singleStep(v, { node: C }), { method: "single_step", subjects_reached: 1, affected_value: "100" }) &&
      eq(lookThroughExposure(v, { node: C }), { method: "lookthrough_exposure", subjects_reached: 2, affected_value: "160" });
  })());
  const text = JSON.stringify([R, cmp]).split(R.note).join("");
  check("no propagation output carries a probability, a forecast or an expected loss", !/probabilit|forecast|predict|expected[ _]loss|likelihood/i.test(text));
  const doc = readFileSync(new URL("../docs/models/research/stress-propagation.md", import.meta.url), "utf8");
  check("the spec names a rule and availability for every edge kind the prototype accepts",
    Object.keys(EDGE_RULE_SPEC).every((k) => doc.includes(`\`${k}\``)) && /as-of rule/i.test(doc) && /agreement measure/i.test(doc) && /sensitivity/i.test(doc));
  // Every sentence of the spec that mentions probability, forecast or expected loss is a negation.
  const risky = doc.split(/(?<=[.!?])\s+|\n/).filter((x) => /probabilit|forecast|expected loss/i.test(x));
  check("the spec attaches no probability, forecast or expected loss to a propagation result (every mention is a negation)",
    risky.length > 0 && risky.every((x) => /\b(no|not|none|nothing|never|before any)\b/i.test(x)), risky.filter((x) => !/\b(no|not|none|nothing|never|before any)\b/i.test(x)));
}

/* ---------- arrival order, and a separate reference ---------- */
{
  const S = "ast_s", M = "ast_m", V = "ast_v", Z = "ast_z";
  const edge = (from, to, kind, amount) => ({ from, to, kind, state: "current", exposure: { amount } });
  const late = { edges: [edge(V, S, "wraps", "10"), edge(M, S, "bridged_from", "5"), edge(V, M, "receipt_of", "1000"), edge(Z, V, "collateralised_by", "7")] };
  const rules = { wraps: rule("0.9", "0", 8), bridged_from: rule("1", "0", 0), receipt_of: rule("0.5", "0", 0), collateralised_by: rule("1", "0", 0) };
  const at = (node, max_steps) => propagate(late, { node: S, stress: "1" }, rules, { max_steps, depth_evidence: { [V]: { value: "100" } } }).result;
  const r = at(S, 20), of = (x, n) => x.subjects.find((s) => s.node === n);
  check("a stronger arrival still under way does not hide an earlier one: V at step 2, its dependent at step 3; the higher stress 0.9 still arrives",
    eq([V, Z].map((n) => [of(r, n).step, of(r, n).stress_level]), [[2, "0.9"], [3, "0.9"]]), r.subjects);
  check("with the run stopped at step 5 the dependent is still reached, at the stress that arrived by then",
    eq([V, Z].map((n) => of(at(S, 5), n)?.stress_level), ["0.5", "0.5"]), at(S, 5).subjects);
  const f = r.vector.liquidity_shortfall.by_node[0];
  check("forced exit stresses each link's own amount: max(10 × 0.9, 1000 × 0.5) = 500, not 1000 × 0.9 = 900", f.forced_exit === "500" && f.shortfall === "400", f);

  // scripts/oracle/propagation_oracle.py lists every path instead of keeping a queue. Frozen.
  const { cases } = JSON.parse(readFileSync(new URL("./fixtures/stress-propagation-oracle.json", import.meta.url), "utf8"));
  const off = cases.filter((c) => {
    const names = Object.keys(c.expected);
    const g = { edges: c.edges.map((e) => ({ ...e, state: "current", exposure: e.exposure == null ? null : { amount: e.exposure } })) };
    const got = propagate(g, { node: "n0", stress: c.stress }, c.rules, { max_steps: c.max_steps, max_depth: 50, min_increment: "0.000001",
      depth_evidence: Object.fromEntries(names.map((n) => [n, { value: "0" }])) }).result;
    const exits = Object.fromEntries(got.vector.liquidity_shortfall.by_node.map((x) => [x.node, x.forced_exit]));
    return !eq(got.subjects.map((s) => [s.node, s.stress_level, s.step, s.depth === 1, s.value, exits[s.node] ?? null]),
      names.map((n) => { const e = c.expected[n]; return [n, e.stress, e.step, e.direct, e.value, e.forced_exit]; }));
  });
  check(`stress, first step, direct or indirect, value and forced exit agree exactly with the path-listing reference on ${cases.length} graphs`, cases.length === 80 && !off.length, off[0]);
}

/* ---------- entry conditions ---------- */
{
  const ec = entryConditions({ view: CHAIN, cohort_ids: [W, VAULT], replay_episodes: null, protocol_gate_passed: null, calibration_met: null });
  check("entry conditions are checks evaluable from artefacts: exposure for the cohort met; levels unset → not measurable yet; gates not met",
    eq(ec.map((c) => [c.id, c.state]), [["edges_with_exposure_for_published_cohort", "met"], ["edge_quality_level", "not_measurable_yet"],
      ["replay_episodes_minimum", "not_measurable_yet"], ["protocol_track_gate", "not_met"], ["calibration_rule_before_any_likelihood", "not_met"]]) &&
    ec.every((c) => c.owner_issue), ec);
  const ec2 = entryConditions({ view: CHAIN, cohort_ids: [W, X], edge_quality_min_share: "0.9", replay_episodes: [], replay_min: 3 });
  // Current dependency edges: 5 (the disputed one is not current); 3 carry exposure → 0.6.
  check("entry conditions: a cohort member without exposure fails; 3 of 5 current edges with exposure (0.6) is below a 0.9 level; 0 of 3 episodes",
    eq(ec2.slice(0, 3).map((c) => c.state), ["not_met", "not_met", "not_met"]) && ec2[1].evidence.share_with_exposure === "0.6", ec2);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
