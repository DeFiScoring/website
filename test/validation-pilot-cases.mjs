// #580 pilot-shaped validation cases, all SYNTHETIC. Two runners share this
// file after #704 merged with main.
//
// The first block runs the class evaluators (stablecoin, RWA) through
// validation/lib/pilot.js. The second block runs the per-feature archive
// guards in validation/lib/pilot-cases.js. Standalone:
// `node test/validation-pilot-cases.mjs`. No network.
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
import { runPilot, checkCase, CHECKS, NOTES, dedupeLogs as dedupePilotLogs, groupByIssuer, redemptionCapacity, DATA_LABELS } from "../validation/lib/pilot.js";
import { PILOT_CASES, PILOT_CASE_COUNT, PILOT_LIST_STATUS } from "../validation/fixtures/pilot/cases.mjs";
import { evaluateStablecoin } from "../worker/lib/class-stablecoin.js";
import { evaluateRwa } from "../worker/lib/class-rwa.js";
import { FIXTURE_PARAMS as SC_PARAMS, HYBRID_RULES } from "./fixtures/class-stablecoin/dossiers.mjs";
import { FIXTURE_PARAMS as RWA_PARAMS } from "./fixtures/class-rwa/dossiers.mjs";
import { lintReportText } from "../scripts/validation/walk-forward.mjs";

import {
  PILOT_FORMAT, FEATURES, fixtureProblems, caseArchive, resolveInputs, runFeature, dedupeLogs as dedupeCaseLogs,
  redemptionAvailable, issuerGroups, reportLine, labelProblems,
} from "../validation/lib/pilot-cases.js";
import { FIXTURE, D, LATER, PRICE_BUDGET_MS, LOGS } from "../validation/fixtures/pilot-shaped/cases.mjs";


const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}

// ── class-evaluator pilot (validation/lib/pilot.js) ──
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
  check("dedupeLogs is idempotent", dedupePilotLogs(dedupePilotLogs(c.input.logs).events).duplicates === 0);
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

// ── archive-guard pilot (validation/lib/pilot-cases.js) ──
const clone = (o) => JSON.parse(JSON.stringify(o));
const OPTS = { max_age_ms: PRICE_BUDGET_MS };
const byCase = (run) => Object.fromEntries(run.resolved.map((r) => [r.case_id, r]));

// ── fixture ─────────────────────────────────────────────────────────────────
check("fixture is runnable: format, label, source, as-of, per-feature applicability", fixtureProblems(FIXTURE).length === 0, fixtureProblems(FIXTURE));
check("record count is stated and reproducible from the file (11 cases)", FIXTURE.count === 11 && FIXTURE.cases.length === 11 && FIXTURE.format === PILOT_FORMAT);
check("fixture is labelled synthetic and says it is not the external pilot list", FIXTURE.label === "synthetic" && /not the external pilot list/.test(FIXTURE.source));
{
  const bad = clone(FIXTURE); bad.cases[0].applicability.protocol_tvl = { applicable: false };
  check("a not-applicable feature without a reason is refused", fixtureProblems(bad).some((p) => /without a reason/.test(p)));
  const miscount = clone(FIXTURE); miscount.count = 12;
  check("a stated count that differs from the file is refused", fixtureProblems(miscount).some((p) => /count/.test(p)));
  const pii = clone(FIXTURE); pii.cases[0].attributes.wallet = "0x0";
  check("a personal-data field is refused", fixtureProblems(pii).some((p) => /personal-data/.test(p)));
  const unlabelled = clone(FIXTURE); unlabelled.label = "measured";
  check("a label other than synthetic or recorded is refused", fixtureProblems(unlabelled).includes("label"));
  let threw = false; try { runFeature(miscount, "peg_deviation", D); } catch { threw = true; }
  check("a fixture with problems cannot be run", threw);
}

// ── missing required input is unknown, named, excluded, counted ─────────────
const peg = runFeature(FIXTURE, "peg_deviation", D, OPTS);
check("peg: unknown cases are named with the missing input (c05 price, c06 price)",
  peg.unknown_count === 2 && peg.unknown.map((u) => `${u.case_id}:${u.missing.map((m) => m.input).join("+")}`).join() === "c05:price,c06:price", peg.unknown);
check("peg: unknown cases contribute to no metric (hand: n 6, sum 0.039, median 0.001, max 0.03)",
  peg.metric.n === 6 && peg.metric.sum === 0.039 && peg.metric.median === 0.001 && peg.metric.max === 0.03 && !peg.values.some((v) => ["c05", "c06"].includes(v.case_id)), peg.metric);
check("peg: not-applicable cases (the protocols c08, c09, c11) are counted apart", peg.not_applicable_count === 3);
{
  // The guard matters: a reader that defaulted missing input to zero would report a different figure.
  const naive = [...peg.values.map((v) => v.value), Math.abs(0 / 1 - 1), Math.abs(0 / 1 - 1)];
  check("a reader that read a missing price as 0 would report sum 2.039 instead of 0.039", Math.round(naive.reduce((s, x) => s + x, 0) * 1e9) / 1e9 === 2.039);
}
const noAttr = clone(FIXTURE); delete noAttr.cases[0].attributes.peg_reference;
check("a missing static attribute is unknown with its name", byCase(runFeature(noAttr, "peg_deviation", D, OPTS)).c01.missing[0].input === "peg_reference");
const noMap = clone(FIXTURE); delete noMap.cases[0].inputs.price;
check("an input with no mapping is unknown (no_input_mapping), never zero", byCase(runFeature(noMap, "peg_deviation", D, OPTS)).c01.missing[0].reason === "no_input_mapping");

const tvl = runFeature(FIXTURE, "protocol_tvl", D, OPTS);
check("TVL: an upstream answer without the field is unknown (c08, upstream_field_absent), not 0",
  tvl.unknown_count === 1 && byCase(tvl).c08.missing[0].reason === "upstream_field_absent" && !tvl.values.some((v) => v.case_id === "c08"), tvl.unknown);
check("TVL: an observed zero stays a zero and counts (hand: n 2, sum 5e6, values c09 0, c11 5e6)",
  tvl.metric.n === 2 && tvl.metric.sum === 5e6 && byCase(tvl).c09.values.tvl === 0, tvl.values);

// ── future-data exclusion ───────────────────────────────────────────────────
{
  const archive = caseArchive(FIXTURE);
  const read = [];
  const run = runFeature(FIXTURE, "peg_deviation", D, { ...OPTS, archive, onRead: (e) => read.push(e) });
  check("future data: an observation after the decision time is not read (c05 unknown, no_record)", byCase(run).c05.missing[0].reason === "no_record");
  check("future data: no entry ingested after the knowledge time is touched", read.length > 0 && read.every((e) => e.ingested_at <= D), read.filter((e) => e.ingested_at > D).map((e) => e.subject_id));
}

// ── duplicate deliveries ────────────────────────────────────────────────────
{
  const r = dedupeCaseLogs(LOGS), rev = dedupeCaseLogs([...LOGS].reverse());
  check("duplicate logs: same chain, tx hash (any case) and log index delivered twice is one log", r.delivered === 6 && r.unique.length === 3);
  check("duplicate logs: one key with differing content is conflicting, not merged or dropped", r.conflicting.length === 1 && r.conflicting[0].versions.length === 2 && /\|0$/.test(r.conflicting[0].key));
  check("duplicate logs: the same tx hash on another chain is a different log", r.unique.some((l) => l.chain === "eip155:10"));
  check("duplicate logs: result is independent of delivery order", JSON.stringify(r) === JSON.stringify(rev));
  const archive = caseArchive(FIXTURE);
  const p1 = archive.entries.filter((e) => e.subject_id === FIXTURE.cases[0].subject_id && e.dataset === "price");
  check("duplicate observation redelivery collapses to one archive version", p1.length === 1 && p1[0].version === 1);
}

// ── stale price at observation time ─────────────────────────────────────────
check("stale price: older than the budget at the decision time is unknown (older_than_budget)", byCase(peg).c06.missing[0].reason === "older_than_budget" && byCase(peg).c06.missing[0].status === "stale");
check("stale price: the budget is an argument; when any age is stated to be acceptable the same value is read", byCase(runFeature(FIXTURE, "peg_deviation", D, { max_age_ms: Infinity })).c06.state === "ok");
check("stale price: with no budget stated, a value carried from an earlier date is stale (no_age_budget)", byCase(runFeature(FIXTURE, "peg_deviation", D)).c06.missing[0]?.reason === "no_age_budget");

// ── issuer grouping ─────────────────────────────────────────────────────────
const iss = runFeature(FIXTURE, "issuer_concentration", D, OPTS);
check("issuer grouping: two assets of one issuer are one group, not independent (2 groups over 3 assets)",
  iss.metric.independent_groups === 2 && iss.metric.assets === 3 && iss.metric.groups[0].cases.join() === "c01,c02", iss.metric);
check("issuer grouping: shares by issuer (hand: 800/1000 = 0.8, 200/1000 = 0.2)", iss.metric.groups.map((g) => g.share).join() === "0.8,0.2");
check("issuer grouping: an asset with no issuer is unknown and excluded, not its own issuer", iss.unknown_count === 1 && iss.unknown[0].case_id === "c04" && iss.unknown[0].missing[0].input === "issuer");
check("issuer grouping: empty input has no share", issuerGroups([]).groups.length === 0 && issuerGroups([]).independent_groups === 0);

// ── redemption queue ────────────────────────────────────────────────────────
const red = runFeature(FIXTURE, "redemption_liquidity", D, OPTS);
const redV = Object.fromEntries(red.values.map((v) => [v.case_id, v.value]));
check("redemption queue: queued redemptions are not available liquidity (c01: 100e6 reserve, 20e6 queued → 80e6)", redV.c01 === 80e6);
check("redemption queue: a queue larger than the reserve leaves nothing, and is flagged", redV.c03 === 0 && redemptionAvailable({ liquid_reserve: 10e6, redemption_queue: 12e6 }).queue_exceeds_reserve);
check("redemption queue: an observed empty queue is zero queued (c02 → 50e6)", redV.c02 === 50e6);
check("redemption queue: an unobserved queue is unknown, never an empty queue (c10)", red.unknown_count === 1 && red.unknown[0].case_id === "c10" && red.unknown[0].missing[0].input === "redemption_queue");
check("redemption queue: hand total 130e6 over n 3", red.metric.n === 3 && red.metric.sum === 130e6);

// ── replay after restatement ────────────────────────────────────────────────
{
  const archive = caseArchive(FIXTURE);
  const before = runFeature(FIXTURE, "peg_deviation", D, { ...OPTS, archive });
  const after = runFeature(FIXTURE, "peg_deviation", D, { ...OPTS, archive, knowledge_time: LATER });
  const v = (run, id) => run.values.find((x) => x.case_id === id)?.value;
  check("restatement: the decision at D, replayed with the restated archive, is unchanged (c07 0.03)", v(before, "c07") === 0.03);
  check("restatement: the restated value is visible only from its knowledge time (c07 0.01 as known later)", v(after, "c07") === 0.01);
  check("restatement: the restatement is a new archive version, not an overwrite",
    archive.entries.filter((e) => e.subject_id === FIXTURE.cases[6].subject_id && e.dataset === "price").map((e) => e.version).join() === "1,2");
  check("restatement: the same run twice is identical", JSON.stringify(runFeature(FIXTURE, "peg_deviation", D, OPTS)) === JSON.stringify(peg));
}

// ── labels ──────────────────────────────────────────────────────────────────
const runs = Object.keys(FEATURES).map((f) => runFeature(FIXTURE, f, D, OPTS));
const lines = runs.map(reportLine);
for (const l of lines) console.log("INFO  " + l);
check("every run and report line carries the synthetic label", runs.every((r) => r.label === "synthetic") && lines.every((l) => labelProblems(l, "synthetic").length === 0));
check("a synthetic report described as production performance is caught", labelProblems("[synthetic] peg n 6: production performance", "synthetic").includes("synthetic_described_as_production"));
check("a report line without its label is caught", labelProblems("peg n 6", "synthetic").includes("label_missing"));
check("every feature has at least one ok, one unknown and one not-applicable case in the fixture",
  runs.every((r) => r.resolved.some((x) => x.state === "ok") && r.unknown_count > 0 && r.not_applicable_count > 0));

// ── every validation suite is registered (S03 adds the line for this one, #200) ──
{
  const run = fs.readFileSync(path.join(root, "test/run.mjs"), "utf8");
  const registered = new Set([...run.matchAll(/\[\s*"([^"]+)"\s*,/g)].map((m) => m[1]));
  const suites = fs.readdirSync(path.join(root, "test")).filter((f) => /^validation-.*\.mjs$/.test(f)).map((f) => f.replace(/\.mjs$/, ""));
  const PENDING = new Set(["validation-pilot-cases"]); // requested on #200; remove once registered
  const unregistered = suites.filter((s) => !registered.has(s));
  check("every test/validation-*.mjs is registered in test/run.mjs, apart from suites pending on #200", unregistered.every((s) => PENDING.has(s)), unregistered);
  for (const s of PENDING) if (registered.has(s)) console.log(`INFO  ${s} is now registered; remove it from PENDING`);
}

// resolveInputs refuses an unknown feature
let threw = false; try { resolveInputs(caseArchive(FIXTURE), FIXTURE.cases[0], "nope", D); } catch { threw = true; }
check("an unknown feature name is refused", threw);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
