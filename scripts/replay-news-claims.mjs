// Offline #854 rehearsal against a written answer key kept separate from the selector.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { conflictTable, evaluateHoldout, groupByOrigin } from "../assets/js/pro/claim-groups.js";
import { decideUse, registerState, removeSource } from "../assets/js/pro/news-sources.js";
import { USD_REPLAY, GOVERNANCE, NEWS_AT, SOURCES, LICENCES } from "../assets/js/pro/news-samples.js";
import { fieldDecision } from "../worker/lib/licence-register.js";

const key = JSON.parse(readFileSync(new URL("../test/fixtures/news-replay/answer-key.json", import.meta.url), "utf8"));
const reportsById = new Map(USD_REPLAY.map((report) => [report.report_id, report]));
const low = reportsById.get("r_voice_a");
const extra = [
  { ...low, report_id: "r_untimed", origin_ref: "orig_untimed", data_origin: "untimed_data", first_observed_at: null },
  { ...low, report_id: "r_impossible", origin_ref: "orig_impossible", data_origin: "impossible_data", first_observed_at: "2026-02-30T00:00:00Z" },
  { ...reportsById.get("r_hourly_fix"), report_id: "r_wrong_target", origin_ref: "orig_unrelated", data_origin: "other_data" },
  { ...low, report_id: "r_independent_low", publisher: "second_venue_reader", origin_ref: "orig_independent_low", data_origin: "own_venue_observer", claim: { ...low.claim, value: "0.89" } },
];
const events = [...GOVERNANCE.map((event) => event.stage === "executed" ? { ...event, effective_at: "2026-11-10T00:00:00Z" } : event),
  { stage: "finalized", first_observed_at: "2026-11-20T00:00:00Z" }];
const fixtureSources = [...SOURCES, {
  ...SOURCES.find((source) => source.source_id === "src_chain"),
  source_id: "src_replay_market", kind: "synthetic_document", retrieval_policy: "reviewed_snapshot", evidence_ref: "ev_replay_market",
}];

function sourceFor(report) {
  if (report.claim.family === "issuer_claim") return "src_issuer";
  if (report.origin_ref === "orig_hourly") return "src_wire";
  if (["oracle", "settlement"].includes(report.claim.family)) return "src_chain";
  return "src_replay_market";
}

const articles = new Map([...USD_REPLAY, ...extra].map((report) => [report.report_id, {
  ...report,
  source_id: sourceFor(report),
  claim: { ...report.claim, ...(report.claim.family === "issuer_claim" ? { issuer_ref: "issuer_synusd" } : { deployment_ref: "deployment_synusd" }) },
  supporting_evidence: [`ev_${report.report_id}`],
  contradicting_evidence: report.report_id === "r_independent_low" ? ["ev_r_voice_a"] : [],
}]));

function admitted(reports, removedSource) {
  const initial = registerState(fixtureSources);
  const register = removedSource ? removeSource(initial, removedSource, NEWS_AT).state : initial;
  const byId = new Map(register.sources.map((source) => [source.source_id, source]));
  const licenceCheck = (id, channel, at) => fieldDecision(LICENCES, id, channel, Date.parse(at));
  const mayDisplay = (report) => decideUse(byId.get(report.source_id), {
    use: "internal_display", audience: "owner", territory: "EU", at: NEWS_AT,
  }, { licenceCheck }).allowed;
  return reports.filter(mayDisplay);
}

export function newsReplayCases() {
  return key.map(({ reports, removed_source, governance, ...scenario }) => {
    const ids = reports ?? USD_REPLAY.map((report) => report.report_id);
    const inputs = ids.map((id) => {
      if (!articles.has(id)) throw new Error(`Unknown report in #854 answer key: ${id}`);
      return articles.get(id);
    });
    return { ...scenario, reports: admitted(inputs, removed_source), ...(governance && { events }) };
  });
}

export function reviewNewsReplay() {
  const cases = newsReplayCases();
  const conflictInput = admitted([...USD_REPLAY, extra.at(-1)].map((report) => articles.get(report.report_id)));
  const before = conflictTable(conflictInput, "2026-03-11T06:00:00Z");
  const after = conflictTable(conflictInput, "2026-03-14T00:00:00Z");
  return {
    permissions_checked_at: NEWS_AT,
    holdout: evaluateHoldout(cases),
    origin_groups: groupByOrigin(conflictInput.filter((report) => before.current.includes(report.report_id))),
    conflict_tables: { before, after },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const review = reviewNewsReplay();
  console.log(JSON.stringify(review, null, 2));
  if (review.holdout.correct !== review.holdout.cases) process.exitCode = 1;
}
