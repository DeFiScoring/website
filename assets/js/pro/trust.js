// assets/js/pro/trust.js
// ----------------------------------------------------------------------------
// Trust center, status history and safe recovery states (#820). Public and
// privacy-safe: no book, account or private scope ever appears. A reachable
// site with a stopped feed shows an interruption and the last verified time,
// and current scores are suppressed on cards, charts, badges and embeds.
// Missing health evidence is "unknown", never "operational", and never
// "paused" either: only a feed reported as stopped is described as paused.
//
//   publicStatus(health, { now })         → per-component state + suppress_current_scores
//   scoreDisplay(score, status)           → what a card/chart/badge/embed may show
//   correctionLink(result)                → replacement link and prior-copy limitation
//   RECOVERY_STATES                       reusable 403/404/offline/stale/rate-limited/unsupported/unavailable/superseded
//   recoveryFor(code, { returnTo })       → copy, primary action and a safe return path
// ----------------------------------------------------------------------------

import { safeReturn } from "./shell.js";

export const COMPONENTS = Object.freeze(["site", "price_feeds", "chain_reads", "scoring", "report_exports", "issued_reports"]);

/** health = { [component]: { state: ok|degraded|stopped, last_verified_at, since? } | undefined } */
export function publicStatus(health = {}, { now, staleAfterMs = 15 * 60e3 } = {}) {
  const comps = COMPONENTS.map((c) => {
    const h = health[c];
    if (!h || !h.last_verified_at) return { component: c, state: "unknown", label: "Unknown — no health evidence", last_verified_at: null };
    const stale = Date.parse(now) - Date.parse(h.last_verified_at) > staleAfterMs;
    if (h.state === "stopped") return { component: c, state: "interrupted", label: "Interrupted", since: h.since || null, last_verified_at: h.last_verified_at };
    if (stale) return { component: c, state: "unknown", label: "Unknown — health evidence is stale", last_verified_at: h.last_verified_at };
    return { component: c, state: h.state === "ok" ? "operational" : "degraded", label: h.state === "ok" ? "Operational" : "Degraded", last_verified_at: h.last_verified_at };
  });
  const feed = comps.find((c) => c.component === "price_feeds");
  const scoring = comps.find((c) => c.component === "scoring");
  const suppress = feed.state !== "operational" || scoring.state !== "operational";
  // Why current scores are suppressed. A stop or a degraded feed is known; with
  // no evidence the page can only say that it cannot tell.
  const pair = [feed, scoring];
  const cause = !suppress ? null : pair.some((c) => c.state === "interrupted") ? "interrupted" : pair.some((c) => c.state === "unknown") ? "unknown" : "degraded";
  const verified = pair.map((c) => c.last_verified_at).filter(Boolean).sort()[0] || null;
  const banner = {
    interrupted: `Current scores are paused. Last verified ${verified || "unknown"}.`,
    degraded: `Price feeds or scoring are degraded. Last verified ${verified || "unknown"}.`,
    unknown: "We have no current health evidence for price feeds or scoring, so this page cannot say whether current scores are up to date.",
  };
  return { generated_at: now, components: comps, suppress_current_scores: suppress, cause, banner: cause ? banner[cause] : null };
}

export function scoreDisplay(score, status) {
  if (status.suppress_current_scores) {
    return { show_value: false, text: status.cause === "interrupted" ? "Score paused — data interrupted" : status.cause === "degraded" ? "Score not shown — data degraded" : "Score not shown — data status unknown", dated: score?.as_of ? `Last verified score from ${score.as_of}` : null, surfaces: ["card", "chart", "badge", "embed"] };
  }
  if (!score || score.value == null) return { show_value: false, text: "No score" };
  return { show_value: true, text: String(score.value), as_of: score.as_of };
}

/** result = { replaced_by: snapshot id, asset_id } → the replacing rating record; without an asset_id, replaced_by is the asset. */
export function correctionLink(result) {
  if (!result.replaced_by) return null;
  const e = encodeURIComponent;
  return { replacement: result.asset_id ? `/research/rating/?id=${e(result.asset_id)}&snapshot=${e(result.replaced_by)}` : `/research/asset/?id=${e(result.replaced_by)}`,
    limitation: "Copies of the earlier result that were already shared or downloaded are not updated automatically.",
    corrected_at: result.corrected_at };
}

export const RECOVERY_STATES = Object.freeze({
  403: { title: "You don’t have access to this", body: "This page needs a permission your account doesn’t have.", action: "Go back" },
  404: { title: "Not found", body: "This page or item does not exist, or you can’t see it.", action: "Go back" },
  offline: { title: "You’re offline", body: "Local drafts are still available on this device. Nothing was sent.", action: "Retry" },
  stale: { title: "Data is out of date", body: "The figures shown are dated, not current.", action: "Refresh" },
  rate_limited: { title: "Too many requests", body: "Wait a moment and try again.", action: "Retry" },
  unsupported: { title: "Not supported", body: "This network, protocol or asset is not covered. Nothing is inferred about it.", action: "Go back" },
  unavailable: { title: "Temporarily unavailable", body: "This service is not available right now. Local exports still work.", action: "Retry" },
  superseded: { title: "A newer version exists", body: "This result was replaced. Open the replacement for current figures.", action: "Open replacement" },
  unknown: { title: "Status unknown", body: "We can’t confirm whether this is working.", action: "Retry" },
});

export function recoveryFor(code, { returnTo } = {}) {
  const s = RECOVERY_STATES[code] || RECOVERY_STATES.unknown;
  return { code: RECOVERY_STATES[code] ? String(code) : "unknown", ...s, return_to: safeReturn(returnTo) };
}
