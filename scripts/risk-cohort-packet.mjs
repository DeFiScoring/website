#!/usr/bin/env node
// First-25 risk reconstruction packet for an independent reviewer (#183, #182).
//
// Offline and deterministic: no network, no clock in the packet body. It runs
// the whole M1 risk path over session 04's frozen first-25 manifest
// (test/fixtures/cohort/first-25-manifest.json, read only) on the node:sqlite
// D1 shim with the real migrations:
//   synthetic collector pages → #197 contract → features (risk-features.js)
//   → coverage record → publication job (snapshot.js) → reconstruction from
//   the lineage chain and from the export alone → #245 archive deliveries →
//   #246 release-gate evaluation (scripts/release-gates.mjs, read only).
//
// Two runs:
//   repository_records  the licence register (#195), freshness budgets (#146)
//                       and published chain reads as this repository records
//                       them today: none. Shows what would be published now.
//   synthetic_fixture   the repository's own synthetic licence class and
//                       labelled fixture budgets. Shows the mechanism rating
//                       and withholding, for the reviewer to reconstruct.
// Nothing in either run is a rating of a real asset. Every value is invented;
// class labels are assigned round-robin because the frozen manifest has none.
//
// The reviewer record is NOT produced here: independent reconstruction and
// risk-research review are open gates, listed in the packet.
//
//   node scripts/risk-cohort-packet.mjs            print the body hash and outcome counts
//   node scripts/risk-cohort-packet.mjs --write    write docs/validation/risk-cohort-first25-packet.json
//   node scripts/risk-cohort-packet.mjs --check    exit 1 unless the committed body regenerates byte for byte
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { D1 } from "../test/d1.mjs";
import { setupRegistry, FAMILY, SYNTHETIC_RUN } from "../test/fixtures/risk-cohort/setup.mjs";
import { collectCohort, collect, pageServer } from "../test/fixtures/risk-evidence/pages.mjs";
import { MEMBERS, FRESH, AS_OF } from "../test/fixtures/risk-cohort/cohort.mjs";
import { computeAndRecord, FEATURE_CONTRACTS, REPO_LICENCE_REGISTER, SYNTHETIC_FIXTURE_REGISTER, FEATURE_DEFINITION_VERSION } from "../worker/lib/risk-features.js";
import { protocolTokenFeatureEvaluator, coverageContext, cohortOutcomes, evidenceExport, recomputeFromExport, inputDigest, snapshotArchiveDeliveries } from "../worker/lib/risk-cohort.js";
import { runPublicationJob, getSnapshot, reconstruct } from "../worker/lib/snapshot.js";
import { manifestGaps, uncoveredCollectors } from "../worker/lib/evidence-manifest.js";
import { licenceClassOf } from "../worker/lib/licence-class.js";
import { admitObservation, buildArchive, STORAGE_CLASS_FOR_LICENCE } from "../validation/lib/pit-archive.js";
import { canonicalJson } from "../validation/lib/canonical.js";
import { evaluate as evaluateGates, GATES } from "./release-gates.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PACKET_PATH = "docs/validation/risk-cohort-first25-packet.json";
export const PACKET_SCHEMA = "risk-cohort-packet/1";
const MANIFEST_PATH = "test/fixtures/cohort/first-25-manifest.json";
const REVIEW_BY = "2027-06-01T00:00:00.000Z";
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

/** Outstanding gates. Each stays open until its owner records it; this packet closes none. */
export const OPEN_GATES = Object.freeze([
  { gate: "independent_reconstruction", issue: "#183", owner: "an independent reviewer who did not build the pipeline, then the owner", reason: "no reviewer record exists; this packet prepares the evidence only" },
  { gate: "risk_research_prepublication_review", issue: "#183", owner: "risk research", reason: "no pre-publication review record exists" },
  { gate: "licence_records", issue: "#195", owner: "owner decision (licence register)", reason: "no source has a licence record; every real input is licence_missing" },
  { gate: "source_hierarchy", issue: "#161", owner: "owner decision", reason: "sources are not placed in a hierarchy; first_source is a deterministic placeholder" },
  { gate: "freshness_budgets", issue: "#146", owner: "S07 / owner after baseline measurement", reason: "every budget is unset; an unset budget never counts as fresh" },
  { gate: "native_crypto_model", issue: "#187", owner: "S09", reason: "no native class model has passed its gate; native members are withheld (class_model_not_ready), so no rated native asset can be reconstructed" },
  { gate: "approved_first25_cohort", issue: "#169", owner: "S07 / owner", reason: "membership is session 04's synthetic frozen manifest; real membership and class labels are not approved" },
  { gate: "real_collectors", issue: "#182", owner: "S06/S07 adapters and sinks; S03 cron and INGEST_ENABLED", reason: "no real adapter is registered; every collector is not_built" },
  { gate: "snapshot_and_model_routes", issue: "#179 / #200", owner: "S03", reason: "/api/v1/snapshots/* and /api/v1/models/* are not in V1_ROUTES; a reviewer cannot use public endpoints yet" },
  { gate: "pit_archive_storage", issue: "#245 / #114", owner: "archive storage owner", reason: "deliveries are built and admitted in memory; no durable archive write exists" },
  { gate: "release_gates_owner_approval", issue: "#246", owner: "owner", reason: "gates are evaluated report-only here; not wired into publication or deploy" },
  { gate: "model_activation_and_publication", issue: "#185 / #112", owner: "owner", reason: "the protocol-token gate in this packet is signed by synthetic_fixture_reviewer for the fixture only" },
  { gate: "history_days_evidence", issue: "#182", owner: "S08", reason: "history_days is supplied, not derived from stored evidence; null never passes the onboarding threshold" },
]);

export function assign() {
  const text = read(MANIFEST_PATH);
  const s04 = JSON.parse(text);
  const ranked = s04.ranked.slice().sort((a, b) => a.rank - b.rank);
  const templates = MEMBERS.filter((m) => !m.dropped_in_second);
  return { manifest_sha256: sha(text), s04, members: ranked.map((r, i) => ({ rank: r.rank, subject_id: r.subject_id, template: templates[i % templates.length] })) };
}

function featureSourceMatrix(M) {
  const gaps = Object.fromEntries(manifestGaps(M).map((g) => [g.id, g.gaps]));
  const rows = Object.entries(FEATURE_CONTRACTS).sort().map(([feature, k]) => {
    const e = M.entries.find((x) => x.id === k.entry);
    return { feature, class_label: e.class_label, factor: k.factor, entry: e.id, dataset: k.metric_key, rule: k.rule, unit: k.unit,
      source_classes: e.source_classes, licence_record_ref: e.licence_record_ref, licence_status: e.licence_record_ref ? "recorded" : "licence_missing (#195): withheld",
      freshness_budget_ref: e.freshness_budget_ref, freshness_param: e.freshness_param ?? null, fixture: e.fixture, fixture_pages: e.collection.fixture_pages,
      collector_status: e.collector.status, gaps: gaps[e.id] || [] };
  });
  const uncontracted = ["native_crypto", "stablecoin", "rwa"].flatMap((c) => uncoveredCollectors(M, c).map((id) => {
    const e = M.entries.find((x) => x.id === id);
    return { entry: id, class_label: c, factor: e.factor, source_classes: e.source_classes, licence_record_ref: e.licence_record_ref, freshness_budget_ref: e.freshness_budget_ref,
      fixture: e.fixture, status: "no feature contract: class model not ready (S09); withheld as class_model_not_ready" };
  }));
  return { features: rows, inputs_without_feature_contract: uncontracted };
}

export async function runOnce(M, members, mode) {
  const db = new D1(path.join(root, "migrations"));
  const { versionClass, cards } = await setupRegistry(db, root);
  const opts = mode === "synthetic_fixture"
    ? { manifest: M, register: SYNTHETIC_FIXTURE_REGISTER, budgets: Object.fromEntries(M.entries.map((e) => [e.id, SYNTHETIC_RUN.budget_seconds])), chain_family: SYNTHETIC_RUN.chain_family, published_reads: [...SYNTHETIC_RUN.published_reads] }
    : { manifest: M, register: REPO_LICENCE_REGISTER };
  const pt = members.filter((m) => m.template.class === "protocol_token");
  const collection = await collectCohort(db, pt.map((m) => ({ subject_id: m.subject_id, features: m.template.features(FRESH) })), { ingested_at: FRESH, review_by: REVIEW_BY });
  const cov = {};
  for (const m of pt) cov[m.subject_id] = (await computeAndRecord(db, { subject_type: "asset", subject_id: m.subject_id }, AS_OF, opts)).coverage;
  const classOf = Object.fromEntries(members.map((m) => [m.subject_id, m.template.class]));
  const EVAL = { "protocol-token-risk": protocolTokenFeatureEvaluator };
  for (const f of Object.values(FAMILY)) if (!EVAL[f]) EVAL[f] = () => { throw new Error(`evaluator for ${f} must not run`); };
  const history_days = mode === "synthetic_fixture" ? SYNTHETIC_RUN.history_days : null;
  const pub = await runPublicationJob(db, { cohort_id: `first25:${mode}`, familyFor: (c) => FAMILY[c], subjects: members.map((m) => ({ subject_type: "asset", subject_id: m.subject_id })),
    as_of: AS_OF, published_at: AS_OF, evaluators: EVAL, contextFor: async (s) => coverageContext(cov[s.subject_id] || null, { class_label: classOf[s.subject_id], history_days, evaluation: { subject_state: "assessable" } }) });
  const snap = await getSnapshot(db, pub.snapshot_id);
  const out = cohortOutcomes(snap, classOf, versionClass);
  const items = [], exports = {};
  for (const m of members) {
    const it = snap.items.find((x) => x.subject.id === m.subject_id);
    const viaDb = await reconstruct(db, pub.snapshot_id, "asset", m.subject_id, EVAL);
    const exp = JSON.parse(JSON.stringify(await evidenceExport(db, pub.snapshot_id, "asset", m.subject_id)));
    const viaExport = recomputeFromExport(exp, protocolTokenFeatureEvaluator);
    const c = cov[m.subject_id];
    items.push({
      rank: m.rank, subject_id: m.subject_id, class_label: classOf[m.subject_id], class_label_source: "synthetic round-robin assignment (frozen manifest has no class)",
      outcome: it.state === "rated" ? "rated" : `withheld:${it.reasons[0]}`, state: it.state, reasons: it.reasons, overall: it.overall, label: it.label,
      model_version: it.model_version, model_card: cards[classOf[m.subject_id]], item_hash: it.item_hash, evidence_links: it.evidence,
      coverage: it.coverage, coverage_inputs: c ? c.inputs.map((x) => ({ id: x.id, factor: x.factor, state: x.state })) : null, can_rate: c ? c.can_rate : null,
      input_digest: exp.features.length ? inputDigest(exp.features) : null,
      reconstruction: { via_lineage_chain: viaDb.status === "ok" && viaDb.equal, via_export_alone: viaExport.equal, ...(viaExport.status ? { export_status: viaExport.status } : {}), missing_inputs: viaExport.missing_inputs },
    });
    exports[m.subject_id] = exp;
  }
  const deliveries = await snapshotArchiveDeliveries(db, pub.snapshot_id, { storageClassFor: (lid) => STORAGE_CLASS_FOR_LICENCE[licenceClassOf(SYNTHETIC_FIXTURE_REGISTER[lid]?.licence_class)] });
  const archive = buildArchive(deliveries.map((d) => admitObservation(d)));
  const storage = {};
  for (const e of archive.entries) storage[e.storage_class] = (storage[e.storage_class] || 0) + 1;
  return {
    mode, snapshot_id: pub.snapshot_id, content_hash: pub.content_hash, as_of: AS_OF, coverage_summary: snap.snapshot.coverage, model_versions: snap.snapshot.model_versions,
    outcome_counts: out.counts, members: out.members, distinct_members: out.distinct_members, cross_class_ratings: out.cross_class_ratings.length,
    collection: Object.fromEntries(Object.entries(collection.runs).map(([k, r]) => [k, { subrequests: r.subrequests, page_status: r.page_status, written: r.written, replayed: r.replayed, unavailable: r.unavailable, rejected: r.rejected.length }])),
    items, exports, archive: { format: archive.format, hash: archive.hash, entries: archive.entries.length, first_archive_date: archive.first_archive_date, storage_classes: storage },
    _snap: snap, _db: db, _deliveries: deliveries, _archive: archive,
  };
}

async function noFabricationCases() {
  const db = new D1(path.join(root, "migrations"));
  const M = JSON.parse(read("docs/models/evidence-manifest.json"));
  const T = "2026-12-01T10:00:00.000Z";
  const server = pageServer({ r429: { http: 429 }, bad: { raw: "{not json" } });
  const timeout = { fetch: async () => { throw new Error("timeout"); }, calls: [] };
  const exp = (s) => [{ subject_id: s, metric_key: "pt.liq_venue_coverage" }];
  await collect(db, server, "r429", "market", { ingested_at: T, expected: exp("ast_case_error") });
  await collect(db, server, "bad", "market", { ingested_at: T, expected: exp("ast_case_malformed") });
  await collect(db, timeout, "t", "market", { ingested_at: T, expected: exp("ast_case_timeout") });
  const opts = { manifest: M, register: SYNTHETIC_FIXTURE_REGISTER, budgets: Object.fromEntries(M.entries.map((e) => [e.id, SYNTHETIC_RUN.budget_seconds])) };
  const cases = [];
  for (const [condition, s] of [["error", "ast_case_error"], ["malformed", "ast_case_malformed"], ["timeout", "ast_case_timeout"]]) {
    const f = (await computeAndRecord(db, { subject_type: "asset", subject_id: s }, "2026-12-01T11:00:00.000Z", opts)).features.find((x) => x.feature_key === "pt.liq_venue_coverage");
    cases.push({ path: "asset", condition, output: { status: f.status, value: f.value_text, reason: f.missingness.map((x) => x.reason || x.status).join(",") } });
  }
  return cases;
}

function gateReport(run, cases) {
  const bundle = {
    schema: "release-evidence/1", candidate: `risk-cohort-packet:${run.mode}`, evaluated_at: AS_OF, flags: { risk_snapshots: true, top25_ranking: false, research_views: false },
    gates: {
      provenance: { snapshots: [{ id: run.snapshot_id, model_version: run.model_versions.join(","), as_of: run.as_of,
        items: run.items.map((it) => ({ subject: it.subject_id, value: it.overall ? it.overall.severity : null, status: it.state === "rated" ? "observed" : "insufficient",
          reason: it.reasons[0] || null, evidence_refs: it.evidence_links.map((l) => l.href || l.id).filter(Boolean) })) }] },
      no_fabrication: { cases },
    },
  };
  const rep = evaluateGates(bundle, { now: AS_OF });
  return GATES.map((g) => {
    const r = rep.gates[g.key];
    const enforceable = ["provenance", "no_fabrication"].includes(g.key);
    return { gate: g.key, issue: g.issue, status: r.status, enforced_here: enforceable,
      ...(r.failures ? { failures: r.failures } : {}),
      ...(enforceable ? {} : { not_enforceable_reason: g.key === "top25_reconciliation" ? "capitalization half (#169), not this risk packet"
        : g.key === "control_plane" ? "route and audit inventory is S12's evidence, not this packet's"
        : g.key === "workflows" ? "browser workflows (S11 pages) are not built for asset ratings"
        : g.key === "restore_rehearsal" ? "no durable #245 archive to restore from yet" : "not applicable" }) };
  });
}

/** Build the deterministic packet body. */
export async function buildPacket() {
  const M = JSON.parse(read("docs/models/evidence-manifest.json"));
  const { manifest_sha256, s04, members } = assign();
  const repo = await runOnce(M, members, "repository_records");
  const syn = await runOnce(M, members, "synthetic_fixture");
  const cases = await noFabricationCases();
  const pick = (run, pred) => run.items.find(pred);
  const ratedPt = pick(syn, (i) => i.state === "rated" && i.class_label === "protocol_token");
  const withheldMissing = pick(syn, (i) => i.class_label === "protocol_token" && i.reasons[0] === "required_dimension_insufficient");
  const withheldStale = pick(syn, (i) => i.class_label === "protocol_token" && i.reasons[0] === "input_stale");
  // Keys starting with "_" are in-memory internals for tests (test/risk-cohort-packet.mjs), never part of the body.
  const strip = (run) => Object.fromEntries(Object.entries(run).filter(([k]) => k !== "exports" && !k.startsWith("_")));
  return {
    schema: PACKET_SCHEMA,
    label: "SYNTHETIC. Every value is invented and describes no real asset. Not a published rating; no validation history; makes no statement about future outcomes.",
    issues: ["#182", "#183"],
    validation_status: { state: "not_yet_validated", statement: "The class models have no validation history against outcomes.", plan_ref: { issue: "#118", docs: ["docs/models/walk-forward.md", "docs/validation/benchmark-protocol.md"] } },
    cohort: { source: MANIFEST_PATH, manifest_sha256, cohort_id: s04.cohort_id, selection_version: s04.selection_version, snapshot_at: s04.snapshot_at, ranked: members.length,
      approval: "not approved (#169); session 04's synthetic frozen manifest" },
    model: { protocol_token_card: "docs/models/cards/protocol-token.md", feature_definition_version: FEATURE_DEFINITION_VERSION,
      parameters: "test/fixtures/class-protocol-token/dossiers.mjs FIXTURE_PARAMS and DECIDE_PARAMS (fixture values, not proposals)",
      gate: "protocol-token gate signed by synthetic_fixture_reviewer for this fixture only; other classes draft" },
    feature_source_matrix: featureSourceMatrix(M),
    runs: { repository_records: strip(repo), synthetic_fixture: strip(syn) },
    reviewer_exports: {
      note: "Export-only inputs for the reconstruction exercise (#183). Recompute with the model card and the parameters in each export; compare with `published`.",
      rated_protocol_token: ratedPt ? { subject_id: ratedPt.subject_id, export: syn.exports[ratedPt.subject_id], input_digest: ratedPt.input_digest } : null,
      withheld_missing_input: withheldMissing ? { subject_id: withheldMissing.subject_id, export: syn.exports[withheldMissing.subject_id], missing_inputs: withheldMissing.reconstruction.missing_inputs } : null,
      withheld_stale_input: withheldStale ? { subject_id: withheldStale.subject_id, export: syn.exports[withheldStale.subject_id], missing_inputs: withheldStale.reconstruction.missing_inputs } : null,
      rated_native_asset: null,
      rated_native_asset_reason: "no native class model has passed its gate (#187, S09); every native member is withheld before evaluation",
    },
    release_gates: { evaluator: "scripts/release-gates.mjs (read only)", repository_records: gateReport(repo, cases), synthetic_fixture: gateReport(syn, cases), no_fabrication_cases: cases },
    open_gates: OPEN_GATES,
    independent_review: {
      state: "not_performed",
      requirement: "A reviewer who did not build the pipeline reconstructs one rated native asset, one rated protocol token and one withheld outcome from the export and the model card alone, and writes a record of every step, including any that needed help (#183).",
      available_now: ["rated protocol token (synthetic)", "withheld outcome with named missing inputs (synthetic)"],
      not_available: ["rated native asset: #187 model not ready", "public endpoints: routes not in V1_ROUTES (S03)", "real inputs: no licence records (#195)"],
      record_template: { reviewer: null, reviewer_role: null, independent_of_pipeline: null, date: null, packet_body_sha256: null, subjects_reconstructed: [], steps: [], help_needed: [], result: null },
    },
  };
}

function gitCommit() {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(); } catch { return null; }
}

export function bodyHash(body) { return sha(canonicalJson(body)); }

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const body = await buildPacket();
  const hash = bodyHash(body);
  const file = path.join(root, PACKET_PATH);
  if (args.includes("--check")) {
    const have = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    const ok = have && have.body_sha256 === hash && bodyHash(have.body) === hash;
    console.log(ok ? `packet body regenerates byte for byte: ${hash}` : `packet body differs: have ${have?.body_sha256 ?? "(none)"}, regenerated ${hash}`);
    process.exitCode = ok ? 0 : 1;
  } else if (args.includes("--write")) {
    const doc = { provenance: { command: "node scripts/risk-cohort-packet.mjs --write", commit: gitCommit(), generated_at: new Date().toISOString(), node: process.version,
      note: "provenance is outside the hashed body; `--check` regenerates the body and compares hashes" }, body_sha256: hash, body };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    console.log(`wrote ${PACKET_PATH} body_sha256=${hash}`);
  } else {
    console.log(JSON.stringify({ body_sha256: hash, repository_records: body.runs.repository_records.outcome_counts, synthetic_fixture: body.runs.synthetic_fixture.outcome_counts }, null, 2));
  }
}
