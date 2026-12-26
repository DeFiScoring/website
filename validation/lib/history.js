// Public model history, coverage history and revision log: record shapes,
// validators and a single renderer for API JSON and HTML tables (#252).
// Record contract: docs/validation/history-records.md.
//
// Pure. Pages and routes are #116/#108's; storage is the registry's (#176)
// and the snapshots' (#179). This module fixes what the records must satisfy
// and guarantees the page and the API are rendered from the same records.
import { contentHash } from "./canonical.js";

// Registry lifecycle words from #176 (worker/lib/model-registry.js in #276),
// and the public label each is shown with.
export const PERIOD_STATUS_LABEL = Object.freeze({
  shadow: "Shadow",
  canary: "Canary",
  active: "Current",
  retired: "Superseded",
  rolled_back: "Rolled back",
});
export const REVISION_REASONS = Object.freeze(["data_correction", "source_restatement", "model_rollback"]);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ── model history ─────────────────────────────────────────────────────────────

/**
 * Periods of one (subject_type, class) must tile the timeline from the first
 * dated period: each effective_to equals the next effective_from, no overlap,
 * exactly one open-ended period, and that one is "active". Periods whose dates
 * were never recorded are reported, not invented, and kept out of the tiling.
 */
export function checkTiling(periods) {
  const failures = [];
  const dated = periods.filter((p) => p.effective_from !== null);
  const undated = periods.length - dated.length;
  for (const p of dated) {
    if (!DATE_RE.test(p.effective_from) || (p.effective_to !== null && !DATE_RE.test(p.effective_to))) failures.push({ kind: "bad_date", version: p.version });
    if (p.effective_to !== null && p.effective_to <= p.effective_from) failures.push({ kind: "empty_or_negative_period", version: p.version });
    if (!(p.status in PERIOD_STATUS_LABEL)) failures.push({ kind: "unknown_status", version: p.version, status: p.status });
  }
  const s = dated.slice().sort((a, b) => (a.effective_from < b.effective_from ? -1 : 1));
  for (let i = 1; i < s.length; i++) {
    const prev = s[i - 1], cur = s[i];
    if (prev.effective_to === null) failures.push({ kind: "overlap_open_period", version: prev.version, next: cur.version });
    else if (prev.effective_to < cur.effective_from) failures.push({ kind: "gap", from: prev.effective_to, to: cur.effective_from });
    else if (prev.effective_to > cur.effective_from) failures.push({ kind: "overlap", a: prev.version, b: cur.version });
  }
  const open = s.filter((p) => p.effective_to === null);
  if (s.length && open.length !== 1) failures.push({ kind: "open_periods", count: open.length });
  if (open.length === 1 && open[0].status !== "active") failures.push({ kind: "open_period_not_active", version: open[0].version });
  return { ok: failures.length === 0, failures, dated: dated.length, undated };
}

/**
 * Validation summary for display. A report below the minimum, or none at all,
 * never yields a metric.
 */
export function validationSummary(report) {
  if (!report) return { status: "none", text: "No validation report yet" };
  const base = { data_range: report.data_range, event_count: report.event_count, model_version: report.model_version, report_hash: report.report_hash };
  if (report.status === "insufficient" || report.metric == null) return { ...base, status: "insufficient", text: "Insufficient: below the minimum event count; counts only" };
  return { ...base, status: "complete", metric: report.metric, text: `${report.metric.name}: ${report.metric.value} (horizon ${report.metric.horizon})` };
}

/** The summary with its data range and event count, as the tables show it. */
export function validationCell(report) {
  const v = validationSummary(report);
  return v.status === "none" ? v.text : `${v.text}. Data ${v.data_range}; ${v.event_count} events`;
}

/**
 * The wallet model's history (methodology.md §1.9, "Version history.", one
 * list item per version) as periods, without loss: each summary is the exact
 * text for its version, and an item that is not a version makes it lossy.
 * Effective dates were never recorded, so they are null with a reason.
 */
export function walletHistoryFromMethodology(methodologyText, currentVersion) {
  const lines = methodologyText.split("\n");
  const start = lines.findIndex((l) => l.startsWith("**Version history.**"));
  if (start < 0) return { ok: false, reason: "version_history_missing" };
  // The list is everything between the label and the next paragraph.
  let end = start + 1;
  while (end < lines.length && (!lines[end].trim() || /^(- |\s)/.test(lines[end]))) end++;
  const body = lines.slice(start + 1, end).filter((l) => l.trim()).join("\n");
  const parts = [...body.matchAll(/^- `(\d{4}\.\d{2})` — (.+)$/gm)];
  if (!parts.length) return { ok: false, reason: "version_history_empty" };
  const periods = parts.map(([, version, summary]) => ({
    subject_type: "wallet", class: "wallet", version,
    status: version === currentVersion ? "active" : "retired",
    effective_from: null, effective_to: null, effective_date_status: "not_recorded",
    summary: summary.trim(),
  }));
  const rebuilt = parts.map(([, v, s]) => `- \`${v}\` — ${s.trim()}`).join("\n");
  return { ok: true, periods, lossless: rebuilt === body, body };
}

// ── coverage history ──────────────────────────────────────────────────────────

/**
 * Every complete snapshot row: rated + withheld (all reasons) + excluded +
 * unranked = eligible. A failed crawl has no published snapshot: its counts
 * are unknown (null, with a reason), never zero, and it names the last
 * complete cohort that stayed published.
 */
export function checkCoverage(rows) {
  const failures = [];
  const complete = new Set(rows.filter((r) => r.status === "complete").map((r) => `${r.cohort}|${r.chain}|${r.snapshot_date}`));
  for (const r of rows) {
    const key = `${r.snapshot_date} ${r.cohort}/${r.chain}`;
    if (r.status === "complete") {
      const withheld = Object.values(r.withheld).reduce((s, n) => s + n, 0);
      const sum = r.rated + withheld + r.excluded + r.unranked;
      if (sum !== r.eligible) failures.push({ kind: "counts_do_not_sum", row: key, sum, eligible: r.eligible });
    } else if (r.status === "unknown") {
      if (["eligible", "rated", "excluded", "unranked"].some((k) => r[k] !== null)) failures.push({ kind: "unknown_row_has_counts", row: key });
      if (!r.reason) failures.push({ kind: "unknown_row_without_reason", row: key });
      if (!r.served_cohort_date || !complete.has(`${r.cohort}|${r.chain}|${r.served_cohort_date}`) || r.served_cohort_date >= r.snapshot_date) {
        failures.push({ kind: "no_last_complete_cohort", row: key, served: r.served_cohort_date });
      }
    } else failures.push({ kind: "unknown_status", row: key, status: r.status });
  }
  return { ok: failures.length === 0, failures };
}

// ── revision log ──────────────────────────────────────────────────────────────

/** Each revision keeps the superseded value and a reason; a rollback revision must point at a rolled-back period. */
export function checkRevisions(revisions, periods) {
  const failures = [];
  for (const r of revisions) {
    if (!("superseded_value" in r) || r.superseded_value === null || r.superseded_value === undefined) failures.push({ kind: "superseded_value_missing", id: r.revision_id });
    if (!REVISION_REASONS.includes(r.reason)) failures.push({ kind: "bad_reason", id: r.revision_id, reason: r.reason });
    if (!r.explanation) failures.push({ kind: "no_explanation", id: r.revision_id });
    if (r.reason === "model_rollback") {
      const p = periods.find((x) => x.version === r.rolled_back_version && x.status === "rolled_back");
      if (!p) failures.push({ kind: "rollback_not_in_model_history", id: r.revision_id, version: r.rolled_back_version });
    }
  }
  return { ok: failures.length === 0, failures };
}

// ── copy lint ─────────────────────────────────────────────────────────────────

const BANNED = [
  /\bguarantee[sd]?\b/i,
  /\brisk[- ]free\b/i,
  /\b(?:will|is going to|are going to)\s+(?:not\s+)?(?:default|fail|depeg|de-peg|collapse|lose|survive|recover)\b/i,
  /\b(?:predicts?|predicted|prediction)\b/i,
  /\b\d{1,3}(?:\.\d+)?%\s+(?:accurate|accuracy|hit rate|success rate)\b/i,
  /\b(?:forecasts?|forecasted)\b/i,
];
const ALLOWED_NEGATION = /\b(?:not|never|no|nor)\b[^.]{0,30}$/i;

/** Flags guarantee/forecast wording; a phrase negated just before ("not a forecast") is allowed. */
export function lintHistoryCopy(text) {
  const hits = [];
  for (const re of BANNED) {
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
    for (const m of text.matchAll(g)) {
      const before = text.slice(Math.max(0, m.index - 40), m.index);
      if (ALLOWED_NEGATION.test(before)) continue;
      hits.push({ phrase: m[0], at: m.index });
    }
  }
  return hits;
}

// ── one renderer for API and page ─────────────────────────────────────────────

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const show = (v, unknown = "Unknown") => (v === null || v === undefined ? unknown : String(v));

function table(caption, cols, rows) {
  const head = cols.map(([, label]) => `<th scope="col">${esc(label)}</th>`).join("");
  const body = rows.map((r) => "<tr>" + cols.map(([k]) => `<td data-field="${esc(k)}">${esc(r[k])}</td>`).join("") + "</tr>").join("");
  return `<table><caption>${esc(caption)}</caption><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/**
 * The API document and the HTML fragment come from the same display rows,
 * so a test can read the HTML back and compare it with the JSON.
 */
export function renderHistory({ periods, coverage, revisions, recording_started }) {
  const modelRows = periods.map((p) => ({
    subject: `${p.subject_type}/${p.class}`,
    version: p.version,
    status: PERIOD_STATUS_LABEL[p.status],
    effective_from: show(p.effective_from, p.effective_date_status === "not_recorded" ? "Not recorded" : "Unknown"),
    effective_to: p.effective_to === null && p.effective_from !== null ? "—" : show(p.effective_to, p.effective_date_status === "not_recorded" ? "Not recorded" : "Unknown"),
    summary: p.summary,
    validation: validationCell(p.validation_report),
  }));
  const coverageRows = coverage.map((r) => ({
    snapshot_date: r.snapshot_date,
    cohort: `${r.cohort}/${r.chain}`,
    eligible: show(r.eligible),
    rated: show(r.rated),
    withheld: r.withheld ? Object.entries(r.withheld).map(([k, n]) => `${k}: ${n}`).join("; ") || "0" : "Unknown",
    excluded: show(r.excluded),
    unranked: show(r.unranked),
    entity_coverage: show(r.entity_coverage),
    cap_weighted_coverage: show(r.cap_weighted_coverage),
    note: r.status === "unknown" ? `${r.reason}; last complete cohort ${r.served_cohort_date} still published` : "",
  }));
  const revisionRows = revisions.map((r) => ({
    revised_at: r.revised_at, snapshot_date: r.snapshot_date, subject: r.subject, field: r.field,
    superseded_value: show(r.superseded_value), new_value: show(r.new_value), reason: show(r.reason, "Not recorded"), explanation: r.explanation,
  }));
  const json = { recording_started, model_history: modelRows, coverage_history: coverageRows, revisions: revisionRows };
  const html = [
    `<p>Recording began ${esc(recording_started)}. Earlier history is not available.</p>`,
    table("Model history", [["subject", "Subject"], ["version", "Version"], ["status", "Status"], ["effective_from", "Effective from"], ["effective_to", "Effective to"], ["summary", "Change"], ["validation", "Validation"]], modelRows),
    table("Coverage history", [["snapshot_date", "Snapshot"], ["cohort", "Cohort"], ["eligible", "Eligible"], ["rated", "Rated"], ["withheld", "Withheld"], ["excluded", "Excluded"], ["unranked", "Unranked"], ["entity_coverage", "Entity coverage"], ["cap_weighted_coverage", "Cap-weighted coverage"], ["note", "Note"]], coverageRows),
    table("Revisions", [["revised_at", "Revised"], ["snapshot_date", "Snapshot"], ["subject", "Subject"], ["field", "Field"], ["superseded_value", "Superseded value"], ["new_value", "New value"], ["reason", "Reason"], ["explanation", "Why"]], revisionRows),
  ].join("\n");
  return { json, html, records_hash: contentHash(json) };
}

/** Read the HTML tables back into rows keyed by data-field (for the parity test). */
export function parseTables(html) {
  const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
  return [...html.matchAll(/<table><caption>([^<]*)<\/caption>[\s\S]*?<tbody>([\s\S]*?)<\/tbody><\/table>/g)].map(([, caption, body]) => ({
    caption: unesc(caption),
    rows: [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(([, tr]) => Object.fromEntries([...tr.matchAll(/<td data-field="([^"]+)">([\s\S]*?)<\/td>/g)].map(([, k, v]) => [unesc(k), unesc(v)]))),
  }));
}
