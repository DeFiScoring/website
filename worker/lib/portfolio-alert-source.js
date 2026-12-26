/**
 * worker/lib/portfolio-alert-source.js — what a portfolio alert rule observes
 * (#227, #230): the stored look-through runs of one portfolio, as a dated
 * series. The rule itself is alert-rules-v1.js; delivery is not here.
 *
 *   portfolioState(result)                       one run as the two metrics read it
 *   portfolioHistory(db, userId, portfolioId)    [{ at, snapshot_id, state }], oldest first
 *   portfolioCurrent(db, userId, portfolioId)    { state, at, reason? }: the newest one
 *   portfolioSeriesRecorded(db)                  whether any run is stored
 *
 * One point per date. When a date has several runs, the last one stored is the
 * corrected record. Reads go through the portfolio's owner, so a rule that
 * names someone else's portfolio observes nothing.
 */
import * as D from "./decimal.js";
import { concentration } from "./lookthrough.js";
import { D1PortfolioStore } from "./portfolio-store-d1.js";

export const HISTORY_LIMIT = 120;

export function portfolioState(result) {
  const t = result.totals;
  const status = new Map(result.legs.map((l) => [l.position_id, l.status]));
  // Value that could not be looked through is not one exposure.
  const top = concentration(result, "underlying").rows.filter((r) => r.key !== "opaque").reduce((m, r) => (m === null || D.cmp(r.value, m) > 0 ? r.value : m), null);
  return {
    positions: status.size, unpriced: t.unpriced_count + t.unknown_count, unavailable: t.unavailable_count,
    stale: result.legs.some((l) => l.status === "stale"), valued: t.valued, top,
  };
}

export async function portfolioHistory(db, userId, portfolioId, { limit = HISTORY_LIMIT } = {}) {
  const store = new D1PortfolioStore(db);
  const { results } = await db.prepare(
    `SELECT r.id FROM portfolio_lookthrough_runs r JOIN portfolios p ON p.id = r.portfolio_id
      WHERE p.id = ? AND p.user_id = ? AND NOT EXISTS (SELECT 1 FROM portfolio_lookthrough_runs n
        WHERE n.portfolio_id = r.portfolio_id AND n.as_of = r.as_of AND (n.created_at, n.id) > (r.created_at, r.id))
      ORDER BY r.as_of DESC LIMIT ?`).bind(portfolioId, userId, limit).all();
  const out = [];
  for (const { id } of results.reverse()) {
    const r = await store.loadLookthroughRun(userId, id);
    if (r.ok) out.push({ at: r.run.as_of, snapshot_id: r.result.inputs.price_snapshot_id ?? id, state: portfolioState(r.result) });
  }
  return out;
}

export async function portfolioCurrent(db, userId, portfolioId) {
  const [last] = await portfolioHistory(db, userId, portfolioId, { limit: 1 });
  return last ? { state: last.state, at: last.at, snapshot_id: last.snapshot_id } : { state: null, at: null, reason: "portfolio_series_not_recorded" };
}

export async function portfolioSeriesRecorded(db) {
  return !!(await db.prepare("SELECT 1 AS x FROM portfolio_lookthrough_runs LIMIT 1").first());
}
