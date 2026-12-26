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
//
//   loadIncident(id)        → the recorded facts of that incident at the record's time, or null
//   incidentBuilder         → worker/lib/incident-report.js (`build`)
//
// Supported report types: `asset` (research-export), `portfolio_exposure`
// (#120 RWA report) and `incident` (#232). Any other type answers `unsupported_kind`: there is no
// producer in the repository that rebuilds it from stored identifiers yet.
// ----------------------------------------------------------------------------

import { canonicalJson, contentHash, verifyStored, verifyRegeneration } from "./report-record.js";
import { FORMATS, renderReport, verifyArtifact, parseRendered } from "./report-render.js";

/** Schema of the typed snapshot an `asset` record stores: research-export's object, versioned. */
export const ASSET_SNAPSHOT_SCHEMA = "research-export/1";
export const SUPPORTED_TYPES = Object.freeze(["asset", "portfolio_exposure", "incident"]);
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
  for (const k of NEEDED[record.type] ?? ["snapshot_ids", "model_versions", "registry_version"]) {
    const v = inputs[k];
    if (v == null || (Array.isArray(v) && !v.length)) return fail("input_missing", { input: k, reason: "not stored on the record" });
  }
  if (record.type !== "incident" && typeof deps.loadSnapshot !== "function") return fail("input_missing", { input: "snapshot_ids", reason: "no snapshot store" });
  try {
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
