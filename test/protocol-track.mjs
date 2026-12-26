// Protocol-risk research track (#505). Synthetic dossiers only: no fixture
// describes a real protocol's state. No network.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { REFERENCE_BANDS } from "../worker/lib/asset-bands.js";
import { FIXTURES as GATE_FIXTURES, PRT as GATE_PRT, AS_OF as GATE_AS_OF } from "./fixtures/protocol-track/gate-fixtures.mjs";
import { load as yamlLoad } from "js-yaml";
import { mintId } from "../worker/lib/ids.js";
import {
  cardProblems, exclusionsProblems, hierarchyProblems, fixturesProblems, confidenceProblems, matchExclusion,
  NEGATIVE_FIXTURE_KINDS, SOURCE_CLASSES, recordArtifact, gateMissing, gateFor,
} from "../worker/lib/class-gate.js";
import { COMMON_DIMENSIONS, AVAILABILITY } from "../worker/lib/common-dimensions.js";
import { QUANTITIES } from "../worker/lib/quantity.js";
import { REASON_CODES } from "../worker/lib/asset-bands.js";
import { TYPE_NAMES } from "../worker/lib/evidence.js";
import { TAXONOMY_VERSION } from "../worker/lib/loss-events.js";
import {
  PROTOCOL_TRACK_VERSION, QUANTITY, CATEGORY_NAMES, FACTORS, FACTOR_KEYS, FACTOR_STATES, PROTOCOL_STATES, DRAFT_THRESHOLDS, DRAFT_ACTIVATION,
  ENTRY_GATE, NEVER_INPUTS, applicabilityMatrix, subjectKindOf, evaluateProtocol, catalogStatus,
  renderMatrix, renderFactors, renderThresholds, renderCatalog, renderEntryGate, renderFixtures,
  EXCLUSIONS, EXCLUSION_IDS, gateArtifacts, sourceHierarchy, SOURCE_CLASS_OF,
} from "../worker/lib/protocol-track.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

let seq = 0;
const rnd = () => { const b = new Uint8Array(16); b[15] = ++seq; b[12] = 0x77; return b; };
const PRT = mintId("protocol", { random: rnd });
const TOKEN = mintId("asset", { random: rnd });
const DEP = mintId("deployment", { random: rnd });
const COLL = mintId("asset", { random: rnd });
const POSITION = { kind: "position", holder: "0x" + "e5".repeat(20), protocol_id: PRT, market: DEP };
const AS_OF = "2026-12-01T00:00:00Z";
const CHAIN = "eip155:1", ADDR = "0x" + "a7".repeat(20);

const o = (value, over = {}) => ({ protocol_id: PRT, chain_id: CHAIN, address: ADDR, facet: "timelock_delay",
  value_state: value === null ? "none" : "value", value, observed_at: "2026-11-01T00:00:00Z", recorded_at: "2026-11-02T00:00:00Z",
  source_class: "chain_state", source_ref: "fixture:protocol-track/s1", ...over });
const obsOf = (value, over) => ({ observations: [o(value, over)] });
const controls = () => ({ observations: [
  o("0x" + "c1".repeat(20), { facet: "upgrade_authority", holder_type: "timelock" }),
  o("0x" + "c2".repeat(20), { facet: "admin_role", holder_type: "multisig" }),
  o(172800, { facet: "timelock_delay" }),
  o("0x" + "c2".repeat(20), { facet: "pause_power", holder_type: "multisig" }),
] });
const lossReviewed = () => ({ records: [], reviews: [{ subject_id: PRT, reviewer: "analyst:a", reviewed_at: "2026-10-01T00:00:00Z", review_by: "2027-04-01",
  taxonomy_version: TAXONOMY_VERSION, sources_searched: ["fixture:search"], recorded_at: "2026-10-01T00:00:00Z" }] });
const shared = () => ({ control_evidence: controls(), audit_correspondence: obsOf("matches"), oracle_dependence: obsOf("oracle:synthetic-feed"),
  operational_dependencies: obsOf("upstream:none-declared", { source_class: "issuer_disclosure" }), loss_events: lossReviewed() });
const healthy = {
  lending: { ...shared(), collateral_concentration: obsOf({ top_asset: COLL, share: "0.31" }), utilisation_withdrawable: obsOf({ utilisation: "0.62", withdrawable: "38000000" }),
    risk_parameters: obsOf({ ltv: "0.75", liquidation_threshold: "0.8" }), health_factor_definition: obsOf("fixture:docs/health-factor", { source_class: "issuer_disclosure" }),
    reserves: obsOf("1200000"), bad_debt: obsOf(null) },
  dex: { ...shared(), exit_cost_ladder: obsOf({ "10000": "12", "100000": "35", "1000000": "160" }), depth_near_price: obsOf("4500000"),
    provider_concentration: obsOf({ top_provider_share: "0.18" }), pool_imbalance: obsOf("0.51"), incentive_dependence: obsOf("0.2", { source_class: "chain_index" }) },
  liquid_staking: { ...shared(), operator_concentration: obsOf({ top_operator_share: "0.09" }), withdrawal_queue: obsOf({ days: "3" }),
    receipt_discount: obsOf("0.002"), underlying_solvency: obsOf("1.0001"), slashing_record: obsOf(null) },
};
const evalCat = (category, factors, opts = {}) => evaluateProtocol({ subject_id: PRT, category, factors }, { as_of: AS_OF, ...opts });

// ── identifiers ─────────────────────────────────────────────────────────────
check("protocol, token, deployment and position are distinct subject kinds",
  subjectKindOf(PRT) === "protocol" && subjectKindOf(TOKEN) === "token" && subjectKindOf(DEP) === "deployment" && subjectKindOf(POSITION) === "position"
  && new Set([PRT, TOKEN, DEP]).size === 3);
check("a token id or a position is refused as a protocol subject (subject_model_mismatch)",
  [TOKEN, POSITION, DEP, "aave-v3"].every((s) => { const r = evaluateProtocol({ subject_id: s, category: "lending", factors: healthy.lending }, { as_of: AS_OF }); return r.state === "withheld" && r.reasons.join() === "subject_model_mismatch"; }));
check("a position reference needs a prt_ protocol id; a token id in its place is not a position",
  subjectKindOf({ ...POSITION, protocol_id: TOKEN }) === "other");

// ── track definition ───────────────────────────────────────────────────────
check("quantity is ordinal risk_severity, never a probability",
  QUANTITY.key === "risk_severity" && QUANTITIES.risk_severity.value_type === QUANTITY.value_type && QUANTITY.is_probability === false && QUANTITY.direction === QUANTITIES.risk_severity.direction);
check("three categories: lending, dex, liquid_staking", CATEGORY_NAMES.join() === "lending,dex,liquid_staking");
check("every factor maps to a #177 dimension or is class-specific with a justification",
  FACTORS.every((f) => COMMON_DIMENSIONS.includes(f.maps_to) || (f.maps_to === "class_specific" && f.justification?.length > 20)));
check("every factor is tagged M2-external or later-first-party", FACTORS.every((f) => ["M2-external", "later-first-party"].includes(f.availability) && AVAILABILITY.includes(f.availability)));
check("every factor names #194 evidence types, an input and a window", FACTORS.every((f) => f.evidence_types.length && f.evidence_types.every((t) => TYPE_NAMES.includes(t)) && f.input && f.window));
check("factor keys are unique and none is an audit count, TVL, capitalization or legacy score",
  new Set(FACTOR_KEYS).size === FACTOR_KEYS.length && !FACTOR_KEYS.some((k) => /audit_?count|tvl|market_?cap|capitali|legacy|score/i.test(k)));
{
  const m = applicabilityMatrix();
  check("applicability matrix covers every factor × category with explicit not-applicable",
    FACTOR_KEYS.every((k) => CATEGORY_NAMES.every((c) => ["applies", "not-applicable"].includes(m[k][c]))) && Object.values(m).some((r) => Object.values(r).includes("not-applicable")));
  check("lending, DEX and LST factors from #505 are present",
    ["collateral_concentration", "utilisation_withdrawable", "risk_parameters", "reserves", "bad_debt", "health_factor_definition"].every((k) => m[k].lending === "applies" && m[k].dex === "not-applicable")
    && ["exit_cost_ladder", "depth_near_price", "provider_concentration", "pool_imbalance", "incentive_dependence"].every((k) => m[k].dex === "applies" && m[k].lending === "not-applicable")
    && ["operator_concentration", "withdrawal_queue", "receipt_discount", "slashing_record", "underlying_solvency"].every((k) => m[k].liquid_staking === "applies"));
  check("shared factors apply to every category", ["control_evidence", "audit_correspondence", "oracle_dependence", "operational_dependencies", "loss_events"].every((k) => CATEGORY_NAMES.every((c) => m[k][c] === "applies")));
  check("solvency and market discount are separate LST factors on different dimensions",
    FACTORS.find((f) => f.key === "underlying_solvency").maps_to !== FACTORS.find((f) => f.key === "receipt_discount").maps_to);
}
check("every draft threshold and staleness limit is null, 'to be set after baseline measurement'",
  FACTOR_KEYS.every((k) => DRAFT_THRESHOLDS[k].severity_cutoffs === null && DRAFT_THRESHOLDS[k].staleness_limit_ms === null && /baseline measurement/.test(DRAFT_THRESHOLDS[k].note)));
check("draft is not activated and has not passed the gate", DRAFT_ACTIVATION.activated === false && DRAFT_ACTIVATION.gate_passed === false && DRAFT_ACTIVATION.state === "in_research");
check("states are the #505 vocabularies", FACTOR_STATES.length === 6 && PROTOCOL_STATES.join() === "rated,dimensions-only,withheld,excluded,category-not-supported");

// ── fixtures ───────────────────────────────────────────────────────────────
for (const c of CATEGORY_NAMES) {
  const r = evalCat(c, healthy[c]);
  const applicable = Object.entries(r.factors).filter(([, v]) => v.state !== "not-applicable");
  check(`fixture healthy ${c}: every applicable factor assessed or observed-none; overall withheld only because thresholds are unset`,
    applicable.every(([, v]) => v.state === "assessed" || v.state === "observed-none") && r.state === "withheld"
    && r.reasons.join() === "class_model_not_ready" && r.details.includes("thresholds_unset"), r);
  check(`fixture healthy ${c}: no severity, score, rating value or probability in the output`,
    !/"(severity|score|rating|overall|probability|level|band)"\s*:/.test(JSON.stringify(r)));
}
{
  const r = evalCat("lending", { ...healthy.lending, collateral_concentration: obsOf({ top_asset: COLL, share: "0.92" }) });
  check("fixture dominant collateral: recorded as assessed with its share, overall still withheld",
    r.factors.collateral_concentration.state === "assessed" && r.factors.collateral_concentration.value.share === "0.92" && r.state === "withheld");
  const bd = evalCat("lending", { ...healthy.lending, bad_debt: obsOf("250000") });
  check("fixture recorded bad debt: assessed with the amount; healthy market's bad debt is observed-none (not zero)",
    bd.factors.bad_debt.state === "assessed" && bd.factors.bad_debt.value === "250000" && evalCat("lending", healthy.lending).factors.bad_debt.state === "observed-none"
    && !("value" in evalCat("lending", healthy.lending).factors.bad_debt));
  const sp = evalCat("dex", { ...healthy.dex, provider_concentration: obsOf({ top_provider_share: "1" }) });
  check("fixture single-provider depth: provider concentration assessed at the full share", sp.factors.provider_concentration.state === "assessed" && sp.factors.provider_concentration.value.top_provider_share === "1");
  const discount = { observations: [o("0.04", { observed_at: "2026-09-01T00:00:00Z", recorded_at: "2026-09-01T00:00:00Z" }), o("0.05", { observed_at: "2026-11-01T00:00:00Z" })] };
  const ds = evalCat("liquid_staking", { ...healthy.liquid_staking, receipt_discount: discount });
  check("fixture sustained receipt discount with unchanged solvency: discount and solvency reported separately",
    ds.factors.receipt_discount.state === "assessed" && ds.factors.receipt_discount.value === "0.05"
    && JSON.stringify(ds.factors.underlying_solvency) === JSON.stringify(evalCat("liquid_staking", healthy.liquid_staking).factors.underlying_solvency));
  for (const c of CATEGORY_NAMES) {
    const { control_evidence, ...rest } = healthy[c];
    const r2 = evalCat(c, rest);
    check(`fixture missing control evidence (${c}): insufficient, never neutral, and the rating is withheld`,
      r2.factors.control_evidence.state === "insufficient" && r2.reasons.includes("required_dimension_insufficient") && r2.state === "withheld");
  }
  const partial = evalCat("lending", { ...healthy.lending, control_evidence: { observations: controls().observations.filter((x) => x.facet !== "timelock_delay") } });
  check("control evidence with an unknown timelock is insufficient", partial.factors.control_evidence.state === "insufficient" && partial.factors.control_evidence.facets.timelock_delay === "unknown");
  check("missing parameter evidence is insufficient", evalCat("lending", { ...healthy.lending, risk_parameters: undefined }).factors.risk_parameters.state === "insufficient");
  check("missing liquidity evidence is insufficient", evalCat("dex", { ...healthy.dex, exit_cost_ladder: { observations: [] } }).factors.exit_cost_ladder.state === "insufficient");
  check("missing health factor definition is insufficient: one formula is not assumed", evalCat("lending", { ...healthy.lending, health_factor_definition: undefined }).factors.health_factor_definition.state === "insufficient");
  const un = evaluateProtocol({ subject_id: PRT, category: "yield", factors: healthy.lending }, { as_of: AS_OF });
  check("fixture unsupported category: category-not-supported with class_model_not_ready", un.state === "category-not-supported" && un.reasons.join() === "class_model_not_ready");
  check("excluded protocol", evaluateProtocol({ subject_id: PRT, category: "dex", excluded: { reason_code: "fork_without_evidence" }, factors: {} }, { as_of: AS_OF }).state === "excluded");
  const conflict = evalCat("lending", { ...healthy.lending, bad_debt: { observations: [o(null), o("90000", { source_ref: "fixture:protocol-track/s2" })] } });
  check("conflicting sources on a required factor: conflicting, sources_in_conflict", conflict.factors.bad_debt.state === "conflicting" && conflict.reasons.includes("sources_in_conflict"));
  const notAdmitted = evalCat("lending", { ...healthy.lending, utilisation_withdrawable: obsOf("0.5", { source_ref: "https://gateway.thegraph.com/api/x" }) });
  check("a source without a #195 grant leaves the factor insufficient", notAdmitted.factors.utilisation_withdrawable.reason === "source_not_admitted_195" && notAdmitted.details.includes("source_not_admitted_195"));
  // What an observation must state before it is evidence (#505).
  const one = (key, over, category = "lending") => evalCat(category, { ...healthy[category], [key]: { observations: [{ ...o("1200000"), ...over }] } }).factors[key];
  const refused = { null: [{ value: null }, "value_not_usable"], undefined: [{ value: undefined }, "value_not_usable"], NaN: [{ value: NaN }, "value_not_usable"], empty: [{ value: "" }, "value_not_usable"],
    unknown: [{ value: "unknown" }, "value_not_usable"], "n/a": [{ value: "n/a" }, "value_not_usable"], unavailable: [{ value: "Unavailable" }, "value_not_usable"], dash: [{ value: { amount: "-" } }, "value_not_usable"], "empty object": [{ value: {} }, "value_not_usable"], "null inside": [{ value: { amount: null } }, "value_not_usable"],
    "no state": [{ value_state: undefined }, "value_state_invalid"], "unknown state": [{ value_state: "maybe" }, "value_state_invalid"], "none with an amount": [{ value_state: "none" }, "value_state_contradicts_value"],
    "no source": [{ source_ref: undefined }, "source_ref_missing"], "blank source": [{ source_ref: " " }, "source_ref_missing"],
    "unlisted source class": [{ source_class: "blog" }, "source_class_not_accepted"], "class this factor does not accept": [{ source_class: "curated_research" }, "source_class_not_accepted"] };
  for (const [name, [over, reason]] of Object.entries(refused)) check(`an observation is not evidence: ${name}`, one("reserves", over).state === "insufficient" && one("reserves", over).reason === reason, one("reserves", over));
  check("the same observation, complete, is evidence", one("reserves", {}).state === "assessed" && one("reserves", { value: "0" }).state === "assessed");
  check("control evidence follows the same rule", evalCat("dex", { ...healthy.dex, control_evidence: { observations: controls().observations.map((x) => ({ ...x, value: "" })) } }).factors.control_evidence.reason === "value_not_usable");
  check("a never-input cannot enter inside a value", ["tvl", "TVL_usd", "market_cap", "audit_count"].every((k) => one("utilisation_withdrawable", { value: { [k]: "9000000000" } }).reason === "never_an_input"));
  check("an audit counts only as an established correspondence, never as a number", one("audit_correspondence", { value: 14 }).reason === "value_not_usable" && one("audit_correspondence", { value: "matches" }).state === "assessed"
    && one("audit_correspondence", { value: "changed-since" }).state === "assessed" && ["not-assessed", "not-stated"].every((v) => one("audit_correspondence", { value: v }).reason === "correspondence_not_established"));
  const late = { observed_at: "2026-11-30T00:00:00Z", recorded_at: "2026-12-02T00:00:00Z" };
  const plus = (over) => evalCat("lending", { ...healthy.lending, reserves: { observations: [o("1200000"), { ...o("5"), ...late, ...over }] } }).factors.reserves;
  check("a record made after the as-of changes nothing, even a broken or foreign one", [{}, { value: null }, { protocol_id: "prt_other" }, { source_ref: "https://gateway.thegraph.com/api/x" }].every((x) => JSON.stringify(plus(x)) === JSON.stringify(evalCat("lending", healthy.lending).factors.reserves)));
  check("loss events: none recorded is observed-none, no review is insufficient, an event is assessed",
    evalCat("dex", healthy.dex).factors.loss_events.state === "observed-none" && evalCat("dex", { ...healthy.dex, loss_events: undefined }).factors.loss_events.state === "insufficient");
  check("evaluation needs an as_of", throws(() => evaluateProtocol({ subject_id: PRT, category: "dex", factors: {} }, {})));
  check("every reason is a #178 reason code", [r, bd, sp, ds, partial, un, conflict, notAdmitted].every((x) => x.reasons.every((c) => REASON_CODES.includes(c))));
}

// thresholds set and gate passed (synthetic, test-only) still produce no rating
{
  const set = Object.fromEntries(FACTOR_KEYS.map((k) => [k, { severity_cutoffs: ["synthetic"], staleness_limit_ms: null }]));
  const full = evalCat("dex", healthy.dex, { thresholds: set, gate_passed: true });
  const { control_evidence, ...rest } = healthy.dex;
  const missing = evalCat("dex", rest, { thresholds: set, gate_passed: true });
  check("with thresholds and gate (test-only), missing evidence gives dimensions-only and complete evidence still withholds until the #178 band rule",
    missing.state === "dimensions-only" && full.state === "withheld" && full.details.includes("band_rule_unset_178") && full.reasons.length === 0);
  const staleSet = Object.fromEntries(FACTOR_KEYS.map((k) => [k, { severity_cutoffs: ["synthetic"], staleness_limit_ms: 86_400_000 }]));
  check("a set staleness limit makes old evidence stale (input_stale)", evalCat("dex", healthy.dex, { thresholds: staleSet, gate_passed: true }).reasons.includes("input_stale"));
}

// never inputs: audit count, TVL, capitalization and the legacy composite
{
  const injected = { audit_count: 14, audits: Array.from({ length: 14 }, (_, i) => ({ auditor: `a${i}` })), tvl: "9000000000", tvl_usd: 9e9, market_cap: "5000000000",
    token_capitalization: "5000000000", legacy_protocol_score: 97, score: 97, protocol_safety_score: 97 };
  const same = CATEGORY_NAMES.every((c) => {
    const base = JSON.stringify(evalCat(c, healthy[c]));
    const top = JSON.stringify(evaluateProtocol({ subject_id: PRT, category: c, factors: healthy[c], ...injected }, { as_of: AS_OF }));
    const inside = JSON.stringify(evalCat(c, { ...healthy[c], ...injected }));
    return base === top && base === inside;
  });
  check("injected audit count, TVL, capitalization and legacy score change nothing", same);
  const { control_evidence, ...rest } = healthy.lending;
  check("injected audit count cannot stand in for missing control evidence",
    evalCat("lending", { ...rest, audit_count: 30 }).factors.control_evidence.state === "insufficient");
  const src = readFileSync("worker/lib/protocol-track.js", "utf8");
  check("the evaluator imports no legacy scorer and reads no never-input", !/protocol-score|from '\.\/score\.js'|legacy-additive|index\.js/.test(src)
    && !/\.(tvl|market_cap|audit_count|audits)\b|\[['"](tvl|market_cap|audit_count)['"]\]/.test(src) && NEVER_INPUTS.length === 5);
}

// ── catalog ────────────────────────────────────────────────────────────────
const yml = yamlLoad(readFileSync("_data/protocols.yml", "utf8"));
const protocols = Array.isArray(yml) ? yml : yml.protocols;
{
  const st = catalogStatus(protocols, { as_of: "2026-12-14T00:00:00Z" });
  const inTrack = st.filter((s) => s.state !== "category-not-supported");
  check("each catalog protocol in the three categories is listed with factor states and a withheld reason",
    inTrack.length === protocols.filter((p) => ["lending", "dex", "liquid_staking"].includes(p.category)).length && inTrack.length >= 10
    && inTrack.every((s) => s.state === "withheld" && s.reasons.includes("class_model_not_ready") && Object.values(s.factors).every((v) => v === "insufficient" || v === "not-applicable")));
  check("catalog protocols outside the three categories are category-not-supported", st.filter((s) => s.state === "category-not-supported").every((s) => !["lending", "dex", "liquid_staking"].includes(s.catalog_category)));
  const ids = new Map(); const resolveId = (slug) => { if (!ids.has(slug)) ids.set(slug, mintId("protocol", { random: rnd })); return ids.get(slug); };
  const resolved = catalogStatus(protocols, { as_of: AS_OF, resolveId });
  check("with registry ids resolved, catalog rows are keyed by prt_ ids and still withheld",
    resolved.filter((s) => s.state !== "category-not-supported").every((s) => subjectKindOf(s.subject_id) === "protocol" && s.state === "withheld"));

  // ── track document ──────────────────────────────────────────────────────
  const doc = readFileSync("docs/models/tracks/protocol.md", "utf8");
  check("track document passes the #186 card checks (headings, no banned words, validation status)", cardProblems({ markdown: doc }).length === 0, cardProblems({ markdown: doc }));
  const block = (name) => { const m = new RegExp(`<!-- generated:${name} -->\\n([\\s\\S]*?)\\n<!-- /generated:${name} -->`).exec(doc); return m ? m[1] : null; };
  check("generated matrix, factor list, thresholds and entry gate match the library",
    block("matrix") === renderMatrix() && block("factors") === renderFactors() && block("thresholds") === renderThresholds() && block("gate") === renderEntryGate());
  check("generated catalog status matches the generator over _data/protocols.yml", block("catalog") === renderCatalog(st));
  check("track document states ordinal severity, not a probability, and the version", /ordinal severity level/.test(doc) && /\*\*not a probability\*\*/.test(doc) && doc.includes(PROTOCOL_TRACK_VERSION));
  check("track document states the subject id rule and the class-gate follow-up",
    /`prt_` id/.test(doc) && /`ast_` id/.test(doc) && /no position id kind/.test(doc) && /CLASS_TRACKS/.test(doc) && ENTRY_GATE.some((g) => g.id === "class_track_registered"));
  check("track document lists #195 source admission for The Graph, the Aave API and Compound data", /The Graph/.test(doc) && /Aave GraphQL API/.test(doc) && /Compound data/.test(doc));
}

// ── #186 gate artifacts: fixtures set, exclusions, source hierarchy, confidence rules ──
{
  const ARTIFACT_FILE = "docs/models/tracks/protocol.artifacts.json";
  const outcome = new Map();
  for (const f of GATE_FIXTURES) {
    let r = null, ok = false;
    try { r = evaluateProtocol(f.dossier, { as_of: GATE_AS_OF, ...(f.opts || {}) }); ok = !!f.expect(r); } catch (e) { r = { error: String(e) }; }
    outcome.set(f.id, { ok, r });
    if (!ok) console.log(`      fixture ${f.id} → ${JSON.stringify(r)}`);
  }
  const tally = (k) => { const xs = GATE_FIXTURES.filter((f) => f.kind === k); const passed = xs.filter((f) => outcome.get(f.id).ok).length; return { count: xs.length, passed, failed: xs.length - passed }; };
  const fixturesArtifact = { positive: tally("positive"), negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, tally(k)])) };
  check("gate fixtures: ids unique and every kind is a #186 kind", new Set(GATE_FIXTURES.map((f) => f.id)).size === GATE_FIXTURES.length
    && GATE_FIXTURES.every((f) => f.kind === "positive" || NEGATIVE_FIXTURE_KINDS.includes(f.kind)));
  for (const k of ["positive", ...NEGATIVE_FIXTURE_KINDS]) {
    const t = k === "positive" ? fixturesArtifact.positive : fixturesArtifact.negative[k];
    check(`gate fixtures ${k}: ${t.passed}/${t.count} behave as stated`, t.count >= 2 && t.failed === 0, GATE_FIXTURES.filter((f) => f.kind === k && !outcome.get(f.id).ok).map((f) => f.id));
  }
  check("fixtures artifact passes the #186 fixtures check", fixturesProblems(fixturesArtifact).length === 0, fixturesProblems(fixturesArtifact));
  check("no gate fixture output carries a severity, score, rating value or probability",
    [...outcome.values()].every(({ r }) => !/"(severity|score|rating|overall|probability|level|band)"\s*:/.test(JSON.stringify(r))));
  check("every gate fixture reason is a #178 reason code", [...outcome.values()].every(({ r }) => (r.reasons || []).every((c) => REASON_CODES.includes(c))));
  check("an upper-case prt_ id is the same subject: its own evidence is not treated as another protocol's", outcome.get("pos-uppercase-id").ok && outcome.get("pos-uppercase-id").r.subject_id === GATE_PRT);

  const art = gateArtifacts();
  check("exclusions artifact passes the #186 check", exclusionsProblems(art.exclusions).length === 0, exclusionsProblems(art.exclusions));
  check("source hierarchy artifact passes the #186 check and covers every factor",
    hierarchyProblems(art.source_hierarchy).length === 0 && FACTOR_KEYS.every((k) => art.source_hierarchy.features.some((f) => f.feature === k)), hierarchyProblems(art.source_hierarchy));
  check("confidence rules artifact passes the #186 check", confidenceProblems(art.confidence_rules).length === 0, confidenceProblems(art.confidence_rules));
  check("source hierarchy: every evidence type maps to a #186 source class; max age unset; required factors withhold on disagreement",
    Object.values(SOURCE_CLASS_OF).every((c) => SOURCE_CLASSES.includes(c)) && FACTORS.every((f) => f.evidence_types.every((t) => SOURCE_CLASS_OF[t]))
    && sourceHierarchy().features.every((x) => x.max_age_days === null && (FACTORS.find((f) => f.key === x.feature).required ? x.on_disagreement === "withhold" : true)));
  check("every exclusion withholds with its own reason code (the evaluator, fixtures and artifact agree)",
    EXCLUSIONS.every((e) => {
      const ids = [...outcome.values()].map(({ r }) => r).filter((r) => (r.details || []).includes(e.id));
      return ids.length > 0 && ids.every((r) => r.reasons.join() === e.reason_code);
    }), EXCLUSION_IDS);
  {
    const items = { items: EXCLUSIONS.map((x) => ({ ...x, match: { field: "fixture_exclusion", equals: x.id } })) };
    check("each exclusion is matchable by the #186 matcher", EXCLUSIONS.every((e) => { const m = matchExclusion({ fixture_exclusion: e.id }, items); return m?.excluded_by === e.id && m.exclusion_reason === e.reason_code; }));
  }
  // The stored artifact file is the rendered form of gateArtifacts() plus the fixtures tally.
  const stored = { ...art, fixtures: fixturesArtifact };
  const rendered = JSON.stringify(stored, null, 2) + "\n";
  if (process.env.UPDATE_FIXTURES) writeFileSync(ARTIFACT_FILE, rendered);
  check(`${ARTIFACT_FILE} matches the library and the fixture results (UPDATE_FIXTURES=1 regenerates)`, readFileSync(ARTIFACT_FILE, "utf8") === rendered);

  let doc = readFileSync("docs/models/tracks/protocol.md", "utf8");
  const re = /<!-- generated:fixtures -->\n[\s\S]*?\n<!-- \/generated:fixtures -->/;
  const block = `<!-- generated:fixtures -->\n${renderFixtures(fixturesArtifact)}\n<!-- /generated:fixtures -->`;
  if (process.env.UPDATE_FIXTURES && re.test(doc)) { doc = doc.replace(re, block); writeFileSync("docs/models/tracks/protocol.md", doc); }
  check("track document's fixture table matches the fixtures artifact", re.exec(doc)?.[0] === block);
  check("track document names every exclusion id", EXCLUSION_IDS.every((id) => doc.includes("`" + id + "`")), EXCLUSION_IDS.filter((id) => !doc.includes("`" + id + "`")));

  // All five artifacts recorded against a registered draft version: each passes structurally; only sign-off is missing.
  const T0 = "2026-12-10T00:00:00.000Z";
  const db = new D1(path.join(process.cwd(), "migrations"));
  await registerFamily(db, { family_id: "protocol-risk", quantity: "risk_severity", description: "#505 research draft", outside_gate: 0 }, T0);
  // Test-only registration parameters: the shipped draft has every threshold null and is never registered by this test's caller.
  const params = { quantity: "risk_severity", direction: "higher_is_more_risk", horizon: "P90D", severity_scale: { min: 0, max: 100 },
    bands: REFERENCE_BANDS.bands.map((b) => ({ ...b })), hysteresis: 0, dimensions: { required: FACTORS.filter((f) => f.required).map((f) => f.key), optional: [] },
    aggregation: { method: "worst_of" }, onboarding: { min_required_assessed: null, min_coverage: null, min_sources: null, max_input_age_days: null, min_history_days: null, effective_from: null } };
  const v = await registerVersion(db, { family_id: "protocol-risk", version: "0.1.0-draft", class_label: "protocol", subject_types: ["protocol"], params,
    author_role: "risk_research", card_ref: "docs/models/tracks/protocol.md" }, T0);
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "draft", at: T0 });
  const content = { model_card: { markdown: doc }, exclusions: art.exclusions, source_hierarchy: art.source_hierarchy, fixtures: fixturesArtifact, confidence_rules: art.confidence_rules };
  for (const [k, c] of Object.entries(content)) await recordArtifact(db, v.version_id, k, c, { author_role: "risk_research", at: T0 });
  const missing = await gateMissing(db, v.version_id);
  check("all five #186 artifacts pass structurally; only reviewer sign-off is missing", missing.length === 5 && missing.every((m) => m.endsWith("(no reviewer sign-off)")), missing);
  let err = null;
  try { await transition(db, v.version_id, "canary", { actor_role: "model_owner", reason: "attempt", at: T0, gate: gateFor(db) }); } catch (e) { err = e; }
  check("promotion to canary is refused while the gate is not passed", err?.code === "gate_not_passed", err?.message);
}

// ── evidence that names nobody ──────────────────────────────────────────────
{
  const unnamed = { observations: controls().observations.map(({ protocol_id, ...x }) => x) };
  const good = evalCat("lending", healthy.lending), r = evalCat("lending", { ...healthy.lending, control_evidence: unnamed });
  const mentions = (x) => JSON.stringify(x).includes("evidence_for_other_subject");
  check("control observations that name no protocol are not borrowed", mentions(r) && !mentions(good), r);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
