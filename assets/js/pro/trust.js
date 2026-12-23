// assets/js/pro/trust.js
// ----------------------------------------------------------------------------
// Trust center, status history and safe recovery states (#820). Public and
// privacy-safe: no book, account or private scope ever appears. A reachable
// site with a stopped feed shows an interruption and the last verified time,
// and current scores are suppressed on cards, charts, badges and embeds.
// Missing health evidence is "unknown", never "operational".
//
//   publicStatus(health, { now })         → per-component state + suppress_current_scores
//   scoreDisplay(score, status)           → what a card/chart/badge/embed may show
//   correctionRows(entries)                → accepted corrections as dated lines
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
  return { generated_at: now, components: comps, suppress_current_scores: suppress,
    banner: suppress ? bannerFor([feed, scoring]) : null };
}

const NAME = { price_feeds: "price feeds", scoring: "scoring" };
// Says only what the evidence says: a stopped component is interrupted, and one
// with no evidence is not confirmed. Neither is a claim about other pages.
function bannerFor(comps) {
  const list = (state) => comps.filter((c) => c.state === state);
  const names = (cs) => cs.map((c) => NAME[c.component]).join(" and ");
  const last = (c) => (c.last_verified_at ? ` Last verified ${c.last_verified_at}.` : " No earlier check is recorded.");
  const out = [];
  for (const c of list("interrupted")) out.push(`Interrupted: ${NAME[c.component]}.${last(c)}`);
  for (const c of list("degraded")) out.push(`Degraded: ${NAME[c.component]}.${last(c)}`);
  const unknown = list("unknown");
  if (unknown.length) out.push(`We cannot confirm that ${names(unknown)} ${unknown.length > 1 || unknown[0].component === "price_feeds" ? "are" : "is"} working now.`);
  return out.join(" ");
}

/** Accepted corrections from GET /api/v1/corrections, newest first, as text. */
export function correctionRows(entries) {
  const value = (v) => (v && v.value != null ? `“${v.value}”` : "no value");
  return (entries || []).filter((e) => e.state === "accepted")
    .map((e) => ({ id: e.request_id, subject_id: e.subject_id, at: e.effective_at || e.recorded_at,
      text: `${String(e.field).replace(/_/g, " ")}: ${value(e.old_value)} replaced by ${value(e.new_value)}` }))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

export function scoreDisplay(score, status) {
  if (status.suppress_current_scores) {
    return { show_value: false, text: "Score paused — data interrupted", dated: score?.as_of ? `Last verified score from ${score.as_of}` : null, surfaces: ["card", "chart", "badge", "embed"] };
  }
  if (!score || score.value == null) return { show_value: false, text: "No score" };
  return { show_value: true, text: String(score.value), as_of: score.as_of };
}

export function correctionLink(result) {
  if (!result.replaced_by) return null;
  return { replacement: `/research/asset/?id=${encodeURIComponent(result.replaced_by)}`,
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
