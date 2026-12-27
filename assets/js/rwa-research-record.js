/* DeFi Scoring – rwa-research-record.js
 *
 * Shared gate for the six curated RWA research modules (#128):
 * issuer-due-diligence, custody-por, legal-compliance, liquidity-redemption,
 * oracle-integrity, yield-risk-adjusted.
 *
 * What it enforces:
 *   • No default issuer. The issuer is the module's own choice (setIssuer),
 *     else DefiRWAScore.activeIssuer, else null → "unassigned" state.
 *   • Exact resolution only. A name resolves to a curated key when it equals
 *     the key or one of the record's `aliases` (case- and space-insensitive).
 *     No substring matching in either direction.
 *   • No generic profile. An issuer with no record is `insufficient`
 *     ("no research record"): no score, grade, tier or metric.
 *   • Dated records only. A record is used only when it carries `as_of`,
 *     `review_by` (ISO dates) and `source`. Undated records are withdrawn
 *     (`insufficient`, reason `record_undated`) until research dates them.
 *     A record past `review_by` is `stale`: shown and flagged.
 *   • A record missing a required field is `partial`: the score is withheld
 *     and the missing fields are listed. Nothing is filled from a default.
 *   • Each module publishes a typed result to DefiRwaReport (#120):
 *     { status, issuer_id, value, as_of, source, label, reason, model_version }.
 *
 * Public: window.DefiRwaResearch
 */
(function (root) {
  "use strict";
  if (root.DefiRwaResearch) return;

  const LABEL = "curated_research";
  const MODEL_VERSION = "rwa-research-1";
  const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

  function norm(s) { return String(s == null ? "" : s).toLowerCase().replace(/\s+/g, " ").trim(); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }
  function dateMs(s) {
    if (typeof s !== "string" || !ISO_DATE.test(s)) return null;
    const t = Date.parse(s + "T00:00:00Z");
    return isNaN(t) ? null : t;
  }

  /** Exact (normalised) match on the key or the record's aliases. Never a substring. */
  function resolveIssuer(table, name) {
    const n = norm(name);
    if (!n || !table) return null;
    for (const k of Object.keys(table)) {
      if (norm(k) === n) return k;
      const aliases = table[k] && Array.isArray(table[k].aliases) ? table[k].aliases : [];
      if (aliases.some((a) => norm(a) === n)) return k;
    }
    return null;
  }

  function candidateIssuer(chosen) {
    if (chosen) return String(chosen);
    const s = root.DefiRWAScore;
    return s && s.activeIssuer ? String(s.activeIssuer) : null;
  }

  /**
   * gate({ module, title, table, chosen, required, now })
   * → { ok: true, key, record, status: "observed"|"stale", as_of, review_by, source }
   *   { ok: false, status, reason, issuer, missing? }
   */
  function gate(opts) {
    const now = typeof opts.now === "number" ? opts.now : Date.now();
    const issuer = candidateIssuer(opts.chosen);
    if (!issuer) return { ok: false, status: "insufficient", reason: "issuer_unassigned", issuer: null, key: null };
    const key = resolveIssuer(opts.table, issuer);
    if (!key) return { ok: false, status: "insufficient", reason: "no_research_record", issuer, key: null };
    const rec = opts.table[key];
    const asOf = dateMs(rec.as_of), reviewBy = dateMs(rec.review_by);
    const hasSource = typeof rec.source === "string" && rec.source.trim().length > 0;
    if (asOf == null || reviewBy == null || !hasSource) {
      return { ok: false, status: "insufficient", reason: "record_undated", issuer, key };
    }
    const missing = (opts.required || []).filter((f) => rec[f] == null || (typeof rec[f] === "number" && !isFinite(rec[f])));
    const dated = { issuer, key, record: rec, as_of: rec.as_of, review_by: rec.review_by, source: rec.source };
    if (missing.length) return Object.assign({ ok: false, status: "partial", reason: "record_incomplete", missing }, dated);
    const stale = reviewBy < now;
    return Object.assign({ ok: true, status: stale ? "stale" : "observed", reason: stale ? "review_expired" : null }, dated);
  }

  const STATE_TEXT = {
    issuer_unassigned: "No issuer selected. Nothing is assumed: choose an issuer below, or select an asset on the RWA Asset Score page.",
    no_research_record: "No research record for this issuer. No score, grade, tier or metric is shown.",
    record_undated: "The research record for this issuer has no review date or source reference, so it is withdrawn until research reviews it. No score, grade, tier or metric is shown.",
    record_incomplete: "The research record for this issuer is incomplete. The score is withheld; the missing fields are listed below and are not filled from a default.",
  };

  // The same states on a page that shows facts and no score (#544).
  const FACT_TEXT = {
    no_research_record: "No research record for this issuer. Nothing is shown.",
    record_undated: "The research record for this issuer has no review date or source reference, so it is withdrawn until research reviews it.",
    record_incomplete: "The research record for this issuer is incomplete, so none of it is shown. The missing fields are listed below.",
  };

  /** The card shown instead of numbers when gate() is not ok. */
  function stateHtml(title, g, table, { scored = true } = {}) {
    const keys = Object.keys(table || {});
    const chooser = keys.length
      ? `<div style="margin-top:14px"><label style="font-size:12px;color:var(--defi-text-dim)">Choose an issuer:
           <select data-rwa-issuer-select style="margin-left:6px"><option value="">—</option>
             ${keys.map((k) => `<option value="${esc(k)}"${g.key === k ? " selected" : ""}>${esc(k)}</option>`).join("")}
           </select></label></div>`
      : "";
    const missing = g.missing && g.missing.length
      ? `<div style="margin-top:10px;font-size:12px;color:var(--defi-text-dim)">Unavailable: ${g.missing.map(esc).join(", ")}</div>` : "";
    return `
      <div class="defi-card" style="text-align:center;padding:30px 20px" data-status="${esc(g.status)}" data-reason="${esc(g.reason)}">
        <div class="defi-card__title">${esc(title)}</div>
        <div style="font-size:32px;font-weight:800;margin-top:14px;color:var(--defi-text-dim)">${g.reason === "issuer_unassigned" ? "No issuer selected" : scored ? "Not scored" : "No record to show"}</div>
        ${g.issuer ? `<div style="margin-top:10px;font-size:13px">Issuer: <strong>${esc(g.issuer)}</strong></div>` : ""}
        <div style="margin-top:10px;font-size:12px;color:var(--defi-text-dim);line-height:1.6">${esc(scored ? STATE_TEXT[g.reason] || g.reason : (FACT_TEXT[g.reason] || STATE_TEXT[g.reason]))}</div>
        ${missing}${chooser}
      </div>`;
  }

  /** Label shown above a rendered record: kind, date, source, and staleness. */
  function recordBanner(g) {
    const stale = g.status === "stale";
    return `
      <div class="defi-card" style="margin-bottom:12px;padding:10px 14px;font-size:12px;color:var(--defi-text-dim)" data-label="${LABEL}" data-status="${esc(g.status)}">
        Curated research (${LABEL}) · as of <strong>${esc(g.as_of)}</strong> · review by <strong>${esc(g.review_by)}</strong>
        · source: ${esc(g.source)}${stale ? ` · <strong style="color:#f5b042">stale: review date passed</strong>` : ""}
      </div>`;
  }

  function bindChooser(container, setIssuer) {
    if (!container || typeof container.querySelector !== "function") return;
    const sel = container.querySelector("[data-rwa-issuer-select]");
    if (sel && sel.addEventListener) sel.addEventListener("change", () => setIssuer(sel.value || null));
  }

  /** Typed result for the report snapshot. value only when the record was used. */
  function result(g, score) {
    const used = g.ok && typeof score === "number" && isFinite(score);
    return {
      status: used ? g.status : (g.status === "partial" ? "insufficient" : g.status),
      issuer_id: g.key || null,
      issuer: g.issuer || null,
      value: used ? score : null,
      score: used ? score : null,
      as_of: g.as_of || null,
      source: g.source || null,
      label: g.key && g.as_of ? LABEL : null,
      reason: used ? (g.reason || null) : g.reason,
      missing: g.missing || null,
      model_version: MODEL_VERSION,
    };
  }

  function publish(moduleKey, res) {
    const report = root.DefiRwaReport;
    if (report && typeof report.publishModule === "function") {
      try { report.publishModule(moduleKey, res); } catch (_) {}
    }
    return res;
  }

  /** The issuer carried by a defi:rwa:issuer event (null when unassigned). */
  function issuerFromEvent(e) { return e && e.detail && e.detail.issuer ? String(e.detail.issuer) : null; }

  root.DefiRwaResearch = { LABEL, MODEL_VERSION, resolveIssuer, candidateIssuer, gate, stateHtml, recordBanner,
    bindChooser, result, publish, issuerFromEvent };
})(typeof window !== "undefined" ? window : globalThis);
