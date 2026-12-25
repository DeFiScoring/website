/* Native crypto asset class slice (#187): five factor groups, later-first-party confidence,
 * observed-not-assumed custody, ladder liquidity with capitalization never read, cohort status
 * with nothing omitted, gate artifacts. Synthetic only. Standalone: `node test/class-native.mjs`.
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
import { FACTOR_GROUPS, COMMON_KEY_OF, FIRST_PARTY_PLANNED, evaluateNative, toDecideInput, unsetThresholds, topShare, outageHours, unobservedHours, MECHANISMS, LIVENESS_REASONS, cohortStatus } from "../worker/lib/class-native.js";
import { FIXTURES, FIXTURE_PARAMS, DECIDE_PARAMS, AS_OF, REQUIRED, pos, daysFrom } from "./fixtures/class-native/networks.mjs";
import * as NP from "../worker/lib/network-profile.js";
import { NETWORKS as SYN_NETWORKS, AS_OF as NP_AS_OF, DEPLOYMENT_ON_WITHHELD, DEPLOYMENT_ON_ROLLUP } from "./fixtures/network-profile/networks.mjs";
import { CHAINS } from "../worker/lib/chains.js";
import { SUBJECT_TYPES } from "../worker/lib/subject.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const ART = JSON.parse(read("docs/models/classes/native/artifacts.json"));
const DRAFT = JSON.parse(read("docs/models/classes/native/params.draft.json"));
const CARD = read("docs/models/cards/native-crypto.md");
const LEVELS_ORDER = (c) => ["Low confidence", "Medium confidence", "High confidence"].indexOf(c);
const decideOf = (ev) => { const inp = toDecideInput(ev, { as_of: AS_OF, gate_passed: true, model_state: "active", coverage: 1, sources: 3, history_days: 60 }); return inp && decide(inp, DECIDE_PARAMS); };

function run(dossier, params = FIXTURE_PARAMS) {
  const ev = evaluateNative(dossier, params, { as_of: AS_OF });
  return { ev, dec: decideOf(ev) };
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
  if (e.factor && ev.factors[e.factor.key]?.state !== e.factor.state) bad.push(["factor", ev.factors[e.factor.key]?.state]);
  if (e.hours && (ev.factors.liveness?.halt_hours !== e.hours.halt_hours || ev.factors.liveness?.degraded_hours !== e.hours.degraded_hours)) bad.push(["hours", ev.factors.liveness]);
  return bad;
}

// ── 1. fixtures ─────────────────────────────────────────────────────────────
const outcome = new Map();
for (const f of FIXTURES) {
  const r = run(f.dossier);
  const bad = meets(f.expect, r);
  outcome.set(f.id, { ...r, ok: !bad.length });
  check(`fixture ${f.id} (${f.kind}): ${f.note}`, !bad.length, bad);
}

// ── 2. rules ────────────────────────────────────────────────────────────────
{
  check("no fixture with a missing required factor receives an overall rating",
    FIXTURES.filter((f) => outcome.get(f.id).ev.dimensions.some((d) => d.state !== "assessed")).every((f) => outcome.get(f.id).dec?.state !== "rated"));
  check("external data for a first-party-planned factor is later_first_party and lowers confidence",
    outcome.get("pow_pools").ev.factors.concentration.state === "later_first_party" && outcome.get("pow_pools").ev.confidence_level === "Medium confidence" && outcome.get("first_party_data").ev.confidence_level === "High confidence");
  check("later_first_party is assessed, never a favourable default", outcome.get("pow_pools").ev.dimensions.find((d) => d.key === "concentration").severity === 57);
  const live = outcome.get("pos_distributed").ev.factors.liveness;
  check("no halt in the window is a dated observed_none, never 'safe'", live.state === "observed_none" && /window to 2026-12-01\.$/.test(live.statement) && !/safe/i.test(live.statement));
  const cust = outcome.get("pos_distributed").ev.factors.custody;
  check("custody 'no freeze, no admin' is recorded as observed with source and date", cust.state === "observed_none" && cust.source && /as of 2026-11-01/.test(cust.statement));
  check("an unobserved admin capability is insufficient, not assumed absent", run(pos("x", { custody: { source: "s", as_of: AS_OF, protocol_freeze: false } })).ev.factors.custody.state === "insufficient");
  check("the most concentrated agreeing reading is used, never the favourable one",
    run(pos("x2", { concentration: { ...pos().concentration, observations: [{ source: "a", as_of: daysFrom(-1), operator_shares: [0.1, 0.1, 0.1] }, { source: "b", as_of: daysFrom(-1), operator_shares: [0.12, 0.1, 0.1] }] } })).ev.factors.concentration.top_share === 0.32);
  const single = run(pos("x3", { concentration: { ...pos().concentration, observations: [pos().concentration.observations[0]] } }));
  check("a single concentration source lowers confidence", single.ev.notes.includes("single_concentration_source"));
  check("topShare sums the top n and refuses an empty list", topShare([0.1, 0.3, 0.2, 0.05], 2) === 0.5 && topShare([], 3) === null);
  const T = Date.parse(AS_OF);
  check("outage hours are clipped to the window", JSON.stringify(outageHours([{ kind: "halt", start: new Date(T - 100 * 86400000).toISOString(), end: new Date(T - 89 * 86400000).toISOString() }], { from: T - 90 * 86400000, to: T })) === JSON.stringify({ halt_hours: 24, degraded_hours: 0 }));
  const old = run(pos("x4", { consensus: { ...pos().consensus, reorgs: [{ date: daysFrom(-200), depth_blocks: 50 }] } }));
  check("a deep reorganization outside the window does not count", old.ev.factors.consensus_finality.deep_reorgs_in_window === 0);
  check("finality failure in the window takes its severity", run(pos("x5", { consensus: { ...pos().consensus, finality_failures: [{ date: daysFrom(-3) }] } })).ev.dimensions[0].severity === 85);
}

// ── 3. liquidity and capitalization ─────────────────────────────────────────
{
  const l = outcome.get("pos_distributed").ev;
  check("market liquidity is reported at every ladder size", l.ladder.length === 4 && l.ladder.every((s) => "notional" in s && "state" in s));
  const thin = outcome.get("deep_cap_thin_book").ev;
  check("a size beyond depth is insufficient_depth at that step", thin.ladder.filter((s) => s.state === "insufficient_depth").length === 2);
  const caps = [0, 1, 1e13].map((c) => JSON.stringify(run(pos("ast_native_pos", { market_cap_usd: c })).ev.dimensions));
  check("capitalization never changes any dimension", caps.every((c) => c === caps[0]) && l.display.market_cap_usd === 5e10);
  check("draft declares market_cap_usd as never read", DRAFT.fields_never_read_for_severity.includes("market_cap_usd"));
  check("a missing reference size is insufficient, not interpolated", run(pos("x6", { liquidity: { ...pos().liquidity, steps: pos().liquidity.steps.filter((s) => s.notional !== 1000000) } })).ev.factors.market_liquidity.state === "insufficient");
}

// ── 4. cohort: nothing silently omitted ─────────────────────────────────────
{
  const evs = FIXTURES.map((f) => outcome.get(f.id).ev);
  const rows = cohortStatus(evs, decideOf);
  check("cohort status has one row per submitted subject", rows.length === FIXTURES.length && new Set(rows.map((r) => r.subject_id)).size === FIXTURES.length);
  check("every cohort row is rated or carries a reason", rows.every((r) => r.state === "rated" ? !!r.band : typeof r.reason === "string" && r.reason !== "unexplained"));
  const draftRows = cohortStatus(FIXTURES.map((f) => evaluateNative(f.dossier, DRAFT.params, { as_of: AS_OF })), decideOf);
  check("under the draft, every native subject is withheld (class_model_not_ready) or excluded with its reason",
    draftRows.every((r) => (r.state === "withheld" && r.reason === "class_model_not_ready") || (r.state === "excluded" && (r.reason === "subject_excluded" || r.reason === "subject_model_mismatch"))));
}

// ── 5. thresholds and draft ─────────────────────────────────────────────────
{
  check("every threshold in the module is listed when absent", unsetThresholds({}).length === 26);
  check("fixture params set every threshold", unsetThresholds(FIXTURE_PARAMS).length === 0);
  const leaves = [];
  (function walk(o) { for (const v of Object.values(o)) { if (v && typeof v === "object") walk(v); else leaves.push(v); } })(DRAFT.params);
  check("draft params leave every threshold null", leaves.length > 0 && leaves.every((v) => v === null));
  const d = run(pos("draft"), DRAFT.params);
  check("draft params abstain with class_model_not_ready", d.ev.subject_state === "withheld" && d.ev.reason === "class_model_not_ready" && d.ev.unset.length === 26 && d.dec === null);
  check("required groups agree across module, fixtures and draft", JSON.stringify(FACTOR_GROUPS) === JSON.stringify(REQUIRED) && JSON.stringify(DRAFT.required) === JSON.stringify(REQUIRED));
  check("factor groups map to #177 common keys", FACTOR_GROUPS.every((k) => typeof COMMON_KEY_OF[k] === "string"));
  check("first-party-planned factors are declared in the draft and the card", JSON.stringify(DRAFT.first_party_planned) === JSON.stringify(FIRST_PARTY_PLANNED) && FIRST_PARTY_PLANNED.every((k) => CARD.includes("`" + k + "`")));
  const g = decide(toDecideInput(outcome.get("pos_distributed").ev, { as_of: AS_OF, gate_passed: false, model_state: "shadow", coverage: 1, sources: 3, history_days: 60 }), DECIDE_PARAMS);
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
check("source hierarchy covers all five factor groups", FACTOR_GROUPS.every((k) => ART.source_hierarchy.features.some((f) => f.feature === k)));
check("no M1 source in the hierarchy requires an owner-operated node", ART.source_hierarchy.features.every((f) => f.m1_sources_external === true));
{
  const T0 = "2026-12-10T00:00:00.000Z";
  const db = new D1(path.join(root, "migrations"));
  await registerLegacyModels(db, T0);
  await registerFamily(db, { family_id: "native-crypto-risk", quantity: "risk_severity", description: "#187 draft", outside_gate: 0 }, T0);
  const v = await registerVersion(db, { family_id: "native-crypto-risk", version: "0.1.0-draft", class_label: "native_crypto", subject_types: ["asset"], params: DECIDE_PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/native-crypto.md" }, T0);
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "draft", at: T0 });
  const content = { model_card: { markdown: CARD }, exclusions: ART.exclusions, source_hierarchy: ART.source_hierarchy, fixtures: fixturesArtifact, confidence_rules: ART.confidence_rules };
  for (const [k, c] of Object.entries(content)) await recordArtifact(db, v.version_id, k, c, { author_role: "risk_research", at: T0 });
  const missing = await gateMissing(db, v.version_id);
  check("all five artifacts pass structurally; only reviewer sign-off is missing", missing.length === 5 && missing.every((m) => m.endsWith("(no reviewer sign-off)")), missing);
  let err = null;
  try { await transition(db, v.version_id, "canary", { actor_role: "model_owner", reason: "attempt", at: T0, gate: gateFor(db) }); } catch (e) { err = e; }
  check("promotion refused while the gate is not passed", err?.code === "gate_not_passed", err?.message);
}
const ev1 = (d) => run(d).ev;
// ── S05-041: chain identity and confirmation policy are explicit ──
{
  const ev = ev1(pos());
  const c = ev.factors.consensus_finality;
  check("S05-041: the consensus factor names the network, its mechanism and its confirmation policy",
    c.network_id === "net_ast_native_pos" && c.mechanism === "pos" && c.finality === "deterministic" && c.time_to_finality_seconds === 900, c);
  check("S05-041: no network id excludes with identity_unresolved", ev1(pos("x", { network: { mechanism: "pos", public_data: true } })).reason === "identity_unresolved");
  const missing = ev1(pos("x", { network: { id: "net_x", public_data: true } }));
  check("S05-041: an unstated or unknown mechanism is excluded, never scored as PoS or PoW", missing.reason === "consensus_mechanism_outside_model" && !missing.dimensions.length && MECHANISMS.join() === "pos,pow", missing);
  const noPolicy = ev1(pos("x", { consensus: { ...pos().consensus, time_to_finality_seconds: undefined } }));
  check("S05-041: a missing confirmation time makes consensus insufficient", noPolicy.factors.consensus_finality.state === "insufficient" && noPolicy.factors.consensus_finality.reason === "consensus_profile_unknown", noPolicy.factors.consensus_finality);
}
// ── S05-042: liveness versus observation dropout ──
{
  const T = Date.parse(AS_OF), H = 3600000;
  const at = (h) => new Date(T - h * H).toISOString();
  const L = (over) => ({ ...pos().liveness, ...over });
  const gap = ev1(pos("x", { liveness: L({ observation_gaps: [{ start: at(30), end: at(20) }, { start: at(25), end: at(18) }] }) }));
  const lv = gap.factors.liveness;
  check("S05-042: a gap in our own observation is not a halt: no halt hours, reason observation_dropout, overlap counted once",
    lv.state === "observed_none" && lv.reason_codes.join() === "observation_dropout" && lv.unobserved_hours === 12 && !lv.halt_hours, lv);
  check("S05-042: the no-halt statement says which hours were observed", /in the 2148 observed hours \(12 hours unobserved\)/.test(lv.statement), lv.statement);
  // All first-party, so the only possible confidence step is the dropout.
  const fpK = { observations: pos().concentration.observations.map((o) => ({ ...o, first_party: true })), clients: { ...pos().concentration.clients, first_party: true } };
  const clean = ev1(pos("x", { concentration: fpK, liveness: L({ first_party: true }) }));
  const gapFp = ev1(pos("x", { concentration: fpK, liveness: L({ first_party: true, observation_gaps: [{ start: at(30), end: at(20) }] }) }));
  check("S05-042: a dropout lowers confidence and is noted; a clean first-party review does not",
    gapFp.notes.includes("liveness_observation_dropout") && !clean.notes.includes("liveness_observation_dropout") && LEVELS_ORDER(gapFp.confidence_level) < LEVELS_ORDER(clean.confidence_level), { gapFp: gapFp.confidence_level, clean: clean.confidence_level });
  const halt = ev1(pos("x", { liveness: L({ incidents: [{ kind: "halt", start: at(10), end: at(6) }], observation_gaps: [{ start: at(40), end: at(38) }] }) }));
  check("S05-042: a halt and a dropout carry separate reason codes and the dropout adds no severity",
    halt.factors.liveness.reason_codes.join() === "network_halt,observation_dropout" && halt.factors.liveness.halt_hours === 4 && halt.factors.liveness.unobserved_hours === 2 &&
    halt.dimensions.find((d) => d.key === "liveness").severity === ev1(pos("x", { liveness: L({ incidents: [{ kind: "halt", start: at(10), end: at(6) }] }) })).dimensions.find((d) => d.key === "liveness").severity, halt.factors.liveness);
  const dark = ev1(pos("x", { liveness: L({ observation_gaps: [{ start: at(24 * 100), end: AS_OF }] }) }));
  check("S05-042: a window with no observation at all is insufficient (liveness_unobserved), never \"no halt recorded\"",
    dark.factors.liveness.state === "insufficient" && dark.factors.liveness.reason === "liveness_unobserved" && !dark.factors.liveness.statement, dark.factors.liveness);
  check("S05-042: unobserved hours are clipped to the window and merged", unobservedHours([{ start: at(5), end: at(1) }, { start: at(3), end: at(0) }, { start: at(9999), end: at(9990) }], { from: T - 90 * 24 * H, to: T }) === 5);
  check("S05-042: liveness reason codes are a closed list", LIVENESS_REASONS.join() === "network_halt,network_degraded,observation_dropout");
}
// ── S05-043: concentration measurements with their sources and dates ──
{
  const P1 = pos("x");
  P1.concentration = { ...P1.concentration, observations: [{ ...P1.concentration.observations[0], as_of: daysFrom(-3) }, P1.concentration.observations[1]], clients: { ...P1.concentration.clients, as_of: daysFrom(-6) } };
  const k = ev1(P1).factors.concentration;
  check("S05-043: each operator measurement is published with its source, date, basis, operator count and top share",
    k.measurements?.length === 2 && k.measurements.every((m) => m.source && m.as_of && m.basis === "stake" && m.operators === 82 && typeof m.top_share === "number") &&
    k.measurements[0].source === "synthetic_explorer_a" && k.measurements[0].as_of === daysFrom(-3), k.measurements);
  check("S05-043: the client measurement carries its own source and date", k.clients?.source && k.clients.as_of === daysFrom(-6) && k.clients.implementations === 3 && k.clients.max_share === 0.4, k.clients);
  check("S05-043: the factor date is the oldest of its inputs, not the first listed", k.as_of === daysFrom(-6), k.as_of);
}
// ── #514 network risk profile (research draft; SYNTHETIC fixtures only) ──────
{
  const NPCARD = read("docs/models/cards/research/network-profile.md");
  const prof = (k) => NP.evaluateNetworkProfile(SYN_NETWORKS[k], { as_of: NP_AS_OF });
  const profiles = Object.fromEntries(Object.keys(SYN_NETWORKS).map((k) => [SYN_NETWORKS[k].id, prof(k)]));
  const base = prof("pos_base");
  check("#514 synthetic PoS base: dimensions_only, every applicable factor assessed, settles_to_parent factors not_applicable with a reason",
    base.state === "dimensions_only" && base.factors.stake_at_risk.state === "assessed" && base.factors.recorded_halts.state === "later_first_party" &&
    base.factors.proof_system.state === "not_applicable" && base.factors.proof_system.reason === "not_applicable_to_pos" && base.factors.hash_attack_cost.state === "not_applicable", base.factors);
  // parent withheld → insufficient
  const onWithheld = NP.inheritSettlement(prof("rollup_on_withheld"), profiles["synthetic:pos-withheld"]);
  check("#514 parent withheld: the child's parent_settlement and settlement dimension are insufficient",
    profiles["synthetic:pos-withheld"].state === "withheld" && onWithheld.factors.parent_settlement.state === "insufficient" &&
    onWithheld.factors.parent_settlement.reason === "parent_profile_withheld" && onWithheld.dimensions.settlement_finality === "insufficient", onWithheld.factors.parent_settlement);
  const dep = NP.networkDependency(DEPLOYMENT_ON_WITHHELD.network, profiles);
  check("#514 parent withheld: the deployment's operational_dependencies reading is insufficient", dep.state === "insufficient" && dep.reason === "parent_profile_withheld", dep);
  check("#514 the child is never better than its parent: a conflicting parent settlement makes an all-assessed child conflicting",
    NP.inheritSettlement(prof("rollup_no_proof"), { ...base, dimensions: { ...base.dimensions, settlement_finality: "conflicting" } }).factors.parent_settlement.state === "conflicting" &&
    NP.inheritSettlement({ ...prof("rollup_single") }, { ...base, dimensions: { ...base.dimensions, settlement_finality: "stale" } }).dimensions.settlement_finality === "stale");
  check("#514 until the parent is read, its settlement is stated as not read; a readable parent then fills it",
    prof("rollup_single").factors.parent_settlement.reason === "parent_not_read" && prof("rollup_single").dimensions.settlement_finality === "insufficient" &&
    NP.inheritSettlement(prof("rollup_single"), base).factors.parent_settlement.state === "assessed" && NP.inheritSettlement(prof("rollup_single"), base).dimensions.settlement_finality === "assessed",
    [prof("rollup_single").dimensions, NP.inheritSettlement(prof("rollup_single"), base).dimensions]);
  // single sequencer
  const single = prof("rollup_single");
  check("#514 single sequencer: flagged true for one operator, false for two", single.flags.single_sequencer === true && prof("rollup_no_proof").flags.single_sequencer === false);
  check("#514 single sequencer: an unknown operator list is null, never false",
    NP.evaluateNetworkProfile({ ...SYN_NETWORKS.rollup_single, facts: { ...SYN_NETWORKS.rollup_single.facts, sequencer_operators: [] } }, { as_of: NP_AS_OF }).flags.single_sequencer === null);
  check("#514 single sequencer: a deployment on a chain with unknown operators reads null, never false", (() => {
    const unk = NP.evaluateNetworkProfile({ ...SYN_NETWORKS.rollup_single, facts: { ...SYN_NETWORKS.rollup_single.facts, sequencer_operators: [] } }, { as_of: NP_AS_OF });
    return NP.networkDependency(unk.network_id, { ...profiles, [unk.network_id]: unk }).single_sequencer === null && NP.networkDependency("synthetic:pos-base", profiles).single_sequencer === false;
  })());
  const depR = NP.networkDependency(DEPLOYMENT_ON_ROLLUP.network, profiles);
  check("#514 deployment on a single-sequencer rollup: chain read to the base, flag carried, weakest state assessed",
    depR.state === "assessed" && depR.single_sequencer === true && JSON.stringify(depR.chain) === JSON.stringify(["synthetic:rollup-single", "synthetic:pos-base"]), depR);
  // missing proof system
  const noProof = NP.inheritSettlement(prof("rollup_no_proof"), base);
  check("#514 proof-system facts missing → insufficient with a null value, and the settlement dimension is insufficient (no favourable default)",
    noProof.factors.proof_system.state === "insufficient" && noProof.factors.proof_system.value === null && noProof.dimensions.settlement_finality === "insufficient");
  // conflicting delays
  const cf = prof("rollup_conflict");
  check("#514 two sources with different challenge windows → conflicting, no value chosen, both sources listed",
    cf.factors.challenge_window.state === "conflicting" && cf.factors.challenge_window.value === null && cf.factors.challenge_window.sources.length === 2, cf.factors.challenge_window);
  check("#514 two sources with different upgrade delays → conflicting decentralisation_control", cf.factors.upgrade_control.state === "conflicting" && cf.dimensions.decentralisation_control === "conflicting");
  check("#514 the same fact from two sources agrees (assessed), and an undated or unsourced observation is not used",
    NP.resolveFact([{ value: { seconds: 5 }, source: "s_a", as_of: NP_AS_OF }, { value: { seconds: 5 }, source: "s_b", as_of: NP_AS_OF }]).state === "assessed" &&
    NP.resolveFact([{ value: 1, source: "s_a" }, { value: 1, as_of: NP_AS_OF }]).state === "insufficient");
  check("#514 a source's newer fact replaces its own older one (not a conflict)",
    NP.resolveFact([{ value: 1, source: "s_a", as_of: "2026-01-01T00:00:00Z" }, { value: 2, source: "s_a", as_of: "2026-02-01T00:00:00Z" }]).value === 2);
  check("#514 settlement cycle and unclassified mechanism are insufficient / withheld",
    NP.networkDependency("synthetic:cycle-a", profiles).reason === "settlement_cycle" &&
    NP.evaluateNetworkProfile({ id: "synthetic:hybrid", mechanism: "hybrid" }).reason === "mechanism_unclassified");
  // applicability
  const A = NP.APPLICABILITY;
  check("#514 applicability: one frame, every factor in one of the five dimensions, each mechanism has at least one applicable factor per dimension",
    NP.FRAME.length === 5 && NP.DRAFT_FACTORS.every((x) => NP.FRAME.includes(x.dimension)) &&
    NP.NETWORK_MECHANISMS.every((m) => NP.FRAME.every((d) => NP.DRAFT_FACTORS.some((x) => x.dimension === d && A[m][x.key] === "applies"))));
  check("#514 applicability: sequencer, proof, challenge window, data availability, forced exit apply only to networks that settle elsewhere; finality and client concentration only to base networks",
    ["sequencer_operators", "proof_system", "challenge_window", "data_availability", "forced_exit", "parent_settlement"].every((k) => A.settles_to_parent[k] === "applies" && A.pos[k] === "not_applicable" && A.pow[k] === "not_applicable") &&
    ["finality", "client_concentration", "block_producer_concentration"].every((k) => A.pos[k] === "applies" && A.pow[k] === "applies" && A.settles_to_parent[k] === "not_applicable") &&
    A.pow.hash_attack_cost === "applies" && A.pos.hash_attack_cost === "not_applicable" && A.pos.stake_at_risk === "applies");
  const rowOf = (x) => `| ${x.dimension} | ${x.key} | ${["pow", "pos", "settles_to_parent"].map((m) => (A[m][x.key] === "applies" ? "applies" : "n/a")).join(" | ")} |`;
  check("#514 the card's applicability matrix equals the code", NP.DRAFT_FACTORS.every((x) => NPCARD.includes(rowOf(x))), NP.DRAFT_FACTORS.filter((x) => !NPCARD.includes(rowOf(x))).map((x) => x.key));
  check("#514 every M2-external factor needs no owner-operated node; tags are M2-external or later-first-party",
    NP.DRAFT_FACTORS.every((x) => ["M2-external", "later-first-party"].includes(x.availability)) && NP.DRAFT_FACTORS.every((x) => NPCARD.includes(`| ${x.key} | `)));
  // abstention, version, no score
  check("#514 version network-profile-risk@0.1.0-draft; every threshold null; overall abstains with class_model_not_ready",
    NP.NETWORK_PROFILE_VERSION === "network-profile-risk@0.1.0-draft" && NPCARD.includes("network-profile-risk@0.1.0-draft") &&
    NP.unsetThresholds().length === Object.values(NP.DRAFT_PARAMS).filter((v) => typeof v === "object").reduce((s, o) => s + Object.keys(o).length, 0) &&
    base.overall.state === "withheld" && base.overall.reason_code === "class_model_not_ready");
  check("#514 no network receives a score, band or rank: no such field in any profile, no such export",
    !/"(score|band|rank|risk_severity)"/.test(JSON.stringify(profiles)) && !Object.keys(NP).some((k) => /score|band|rank/i.test(k)));
  check("#514 card claims no overall rating, probability or safety", !/\bis safe\b|probability of (loss|failure|halt) is|ranked (first|last)/i.test(NPCARD) && /no network receives an overall score, band or rank/i.test(NPCARD));
  check("#514 every supported network is classified in the card or listed as unclassified with a reason",
    CHAINS.every((c) => new RegExp("\\| `" + c.id + "` \\| (`pos` \\| none|`pow` \\| none|`settles_to_parent` \\| `\\w+`|unclassified \\| none \\| \\S)").test(NPCARD)), CHAINS.map((c) => c.id).filter((id) => !NPCARD.includes("| `" + id + "` |")));
  check("#514 no network subject type is added here (left to #156 via #200)", !SUBJECT_TYPES.includes("network") && /#156/.test(NPCARD) && /#200/.test(NPCARD));
  check("#514 card passes the class card check", cardProblems({ markdown: NPCARD }).length === 0, cardProblems({ markdown: NPCARD }));
}

check("card claims no probability, price view or safety", !/probability of (loss|failure|halt) is|price target|\bis safe\b/i.test(CARD));

// #187: an unknown venue share adds no severity, so it must lower confidence and be named, never read as a spread market.
{
  const base = FIXTURES.find((f) => f.id === "first_party_data") || FIXTURES.find((f) => f.id === "pos_distributed");
  const known = evaluateNative(base.dossier, FIXTURE_PARAMS, { as_of: AS_OF });
  const liq = { ...base.dossier.liquidity }; delete liq.top_venue_share;
  const unknown = evaluateNative({ ...base.dossier, liquidity: liq }, FIXTURE_PARAMS, { as_of: AS_OF });
  const LV = ["Low confidence", "Medium confidence", "High confidence"];
  check("#187: a missing top_venue_share is named (venue_share_unknown) and never raises confidence",
    unknown.notes.includes("venue_share_unknown") && !known.notes.includes("venue_share_unknown") && LV.indexOf(unknown.confidence_level) <= LV.indexOf(known.confidence_level) && LV.indexOf(unknown.confidence_level) < 2,
    { known: known.confidence_level, unknown: unknown.confidence_level, notes: unknown.notes });
}

// ── #621 robustness regressions (point in time, redelivery) ─────────────────
// Synthetic variants of fixture dossiers; the relational versions run in test/validation-class-robustness.mjs.
{
  const T = Date.parse(AS_OF), H = 3600000;
  const halt = { kind: "halt", start: daysFrom(-30), end: new Date(Date.parse(daysFrom(-30)) + 18 * H).toISOString() };
  check("#621: a redelivered or overlapping halt report counts once",
    outageHours([halt, halt, { ...halt, end: new Date(Date.parse(halt.start) + 6 * H).toISOString() }], { from: T - 90 * 86400000, to: T }).halt_hours === 18);
  // Owner decision 2026-12-23 (#187): an hour both halted and degraded is halted only.
  const slow = { kind: "degraded", start: new Date(Date.parse(halt.start) - 6 * H).toISOString(), end: new Date(Date.parse(halt.start) + 24 * H).toISOString() };
  const both = outageHours([slow, halt], { from: T - 90 * 86400000, to: T });
  check("#187: a halt inside a degraded period counts as halted only", both.halt_hours === 18 && both.degraded_hours === 12, both);
  const q = pos("ast_native_overlap");
  const hid = { ...slow, start: halt.start, end: halt.end };
  const sev = (incidents) => { const e = evaluateNative({ ...q, liveness: { ...q.liveness, incidents } }, FIXTURE_PARAMS, { as_of: AS_OF }); return [e.dimensions.find((d) => d.key === "liveness").severity, e.factors.liveness.reason_codes]; };
  check("#187: a degraded report wholly inside a halt changes neither severity nor reasons", JSON.stringify(sev([halt, hid])) === JSON.stringify(sev([halt])), [sev([halt, hid]), sev([halt])]);
  const late = (f) => ({ ...f, as_of: daysFrom(1) });
  const p = pos("ast_native_late");
  const ev = evaluateNative({ ...p, custody: late(p.custody), consensus: late(p.consensus), liquidity: late(p.liquidity), liveness: { ...p.liveness, reviewed_as_of: daysFrom(1) } }, FIXTURE_PARAMS, { as_of: AS_OF });
  check("#621: facts dated after the evaluation time are read as absent",
    ["custody", "consensus_finality", "market_liquidity", "liveness"].every((k) => ev.factors[k].state === "insufficient" && ev.factors[k].reason === "fact_after_evaluation_time"), ev.factors);
  const obs = p.concentration.observations;
  const dup = evaluateNative({ ...p, concentration: { ...p.concentration, observations: [obs[1], obs[0], obs[1], { ...obs[0], as_of: daysFrom(1), operator_shares: [0.5, 0.5] }] } }, FIXTURE_PARAMS, { as_of: AS_OF });
  const ref = evaluateNative(p, FIXTURE_PARAMS, { as_of: AS_OF });
  check("#621: concentration ignores order, identical redeliveries and observations after as_of",
    JSON.stringify(dup.factors.concentration) === JSON.stringify(ref.factors.concentration), [dup.factors.concentration, ref.factors.concentration]);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
