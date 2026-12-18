// assets/js/pro/inbox.js
// ----------------------------------------------------------------------------
// Risk inbox, loan detail and scenario-to-report (#810). The watchlist and the
// loan detail read the same scoped observation. Risk and data-quality queues
// sit side by side; a filter narrows what is shown but never the total, so the
// total can never look complete because a filter hid the gaps.
//
//   buildInbox(observations, { filter, sort, now })  → { risk[], data_quality[], counts, shown, complete }
//   parseShock("−15%" | "-15" | "-0.15")             → "-0.15" (decimal string) or null
//   stressPosition(obs, shock)                       → HF, buffer, threshold/breach; debt-free never ∞
//   comparisonDraft(obs, shocks, { book_id, cutoff }) revision input frozen with the active evidence
//   STRESS_PRESETS
// ----------------------------------------------------------------------------

import { dec, isDecimal } from "./canon.js";
import { lendingMetrics } from "./revision.js";

export const STRESS_PRESETS = Object.freeze([
  { id: "shock_10", label: "−10%", shock: "-0.10" },
  { id: "shock_15", label: "−15%", shock: "-0.15" },
  { id: "shock_20", label: "−20%", shock: "-0.20" },
  { id: "shock_30", label: "−30%", shock: "-0.30" },
]);

/**
 * observation = { id, label, status: assessed|missing|unsupported, source_state: live|outage,
 *   last_trusted_at, owner, changed?: bool, legs: [{ id, kind, value, liquidation_threshold, status, reason }] }
 */
export function buildInbox(observations, { filter = {}, sort = "attention", now } = {}) {
  const rows = observations.map((o) => {
    const outage = o.source_state === "outage";
    const m = !outage && o.status === "assessed" ? lendingMetrics(o.legs.map((l) => ({ ...l, market_id: o.id })))[0] : null;
    return {
      id: o.id, label: o.label, owner: o.owner || null, changed: !!o.changed,
      status: outage ? "source_outage" : o.status, reason: outage ? "source_outage" : o.reason || null,
      current: m && m.status !== "withheld" ? { health_factor: m.health_factor, ltv: m.ltv, buffer: m.buffer, no_debt: m.status === "no_debt" } : null,
      dated: o.last_observation ? { ...o.last_observation, label: `Last observed ${o.last_observation.at}` } : null,
      last_trusted_at: o.last_trusted_at || null,
      queue: o.status === "assessed" && !outage ? "risk" : "data_quality",
    };
  });
  const counts = { total: rows.length, assessed: rows.filter((r) => r.status === "assessed").length };
  counts.not_assessed = counts.total - counts.assessed;
  counts.label = `${counts.assessed} of ${counts.total} assessed`;
  let shown = rows;
  if (filter.status) shown = shown.filter((r) => r.status === filter.status);
  if (filter.owner) shown = shown.filter((r) => r.owner === filter.owner);
  if (filter.changed) shown = shown.filter((r) => r.changed);
  const hf = (r) => (r.current?.health_factor ? Number(r.current.health_factor) : Infinity);
  if (sort === "attention") shown = [...shown].sort((a, b) => hf(a) - hf(b) || (a.id < b.id ? -1 : 1));
  else if (sort === "last_trusted") shown = [...shown].sort((a, b) => String(a.last_trusted_at).localeCompare(String(b.last_trusted_at)));
  return {
    risk: shown.filter((r) => r.queue === "risk"),
    data_quality: shown.filter((r) => r.queue === "data_quality"),
    counts,
    shown: shown.length,
    filtered: shown.length !== rows.length,
    summary: shown.length !== rows.length ? `Showing ${shown.length} of ${rows.length}. ${counts.label} overall.` : counts.label,
    complete: counts.assessed === counts.total,
  };
}

export function parseShock(input) {
  if (input == null) return null;
  let s = String(input).trim().replace(/−/g, "-").replace(/\s+/g, "");
  const pct = s.endsWith("%");
  if (pct) s = s.slice(0, -1);
  if (s.startsWith("+")) s = s.slice(1);
  if (!isDecimal(s)) return null;
  const v = pct || dec.cmp(s.replace(/^-/, ""), "1") > 0 ? dec.div(s, "100", 6) : dec.norm(s);
  if (dec.cmp(v, "-1") < 0 || dec.cmp(v, "1") > 0) return null;
  return dec.norm(v);
}

export function stressPosition(obs, shock) {
  const [m] = lendingMetrics(obs.legs.map((l) => ({ ...l, market_id: obs.id })), { shock });
  if (!m) return { status: "no_lending_legs" };
  if (m.status === "withheld") return { status: "withheld", reason: m.reason, coverage: m.coverage.label };
  if (m.status === "no_debt") return { status: "no_debt", health_factor: null, display: "No debt — no liquidation risk from this shock", buffer: m.buffer };
  return {
    status: m.breach ? "scenario_breach" : m.at_threshold ? "at_threshold" : "above_threshold",
    health_factor: m.health_factor, buffer: m.buffer, ltv: m.ltv,
    display: m.breach ? `Scenario breach: HF ${m.health_factor}` : m.at_threshold ? `At liquidation threshold: HF ${m.health_factor}` : `HF ${m.health_factor}`,
  };
}

/** Freeze the active evidence and assumptions into a revision input. Live changes later do not touch it. */
export function comparisonDraft(obs, shocks, { book_id, cutoff, observed_at, evidence = [] }) {
  return JSON.parse(JSON.stringify({
    book_id, audience: "owner", currency: "USD", cutoff, observed_at: observed_at || cutoff,
    model: { id: "lending-hf", version: "1.0.0" },
    evidence,
    positions: obs.legs.map((l) => ({ ...l, market_id: obs.id, section: "lending",
      extension: { market: obs.id, collateral: "see legs", debt: "see legs", liquidation_threshold: l.liquidation_threshold ?? "n/a" } })),
    scenarios: shocks.map((s) => ({ id: s.id, shock: s.shock, label: s.label })),
    sections: ["summary", "loans", "scenarios", "coverage", "methodology"],
  }));
}
