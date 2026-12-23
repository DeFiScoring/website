// Observed, available and restated histories from evidence receipts (#746, evidence G3).
// Contract: docs/data-contracts/history-selectors.md.
//
// #245's archive answers "what did the archive know at time T". A later
// download can still be reproducible while holding data the original decision
// could never have used. This module reads ONE set of recorded receipts three
// ways and keeps the three answers apart:
//
//   as_operated  what the service actually used: the selection manifest in
//                force at the cutoff, acquired and admitted by the cutoff
//   as_available what a named study observer could have used: requires
//                contemporaneous evidence of access, never backdated
//   restated     the same effective state, with permitted corrections
//                admitted by a later review cutoff
//
// It also counts economic inputs by their underlying claim (three delivery
// paths of one claim are one input), refuses to average a conversion rate with
// a market quote, and withholds only the claims a versioned contradiction rule
// names. Pure: no I/O, no clock, no network.
import { canonicalJson, contentHash } from "./canonical.js";

export const RECEIPT_FORMAT = "history-receipt/1";
/** replay() output. /2: `contradiction` holds one rule result per history. */
export const REPLAY_FORMAT = "history-replay/2";
export const HISTORIES = Object.freeze(["as_operated", "as_available", "restated"]);
export const UPSTREAM_STATES = Object.freeze(["evidenced", "unresolved", "contradicted"]);
export const DEPENDENCY_KINDS = Object.freeze(["transport", "collector", "venue", "issuer", "contract", "transform"]);
export const CONTRADICTION_RULE = Object.freeze({ id: "contradiction/1", relative_tolerance: 0.02 });
export const PERMITTED_CORRECTIONS = Object.freeze(["issuer_restatement", "collector_fix", "unit_fix"]);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;
const DEC = /^-?(0|[1-9]\d*)(\.\d+)?$/;

const t = (s) => (s == null ? null : Date.parse(s));
const le = (a, b) => a != null && b != null && t(a) <= t(b);

/* ---------- receipts ---------- */

/**
 * A receipt is one observation identity:
 * { id, subject, metric, unit, kind: "quote"|"conversion_rate"|"supply"|…, value (decimal string),
 *   effective_at, effective_ref|null ("unknown" allowed via null), known_by: { at, proof }|null,
 *   acquired_at|null, admitted_at|null, manifest, collector, digest, revision_of|null,
 *   correction|null, transform, rights_ref, path, claim_root, upstream: evidenced|unresolved|contradicted,
 *   access: [{ observer, at, proof, recorded_at }], identity: { mapped_at } }
 * A null time is an explicit unknown: it never satisfies a "by the cutoff" test.
 */
export function validateReceipt(r) {
  const p = [];
  const need = (c, m) => { if (!c) p.push(m); };
  need(r && typeof r.id === "string" && r.id, "id required");
  need(typeof r.subject === "string" && r.subject, "subject required");
  need(typeof r.metric === "string" && r.metric, "metric required");
  need(typeof r.unit === "string" && r.unit, "native unit required");
  need(typeof r.kind === "string" && r.kind, "kind required");
  need(typeof r.value === "string" && DEC.test(r.value), "value must be a decimal string");
  need(ISO.test(r.effective_at || ""), "effective_at must be an ISO time");
  for (const k of ["acquired_at", "admitted_at"]) need(r[k] == null || ISO.test(r[k]), `${k} must be an ISO time or null (unknown)`);
  need(r.known_by == null || (ISO.test(r.known_by.at || "") && typeof r.known_by.proof === "string" && r.known_by.proof), "known_by needs at and proof, or null (unknown)");
  for (const k of ["manifest", "collector", "digest", "transform", "rights_ref", "path", "claim_root"]) need(typeof r[k] === "string" && r[k], `${k} required`);
  need(UPSTREAM_STATES.includes(r.upstream), "upstream must be " + UPSTREAM_STATES.join("|"));
  need(r.revision_of == null || (typeof r.revision_of === "string" && PERMITTED_CORRECTIONS.includes(r.correction) || r.correction === "not_permitted"),
    "a revision names its correction reason");
  for (const a of r.access || []) need(a.observer && ISO.test(a.at || "") && a.proof && ISO.test(a.recorded_at || ""), "access needs observer, at, proof and recorded_at");
  return { ok: p.length === 0, problems: p };
}

/* ---------- adapter: worker observations and #245 archive entries ---------- */

/** Receipt fields an observation envelope or archive entry cannot supply; the adapter marks them unknown. */
export const OBSERVATION_UNKNOWN_FIELDS = Object.freeze(["known_by", "effective_ref", "manifest", "transform", "claim_root", "upstream", "access"]);

/**
 * Map one stored observation onto a history-receipt/1 receipt (#746, scope 1).
 *
 * Accepts either a worker lineage observation (a row of the 0020
 * `observations` table, or an observation of lineageChain(), with
 * `observation_id`, `metric_key`, `source_id`, `observed_at`, `ingested_at`;
 * `envelope_json` or `envelope` when present supplies the licence), or a #245
 * pit-archive entry (`kind: "observation"`, `dataset`, `source`, `storage_class`).
 *
 * Mapping: source → collector and path; effective_at (else observed_at) →
 * effective_at; ingested_at → admitted_at, and also acquired_at as an upper
 * bound (acquisition precedes ingestion, so "acquired by the cutoff" holds
 * whenever "ingested by the cutoff" does; `acquired_at_basis` says so);
 * raw_hash (else content_hash, else a hash of the entry) → digest; licence id
 * (or archive storage class) → rights_ref; supersedes_id → revision_of with
 * correction `not_permitted` unless its revision reason is a permitted one.
 *
 * What the envelope does not carry is explicit, never guessed: `known_by` is
 * null (no contemporaneous proof of availability), `access` is empty (so
 * as_available excludes it as `availability_unknown`), `upstream` is
 * `unresolved` (it never counts toward independence), each receipt is its own
 * claim (`claim_root: "unknown:<id>"`), and `manifest`/`transform` are
 * "unknown" unless the caller names them in `opts`. The names of the fields so
 * defaulted are listed in `unknown`. A status that carries no value keeps
 * `value: null`, which validateReceipt refuses: it is not a value receipt.
 */
export function receiptFromObservation(obs, opts = {}) {
  const archive = obs && obs.kind === "observation" && "dataset" in obs && "storage_class" in obs;
  const env = obs.envelope ?? (typeof obs.envelope_json === "string" ? JSON.parse(obs.envelope_json) : null);
  const source = archive ? obs.source : obs.source_id;
  const rawValue = archive ? obs.value : obs.value_text;
  const value = rawValue == null ? null : String(rawValue);
  const id = archive ? "pit:" + contentHash({ subject_id: obs.subject_id, dataset: obs.dataset, source, observed_at: obs.observed_at, ingested_at: obs.ingested_at })
    : obs.observation_id;
  const unknown = OBSERVATION_UNKNOWN_FIELDS.filter((k) => !(k in opts) || opts[k] == null);
  const licence = env?.licence_id ?? obs.licence_id ?? null;
  const rights_ref = archive ? `storage_class:${obs.storage_class}` : licence ? `licence:${licence}` : "unknown";
  if (rights_ref === "unknown") unknown.push("rights_ref");
  const revision_of = archive ? null : obs.supersedes_id ?? null;
  return {
    id, subject: obs.subject_id, metric: archive ? obs.dataset : obs.metric_key, unit: obs.unit ?? null, kind: opts.kind ?? "unknown",
    value, observation_status: obs.status,
    effective_at: obs.effective_at ?? obs.observed_at, effective_ref: opts.effective_ref ?? null,
    known_by: opts.known_by ?? null,
    acquired_at: obs.ingested_at ?? null, acquired_at_basis: "ingested_at_upper_bound", admitted_at: obs.ingested_at ?? null,
    manifest: opts.manifest ?? "unknown", collector: source, digest: obs.raw_hash ?? obs.content_hash ?? contentHash({ id, value, status: obs.status }),
    revision_of, correction: revision_of ? (PERMITTED_CORRECTIONS.includes(obs.revision_reason) ? obs.revision_reason : "not_permitted") : null,
    transform: opts.transform ?? "unknown", rights_ref, path: `source:${source}`, claim_root: opts.claim_root ?? `unknown:${id}`,
    upstream: opts.upstream ?? "unresolved", access: opts.access ?? [],
    unknown: [...new Set(unknown)].sort(),
  };
}

const deliveryKey = (r) => canonicalJson([r.digest, r.subject, r.metric, r.kind, r.unit ?? null, r.effective_at, r.value ?? null, r.revision_of ?? null]);

/**
 * Duplicate delivery of the same reading is one receipt: the first id for which
 * eligible(receipt) holds, else the first id. A history passes its own test, so
 * a delivery it could not have used never stands in for one it used.
 *
 * The digest alone is not the identity: it may be the hash of a raw payload
 * that carries many assets or metrics (`raw_hash`), and those are separate
 * readings.
 */
export function dedupeDeliveries(receipts, eligible = () => true) {
  const byKey = new Map(), duplicates = [];
  const order = receipts.map((r) => ({ r, late: eligible(r) ? 0 : 1 })).sort((a, b) => a.late - b.late || cmp(a.r.id, b.r.id));
  for (const { r } of order) {
    const key = deliveryKey(r);
    if (byKey.has(key)) duplicates.push({ id: r.id, duplicate_of: byKey.get(key).id });
    else byKey.set(key, r);
  }
  return { kept: [...byKey.values()], duplicates };
}

/* ---------- what each history could know ---------- */

// Whether a receipt was known by a history's own cutoff. Used for duplicates
// and for the contradiction rule, so neither can use later evidence.
const knownAsOperated = (cutoff) => (r) => le(r.acquired_at, cutoff) && le(r.admitted_at, cutoff);
const knownAsAvailable = (cutoff, observer) => (r) => !(r.identity?.mapped_at && !le(r.identity.mapped_at, cutoff))
  && (r.access || []).some((a) => a.observer === observer && le(a.at, cutoff) && le(a.recorded_at, cutoff));
const knownAtReview = (cutoff) => (r) => le(r.admitted_at, cutoff);

/* ---------- the three selectors ---------- */

/**
 * As operated at `cutoff`: receipts selected by the service manifest in force,
 * acquired and admitted by the cutoff, effective by the cutoff. For each
 * (subject, metric) the latest effective state wins; a later state never
 * replaces an earlier one retroactively (it is simply not yet effective).
 */
export function asOperated(receipts, { cutoff, serviceManifests }) {
  const manifest = manifestAt(serviceManifests, cutoff);
  const excluded = [];
  const known = knownAsOperated(cutoff);
  const usable = dedupeDeliveries(receipts, (r) => known(r) && !!manifest?.selects.includes(r.manifest)).kept.filter((r) => {
    if (r.revision_of) return false;                                   // corrections are restatements, not operations
    if (!manifest || !manifest.selects.includes(r.manifest)) { excluded.push({ id: r.id, reason: "not_in_service_manifest" }); return false; }
    if (!le(r.effective_at, cutoff)) return false;
    if (!le(r.acquired_at, cutoff)) { excluded.push({ id: r.id, reason: r.acquired_at == null ? "acquisition_unknown" : "acquired_after_cutoff" }); return false; }
    if (!le(r.admitted_at, cutoff)) { excluded.push({ id: r.id, reason: r.admitted_at == null ? "admission_unknown" : "admitted_after_cutoff" }); return false; }
    return true;
  });
  return label("as_operated", { cutoff, manifest: manifest ? manifest.id : null }, latestStates(usable), excluded);
}

/**
 * As available to `observer` at `cutoff`: the observer must have evidence of
 * access at or before the cutoff, and that evidence must itself have been
 * recorded by the cutoff. Availability or an identity mapping first learned
 * later cannot be backdated.
 */
export function asAvailable(receipts, { cutoff, observer }) {
  const excluded = [];
  const usable = dedupeDeliveries(receipts, knownAsAvailable(cutoff, observer)).kept.filter((r) => {
    if (r.revision_of) return false;
    if (!le(r.effective_at, cutoff)) return false;
    if (r.identity && r.identity.mapped_at && !le(r.identity.mapped_at, cutoff)) { excluded.push({ id: r.id, reason: "identity_mapped_after_cutoff" }); return false; }
    const ok = (r.access || []).filter((a) => a.observer === observer && le(a.at, cutoff));
    if (!ok.length) { excluded.push({ id: r.id, reason: "availability_unknown" }); return false; }
    if (!ok.some((a) => le(a.recorded_at, cutoff))) { excluded.push({ id: r.id, reason: "availability_backdated" }); return false; }
    return true;
  });
  return label("as_available", { cutoff, observer }, latestStates(usable), excluded);
}

/**
 * Restated: take the state that was effective at `decisionCutoff`, then apply
 * permitted corrections to THAT effective state admitted by `reviewCutoff`.
 * A different, later effective state is never a correction of it.
 */
export function restated(receipts, { decisionCutoff, reviewCutoff }) {
  const kept = dedupeDeliveries(receipts, knownAtReview(reviewCutoff)).kept;
  const originals = kept.filter((r) => !r.revision_of && le(r.effective_at, decisionCutoff) && le(r.admitted_at, reviewCutoff));
  const states = latestStates(originals);
  const excluded = [];
  const out = states.map((s) => {
    let cur = s, applied = [];
    for (;;) {
      const next = kept.filter((r) => r.revision_of === cur.id).sort((a, b) => t(a.admitted_at) - t(b.admitted_at) || cmp(a.id, b.id));
      const permitted = next.filter((r) => PERMITTED_CORRECTIONS.includes(r.correction) && r.effective_at === cur.effective_at && le(r.admitted_at, reviewCutoff));
      for (const r of next) if (!permitted.includes(r)) excluded.push({ id: r.id, reason: !PERMITTED_CORRECTIONS.includes(r.correction) ? "correction_not_permitted" : r.effective_at !== cur.effective_at ? "different_effective_state" : "admitted_after_review_cutoff" });
      if (!permitted.length) break;
      cur = permitted[permitted.length - 1];
      applied.push(cur.id);
    }
    return { ...cur, restates: applied.length ? s.id : null, corrections: applied };
  });
  return label("restated", { decision_cutoff: decisionCutoff, review_cutoff: reviewCutoff }, out, excluded);
}

function latestStates(rs) {
  const best = new Map();
  for (const r of rs) {
    const k = `${r.subject}|${r.metric}|${r.kind}`;
    const cur = best.get(k);
    if (!cur || t(r.effective_at) > t(cur.effective_at) || (r.effective_at === cur.effective_at && cmp(r.id, cur.id) < 0)) best.set(k, r);
  }
  return [...best.values()].sort((a, b) => cmp(`${a.subject}|${a.metric}|${a.kind}`, `${b.subject}|${b.metric}|${b.kind}`));
}

function label(history, at, rows, excluded) {
  const body = {
    history, at,
    rows: rows.map((r) => ({ id: r.id, subject: r.subject, metric: r.metric, kind: r.kind, unit: r.unit, value: r.value,
      effective_at: r.effective_at, effective_ref: r.effective_ref ?? null, restates: r.restates ?? null, corrections: r.corrections ?? [] })),
    excluded: excluded.sort((a, b) => cmp(`${a.id}|${a.reason}`, `${b.id}|${b.reason}`)),
  };
  return { ...body, manifest_hash: contentHash(body) };
}

function manifestAt(manifests, cutoff) {
  const live = (manifests || []).filter((m) => le(m.from, cutoff) && (m.until == null || t(cutoff) < t(m.until)));
  return live.sort((a, b) => t(b.from) - t(a.from))[0] || null;
}

/* ---------- independence and combination ---------- */

/**
 * Economic inputs: receipts grouped by underlying claim. Three delivery paths
 * of one claim are one input. Only inputs whose upstream is evidenced count
 * toward an independence requirement.
 */
export function economicInputs(receipts) {
  const groups = new Map();
  for (const r of dedupeDeliveries(receipts).kept) {
    if (!groups.has(r.claim_root)) groups.set(r.claim_root, []);
    groups.get(r.claim_root).push(r);
  }
  const inputs = [...groups.entries()].sort((a, b) => cmp(a[0], b[0])).map(([root, rs]) => ({
    claim_root: root, paths: [...new Set(rs.map((r) => r.path))].sort(), receipts: rs.map((r) => r.id).sort(),
    upstream: rs.some((r) => r.upstream === "contradicted") ? "contradicted" : rs.every((r) => r.upstream === "evidenced") ? "evidenced" : "unresolved",
  }));
  return { inputs, count: inputs.length, independent: inputs.filter((i) => i.upstream === "evidenced").length };
}

/** True only when `required` distinct evidenced claims back the value. */
export function meetsIndependence(receipts, required) {
  const e = economicInputs(receipts);
  return { ok: e.independent >= required, independent: e.independent, unresolved: e.inputs.filter((i) => i.upstream !== "evidenced").length, required };
}

/** Combine values of one kind only. A conversion rate and a market quote are never averaged. */
export function combine(receipts) {
  const kinds = [...new Set(receipts.map((r) => r.kind))].sort();
  if (kinds.length !== 1) return { ok: false, reason: "mixed_kinds", kinds };
  const units = [...new Set(receipts.map((r) => r.unit))];
  if (units.length !== 1) return { ok: false, reason: "mixed_units", units };
  const roots = economicInputs(receipts).inputs;
  // One value per economic input (its first receipt), then the median: duplicates do not vote twice.
  const vals = roots.map((i) => Number(receipts.find((r) => r.id === i.receipts[0]).value)).sort((a, b) => a - b);
  const mid = vals.length % 2 ? vals[(vals.length - 1) / 2] : (vals[vals.length / 2 - 1] + vals[vals.length / 2]) / 2;
  return { ok: true, kind: kinds[0], unit: units[0], inputs: roots.length, median: String(mid) };
}

/* ---------- versioned contradiction rule ---------- */

/**
 * Withhold only the claims the rule names. Two independent evidenced inputs for
 * the same subject, metric and effective state that differ by more than the
 * tolerance, or inputs for one effective time that cite different block
 * references, withhold that (subject, metric) only. Both inputs are kept.
 */
export function applyContradictionRule(receipts, rule = CONTRADICTION_RULE) {
  const { kept, duplicates } = dedupeDeliveries(receipts);
  const groups = new Map();
  for (const r of kept.filter((x) => !x.revision_of)) {
    const k = `${r.subject}|${r.metric}|${r.kind}|${r.effective_at}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const withheld = [], passed = [];
  for (const [k, rs] of [...groups.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    const refs = [...new Set(rs.map((r) => r.effective_ref).filter((x) => x != null))];
    const byRoot = economicInputs(rs).inputs.filter((i) => i.upstream === "evidenced").map((i) => rs.find((r) => r.id === i.receipts[0]));
    const vals = byRoot.map((r) => Number(r.value));
    const spread = vals.length > 1 ? (Math.max(...vals) - Math.min(...vals)) / Math.max(Math.abs(Math.min(...vals)), 1e-12) : 0;
    const why = refs.length > 1 ? "mixed_block_reference" : spread > rule.relative_tolerance ? "material_contradiction" : null;
    if (why) withheld.push({ claim: k, reason: why, rule: rule.id, inputs: rs.map((r) => ({ id: r.id, value: r.value, effective_ref: r.effective_ref ?? null, claim_root: r.claim_root })).sort((a, b) => cmp(a.id, b.id)) });
    else passed.push(k);
  }
  const body = { rule: rule.id, tolerance: rule.relative_tolerance, withheld, passed };
  return { ...body, duplicates, manifest_hash: contentHash(body) };
}

/** Remove only the claims the rule withholds from a history; everything else is untouched. */
export function withhold(history, rule) {
  const names = new Map(rule.withheld.map((w) => [w.claim, w]));
  const key = (r) => `${r.subject}|${r.metric}|${r.kind}|${r.effective_at}`;
  const rows = history.rows.filter((r) => !names.has(key(r)));
  const withheld = history.rows.filter((r) => names.has(key(r))).map((r) => ({ id: r.id, claim: key(r), reason: names.get(key(r)).reason, rule: rule.rule }));
  const body = { history: history.history, at: history.at, rows, excluded: history.excluded, withheld };
  return { ...body, manifest_hash: contentHash(body) };
}

/* ---------- dependencies as timed events ---------- */

/** State of each dependency edge at time `at`: the latest event at or before it; none → unresolved. */
export function dependenciesAt(edges, at) {
  return edges.map((e) => {
    if (!DEPENDENCY_KINDS.includes(e.kind)) throw new TypeError(`unknown dependency kind ${e.kind}`);
    const ev = (e.events || []).filter((x) => le(x.at, at)).sort((a, b) => t(a.at) - t(b.at));
    return { id: e.id, kind: e.kind, from: e.from, to: e.to, state: ev.length ? ev[ev.length - 1].state : "unresolved" };
  }).sort((a, b) => cmp(a.id, b.id));
}

/* ---------- replay and denominators ---------- */

/**
 * Replay all three histories over one fixture and report the denominators.
 * The contradiction rule runs once per history, over the receipts that history
 * could know by its own cutoff: evidence that arrives later must not withhold
 * an earlier decision's input. The denominators count
 * unknown availability, unresolved dependencies and decision reversals.
 * decision(row) → string; a reversal is a restated decision that differs from
 * the as-operated decision for the same subject and metric.
 */
export function replay(fixture, decision) {
  const { receipts, service_manifests, cutoffs, observer, dependencies = [] } = fixture;
  const rules = {
    as_operated: applyContradictionRule(receipts.filter(knownAsOperated(cutoffs.decision))),
    as_available: applyContradictionRule(receipts.filter(knownAsAvailable(cutoffs.decision, observer))),
    restated: applyContradictionRule(receipts.filter(knownAtReview(cutoffs.review))),
  };
  const op = withhold(asOperated(receipts, { cutoff: cutoffs.decision, serviceManifests: service_manifests }), rules.as_operated);
  const av = withhold(asAvailable(receipts, { cutoff: cutoffs.decision, observer }), rules.as_available);
  const rs = withhold(restated(receipts, { decisionCutoff: cutoffs.decision, reviewCutoff: cutoffs.review }), rules.restated);
  const key = (r) => `${r.subject}|${r.metric}|${r.kind}`;
  const opDec = new Map(op.rows.map((r) => [key(r), decision(r)]));
  const reversals = rs.rows.filter((r) => opDec.has(key(r)) && opDec.get(key(r)) !== decision(r))
    .map((r) => ({ claim: key(r), as_operated: opDec.get(key(r)), restated: decision(r) }));
  const deps = dependenciesAt(dependencies, cutoffs.decision);
  const denominators = {
    receipts: dedupeDeliveries(receipts).kept.length,
    duplicate_deliveries: dedupeDeliveries(receipts).duplicates.length,
    availability_unknown: av.excluded.filter((x) => x.reason === "availability_unknown" || x.reason === "availability_backdated").length,
    identity_learned_later: av.excluded.filter((x) => x.reason === "identity_mapped_after_cutoff").length,
    unresolved_dependencies: deps.filter((d) => d.state === "unresolved").length,
    contradicted_dependencies: deps.filter((d) => d.state === "contradicted").length,
    decision_reversals: reversals.length,
  };
  // Distinct claims withheld in any history, and the count for each.
  denominators.withheld_claims = new Set(HISTORIES.flatMap((h) => rules[h].withheld.map((w) => w.claim))).size;
  denominators.withheld_by_history = Object.fromEntries(HISTORIES.map((h) => [h, rules[h].withheld.length]));
  const body = { format: RECEIPT_FORMAT, replay_format: REPLAY_FORMAT, histories: { as_operated: op, as_available: av, restated: rs }, contradiction: rules, dependencies: deps, reversals, denominators };
  return { ...body, replay_hash: contentHash(body) };
}

function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
export { canonicalJson };
