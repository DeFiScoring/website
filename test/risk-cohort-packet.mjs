/* First-25 reconstruction packet (#183): the committed packet regenerates byte for byte, gives
 * every frozen first-25 member exactly one outcome in both runs, carries exports a reviewer can
 * recompute from alone, and keeps every unfulfilled gate, including the independent review, open.
 * Synthetic and offline. Standalone: `node test/risk-cohort-packet.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPacket, bodyHash, PACKET_PATH, OPEN_GATES } from "../scripts/risk-cohort-packet.mjs";
import { recomputeFromExport, protocolTokenFeatureEvaluator, inputDigest } from "../worker/lib/risk-cohort.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}

const a = await buildPacket();
const b = await buildPacket();
const hash = bodyHash(a);
check("the packet body is deterministic: two builds hash the same", hash === bodyHash(b));
const file = JSON.parse(fs.readFileSync(path.join(root, PACKET_PATH), "utf8"));
check(`the committed packet (${PACKET_PATH}) regenerates byte for byte`, file.body_sha256 === hash && bodyHash(file.body) === hash, { committed: file.body_sha256, regenerated: hash });
check("the committed packet records its command, commit and generation date", file.provenance.command === "node scripts/risk-cohort-packet.mjs --write" &&
  /^[0-9a-f]{40}$/.test(file.provenance.commit || "") && !Number.isNaN(Date.parse(file.provenance.generated_at)), file.provenance);

const S04 = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/cohort/first-25-manifest.json"), "utf8"));
const ids = S04.ranked.map((r) => r.subject_id).sort();
for (const [mode, run] of Object.entries(a.runs)) {
  check(`${mode}: every frozen first-25 member has exactly one outcome`, run.members === 25 && run.distinct_members === 25 &&
    JSON.stringify(run.items.map((i) => i.subject_id).sort()) === JSON.stringify(ids) && Object.values(run.outcome_counts).reduce((x, y) => x + y, 0) === 25, run.outcome_counts);
  check(`${mode}: no member is rated by another class's model`, run.cross_class_ratings === 0);
  check(`${mode}: every withheld item names a reason code; every rated item has an overall value`, run.items.every((i) => (i.state === "rated") === (i.overall != null) && (i.state === "rated" || i.reasons.length > 0)));
  check(`${mode}: every item reconstructs from its lineage chain (items withheld before evaluation: from the registry as of publication)`, run.items.every((i) => i.reconstruction.via_lineage_chain));
  // #183: the export alone recomputes every evaluated item; an item withheld before evaluation has no
  // decision inputs, so the export says it cannot be recomputed from the export instead of echoing the outcome.
  check(`${mode}: every evaluated item reconstructs from its export alone; every item withheld before evaluation says not_reconstructable_from_export`,
    run.items.every((i) => i.reconstruction.export_status === "not_reconstructable_from_export" ? i.reconstruction.via_export_alone === null && i.reasons[0] === "class_model_not_ready" : i.reconstruction.via_export_alone === true),
    run.items.map((i) => [i.subject_id, i.reconstruction]));
  check(`${mode}: every item links its model card and model version`, run.items.every((i) => i.model_card && i.model_version));
  check(`${mode}: the snapshot inputs are archived (#245 format) from this first publication`, run.archive.format === "pit-archive/1" && run.archive.entries > 0 && run.archive.first_archive_date === run.as_of.slice(0, 10));
}
const repo = a.runs.repository_records, syn = a.runs.synthetic_fixture;
check("repository records today (no licence, no budget): nothing is rated", repo.items.every((i) => i.state !== "rated"), repo.outcome_counts);
check("…each collected protocol-token input is licence_missing or read_unpublished in its coverage record (an uncollected one is missing)",
  repo.items.filter((i) => i.class_label === "protocol_token").every((i) => i.coverage_inputs.every((x) => ["licence_missing", "read_unpublished", "missing"].includes(x.state)) && i.coverage_inputs.some((x) => x.state === "licence_missing")));
check("synthetic fixture run: rated, insufficient, stale and class-not-ready outcomes all occur",
  ["rated", "withheld:required_dimension_insufficient", "withheld:input_stale", "withheld:class_model_not_ready"].every((k) => syn.outcome_counts[k] > 0), syn.outcome_counts);
check("rated rows carry per-driver evidence in their export: each feature names its observations and sources",
  a.reviewer_exports.rated_protocol_token.export.features.every((f) => f.observations.length > 0 && f.observations.every((o) => o.observation_id && o.source_id && o.observed_at)));

// The reviewer's exercise, run from the packet's JSON alone (no database, no other file).
const ex = a.reviewer_exports;
const rec = recomputeFromExport(JSON.parse(JSON.stringify(ex.rated_protocol_token.export)), protocolTokenFeatureEvaluator);
check("rated protocol token: recomputing from the packet's export alone equals the published value", rec.equal && rec.recomputed.state === "rated", rec);
check("…and its input digest matches the export's features", inputDigest(ex.rated_protocol_token.export.features) === ex.rated_protocol_token.input_digest);
const wh = recomputeFromExport(JSON.parse(JSON.stringify(ex.withheld_missing_input.export)), protocolTokenFeatureEvaluator);
check("withheld outcome: the missing inputs named by the recompute match the published item and the packet",
  wh.equal && wh.missing_inputs.length > 0 && JSON.stringify(wh.missing_inputs) === JSON.stringify(ex.withheld_missing_input.missing_inputs) &&
  ex.withheld_missing_input.export.published.dimensions.filter((d) => d.state !== "assessed").map((d) => `${d.key}:${d.state}`).join() === wh.missing_inputs.join(), wh.missing_inputs);
// #183: the export recompute is not a tautology. Content fabricated into an export without decision inputs
// is not accepted as reconstructed, and an altered published outcome no longer matches.
const notEvaluated = a.runs.synthetic_fixture.items.find((i) => i.reconstruction.export_status === "not_reconstructable_from_export");
const fabricated = recomputeFromExport({ decision_inputs: null, published: { state: "rated", reasons: ["made_up_code"], overall: { severity: 1 } } }, protocolTokenFeatureEvaluator);
check("an export with no decision inputs never reconstructs, whatever it claims was published", notEvaluated && fabricated.equal === null && fabricated.status === "not_reconstructable_from_export" && fabricated.recomputed === null, fabricated);
const tampered = JSON.parse(JSON.stringify(ex.rated_protocol_token.export));
tampered.published.overall.severity += 1;
check("an export whose published value was altered does not reconstruct", recomputeFromExport(tampered, protocolTokenFeatureEvaluator).equal === false);
check("no rated native asset exists to reconstruct, and the packet says why", ex.rated_native_asset === null && /#187/.test(ex.rated_native_asset_reason));

// Gates stay visible; the author is not the independent reviewer.
check("the independent review is not performed and its record template is empty",
  a.independent_review.state === "not_performed" && Object.values(a.independent_review.record_template).every((v) => v === null || (Array.isArray(v) && !v.length)));
const need = ["independent_reconstruction", "risk_research_prepublication_review", "licence_records", "freshness_budgets", "native_crypto_model", "approved_first25_cohort", "pit_archive_storage", "release_gates_owner_approval", "snapshot_and_model_routes"];
check("every unfulfilled gate is listed open with an issue, an owner and a reason", need.every((g) => a.open_gates.some((x) => x.gate === g)) &&
  a.open_gates.every((x) => x.issue && x.owner && x.reason) && a.open_gates.length === OPEN_GATES.length, a.open_gates.map((x) => x.gate));
for (const [mode, gates] of [["repository_records", a.release_gates.repository_records], ["synthetic_fixture", a.release_gates.synthetic_fixture]]) {
  check(`${mode}: #246 provenance and no-fabrication gates are evaluated and pass; every other gate is listed with why it is not enforceable here`,
    gates.find((g) => g.gate === "provenance").status === "pass" && gates.find((g) => g.gate === "no_fabrication").status === "pass" &&
    gates.filter((g) => !g.enforced_here).every((g) => g.not_enforceable_reason), gates.map((g) => [g.gate, g.status]));
}
check("the packet states the models have no validation history and links the validation plan",
  a.validation_status.state === "not_yet_validated" && a.validation_status.plan_ref.docs.every((d) => fs.existsSync(path.join(root, d))));
check("nothing in the packet reads as a forecast or guarantee", !/guarantee|forecast|will default|safe to hold/i.test(JSON.stringify(a)));
check("the packet is labelled synthetic and the fixture reviewer role is named so", /^SYNTHETIC/.test(a.label) && /synthetic_fixture_reviewer/.test(a.model.gate));
check("feature-to-source matrix: every feature names its sources, licence status, freshness reference and fixture; none is assumed licensed",
  a.feature_source_matrix.features.length === 16 && a.feature_source_matrix.features.every((f) => f.source_classes.length && f.licence_record_ref === null && /licence_missing/.test(f.licence_status) &&
    "freshness_budget_ref" in f && f.fixture && f.fixture_pages));

const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
if (failed) process.exitCode = 1;
