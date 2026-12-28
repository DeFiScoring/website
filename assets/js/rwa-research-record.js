/* DeFi Scoring – rwa-research-record.js
 *
 * Shared gate for the six curated RWA research modules (#128):
 * issuer-due-diligence, custody-por, legal-compliance, liquidity-redemption,
 * oracle-integrity, yield-risk-adjusted.
 *
 * It also draws the pages and follows the wallet's issuer (mount): the six
 * differ only in what they show for a record.
 *
 * What it enforces:
 *   • No default issuer. The issuer is the module's own choice (setIssuer
 *     or the chooser), else DefiRWAScore.activeIssuer, else null → "unassigned" state.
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
 *   • The page says once what it has. With no usable record there is one block
 *     for the whole page and no chooser; otherwise the chooser lists every
 *     issuer and only the usable ones can be picked. The same count goes to the
 *     provenance banner, which prints no review date when it is 0.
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

  /**
   * The issuers of a table whose record may be shown: dated, sourced, complete.
   * Counted from the table itself, so the page changes the day a record is dated.
   */
  function usableIssuers(table, required, now) {
    return Object.keys(table || {}).filter((k) => {
      const g = gate({ table, chosen: k, required, now });
      return g.ok && g.key === k;
    });
  }

  /** Tell the page's provenance banner how many records are usable (assets/js/rwa-provenance.js). */
  function publishUsable(page) {
    const banner = root.DefiRwaProvenance;
    if (banner && typeof banner.setUsableRecords === "function") {
      banner.setUsableRecords(page.id, usableIssuers(page.table, page.required).length);
    }
  }

  const STATE_TEXT = {
    issuer_unassigned: "No issuer is assumed. Choose one below to see its record.",
    no_research_record: "No research record for this issuer, so no score, grade or figure is shown.",
    record_undated: "The record for this issuer has no review date or source yet. It is under review, and nothing from it is shown until then.",
    record_incomplete: "The research record for this issuer is incomplete. The score is withheld; what is missing is listed below and is not filled from a default.",
  };
  // The same states on a page that shows facts and no score (page.facts, #544).
  const FACT_TEXT = {
    no_research_record: "No research record for this issuer, so nothing is shown.",
    record_incomplete: "The research record for this issuer is incomplete, so none of it is shown. What is missing is listed below.",
  };
  // The required fields of the six tables, in words.
  const FIELD_TEXT = {
    scoreBase: "base score", liquidityScoreBase: "base score", riskScoreBase: "base score", yieldScoreBase: "base score",
    metrics: "reliability metrics", attestationHistory: "attestation history",
    redFlags: "red flags", defaults: "defaults", trend12m: "twelve-month trend",
    registeredIn: "place of registration", identityChecks: "identity checks", transferRestrictions: "transfer restrictions",
    fireSaleRisk: "fire-sale risk", redemptionTimeline: "time to redeem", secondaryMarketVolume: "secondary-market volume",
    onChainLiquidity: "on-chain liquidity", redemptionHistory: "redemption history",
    latencyMs: "oracle latency", redemptionRisk: "redemption risk", failurePatterns: "oracle failures", freshnessHours: "NAV freshness",
    sharpeRatio: "Sharpe ratio", projectedDrawdown: "drawdown", riskCorrelation: "risk correlation",
    stressTestResults: "stress tests", yieldHistory: "yield history", correlationHistory: "correlation history",
  };
  /** The missing fields in words. One without a word is counted, not printed as it is called in the code. */
  function missingText(fields) {
    const known = fields.map((f) => FIELD_TEXT[f]).filter(Boolean), rest = fields.length - known.length;
    if (!rest) return known.join(", ");
    const other = (known.length ? "and " : "") + rest + (known.length ? " more" : "") + (rest === 1 ? " figure" : " figures");
    return known.length ? known.join(", ") + " " + other : other;
  }

  /**
   * One answer for the whole page when no issuer has a usable record, so a
   * reader does not have to try every issuer to find that out.
   */
  function noRecordsHtml(page) {
    const names = Object.keys(page.table || {});
    const said = {
      title: "No issuer has a dated research record yet",
      detail: "The records for this page are being reviewed. Until one has a review date and a source, " +
        (page.facts ? "nothing from it is shown." : "no score, grade or figure from it is shown."),
      action: { label: "See RWA market data", href: "/dashboard/rwa-asset-score/" },
    };
    const S = root.DefiStatus;
    return `
      <div class="defi-card" data-status="insufficient" data-reason="no_dated_records">
        <h2 class="defi-card__title" style="margin-top:0">${esc(page.title)}</h2>
        ${S ? S.block("insufficient", said) : `<p style="margin:0"><strong>${esc(said.title)}.</strong> ${esc(said.detail)}</p>`}
        <h3 id="rwa-tracked-${esc(page.id)}" style="margin:18px 0 8px;font-size:13px;font-weight:600">Issuers tracked on this page (${names.length})</h3>
        <ul aria-labelledby="rwa-tracked-${esc(page.id)}" data-rwa-tracked style="list-style:none;display:flex;flex-wrap:wrap;gap:8px;margin:0;padding:0">
          ${names.map((k) => `<li class="defi-chip">${esc(k)}</li>`).join("")}
        </ul>
      </div>`;
  }

  /**
   * The issuer chooser. Issuers whose record is under review stay in the list,
   * marked and disabled: they are tracked, but there is nothing to show for them.
   */
  function chooserHtml(page, g, usable) {
    const names = usable.concat(Object.keys(page.table || {}).filter((k) => !usable.includes(k)));
    const id = `rwa-issuer-${esc(page.id)}`;
    return `
      <div class="defi-form-group" style="flex:0 1 360px;text-align:left">
        <label for="${id}">Issuer</label>
        <select id="${id}" class="defi-select" style="min-height:44px" data-rwa-issuer-select>
          <option value="">Choose an issuer</option>
          ${names.map((k) => {
            const ready = usable.includes(k);
            return `<option value="${esc(k)}"${g.key === k ? " selected" : ""}${ready ? "" : " disabled"}>${esc(k)}${ready ? "" : " (under review)"}</option>`;
          }).join("")}
        </select>
      </div>`;
  }

  /** What the page shows when gate() is not ok: the page-level block, or this issuer's state with the chooser. */
  function stateHtml(page, g) {
    const usable = usableIssuers(page.table, page.required);
    if (!usable.length) return noRecordsHtml(page);
    const missing = g.missing && g.missing.length
      ? `<div style="margin-top:10px;font-size:12px;color:var(--defi-text-dim)">Missing: ${esc(missingText(g.missing))}</div>` : "";
    return `
      <div class="defi-card" style="text-align:center;padding:30px 20px" data-status="${esc(g.status)}" data-reason="${esc(g.reason)}">
        <h2 class="defi-card__title" style="margin-top:0">${esc(page.title)}</h2>
        <div style="font-size:32px;font-weight:800;margin-top:14px;color:var(--defi-text-dim)">${g.reason === "issuer_unassigned" ? "No issuer selected" : page.facts ? "No record to show" : "Not scored"}</div>
        ${g.issuer ? `<div style="margin-top:10px;font-size:13px">Issuer: <strong>${esc(g.issuer)}</strong></div>` : ""}
        <div style="margin-top:10px;font-size:12px;color:var(--defi-text-dim);line-height:1.6">${esc((page.facts && FACT_TEXT[g.reason]) || STATE_TEXT[g.reason] || g.reason)}</div>
        ${missing}
        <div style="display:flex;justify-content:center;margin-top:16px">${chooserHtml(page, g, usable)}</div>
      </div>`;
  }

  /** Shown above a rendered record: kind, date, source, staleness, and the chooser to move to another issuer. */
  function recordBanner(g, page) {
    const stale = g.status === "stale";
    return `
      <div class="defi-card" style="margin-bottom:12px;padding:12px 14px;font-size:12px;color:var(--defi-text-dim);display:flex;flex-wrap:wrap;gap:12px 24px;align-items:center;justify-content:space-between" data-label="${LABEL}" data-status="${esc(g.status)}">
        <div style="flex:1 1 280px;min-width:0;line-height:1.6;overflow-wrap:anywhere">
          Curated research · as of <strong style="white-space:nowrap">${esc(g.as_of)}</strong> · review by <strong style="white-space:nowrap">${esc(g.review_by)}</strong>
          · source: ${esc(g.source)}${stale ? ` · <strong style="color:#f5b042">stale: review date passed</strong>` : ""}
        </div>
        ${page ? chooserHtml(page, g, usableIssuers(page.table, page.required)) : ""}
      </div>`;
  }

  /**
   * The page is drawn again after a choice, which removes the control the
   * reader is on. Put focus back on the new one and say what changed.
   */
  function bindChooser(container, setIssuer) {
    if (!container || typeof container.querySelector !== "function") return;
    const sel = container.querySelector("[data-rwa-issuer-select]");
    if (!sel || !sel.addEventListener) return;
    sel.addEventListener("change", async () => {
      const chosen = sel.value || null;
      await setIssuer(chosen);
      const next = container.querySelector("[data-rwa-issuer-select]");
      if (next && typeof next.focus === "function") next.focus();
      const S = root.DefiStatus;
      if (S && root.document && root.document.body) {
        S.announce(root.document.body, chosen ? `Showing the research record for ${chosen}.` : "No issuer selected.");
      }
    });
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

  /** A part of the page failed. It says nothing about an issuer, so nothing here may read like a rating. */
  function failedHtml(page) {
    const said = { title: `${page.title} could not be shown`, action: { label: "Try again", attr: "data-rwa-retry" },
      detail: "Something on this page did not work. This says nothing about any issuer, and nothing was changed." };
    const S = root.DefiStatus;
    return `
      <div class="defi-card" data-status="unavailable" data-reason="render_failed">
        ${S ? S.block("error", said) : `<p style="margin:0"><strong>${esc(said.title)}.</strong> ${esc(said.detail)}</p>
        <button type="button" class="defi-btn defi-btn--ghost" ${said.action.attr}>${said.action.label}</button>`}
      </div>`;
  }

  /**
   * One research page: what it shows, the issuer it is about, and its result.
   * opts: { box: id of the container, key: module key of the report snapshot,
   *         show(container, g): draws a usable record and returns its score, or null when page.facts is set }
   */
  function mount(page, opts) {
    let issuer = null, byReader = false, last = null, wallet;

    async function render() {
      const container = root.document.getElementById(opts.box);
      if (!container) return;
      try {
        const g = gate({ table: page.table, chosen: issuer, required: page.required });
        publishUsable(page);
        let score = null;
        if (g.ok) score = opts.show(container, g);
        else container.innerHTML = stateHtml(page, g);
        bindChooser(container, choose);
        last = result(g, score);
        // Facts are not a score: the report lists such a page without a number.
        publish(opts.key, page.facts && g.ok ? Object.assign({}, last, { status: "insufficient", reason: "facts_only" }) : last);
      } catch (err) {
        console.warn("[" + page.id + "] render failed:", err);
        container.innerHTML = failedHtml(page);
        const retry = container.querySelector("[data-rwa-retry]");
        if (retry) retry.addEventListener("click", tryAgain);
        last = publish(opts.key, { status: "unavailable", issuer_id: null, value: null, reason: "render_failed", model_version: MODEL_VERSION });
      }
    }
    // "Try again" and "Refresh" are drawn anew with the page. The focus goes back
    // to the button that was pressed, or to what stands in its place.
    async function tryAgain(e) {
      const id = e && e.currentTarget && e.currentTarget.id;
      await render();
      const container = root.document.getElementById(opts.box), S = root.DefiStatus;
      const failed = container.querySelector("[data-rwa-retry]"), same = id && root.document.getElementById(id), next = same || failed || container;
      if (next === container) container.tabIndex = -1;
      next.focus();
      if (S) S.announce(root.document.body, failed ? page.title + " still could not be shown." : page.title + " is shown.");
    }

    function setIssuer(name) { issuer = name || null; byReader = false; return render(); }
    function choose(name) { issuer = name || null; byReader = Boolean(name); return render(); }

    function start() {
      if (!root.document.getElementById(opts.box)) return;
      render();
      root.addEventListener("defi:rwa:issuer", (e) => {
        // The wallet can answer long after the page: what the reader chose meanwhile stays.
        if (byReader) return;
        // A null issuer propagates: an unassigned asset score clears this module too (#121/#128).
        const next = issuerFromEvent(e);
        if (next !== issuer) { issuer = next; render(); }
      });
      // The script that knows the wallet comes after the modules.
      if (root.document.readyState === "complete") followWallet();
      else root.document.addEventListener("DOMContentLoaded", followWallet);
    }
    // For another wallet the choice starts again. The first answer about the session is no change.
    function followWallet() {
      const dw = root.DefiWallet;
      if (!dw || typeof dw.onPageWallet !== "function") return;
      dw.onPageWallet((now) => {
        if (now.status === "checking") return;
        if (wallet !== undefined && wallet !== now.wallet) byReader = false;
        wallet = now.wallet;
      });
    }

    // The modules bind render to their "Refresh" button, which hands over its click.
    return { render: (e) => (e && e.currentTarget ? tryAgain(e) : render()), setIssuer, result: () => last, start };
  }

  root.DefiRwaResearch = { LABEL, MODEL_VERSION, resolveIssuer, candidateIssuer, gate, usableIssuers, publishUsable,
    stateHtml, recordBanner, bindChooser, mount, result, publish, issuerFromEvent };
})(typeof window !== "undefined" ? window : globalThis);
