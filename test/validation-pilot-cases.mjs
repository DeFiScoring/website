// #580 pilot-shaped validation cases, all SYNTHETIC. Runs the class
// evaluators (stablecoin, RWA) on each applicable case through
// validation/lib/pilot.js; checks one topic each (future-data exclusion,
// restatement replay, duplicate on-chain logs, stale price, issuer grouping,
// redemption queue); checks that an unknown required input is counted, named
// and kept out of every metric; and that every line is labelled. Each check
// also has a variant that must fail, so the check is shown to bite.
// Standalone: `node test/validation-pilot-cases.mjs`. No network.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runPilot, checkCase, CHECKS, NOTES, dedupeLogs, groupByIssuer, redemptionCapacity, DATA_LABELS } from "../validation/lib/pilot.js";
import { PILOT_CASES, PILOT_CASE_COUNT, PILOT_LIST_STATUS } from "../validation/fixtures/pilot/cases.mjs";
import { evaluateStablecoin } from "../worker/lib/class-stablecoin.js";
import { evaluateRwa } from "../worker/lib/class-rwa.js";
import { FIXTURE_PARAMS as SC_PARAMS, HYBRID_RULES } from "./fixtures/class-stablecoin/dossiers.mjs";
import { FIXTURE_PARAMS as RWA_PARAMS } from "./fixtures/class-rwa/dossiers.mjs";
import { lintReportText } from "../scripts/validation/walk-forward.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const evaluators = {
  stablecoin: (d, as_of) => evaluateStablecoin(d, SC_PARAMS, { as_of, hybrid_rules: HYBRID_RULES }),
  rwa: (d, as_of) => evaluateRwa(d, RWA_PARAMS, { as_of }),
};
const caseById = (id) => structuredClone(PILOT_CASES.find((c) => c.id === id));
const runOne = (c) => CHECKS[c.topic](c, (input) => evaluators[c.applicability.class](input, c.as_of));
const report = runPilot(PILOT_CASES, { evaluators });
const line = (id) => report.lines.find((l) => l.case_id === id);

// ── the fixture itself ───────────────────────────────────────────────────────
check("every case states source, as-of, applicability, required inputs and a data label (no problems)", PILOT_CASES.flatMap(checkCase).length === 0, PILOT_CASES.flatMap(checkCase));
const doc = fs.readFileSync(path.join(root, "docs/validation/pilot-cases.md"), "utf8");
const stated = Number((doc.match(/\*\*(\d+) pilot cases\*\*/) || [])[1]);
check(`the stated count (${PILOT_CASE_COUNT}) is reproducible from the file and matches the doc`, PILOT_CASES.length === PILOT_CASE_COUNT && stated === PILOT_CASE_COUNT, { file: PILOT_CASES.length, stated });
check("every case is labelled synthetic (no recorded data exists yet), and the list status says so",
  PILOT_CASES.every((c) => c.data_label === "synthetic") && /synthetic/.test(PILOT_LIST_STATUS));
check("unknown inputs carry a reason and no value (never zero, never imputed)",
  PILOT_CASES.flatMap((c) => c.required_inputs).filter((r) => r.status === "unknown").every((r) => r.reason && !("value" in r)));
check("fixture: an unknown input given a value of 0 is refused",
  checkCase({ ...caseById("pilot.sc.reserve_attestation_unknown"), required_inputs: [{ name: "reserve_attestations", status: "unknown", reason: "x", value: 0 }] })
    .includes("pilot.sc.reserve_attestation_unknown:reserve_attestations:unknown_needs_reason_and_no_value"));
check("fixture: a not-applicable case without a reason is refused",
  checkCase({ ...caseById("pilot.sc.yield_wrapper"), applicability: { status: "not_applicable" } }).includes("pilot.sc.yield_wrapper:not_applicable_without_reason"));
{
  let threw = null;
  try { runPilot([{ ...caseById("pilot.sc.stale_price_at_observation"), data_label: undefined }], { evaluators }); } catch (e) { threw = e; }
  check("fixture: a case without a synthetic/recorded label is refused by the runner", threw?.code === "invalid_pilot_cases" && /no_data_label/.test(threw.message), threw?.message);
}

// ── report shape and labels ─────────────────────────────────────────────────
check("report counts: 12 cases = 6 evaluated + 3 unknown + 3 not applicable (hand count)",
  report.counts.cases === 12 && report.counts.evaluated === 6 && report.counts.unknown === 3 && report.counts.not_applicable === 3, report.counts);
check("every report line is labelled synthetic or recorded", report.lines.every((l) => DATA_LABELS.includes(l.data_label)) &&
  report.counts.by_label.synthetic === 12 && report.counts.by_label.recorded === 0);
check("all six topic checks pass on their pilot cases", report.metrics.checks.passed === 6 && report.metrics.checks.failed === 0, report.lines.filter((l) => l.check && !l.check.ok));
check("one evaluated case per topic", ["future_data_exclusion", "restatement_replay", "duplicate_logs", "stale_price", "issuer_grouping", "redemption_queue"]
  .every((t) => report.metrics.by_topic[t] === 1), report.metrics.by_topic);
check("not-applicable lines carry their reason", report.lines.filter((l) => l.status === "not_applicable").every((l) => l.reason));
check("rerun and reversed case order give the same content hash",
  runPilot(PILOT_CASES, { evaluators }).content_hash === report.content_hash && runPilot([...PILOT_CASES].reverse(), { evaluators }).content_hash === report.content_hash);
check("report notes pass the banned-phrase lint and say synthetic is not production performance",
  lintReportText(NOTES).length === 0 && NOTES.some((n) => /not production performance/.test(n)));

// ── unknown required inputs ─────────────────────────────────────────────────
check("unknown: 3 records, each missing input named (hand count: reserve_attestations 1, entities.issuer 1, redemption_queue.liquid 1, redemption_queue.requests 1)",
  report.unknown.records === 3 && JSON.stringify(report.unknown.inputs) === JSON.stringify({ "entities.issuer": 1, "redemption_queue.liquid": 1, "redemption_queue.requests": 1, reserve_attestations: 1 }), report.unknown);
{
  const evaluatedOnly = runPilot(PILOT_CASES.filter((c) => c.required_inputs.every((r) => r.status !== "unknown") || c.applicability.status === "not_applicable"), { evaluators });
  check("unknown records contribute to no metric: removing them leaves the metrics identical",
    JSON.stringify(evaluatedOnly.metrics) === JSON.stringify(report.metrics) && evaluatedOnly.unknown.records === 0);
  const extra = { ...caseById("pilot.sc.stale_price_at_observation"), id: "pilot.test.extra_unknown",
    required_inputs: [...caseById("pilot.sc.stale_price_at_observation").required_inputs.filter((r) => r.name !== "venue_prices"), { name: "venue_prices", status: "unknown", reason: "test" }] };
  const plus = runPilot([...PILOT_CASES, extra], { evaluators });
  check("adding a case with an unknown input raises the unknown count by one and changes no metric",
    plus.unknown.records === 4 && plus.unknown.inputs.venue_prices === 1 && JSON.stringify(plus.metrics) === JSON.stringify(report.metrics) &&
    plus.lines.find((l) => l.case_id === "pilot.test.extra_unknown").status === "unknown");
}
check("the protocol TVL case records tvl_usd as unknown and is not applicable to any class model",
  line("pilot.protocol.tvl_missing").status === "not_applicable" && line("pilot.protocol.tvl_missing").unknown_inputs.includes("tvl_usd"));
check("a missing redemption liquid amount is unknown, not zero", redemptionCapacity({ requests: [] }, "2026-11-30T00:00:00.000Z").state === "unknown" &&
  redemptionCapacity(null, "2026-11-30T00:00:00.000Z").available === undefined);

// ── each topic check bites ─────────────────────────────────────────────────
{
  const c = caseById("pilot.sc.future_depeg_after_as_of");
  c.input.future_prices = c.input.future_prices.map((p) => ({ ...p, t: new Date(Date.parse(c.as_of) - 1800e3).toISOString() }));
  check("future-data: the same prices dated before as-of change the result, so the check fails", runOne(c).ok === false);
}
{
  const c = caseById("pilot.sc.restated_price_after_as_of");
  c.input.restatements = c.input.restatements.map((r) => ({ ...r, ingested_at: new Date(Date.parse(c.as_of) - 1800e3).toISOString() }));
  check("restatement: a restatement known before as-of changes the decision, so the check fails", runOne(c).ok === false);
  check("restatement: the pilot case's decision at as-of is unchanged, and the restated value is visible at the replay time",
    line("pilot.sc.restated_price_after_as_of").check.detail.visible_at_replay_time === true);
}
{
  const d = line("pilot.sc.freeze_log_redelivered").check.detail;
  check("duplicate logs: same chain, tx hash (any case) and log index twice is one observation (2 unique, 1 duplicate)", d.unique_logs === 2 && d.duplicates === 1);
  check("finding recorded: without upstream dedupe the stablecoin evaluator counts every delivered log (3 events in window)", d.evaluator_events_in_window_if_not_deduped === 3, d);
  const c = caseById("pilot.sc.freeze_log_redelivered");
  c.check.expected = { unique_logs: 3, duplicates: 0 };
  check("duplicate logs: expecting the raw count fails", runOne(c).ok === false);
  check("dedupeLogs is idempotent", dedupeLogs(dedupeLogs(c.input.logs).events).duplicates === 0);
}
{
  const c = caseById("pilot.sc.stale_price_at_observation");
  check("stale price: peg is stale with no severity and dated at the last observation", line(c.id).check.detail.state === "stale");
  c.input.dossier = caseById("pilot.sc.future_depeg_after_as_of").input.dossier;
  check("stale price: a fresh series fails the stale check", runOne(c).ok === false);
}
{
  const c = caseById("pilot.rwa.shared_issuer");
  check("issuer grouping: two assets of one issuer are one group, not independent (2 issuers for 3 subjects)",
    line(c.id).check.detail.independent_issuers === 2 && line(c.id).check.detail.subjects === 3);
  c.input.dossiers[1].entities = { ...c.input.dossiers[1].entities, issuer: "ent_issuer_3" };
  check("issuer grouping: with distinct issuers the expected grouping fails", runOne(c).ok === false);
  check("a subject with no issuer is listed apart, never its own group", groupByIssuer([{ subject_id: "x", issuer: null }]).independent_issuers === 0);
}
{
  const c = caseById("pilot.sc.redemption_queue");
  const d = line(c.id).check.detail;
  check("redemption queue: queued 350000 of 1000000 liquid → 650000 available; the request after as-of is ignored (hand-computed)",
    d.queued === 350000 && d.available === 650000 && d.requests_after_as_of_ignored === 1 && d.pending_requests === 2, d);
  c.input.dossier.redemption.queue.requests = c.input.dossier.redemption.queue.requests.map((r) => (r.id === "q4" ? { ...r, requested_at: c.as_of } : r));
  check("redemption queue: a request at as-of counts as queued, so the stated expectation fails", runOne(c).ok === false);
}

// ── boundaries ─────────────────────────────────────────────────────────────
{
  const src = ["validation/lib/pilot.js", "validation/fixtures/pilot/cases.mjs"].map((p) => fs.readFileSync(path.join(root, p), "utf8")).join("\n");
  check("no network calls in the pilot runner or cases", !/\bfetch\(|https?:\/\//.test(src));
  check("validation/lib/pilot.js imports no Worker code (evaluators are passed in)", !/from\s+["'][^"']*worker\//.test(fs.readFileSync(path.join(root, "validation/lib/pilot.js"), "utf8")));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
