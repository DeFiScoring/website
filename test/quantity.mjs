/* Quantity contract (#174): five distinct quantities, no shared words, and the
 * schema fixtures from the issue. Standalone: `node test/quantity.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  QUANTITIES, QUANTITY_KEYS, LEGACY_INVENTORY, SUBJECT_TYPES,
  validateQuantity, validatePayload, labelOwners, isHorizon,
} from "../worker/lib/quantity.js";
import { BANDS } from "../worker/lib/score.js";
import { UNKNOWN_BAND } from "../worker/lib/bands.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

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

// Label overlap, case-insensitive, across quantities AND the existing wallet
// pillar tiers and absent-score label (extends the check in test/facts.mjs).
await import("../assets/js/score-bands.js");
const B = globalThis.DefiBands;
const owners = labelOwners()
  .concat(B.PILLAR_TIERS.map((t) => ({ quantity: "wallet_pillar_tier", label: t.label })))
  .concat([{ quantity: "absent_score", label: UNKNOWN_BAND.label }]);
const seen = new Map();
const clashes = [];
for (const { quantity, label } of owners) {
  const k = label.toLowerCase();
  if (seen.has(k) && seen.get(k) !== quantity) clashes.push([label, seen.get(k), quantity]);
  seen.set(k, quantity);
}
check("no label string is shared between two quantities, pillar tiers or the absent-score label", clashes.length === 0, clashes);
check("wallet_creditworthiness labels are the wallet band labels, by reference",
  JSON.stringify(QUANTITIES.wallet_creditworthiness.labels) === JSON.stringify(BANDS.map((b) => b.label)));
check("must_not_compare_with names only real quantities and never itself",
  QUANTITY_KEYS.every((k) => QUANTITIES[k].must_not_compare_with.every((o) => o !== k && QUANTITIES[o])));
check("wallet_creditworthiness is bound to wallet subjects only",
  JSON.stringify(QUANTITIES.wallet_creditworthiness.subject_types) === '["wallet"]');
check("every quantity's subject types are known subject types",
  QUANTITY_KEYS.every((k) => QUANTITIES[k].subject_types.every((s) => SUBJECT_TYPES.includes(s))));

// ── 2. horizon grammar ──────────────────────────────────────────────────────
const goodH = ["point_in_time", "P30D", "P1Y", "PT6H", "P1M2D", "P1W", "P1DT12H"];
const badH = ["", "P", "PT", "30d", "1 month", null, undefined, 30, "P1.5D", "pointintime"];
check("valid horizons accepted", goodH.every(isHorizon), goodH.filter((h) => !isHorizon(h)));
check("invalid horizons rejected", badH.every((h) => !isHorizon(h)), badH.filter(isHorizon));

// ── 3. fixtures from the issue ──────────────────────────────────────────────
const sev = { quantity: "risk_severity", state: "present", subject_type: "asset",
  level: "Elevated risk", direction: "higher_is_more_risk", horizon: "P30D", dimension: "liquidity" };
const cov = { quantity: "coverage", state: "present", subject_type: "asset",
  value: 0.5, observed: 2, required: 4, missing: ["reserve_attestation", "holder_concentration"] };
const mkt = { quantity: "market_size", state: "present", subject_type: "asset",
  amount: 125000000, currency: "USD", as_of: "2026-12-01T00:00:00Z" };
const wal = { quantity: "wallet_creditworthiness", state: "present", subject_type: "wallet", value: 712, band: "Good" };

const rejects = (name, v, code) => {
  const r = validateQuantity(v);
  check(`rejected: ${name}`, !r.ok && r.errors.some((e) => e.startsWith(code)), r);
};
const accepts = (name, v) => {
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
rejects("coverage whose missing list disagrees with its counts", { ...cov, missing: ["x"] }, "coverage_missing_list_length_mismatch");
rejects("coverage without numerator/denominator", { ...cov, observed: undefined }, "coverage_needs_numerator_and_denominator");
rejects("coverage above 1", { ...cov, value: 1.2 }, "coverage_out_of_range");
rejects("wallet creditworthiness attached to an asset subject", { ...wal, subject_type: "asset" }, "quantity_not_defined_for_subject");
rejects("severity attached to a wallet subject", { ...sev, subject_type: "wallet" }, "quantity_not_defined_for_subject");
rejects("wallet index outside 300–850", { ...wal, value: 900 }, "wallet_index_out_of_range");
rejects("market size without as-of", { ...mkt, as_of: undefined }, "market_size_without_as_of");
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

// ── 4. inventory: every emitted number has exactly one quantity ─────────────
check("inventory ids are unique", new Set(LEGACY_INVENTORY.map((i) => i.id)).size === LEGACY_INVENTORY.length);
check("every inventoried number is assigned exactly one known quantity",
  LEGACY_INVENTORY.every((i) => typeof i.quantity === "string" && QUANTITIES[i.quantity]),
  LEGACY_INVENTORY.filter((i) => !QUANTITIES[i.quantity]).map((i) => i.id));
check("every non-conforming number names the issue that resolves it",
  LEGACY_INVENTORY.filter((i) => !i.conforms).every((i) => Array.isArray(i.resolved_by) && i.resolved_by.length));
for (const id of ["wallet_score", "wallet_coverage", "protocol_safety_score", "rwa_asset_number"]) {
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

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
