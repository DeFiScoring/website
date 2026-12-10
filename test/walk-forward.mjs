/* Walk-forward harness (#248) on a synthetic pit-archive/1 fixture.
 * Standalone: `node test/walk-forward.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runWalkForward, reportVersion, lintReportText, LIMITATIONS, canonical } from "../scripts/validation/walk-forward.mjs";
import { createView } from "../scripts/validation/as-of-view.mjs";
import { buildEntries, baseSpec, day, DAY, BAD, peggedModel, REGIMES, UNIVERSE } from "./fixtures/walk-forward-data.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}
const entries = buildEntries();

// ── baseline run ────────────────────────────────────────────────────────────
const r1 = runWalkForward(entries, baseSpec());
check("report has format, versions, data range and first archive date",
  r1.format === "walk-forward-report/1" && r1.report_version.startsWith("sha256:") && r1.first_archive_date === day(0) && r1.data_range.end === day(119));
check("folds are listed with per-class and per-regime cells", r1.folds.length === 2 && r1.folds.every((f) => f.cells.length >= 2), r1.folds.map((f) => f.cells.map((c) => c.class + "/" + c.regime)));
const allCells = r1.folds.flatMap((f) => f.cells);
check("every cell lists subject, decision and event counts", allCells.every((c) => ["subjects", "decisions", "events", "abstentions"].every((k) => Number.isInteger(c.counts[k]))));
check("cells below the minimum counts show insufficient and no metric",
  allCells.filter((c) => c.counts.events < 2 || c.counts.subjects < 6).every((c) => c.status === "insufficient" && c.metrics === null) &&
  allCells.some((c) => c.status === "insufficient"), allCells.map((c) => [c.class, c.regime, c.status, c.counts.events]));
const f1stable = r1.folds[0].cells.filter((c) => c.class === "stablecoin" && c.status === "complete");
check("a stablecoin cell in fold 1 is complete with lead-time distribution, misses and false alarms",
  f1stable.length >= 1 && f1stable.every((c) => c.metrics.lead_time_seconds && Number.isInteger(c.metrics.missed) && Number.isInteger(c.metrics.false_alarms)), f1stable);
check("both regimes occur in fold 1 (labels from data at decision time)", new Set(r1.folds[0].cells.map((c) => c.regime)).size === 2);
check("abstentions are counted separately (off-class subjects abstain)",
  r1.folds[0].counts.abstained > 0 && r1.folds[0].cells.filter((c) => c.class === "protocol_token").every((c) => c.counts.abstentions === c.counts.decisions));

// ── reproducibility ─────────────────────────────────────────────────────────
const r2 = runWalkForward(buildEntries(), baseSpec());
check("re-running the same model on the same export reproduces the report byte for byte", canonical(r1) === canonical(r2) && r1.content_hash === r2.content_hash);
const shuffled = buildEntries().reverse();
check("delivery order of the archive does not change the report", runWalkForward(shuffled, baseSpec()).content_hash === r1.content_hash);

// ── regime definitions frozen and versioned ─────────────────────────────────
let threw = null;
try { runWalkForward(entries, baseSpec({ regimes: { ...REGIMES, frozen: false } })); } catch (e) { threw = e; }
check("unfrozen regime definitions refuse to run", threw?.code === "invalid_spec");
const altRegimes = { ...REGIMES, classify(view, members) { return REGIMES.classify(view, members) === "stress" ? "stress" : "calm"; } };
check("changing the regime definition creates a new report version", reportVersion(baseSpec({ regimes: altRegimes })) !== r1.report_version);
check("changing the model params hash creates a new report version", reportVersion(baseSpec({ model: { ...peggedModel, params_hash: "sha256:other" } })) !== r1.report_version);

// ── look-ahead guards ───────────────────────────────────────────────────────
const leakIdx = entries.findIndex((e) => e.dataset === "future_outcome");
const leakyModel = { ...peggedModel, id: "leaky", score(view, s) { view.entry(leakIdx); return peggedModel.score(view, s); } };
threw = null;
try { runWalkForward(entries, baseSpec({ model: leakyModel })); } catch (e) { threw = e; }
const leak = entries[leakIdx];
check("the planted-leak fixture fails the run", threw?.code === "look_ahead", threw?.message);
check("the error names the record and the times",
  threw?.message.includes(leak.subject_id) && threw.message.includes("future_outcome") && threw.message.includes(leak.ingested_at) && threw.message.includes("decision_time="), threw?.message);
check("through the as-of interface the leak is unreachable", createView(entries, day(55)).series(BAD[0], "future_outcome").length === 0 &&
  createView(entries, day(85)).series(BAD[0], "future_outcome").length > 0);
const peekingFit = { ...peggedModel, id: "peeking-fit", fit(view) { view.entry(entries.findIndex((e) => e.observed_at === day(40))); return {}; } };
threw = null;
try { runWalkForward(entries, baseSpec({ model: peekingFit })); } catch (e) { threw = e; }
check("a fit that reads past its fold's training end fails the run", threw?.code === "look_ahead" && threw.message.includes(`decision_time=${day(29)}`), threw?.message);
threw = null;
try { runWalkForward(entries, baseSpec({ embargo_seconds: 7 * DAY })); } catch (e) { threw = e; }
check("an embargo shorter than the outcome horizon is refused", threw?.code === "invalid_spec" && /embargo/.test(threw.message));
threw = null;
try { runWalkForward(entries, baseSpec({ folds: [{ id: "x", train: { start: day(0), end: day(50) }, test: { start: day(55), end: day(70) } }] })); } catch (e) { threw = e; }
check("a test window inside the embargo is refused", threw?.code === "invalid_spec");
const restated = [...entries, { ...entries.find((e) => e.subject_id === "ast_s01" && e.observed_at === day(50)), value: 0.5, ingested_at: day(100) }];
check("a later restatement does not change what a decision before it saw",
  createView(restated, day(51)).series("ast_s01", "price_usd", { since: day(50) })[0].value !== 0.5 &&
  createView(restated, day(101)).series("ast_s01", "price_usd", { since: day(50) })[0].value === 0.5);

// ── survivorship ────────────────────────────────────────────────────────────
check("fold 1 includes the subjects that were later delisted, and counts them", r1.folds[0].counts.subjects_later_ended === BAD.length);
check("a delisted subject leaves the universe from its end date", r1.folds[1].cells.every((c) => c.counts.subjects_later_ended === 0) &&
  createView(entries, day(76)).cohort(UNIVERSE).ended.length === BAD.length);
const surv = runWalkForward(entries, baseSpec({ survivorship: "survivors_only" }));
const events = (r) => r.folds[0].cells.reduce((n, c) => n + c.counts.events, 0);
check("a survivors-only run gives a visibly different result", surv.content_hash !== r1.content_hash && events(surv) < events(r1), { archived: events(r1), survivors: events(surv) });
check("the survivors-only run is labelled as such", surv.survivorship === "survivors_only" && r1.survivorship === "archived_membership");

// ── report language ─────────────────────────────────────────────────────────
check("the report's limitations pass the banned-phrase lint", lintReportText(LIMITATIONS).length === 0);
check("the lint catches forward-looking and accuracy claims",
  new Set(lintReportText(["This model will predict depegs.", "Guaranteed early warning.", "Ensures safety."]).map((h) => h.text)).size === 3);
const src = ["scripts/validation/walk-forward.mjs", "scripts/validation/as-of-view.mjs"].map((p) => fs.readFileSync(path.join(root, p), "utf8")).join("\n");
check("the harness makes no network calls", !/\bfetch\(|https?:\/\//.test(src));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
