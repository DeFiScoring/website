/* Code-independent reconstruction oracle for the first risk snapshot (#183).
 * Standalone: `node test/risk-cohort-oracle.mjs`.
 *
 * FIXTURE ONLY. Every value comes from the committed synthetic packet
 * (docs/validation/risk-cohort-first25-packet.json, `reviewer_exports`). This is
 * not the independent human review #183 asks for: that review stays OWNER-ONLY
 * and the packet keeps `independent_review.state: "not_performed"`.
 *
 * What it adds over test/risk-cohort-reconstruction.mjs: those two
 * reconstructions share one code path (protocolTokenFeatureEvaluator and
 * decide()). This file reads only the exported features, decision inputs and
 * model parameters, and re-implements, from the protocol-token model card
 * (docs/models/cards/protocol-token.md) and docs/models/bands-and-abstention.md,
 * the five dimension severities, the band table, the onboarding and
 * abstention rules, the reason precedence and the input digest. A static check
 * proves it imports nothing from worker/, validation/ or scripts/: only
 * node: built-ins.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const self = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}

// ── 0. independence, checked statically on this file ────────────────────────
{
  const specifiers = [...self.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gm), ...self.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
  check("independence: this oracle imports only node: built-ins (nothing from worker/, validation/, scripts/ or test helpers)",
    specifiers.length > 0 && specifiers.every((s) => s.startsWith("node:")), specifiers);
  // Module names are joined at run time so this list does not match itself.
  const forbidden = ["snapshot", "asset-bands", "class-protocol-token", "risk-cohort", "risk-features", "model-registry", "lineage"].map((m) => m + "." + "js");
  const code = self.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  const named = forbidden.filter((f) => code.includes("/" + f) || code.includes(f + '"') || code.includes(f + "'"));
  check("independence: no module under check (snapshot, asset-bands, class-protocol-token, risk-cohort, risk-features, model-registry, lineage) is named outside comments", named.length === 0, named);
}

// ── inputs: the committed packet only ───────────────────────────────────────
const PACKET = "docs/validation/risk-cohort-first25-packet.json";
const packet = JSON.parse(fs.readFileSync(path.join(root, PACKET), "utf8"));
const X = packet.body.reviewer_exports;
check("the packet is the synthetic fixture packet and its human independent review is still not performed (owner-only)",
  /^SYNTHETIC/.test(packet.body.label) && packet.body.independent_review.state === "not_performed", packet.body.independent_review?.state);
const CARD = "docs/models/cards/protocol-token.md";
check("the exports name the protocol-token model card, which exists", [X.rated_protocol_token, X.withheld_missing_input, X.withheld_stale_input].every((e) => e.export.model.card_ref === CARD) &&
  fs.existsSync(path.join(root, CARD)));

// ── own canonical JSON and SHA-256 (the digest the export carries) ─────────
function canon(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  if (typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  return JSON.stringify(v);
}
const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const evidenceTimeOf = (f) => f.window_end ?? f.computed_at;
function digest(features) {
  const rows = features.map((f) => ({ feature_key: f.feature_key, value_text: f.value_text ?? null, status: f.status, computed_at: f.computed_at, window_end: evidenceTimeOf(f) }))
    .sort((a, b) => (a.feature_key < b.feature_key ? -1 : a.feature_key > b.feature_key ? 1 : a.computed_at < b.computed_at ? -1 : 1));
  return sha256(canon(rows));
}

// ── own protocol-token arithmetic (model card §Dimensions and features) ────
const DAY = 86400000;
const FACTOR_FEATURES = {
  supply_unlocks: ["pt.circulating_supply", "pt.circulating_sources", "pt.circulating_spread", "pt.unlock_share_in_horizon", "pt.mint_authority"],
  governance_controls: ["pt.controls_immutable", "pt.controls_eoa_upgrade", "pt.controls_min_delay_seconds"],
  treasury: ["pt.treasury_own_share"],
  exploit_history: ["pt.incident_review_age_days", "pt.incidents_in_lookback", "pt.incidents_unremediated"],
  realizable_liquidity: ["pt.liq_ref_cost_bps", "pt.liq_ref_insufficient_depth", "pt.liq_pol_share", "pt.liq_venue_coverage"],
};
// A feature not needed when a sibling has this value (immutable contracts; a reference size beyond depth).
const EXCUSED_WHEN = { "pt.controls_eoa_upgrade": ["pt.controls_immutable", 1], "pt.controls_min_delay_seconds": ["pt.controls_immutable", 1], "pt.liq_ref_cost_bps": ["pt.liq_ref_insufficient_depth", 1] };
const MINT = ["none", "capped", "uncapped"];
const sev = (x) => Math.max(0, Math.min(100, Math.round(x)));

function dimensionsFrom(features, P) {
  const v = {}, at = {};
  for (const f of features) if (f.value_text != null && f.status !== "unavailable") { v[f.feature_key] = Number(f.value_text); at[f.feature_key] = evidenceTimeOf(f); }
  const asOf = Object.values(at).sort().pop() ?? null;
  const covered = (factor) => FACTOR_FEATURES[factor].every((k) => k in v || (EXCUSED_WHEN[k] && v[EXCUSED_WHEN[k][0]] === EXCUSED_WHEN[k][1]));
  // A contracted feature row stored without a value removes its whole factor.
  const blanked = new Set(features.filter((f) => f.value_text == null || f.status === "unavailable").map((f) => f.feature_key));
  const blankFactor = (factor) => FACTOR_FEATURES[factor].some((k) => blanked.has(k) && !(EXCUSED_WHEN[k] && v[EXCUSED_WHEN[k][0]] === EXCUSED_WHEN[k][1]));
  const out = [];
  const add = (key, state, severity = null, as_of = asOf) => out.push({ key, state, severity: state === "assessed" ? sev(severity) : null, as_of });
  const usable = (factor) => covered(factor) && !blankFactor(factor);

  if (!usable("supply_unlocks")) add("supply_unlocks", "insufficient");
  else if (v["pt.circulating_sources"] >= 2 && v["pt.circulating_spread"] > P.supply.max_source_disagreement) add("supply_unlocks", "conflicting", null, at["pt.unlock_share_in_horizon"]);
  else {
    const share = v["pt.unlock_share_in_horizon"], mint = MINT[v["pt.mint_authority"]];
    add("supply_unlocks", "assessed", share === 0 && mint === "none" ? P.supply.observed_none_severity : Math.max(share / P.supply.full_severity_unlock_share * 100, P.supply.mint_severity[mint] ?? 100),
      at["pt.unlock_share_in_horizon"]);
  }
  if (!usable("governance_controls")) add("governance_controls", "insufficient");
  else if (v["pt.controls_immutable"] === 1) add("governance_controls", "assessed", P.controls.immutable_severity, at["pt.controls_immutable"]);
  else add("governance_controls", "assessed", v["pt.controls_eoa_upgrade"] === 1 ? P.controls.eoa_upgrade_severity
    : v["pt.controls_min_delay_seconds"] < P.controls.timelock_min_seconds ? P.controls.below_timelock_severity : P.controls.timelocked_severity, at["pt.controls_min_delay_seconds"]);
  if (!usable("treasury")) add("treasury", "insufficient");
  else add("treasury", "assessed", v["pt.treasury_own_share"] * P.treasury.own_token_scale, at["pt.treasury_own_share"]);
  if (!usable("exploit_history")) add("exploit_history", "insufficient");
  else {
    const reviewed = new Date(Date.parse(at["pt.incident_review_age_days"]) - v["pt.incident_review_age_days"] * DAY).toISOString();
    if ((Date.parse(asOf) - Date.parse(reviewed)) / DAY > P.incidents.review_max_age_days) add("exploit_history", "stale", null, reviewed);
    else if (v["pt.incidents_in_lookback"] === 0) add("exploit_history", "assessed", P.incidents.none_recorded_severity);
    else add("exploit_history", "assessed", v["pt.incidents_unremediated"] > 0 ? P.incidents.unremediated_severity : P.incidents.remediated_severity);
  }
  if (!usable("realizable_liquidity")) add("realizable_liquidity", "insufficient");
  else {
    const cost = v["pt.liq_ref_insufficient_depth"] === 1 ? 100 : v["pt.liq_ref_cost_bps"] / P.liquidity.full_severity_bps * 100;
    const pol = v["pt.liq_pol_share"] > P.liquidity.pol_share_limit ? P.liquidity.pol_severity : 0;
    add("realizable_liquidity", "assessed", Math.max(cost, pol), at["pt.liq_venue_coverage"]);
  }
  return out;
}

// ── own band and abstention arithmetic (docs/models/bands-and-abstention.md) ──
const LABEL = { low: "Low risk", moderate: "Moderate risk", elevated: "Elevated risk", high: "High risk", severe: "Severe risk" };
const PRECEDENCE = ["subject_tombstoned", "subject_excluded", "subject_model_mismatch", "override_withholding", "class_model_not_ready",
  "below_onboarding_threshold", "required_dimension_insufficient", "sources_in_conflict", "input_stale"];
const bandOf = (s, bands) => bands.find((b) => s >= b.floor)?.key ?? null;

/* Hysteresis from the published rule (methodology section 6): the band changes only once the value is
 * more than `hysteresis` points past the edge of the band it was in. Written without the Worker's code. */
function heldBand(s, prev, P) {
  const now = bandOf(s, P.bands), h = P.hysteresis || 0;
  if (!prev || !h || prev === now) return now;
  const i = P.bands.findIndex((b) => b.key === prev);
  if (i < 0) return now;
  const low = P.bands[i].floor, high = i === 0 ? P.severity_scale.max : P.bands[i - 1].floor - 1;
  const past = s > high ? s - high : low - s;
  return past > h ? now : prev;
}

function decideOwn(inputs, dims, P) {
  const now = Date.parse(inputs.now);
  const reasons = new Set();
  if (!inputs.model.subject_types.includes(inputs.subject.type) || !inputs.model.classes.includes(inputs.subject.class)) reasons.add("subject_model_mismatch");
  if (!inputs.model.gate_passed || inputs.model.state !== "active" || Date.parse(P.onboarding.effective_from) > now) reasons.add("class_model_not_ready");
  const by = Object.fromEntries(dims.map((d) => [d.key, d]));
  let assessed = 0;
  const shown = P.dimensions.required.map((key) => {
    const d = by[key];
    let state = d?.state ?? "insufficient";
    if (state === "assessed" && now - Date.parse(d.as_of) > P.onboarding.max_input_age_days * DAY) state = "stale";
    if (state === "assessed") assessed++;
    if (state === "insufficient") reasons.add("required_dimension_insufficient");
    if (state === "stale") reasons.add("input_stale");
    if (state === "conflicting") reasons.add("sources_in_conflict");
    const band = state === "assessed" ? bandOf(d.severity, P.bands) : null;
    return { as_of: d?.as_of ?? null, band, key, label: band ? LABEL[band] : null, required: true, severity: state === "assessed" ? d.severity : null, state };
  });
  const explained = ["required_dimension_insufficient", "input_stale", "sources_in_conflict"].some((r) => reasons.has(r));
  const o = P.onboarding;
  if ((!explained && assessed < o.min_required_assessed) || !(inputs.coverage >= o.min_coverage) || !(inputs.sources >= o.min_sources) || !(inputs.history_days >= o.min_history_days)) {
    reasons.add("below_onboarding_threshold");
  }
  const ordered = PRECEDENCE.filter((r) => reasons.has(r));
  if (ordered.length) {
    const any = shown.some((d) => d.state === "assessed");
    return { state: any ? "partially_assessed" : "withheld", reasons: ordered, overall: null, dimensions: any ? shown : [] };
  }
  if (P.aggregation.method !== "worst_of") return { state: "withheld", reasons: ["class_model_not_ready"], overall: null, dimensions: shown };
  const s = Math.max(...shown.map((d) => d.severity));
  const band = heldBand(s, inputs.prev_band, P);
  return { state: "rated", reasons: [], overall: { band, direction: P.direction, horizon: P.horizon, label: LABEL[band], severity: s }, dimensions: shown };
}

function oracle(exp) {
  // Class thresholds and decision parameters side by side; the decision's own keys (horizon) win.
  const P = { ...exp.model.params.class_params, ...exp.model.params };
  const dims = dimensionsFrom(exp.features, P);
  return decideOwn(exp.decision_inputs, dims, P);
}
const same = (a, b) => canon(a) === canon(b);
const published = (exp) => ({ state: exp.published.state, reasons: exp.published.reasons, overall: exp.published.overall, dimensions: exp.published.dimensions });

// ── 1. rated protocol token ─────────────────────────────────────────────────
{
  const e = X.rated_protocol_token, exp = e.export;
  const mine = oracle(exp);
  check("rated protocol token: the oracle's own arithmetic reproduces the published state, overall band and every dimension", same(mine, published(exp)), { mine, published: published(exp) });
  check("…the published overall is the worst dimension (worst_of) and its band follows the exported floors",
    exp.published.overall.severity === Math.max(...exp.published.dimensions.map((d) => d.severity)) && bandOf(exp.published.overall.severity, exp.model.params.bands) === exp.published.overall.band);
  check("…the oracle's own canonical digest of the exported features equals the packet's input_digest", digest(exp.features) === e.input_digest, { mine: digest(exp.features), packet: e.input_digest });
  const bump = JSON.parse(JSON.stringify(exp));
  bump.features.find((f) => f.feature_key === "pt.treasury_own_share").value_text = "0.95";
  const pm = oracle(bump);
  check("a perturbed input (treasury share 0.95) does not reproduce the published value", !same(pm, published(exp)) && pm.overall?.band === "severe", pm.overall);
  const drop = JSON.parse(JSON.stringify(exp));
  drop.features.find((f) => f.feature_key === "pt.liq_pol_share").value_text = null;
  const dm = oracle(drop);
  check("a blanked input withholds its factor instead of assessing it from what remains", dm.state === "partially_assessed" && dm.reasons[0] === "required_dimension_insufficient" &&
    dm.dimensions.find((d) => d.key === "realizable_liquidity").state === "insufficient", dm);
  check("…and the perturbed digest differs from the packet's", digest(bump.features) !== e.input_digest);
}

// ── 2. withheld outcomes: missing and stale inputs ──────────────────────────
for (const [name, k] of [["missing input", "withheld_missing_input"], ["stale input", "withheld_stale_input"]]) {
  const e = X[k], exp = e.export;
  const mine = oracle(exp);
  const missing = mine.dimensions.filter((d) => d.state !== "assessed").map((d) => `${d.key}:${d.state}`);
  check(`withheld (${name}): the oracle reproduces the published state, reasons and dimensions`, same(mine, published(exp)), { mine, published: published(exp) });
  check(`withheld (${name}): the oracle's missing inputs equal the packet's (${e.missing_inputs.join(", ")})`, same(missing, e.missing_inputs), { missing, packet: e.missing_inputs });
}

// ── 2b. hysteresis (#250): the oracle's own rule on hand-worked cases ───────
{
  const P0 = { ...X.rated_protocol_token.export.model.params, severity_scale: { min: 0, max: 100 }, hysteresis: 5,
    bands: [["severe", 80], ["high", 60], ["elevated", 40], ["moderate", 20], ["low", 0]].map(([key, floor]) => ({ key, floor })) };
  // [severity, previous band, published band]: the last held value and the first released one, both ways.
  const cases = [[59, "high", "high"], [55, "high", "high"], [54, "high", "elevated"], [64, "elevated", "elevated"], [65, "elevated", "high"], [84, "high", "high"], [85, "high", "severe"],
    [59, null, "elevated"], [10, "severe", "low"], [100, "low", "severe"], [60, "high", "high"]];
  const bad = cases.filter(([s, prev, want]) => heldBand(s, prev, P0) !== want);
  check("hysteresis: the oracle's reading of the published rule gives the hand-worked band at every last-held and first-released value", !bad.length, bad);
  check("hysteresis 0: the previous band never matters", cases.every(([s, prev]) => heldBand(s, prev, { ...P0, hysteresis: 0 }) === bandOf(s, P0.bands)));
}

// ── 3. what the oracle cannot do ────────────────────────────────────────────
check("no rated native asset exists in the packet to reconstruct (#187); the oracle does not invent one", X.rated_native_asset === null && /#187/.test(X.rated_native_asset_reason));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
