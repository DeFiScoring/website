// Pilot validation cases (#580). Runs the applicable class evaluators on each
// pilot case and reports one labelled line per case.
//
// Rules:
//   - a case states its source, as-of time, applicability (a class model, or
//     not applicable with a reason) and its required inputs;
//   - a required input that is not available is `unknown`. Such a case is not
//     evaluated, is counted in `unknown`, names the missing inputs, and
//     contributes to no metric. Nothing is imputed and nothing becomes zero;
//   - every line carries `data_label`: `synthetic` or `recorded`. A case
//     without one is refused. Synthetic lines describe the code on invented
//     fixtures, never production performance.
//
// Evaluators are passed in (`{ [class]: (input, as_of) => output }`), so this
// file imports no Worker code. The as-of guard is the walk-forward view
// (scripts/validation/as-of-view.mjs). No thresholds, no network.
import { contentHash, canonicalJson } from "./canonical.js";
import { createView } from "../../scripts/validation/as-of-view.mjs";

export const PILOT_FORMAT = "pilot-report/1";
export const DATA_LABELS = Object.freeze(["synthetic", "recorded"]);
export const TOPICS = Object.freeze([
  "future_data_exclusion", "restatement_replay", "duplicate_logs", "stale_price", "issuer_grouping", "redemption_queue", "missing_input", "not_applicable",
]);
export const NOTES = Object.freeze([
  "Lines labelled synthetic run the code on invented fixtures. They show how the code behaves and are not production performance.",
  "A case with an unknown required input is not evaluated: it is counted under unknown, with the input named, and enters no metric.",
  "No threshold is set here; checks compare against values stated in each case.",
]);

const ms = (t) => Date.parse(t);
const isIso = (t) => typeof t === "string" && !Number.isNaN(ms(t)) && /T.*(Z|[+-]\d\d:\d\d)$/.test(t);

/** Problems with one case definition. Stable codes `<id>:<code>`. */
export function checkCase(c) {
  const p = [];
  const id = c?.id || "(no id)";
  if (!c?.id) p.push(`${id}:no_id`);
  if (!TOPICS.includes(c?.topic)) p.push(`${id}:unknown_topic`);
  if (!c?.source) p.push(`${id}:no_source`);
  if (!isIso(c?.as_of)) p.push(`${id}:as_of_not_iso`);
  if (!DATA_LABELS.includes(c?.data_label)) p.push(`${id}:no_data_label`);
  const a = c?.applicability;
  if (!a || !["applicable", "not_applicable"].includes(a.status)) p.push(`${id}:no_applicability`);
  else if (a.status === "applicable" && !a.class) p.push(`${id}:applicable_without_class`);
  else if (a.status === "not_applicable" && !a.reason) p.push(`${id}:not_applicable_without_reason`);
  if (!Array.isArray(c?.required_inputs) || !c.required_inputs.length) p.push(`${id}:no_required_inputs`);
  for (const r of c?.required_inputs || []) {
    if (!r.name) p.push(`${id}:input_without_name`);
    if (r.status === "available" && !r.source) p.push(`${id}:${r.name}:available_without_source`);
    if (r.status === "unknown" && (!r.reason || "value" in r)) p.push(`${id}:${r.name}:unknown_needs_reason_and_no_value`);
    if (!["available", "unknown"].includes(r.status)) p.push(`${id}:${r.name}:bad_status`);
  }
  return p;
}

/** Required inputs recorded as unknown. */
export const unknownInputs = (c) => (c.required_inputs || []).filter((r) => r.status === "unknown").map((r) => r.name);

// ── helpers each topic uses ─────────────────────────────────────────────────────

/** Venue prices for one subject as known at `as_of`, read through the as-of view (latest restatement known then). */
export function pricesAsOf(records, { subject_id, dataset = "price", venues }, as_of) {
  const view = createView(records, as_of);
  return venues.flatMap((venue) => view.series(subject_id, dataset, { source: venue })
    .map((e) => ({ t: e.observed_at, venue, price: e.value, quote: e.unit })));
}

/** On-chain logs: the same (chain, tx_hash, log_index) delivered twice is one observation. */
export function dedupeLogs(logs) {
  const seen = new Map();
  for (const l of logs) {
    const k = `${l.chain}|${String(l.tx_hash).toLowerCase()}|${l.log_index}`;
    if (!seen.has(k)) seen.set(k, l);
  }
  const events = [...seen.values()].sort((a, b) => ms(a.block_time) - ms(b.block_time) || a.log_index - b.log_index);
  return { events, duplicates: logs.length - events.length };
}

/** Subjects grouped by issuer entity. A subject with no issuer is listed apart, never its own group. */
export function groupByIssuer(subjects) {
  const groups = new Map(), unassigned = [];
  for (const s of subjects) {
    const issuer = s.issuer || null;
    if (!issuer) { unassigned.push(s.subject_id); continue; }
    if (!groups.has(issuer)) groups.set(issuer, []);
    groups.get(issuer).push(s.subject_id);
  }
  const list = [...groups.entries()].map(([issuer, members]) => ({ issuer, members: members.sort() })).sort((a, b) => (a.issuer < b.issuer ? -1 : 1));
  return { groups: list, independent_issuers: list.length, subjects: subjects.length, unassigned };
}

/**
 * Redemption capacity at `as_of`: the liquid amount in the fact, less every
 * request queued at or before `as_of` and not settled by then. A request made
 * after `as_of` is invisible. A missing liquid amount is unknown, not zero.
 */
export function redemptionCapacity(queue, as_of) {
  if (!queue || typeof queue.liquid !== "number" || !queue.as_of || ms(queue.as_of) > ms(as_of)) return { state: "unknown", reason: "liquid_amount_unknown" };
  let queued = 0, pending = 0, after = 0;
  for (const r of queue.requests || []) {
    if (ms(r.requested_at) > ms(as_of)) { after++; continue; }
    if (r.settled_at && ms(r.settled_at) <= ms(as_of)) continue;
    queued += r.amount; pending++;
  }
  return { state: "assessed", liquid: queue.liquid, queued, available: queue.liquid - queued, pending_requests: pending, requests_after_as_of_ignored: after, unit: queue.unit };
}

const summary = (o) => ({ subject_state: o.subject_state, reason: o.reason ?? null, confidence: o.confidence_level ?? null,
  dimensions: (o.dimensions || []).map((d) => [d.key, d.state, d.severity ?? null]) });
const same = (a, b) => canonicalJson(a) === canonicalJson(b);

// ── topic checks: (case, evaluate) → { ok, detail, output } ─────────────────────

export const CHECKS = {
  future_data_exclusion(c, ev) {
    const base = ev(c.input.dossier);
    const withFuture = ev({ ...c.input.dossier, prices: [...c.input.dossier.prices, ...c.input.future_prices] });
    return { ok: same(summary(base), summary(withFuture)), output: summary(base), detail: { future_records: c.input.future_prices.length } };
  },
  restatement_replay(c, ev) {
    const { records, restatements, series, dossier } = c.input;
    const before = ev({ ...dossier, prices: pricesAsOf(records, series, c.as_of) });
    const replay = ev({ ...dossier, prices: pricesAsOf([...records, ...restatements], series, c.as_of) });
    const later = pricesAsOf([...records, ...restatements], series, c.input.replay_at);
    const seenLater = restatements.every((r) => later.some((p) => p.venue === r.source && p.t === r.observed_at && p.price === r.value));
    return { ok: same(summary(before), summary(replay)) && seenLater, output: summary(before), detail: { restatements: restatements.length, visible_at_replay_time: seenLater } };
  },
  duplicate_logs(c, ev) {
    const d = dedupeLogs(c.input.logs);
    const toFreeze = (events) => ({ ...c.input.dossier.freeze, events: events.map((l) => ({ t: l.block_time, kind: l.event })) });
    const out = ev({ ...c.input.dossier, freeze: toFreeze(d.events) });
    // Redelivering every log again must not change the result.
    const again = ev({ ...c.input.dossier, freeze: toFreeze(dedupeLogs([...c.input.logs, ...c.input.logs]).events) });
    const raw = ev({ ...c.input.dossier, freeze: toFreeze(c.input.logs) });
    const e = c.check.expected;
    return { ok: d.events.length === e.unique_logs && d.duplicates === e.duplicates && same(summary(out), summary(again)) && same(out.features?.freeze, again.features?.freeze),
      output: summary(out),
      detail: { unique_logs: d.events.length, duplicates: d.duplicates, evaluator_events_in_window_if_not_deduped: raw.features?.freeze?.events_in_window ?? null } };
  },
  stale_price(c, ev) {
    const out = ev(c.input.dossier);
    const dim = (out.dimensions || []).find((x) => x.key === c.check.expected.dimension);
    const ok = !!dim && dim.state === "stale" && dim.severity === undefined && out.features?.peg?.as_of === c.check.expected.last_observed_at;
    return { ok, output: summary(out), detail: { state: dim?.state ?? null, last_observed_at: out.features?.peg?.as_of ?? null } };
  },
  issuer_grouping(c, ev) {
    const outs = c.input.dossiers.map((d) => ({ subject_id: d.subject_id, issuer: d.entities?.issuer || null, out: ev(d) }));
    const g = groupByIssuer(outs);
    const e = c.check.expected;
    const ok = g.independent_issuers === e.independent_issuers && g.subjects === e.subjects && same(g.groups.map((x) => x.members), e.groups);
    return { ok, output: { subjects: outs.map((o) => [o.subject_id, o.out.subject_state]) }, detail: g };
  },
  redemption_queue(c, ev) {
    const out = ev(c.input.dossier);
    const cap = redemptionCapacity(c.input.dossier.redemption?.queue, c.as_of);
    const e = c.check.expected;
    const ok = cap.state === "assessed" && cap.queued === e.queued && cap.available === e.available && cap.requests_after_as_of_ignored === e.requests_after_as_of_ignored;
    return { ok, output: summary(out), detail: cap };
  },
};

/**
 * Run every case. Returns a pilot-report/1 document:
 *   lines: one per case, each with data_label and status
 *     (evaluated | unknown | not_applicable);
 *   counts: cases by status and by label;
 *   metrics: over evaluated lines only;
 *   unknown: count and the inputs named.
 * Refuses (throws) when any case definition has a problem.
 */
export function runPilot(cases, { evaluators }) {
  const problems = cases.flatMap(checkCase);
  const ids = cases.map((c) => c.id);
  if (new Set(ids).size !== ids.length) problems.push("duplicate_case_id");
  if (problems.length) throw Object.assign(new Error("invalid pilot cases: " + problems.join("; ")), { code: "invalid_pilot_cases", problems });

  const lines = [];
  for (const c of [...cases].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const base = { case_id: c.id, topic: c.topic, data_label: c.data_label, source: c.source, as_of: c.as_of };
    if (c.applicability.status === "not_applicable") {
      lines.push({ ...base, status: "not_applicable", reason: c.applicability.reason, unknown_inputs: unknownInputs(c) });
      continue;
    }
    const missing = unknownInputs(c);
    if (missing.length) { lines.push({ ...base, status: "unknown", class: c.applicability.class, unknown_inputs: missing }); continue; }
    const fn = evaluators[c.applicability.class];
    if (!fn) throw Object.assign(new Error(`no evaluator for class ${c.applicability.class}`), { code: "no_evaluator" });
    const ev = (input) => fn(input, c.as_of);
    const r = CHECKS[c.topic](c, ev);
    lines.push({ ...base, status: "evaluated", class: c.applicability.class, check: { topic: c.topic, ok: r.ok, detail: r.detail }, output: r.output });
  }

  const evaluated = lines.filter((l) => l.status === "evaluated");
  const tally = (list, key) => list.reduce((m, x) => { const k = key(x); m[k] = (m[k] || 0) + 1; return m; }, {});
  const unknownLines = lines.filter((l) => l.status === "unknown");
  const body = {
    format: PILOT_FORMAT,
    counts: { cases: lines.length, ...{ evaluated: 0, unknown: 0, not_applicable: 0 }, ...tally(lines, (l) => l.status),
      by_label: { synthetic: 0, recorded: 0, ...tally(lines, (l) => l.data_label) } },
    metrics: {
      basis: "evaluated lines only; unknown and not-applicable lines excluded",
      records: evaluated.length,
      checks: { passed: evaluated.filter((l) => l.check.ok).length, failed: evaluated.filter((l) => !l.check.ok).length },
      by_class: tally(evaluated, (l) => l.class),
      by_topic: tally(evaluated, (l) => l.topic),
      by_label: tally(evaluated, (l) => l.data_label),
    },
    unknown: { records: unknownLines.length, inputs: tally(unknownLines.flatMap((l) => l.unknown_inputs), (n) => n) },
    lines, notes: [...NOTES],
  };
  return { ...body, content_hash: contentHash(body) };
}
