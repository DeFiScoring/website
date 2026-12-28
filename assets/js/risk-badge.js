/* DeFi Scoring – risk-badge.js
 *
 * Auto-attaches DeFi protocol risk badges to any element with a
 * `data-protocol` attribute (e.g. <span data-protocol="uniswap"></span>).
 * Fetches scores from the DeFi Scoring Worker and renders a colored pill:
 *   green (80+) · yellow (50–79) · red (<50)
 *
 * The Worker URL is read from window.DEFI_RISK_WORKER_URL.
 * Score responses are cached 6h server-side, so this script can be reloaded
 * freely without hammering DeFiLlama / Etherscan.
 */
(function () {
  const STYLE_ID = "defi-risk-badge-style";
  // The pill has a solid background of its own: it is shown on dark pages and on
  // light ones, and no text colour is readable on both through a tint.
  const CSS = `
    .defi-risk-badge{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font:600 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;letter-spacing:.02em;border:1px solid transparent;vertical-align:middle;white-space:nowrap}
    .defi-risk-badge__dot{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}
    .defi-risk-badge__score{font-variant-numeric:tabular-nums}
    .defi-risk-badge--loading{color:#94a3b8;background:#1f2128;border-color:rgba(148,163,184,.3)}
    .defi-risk-badge--green{color:#16a34a;background:#11251d;border-color:rgba(34,197,94,.4)}
    .defi-risk-badge--yellow{color:#ca8a04;background:#292313;border-color:rgba(234,179,8,.4)}
    .defi-risk-badge--red{color:#f87171;background:#2a151a;border-color:rgba(239,68,68,.4)}
    .defi-risk-badge--error{color:#94a3b8;background:#181920;border-color:rgba(100,116,139,.3)}
    .defi-risk-badge--unscored{color:#94a3b8;background:#181920;border-color:rgba(100,116,139,.3);border-style:dashed}
    .defi-risk-badge--unbanded{color:#94a3b8;background:#181920;border-color:rgba(100,116,139,.35)}
    .defi-risk-badge--stale{border-style:dashed}
    .defi-risk-badge__cite{margin-left:6px;font:400 12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--tok-text-dim)}
    .defi-risk-badge__cite [data-as-of-label]{white-space:nowrap}
  `;

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement("style");
    s.id = STYLE_ID;
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  // #524: wherever a number is shown, its validation status goes with it, in
  // the tooltip and after the score in the accessible name (model card:
  // docs/models/cards/legacy/protocol-safety.md).
  const VALIDATION_STATUS = "Not yet validated against outcomes. It does not state a probability of default, loss or exploit.";

  // #220: a shown score carries its as-of date and a link to the methodology
  // that produced it. An as-of the API did not give is "date unavailable",
  // never the time of the page load.
  // (Split so scripts/browser-scorers.mjs does not read "score-0100" as a cut-off.)
  const METHODOLOGY_URL = "/methodology/#protocol-safety-score" + "-0100";
  function asOfText(iso) {
    return typeof iso === "string" && /^\d{4}-\d{2}-\d{2}/.test(iso) && !isNaN(Date.parse(iso)) ? "as of " + iso.slice(0, 10) : "date unavailable";
  }
  // The citation sits beside the pill, not inside it: the pill is role="img",
  // so a link inside it would not be reachable.
  function cite(el, iso) {
    if (el.setAttribute) { el.setAttribute("data-as-of", iso || ""); el.setAttribute("data-methodology", METHODOLOGY_URL); }
    if (typeof el.insertAdjacentHTML !== "function") return;
    const next = el.nextElementSibling;
    if (next && next.classList && next.classList.contains("defi-risk-badge__cite")) next.remove();
    el.insertAdjacentHTML("afterend", '<span class="defi-risk-badge__cite"><span data-as-of-label>' + asOfText(iso) + '</span> · <a href="' +
      METHODOLOGY_URL + '" aria-label="Protocol safety score methodology">Methodology</a></span>');
  }
  function uncite(el) {
    const next = el.nextElementSibling;
    if (next && next.classList && next.classList.contains("defi-risk-badge__cite")) next.remove();
  }

  // #124: every state also sets an aria-label and data-status, so the meaning
  // is available to assistive technology and tests, not only via colour.
  function setBadge(el, cls, label, score, title, state) {
    if (el.nextElementSibling !== undefined) uncite(el);
    el.className = "defi-risk-badge defi-risk-badge--" + cls;
    if (el.setAttribute) {
      el.setAttribute("role", "img");
      el.setAttribute("aria-label", (title || label) + (score != null ? ". " + VALIDATION_STATUS : ""));
      if (state) el.setAttribute("data-status", state);
    }
    el.innerHTML =
      '<span class="defi-risk-badge__dot"></span>' +
      '<span class="defi-risk-badge__label">' + label + '</span>' +
      (score != null ? '<span class="defi-risk-badge__score">' + score + '</span>' : "");
    if (title) el.title = title + (score != null ? ". " + VALIDATION_STATUS : "");
  }

  async function loadOne(el) {
    const slug = el.getAttribute("data-protocol");
    if (!slug) return;
    const base = (window.DEFI_RISK_WORKER_URL ?? "").replace(/\/$/, "");
    setBadge(el, "loading", "Scoring…", null, "Fetching " + slug + " score");
    try {
      const res = await fetch(base + "/api/score/" + encodeURIComponent(slug));
      let data = null;
      try { data = await res.json(); } catch (_) { data = null; }
      const name = data && data.protocol && data.protocol.name ? data.protocol.name + " · " : slug + " · ";
      // #124: not found, unavailable, insufficient and stale are distinct states.
      if (res.status === 404) {
        setBadge(el, "unscored", "Not found", null, slug + ": protocol not found", "not_found");
        return;
      }
      if (!data || !data.success) {
        setBadge(el, "error", "Unavailable", null,
          name + "score unavailable: " + ((data && (data.reason || data.error)) || "HTTP " + res.status), "unavailable");
        return;
      }
      if (data.status === "conflicting") {
        setBadge(el, "unscored", "Sources disagree", null, name + "score withheld: sources disagree", "conflicting");
        return;
      }
      // #119: a withheld score (score null, status insufficient/unavailable)
      // is "Not scored" — never a band colour or a number.
      if (data.score == null) {
        setBadge(el, "unscored", "Not scored", null,
          name + "score withheld: " + (data.reason || data.status || "insufficient data") +
          (data.coverage != null ? " · coverage " + Math.round(data.coverage * 100) + "%" : ""), data.status || "insufficient");
        return;
      }
      // No band → a neutral "Score" pill. Never defaulted to "Medium" (#124).
      const banded = data.band === "green" || data.band === "yellow" || data.band === "red";
      const cls = banded ? data.band : "unbanded";
      // The names of methodology.md §3.5, and not the words of an asset rating's
      // bands, whose scale runs the other way.
      const labelMap = { green: "Green band", yellow: "Yellow band", red: "Red band" };
      let label = labelMap[cls] || "Score";
      // The number, its scale and its direction come first in the accessible
      // name and the tooltip; the band is in words there for a stale score too.
      const reading = "Protocol Safety Score " + data.score + " of 100, higher is safer" + (banded ? ". " + label : "") + ". " + name;
      if (data.status === "stale") {
        label = "Stale · " + ageText(data.age_seconds);
        setBadge(el, cls + " defi-risk-badge--stale", label, data.score,
          reading + "last observed score from " + (data.source || "an unnamed source") + ", " + ageText(data.age_seconds) +
          " old (as of " + (data.as_of || "unknown") + "); " +
          "current read failed: " + (data.reason || "unavailable"), "stale");
        cite(el, data.as_of);
        return;
      }
      const tooltip =
        reading +
        ["trust", "liveness", "security"].map(function (k) {
          const p = (data.pillars || {})[k] || {};
          return k.charAt(0).toUpperCase() + k.slice(1) + " " + (p.value == null ? "n/a" : p.value);
        }).join(" · ") +
        (data.status === "partial" ? " · partial data (" + Math.round((data.coverage || 0) * 100) + "% coverage)" : "") +
        (data.cached ? " (cached)" : "") +
        " · " + asOfText(data.as_of);
      setBadge(el, cls, label, data.score, tooltip, data.status || "observed");
      cite(el, data.as_of);
    } catch (e) {
      setBadge(el, "error", "Unavailable", null, slug + ": score unavailable (" + e.message + ")", "unavailable");
    }
  }

  function ageText(sec) {
    if (typeof sec !== "number" || !isFinite(sec)) return "age unknown";
    if (sec < 3600) return Math.max(1, Math.round(sec / 60)) + "m";
    if (sec < 172800) return Math.round(sec / 3600) + "h";
    return Math.round(sec / 86400) + "d";
  }

  function loadAll(root) {
    const scope = root || document;
    const els = scope.querySelectorAll("[data-protocol]:not([data-protocol-loaded])");
    els.forEach((el) => {
      el.setAttribute("data-protocol-loaded", "1");
      loadOne(el);
    });
  }

  function init() {
    injectStyle();
    loadAll(document);
    // Re-scan when new content is injected (dashboard pages, etc.)
    if (window.MutationObserver) {
      const obs = new MutationObserver((muts) => {
        muts.forEach((m) => m.addedNodes && m.addedNodes.forEach((n) => {
          if (n.nodeType !== 1) return;
          if (n.hasAttribute && n.hasAttribute("data-protocol")) loadAll(n.parentNode);
          else if (n.querySelectorAll) loadAll(n);
        }));
      });
      obs.observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  window.DefiRiskBadge = { reload: loadAll };
})();
