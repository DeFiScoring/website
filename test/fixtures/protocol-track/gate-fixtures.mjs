// #186 fixture set for the protocol-risk track (#505): one positive group and
// the six negative kinds of worker/lib/class-gate.js NEGATIVE_FIXTURE_KINDS.
// Synthetic only: no fixture describes a real protocol's state, and every id
// is minted from a fixed counter. Each fixture names the dossier, the options
// and what the evaluator must return; test/protocol-track.mjs runs them and
// derives the fixtures artifact (count / passed / failed per kind).
import { mintId } from "../../../worker/lib/ids.js";
import { TAXONOMY_VERSION } from "../../../worker/lib/loss-events.js";
import { FACTOR_KEYS } from "../../../worker/lib/protocol-track.js";

let seq = 0;
const rnd = () => { const b = new Uint8Array(16); b[15] = ++seq; b[12] = 0x5a; return b; };
export const PRT = mintId("protocol", { random: rnd });
export const OTHER_PRT = mintId("protocol", { random: rnd });
const TOKEN = mintId("asset", { random: rnd });
const DEP = mintId("deployment", { random: rnd });
const COLL = mintId("asset", { random: rnd });
export const AS_OF = "2026-12-01T00:00:00Z";
const CHAIN = "eip155:1", ADDR = "0x" + "b8".repeat(20);

const o = (value, over = {}) => ({ protocol_id: PRT, chain_id: CHAIN, address: ADDR, facet: "timelock_delay",
  value_state: value === null ? "none" : "value", value, observed_at: "2026-11-01T00:00:00Z", recorded_at: "2026-11-02T00:00:00Z",
  source_class: "chain_state", source_ref: "fixture:protocol-gate/s1", ...over });
const obsOf = (value, over) => ({ observations: [o(value, over)] });
const controls = (over = {}) => ({ observations: [
  o("0x" + "d1".repeat(20), { facet: "upgrade_authority", holder_type: "timelock", ...over }),
  o("0x" + "d2".repeat(20), { facet: "admin_role", holder_type: "multisig", ...over }),
  o(86400, { facet: "timelock_delay", ...over }),
  o("0x" + "d2".repeat(20), { facet: "pause_power", holder_type: "multisig", ...over }),
] });
const lossReviewed = () => ({ records: [], reviews: [{ subject_id: PRT, reviewer: "analyst:a", reviewed_at: "2026-10-01T00:00:00Z", review_by: "2027-04-01",
  taxonomy_version: TAXONOMY_VERSION, sources_searched: ["fixture:search"], recorded_at: "2026-10-01T00:00:00Z" }] });
const shared = () => ({ control_evidence: controls(), audit_correspondence: obsOf("matches"), oracle_dependence: obsOf("oracle:synthetic-feed"),
  operational_dependencies: obsOf("upstream:none-declared", { source_class: "issuer_disclosure" }), loss_events: lossReviewed() });
const healthy = {
  lending: () => ({ ...shared(), collateral_concentration: obsOf({ top_asset: COLL, share: "0.28" }), utilisation_withdrawable: obsOf({ utilisation: "0.55", withdrawable: "41000000" }),
    risk_parameters: obsOf({ ltv: "0.7", liquidation_threshold: "0.78" }), health_factor_definition: obsOf("fixture:docs/health-factor", { source_class: "issuer_disclosure" }),
    reserves: obsOf("900000"), bad_debt: obsOf(null) }),
  dex: () => ({ ...shared(), exit_cost_ladder: obsOf({ "10000": "10", "100000": "31", "1000000": "150" }), depth_near_price: obsOf("3900000"),
    provider_concentration: obsOf({ top_provider_share: "0.2" }), pool_imbalance: obsOf("0.5"), incentive_dependence: obsOf("0.15", { source_class: "chain_index" }) }),
  liquid_staking: () => ({ ...shared(), operator_concentration: obsOf({ top_operator_share: "0.08" }), withdrawal_queue: obsOf({ days: "4" }),
    receipt_discount: obsOf("0.003"), underlying_solvency: obsOf("1.0002"), slashing_record: obsOf(null) }),
};
const without = (obj, key) => { const { [key]: _drop, ...rest } = obj; return rest; };
const dossier = (category, factors, over = {}) => ({ subject_id: PRT, category, factors, ...over });

/** Test-only thresholds: every factor set, so only the evidence decides. Never shipped. */
const SET = Object.fromEntries(FACTOR_KEYS.map((k) => [k, { severity_cutoffs: ["synthetic"], staleness_limit_ms: null }]));
const SET_STALE = Object.fromEntries(FACTOR_KEYS.map((k) => [k, { severity_cutoffs: ["synthetic"], staleness_limit_ms: 7 * 86_400_000 }]));

const applicableOk = (r) => Object.values(r.factors).every((v) => ["assessed", "observed-none", "not-applicable"].includes(v.state));
const withheldDraft = (r) => r.state === "withheld" && r.reasons.join() === "class_model_not_ready" && r.details.includes("thresholds_unset");
const missingRequired = (key) => (r) => r.factors[key]?.state === "insufficient" && r.reasons.includes("required_dimension_insufficient") && r.state !== "rated";
const mismatch = (r) => r.state === "withheld" && r.reasons.join() === "subject_model_mismatch" && Object.keys(r.factors).length === 0;

export const FIXTURES = [
  // positive: evidence complete; the draft withholds only because thresholds are unset
  { id: "pos-healthy-lending", kind: "positive", dossier: dossier("lending", healthy.lending()), expect: (r) => applicableOk(r) && withheldDraft(r) },
  { id: "pos-healthy-dex", kind: "positive", dossier: dossier("dex", healthy.dex()), expect: (r) => applicableOk(r) && withheldDraft(r) },
  { id: "pos-healthy-lst", kind: "positive", dossier: dossier("liquid_staking", healthy.liquid_staking()), expect: (r) => applicableOk(r) && withheldDraft(r) },
  { id: "pos-dominant-collateral", kind: "positive", dossier: dossier("lending", { ...healthy.lending(), collateral_concentration: obsOf({ top_asset: COLL, share: "0.94" }) }),
    expect: (r) => r.factors.collateral_concentration.state === "assessed" && r.factors.collateral_concentration.value.share === "0.94" && withheldDraft(r) },
  { id: "pos-recorded-bad-debt", kind: "positive", dossier: dossier("lending", { ...healthy.lending(), bad_debt: obsOf("310000") }),
    expect: (r) => r.factors.bad_debt.state === "assessed" && r.factors.bad_debt.value === "310000" && withheldDraft(r) },
  { id: "pos-single-provider", kind: "positive", dossier: dossier("dex", { ...healthy.dex(), provider_concentration: obsOf({ top_provider_share: "1" }) }),
    expect: (r) => r.factors.provider_concentration.value.top_provider_share === "1" && withheldDraft(r) },
  { id: "pos-receipt-discount", kind: "positive", dossier: dossier("liquid_staking", { ...healthy.liquid_staking(), receipt_discount: obsOf("0.06") }),
    expect: (r) => r.factors.receipt_discount.value === "0.06" && r.factors.underlying_solvency.value === "1.0002" && withheldDraft(r) },

  // missing_required_input: insufficient, never a neutral default
  ...["lending", "dex", "liquid_staking"].map((c) => ({ id: `neg-missing-control-${c}`, kind: "missing_required_input",
    dossier: dossier(c, without(healthy[c](), "control_evidence")), opts: { thresholds: SET, gate_passed: true },
    expect: (r) => missingRequired("control_evidence")(r) && r.state === "dimensions-only" })),
  { id: "neg-missing-risk-parameters", kind: "missing_required_input", dossier: dossier("lending", without(healthy.lending(), "risk_parameters")), expect: missingRequired("risk_parameters") },
  { id: "neg-missing-health-factor", kind: "missing_required_input", dossier: dossier("lending", without(healthy.lending(), "health_factor_definition")), expect: missingRequired("health_factor_definition") },
  { id: "neg-missing-exit-cost", kind: "missing_required_input", dossier: dossier("dex", { ...healthy.dex(), exit_cost_ladder: { observations: [] } }), expect: missingRequired("exit_cost_ladder") },
  { id: "neg-unknown-timelock", kind: "missing_required_input",
    dossier: dossier("lending", { ...healthy.lending(), control_evidence: { observations: controls().observations.map((x) => (x.facet === "timelock_delay" ? { ...x, value_state: "unknown", value: null } : x)) } }),
    expect: (r) => missingRequired("control_evidence")(r) && r.factors.control_evidence.facets.timelock_delay === "unknown" },

  // stale_input: only with a (test-only) staleness limit; with the draft's null limit freshness stays unknown
  { id: "neg-stale-bad-debt", kind: "stale_input", dossier: dossier("lending", { ...healthy.lending(), bad_debt: obsOf(null, { observed_at: "2026-06-01T00:00:00Z", recorded_at: "2026-06-01T00:00:00Z" }) }),
    opts: { thresholds: SET_STALE, gate_passed: true }, expect: (r) => r.factors.bad_debt.state === "stale" && r.reasons.includes("input_stale") && r.state === "dimensions-only" },
  { id: "neg-stale-withdrawal-queue", kind: "stale_input", dossier: dossier("liquid_staking", { ...healthy.liquid_staking(), withdrawal_queue: obsOf({ days: "4" }, { observed_at: "2026-08-01T00:00:00Z", recorded_at: "2026-08-01T00:00:00Z" }) }),
    opts: { thresholds: SET_STALE, gate_passed: true }, expect: (r) => r.factors.withdrawal_queue.state === "stale" && r.reasons.includes("input_stale") },
  { id: "neg-stale-unset-limit", kind: "stale_input", dossier: dossier("lending", { ...healthy.lending(), bad_debt: obsOf(null, { observed_at: "2026-06-01T00:00:00Z", recorded_at: "2026-06-01T00:00:00Z" }) }),
    expect: (r) => r.factors.bad_debt.state === "observed-none" && !r.reasons.includes("input_stale") && withheldDraft(r) },

  // conflicting_sources: two sources disagree; never averaged or resolved silently
  { id: "neg-conflict-bad-debt", kind: "conflicting_sources", dossier: dossier("lending", { ...healthy.lending(), bad_debt: { observations: [o(null), o("75000", { source_ref: "fixture:protocol-gate/s2" })] } }),
    expect: (r) => r.factors.bad_debt.state === "conflicting" && r.reasons.includes("sources_in_conflict") },
  { id: "neg-conflict-operators", kind: "conflicting_sources",
    dossier: dossier("liquid_staking", { ...healthy.liquid_staking(), operator_concentration: { observations: [o({ top_operator_share: "0.08" }), o({ top_operator_share: "0.31" }, { source_ref: "fixture:protocol-gate/s2" })] } }),
    expect: (r) => r.factors.operator_concentration.state === "conflicting" && r.reasons.includes("sources_in_conflict") },
  { id: "neg-conflict-control", kind: "conflicting_sources",
    dossier: dossier("dex", { ...healthy.dex(), control_evidence: { observations: [...controls().observations, o(0, { facet: "timelock_delay", value_state: "none", value: null, source_ref: "fixture:protocol-gate/s3" })] } }),
    expect: (r) => r.factors.control_evidence.state === "conflicting" && r.reasons.includes("sources_in_conflict") },

  // excluded_structure: an exclusion in the artifact withholds with its own reason code
  { id: "neg-excluded-fork", kind: "excluded_structure", dossier: dossier("dex", healthy.dex(), { excluded: { reason_code: "fork_without_evidence" } }),
    expect: (r) => r.state === "excluded" && r.reasons.join() === "subject_excluded" && r.details.join() === "fork_without_evidence" && !Object.keys(r.factors).length },
  { id: "neg-excluded-identity", kind: "excluded_structure", dossier: dossier("lending", healthy.lending(), { excluded: { reason_code: "protocol_identity_unverified" } }),
    expect: (r) => r.state === "excluded" && r.reasons.join() === "subject_excluded" },
  { id: "neg-excluded-tombstoned", kind: "excluded_structure", dossier: dossier("liquid_staking", healthy.liquid_staking(), { excluded: { reason_code: "protocol_tombstoned" } }),
    expect: (r) => r.state === "excluded" && r.reasons.join() === "subject_tombstoned" },
  { id: "neg-excluded-unlisted-code", kind: "excluded_structure", dossier: dossier("dex", healthy.dex(), { excluded: { reason_code: "not_in_artifact" } }),
    expect: (r) => r.state === "excluded" && r.reasons.join() === "subject_excluded" && r.details.includes("exclusion_not_in_artifact") },

  // mislabelled_class: a token, deployment or position is not a protocol; bridges and oracles are not this track
  { id: "neg-token-as-protocol", kind: "mislabelled_class", dossier: dossier("lending", healthy.lending(), { subject_id: TOKEN }), expect: mismatch },
  { id: "neg-deployment-as-protocol", kind: "mislabelled_class", dossier: dossier("dex", healthy.dex(), { subject_id: DEP }), expect: mismatch },
  { id: "neg-position-as-protocol", kind: "mislabelled_class", dossier: dossier("lending", healthy.lending(), { subject_id: { kind: "position", holder: "0x" + "e6".repeat(20), protocol_id: PRT, market: DEP } }), expect: mismatch },
  { id: "neg-bridge-category", kind: "mislabelled_class", dossier: dossier("bridge", healthy.dex()),
    expect: (r) => mismatch(r) && r.details.join() === "bridge_or_oracle_subject" },
  { id: "neg-unsupported-category", kind: "mislabelled_class", dossier: dossier("yield", healthy.lending()),
    expect: (r) => r.state === "category-not-supported" && r.reasons.join() === "class_model_not_ready" && r.details.join() === "category_not_in_track" },

  // adversarial_lookalike: ids and evidence that look right but are not
  { id: "neg-lookalike-id", kind: "adversarial_lookalike", dossier: dossier("lending", healthy.lending(), { subject_id: "prt_" + PRT.slice(4).replace(/[0-9]/g, "i") }), expect: mismatch },
  { id: "pos-uppercase-id", kind: "positive", dossier: dossier("dex", healthy.dex(), { subject_id: PRT.toUpperCase() }),
    expect: (r) => r.subject_id === PRT && applicableOk(r) && withheldDraft(r) },
  { id: "neg-catalog-slug-as-id", kind: "adversarial_lookalike", dossier: dossier("lending", healthy.lending(), { subject_id: "aave-v3" }), expect: mismatch },
  { id: "neg-borrowed-control-evidence", kind: "adversarial_lookalike",
    dossier: dossier("dex", { ...healthy.dex(), control_evidence: controls({ protocol_id: OTHER_PRT }) }),
    expect: (r) => r.factors.control_evidence.state === "insufficient" && r.factors.control_evidence.reason === "evidence_for_other_subject" && r.reasons.includes("required_dimension_insufficient") },
  { id: "neg-lookalike-source-host", kind: "adversarial_lookalike",
    dossier: dossier("lending", { ...healthy.lending(), utilisation_withdrawable: obsOf({ utilisation: "0.5" }, { source_ref: "https://api.thegraph.com/subgraphs/name/x" }) }),
    expect: (r) => r.factors.utilisation_withdrawable.state === "insufficient" && r.factors.utilisation_withdrawable.reason === "source_not_admitted_195" },
  { id: "neg-injected-safety-proxies", kind: "adversarial_lookalike",
    dossier: dossier("lending", { ...without(healthy.lending(), "control_evidence"), audit_count: 22, tvl: "9000000000" }, { legacy_protocol_score: 99, market_cap: "1" }),
    expect: (r) => r.factors.control_evidence.state === "insufficient" && r.reasons.includes("required_dimension_insufficient") },
];
