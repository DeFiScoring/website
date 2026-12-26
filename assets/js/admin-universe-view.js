/* DeFiScoring – Admin: read-only universe, coverage, licences and freshness view (#241)
 *
 * Pure renderers over the GET /api/admin/universe body
 * (worker/handlers/admin/universe-read.js, contract 1.0.0). Each returns an
 * HTML string; none renders a control, form or handler. The console is
 * read-only by owner decision (#244).
 *
 * Rules (asserted in test/admin-universe-view.mjs):
 *   - An unknown count reads "Unknown", never 0. A missing value reads
 *     "Not recorded".
 *   - The licence register (#195) is not built: the section says so and every
 *     basis field reads "Not recorded". A source without a licence reference
 *     names the missing field. No text says the terms were checked or met.
 *   - Freshness rows are printed as the evaluator returned them; this file
 *     compares nothing against a budget.
 *   - Coverage that is not available reads "Not available", never 0%.
 *   - A failed read keeps no server text. 401 reads "Sign in required", with a
 *     link; 403 and 404 read "Not found", never a sign-in prompt.
 *   - All text is escaped.
 */

import { escapeHtml, redact } from "./admin-sources-view.js";
// The shared accessible table (#535). A classic script that sets
// globalThis.DefiTable; imported here for that side effect.
import "./data-table.js";

export { escapeHtml, redact };
const e = escapeHtml;

export const UNKNOWN = "Unknown";
export const NOT_RECORDED = "Not recorded";

/** A count: a finite number as itself, anything else "Unknown". */
export function count(n) {
  return typeof n === "number" && Number.isFinite(n) ? String(n) : UNKNOWN;
}
/** A recorded value or "Not recorded". */
export function recorded(v) {
  return v == null || v === "" ? NOT_RECORDED : String(v);
}
export function when(t) {
  if (t == null || t === "") return NOT_RECORDED;
  const d = typeof t === "number" ? new Date(t) : new Date(String(t));
  return Number.isFinite(d.getTime()) ? d.toISOString().replace(".000Z", "Z") : NOT_RECORDED;
}
export function ageText(msv) {
  if (typeof msv !== "number" || !Number.isFinite(msv)) return UNKNOWN;
  const s = Math.round(msv / 1000);
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}
export function pill(kind, label) {
  return `<span class="pill pill--${e(String(kind || "unknown").replace(/[^a-z0-9_-]/gi, ""))}">${e(label)}</span>`;
}
/**
 * A static table through the shared module (#535): DefiTable owns the markup.
 *   id       table id, unique on the page
 *   title    caption
 *   columns  [{ key, label, cell(item) -> escaped html, rowHeader?, attrs? }]
 *   items    rows in API order
 *   rowAttrs(item) -> { name: raw value }   escaped by DefiTable
 * No column is sortable and no control is wired: the console is read-only.
 */
export function table(id, title, columns, items, rowAttrs) {
  return globalThis.DefiTable.html({
    id, className: `ds-admin__table ${id}`, caption: { title },
    columns: columns.map((c) => ({ ...c, sort: undefined })), rows: items, rowAttrs,
  });
}

/** Gate for a non-2xx answer. No server text is echoed. */
export function renderReadGate(status, { what = "This view" } = {}) {
  let key = "unavailable", title = "Service unavailable", msg = `${what} could not be loaded. This is not an empty result, and nothing has changed.`;
  if (status === 401) { key = "reauth"; title = "Sign in required"; msg = "You are not signed in, or your session has ended. Nothing has changed. After you sign in you come back here."; }
  else if (status === 403 || status === 404) { key = "not_found"; title = "Not found"; msg = "There is nothing here."; }
  return `<section class="ds-admin-read__gate" data-gate="${key}"><h2>${e(title)}</h2><p>${e(msg)}</p>${status === 401 ? '<p><a data-sign-in href="/account/?next=%2Fadmin%2F">Sign in</a></p>' : ""}</section>`;
}

const READ_ONLY = "Read-only. This console shows recorded data and changes nothing.";

// ---- 1. universe -------------------------------------------------------------------

const DECISION_LABEL = { included: "Included", unranked: "Unranked", excluded: "Excluded", pending: "Pending" };

function renderUniverseSection(s) {
  const head = `<h2>Universe</h2>`;
  if (!s || s.status === "unavailable") return `<section data-section="universe" data-state="unavailable">${head}<p>The universe registry cannot be read. Counts are unknown, not zero.</p></section>`;
  const c = s.counts || {};
  const counts = `<dl class="ds-admin-read__counts">`
    + [["Catalogued", c.catalogued], ["Included", c.included], ["Unranked", c.unranked], ["Excluded", c.excluded], ["Pending", c.pending], ["Pending corrections", s.pending_corrections]]
      .map(([k, v]) => `<dt>${e(k)}</dt><dd data-count="${e(k.toLowerCase().replace(/ /g, "_"))}">${e(count(v))}</dd>`).join("") + `</dl>`;
  const policy = `<p>Inclusion policy ${e(recorded(s.policy_version))}.</p>`;
  if (s.status === "empty") return `<section data-section="universe" data-state="empty">${head}${policy}<p>No assets are catalogued yet.</p></section>`;
  const queue = (s.queue || []).length ? table("ds-universe__queue", "Excluded and unranked subjects", [
    { key: "subject", label: "Subject", rowHeader: true, cell: (r) => e(r.subject_id) },
    { key: "decision", label: "Decision", cell: (r) => e(DECISION_LABEL[r.decision] || UNKNOWN) },
    { key: "reasons", label: "Reasons", cell: (r) => (r.reasons || []).length ? e(r.reasons.join(", ")) : NOT_RECORDED },
    { key: "class", label: "Class", cell: (r) => e(recorded(r.class)) },
    { key: "chains", label: "Chains", cell: (r) => (r.chains || []).length ? e(r.chains.join(", ")) : NOT_RECORDED },
    { key: "decided", label: "Decided", cell: (r) => e(when(r.decided_at)) },
    { key: "decided_by", label: "Decided by", cell: (r) => e(recorded(r.decided_by_kind)) },
    { key: "review_by", label: "Review by", cell: (r) => e(when(r.review_by)) },
  ], s.queue, (r) => ({ "data-decision": r.decision }))
    : `<p>No excluded or unranked subjects.</p>`;
  return `<section data-section="universe" data-state="populated">${head}${policy}${counts}<h3>Excluded and unranked</h3>${queue}</section>`;
}

// ---- 2. coverage -------------------------------------------------------------------

const METRIC_LABEL = { entity: "Entities", entity_catalogued: "Catalogued entities", cap_weighted: "Cap-weighted" };
const COVERAGE_STATUS = { computed: "Computed", "not-available": "Not available", "partial-reference": "Partial reference", "stale-reference": "Stale reference", "not-applicable": "Not applicable" };

/** A stored ratio (exact decimal string) as a percentage at the stored precision, or null. */
export function ratioPct(ratio) {
  if (ratio == null || ratio === "") return null;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(ratio));
  if (!m) return null;
  // ×100 by moving the decimal point: no float arithmetic on the stored value.
  const frac = (m[2] || "").padEnd(2, "0");
  const int = (m[1] + frac.slice(0, 2)).replace(/^0+(?=\d)/, "");
  const rest = frac.slice(2);
  return `${int}${rest ? "." + rest : ""}%`;
}

function coverageValue(r) {
  const v = r.status === "not-available" || r.status === "not-applicable" ? null : ratioPct(r.ratio);
  if (v == null) return `<strong data-value="not_available">${r.status === "not-applicable" ? "Not applicable" : "Not available"}</strong>`;
  const frac = r.numerator != null && r.denominator != null ? `<br><small>${e(r.numerator)} of ${e(r.denominator)}</small>` : "";
  return `<strong data-value="present">${e(v)}</strong>${frac}`;
}

function renderCohort(c) {
  if (c.status === "unavailable") return `<section data-cohort="${e(c.cohort)}" data-state="unavailable"><h3>${e(c.cohort)}</h3><p>This cohort's coverage cannot be read. This is not zero coverage.</p></section>`;
  const h = c.snapshot || {};
  const totals = `<dl class="ds-admin-read__counts">` + [["Catalogued", h.n_catalogued], ["Eligible", h.n_eligible], ["Ranked", h.n_ranked], ["Withheld", h.n_withheld], ["Excluded", h.n_excluded], ["Pending", h.n_pending]]
    .map(([k, v]) => `<dt>${e(k)}</dt><dd data-total="${e(k.toLowerCase())}">${e(count(v))}</dd>`).join("") + `</dl>`;
  const meta = `<p>Snapshot ${e(h.snapshot_id)} at ${e(when(h.snapshot_at))}, published ${e(when(h.published_at))}.</p>`;
  if (c.status === "empty") return `<section data-cohort="${e(c.cohort)}" data-state="empty"><h3>${e(c.cohort)}</h3>${meta}${totals}<p>This snapshot has no coverage rows.</p></section>`;
  const cid = String(c.cohort || "cohort").replace(/[^a-z0-9_-]/gi, "-");
  const rows = table(`ds-coverage__rows-${cid}`, `Coverage for ${c.cohort}`, [
    { key: "chain", label: "Chain", cell: (r) => e(r.chain === "*" ? "All chains" : r.chain) },
    { key: "measure", label: "Measure", cell: (r) => e(METRIC_LABEL[r.metric] || r.metric) },
    { key: "coverage", label: "Coverage", cell: coverageValue },
    { key: "status", label: "Status", cell: (r) => `${e(COVERAGE_STATUS[r.status] || UNKNOWN)}${r.reason ? `<br><small>${e(r.reason)}</small>` : ""}` },
    { key: "reference", label: "Reference", cell: (r) => r.reference ? `${e(recorded(r.reference.source))} · ${e(when(r.reference.as_of))} · ${r.reference.licence ? e(r.reference.licence) : "Terms not recorded"}` : "" },
  ], c.rows || [], (r) => ({ "data-chain": r.chain, "data-metric": r.metric, "data-status": COVERAGE_STATUS[r.status] ? r.status : "unknown" }));
  const withheld = (c.withheld || []).length
    ? table(`ds-coverage__withheld-${cid}`, `Withheld rows for ${c.cohort}`, [
      { key: "reason", label: "Withheld because", rowHeader: true, cell: (w) => e(recorded(w.reason)) },
      { key: "rows", label: "Rows", cell: (w) => e(count(w.count)) },
    ], c.withheld)
    : `<p>No rows withheld.</p>`;
  const trend = (c.trend || []).length ? table(`ds-coverage__trend-${cid}`, `${c.cohort} against the previous snapshot`, [
    { key: "measure", label: "Measure", rowHeader: true, cell: (t) => e(METRIC_LABEL[t.metric] || t.metric) },
    { key: "this", label: "This snapshot", cell: (t) => e(ratioPct(t.ratio) ?? "Not available") },
    { key: "previous", label: "Previous", cell: (t) => t.previous_snapshot_id ? e(ratioPct(t.previous_ratio) ?? "Not available") : "No earlier snapshot" },
  ], c.trend, (t) => ({ "data-metric": t.metric })) : "";
  return `<section data-cohort="${e(c.cohort)}" data-state="populated"><h3>${e(c.cohort)}</h3>${meta}${totals}`
    + rows
    + `<h4>Withheld rows</h4>${withheld}`
    + (trend ? `<h4>Against the previous snapshot</h4>${trend}` : "")
    + `</section>`;
}

function renderCoverageSection(s) {
  const head = `<h2>Coverage gaps</h2>`;
  if (!s || s.status === "unavailable") return `<section data-section="coverage" data-state="unavailable">${head}<p>Coverage cannot be read. This is not zero coverage.</p></section>`;
  if (s.status === "none_yet") return `<section data-section="coverage" data-state="none_yet">${head}<p>No snapshot has been published yet, so there is no coverage to show.</p></section>`;
  const partial = s.status === "partial" ? `<p data-state="partial">Some cohorts cannot be read: ${e((s.unavailable_cohorts || []).join(", "))}.</p>` : "";
  return `<section data-section="coverage" data-state="${e(s.status)}">${head}<p>Rules ${e(recorded(s.rules_version))}. A missing measure is shown as not available, never as 0%.</p>${partial}${(s.cohorts || []).map(renderCohort).join("")}</section>`;
}

// ---- 3. licences -------------------------------------------------------------------

const BASIS_LABEL = { terms_ref: "Terms reference", permitted_uses: "Permitted uses", attribution: "Attribution", review_date: "Review date", owner: "Owner", reviewed_by: "Reviewed by" };
const MISSING_LABEL = { licence_id: "licence reference (licence_id)", licence_register_entry: "licence register entry (#195)" };

function renderLicencesSection(s) {
  const head = `<h2>Source licences</h2>`;
  if (!s || s.status === "unavailable") return `<section data-section="licences" data-state="unavailable">${head}<p>The source list cannot be read.</p></section>`;
  const reg = s.register && s.register.status === "not_built"
    ? `<p data-register="not_built">The licence register (#195) has not been built. No licence basis is recorded for any source, so each field below reads "Not recorded". This page records what is known about each source's terms; it makes no statement about them.</p>`
    : `<p data-register="${e(s.register?.status || "unknown")}">Licence register status: ${e(recorded(s.register?.status))}.</p>`;
  if (s.status === "empty") return `<section data-section="licences" data-state="empty">${head}${reg}<p>No sources are registered.</p></section>`;
  const fields = Object.keys(BASIS_LABEL);
  const missingText = (r) => {
    const missing = (r.public_output_missing || []).map((m) => MISSING_LABEL[m] || m);
    return missing.length ? `Cannot be enabled. Missing: ${e(missing.join("; "))}` : "Nothing missing is recorded";
  };
  return `<section data-section="licences" data-state="populated">${head}${reg}`
    + table("ds-licences__table", "Source licences", [
      { key: "source", label: "Source", rowHeader: true, cell: (r) => e(r.name || r.source_id) },
      { key: "kind", label: "Kind", cell: (r) => e(recorded(r.kind)) },
      { key: "status", label: "Status", cell: (r) => e(recorded(r.status)) },
      { key: "licence_id", label: "Licence reference", attrs: { "data-col": "licence_id" }, cell: (r) => r.licence_id ? e(r.licence_id) : pill("unknown", NOT_RECORDED) },
      ...Object.keys(BASIS_LABEL).map((f) => ({ key: f, label: BASIS_LABEL[f], attrs: { "data-col": f }, cell: (r) => e(recorded(r.basis ? r.basis[f] : null)) })),
      { key: "public_output", label: "Public output", attrs: { "data-col": "public_output" }, cell: missingText },
    ], s.sources || [], (r) => ({ "data-source": r.source_id })) + `</section>`;
}

// ---- 4. freshness ------------------------------------------------------------------

const FRESHNESS_LABEL = {
  fresh: ["ok", "Within budget"],
  stale: ["warn", "Over its stale budget"],
  expired: ["bad", "Past its withhold budget"],
  "unknown-age": ["unknown", "Unknown: no as-of recorded"],
  "invalid-age": ["unknown", "Unknown: as-of is in the future"],
};

function renderFreshnessSection(s) {
  const head = `<h2>Data freshness</h2>`;
  if (!s || s.status === "unavailable") return `<section data-section="freshness" data-state="unavailable">${head}<p>Freshness cannot be read. This does not mean the data is fresh.</p></section>`;
  const label = (r) => FRESHNESS_LABEL[r.freshness] || ["unknown", UNKNOWN];
  const rows = table("ds-freshness__table", "Data freshness", [
    { key: "dataset", label: "Dataset", rowHeader: true, cell: (r) => e(r.dataset) },
    { key: "status", label: "Status", cell: (r) => pill(...label(r)) },
    { key: "as_of", label: "As of", cell: (r) => e(when(r.as_of)) },
    { key: "age", label: "Age", cell: (r) => e(r.age_ms == null ? UNKNOWN : ageText(r.age_ms)) },
    { key: "budget", label: "Stale / withhold after", cell: (r) => `${e(ageText(r.stale_after_ms))} / ${e(ageText(r.withhold_after_ms))}<br><small>${r.budget === "approved" ? "Approved" : "Provisional"}</small>` },
    { key: "owner_job", label: "Owner job", cell: (r) => e(recorded(r.owner_job)) },
    { key: "backlog", label: "Backlog", cell: (r) => e(r.backlog == null ? NOT_RECORDED : count(r.backlog)) },
    { key: "quarantined", label: "Quarantined inputs", cell: (r) => e(r.quarantined_inputs == null ? NOT_RECORDED : count(r.quarantined_inputs)) },
  ], s.rows || [], (r) => ({ "data-dataset": r.dataset, "data-freshness": FRESHNESS_LABEL[r.freshness] ? r.freshness : "unknown" }));
  const partial = s.status === "partial" ? `<p data-state="partial">Job history cannot be read, so as-of times are unknown.</p>` : "";
  return `<section data-section="freshness" data-state="${e(s.status)}">${head}<p>Evaluated ${e(when(s.evaluated_at))} by the shared freshness evaluator (registry ${e(recorded(s.registry_version))}). Budgets marked provisional are not yet approved.</p>${partial}`
    + rows + `</section>`;
}

// ---- page ---------------------------------------------------------------------------

export function renderUniverse(body, { httpStatus = 200 } = {}) {
  if (httpStatus >= 400 || !body || body.success !== true || !body.sections) return renderReadGate(httpStatus >= 400 ? httpStatus : 503, { what: "The universe view" });
  const s = redact(body.sections);
  return `<div class="ds-admin-read ds-universe" data-screen="universe"><p class="ds-admin-read__note" role="note">${READ_ONLY}</p>`
    + renderUniverseSection(s.universe) + renderCoverageSection(s.coverage) + renderLicencesSection(s.licences) + renderFreshnessSection(s.freshness) + `</div>`;
}
