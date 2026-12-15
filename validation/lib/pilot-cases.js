// Pilot-shaped validation cases (#580). Pure; reads only what it is given.
//
// A pilot fixture is a versioned file of cases, each with its source, as-of
// time and per-feature applicability (with a reason when not applicable),
// plus the observations the cases read. Observations go through the #245
// point-in-time archive (validation/lib/pit-archive.js), so the archive's
// guards apply unchanged: nothing ingested after the knowledge time is read,
// redeliveries collapse, restatements are new versions, and a value older
// than its budget is stale.
//
// A required input that cannot be read is `unknown` with the input named. An
// unknown case contributes to no metric and is counted; it is never a zero.
// Every run carries the fixture's label (synthetic or recorded) and a report
// for a synthetic fixture never describes production performance.
//
// The external pilot spreadsheet (the 189-record register and the pilot case
// list) is not in the repository; this module is the shape it will be read
// through once the owner exports it (#580 slice B).

import { admit, buildArchive, valueAt, SUBJECT_ID_RE } from "./pit-archive.js";
import { percentile } from "./ops-metrics.js";

export const PILOT_FORMAT = "pilot-cases/1";
export const LABELS = Object.freeze(["synthetic", "recorded"]);

/**
 * Features exercised by the cases. `series` inputs are read from the archive
 * at the decision time; `attributes` are static case facts. All are required.
 */
export const FEATURES = Object.freeze({
  peg_deviation: { series: ["price"], attributes: ["peg_reference"] },
  redemption_liquidity: { series: ["liquid_reserve", "redemption_queue"], attributes: [] },
  issuer_concentration: { series: ["supply"], attributes: ["issuer"] },
  protocol_tvl: { series: ["tvl"], attributes: [] },
});

const PERSONAL = /wallet|address|email|account|user|ip_addr|phone|name_of_person/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const keysDeep = (o) => (o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => [k, ...keysDeep(v)]) : []);
const r9 = (x) => Math.round(x * 1e9) / 1e9;

/** Structural problems with a fixture; an empty list means it can be run. */
export function fixtureProblems(doc) {
  const p = [];
  if (doc?.format !== PILOT_FORMAT) p.push("format");
  if (!LABELS.includes(doc?.label)) p.push("label");
  if (!doc?.source) p.push("source");
  if (!ISO_RE.test(doc?.as_of || "")) p.push("as_of");
  if (!Array.isArray(doc?.cases)) return [...p, "cases"];
  if (doc.count !== doc.cases.length) p.push(`count: stated ${doc.count}, file has ${doc.cases.length}`);
  const ids = new Set();
  for (const c of doc.cases) {
    if (!c.case_id || ids.has(c.case_id)) p.push(`case_id: ${c.case_id}`);
    ids.add(c.case_id);
    if (!SUBJECT_ID_RE.test(c.subject_id || "")) p.push(`${c.case_id}: subject_id`);
    for (const f of Object.keys(FEATURES)) {
      const a = c.applicability?.[f];
      if (!a || typeof a.applicable !== "boolean") p.push(`${c.case_id}: applicability.${f}`);
      else if (!a.applicable && !(a.reason || "").trim()) p.push(`${c.case_id}: ${f} not applicable without a reason`);
    }
    for (const [name, ref] of Object.entries(c.inputs || {})) if (!ref.dataset || !ref.source) p.push(`${c.case_id}: input ${name} without dataset and source`);
  }
  const personal = keysDeep(doc).filter((k) => PERSONAL.test(k));
  if (personal.length) p.push(`personal-data fields: ${[...new Set(personal)].join(",")}`);
  return p;
}

export function caseArchive(doc) {
  return buildArchive((doc.observations || []).map((o) => admit(o)));
}

/**
 * Resolve one case's inputs for a feature at decision time D, as known at
 * knowledge time T (default D). Returns ok with values, unknown with every
 * missing input named, or not_applicable with the fixture's reason.
 */
export function resolveInputs(archive, c, feature, D, { knowledge_time = D, max_age_ms = Infinity, onRead = null } = {}) {
  const spec = FEATURES[feature];
  if (!spec) throw new Error(`unknown feature ${feature}`);
  const a = c.applicability[feature];
  if (!a.applicable) return { case_id: c.case_id, state: "not_applicable", reason: a.reason };
  const values = {};
  const missing = [];
  for (const name of spec.attributes) {
    const v = c.attributes?.[name];
    if (v === undefined || v === null || v === "") missing.push({ input: name, reason: "attribute_absent" });
    else values[name] = v;
  }
  for (const name of spec.series) {
    const ref = c.inputs?.[name];
    if (!ref) { missing.push({ input: name, reason: "no_input_mapping" }); continue; }
    const r = valueAt(archive, { subject_id: c.subject_id, dataset: ref.dataset, source: ref.source }, D, { knowledge_time, max_age_ms, onRead });
    if (r.status === "observed" || r.status === "observed_zero") values[name] = r.value;
    else missing.push({ input: name, reason: r.reason || r.status, status: r.status });
  }
  return missing.length ? { case_id: c.case_id, state: "unknown", missing } : { case_id: c.case_id, state: "ok", values };
}

/** Collapse duplicate on-chain log deliveries: key (chain, tx_hash, log_index). */
export function dedupeLogs(logs) {
  const by = new Map();
  for (const l of logs) {
    // EVM hashes are hex: case is not identity. delivered_at is delivery metadata, not content.
    const norm = { ...l, tx_hash: String(l.tx_hash).toLowerCase() };
    const k = `${norm.chain}|${norm.tx_hash}|${norm.log_index}`;
    const body = JSON.stringify(Object.fromEntries(Object.entries(norm).filter(([key]) => key !== "delivered_at").sort(([x], [y]) => (x < y ? -1 : 1))));
    if (!by.has(k)) by.set(k, new Set());
    by.get(k).add(body);
  }
  const unique = [], conflicting = [];
  for (const [k, bodies] of [...by].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    if (bodies.size === 1) unique.push(JSON.parse([...bodies][0]));
    else conflicting.push({ key: k, versions: [...bodies].sort().map((b) => JSON.parse(b)) });
  }
  return { unique, conflicting, delivered: logs.length };
}

/** Queued redemptions are not available liquidity: available = max(0, reserve - queued). */
export function redemptionAvailable({ liquid_reserve, redemption_queue }) {
  return { available: Math.max(0, liquid_reserve - redemption_queue), queue_exceeds_reserve: redemption_queue > liquid_reserve };
}

/**
 * Issuer grouping: assets of one issuer form one group, not independent
 * exposures. Shares are of the known supply; an asset whose issuer or supply
 * is unknown is excluded and counted.
 */
export function issuerGroups(resolved) {
  const ok = resolved.filter((r) => r.state === "ok");
  const total = ok.reduce((s, r) => s + r.values.supply, 0);
  const groups = new Map();
  for (const r of ok) {
    const g = groups.get(r.values.issuer) || { issuer: r.values.issuer, cases: [], supply: 0 };
    g.cases.push(r.case_id); g.supply += r.values.supply;
    groups.set(r.values.issuer, g);
  }
  const list = [...groups.values()].sort((a, b) => b.supply - a.supply || (a.issuer < b.issuer ? -1 : 1))
    .map((g) => ({ ...g, cases: g.cases.sort(), share: total > 0 ? r9(g.supply / total) : null }));
  return { groups: list, independent_groups: list.length, assets: ok.length };
}

const VALUE = {
  peg_deviation: (v) => r9(Math.abs(v.price / v.peg_reference - 1)),
  redemption_liquidity: (v) => redemptionAvailable(v).available,
  protocol_tvl: (v) => v.tvl,
};

/**
 * Run one feature over every case at decision time D. The metric is computed
 * from `ok` cases only; unknown and not-applicable cases are listed and counted.
 */
export function runFeature(doc, feature, D, opts = {}) {
  const problems = fixtureProblems(doc);
  if (problems.length) throw new Error(`fixture not runnable: ${problems.join("; ")}`);
  const archive = opts.archive || caseArchive(doc);
  const resolved = doc.cases.map((c) => resolveInputs(archive, c, feature, D, opts));
  const unknown = resolved.filter((r) => r.state === "unknown");
  const na = resolved.filter((r) => r.state === "not_applicable");
  const base = { feature, label: doc.label, fixture_source: doc.source, decision_time: D, knowledge_time: opts.knowledge_time || D, unknown, unknown_count: unknown.length, not_applicable_count: na.length };
  if (feature === "issuer_concentration") return { ...base, metric: issuerGroups(resolved), resolved };
  const values = resolved.filter((r) => r.state === "ok").map((r) => ({ case_id: r.case_id, value: VALUE[feature](r.values) }));
  const xs = values.map((v) => v.value).sort((a, b) => a - b);
  return { ...base, resolved, values, metric: { n: xs.length, sum: r9(xs.reduce((s, x) => s + x, 0)), median: percentile(xs, 50), max: xs.length ? xs[xs.length - 1] : null } };
}

/** One-line report; every line names its label. */
export function reportLine(run) {
  const m = run.metric;
  const fig = run.feature === "issuer_concentration" ? `independent issuer groups ${m.independent_groups} over ${m.assets} assets` : `n ${m.n}, median ${m.median}`;
  return `[${run.label}] ${run.feature} at ${run.decision_time}: ${fig}; unknown ${run.unknown_count} (${run.unknown.map((u) => `${u.case_id}:${u.missing.map((x) => x.input).join("+")}`).join(", ") || "none"}); not applicable ${run.not_applicable_count}`;
}

/** Problems with report text: a synthetic run may not read as measured production performance. */
export function labelProblems(text, label) {
  const p = [];
  if (!text.includes(`[${label}]`)) p.push("label_missing");
  if (label === "synthetic" && /production performance|in production|live accuracy|real-world accuracy/i.test(text)) p.push("synthetic_described_as_production");
  return p;
}
