// #252 history records: model history tiling, coverage sums, revisions with
// superseded values, rollback in both logs, page/API parity, the wallet
// model's existing history without loss, and a copy lint. SYNTHETIC records;
// methodology.md and worker/lib/score.js are read, never edited.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkTiling, checkCoverage, checkRevisions, validationSummary, walletHistoryFromMethodology,
  renderHistory, parseTables, lintHistoryCopy,
} from "../validation/lib/history.js";
import { PERIODS, COVERAGE, REVISIONS, RECORDING_STARTED } from "../validation/fixtures/history/records.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 400)));
}

// --- model history --------------------------------------------------------------
const t = checkTiling(PERIODS);
check("model history: periods tile the timeline with no gap or overlap; one open period, and it is current", t.ok && t.dated === 4, t.failures);
check("fixture registry: three versions, one rolled back", new Set(PERIODS.map((p) => p.version)).size === 3 && PERIODS.filter((p) => p.status === "rolled_back").length === 1);
const gap = PERIODS.map((p, i) => (i === 2 ? { ...p, effective_from: "2026-02-12" } : p));
check("tiling: a gap is caught", checkTiling(gap).failures.some((f) => f.kind === "gap"));
const overlap = PERIODS.map((p, i) => (i === 1 ? { ...p, effective_to: "2026-02-15" } : p));
check("tiling: an overlap is caught", checkTiling(overlap).failures.some((f) => f.kind === "overlap"));
const twoOpen = PERIODS.map((p, i) => (i === 2 ? { ...p, effective_to: null } : p));
check("tiling: two open-ended periods are caught", !checkTiling(twoOpen).ok);

// --- validation summaries ---------------------------------------------------------------
check("validation summary: a complete report shows its metric with horizon, data range and event count",
  (() => { const s = validationSummary(PERIODS[0].validation_report); return s.status === "complete" && /horizon 30 days/.test(s.text) && s.event_count === 41 && s.data_range; })());
check("validation summary: below the minimum shows \"insufficient\" and no metric",
  (() => { const s = validationSummary(PERIODS[1].validation_report); return s.status === "insufficient" && !("metric" in s) && /Insufficient/.test(s.text) && s.event_count === 3; })());
check("validation summary: no report reads \"No validation report yet\"", validationSummary(null).text === "No validation report yet");

// --- coverage history ---------------------------------------------------------------
const cov = checkCoverage(COVERAGE);
check("coverage: every complete snapshot's counts sum to its eligible universe", cov.ok, cov.failures);
check("fixture coverage: six snapshots including one failed crawl", COVERAGE.length === 6 && COVERAGE.filter((r) => r.status === "unknown").length === 1);
check("coverage: a failed crawl is unknown (null counts, reason), never zero, and names the last complete cohort still published",
  (() => { const f = COVERAGE.find((r) => r.status === "unknown"); return f.rated === null && f.reason === "crawl_failed" && f.served_cohort_date === "2026-02-15"; })());
check("coverage: counts that do not sum are caught", !checkCoverage(COVERAGE.map((r, i) => (i === 0 ? { ...r, rated: 19 } : r))).ok);
check("coverage: a failed crawl recorded as zeros is caught",
  checkCoverage(COVERAGE.map((r) => (r.status === "unknown" ? { ...r, eligible: 0, rated: 0, excluded: 0, unranked: 0 } : r))).failures.some((f) => f.kind === "unknown_row_has_counts"));
check("coverage: a failed crawl without a preserved last complete cohort is caught",
  checkCoverage(COVERAGE.map((r) => (r.status === "unknown" ? { ...r, served_cohort_date: "2026-03-01" } : r))).failures.some((f) => f.kind === "no_last_complete_cohort"));

// --- revisions ---------------------------------------------------------------------------
const rev = checkRevisions(REVISIONS, PERIODS);
check("revisions: each keeps the superseded value and a reason", rev.ok, rev.failures);
check("fixture revisions: one data correction and one rollback", REVISIONS.map((r) => r.reason).sort().join() === "data_correction,model_rollback");
check("rollback appears in both the model history and the revision log",
  PERIODS.some((p) => p.version === "2" && p.status === "rolled_back") && REVISIONS.some((r) => r.reason === "model_rollback" && r.rolled_back_version === "2"));
check("revisions: a dropped superseded value is caught",
  checkRevisions(REVISIONS.map((r, i) => (i === 0 ? { ...r, superseded_value: null } : r)), PERIODS).failures.some((f) => f.kind === "superseded_value_missing"));
check("revisions: a rollback with no rolled-back period in the model history is caught",
  !checkRevisions(REVISIONS, PERIODS.map((p) => (p.status === "rolled_back" ? { ...p, status: "retired" } : p))).ok);

// --- page and API from the same records ------------------------------------------------
const r = renderHistory({ periods: PERIODS, coverage: COVERAGE, revisions: REVISIONS, recording_started: RECORDING_STARTED });
const tables = parseTables(r.html);
check("page renders three tables (model, coverage, revisions) with captions and column headers",
  tables.map((x) => x.caption).join() === "Model history,Coverage history,Revisions" && (r.html.match(/<th scope="col">/g) || []).length === 25);
check("page and API: every HTML table row equals the API row field by field",
  JSON.stringify(tables[0].rows) === JSON.stringify(r.json.model_history)
  && JSON.stringify(tables[1].rows) === JSON.stringify(r.json.coverage_history)
  && JSON.stringify(tables[2].rows) === JSON.stringify(r.json.revisions), { html: tables[1].rows[3], api: r.json.coverage_history[3] });
check("page states when recording began", r.html.includes(`Recording began ${RECORDING_STARTED}`) && r.json.recording_started === RECORDING_STARTED);
check("page shows the failed crawl as Unknown with the preserved cohort, not as zero",
  tables[1].rows[3].rated === "Unknown" && /last complete cohort 2026-02-15 still published/.test(tables[1].rows[3].note));
check("rendering is deterministic (records hash stable)",
  renderHistory({ periods: PERIODS, coverage: COVERAGE, revisions: REVISIONS, recording_started: RECORDING_STARTED }).records_hash === r.records_hash);
check("values are HTML-escaped in the page", (() => {
  const x = renderHistory({ periods: [{ ...PERIODS[3], summary: "<script>x</script>" }], coverage: [], revisions: [], recording_started: RECORDING_STARTED });
  return !x.html.includes("<script>") && parseTables(x.html)[0].rows[0].summary === "<script>x</script>";
})());

// --- existing wallet model history, without loss -----------------------------------------
const methodology = fs.readFileSync(path.join(root, "methodology.md"), "utf8");
const current = fs.readFileSync(path.join(root, "worker/lib/score.js"), "utf8").match(/SCORE_MODEL_VERSION\s*=\s*'([^']+)'/)[1];
const w = walletHistoryFromMethodology(methodology, current);
check("wallet history: every version in methodology.md §1.9 becomes a record, and the text round-trips without loss",
  w.ok && w.lossless && w.periods.length >= 4, { ok: w.ok, lossless: w.lossless, n: w.periods && w.periods.length });
{
  const label = "**Version history.** Newest first.\n\n", next = "\n\nThe dates are on another page.";
  const two = walletHistoryFromMethodology(label + "- `2026.02` — Second.\n- `2026.01` — First." + next, "2026.02");
  check("wallet history: one list item per version, and the text around the list is not part of it",
    two.lossless && two.periods.map((p) => `${p.version}|${p.summary}`).join() === "2026.02|Second.,2026.01|First.", two);
  const loose = ["- `2026.02` — Second.\n- First, without a version.", "- `2026.02` — Second.\n  A line that belongs to no version."];
  check("wallet history: an item or a line that is not a version is reported as a loss",
    loose.every((l) => walletHistoryFromMethodology(label + l + next, "2026.02").lossless === false));
  check("wallet history: no list, or no label, is not an empty history",
    walletHistoryFromMethodology(label + next, "2026.02").ok === false && walletHistoryFromMethodology("- `2026.01` — First.", "2026.01").ok === false);
}
check("wallet history: the current period is SCORE_MODEL_VERSION, the newest listed; all others are superseded",
  w.periods[0].version === current && w.periods[0].status === "active" && w.periods.slice(1).every((p) => p.status === "retired"));
check("wallet history: effective dates were never recorded, so they show as not recorded (not invented) and stay out of tiling",
  w.periods.every((p) => p.effective_from === null && p.effective_date_status === "not_recorded") && checkTiling(w.periods).undated === w.periods.length
  && parseTables(renderHistory({ periods: w.periods, coverage: [], revisions: [], recording_started: RECORDING_STARTED }).html)[0].rows.every((x) => x.effective_from === "Not recorded"));

// --- copy lint --------------------------------------------------------------------------
check("copy lint: rendered fixture pages contain no guarantee or forecast wording", lintHistoryCopy(r.html).length === 0, lintHistoryCopy(r.html));
check("copy lint: the wallet history text passes", lintHistoryCopy(w.body).length === 0, lintHistoryCopy(w.body));
const banned = ["This rating is guaranteed.", "The model predicts defaults.", "Our forecast for Q3.", "95% accurate on 2025 data.", "This protocol will not default.", "A risk-free stablecoin."];
check("copy lint: flags each guarantee/forecast phrase", banned.every((s) => lintHistoryCopy(s).length >= 1), banned.map((s) => lintHistoryCopy(s).length));
check("copy lint: allows negated statements (\"not a forecast\", \"no guarantee\")",
  lintHistoryCopy("Historical evaluation, not a forecast. There is no guarantee of future results.").length === 0);

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
