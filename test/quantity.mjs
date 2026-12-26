/* Quantity contract (#174): five distinct quantities, no shared words, and the
 * schema fixtures from the issue. Standalone: `node test/quantity.mjs`.
 * `node test/quantity.mjs --write` regenerates the GENERATED blocks of
 * docs/data-contracts/quantities.md and docs/data-contracts/schemas/quantity.schema.json
 * from worker/lib/quantity.js, then checks as usual.
 */
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  QUANTITIES, QUANTITY_KEYS, LEGACY_INVENTORY, SUBJECT_TYPES, SUBJECT_TYPE_ALIASES, HORIZON_RULES,
  QUANTITIES_CONTRACT_VERSION, SCHEMA_VALIDATOR_ONLY,
  validateQuantity, validatePayload, labelOwners, isHorizon, renderQuantityTables, quantitySchema,
} from "../worker/lib/quantity.js";
import * as SUBJ from "../worker/lib/subject.js";
import { LEGACY_MODELS } from "../worker/lib/model-registry.js";
import { mintId } from "../worker/lib/ids.js";
import { D1 } from "./d1.mjs";
import { BANDS } from "../worker/lib/score.js";
import { UNKNOWN_BAND } from "../worker/lib/bands.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

// Generated blocks: <!-- BEGIN GENERATED: name --> … <!-- END GENERATED: name -->.
const DOC = "docs/data-contracts/quantities.md";
const SCHEMA_FILE = "docs/data-contracts/schemas/quantity.schema.json";
const blockRe = (name) => new RegExp(`(<!-- BEGIN GENERATED: ${name} -->\\n)([\\s\\S]*?)(<!-- END GENERATED: ${name} -->)`);
const fillBlocks = (text, blocks) => Object.entries(blocks).reduce((t, [n, md]) => t.replace(blockRe(n), (_, a, __, c) => a + md + "\n" + c), text);
const schemaText = () => JSON.stringify(quantitySchema(), null, 2) + "\n";
if (process.argv.includes("--write")) {
  fs.writeFileSync(path.join(root, DOC), fillBlocks(read(DOC), renderQuantityTables()));
  fs.writeFileSync(path.join(root, SCHEMA_FILE), schemaText());
  console.log(`wrote ${DOC} and ${SCHEMA_FILE}`);
}

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// ── 1. the five quantities are distinct ─────────────────────────────────────
check("exactly the five quantities from the contract",
  JSON.stringify(QUANTITY_KEYS) === JSON.stringify(["risk_severity", "model_confidence", "coverage", "market_size", "wallet_creditworthiness"]),
  QUANTITY_KEYS);
check("field names are unique and equal to their keys",
  QUANTITY_KEYS.every((k) => QUANTITIES[k].field === k) && new Set(QUANTITY_KEYS.map((k) => QUANTITIES[k].field)).size === 5,
  QUANTITY_KEYS.map((k) => QUANTITIES[k].field));
check("value types (units) are pairwise distinct",
  new Set(QUANTITY_KEYS.map((k) => QUANTITIES[k].value_type)).size === 5,
  QUANTITY_KEYS.map((k) => QUANTITIES[k].value_type));
const directional = QUANTITY_KEYS.filter((k) => QUANTITIES[k].direction !== "none");
check("every directional quantity has its own direction word",
  new Set(directional.map((k) => QUANTITIES[k].direction)).size === directional.length,
  directional.map((k) => QUANTITIES[k].direction));
check("only risk_severity requires a horizon",
  QUANTITY_KEYS.filter((k) => QUANTITIES[k].horizon_required).join() === "risk_severity");
check("every quantity states a unit, and units are pairwise distinct",
  QUANTITY_KEYS.every((k) => typeof QUANTITIES[k].unit === "string" && QUANTITIES[k].unit)
  && new Set(QUANTITY_KEYS.map((k) => QUANTITIES[k].unit)).size === 5,
  QUANTITY_KEYS.map((k) => QUANTITIES[k].unit));
check("every quantity has a horizon rule: severity required, wallet point_in_time, the rest not used",
  QUANTITY_KEYS.every((k) => HORIZON_RULES.includes(QUANTITIES[k].horizon_rule))
  && QUANTITIES.risk_severity.horizon_rule === "required" && QUANTITIES.wallet_creditworthiness.horizon_rule === "point_in_time"
  && ["model_confidence", "coverage", "market_size"].every((k) => QUANTITIES[k].horizon_rule === "not_used"),
  QUANTITY_KEYS.map((k) => QUANTITIES[k].horizon_rule));
check("horizon_required agrees with horizon_rule",
  QUANTITY_KEYS.every((k) => QUANTITIES[k].horizon_required === (QUANTITIES[k].horizon_rule === "required")));

// Label overlap, case-insensitive, across quantities AND the existing wallet
// pillar tiers and absent-score label (extends the check in test/facts.mjs).
// Legacy words outside the five quantities: the Protocol Safety Score bands
// (registered in the model registry) and the browser RWA number's grades and tiers.
const PROTOCOL_BANDS = LEGACY_MODELS.find((m) => m.family.family_id === "protocol-safety").params.bands.map((b) => b.key);
// #523: the browser grade and tier words live in one shared table
// (assets/js/rwa-grade-bands.js) that every RWA module calls; read it by
// running it, not by matching source text.
const rwaGrades = (() => { const ctx = {}; vm.runInNewContext(read("assets/js/rwa-grade-bands.js"), ctx); return ctx.DefiRwaGrades; })();
const RWA_GRADES = rwaGrades.GRADES.map((g) => g.grade);
const RWA_TIERS = rwaGrades.TIERS.map((t) => t.label);
check("legacy word lists were found (protocol bands, RWA grades, RWA tiers)",
  PROTOCOL_BANDS.join() === "green,yellow,red" && RWA_GRADES.length >= 4 && RWA_TIERS.length >= 3, { PROTOCOL_BANDS, RWA_GRADES, RWA_TIERS });
// The browser RWA tiers reuse four severity words on a higher-is-safer 300–850
// scale. That number is non-conforming (#121, #190); the clash is on record
// in quantities.md and may not grow.
const KNOWN_CLASHES = new Set(["low risk|risk_severity|legacy_rwa_tier", "moderate risk|risk_severity|legacy_rwa_tier",
  "elevated risk|risk_severity|legacy_rwa_tier", "high risk|risk_severity|legacy_rwa_tier"]);
check("the RWA tier clash is owned by a non-conforming inventory entry with resolving issues",
  LEGACY_INVENTORY.some((i) => i.id === "rwa_asset_number" && !i.conforms && i.resolved_by.includes("#121")));
await import("../assets/js/score-bands.js");
const B = globalThis.DefiBands;
const owners = labelOwners()
  .concat(B.PILLAR_TIERS.map((t) => ({ quantity: "wallet_pillar_tier", label: t.label })))
  .concat([{ quantity: "absent_score", label: UNKNOWN_BAND.label }])
  .concat(PROTOCOL_BANDS.map((label) => ({ quantity: "legacy_protocol_band", label })))
  .concat(RWA_GRADES.map((label) => ({ quantity: "legacy_rwa_grade", label })))
  .concat(RWA_TIERS.map((label) => ({ quantity: "legacy_rwa_tier", label })));
const seen = new Map();
const clashes = [];
for (const { quantity, label } of owners) {
  const k = label.toLowerCase();
  if (seen.has(k) && seen.get(k) !== quantity && !KNOWN_CLASHES.has(`${k}|${seen.get(k)}|${quantity}`)) clashes.push([label, seen.get(k), quantity]);
  seen.set(k, quantity);
}
check("no label string is shared between two quantities, pillar tiers, the absent-score label, protocol bands or RWA grades/tiers (beyond the recorded RWA tier clash)", clashes.length === 0, clashes);
// #178: one label for an absent score, in every script that shows one. The
// legacy API value "unscored" is a key, not a label, and stays.
{
  const SYNONYM = /(["'`>])(not rated|no score|unrated|no rating|Unscored)(["'`<])/g;
  const synonyms = (src) => [...src.matchAll(SYNONYM)].map((m) => m[2]).concat([...src.matchAll(/(["'`>])(not rated|no score|unrated|no rating)(["'`<])/gi)].map((m) => m[2]));
  const uncommented = (src) => src.replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
  const files = ["assets/js", "worker"].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true }).filter((f) => f.endsWith(".js")).map((f) => `${d}/${f}`));
  const found = files.flatMap((f) => synonyms(uncommented(read(f))).map((w) => `${f}: ${w}`));
  check(`#178 no script (${files.length}) shows an absent score under another label than "${UNKNOWN_BAND.label}"`, files.length > 100 && found.length === 0, found);
  check("#178 the scan finds each synonym, as a string or as text in a tag, and leaves the API key alone",
    synonyms('a("Not rated")').length > 0 && synonyms("<b>no score</b>").length > 0 && synonyms("x = `Unscored`").length > 0 && synonyms('band === "unscored"').length === 0 && synonyms('"No score yet, nothing was read"').length === 0);
}
check("wallet_creditworthiness labels are the wallet band labels, by reference",
  JSON.stringify(QUANTITIES.wallet_creditworthiness.labels) === JSON.stringify(BANDS.map((b) => b.label)));
check("#174 must_not_compare_with is symmetric: if A must not be compared with B, B must not be compared with A",
  QUANTITY_KEYS.every((a) => QUANTITIES[a].must_not_compare_with.every((b) => QUANTITIES[b].must_not_compare_with.includes(a))),
  QUANTITY_KEYS.flatMap((a) => QUANTITIES[a].must_not_compare_with.filter((b) => !QUANTITIES[b].must_not_compare_with.includes(a)).map((b) => `${b} lacks ${a}`)));
check("#174 the inventory covers the public coverage numbers (item coverage, the /api/v1/coverage ratios)",
  ["snapshot_item_coverage", "v1_coverage_entity_ratio", "v1_coverage_cap_weighted_ratio"].every((id) => LEGACY_INVENTORY.some((i) => i.id === id)));
check("must_not_compare_with names only real quantities and never itself",
  QUANTITY_KEYS.every((k) => QUANTITIES[k].must_not_compare_with.every((o) => o !== k && QUANTITIES[o])));
check("wallet_creditworthiness is bound to wallet subjects only",
  JSON.stringify(QUANTITIES.wallet_creditworthiness.subject_types) === '["wallet"]');
check("every quantity's subject types are known subject types",
  QUANTITY_KEYS.every((k) => QUANTITIES[k].subject_types.every((s) => SUBJECT_TYPES.includes(s))));

// ── 2. horizon grammar ──────────────────────────────────────────────────────
const goodH = ["point_in_time", "P30D", "P1Y", "PT6H", "P1M2D", "P1W", "P1DT12H"];
const badH = ["", "P", "PT", "30d", "1 month", null, undefined, 30, "P1.5D", "pointintime", "P0D", "PT0S", "P0Y0M"];
check("valid horizons accepted", goodH.every(isHorizon), goodH.filter((h) => !isHorizon(h)));
check("invalid horizons rejected", badH.every((h) => !isHorizon(h)), badH.filter(isHorizon));

// ── 3. fixtures from the issue ──────────────────────────────────────────────
const sev = { quantity: "risk_severity", state: "present", subject_type: "asset",
  level: "Elevated risk", direction: "higher_is_more_risk", horizon: "P30D", dimension: "liquidity" };
const cov = { quantity: "coverage", state: "present", subject_type: "asset",
  value: 0.5, observed: 2, required: 4, missing: ["reserve_attestation", "holder_concentration"], direction: "higher_is_more_observed" };
const mkt = { quantity: "market_size", state: "present", subject_type: "asset",
  amount: 125000000, currency: "USD", as_of: "2026-12-01T00:00:00Z" };
const wal = { quantity: "wallet_creditworthiness", state: "present", subject_type: "wallet", value: 712, band: "Good", direction: "higher_is_more_creditworthy" };
const conf = { quantity: "model_confidence", state: "present", subject_type: "asset", level: "Medium confidence", direction: "higher_is_more_supported" };

// Every fixture is kept so section 7 can run it through the JSON Schema too.
const FIXTURES = [];
const rejects = (name, v, code, { validatorOnly = false } = {}) => {
  FIXTURES.push({ name, v, expect: false, code, validatorOnly });
  const r = validateQuantity(v);
  check(`rejected: ${name}`, !r.ok && r.errors.some((e) => e.startsWith(code)), r);
};
const accepts = (name, v) => {
  FIXTURES.push({ name, v, expect: true });
  const r = validateQuantity(v);
  check(`accepted: ${name}`, r.ok, r.errors);
};

accepts("well-formed severity", sev);
// Legacy 300–850 index and asset severity stay distinct (S05-006).
accepts("severity with a 0–100 index value", { ...sev, value: 42 });
rejects("a 300–850 wallet index presented as a severity value", { ...sev, value: 731 }, "severity_value_out_of_scale");
rejects("a severity value outside 0–100 (negative)", { ...sev, value: -1 }, "severity_value_out_of_scale");
rejects("a severity value given as a numeric string", { ...sev, value: "42" }, "severity_value_out_of_scale");
rejects("a wallet index labelled with a severity level", { ...wal, level: "Low risk" }, "wallet_band_not_in_vocabulary");
rejects("a wallet index labelled with a confidence level", { ...wal, level: "High confidence" }, "wallet_band_not_in_vocabulary");
rejects("a wallet index carrying a severity horizon", { ...wal, horizon: "P30D" }, "wallet_index_carries_horizon");
rejects("a wallet band label as a severity level", { ...sev, level: "Good" }, "severity_level_not_in_vocabulary");
accepts("a wallet index with its own band label as level", { ...wal, level: "Good" });
accepts("well-formed coverage", cov);
accepts("well-formed market size", mkt);
accepts("well-formed wallet index", wal);
accepts("point-in-time severity", { ...sev, horizon: "point_in_time" });

rejects("severity without direction", { ...sev, direction: undefined }, "severity_direction_missing_or_wrong");
rejects("severity with the legacy safer-is-higher direction", { ...sev, direction: "higher_is_safer" }, "severity_direction_missing_or_wrong");
rejects("severity without horizon", { ...sev, horizon: undefined }, "severity_horizon_missing_or_invalid");
rejects("severity with a free-text horizon", { ...sev, horizon: "30 days" }, "severity_horizon_missing_or_invalid");
rejects("severity using a wallet band word", { ...sev, level: "Good" }, "severity_level_not_in_vocabulary");
rejects("severity with a confidence word", { ...sev, level: "High confidence" }, "severity_level_not_in_vocabulary");
rejects("severity that carries a market size", { ...sev, amount: 1e6, currency: "USD" }, "severity_carries_market_size");
rejects("coverage 0.5 with no missing-input list", { ...cov, missing: undefined }, "coverage_without_missing_list");
rejects("coverage whose missing list disagrees with its counts", { ...cov, missing: ["x"] }, "coverage_missing_list_length_mismatch", { validatorOnly: true });
rejects("coverage without numerator/denominator", { ...cov, observed: undefined }, "coverage_needs_numerator_and_denominator");
rejects("coverage above 1", { ...cov, value: 1.2 }, "coverage_out_of_range");
rejects("wallet creditworthiness attached to an asset subject", { ...wal, subject_type: "asset" }, "quantity_not_defined_for_subject");
rejects("severity attached to a wallet subject", { ...sev, subject_type: "wallet" }, "quantity_not_defined_for_subject");
rejects("wallet index outside 300–850", { ...wal, value: 900 }, "wallet_index_out_of_range");
rejects("market size without as-of", { ...mkt, as_of: undefined }, "market_size_without_as_of");
for (const as_of of ["2026-99-99", "2026-02-30", "2026-12-01T25:00:00Z"]) rejects(`market size dated ${as_of}`, { ...mkt, as_of }, "market_size_without_as_of", { validatorOnly: true });
rejects("market size with a severity level", { ...mkt, level: "Low risk" }, "market_size_carries_level");
rejects("negative market size", { ...mkt, amount: -1 }, "market_size_amount_invalid");
rejects("unknown quantity", { ...sev, quantity: "score" }, "unknown_quantity");
rejects("withheld without a reason code", { quantity: "risk_severity", state: "withheld", subject_type: "asset" }, "withheld_without_reason_code");
rejects("withheld that still carries a level",
  { quantity: "risk_severity", state: "withheld", subject_type: "asset", reason_code: "class_model_not_ready", level: "Low risk" },
  "withheld_carries_value");
rejects("not_applicable that carries a value",
  { quantity: "wallet_creditworthiness", state: "not_applicable", subject_type: "asset", value: 700 },
  "not_applicable_carries_value");
accepts("not_applicable wallet index on an asset",
  { quantity: "wallet_creditworthiness", state: "not_applicable", subject_type: "asset" });

// 1.1.0: unit / horizon_rule / direction on every directional quantity.
accepts("well-formed model confidence", conf);
rejects("model confidence without direction", { ...conf, direction: undefined }, "direction_missing_or_wrong");
rejects("model confidence with the severity direction", { ...conf, direction: "higher_is_more_risk" }, "direction_missing_or_wrong");
rejects("model confidence carrying a horizon", { ...conf, horizon: "P30D" }, "horizon_not_used");
rejects("coverage without direction", { ...cov, direction: undefined }, "direction_missing_or_wrong");
rejects("coverage carrying a horizon", { ...cov, horizon: "point_in_time" }, "horizon_not_used");
rejects("coverage that repeats a missing input", { ...cov, value: 0.5, observed: 2, required: 4, missing: ["x", "x"] }, "coverage_missing_entry_repeated", { validatorOnly: true });
for (const [value, observed, required, missing] of [[1, 0, 2, ["x", "y"]], [1, 1, 2, ["x"]], [0, 1, 2, ["x"]], [0, 2, 2, []], [0.9, 2, 2, []], [0.5, 0, 2, ["x", "y"]]]) {
  rejects(`coverage ${value} with ${observed} of ${required} observed`, { ...cov, value, observed, required, missing }, "coverage_value_contradicts_counts", { validatorOnly: true });
}
check("a weighted coverage between the ends may differ from observed ÷ required", validateQuantity({ ...cov, value: 0.9, observed: 1, required: 2, missing: ["x"] }).ok);
rejects("coverage whose missing list holds a non-name", { ...cov, missing: ["reserve_attestation", 7] }, "coverage_missing_entry_not_a_name");
rejects("wallet index without direction", { ...wal, direction: undefined }, "direction_missing_or_wrong");
rejects("wallet index with the legacy protocol direction", { ...wal, direction: "higher_is_safer" }, "direction_missing_or_wrong");
accepts("wallet index stating its point_in_time horizon", { ...wal, horizon: "point_in_time" });
rejects("wallet index carrying a null horizon", { ...wal, horizon: null }, "wallet_index_carries_horizon");
rejects("market size carrying a horizon", { ...mkt, horizon: "P1D" }, "horizon_not_used");
accepts("market size stating direction none", { ...mkt, direction: "none" });
rejects("market size claiming a direction", { ...mkt, direction: "higher_is_safer" }, "direction_not_used");
// Exact decimal strings (cap-math convention).
accepts("market size as an exact decimal string", { ...mkt, amount: "125000000.50" });
accepts("market size as a zero decimal string", { ...mkt, amount: "0" });
rejects("market size as a negative decimal string", { ...mkt, amount: "-5" }, "market_size_amount_invalid");
rejects("market size in exponent notation", { ...mkt, amount: "1e6" }, "market_size_amount_invalid");
rejects("market size with a leading zero", { ...mkt, amount: "007" }, "market_size_amount_invalid");
rejects("market size as an empty string", { ...mkt, amount: "" }, "market_size_amount_invalid");
// Subject binding (#156): newly bound subject types.
accepts("severity on a deployment subject", { ...sev, subject_type: "deployment" });
accepts("market size on an nft_collection subject", { ...mkt, subject_type: "nft_collection" });
accepts("coverage on a portfolio subject", { ...cov, subject_type: "portfolio" });
accepts("aggregate severity on a portfolio subject (owner decision 2026-12-22)", { ...sev, subject_type: "portfolio" });
accepts("total value on a portfolio subject (owner decision 2026-12-22)", { ...mkt, subject_type: "portfolio" });
rejects("a portfolio severity that also carries an amount: the two are never one value", { ...sev, subject_type: "portfolio", amount: 1, currency: "USD" }, "severity_carries_market_size");
rejects("a wallet index on a portfolio subject", { ...wal, subject_type: "portfolio" }, "quantity_not_defined_for_subject");
rejects("any number on an entity subject (facts only)", { ...cov, subject_type: "entity" }, "quantity_not_defined_for_subject");
rejects("the deprecated issuer alias as a quantity subject_type", { ...cov, subject_type: "issuer" }, "bad_subject_type");
rejects("fx_pair as a quantity subject_type", { ...mkt, subject_type: "fx_pair" }, "bad_subject_type");
rejects("withheld severity on a wallet", { quantity: "risk_severity", state: "withheld", subject_type: "wallet", reason_code: "not_scored" }, "quantity_not_defined_for_subject");
accepts("withheld severity with a null level", { quantity: "risk_severity", state: "withheld", subject_type: "asset", reason_code: "not_scored", level: null });
rejects("a bad state", { ...sev, state: "estimated" }, "bad_state");
// Rules only the validator can check (x-validator-only in the schema).
rejects("coverage with observed above required", { ...cov, observed: 5, required: 4, missing: [] }, "coverage_needs_numerator_and_denominator", { validatorOnly: true });

const withheldSev = { quantity: "risk_severity", state: "withheld", subject_type: "asset", reason_code: "below_onboarding_threshold" };
const p1 = validatePayload({ subject: { type: "asset", id: "x" }, overall: withheldSev, coverage: cov, market_size: mkt });
check("accepted: market size present while severity is withheld", p1.ok, p1.errors);

const p2 = validatePayload({ subject: "x", score: 72 });
check("rejected: bare numeric `score` in a new payload",
  !p2.ok && p2.errors.some((e) => e.includes("score_without_quantity_discriminator")), p2);
const p3 = validatePayload({ dims: [{ score: { quantity: "risk_severity", state: "present", subject_type: "asset", level: "Low risk", direction: "higher_is_more_risk", horizon: "P90D" } }] });
check("accepted: nested `score` object with a quantity discriminator", p3.ok, p3.errors);
const p4 = validatePayload({ dims: [{ ...sev, horizon: undefined }] });
check("rejected: nested invalid severity is reported with its path",
  !p4.ok && p4.errors.some((e) => e.startsWith("$.dims[0]: severity_horizon")), p4.errors);

// ── 3b. subject cross-check (#156), opt-in ──────────────────────────────────
const ASSET = mintId("asset"), ASSET2 = mintId("asset");
const W = "0x00000000000000000000000000000000000001a6";
const PFO = "pfo_" + "0".repeat(26);
const subjectErr = (r, code) => !r.ok && r.errors.some((e) => e.includes(code));
let r = validatePayload({ overall: sev });
check("without requireSubject a payload with no subject is not refused (legacy behaviour kept)", r.ok, r.errors);
r = validatePayload({ overall: sev }, { requireSubject: true });
check("requireSubject: a payload with no subject is refused", subjectErr(r, "$.subject: subject_missing"), r.errors);
r = validatePayload({ subject: { type: "asset", id: ASSET }, overall: sev }, { requireSubject: true });
check("requireSubject: a {type, id}-only subject is refused as not the contract shape", subjectErr(r, "subject_not_contract_shape"), r.errors);
r = validatePayload({ subject: { subject_type: "asset", subject_id: ASSET, type: "asset", id: ASSET }, overall: sev, coverage: cov }, { requireSubject: true });
check("requireSubject: an additive subject {subject_type, subject_id, type, id} is accepted", r.ok, r.errors);
r = validatePayload({ subject: { subject_type: "wallet", subject_id: W }, overall: sev }, { requireSubject: true });
check("requireSubject: a wallet subject carrying an asset risk_severity is refused", subjectErr(r, "quantity_subject_mismatch"), r.errors);
r = validatePayload({ subject: { subject_type: "token", subject_id: ASSET }, overall: sev }, { requireSubject: true });
check("requireSubject: an unknown subject type is refused", subjectErr(r, "subject_unknown_type"), r.errors);
r = validatePayload({ subject: { subject_type: "issuer", subject_id: mintId("entity") }, facts: [] }, { requireSubject: true });
check("requireSubject: the issuer alias is accepted as a subject and normalized", r.ok, r.errors);
r = validatePayload({ subject: { subject_type: "wallet", subject_id: W }, score: { ...wal, subject_type: "wallet" } }, { requireSubject: true });
check("requireSubject: a wallet payload with its wallet index validates", r.ok, r.errors);
const pfo = {
  subject: { subject_type: "portfolio", subject_id: PFO }, coverage: { ...cov, subject_type: "portfolio" },
  legs: [{ subject: { subject_type: "asset", subject_id: ASSET }, overall: sev }, { subject: { subject_type: "asset", subject_id: ASSET2 }, market_size: mkt }],
};
r = validatePayload(pfo, { requireSubject: true });
check("requireSubject: nested legs with their own asset subject validate under a portfolio payload", r.ok, r.errors);
r = validatePayload({ ...pfo, legs: [{ overall: sev }] }, { requireSubject: true });
r = validatePayload({ ...pfo, total_value: { ...mkt, subject_type: "portfolio" }, aggregate_risk: { ...sev, subject_type: "portfolio" } }, { requireSubject: true });
check("requireSubject: a portfolio states total value and aggregate risk side by side, each with its own tag", r.ok, r.errors);
r = validatePayload({ ...pfo, legs: [{ overall: sev }] }, { requireSubject: true });
check("requireSubject: an asset severity directly under a portfolio subject is refused", subjectErr(r, "$.legs[0].overall: quantity_subject_mismatch"), r.errors);
r = validatePayload({ ...pfo, legs: [{ subject: { subject_type: "wallet", subject_id: W }, overall: sev }] }, { requireSubject: true });
check("requireSubject: a nested leg whose own subject mismatches its quantity is refused", subjectErr(r, "$.legs[0].overall: quantity_subject_mismatch"), r.errors);
r = SUBJ.validateQuantityPayload({ subject: { subject_type: "asset", subject_id: "USDC" }, overall: sev });
check("subject.js validateQuantityPayload checks id grammar (a ticker is malformed)", subjectErr(r, "subject_malformed"), r.errors);
r = SUBJ.validateQuantityPayload({ subject: { subject_type: "asset", subject_id: ASSET }, overall: sev, coverage: cov, market_size: mkt });
check("subject.js validateQuantityPayload accepts a well-formed asset payload", r.ok, r.errors);
r = SUBJ.validateQuantityPayload({ subject: { subject_type: "asset", subject_id: mintId("deployment") }, overall: sev });
check("subject.js validateQuantityPayload refuses an id of the wrong kind", subjectErr(r, "subject_malformed"), r.errors);

// ── 4. inventory: every emitted number has exactly one quantity ─────────────
check("inventory ids are unique", new Set(LEGACY_INVENTORY.map((i) => i.id)).size === LEGACY_INVENTORY.length);
check("every inventoried number is assigned exactly one known quantity",
  LEGACY_INVENTORY.every((i) => typeof i.quantity === "string" && QUANTITIES[i.quantity]),
  LEGACY_INVENTORY.filter((i) => !QUANTITIES[i.quantity]).map((i) => i.id));
check("every non-conforming number names the issue that resolves it",
  LEGACY_INVENTORY.filter((i) => !i.conforms).every((i) => Array.isArray(i.resolved_by) && i.resolved_by.length));
for (const id of ["wallet_score", "wallet_coverage", "protocol_safety_score", "rwa_asset_number",
  "health_score_legacy", "intel_defi_score", "v1_circulating_market_cap", "v1_fully_diluted_valuation", "v1_rank",
  "snapshot_item_severity", "dimension_severity", "evaluation_confidence_level", "evaluation_coverage",
  "override_min_severity", "nft_indicative_value"]) {
  check(`inventory covers ${id}`, LEGACY_INVENTORY.some((i) => i.id === id));
}

// ── 5. the written contract agrees with the module ──────────────────────────
const doc = read("docs/data-contracts/quantities.md");
check("contract doc names every quantity", QUANTITY_KEYS.every((k) => doc.includes("`" + k + "`")));
check("contract doc lists every inventory id", LEGACY_INVENTORY.every((i) => doc.includes("`" + i.id + "`")),
  LEGACY_INVENTORY.filter((i) => !doc.includes("`" + i.id + "`")).map((i) => i.id));
check("contract doc lists every label",
  labelOwners().every(({ label }) => doc.includes(label)),
  labelOwners().filter(({ label }) => !doc.includes(label)));

// ── 6. one published name and a stated direction for the protocol number ────
const api = read("api.md");
const meth = read("methodology.md");
check("api.md never calls the protocol number a \"risk score\"", !/risk score/i.test(api), api.match(/.{40}risk score.{40}/i)?.[0]);
check("api.md names it Protocol Safety Score and says higher means safer",
  api.includes("Protocol Safety Score") && /Protocol Safety Score[^.]*higher means safer/.test(api));
check("methodology.md says higher = safer for the Protocol Safety Score",
  /\*\*Protocol Safety Score\*\* \| 0 – 100 \| Higher = safer/.test(meth) && meth.includes("**Higher means safer.**"));
check("methodology.md says higher = more creditworthy for the wallet score",
  /\*\*Wallet Score\*\* \| 300 – 850 \| Higher = more creditworthy/.test(meth));
check("methodology.md does not call the protocol number a \"risk score\"", !/protocol risk score/i.test(meth));

// ── 7. JSON Schema: the committed file is the rendered one, and it agrees with the validator ──
const committedSchema = fs.existsSync(path.join(root, SCHEMA_FILE)) ? read(SCHEMA_FILE) : "";
check(`${SCHEMA_FILE} equals quantitySchema() (run \`node test/quantity.mjs --write\`)`, committedSchema === schemaText());
const SCHEMA = JSON.parse(committedSchema || "{}");
check("schema version matches the library contract version", SCHEMA.version === QUANTITIES_CONTRACT_VERSION, SCHEMA.version);
check("schema: a present severity requires direction (const) and horizon (pattern)",
  ["direction", "horizon", "level"].every((k) => SCHEMA.$defs?.risk_severity_present?.required.includes(k))
  && SCHEMA.$defs.risk_severity_present.properties.direction.const === "higher_is_more_risk"
  && SCHEMA.$defs.risk_severity_present.properties.horizon.$ref === "#/$defs/horizon");
// A small validator for the 2020-12 subset the schema uses.
function sv(schema, v) {
  if (schema.$ref) return sv(SCHEMA.$defs[schema.$ref.split("/").pop()], v);
  const typeOk = (t) => t === "null" ? v === null : t === "integer" ? Number.isInteger(v) : t === "number" ? typeof v === "number"
    : t === "array" ? Array.isArray(v) : t === "object" ? v !== null && typeof v === "object" && !Array.isArray(v) : typeof v === t;
  if (schema.type && ![].concat(schema.type).some(typeOk)) return false;
  if ("const" in schema && v !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(v)) return false;
  if (typeof v === "string" && schema.pattern && !new RegExp(schema.pattern).test(v)) return false;
  if (typeof v === "string" && schema.minLength != null && v.length < schema.minLength) return false;
  if (typeof v === "number" && schema.minimum != null && v < schema.minimum) return false;
  if (typeof v === "number" && schema.maximum != null && v > schema.maximum) return false;
  if (v && typeof v === "object" && !Array.isArray(v)) {
    if ((schema.required || []).some((k) => !(k in v))) return false;
    for (const [k, s] of Object.entries(schema.properties || {})) if (k in v && !sv(s, v[k])) return false;
  }
  if (Array.isArray(v) && schema.items && !v.every((x) => sv(schema.items, x))) return false;
  if (schema.allOf && !schema.allOf.every((s) => sv(s, v))) return false;
  if (schema.anyOf && !schema.anyOf.some((s) => sv(s, v))) return false;
  if (schema.oneOf && schema.oneOf.filter((s) => sv(s, v)).length !== 1) return false;
  if (schema.not && sv(schema.not, v)) return false;
  return true;
}
const validatorOnlyCodes = SCHEMA_VALIDATOR_ONLY.map((x) => x.split(":")[0]);
check("schema lists the validator-only rules", JSON.stringify(SCHEMA["x-validator-only"]) === JSON.stringify([...SCHEMA_VALIDATOR_ONLY]));
const disagree = [];
for (const f of FIXTURES) {
  const wire = JSON.parse(JSON.stringify(f.v)); // what travels: undefined keys dropped
  const bySchema = sv(SCHEMA, wire);
  const byValidator = validateQuantity(wire).ok;
  const validatorOnly = f.validatorOnly && validatorOnlyCodes.includes(f.code);
  if (validatorOnly ? !(bySchema && !byValidator) : (bySchema !== f.expect || byValidator !== f.expect)) {
    disagree.push({ name: f.name, expect: f.expect, bySchema, byValidator });
  }
}
check(`schema and validateQuantity agree on all ${FIXTURES.length} fixtures (validator-only rules excepted)`, disagree.length === 0, disagree);
check("the validator-only exception is exercised by at least one fixture of each rule",
  validatorOnlyCodes.every((c) => FIXTURES.some((f) => f.validatorOnly && f.code === c))
  && FIXTURES.filter((f) => f.validatorOnly).every((f) => validatorOnlyCodes.includes(f.code)));

// ── 8. generated tables in the contract doc ─────────────────────────────────
const tables = renderQuantityTables();
for (const [name, md] of Object.entries(tables)) {
  const m = doc.match(blockRe(name));
  check(`${DOC} block "${name}" equals the rendered table (run \`node test/quantity.mjs --write\`)`, m && m[2] === md + "\n");
}
check("doc version matches the library contract version", doc.includes(`Version: ${QUANTITIES_CONTRACT_VERSION}`));
check("doc History has a line for the current version", doc.includes(`- ${QUANTITIES_CONTRACT_VERSION}:`));
check("doc states every unit, direction and horizon rule (via the generated table)",
  QUANTITY_KEYS.every((k) => doc.includes(QUANTITIES[k].unit) && (QUANTITIES[k].direction === "none" || doc.includes("`" + QUANTITIES[k].direction + "`"))));
check("doc records the owner decisions (portfolio aggregate, protocol number) with their date",
  /### Owner decisions/.test(doc) && !/Pending owner decisions/.test(doc) && doc.includes("22 December 2026") && /portfolio aggregate/i.test(doc) && /protocol_safety_score/.test(doc));

// ── 9. size is not safety, in storage ───────────────────────────────────────
// No table stores a severity next to a market size. An allowlisted table needs
// a model-card reference (#186); there is none today.
const SEVERITY_COL = /severity/;
const SIZE_COL = /(^|_)(tvl|tvl_usd|cap_value|cap_exact|market_cap|amount|fdv|valuation)(_|$)/;
const SIZE_AND_SEVERITY_ALLOWED = {};
check("the size-column pattern matches market-size columns and not look-alikes",
  ["tvl_usd", "cap_value", "market_cap", "amount"].every((c) => SIZE_COL.test(c)) && !SIZE_COL.test("evaluation_id") && SEVERITY_COL.test("min_severity"));
const sdb = new D1(path.join(root, "migrations")).db;
const mixed = sdb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name).filter((n) => {
  const cols = sdb.prepare(`PRAGMA table_info(${n})`).all().map((c) => c.name);
  return cols.some((c) => SEVERITY_COL.test(c)) && cols.some((c) => SIZE_COL.test(c)) && !SIZE_AND_SEVERITY_ALLOWED[n];
});
check("no table stores a severity column beside a market-size column", mixed.length === 0, mixed);

// ── 10. subject binding (#156) ──────────────────────────────────────────────
check("quantity.js SUBJECT_TYPES mirrors subject.js exactly", JSON.stringify(SUBJECT_TYPES) === JSON.stringify(SUBJ.SUBJECT_TYPES), { q: SUBJECT_TYPES, s: SUBJ.SUBJECT_TYPES });
check("quantity.js SUBJECT_TYPE_ALIASES mirrors subject.js", JSON.stringify(SUBJECT_TYPE_ALIASES) === JSON.stringify(SUBJ.SUBJECT_TYPE_ALIASES));
check("subject.js bindingProblems() is empty", SUBJ.bindingProblems().length === 0, SUBJ.bindingProblems());
check("every scored subject type has at least one quantity; entity has none",
  SUBJECT_TYPES.filter((t) => t !== "entity").every((t) => QUANTITY_KEYS.some((k) => QUANTITIES[k].subject_types.includes(t)))
  && !QUANTITY_KEYS.some((k) => QUANTITIES[k].subject_types.includes("entity")));
check("portfolio takes total value and aggregate risk as separate quantities, plus coverage and model_confidence",
  QUANTITY_KEYS.filter((k) => QUANTITIES[k].subject_types.includes("portfolio")).sort().join() === "coverage,market_size,model_confidence,risk_severity");
check("the legacy protocol number stays labelled with its legacy scale and non-conforming direction",
  (() => { const e = LEGACY_INVENTORY.find((i) => i.id === "protocol_safety_score");
    return e.scale === "0–100" && e.direction === "higher_is_safer" && e.conforms === false && e.quantity === "risk_severity"; })());

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
