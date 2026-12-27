/* DeFi Scoring – profiler.js
 *
 * Provides window.DefiProfiler.profile({ wallet, portfolio, target, target_profile_id })
 * which is what dashboard-risk.js calls when the user clicks "Run risk profile".
 *
 * Two modes:
 *   1. LOCAL  – runs only with a complete, priced allocation. Computes alignment score, concentration,
 *               limit-breach checks, and a deterministic textual summary
 *               from the actual portfolio + the chosen target profile.
 *   2. AI     – if window.DEFI_RISK_WORKER_URL is set (e.g. the deployed
 *               Cloudflare Worker URL), the local result is enriched with
 *               an AI-generated summary + 3-5 project recommendations.
 *               If the AI call fails or no URL is set, the local result
 *               is returned with source: "local".
 *
 * Result shape (consumed by dashboard-risk.js):
 *   {
 *     score: 0-100 or null,                       // alignment to target
 *     summary: string,
 *     recommendations: string[],          // bulletable text recs
 *     limit_breaches: string[],
 *     concentration: { [protocolName]: pctOfPortfolio },
 *     class_actual: { [classKey]: pctOfPortfolio },
 *     source: "ai" | "local",
 *   }
 *
 * Configure the AI Worker URL once on the page (or in dashboard.js):
 *   window.DEFI_RISK_WORKER_URL = "https://defiscoring-risk-profiler.<sub>.workers.dev";
 */
(function () {
  // _data/risk_profiles.yml, as the page carries it. dashboard-risk.js runs after this file.
  const el = typeof document !== "undefined" && document.getElementById("defi-risk-profiles");
  if (el) {
    const data = JSON.parse(el.textContent);
    window.DEFI_PROTOCOL_CLASSES = data.protocol_classes;
    window.DEFI_RISK_PROFILES = data.profiles;
  }

  function classOf(name) {
    const map = (window.DEFI_PROTOCOL_CLASSES) || {};
    return map[name] || "long_tail";
  }

  function classBreakdown(positions) {
    const total = positions.reduce((s, p) => s + (p.value_usd || 0), 0) || 1;
    const out = {};
    positions.forEach((p) => {
      const c = classOf(p.name);
      out[c] = (out[c] || 0) + (p.value_usd || 0) / total;
    });
    return { breakdown: out, total };
  }

  function concentrationByProtocol(positions) {
    const total = positions.reduce((s, p) => s + (p.value_usd || 0), 0) || 1;
    const out = {};
    positions.forEach((p) => {
      out[p.name] = (out[p.name] || 0) + ((p.value_usd || 0) / total) * 100;
    });
    return out;
  }

  function alignmentScore(actual, target) {
    // 100 - sum of absolute deltas (in pp), capped at 100. Lower drift = higher score.
    const keys = new Set([...Object.keys(actual), ...Object.keys(target)]);
    let drift = 0;
    keys.forEach((k) => { drift += Math.abs((actual[k] || 0) - (target[k] || 0)); });
    // drift is on 0..2 scale (sum of abs diffs of two prob distributions).
    const pct = Math.max(0, Math.min(100, 100 - (drift / 2) * 100));
    return Math.round(pct);
  }

  function checkLimits(actual, concentration, target, longTailPct) {
    const breaches = [];
    if (target.target) {
      const t = target.target;
      if (longTailPct > t.max_long_tail_pct) {
        breaches.push("Long-tail exposure " + longTailPct.toFixed(1) + "% exceeds target max " + t.max_long_tail_pct + "%");
      }
      Object.entries(concentration).forEach(([proto, pct]) => {
        if (pct > t.max_single_protocol_pct) {
          breaches.push(proto + " concentration " + pct.toFixed(1) + "% exceeds target max " + t.max_single_protocol_pct + "%");
        }
      });
    }
    return breaches;
  }

  // The one alignment table (#523): the label and class on the risk page and the
  // summary sentence here read the same rows. Highest floor first.
  const ALIGNMENT = [
    { label: "On target", cls: "defi-alignment--on-target", floor: 85,
      summary: (name, breaches) => "Your portfolio is closely aligned with the " + name + " target. " + (breaches.length ? "Address the listed limit breaches to stay on profile." : "Maintain current allocations and monitor for drift.") },
    { label: "Slight drift", cls: "defi-alignment--slight-drift", floor: 65,
      summary: (name) => "Slight drift from the " + name + " target. Consider rebalancing the most over-weighted asset class to tighten alignment." },
    { label: "Drifting", cls: "defi-alignment--drifting", floor: 40,
      summary: (name) => "Meaningful drift from the " + name + " target. Several class weights are out of band; rebalancing is recommended." },
    { label: "Off target", cls: "defi-alignment--off-target", floor: 0,
      summary: (name) => "Portfolio is significantly off the " + name + " target — large class-weight gaps and/or limit breaches. A structured rebalance is recommended." },
  ];
  function alignmentRow(score) {
    return ALIGNMENT.find((r) => score >= r.floor) || ALIGNMENT[ALIGNMENT.length - 1];
  }

  function localSummary(target, score, breaches) {
    return alignmentRow(score).summary(target.name || "selected", breaches);
  }

  function localRecommendations(target, actual, breaches) {
    const recs = [];
    const t = target.weights || {};
    const sorted = Object.keys(t).map((k) => ({ k, delta: (actual[k] || 0) - (t[k] || 0) }))
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    sorted.slice(0, 3).forEach((d) => {
      const pp = Math.round(Math.abs(d.delta) * 100);
      if (pp < 2) return;
      if (d.delta > 0) recs.push("Reduce " + d.k.replace(/_/g, " ") + " exposure by ~" + pp + " percentage points to match target.");
      else recs.push("Increase " + d.k.replace(/_/g, " ") + " allocation by ~" + pp + " percentage points to match target.");
    });
    breaches.slice(0, 2).forEach((b) => recs.push("Resolve breach: " + b));
    if (!recs.length) recs.push("Allocations are within tolerance. Monitor weekly and re-run when positions change.");
    return recs;
  }

  async function tryAi({ wallet, score, target, summary, breaches }) {
    const base = (window.DEFI_RISK_WORKER_URL ?? "").replace(/\/$/, "");
    const root = base || "/";
    const recentActivity = "Target profile: " + (target.name || "n/a") +
      " · Alignment score: " + score + "/100" +
      " · Limit breaches: " + (breaches.length ? breaches.join("; ") : "none");
    try {
      const res = await fetch(root, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          wallet,
          deFiScore: score,
          recentActivity,
        }),
      });
      if (!res.ok) throw new Error("Worker " + res.status);
      const data = await res.json();
      if (!data.success || !data.profile) throw new Error("Worker returned no profile");
      const recs = (data.profile.recommendations || []).map((r) => {
        if (typeof r === "string") return r;
        return (r.project || "Recommendation") + " (" + (r.riskLevel || "?") + " risk): " + (r.reason || "");
      });
      return {
        summary: data.profile.summary || summary,
        recommendations: recs.length ? recs : null,
      };
    } catch (e) {
      console.warn("AI Worker call failed, using local recommendations:", e.message);
      return null;
    }
  }

  // An allocation needs a measured, non-zero denominator. A partial scan,
  // native-only fallback or unpriced holding is not a complete distribution.
  // Use the current portfolio contract; an older payload with no completeness
  // evidence is insufficient for this browser-side diagnostic.
  function allocationProblem(portfolio) {
    if (window.DefiAuth && window.DefiAuth.isSessionExpired && window.DefiAuth.isSessionExpired()) return "session_ended";
    if (!portfolio || portfolio.partial || portfolio.unavailable || portfolio.stale ||
        ["partial", "stale", "unavailable"].includes(portfolio.status) ||
        portfolio.pricingStatus !== "complete" || portfolio.unpricedCount !== 0 ||
        !Array.isArray(portfolio.chains) || !portfolio.chains.length ||
        portfolio.chains.some(c => !c || c.error || (c.errors && c.errors.length)) ||
        !Array.isArray(portfolio.positions)) return "incomplete_portfolio";
    if (portfolio.positions.some(p => !p || p.price_status !== "priced" ||
        typeof p.value_usd !== "number" || !Number.isFinite(p.value_usd) || p.value_usd < 0)) return "incomplete_portfolio";
    const total = portfolio.positions.reduce((sum, p) => sum + p.value_usd, 0);
    return Number.isFinite(total) && total > 0 ? null : "no_priced_allocation";
  }

  async function profile({ wallet, portfolio, target, target_profile_id }) {
    const problem = allocationProblem(portfolio);
    if (problem) return {
      wallet, target_profile_id, score: null, unavailable: true, reason: problem,
      summary: problem === "session_ended" ? "Session ended. Sign in again to see your allocation."
        : problem === "no_priced_allocation" ? "No positive priced allocation; alignment is undefined."
        : "Complete, priced portfolio data is unavailable; alignment cannot be computed.",
      recommendations: [], limit_breaches: [], concentration: {}, class_actual: {}, source: null,
    };
    const positions = portfolio.positions;
    const { breakdown: actual } = classBreakdown(positions);
    const concentration = concentrationByProtocol(positions);

    const total = positions.reduce((s, p) => s + (p.value_usd || 0), 0) || 1;
    const longTailUsd = positions.reduce((s, p) => s + (classOf(p.name) === "long_tail" ? (p.value_usd || 0) : 0), 0);
    const longTailPct = (longTailUsd / total) * 100;

    const score = alignmentScore(actual, target.weights || {});
    const breaches = checkLimits(actual, concentration, target, longTailPct);
    const baseSummary = localSummary(target, score, breaches);
    const baseRecs = localRecommendations(target, actual, breaches);

    const ai = await tryAi({ wallet, score, target, summary: baseSummary, breaches });

    return {
      wallet,
      target_profile_id,
      score,
      summary: ai ? ai.summary : baseSummary,
      recommendations: ai && ai.recommendations ? ai.recommendations : baseRecs,
      limit_breaches: breaches,
      concentration,
      class_actual: actual,
      source: ai ? "ai" : "local",
    };
  }

  window.DefiProfiler = { profile, alignmentRow };
})();
