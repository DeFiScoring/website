// #254 calibration worksheet: what a baseline would show, per class, before
// any objective is chosen. Definitions: docs/validation/operating-metrics.md
// §Calibration worksheet.
//
// Input is #247 request records: from the adapter, or from production once
// it is instrumented. The worksheet reports, for each (class, dataset):
//   - sample size, measurement gaps and coverage of the window;
//   - the realized latency distribution;
//   - attainment at each *candidate* freshness budget, as a table.
// The objective column is always null with a status. This module never
// picks a number: choosing one is a product and owner decision after a
// production baseline (#254). Below `min_samples` the row says
// "baseline_in_progress" and shows no attainment as a rate.
import { latencyByClass, ratio } from "./ops-metrics.js";

/**
 * records     #247 request records
 * window      { from, to }: ISO times; records outside the window are counted, not used
 * candidates  candidate freshness budgets in seconds (a sweep, not a choice)
 * min_samples minimum records per class before a rate is shown (an argument, pending #254)
 * source      "fixture" | "local_sample" | "production": stated on every row
 */
export function calibrationWorksheet(records, { window, candidates, min_samples, source }) {
  if (!["fixture", "local_sample", "production"].includes(source)) return { status: "refused", reason: "source_not_stated" };
  if (!Number.isInteger(min_samples) || min_samples < 1) return { status: "refused", reason: "min_samples_not_set" };
  const from = Date.parse(window.from), to = Date.parse(window.to);
  const inWin = records.filter((r) => { const t = Date.parse(r.served_at); return t >= from && t <= to; });
  const lat = latencyByClass(inWin);
  const rows = lat.map((g) => {
    const recs = inWin.filter((r) => r.class === g.class && r.dataset === g.dataset);
    const answered = recs.filter((r) => r.http_status >= 200 && r.http_status < 300);
    const ages = answered.filter((r) => r.observed_at).map((r) => (Date.parse(r.served_at) - Date.parse(r.observed_at)) / 1000);
    const enough = recs.length >= min_samples;
    return {
      class: g.class, dataset: g.dataset, source,
      sample_size: recs.length, answered: answered.length,
      measurement_gaps: { no_observation_time: answered.length - ages.length, latency_gaps: g.measurement_gaps },
      data_states: Object.fromEntries(["fresh", "stale", "partial", "failed", "null"].map((s) => [s, recs.filter((r) => String(r.data_state) === s).length])),
      serve_latency_s: g.serve_latency_s,
      attainment: candidates.map((budget_s) => ({
        candidate_budget_s: budget_s,
        within: ages.filter((a) => a <= budget_s).length,
        of: recs.length,
        // Gaps and failures count against attainment: unknown is not fresh.
        share: enough ? ratio(BigInt(ages.filter((a) => a <= budget_s).length), BigInt(recs.length), 4) : null,
      })),
      status: enough ? "baseline_complete_for_window" : "baseline_in_progress",
      objective: null,
      objective_status: "pending_owner_decision",
    };
  });
  return {
    status: "ok", source, window, min_samples, candidates,
    records_total: records.length, records_in_window: inWin.length, records_outside_window: records.length - inWin.length,
    rows,
    note: "Candidate budgets are a sweep for discussion, not objectives. No objective is set here.",
  };
}

/** Markdown rendering of the worksheet: the same numbers, nothing added. */
export function worksheetMarkdown(ws) {
  if (ws.status !== "ok") return `Worksheet refused: ${ws.reason}`;
  const lines = [
    `Source: **${ws.source}** · window ${ws.window.from} → ${ws.window.to} · min_samples ${ws.min_samples} · ${ws.records_in_window}/${ws.records_total} records in window`,
    "",
    `| Class / dataset | n | answered | no obs. time | fresh/stale/partial/failed/unknown | serve latency median / p90 / max (s) | ${ws.candidates.map((c) => `≤ ${c}s`).join(" | ")} | Status | Objective |`,
    `|---|---|---|---|---|---|${ws.candidates.map(() => "---|").join("")}---|---|`,
  ];
  for (const r of ws.rows) {
    const ds = r.data_states;
    lines.push(`| ${r.class} / ${r.dataset} | ${r.sample_size} | ${r.answered} | ${r.measurement_gaps.no_observation_time} | ${ds.fresh}/${ds.stale}/${ds.partial}/${ds.failed}/${ds.null} | ` +
      `${r.serve_latency_s.median ?? "—"} / ${r.serve_latency_s.p90 ?? "—"} / ${r.serve_latency_s.max ?? "—"} | ` +
      r.attainment.map((a) => (a.share === null ? `${a.within}/${a.of} (n too small)` : `${a.within}/${a.of} = ${a.share}`)).join(" | ") +
      ` | ${r.status} | pending owner decision |`);
  }
  lines.push("", ws.note);
  return lines.join("\n");
}
