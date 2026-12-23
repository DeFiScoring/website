/* Derivative, LST, LP and bridged positions (#191), first slice: look-through with loop, depth
 * and double-count protection, applicability matrix, inherited abstention, gate artifacts.
 * Synthetic only. Standalone: `node test/class-derivative.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels } from "../worker/lib/model-registry.js";
import {
  NEGATIVE_FIXTURE_KINDS, recordArtifact, gateMissing, gateFor,
  cardProblems, exclusionsProblems, hierarchyProblems, fixturesProblems, confidenceProblems,
} from "../worker/lib/class-gate.js";
import { decide } from "../worker/lib/asset-bands.js";
import { positionAmounts } from "../worker/lib/univ3-math.js";
import {
  APPLICABILITY, FACTORS, DIMENSIONS, POSITION_TYPES, LOOKTHROUGH_KINDS, lookthroughIndex, resolve, lpLegs,
  attributeExposure, cohortSupply, depegFeature, loopLeverage, evaluatePosition, toDecideInput, unsetThresholds, parseDecimal, ratString,
} from "../worker/lib/class-derivative.js";
import {
  AS_OF, FIXTURE_PARAMS, DECIDE_PARAMS, EDGES, RATINGS, FIXTURES, F, POOL, POOL_LEGS_HAND, LP_TOLERANCE,
  PORTFOLIO, PORTFOLIO_HAND, COHORT, COHORT_HAND, COHORT_DIVERGENT,
} from "./fixtures/class-derivative/positions.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const ART = JSON.parse(read("docs/models/classes/derivative/artifacts.json"));
const DRAFT = JSON.parse(read("docs/models/classes/derivative/params.draft.json"));
const CARD = read("docs/models/cards/derivative-positions.md");
const LIMITS = { max_depth: FIXTURE_PARAMS.traversal.max_depth, max_steps: FIXTURE_PARAMS.traversal.max_steps };
const INDEX = lookthroughIndex(EDGES, AS_OF);

function run(position, P = FIXTURE_PARAMS, ratings = RATINGS) {
  const ev = evaluatePosition(position, { edges: EDGES, ratings, P, as_of: AS_OF });
  const inp = toDecideInput(ev, { as_of: AS_OF, gate_passed: true, model_state: "active", coverage: 1, sources: 3, history_days: 60 });
  return { ev, dec: inp && decide(inp, DECIDE_PARAMS) };
}
function meets(e, { ev, dec }) {
  const bad = [];
  if (e.subject_state && ev.subject_state !== e.subject_state) bad.push(["subject_state", ev.subject_state, ev.reason]);
  if (e.reason && !e.decision && ev.reason !== e.reason) bad.push(["reason", ev.reason]);
  if (e.reason_code && ev.reason_code !== e.reason_code) bad.push(["reason_code", ev.reason_code]);
  if (e.decision === "rated" && dec?.state !== "rated") bad.push(["decision", dec?.state, dec?.reasons]);
  if (e.decision === "not_rated" && (!dec || dec.state === "rated" || !dec.reasons.includes(e.reason))) bad.push(["decision", dec?.state, dec?.reasons]);
  if (e.band && dec?.overall?.band !== e.band) bad.push(["band", dec?.overall?.band, ev.dimensions]);
  if (e.confidence && ev.confidence_level !== e.confidence) bad.push(["confidence", ev.confidence_level]);
  if (e.factor && ev.factors[e.factor.key]?.state !== e.factor.state) bad.push(["factor", ev.factors[e.factor.key]]);
  if (e.edges && JSON.stringify(ev.edges) !== JSON.stringify(e.edges)) bad.push(["edges", ev.edges]);
  if (e.weights && JSON.stringify(Object.fromEntries(ev.weights.map((w) => [w.subject_id, w.units_per_unit]))) !== JSON.stringify(e.weights)) bad.push(["weights", ev.weights]);
  if (e.statement && ev.factors.bridge?.statement !== e.statement) bad.push(["statement", ev.factors.bridge]);
  if (e.depeg && (ev.factors.depeg?.max_discount !== e.depeg.max_discount || ev.factors.depeg?.longest_below_days !== e.depeg.longest_below_days)) bad.push(["depeg", ev.factors.depeg]);
  if (e.leverage && ev.factors.leverage?.leverage !== e.leverage) bad.push(["leverage", ev.factors.leverage]);
  return bad;
}

// ── 1. fixtures ─────────────────────────────────────────────────────────────
const outcome = new Map();
for (const f of FIXTURES) {
  const r = run(f.position);
  const bad = meets(f.expect, r);
  outcome.set(f.id, { ...r, ok: !bad.length });
  check(`fixture ${f.id} (${f.kind}): ${f.note}`, !bad.length, bad);
}

// ── 2. look-through ─────────────────────────────────────────────────────────
{
  const legs = lpLegs(POOL);
  const raw = positionAmounts(POOL);
  check("LP legs are the existing univ3-math amounts, not a copy", legs[0].amount === raw.amount0 && legs[1].amount === raw.amount1, { legs, raw });
  check("LP legs match the hand-computed legs within the stated tolerance",
    legs.every((l) => Math.abs(l.amount - POOL_LEGS_HAND[l.subject_id]) <= LP_TOLERANCE * POOL_LEGS_HAND[l.subject_id]), legs);
  check("LP with unusable pool state is unresolved, never zero",
    run({ subject_id: "ast_lp_x", position_type: "lp", factors: { counterparty: F.instant }, pool: { ...POOL, sqrtLower: 60 } }).ev.subject_state === "unresolved_underlying");
  const lp = outcome.get("lp_two_leg").ev;
  check("LP underlying dimension is the worse of its two legs", lp.factors.underlying.subjects.join() === "ast_eth,ast_usdc" && lp.dimensions.find((d) => d.key === "underlying").severity === 45);

  const half = resolve("ast_half", INDEX, LIMITS);
  check("underlying_of is read in reverse with the inverse ratio", half.weights[0].units_per_unit === "0.5");
  check("closed edges are not traversed", !resolve("ast_steth", INDEX, LIMITS).weights.some((w) => w.subject_id === "ast_old"));
  check("a subject with no look-through edge resolves to nothing (not a derivative)", resolve("ast_eth", INDEX, LIMITS).weights.length === 0);
  check("only the four look-through kinds are traversed", JSON.stringify(Object.keys(LOOKTHROUGH_KINDS)) === JSON.stringify(["wraps", "bridged_from", "receipt_of", "underlying_of"]));
  const ignored = lookthroughIndex([{ kind: "issued_by", from_id: "ast_x", to_id: "ent_y", ratio: "1", state: "current", valid_from: 0, source_ref: "s", observed_at: 0 }], AS_OF);
  check("other registry kinds (issued_by …) are not look-through", !ignored.size);

  // traversal bounds: a wide fan-out exhausts the step budget and terminates
  const fan = [];
  for (let i = 0; i < 30; i++) fan.push({ id: `f${i}`, kind: "wraps", from_id: "ast_fan", to_id: `ast_leaf${i}`, ratio: "1", state: "current", valid_from: 0, source_ref: "s", observed_at: 0 });
  for (let i = 0; i < 30; i++) fan.push({ id: `g${i}`, kind: "wraps", from_id: `ast_leaf${i}`, to_id: "ast_base", ratio: "1", state: "current", valid_from: 0, source_ref: "s", observed_at: 0 });
  const fr = resolve("ast_fan", lookthroughIndex(fan, AS_OF), LIMITS);
  check("traversal stops at the step bound and lists the path", fr.state === "unresolved_depth" && fr.reason === "step_bound_exceeded" && fr.steps === LIMITS.max_steps + 1 && fr.edges.length >= 1, fr);
  const ok = resolve("ast_fan", lookthroughIndex(fan, AS_OF), { ...LIMITS, max_steps: 60 });
  check("a diamond (many paths to one base) sums exactly, not a loop", ok.state === "resolved" && ok.weights.length === 1 && ok.weights[0].units_per_unit === "30" && ok.steps === 60, ok);
  // every resolve terminates within max_steps + 1 edge visits on every fixture subject
  const subjects = [...new Set(EDGES.flatMap((e) => [e.from_id, e.to_id]))];
  check("every fixture subject resolves within max_steps + 1 edge visits", subjects.every((s) => resolve(s, INDEX, LIMITS).steps <= LIMITS.max_steps + 1));
  const self = resolve("ast_s", lookthroughIndex([{ id: "s1", kind: "wraps", from_id: "ast_s", to_id: "ast_t", ratio: "1", state: "current", valid_from: 0, source_ref: "s", observed_at: 0 },
    { id: "s2", kind: "wraps", from_id: "ast_t", to_id: "ast_u", ratio: "1", state: "current", valid_from: 0, source_ref: "s", observed_at: 0 },
    { id: "s3", kind: "wraps", from_id: "ast_u", to_id: "ast_t", ratio: "1", state: "current", valid_from: 0, source_ref: "s", observed_at: 0 }], AS_OF), LIMITS);
  check("a loop below the start lists only the cycle edges", self.state === "unresolved_loop" && JSON.stringify(self.edges) === JSON.stringify(["s2", "s3"]), self);
  const unsourced = resolve("ast_q", lookthroughIndex([{ id: "q1", kind: "wraps", from_id: "ast_q", to_id: "ast_eth", ratio: "1", state: "current", valid_from: 0, source_ref: null, observed_at: 0 }], AS_OF), LIMITS);
  check("an exchange rate without a source is unusable", unsourced.state === "edge_unusable" && unsourced.reason === "exchange_rate_unsourced");
}

// ── 3. exact arithmetic and double counting ─────────────────────────────────
{
  check("decimal parsing is exact and refuses floats-as-strings", ratString(parseDecimal("1.15")) === "1.15" && parseDecimal("1e3") === null && parseDecimal("-1") === null && parseDecimal("1.") === null);
  check("non-terminating results are kept as fractions", ratString({ n: 1n, d: 3n }) === "1/3");
  const p = attributeExposure(PORTFOLIO, INDEX, LIMITS);
  check("portfolio exposure equals the hand-computed figure exactly", JSON.stringify(p.exposure) === JSON.stringify(PORTFOLIO_HAND) && p.state === "complete", p);
  check("the same observation read twice is counted once and reported", JSON.stringify(p.deduplicated) === JSON.stringify(["w1:wsteth"]));
  const loopy = attributeExposure([...PORTFOLIO, { observation_key: "w1:loop", subject_id: "ast_loop_a", amount: "1" }], INDEX, LIMITS);
  check("an unresolvable holding is reported, not dropped or guessed", loopy.state === "partial" && loopy.unresolved[0].state === "unresolved_loop" && JSON.stringify(loopy.exposure) === JSON.stringify(PORTFOLIO_HAND), loopy);
  check("a holding with a float amount is not attributed", attributeExposure([{ observation_key: "k", subject_id: "ast_eth", amount: 1.5 }], INDEX, LIMITS).unresolved[0].state === "amount_not_exact");
  check("a holding without an observation key cannot be de-duplicated, so it is not attributed", attributeExposure([{ subject_id: "ast_eth", amount: "1" }], INDEX, LIMITS).unresolved[0].state === "unkeyed_observation");

  const c = cohortSupply(COHORT, INDEX, LIMITS);
  check("cohort: canonical supply and one-hop claims equal the hand-computed figures", JSON.stringify({ canonical: c.canonical, claims: c.claims }) === JSON.stringify(COHORT_HAND) && !c.divergent.length && !c.unresolved.length, c);
  check("cohort: wrapped-of-wrapped supply is never counted against the canonical twice", c.claims.ast_eth === "500");
  const d = cohortSupply(COHORT_DIVERGENT, INDEX, LIMITS);
  check("cohort: representation claims above canonical supply are a #111 divergence", d.divergent.length === 1 && d.divergent[0].route === "#111" && d.divergent[0].claims === "150", d);
  const m = cohortSupply([{ subject_id: "ast_weth_l2", supply: "5" }], INDEX, LIMITS);
  check("cohort: a claim whose underlying supply is absent is unresolved", m.unresolved.some((u) => u.state === "underlying_supply_missing"));
}

// ── 4. applicability, inheritance, features ─────────────────────────────────
{
  check("matrix covers every position type × factor", POSITION_TYPES.every((t) => FACTORS.every((f) => typeof APPLICABILITY[t][f] === "boolean")));
  let ok = true;
  for (const f of FIXTURES) {
    const ev = outcome.get(f.id).ev;
    if (ev.subject_state !== "assessable") continue;
    for (const k of FACTORS) if ((ev.factors[k].state === "not_applicable") !== !APPLICABILITY[ev.position_type][k]) ok = false;
  }
  check("slashing, depeg and bridge appear only where the matrix marks them applicable", ok);
  check("bridge statement is dated, and absent when an incident is recorded",
    outcome.get("bridged_canonical").ev.factors.bridge.statement.startsWith("No bridge incident recorded as of") && outcome.get("bridge_incident").ev.factors.bridge.statement === null);
  // never better than its weakest required dependency
  let never = true;
  for (const f of FIXTURES) {
    const { ev, dec } = outcome.get(f.id);
    if (dec?.state !== "rated") continue;
    const worstUnderlying = Math.max(...ev.weights.flatMap((w) => RATINGS.items[w.subject_id].dimensions.filter((d) => d.state === "assessed").map((d) => d.severity)));
    if (dec.overall.severity < worstUnderlying) never = false;
  }
  check("no rated position has a lower severity than its worst underlying dimension", never);
  check("no position is rated when a required underlying is withheld or missing",
    FIXTURES.filter((f) => ["underlying_withheld", "unresolved_underlying"].includes(outcome.get(f.id).ev.subject_state)).every((f) => !outcome.get(f.id).dec));
  const miss = run(FIXTURES[0].position, FIXTURE_PARAMS, { snapshot_id: "snap_other", items: {} });
  check("an underlying absent from the snapshot is unresolved_underlying, listing it", miss.ev.subject_state === "unresolved_underlying" && miss.ev.missing.join() === "ast_eth" && miss.ev.underlying_snapshot_id === "snap_other");
  check("the snapshot the underlying ratings came from is carried", outcome.get("lst_native").ev.underlying_snapshot_id === RATINGS.snapshot_id);
  const lowConf = run(FIXTURES[0].position, FIXTURE_PARAMS, { ...RATINGS, items: { ...RATINGS.items, ast_eth: { ...RATINGS.items.ast_eth, confidence_level: "Low confidence" } } });
  check("position confidence never exceeds its underlying's", lowConf.ev.confidence_level === "Low confidence");
  const df = depegFeature([{ t: AS_OF, discount: 0.5 }], 0.01);
  check("a single discount observation is not a series", df === null);
  check("loop leverage is the geometric sum and refuses LTV ≥ 1", loopLeverage(0.75, 3) === 2.734375 && loopLeverage(1, 3) === null && loopLeverage(0.5, 0) === 1);
  const unknownLev = run({ subject_id: "ast_susdc", position_type: "receipt", factors: { counterparty: F.instant, depeg: F.depegOk, leverage: { source: "s", as_of: AS_OF } } });
  check("unknown leverage is insufficient, never 1×", unknownLev.ev.factors.leverage.state === "insufficient" && unknownLev.dec.reasons.includes("required_dimension_insufficient"));
  const queueUnknown = run({ subject_id: "ast_susdc", position_type: "receipt", factors: { counterparty: { source: "s", as_of: AS_OF, redemption: "queue" }, depeg: F.depegOk, leverage: F.noLeverage } });
  check("a queue of unknown length is insufficient, never instant", queueUnknown.ev.factors.counterparty.state === "insufficient");
  const eoa = run({ subject_id: "ast_susdc", position_type: "receipt", factors: { counterparty: { ...F.instant, eoa_upgrade: true }, depeg: F.depegOk, leverage: F.noLeverage } });
  check("an EOA-upgradeable wrapper takes the EOA counterparty severity", eoa.ev.dimensions.find((d) => d.key === "counterparty").severity === 85 && eoa.dec.overall.band === "severe");
}

// ── 5. thresholds and draft ─────────────────────────────────────────────────
{
  check("every threshold in the module is listed when absent", unsetThresholds({}).length === 22);
  check("fixture params set every threshold", unsetThresholds(FIXTURE_PARAMS).length === 0);
  const leaves = [];
  (function walk(o) { for (const v of Object.values(o)) { if (v && typeof v === "object") walk(v); else leaves.push(v); } })(DRAFT.params);
  check("draft params leave every threshold null", leaves.length > 0 && leaves.every((v) => v === null));
  const d = run(FIXTURES[0].position, DRAFT.params);
  check("draft params abstain with class_model_not_ready, listing every unset threshold", d.ev.subject_state === "withheld" && d.ev.reason === "class_model_not_ready" && d.ev.unset.length === 22 && d.dec === null);
  check("draft declares the dimensions and matrix of the module", JSON.stringify(DRAFT.dimensions) === JSON.stringify(DIMENSIONS) && JSON.stringify(DRAFT.applicability) === JSON.stringify(APPLICABILITY));
  const g = decide(toDecideInput(outcome.get("lst_native").ev, { as_of: AS_OF, gate_passed: false, model_state: "shadow", coverage: 1, sources: 3, history_days: 60 }), DECIDE_PARAMS);
  check("gate not passed → decide() withholds with class_model_not_ready", g.state !== "rated" && g.reasons.includes("class_model_not_ready"));
}

// ── 6. gate artifacts ───────────────────────────────────────────────────────
const tally = (k) => { const xs = FIXTURES.filter((f) => f.kind === k); const passed = xs.filter((f) => outcome.get(f.id).ok).length; return { count: xs.length, passed, failed: xs.length - passed }; };
const fixturesArtifact = { positive: tally("positive"), negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, tally(k)])) };
check("card passes the #186 card check", cardProblems({ markdown: CARD }).length === 0, cardProblems({ markdown: CARD }));
check("exclusions, source hierarchy and confidence rules pass",
  !exclusionsProblems(ART.exclusions).length && !hierarchyProblems(ART.source_hierarchy).length && !confidenceProblems(ART.confidence_rules).length,
  [exclusionsProblems(ART.exclusions), hierarchyProblems(ART.source_hierarchy), confidenceProblems(ART.confidence_rules)]);
check("fixtures artifact derived from results passes", fixturesProblems(fixturesArtifact).length === 0, fixturesProblems(fixturesArtifact));
{
  const table = Object.fromEntries([...CARD.matchAll(/^\| (\w+) \| (\d+) \| (\d+) \| (\d+) \|$/gm)].map((m) => [m[1], { count: +m[2], passed: +m[3], failed: +m[4] }]));
  const expected = { positive: fixturesArtifact.positive, ...fixturesArtifact.negative, behaviour: tally("behaviour") };
  check("card fixture table matches the fixture results", Object.keys(table).length === 8 && Object.entries(table).every(([k, v]) => JSON.stringify(v) === JSON.stringify(expected[k])), { table, expected });
}
check("every exclusion id is named in the card", ART.exclusions.items.every((e) => CARD.includes("`" + e.id + "`")));
check("every exclusion reason the module gives is in the artifact",
  FIXTURES.map((f) => outcome.get(f.id).ev).filter((e) => e.subject_state === "excluded").every((e) => ART.exclusions.items.some((x) => x.id === e.reason && x.reason_code === e.reason_code)));
check("source hierarchy covers the exchange rate and every factor", ["exchange_rate", ...FACTORS].every((k) => ART.source_hierarchy.features.some((f) => f.feature === k)));
check("card states the applicability matrix row for every position type", POSITION_TYPES.every((t) => new RegExp("^\\| `" + t + "` \\|", "m").test(CARD)));
{
  const T0 = "2026-12-10T00:00:00.000Z";
  const db = new D1(path.join(root, "migrations"));
  await registerLegacyModels(db, T0);
  await registerFamily(db, { family_id: "derivative-position-risk", quantity: "risk_severity", description: "#191 draft", outside_gate: 0 }, T0);
  const v = await registerVersion(db, { family_id: "derivative-position-risk", version: "0.1.0-draft", class_label: "derivative_position", subject_types: ["asset"], params: DECIDE_PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/derivative-positions.md" }, T0);
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "draft", at: T0 });
  const content = { model_card: { markdown: CARD }, exclusions: ART.exclusions, source_hierarchy: ART.source_hierarchy, fixtures: fixturesArtifact, confidence_rules: ART.confidence_rules };
  for (const [k, c] of Object.entries(content)) await recordArtifact(db, v.version_id, k, c, { author_role: "risk_research", at: T0 });
  const missing = await gateMissing(db, v.version_id);
  check("all five artifacts pass structurally; only reviewer sign-off is missing", missing.length === 5 && missing.every((m) => m.endsWith("(no reviewer sign-off)")), missing);
  let err = null;
  try { await transition(db, v.version_id, "canary", { actor_role: "model_owner", reason: "attempt", at: T0, gate: gateFor(db) }); } catch (e) { err = e; }
  check("promotion refused while the gate is not passed", err?.code === "gate_not_passed", err?.message);
}
check("card claims no probability, price view or safety", !/probability of (loss|depeg|default) is|price target|\bis safe\b/i.test(CARD));

// #191: a multisig bridge with an unknown signer threshold is insufficient, never "enough signers".
{
  const base = FIXTURES.find((f) => f.id === "bridged_canonical");
  const ms = { ...F.bridgeOk, security_model: "multisig" }; delete ms.threshold;
  const posn = { ...base.position, factors: { ...base.position.factors, bridge: ms } };
  const ev = evaluatePosition(posn, { edges: EDGES, ratings: RATINGS, P: FIXTURE_PARAMS, as_of: AS_OF });
  const b = ev.dimensions.find((d) => d.key === "bridge");
  check("#191: multisig bridge with no threshold → bridge insufficient, reason multisig_threshold_unknown", b?.state === "insufficient" && ev.factors.bridge?.reason === "multisig_threshold_unknown", { b, f: ev.factors.bridge });
  const withT = evaluatePosition({ ...posn, factors: { ...posn.factors, bridge: { ...ms, threshold: 7 } } }, { edges: EDGES, ratings: RATINGS, P: FIXTURE_PARAMS, as_of: AS_OF });
  check("#191: the same multisig bridge with a stated threshold is assessed", withT.dimensions.find((d) => d.key === "bridge")?.state === "assessed", withT.dimensions);
}

// ── #621 robustness regressions (point in time, redelivery) ─────────────────
// Synthetic variants of fixture edges and positions; the relational versions run in test/validation-class-robustness.mjs.
{
  const LIM = { max_depth: FIXTURE_PARAMS.traversal.max_depth, max_steps: FIXTURE_PARAMS.traversal.max_steps };
  const twice = resolve("ast_wsteth", lookthroughIndex([...EDGES, EDGES[0], EDGES[1]], AS_OF), LIM);
  check("#621: a redelivered identical edge is walked once", twice.state === "resolved" && twice.weights[0].units_per_unit === "1.15", twice);
  const clash = resolve("ast_steth", lookthroughIndex([...EDGES, { ...EDGES[0], ratio: "2" }], AS_OF), LIM);
  check("#621: two different records under one edge id are a disputed edge", clash.state === "edge_unusable" && clash.reason === "edge_disputed", clash);
  const lateEdge = lookthroughIndex([...EDGES, { ...EDGES[0], id: "rel_late", to_id: "ast_usdc", observed_at: Date.parse(AS_OF) + 86400000 }], AS_OF);
  check("#621: an edge first observed after the evaluation time is not walked", lateEdge.get("ast_steth").every((e) => e.ref !== "rel_late"));
  const c = cohortSupply([...COHORT, COHORT[1]], INDEX, LIMITS);
  check("#621: an identical supply row counts once", JSON.stringify(c.claims) === JSON.stringify(COHORT_HAND.claims), c);
  const cc = cohortSupply([...COHORT, { ...COHORT[1], supply: "301" }], INDEX, LIMITS);
  check("#621: two different supply rows for one subject are unresolved, not summed", cc.unresolved.some((u) => u.subject_id === "ast_steth" && u.state === "supply_rows_conflict") && !("ast_steth" in cc.canonical), cc);
  const pts = F.depegOk.series;
  check("#621: an identical discount point counts once", depegFeature([...pts, pts[3]], 0.01).observations === depegFeature(pts, 0.01).observations);
  const lst = FIXTURES.find((f) => f.id === "lst_native").position;
  const later = "2026-12-02T00:00:00.000Z";
  const ev = evaluatePosition({ ...lst, factors: { ...lst.factors, counterparty: { ...lst.factors.counterparty, as_of: later },
    depeg: { ...lst.factors.depeg, series: [...lst.factors.depeg.series, { t: later, discount: 0.5 }] } } }, { edges: EDGES, ratings: RATINGS, P: FIXTURE_PARAMS, as_of: AS_OF });
  check("#621: a factor fact or discount point dated after the evaluation time is not read",
    ev.factors.counterparty.state === "insufficient" && ev.factors.depeg.max_discount === 0.004, ev.factors);
}

// ── factor provenance (#191): leverage basis, staking and bridge edges, LP valuation ──
{
  const at = (id) => FIXTURES.find((f) => f.id === id).position;
  const ev = (p) => evaluatePosition(p, { edges: EDGES, ratings: RATINGS, P: FIXTURE_PARAMS, as_of: AS_OF });
  const rec = at("receipt_savings");
  const stated = ev(rec).factors.leverage, loop = ev({ ...rec, factors: { ...rec.factors, leverage: F.loop } }).factors.leverage;
  check("#191: leverage names its numerator, denominator and method",
    stated.basis.numerator === "gross_exposure" && stated.basis.denominator === "equity" && stated.basis.method === "stated"
    && loop.basis.denominator === "initial_equity" && loop.basis.method === "geometric_loop" && loop.basis.ltv === 0.75 && loop.basis.loops === 3, { stated, loop });
  const refs = (from) => EDGES.filter((e) => e.from_id === from && ["receipt_of", "bridged_from"].includes(e.kind) && e.state === "current").map((e) => e.id);
  const sl = ev(at("lst_native")).factors.slashing;
  check("#191: slashing names the staking edge it is about", JSON.stringify(sl.staking_edges) === JSON.stringify(refs("ast_steth")), sl);
  const two = ev(at("wrapped_lst_two_hop")).factors.slashing;
  check("#191: through a wrapper, slashing still names the staking edge, not the wrapping one", JSON.stringify(two.staking_edges) === JSON.stringify(refs("ast_steth")), two);
  const br = at("bridged_canonical");
  const named = ev({ ...br, factors: { ...br.factors, bridge: { ...F.bridgeOk, bridge_id: "ent_bridge_1" } } }).factors.bridge;
  check("#191: a bridged position names its bridge and the bridging edge", named.bridge_id === "ent_bridge_1" && JSON.stringify(named.bridge_edges) === JSON.stringify(refs("ast_weth_l2")), named);
  check("#191: an unnamed bridge is null, never guessed from the asset", ev(br).factors.bridge.bridge_id === null);
  const lp = at("lp_two_leg");
  const pool = (o) => ev({ ...lp, pool: { ...POOL, ...o } });
  const src = pool({ source: "synthetic_pool_read", as_of: "2026-11-30T00:00:00.000Z" });
  check("#191: LP legs name the pool read they were valued from", src.valuation.method === "pool_state" && src.valuation.source === "synthetic_pool_read" && src.valuation.as_of === "2026-11-30T00:00:00.000Z" && !src.notes.includes("lp_pool_state_unsourced"), src.valuation);
  check("#191: an unsourced pool state lowers confidence and says so", pool({}).notes.includes("lp_pool_state_unsourced") && pool({}).confidence_level !== src.confidence_level, pool({}).confidence_level);
  const late = pool({ source: "synthetic_pool_read", as_of: "2026-12-06T00:00:00.000Z" });
  check("#191: a pool state observed after the evaluation time is not used", late.subject_state === "unresolved_underlying" && late.reason === "pool_state_after_evaluation_time" && late.weights.length === 0, late);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
