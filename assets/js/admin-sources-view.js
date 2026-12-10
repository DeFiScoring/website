/* DeFiScoring – Admin: read-only sources and coverage view (#241, sections 2 and 3 read side)
 *
 * Pure renderers. Each takes data and returns an HTML string; none of them
 * renders a control. Inputs:
 *   - renderSources(rows, meta): rows from #430 aggregate() in
 *     worker/lib/source-monitor.js (contract version 2).
 *   - renderCoverage(body): the #397 GET /api/v1/coverage envelope, or its
 *     error body.
 *
 * Rules the renderers keep (asserted in test/admin-sources-view.mjs):
 *   - The four monitor questions stay in four separate columns: upstream
 *     state, data freshness, terms (licence), and whether the failure is our
 *     own rate budget. They are never folded into one colour.
 *   - A rate limit reads "Our rate budget", never "Failing".
 *   - Monitor-stale reads "Unknown", never OK.
 *   - An unknown licence reads "Terms unknown" and is never styled as OK.
 *   - Reasons are shown by code from an allowlist, with numbers only. Any
 *     upstream value carried in a reason (e.g. a wrong answer) is not echoed.
 *   - Coverage that is not available reads "Not available", never 0%.
 *   - A coverage read failure reads "Coverage cannot be read. This is not
 *     zero coverage." and echoes no server text.
 *   - All text is escaped. Fields that look like secrets or URLs are dropped.
 */

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
const e = escapeHtml;

const SECRET_KEY = /(secret|token|password|api[_-]?key|private[_-]?key|authorization|bearer|cookie|url)$/i;
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/_ref$/i.test(k)) { out[k] = v; continue; }
      if (SECRET_KEY.test(k)) continue;
      out[k] = redact(v);
    }
    return out;
  }
  return value;
}

function pill(kind, label) {
  return `<span class="pill pill--${e(String(kind || "unknown").replace(/[^a-z0-9_-]/gi, ""))}">${e(label)}</span>`;
}

// ---- sources (#430) -----------------------------------------------------------------

const STATE_LABEL = {
  ok: ["ok", "OK"],
  degraded: ["warn", "Degraded"],
  "rate-limited": ["budget", "Our rate budget"],
  failing: ["bad", "Failing"],
  misconfigured: ["bad", "Misconfigured"],
  "schema-drift": ["bad", "Schema drift"],
  diverging: ["bad", "Diverging"],
  "not-configured": ["off", "Not configured"],
  unknown: ["unknown", "Unknown"],
};
const DATA_LABEL = {
  observed: ["ok", "Fresh"],
  observed_zero: ["warn", "Observed zero"],
  stale: ["warn", "Stale data"],
  none: ["unknown", "No data"],
};
const ALERTING = new Set(["failing", "rate-limited", "misconfigured", "schema-drift", "diverging", "unknown"]);

// Reason codes the page may show, and how many numeric parts follow the code.
const REASONS = {
  licence_unknown: "Terms unknown",
  not_configured: "Not configured",
  monitor_not_run_recently: "Monitor has not run recently",
  no_results: "No probe results",
  schema_drift: "Response shape changed",
  wrong_answer: "Wrong answer from upstream",
  consecutive_failures: "Consecutive failures",
  intermittent: "Intermittent failure",
  slow: "Slow response",
  recovered_after_retry: "Recovered after retry",
  data_stale: "Data older than its budget",
  divergence_bp: "Diverges from its corroborating source",
};
const PROBE_ERRORS = new Set(["timeout", "network", "http_error", "rate_limited", "upstream_error", "malformed_body", "schema_drift", "wrong_answer"]);

/** One reason string from aggregate() → safe text. Upstream values are dropped; numbers and known error codes kept. */
export function reasonText(reason) {
  if (typeof reason !== "string") return "Other";
  const [code, ...rest] = reason.split(":");
  const label = REASONS[code];
  if (!label) return "Other";
  const parts = rest.join(":").split(/[:>,]/).filter((x) => /^\d+(ms|s)?$/.test(x) || PROBE_ERRORS.has(x));
  if (code === "wrong_answer" || code === "schema_drift") return label; // value or field names: not echoed
  return parts.length ? `${label} (${parts.join(", ").replace(/_/g, " ")})` : label;
}

function ageText(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "Unknown";
  const s = Math.round(ms / 1000);
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 3600)} h`;
}

export function renderSources(rows, { monitorLastRunAt = null, contract = null } = {}) {
  const list = redact(Array.isArray(rows) ? rows : []);
  if (!list.length) return `<section class="ds-sources" data-screen="sources"><h2>Sources</h2><p data-state="no_sources">No sources are registered with the monitor.</p></section>`;
  const body = list.map((r) => {
    const [sk, sl] = STATE_LABEL[r.state] || STATE_LABEL.unknown;
    const [dk, dl] = DATA_LABEL[r.data_status] || DATA_LABEL.none;
    const lic = r.licence == null || r.licence === "" || r.licence === "unknown"
      ? pill("unknown", "Terms unknown") : pill("recorded", String(r.licence).replace(/_/g, " "));
    const reasons = (r.reasons || []).map((x) => `<li>${e(reasonText(x))}</li>`).join("");
    const incident = ALERTING.has(r.state) ? (r.state === "rate-limited" ? "Yes: our rate budget" : "Yes") : "No";
    return `<tr data-source="${e(r.source_id)}" data-state="${e(STATE_LABEL[r.state] ? r.state : "unknown")}"><th scope="row">${e(r.source_id)}</th>`
      + `<td data-col="state">${pill(sk, sl)}</td>`
      + `<td data-col="data">${pill(dk, dl)}${r.data_age_ms != null ? `<br><small>Age ${e(ageText(r.data_age_ms))}</small>` : ""}</td>`
      + `<td data-col="licence">${lic}</td>`
      + `<td data-col="incident">${e(incident)}</td>`
      + `<td>${e(r.last_success || "Never")}</td><td>${e(r.consecutive_failures ?? 0)}</td>`
      + `<td>${reasons ? `<ul>${reasons}</ul>` : ""}</td></tr>`;
  }).join("");
  const ran = monitorLastRunAt ? `Monitor last ran ${e(monitorLastRunAt)}.` : "The monitor has not run.";
  return `<section class="ds-sources" data-screen="sources"><h2>Sources</h2>`
    + `<p class="ds-sources__note" role="note">Read-only. ${ran} Upstream state, data freshness and terms are separate questions with separate owners${contract ? ` (monitor contract ${e(contract)})` : ""}.</p>`
    + `<div class="ds-admin__table-wrap"><table class="ds-admin__table ds-sources__table"><thead><tr><th scope="col">Source</th><th scope="col">Upstream</th><th scope="col">Data</th><th scope="col">Terms</th><th scope="col">Incident</th><th scope="col">Last success</th><th scope="col">Failures in a row</th><th scope="col">Reasons</th></tr></thead><tbody>${body}</tbody></table></div></section>`;
}

// ---- coverage (#397 GET /api/v1/coverage) --------------------------------------------------

const COVERAGE_STATUS = {
  computed: "Computed",
  "not-available": "Not available",
  "partial-reference": "Partial reference",
  "stale-reference": "Stale reference",
  "not-applicable": "Not applicable",
};
const METRIC_LABEL = { entity: "Entities", entity_catalogued: "Catalogued entities", cap_weighted: "Cap-weighted" };

function pct(r) {
  if (r.status === "not-available" || r.status === "not-applicable") return null;
  if (typeof r.ratio !== "number" || !Number.isFinite(r.ratio)) return null;
  return `${(r.ratio * 100).toFixed(2)}%`;
}

export function renderCoverage(body, { httpStatus = 200 } = {}) {
  const p = redact(body || {});
  if (httpStatus >= 400 || p.error || !Array.isArray(p.data)) {
    const notFound = httpStatus === 404;
    return `<section class="ds-sources" data-screen="coverage"><h2>Coverage</h2><p class="ds-sources__warn" data-state="${notFound ? "not_found" : "unreadable"}">${notFound ? "No published snapshot with this id." : "Coverage cannot be read. This is not zero coverage."}</p></section>`;
  }
  if (!p.data.length) {
    const st = p.status === "empty" ? "empty" : "none_yet";
    return `<section class="ds-sources" data-screen="coverage"><h2>Coverage</h2><p data-state="${st}">${st === "empty" ? "This snapshot has no coverage rows." : "No coverage has been published yet."}</p></section>`;
  }
  const rows = p.data.map((r) => {
    const v = pct(r);
    const value = v == null ? `<strong data-value="not_available">${r.status === "not-applicable" ? "Not applicable" : "Not available"}</strong>` : `<strong data-value="present">${e(v)}</strong>`;
    const frac = v != null && r.numerator != null && r.denominator != null ? `<br><small>${e(r.numerator)} of ${e(r.denominator)}</small>` : "";
    const ref = r.reference ? `${e(r.reference.source || "Unknown")}${r.reference.as_of ? ` · ${e(r.reference.as_of)}` : ""} · ${r.reference.licence ? e(r.reference.licence) : "Terms unknown"}` : "";
    return `<tr data-status="${e(COVERAGE_STATUS[r.status] ? r.status : "unknown")}"><td>${e(r.snapshot_at || r.snapshot_id)}</td><td>${e(r.cohort)}</td><td>${e(r.chain === "*" ? "All chains" : r.chain)}</td><td>${e(METRIC_LABEL[r.metric] || r.metric)}</td><td>${value}${frac}</td><td>${e(COVERAGE_STATUS[r.status] || "Unknown")}${r.reason ? `<br><small>${e(r.reason)}</small>` : ""}</td><td>${ref}</td></tr>`;
  }).join("");
  return `<section class="ds-sources" data-screen="coverage"><h2>Coverage</h2>`
    + `<p class="ds-sources__note" role="note">Read-only. Rules ${e(p.policy_version || p.policyVersion || "unknown")}. A missing measure is shown as not available, never as 0%.</p>`
    + `<div class="ds-admin__table-wrap"><table class="ds-admin__table"><thead><tr><th scope="col">Snapshot</th><th scope="col">Cohort</th><th scope="col">Chain</th><th scope="col">Measure</th><th scope="col">Coverage</th><th scope="col">Status</th><th scope="col">Reference</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}
