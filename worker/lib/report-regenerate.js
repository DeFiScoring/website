// worker/lib/report-regenerate.js
// ----------------------------------------------------------------------------
// Regenerate a stored report from its stored inputs and verify it (#234).
// Contract: docs/data-contracts/report-record.md ("Regenerating from stored
// inputs").
//
// A report record (worker/lib/report-record.js) names its inputs by
// identifier: snapshot ids, model versions, the licence register version. This
// module looks each identifier up in the stores the caller passes, rebuilds the
// typed snapshot with the same producer that made it, and compares the result
// with the stored record and with each stored artifact. Pure: no D1, KV, fetch
// or clock. Every lookup goes through `deps`; a missing input is a typed
// answer naming it, never a silent substitution of current data.
//
//   regenerateSnapshot(record, deps)        → { ok, snapshot } | { ok: false, error, input, … }
//   regenerateAndVerify(record, deps, opts) → { ok, matches, content_hash, snapshot, formats }
//
// deps:
//   loadSnapshot(id)        → the stored published snapshot with that id, or null.
//                             asset:     { asset, snapshot, superseded_by, demo }
//                                        (the answer shape research-source.js returns)
//                             portfolio: { kind: "holdings", wallet, holdings }
//                                        | { kind: "module", key, result }
//   loadRegister(version)   → the licence register stored under that version, or null
//   exportBuilder           → the research-export API (assets/js/research-export.js, `build`)
//   portfolioBuilder        → the #120 RWA report API (assets/js/rwa-report-snapshot.js, `buildSnapshot`)
//   loadRun(run_id)         → the stored look-through run as loadLookthroughRun() returns it, or for a
//                             scenario { scenario, lookthrough }, or null
//   loadComparison()        → the public comparison of the record's assets at its as-of:
//                             { as_of, comparability, subjects } (lib/report-ratings-source.js)
//   computeScenario         → the stress-lab run over a stored look-through (worker/handlers/portfolio-risk-v1.js)
//
//   loadIncident(id)        → the recorded facts of that incident at the record's time, or null
//   incidentBuilder         → worker/lib/incident-report.js (`build`)
//
// Supported report types: `asset` (research-export), `portfolio_exposure`
// (#120 RWA report), `lookthrough` (#230) and `scenario_run` (#231). The last
// two compute every figure again from the run's stored inputs; the run id is a
// hash of those inputs, so a result that differs is refused, never shown.
// `comparison` keeps the server's own comparison, checked against the snapshots and
// model versions the record cites. `incident` (#232) is built from the recorded facts.
// ----------------------------------------------------------------------------

import { canonicalJson, contentHash, verifyStored, verifyRegeneration } from "./report-record.js";
import { concentration, graphKnownBy, lookThrough } from "./lookthrough.js";
import { TEMPLATES } from "./scenarios.js";
import { FORMATS, renderReport, verifyArtifact, parseRendered } from "./report-render.js";

/** Schema of the typed snapshot an `asset` record stores: research-export's object, versioned. */
export const ASSET_SNAPSHOT_SCHEMA = "research-export/1";
export const SUPPORTED_TYPES = Object.freeze(["asset", "comparison", "portfolio_exposure", "lookthrough", "scenario_run", "incident"]);
export const LOOKTHROUGH_SNAPSHOT_SCHEMA = "lookthrough-report/1";
export const COMPARISON_SNAPSHOT_SCHEMA = "comparison-report/1";
export const SCENARIO_SNAPSHOT_SCHEMA = "scenario-report/1";
const NEEDED = { incident: ["incident_id", "snapshot_ids", "model_versions"] };

const fail = (error, extra = {}) => ({ ok: false, error, ...extra });
/** Canonical copy: drops undefined keys, refuses NaN/Infinity, so the stored and rebuilt forms compare cleanly. */
const canon = (v) => JSON.parse(canonicalJson(v));

/**
 * Rebuild the typed snapshot a record stores, from the record's stored inputs
 * only. `record` needs { type, inputs, created_at }; the same call produces the
 * snapshot at generation time, so generation and regeneration share one path.
 */
export function regenerateSnapshot(record, deps = {}) {
  if (!record || typeof record !== "object") return fail("invalid_record");
  if (!SUPPORTED_TYPES.includes(record.type)) {
    return fail("unsupported_kind", { type: record.type ?? null, supported: SUPPORTED_TYPES });
  }
  const inputs = record.inputs || {};
  if (record.type === "lookthrough" || record.type === "scenario_run") {
    if (typeof inputs.run_id !== "string" || !inputs.run_id) return fail("input_missing", { input: "run_id", reason: "not stored on the record" });
    if (typeof deps.loadRun !== "function") return fail("input_missing", { input: "run_id", reason: "no run store" });
    try {
      return record.type === "lookthrough" ? regenerateLookthrough(inputs, deps) : regenerateScenario(inputs, deps);
    } catch {
      return fail("regeneration_failed", { type: record.type });
    }
  }
  for (const k of NEEDED[record.type] ?? ["snapshot_ids", "model_versions", "registry_version"]) {
    const v = inputs[k];
    if (v == null || (Array.isArray(v) && !v.length)) return fail("input_missing", { input: k, reason: "not stored on the record" });
  }
  if (!["comparison", "incident"].includes(record.type) && typeof deps.loadSnapshot !== "function") return fail("input_missing", { input: "snapshot_ids", reason: "no snapshot store" });
  try {
    if (record.type === "comparison") return regenerateComparison(inputs, deps);
    return ({ asset: regenerateAsset, portfolio_exposure: regeneratePortfolio, incident: regenerateIncident })[record.type](record, inputs, deps);
  } catch (e) {
    // A producer that throws (for example non-finite numbers) is not a match.
    return fail("regeneration_failed", { detail: String(e?.message || e) });
  }
}

function regenerateAsset(record, inputs, deps) {
  if (inputs.snapshot_ids.length !== 1) {
    return fail("input_mismatch", { input: "snapshot_ids", reason: "an asset report cites exactly one snapshot", value: inputs.snapshot_ids });
  }
  if (typeof deps.exportBuilder?.build !== "function") return fail("producer_missing", { producer: "research-export" });
  const id = inputs.snapshot_ids[0];
  const ans = deps.loadSnapshot(id);
  if (!ans || !ans.snapshot || !ans.asset) return fail("input_missing", { input: "snapshot_ids", id, reason: "snapshot not retained" });
  if (ans.snapshot.snapshot_id !== id) {
    return fail("input_mismatch", { input: "snapshot_ids", id, found: ans.snapshot.snapshot_id ?? null });
  }
  if (ans.demo) return fail("demo_not_recorded", { id });
  if (!inputs.model_versions.includes(ans.snapshot.model_version)) {
    return fail("input_mismatch", { input: "model_versions", expected: inputs.model_versions, found: ans.snapshot.model_version ?? null });
  }
  const register = loadRegister(inputs.registry_version, deps);
  if (!register.ok) return register;
  const x = deps.exportBuilder.build(
    { asset: ans.asset, snapshot: ans.snapshot, superseded_by: ans.superseded_by ?? null, demo: false },
    register.register,
  );
  return { ok: true, snapshot: canon({ schema_version: ASSET_SNAPSHOT_SCHEMA, ...x }) };
}

function regenerateIncident(record, inputs, deps) {
  if (typeof deps.incidentBuilder?.build !== "function") return fail("producer_missing", { producer: "incident-report" });
  const f = typeof deps.loadIncident === "function" ? deps.loadIncident(inputs.incident_id) : null;
  if (!f) return fail("input_missing", { input: "incident_id", id: inputs.incident_id, reason: "incident not retained" });
  if (f.gone) return fail("input_missing", { input: "snapshot_ids", id: f.gone, reason: "snapshot not retained" });
  for (const k of ["snapshot_ids", "model_versions"]) {
    if (canonicalJson(deps.inputs?.[k] ?? null) !== canonicalJson(inputs[k])) return fail("input_mismatch", { input: k, expected: inputs[k], found: deps.inputs?.[k] ?? null });
  }
  return { ok: true, snapshot: canon(deps.incidentBuilder.build(f, { created_at: record.created_at })) };
}

function regenerateComparison(inputs, deps) {
  if (typeof inputs.as_of !== "string" || !inputs.as_of) return fail("input_missing", { input: "as_of", reason: "not stored on the record" });
  if (typeof deps.loadComparison !== "function") return fail("input_missing", { input: "snapshot_ids", reason: "no comparison source" });
  const register = loadRegister(inputs.registry_version, deps);
  if (!register.ok) return register;
  const c = deps.loadComparison();
  if (!c) return fail("input_missing", { input: "snapshot_ids", reason: "comparison not retained" });
  // What the report cites must be exactly what it was compared from.
  const found = comparisonInputs(c), key = differs(inputs, found);
  if (key) return fail("input_mismatch", { input: key, expected: inputs[key] ?? null, found: found[key] });
  return { ok: true, snapshot: canon({ schema_version: COMPARISON_SNAPSHOT_SCHEMA, kind: "comparison", ...c }) };
}

function regeneratePortfolio(record, inputs, deps) {
  if (typeof deps.portfolioBuilder?.buildSnapshot !== "function") return fail("producer_missing", { producer: "rwa-report-snapshot" });
  // The register version is part of the record's identity; a portfolio report
  // does not read it, but it must still be retained to call the inputs complete.
  const register = loadRegister(inputs.registry_version, deps);
  if (!register.ok) return register;
  let holdings = null, wallet = null;
  const modules = {};
  for (const id of inputs.snapshot_ids) {
    const s = deps.loadSnapshot(id);
    if (!s) return fail("input_missing", { input: "snapshot_ids", id, reason: "snapshot not retained" });
    if (s.kind === "holdings") {
      if (holdings) return fail("input_mismatch", { input: "snapshot_ids", id, reason: "more than one holdings snapshot" });
      holdings = s.holdings; wallet = s.wallet ?? null;
    } else if (s.kind === "module" && typeof s.key === "string") {
      if (s.result?.model_version != null && !inputs.model_versions.includes(s.result.model_version)) {
        return fail("input_mismatch", { input: "model_versions", id, expected: inputs.model_versions, found: s.result.model_version });
      }
      modules[s.key] = s.result;
    } else {
      return fail("input_mismatch", { input: "snapshot_ids", id, reason: "not a holdings or module snapshot" });
    }
  }
  if (!holdings) return fail("input_missing", { input: "snapshot_ids", reason: "no holdings snapshot among the cited ids" });
  if (!wallet) return fail("demo_not_recorded", { reason: "no wallet: the producer would build the demo portfolio" });
  // generated_at is the record's own time, so the producer never reads a clock.
  const snap = deps.portfolioBuilder.buildSnapshot({ wallet, generated_at: record.created_at, modules, holdings });
  return { ok: true, snapshot: canon(snap) };
}

/** The look-through computed again from the positions and relationships its run stored. */
function rebuildLookthrough(s) {
  const stored = s.result.inputs;
  const again = lookThrough(s.input_positions, graphKnownBy(s.graph, Date.parse(s.run.as_of)).graph, { maxDepth: s.run.max_depth, inputs: stored });
  return again.lookthrough_id === s.result.lookthrough_id ? again : null;
}
const changed = (id) => fail("input_mismatch", { input: "run_id", id, reason: "the stored inputs no longer give this run" });
const differs = (inputs, found) => Object.keys(found).find((k) => cj(inputs[k]) !== cj(found[k]));

const uniq = (a) => [...new Set(a.filter((x) => x != null))].sort();
/** The identifiers a report on this comparison stores (the licence register version is added by the source). */
export const comparisonInputs = (c) => ({ as_of: c.as_of, snapshot_ids: uniq(c.subjects.map((x) => x.rating?.snapshot_id)), model_versions: uniq(c.subjects.map((x) => x.model_version)) });

/** The identifiers a report on this look-through run stores. */
export const lookthroughInputs = (s) => ({ run_id: s.run.run_id, lookthrough_id: s.result.lookthrough_id,
  registry_version: s.result.inputs.registry_version, price_snapshot_id: s.result.inputs.price_snapshot_id });

function regenerateLookthrough(inputs, deps) {
  const s = deps.loadRun(inputs.run_id);
  if (!s) return fail("input_missing", { input: "run_id", id: inputs.run_id, reason: "run not retained" });
  const key = differs(inputs, lookthroughInputs(s));
  if (key) return fail("input_mismatch", { input: key, expected: inputs[key] ?? null });
  const r = rebuildLookthrough(s);
  if (!r) return changed(inputs.run_id);
  const known = graphKnownBy(s.graph, Date.parse(s.run.as_of)).graph;
  return { ok: true, snapshot: canon({
    schema_version: LOOKTHROUGH_SNAPSHOT_SCHEMA, kind: "lookthrough",
    subject: { type: "portfolio", id: s.run.portfolio_id }, as_of: s.run.as_of, currency: s.run.currency,
    contract_version: r.contract_version, inputs: lookthroughInputs(s), totals: r.totals, legs: r.legs,
    concentration: Object.fromEntries(["underlying", "issuer"].map((by) => [by, concentration(r, by, known)])),
    guards: r.guards, duplicates: r.duplicates,
  }) };
}

/**
 * The request that gives this stored run again, read back from the run itself.
 * It need not be guessed right: the run id is a hash of the request, so a wrong
 * reading gives another id and the report is refused.
 */
export function scenarioRequest(run) {
  const given = (p) => Object.fromEntries(Object.entries(p).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length))); // the engine fills these in itself
  const base = { subject: run.subject, as_of: run.as_of, horizon: run.horizon?.value };
  if (run.composite) return { ...base, shocks: run.shocks.map((s) => ({ template_id: s.template.id, template_version: s.template.version, parameters: given(s.parameters) })) };
  const pick = { ...base, template_id: run.template.id, template_version: run.template.version };
  if (run.shocks) return { ...pick, parameters: given(run.shocks[0].parameters) };
  const parameters = {}, thresholds = {};
  const names = TEMPLATES.find((t) => t.id === run.template.id && t.version === run.template.version)?.parameters.map((p) => p.key) ?? [];
  for (const a of run.assumptions) {
    if (a.key === "health_factor_threshold" && a.source === "request") thresholds.health_factor = a.value;
    if (names.includes(a.key)) parameters[a.key] = a.low === undefined ? a.value : { value: a.value, low: a.low, high: a.high };
  }
  const share = run.breaches.find((b) => /^concentration_share/.test(b.metric));
  if (share) thresholds.concentration_share = share.threshold;
  return { ...pick, parameters, ...(Object.keys(thresholds).length ? { thresholds } : {}) };
}

/** The identifiers and settings a report on this scenario run stores. */
export function scenarioInputs(run) {
  const q = scenarioRequest(run);
  return { run_id: run.run_id, template_id: q.template_id ?? "composite", template_version: q.template_version ?? run.contract_version,
    parameters: { ...(q.shocks ? { shocks: q.shocks } : { values: q.parameters }), ...(q.thresholds ? { thresholds: q.thresholds } : {}), horizon: q.horizon },
    snapshot_ids: run.inputs.snapshot_ids, registry_version: run.inputs.registry_version };
}

function regenerateScenario(inputs, deps) {
  if (typeof deps.computeScenario !== "function") return fail("producer_missing", { producer: "scenarios" });
  const s = deps.loadRun(inputs.run_id);
  if (!s?.scenario || !s.lookthrough) return fail("input_missing", { input: "run_id", id: inputs.run_id, reason: "run not retained" });
  const run = s.scenario, key = differs(inputs, scenarioInputs(run));
  if (key) return fail("input_mismatch", { input: key, expected: inputs[key] ?? null });
  const result = rebuildLookthrough(s.lookthrough);
  if (!result) return changed(inputs.run_id);
  const again = deps.computeScenario(scenarioRequest(run), { ...s.lookthrough, result });
  // Every figure must come out the same. Only where an assumption came from (the member or a
  // default) cannot be computed; that wording is kept from the stored run.
  const figures = (x) => cj({ ...x, assumptions: x.assumptions.map(({ source, ...a }) => a) });
  if (!again.ok || figures(again.run) !== figures(run)) return changed(inputs.run_id);
  return { ok: true, snapshot: canon({ schema_version: SCENARIO_SNAPSHOT_SCHEMA, ...run }) };
}

function loadRegister(version, deps) {
  if (typeof deps.loadRegister !== "function") return fail("input_missing", { input: "registry_version", version, reason: "no register store" });
  const r = deps.loadRegister(version);
  if (!r) return fail("input_missing", { input: "registry_version", version, reason: "register version not retained" });
  if (r.register_version != null && r.register_version !== version) {
    return fail("input_mismatch", { input: "registry_version", expected: version, found: r.register_version });
  }
  return { ok: true, register: r };
}

/**
 * Rebuild the snapshot from stored inputs, recompute the content hash, and
 * re-render each format.
 *
 * opts.artifacts: { json?, csv?, html?, pdf? } stored or downloaded artifact
 *   bodies to check. A format without an artifact is compared with what the
 *   stored record renders to.
 * opts.formats: formats to check (default every format).
 * opts.status: reportStatus() for the cover section (default current).
 *
 * → { ok: true, matches, content_hash {stored, recomputed, regenerated, stored_intact, matches},
 *     snapshot {matches, differences[]}, formats {fmt: {matches, artifact_matches_record,
 *     artifact_hash, regenerated_hash, first_difference, differences[]}} }
 * | { ok: false, error, … } when the inputs cannot be read (input_missing, …).
 */
export function regenerateAndVerify(record, deps = {}, { artifacts = {}, formats = FORMATS, status } = {}) {
  const regen = regenerateSnapshot(record, deps);
  if (!regen.ok) return regen;
  const stored = verifyStored(record);
  const snap = verifyRegeneration(record, regen.snapshot);

  // The record as it would have been generated from these inputs: identity,
  // inputs and created_at kept, content and hash rebuilt.
  const candidate = { ...record, snapshot: regen.snapshot, snapshot_schema: regen.snapshot.schema_version ?? null, content_hash: null };
  candidate.content_hash = contentHash(candidate);

  const out = {};
  for (const f of formats) {
    const regenerated = renderReport(candidate, f, { status });
    if (!regenerated.ok) { out[f] = { matches: false, error: regenerated.error, differences: [] }; continue; }
    const hasArtifact = typeof artifacts[f] === "string";
    let body = hasArtifact ? artifacts[f] : null;
    if (!hasArtifact) {
      const fromRecord = renderReport(record, f, { status });
      body = fromRecord.ok ? fromRecord.body : null;
    }
    // Byte check against the stored record (#900 verifyArtifact) and against
    // the regeneration; field differences read both back.
    const vsRecord = body == null ? null : verifyArtifact(record, f, body, { status });
    const vsRegen = verifyArtifact(candidate, f, body ?? "", { status });
    out[f] = {
      matches: body != null && body === regenerated.body && snap.matches,
      artifact_supplied: hasArtifact,
      artifact_matches_record: vsRecord ? vsRecord.matches : false,
      artifact_hash: vsRegen.artifact_hash,
      regenerated_hash: regenerated.artifact_hash,
      first_difference: vsRegen.first_difference,
      differences: body == null ? [{ path: "", stored: "no artifact and the stored record does not render", regenerated: null }]
        : fieldDifferences(f, body, regenerated.body),
    };
  }
  return {
    ok: true,
    matches: snap.matches && Object.values(out).every((x) => x.matches),
    content_hash: {
      stored: record.content_hash,
      recomputed: stored.computed_hash,
      regenerated: candidate.content_hash,
      stored_intact: stored.matches,
      matches: stored.matches && candidate.content_hash === record.content_hash,
    },
    snapshot: { matches: snap.matches, differences: snap.differences, truncated: snap.truncated },
    formats: out,
  };
}

/** Field-by-field differences between two renderings of one format, identity block included. */
function fieldDifferences(format, a, b, limit = 100) {
  let pa, pb;
  try { pa = parseRendered(format, a); } catch { return [{ path: "", stored: "artifact cannot be read back", regenerated: null }]; }
  pb = parseRendered(format, b);
  const out = [];
  for (const k of [...new Set([...Object.keys(pa.report), ...Object.keys(pb.report)])].sort()) {
    if (cj(pa.report[k]) !== cj(pb.report[k])) out.push({ path: `report/${k}`, stored: pa.report[k] ?? null, regenerated: pb.report[k] ?? null });
  }
  const ma = new Map(pa.fields), mb = new Map(pb.fields);
  for (const p of [...new Set([...ma.keys(), ...mb.keys()])].sort()) {
    if (cj(ma.get(p)) !== cj(mb.get(p))) out.push({ path: p, stored: ma.has(p) ? ma.get(p) : null, regenerated: mb.has(p) ? mb.get(p) : null });
  }
  if (!out.length && a !== b) out.push({ path: "", stored: "bytes differ outside the field table", regenerated: null });
  return out.slice(0, limit);
}
function cj(v) { try { return canonicalJson(v ?? null); } catch { return String(v); } }
