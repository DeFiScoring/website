// #251 baselines through the #248 walk-forward runner and the #251 comparison
// rule (session 05's scripts/validation/*). The runner is imported only if it
// is present on this base: when it is not, the suite prints that it is
// FIXTURE-ONLY and checks the bridge on its own; it never reports an
// integration it did not run. SYNTHETIC DATA ONLY.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rankingBaseline } from "../validation/lib/runner-bridge.js";
import { DESCRIPTORS, descriptorHash } from "../validation/lib/baselines.js";
import { cohortAsOf } from "../validation/lib/pit-archive.js";
import { scenario, spec, fixtureModel, day, EVENT_DAY } from "../validation/fixtures/runner/spec.mjs";
import { UNIVERSE } from "../validation/fixtures/baselines/generate.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 400)));
}
const { f, archive, eventSubjects } = scenario("composite");
const pinned = JSON.parse(fs.readFileSync(path.join(root, "validation/baselines/descriptors.json"), "utf8")).descriptors;

// --- bridge on its own ------------------------------------------------------------
{
  const touched = [];
  const fakeView = { decision_time: day(36), entry: (i) => { const e = archive.entries[i]; touched.push(e); return e; } };
  const b = rankingBaseline(archive, "market_cap", { universe: UNIVERSE });
  const r = b.rank(fakeView);
  check("bridge: baseline id persists as descriptor id@version, version = pinned descriptor hash",
    b.id === "baseline.market_cap@2" && b.version === pinned["baseline.market_cap@2"]);
  check("bridge: every archive read goes through view.entry (none ingested after decision time)",
    touched.length > 0 && touched.every((e) => e.ingested_at <= day(36)));
  check("bridge: abstentions carry the baseline's reason (missing supply = no_record)",
    f.defects.noSupply.every((s) => r.abstained.get(s) === "no_record"));
  check("bridge: severity comes from rank (riskiest = highest), never from the raw value",
    [...r.severity.values()].every((v) => Number.isInteger(v) && v >= 1));
}

// Each entry is guarded once per ranking, not once per subject that reads it.
{
  const b = rankingBaseline(archive, "market_cap", { universe: UNIVERSE });
  const viewAt = (t, reads) => ({ decision_time: t, entry: (i) => { const e = archive.entries[i]; if (e.ingested_at > t) throw new Error("late"); reads.push(i); return e; } });
  const first = [], second = [];
  b.rank(viewAt(day(36), first)); b.rank(viewAt(day(36), second));
  const known = archive.entries.map((e, i) => [e, i]).filter(([e]) => e.ingested_at <= day(36)).length;
  check("bridge: a ranking guards every entry it reads, each exactly once",
    new Set(first).size === first.length && first.length > 0 && first.length <= known, [first.length, known]);
  check("bridge: the next ranking guards all of them again", second.join() === first.join(), [first.length, second.length]);
  // The archive hands out a late entry only if its own guard is broken, so the view's clock is set back here.
  const late = { decision_time: day(36), entry: (i) => { const e = archive.entries[i]; if (e.ingested_at > day(20)) throw new Error("late"); return e; } };
  let err = null; try { b.rank(late); } catch (e) { err = e; }
  let again = null; try { b.rank(late); } catch (e) { again = e; }
  check("bridge: a refused read stops the ranking, after an accepted one and on every retry", err?.message === "late" && again?.message === "late");
}

// --- through the actual runner, if present -------------------------------------------
const wfPath = path.join(root, "scripts/validation/walk-forward.mjs");
const cmpPath = path.join(root, "scripts/validation/baseline-comparison.mjs");
if (!fs.existsSync(wfPath) || !fs.existsSync(cmpPath)) {
  console.log("INFO  FIXTURE-ONLY: scripts/validation/walk-forward.mjs is not on this base (#248 runner reaches main via #302/#311); runner checks not run.");
} else {
  const wf = await import(wfPath);
  const cmp = await import(cmpPath);
  const entries = archive.entries;
  const baselines = ["liquidity", "volatility", "market_cap"].map((n) => cmp.fromRanking(rankingBaseline(archive, n, { universe: UNIVERSE })));
  const s = spec({ eventSubjects, model: fixtureModel });

  // Fold denominators: decisions = active members per decision date, recomputed independently.
  const report = wf.runWalkForward(entries, s);
  const expectDecisions = (fold) => {
    let n = 0;
    for (let d = Date.parse(fold.test.start); d <= Date.parse(fold.test.end); d += s.step_seconds * 1000) {
      const iso = new Date(d).toISOString();
      n += cohortAsOf(archive, UNIVERSE, iso.slice(0, 10), { knowledge_time: iso }).active.length;
    }
    return n;
  };
  check("runner: fold decision denominators equal archived membership per decision date (#245 cohortAsOf)",
    report.folds.every((fo, i) => fo.counts.decisions === expectDecisions(s.folds[i])), report.folds.map((fo) => fo.counts.decisions));
  check("runner: abstention rate = abstained / decisions in every fold",
    report.folds.every((fo) => fo.counts.abstention_rate === fo.counts.abstained / fo.counts.decisions));
  // Delisting: subject delisted on day 30 is in fold f1's universe and counted as later-ended.
  check("runner: the subject delisted on day 30 is in fold 1 and counted as later-ended (survivorship)",
    report.folds[0].counts.subjects_later_ended === 1 && report.folds[1].counts.subjects_later_ended === 0, report.folds.map((x) => x.counts.subjects_later_ended));
  check("runner: report reproduces byte-for-byte on rerun", wf.runWalkForward(entries, s).content_hash === report.content_hash);

  // Embargo: shorter than horizon, or test inside the embargo, is refused before running.
  const bad1 = (() => { try { wf.runWalkForward(entries, spec({ eventSubjects, model: fixtureModel, embargo_days: 3, horizon_days: 7 })); return null; } catch (e) { return e.code; } })();
  check("runner: embargo shorter than the outcome horizon is refused (invalid_spec)", bad1 === "invalid_spec", bad1);
  const bad2 = (() => { try { wf.runWalkForward(entries, spec({ eventSubjects, model: fixtureModel, folds: [{ id: "x", train: { start: day(1), end: day(32) }, test: { start: day(35), end: day(38) } }] })); return null; } catch (e) { return e.code; } })();
  check("runner: a test window starting inside the embargo is refused (invalid_spec)", bad2 === "invalid_spec", bad2);

  // Late data / planted leak: the post-decision cap restatement is never touched by a baseline.
  const touched = [];
  const leakSafe = rankingBaseline(archive, "market_cap", { universe: UNIVERSE });
  {
    const { createView } = await import(path.join(root, "scripts/validation/as-of-view.mjs"));
    const v = createView(entries, day(38), { touched });
    leakSafe.rank(v);
    check("runner guard: baseline reads at day 38 touch nothing ingested after it (late restatement on day 46 unreachable)",
      touched.length > 0 && touched.every((e) => e.ingested_at <= day(38)));
    // A baseline that reached past the view would be rejected by the runner's guard, naming the record.
    const future = entries.findIndex((e) => e.ingested_at > day(45, "23:59"));
    let err = null;
    try { createView(entries, day(38)).entry(future); } catch (e) { err = e; }
    check("runner guard: a read of the late entry is rejected with record and both times", err && err.code === "look_ahead" && /ingested_at=/.test(err.message) && /decision_time=/.test(err.message), err && err.message);
  }

  // Model vs baselines on exactly the same universe and decision dates.
  const comparison = cmp.compareToBaselines(entries, s, fixtureModel, baselines, { min_events: 3, min_subjects: 10, resamples: 200, seed: 7 });
  const panelKeys = (m) => cmp.scorePanel(entries, s, m).map((r) => `${r.fold}|${r.subject}|${r.t}`).join();
  const modelKeys = panelKeys(fixtureModel);
  check("comparison: model and every baseline are scored on identical (fold, subject, decision) panels",
    baselines.every((b) => panelKeys(b) === modelKeys));
  const cell = comparison.cells[0];
  check("comparison: one complete cell with events and per-model abstention counts",
    comparison.cells.length === 1 && cell.status === "complete" && cell.counts.events > 0
    && Object.keys(cell.counts.abstentions).join() === "fixture.composite,baseline.liquidity@2,baseline.volatility@2,baseline.market_cap@2", cell && cell.counts);
  check("comparison: baseline ids and versions persist (id@version, pinned descriptor hash)",
    cell.comparisons.every((c) => pinned[c.baseline] === c.baseline_version) && cell.comparisons.length === 3);
  check("comparison: paired decisions exclude baseline abstentions (missing supply, stale depth) and never exceed the panel",
    cell.comparisons.every((c) => c.paired_decisions > 0 && c.paired_decisions <= cell.counts.subject_decisions)
    && cell.comparisons.find((c) => c.baseline === "baseline.market_cap@2").paired_decisions < cell.counts.subject_decisions);
  check("comparison: each result states its interval method and seed; reproducible on rerun",
    cell.comparisons.every((c) => /bootstrap/.test(c.interval.method) && c.interval.seed === 7)
    && JSON.stringify(cmp.compareToBaselines(entries, s, fixtureModel, baselines, { min_events: 3, min_subjects: 10, resamples: 200, seed: 7 })) === JSON.stringify(comparison));
  check("comparison: statements are historical and make no forecast", cell.comparisons.every((c) => /historical evaluation/.test(c.statement)));
  // The report itself carries the three baselines (#251), not only a separate comparison.
  const full = wf.runWalkForward(entries, { ...s, baselines, comparison: { min_events: 3, min_subjects: 10, resamples: 200, seed: 7 } });
  check("report: the three real baselines are embedded side by side with intervals, equal to a separate comparison",
    full.baselines.status === "compared" && full.publishable === true && JSON.stringify(full.baselines.cells) === JSON.stringify(comparison.cells) &&
    full.baselines.cells[0].comparisons.length === 3 && full.baselines.cells[0].comparisons.every((c) => c.interval.low !== null && c.interval.high !== null));
  check("report: without baselines it says they are missing and is not publishable", report.baselines.status === "missing" && report.publishable === false);
  check("report: adding baselines changes no model cell", JSON.stringify(full.folds) === JSON.stringify(report.folds) && full.report_version !== report.report_version);
  console.log("INFO  integrated run: " + cell.comparisons.map((c) => `${c.baseline} paired=${c.paired_decisions} diff=${c.difference == null ? "n/a" : c.difference.toFixed(3)} [${c.interval.low?.toFixed(3)}, ${c.interval.high?.toFixed(3)}] advantage=${c.advantage}`).join(" | ") + "  (synthetic; not a finding)");
  check(`events placed on day ${EVENT_DAY} for the worst quarter of planted outcomes`, eventSubjects.size === 14);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
