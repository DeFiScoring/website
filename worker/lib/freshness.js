// worker/lib/freshness.js — freshness budgets per dataset and the ONE place
// they are compared (#146).
// ----------------------------------------------------------------------------
// Every dataset the product serves has a registry row: expected cadence, a
// `stale_after_ms` (served, labelled stale), a `withhold_after_ms` (expired:
// withheld from scores and ranks, shown as unavailable with its last as-of),
// the job that refreshes it and what the user sees.
//
// `freshness(dataset, asOf, now)` is the only comparison against these
// thresholds anywhere in the worker; test/freshness.mjs enforces that.
//
// Numbers: no dataset has a measured-and-approved budget yet. Each row is
// marked `approved: false` and carries a provisional value derived from the
// existing code (cron cadence or cache TTL, cited in `basis`) until the
// baseline report attached to #146 is approved. Evaluation reports
// `budget: "provisional"` for those rows so a consumer can say so.
// ----------------------------------------------------------------------------

export const FRESHNESS_REGISTRY_VERSION = "2";

// Evaluation results.
export const FRESHNESS = Object.freeze({
  FRESH: "fresh",
  STALE: "stale",           // served, labelled, excluded from nothing
  EXPIRED: "expired",       // withheld from scores/ranks; last as-of shown
  UNKNOWN_AGE: "unknown-age", // no usable as_of: treated as expired
  INVALID_AGE: "invalid-age", // as_of in the future beyond clock skew: treated as expired
});

// Mapping onto the #119 data-status vocabulary (docs/data-status.md,
// STATUS_VERSION "1"): `fresh` leaves the value's own status as it is.
export const STATUS_FOR = Object.freeze({
  [FRESHNESS.FRESH]: null,
  [FRESHNESS.STALE]: "stale",
  [FRESHNESS.EXPIRED]: "unavailable",
  [FRESHNESS.UNKNOWN_AGE]: "unavailable",
  [FRESHNESS.INVALID_AGE]: "unavailable",
});

export const CLOCK_SKEW_MS = 5 * 60 * 1000;

const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;

export const DATASETS = Object.freeze({
  wallet_score: {
    owner_job: "rescore", owner_issue: "#143",
    cadence_ms: 20 * HOUR, stale_after_ms: 2 * DAY, withhold_after_ms: 14 * DAY, approved: false,
    basis: "RESCORE_MIN_AGE_HOURS default 20 h (worker/handlers/rescore.js); stale after two missed cycles",
    consequence: "score shown with its age; past withhold the trend/score_change alert does not fire on it",
  },
  price_observation: {
    owner_job: "request-time (prices.js)", owner_issue: "#160",
    cadence_ms: 1 * MIN, stale_after_ms: 15 * MIN, withhold_after_ms: 6 * HOUR, approved: false,
    basis: "PRICE_TTL 60 s (worker/lib/prices.js)",
    consequence: "holding listed as unpriced past withhold; excluded from totals",
  },
  supply_observation: {
    owner_job: "asset-ingestion", owner_issue: "#144",
    cadence_ms: 1 * DAY, stale_after_ms: 2 * DAY, withhold_after_ms: 7 * DAY, approved: false,
    basis: "no ingestion job yet (#144); daily cadence assumed",
    consequence: "capitalization withheld past withhold",
  },
  protocol_catalog: {
    owner_job: "request-time (protocols.js)", owner_issue: "#116",
    cadence_ms: 1 * HOUR, stale_after_ms: 6 * HOUR, withhold_after_ms: 3 * DAY, approved: false,
    basis: "CATALOG_CACHE_TTL 3600 s (worker/lib/protocols.js)",
    consequence: "protocol metrics labelled stale; withheld from risk scores past withhold",
  },
  governance_votes: {
    owner_job: "request-time (score.js Snapshot read)", owner_issue: "#119",
    cadence_ms: 1 * DAY, stale_after_ms: 3 * DAY, withhold_after_ms: 14 * DAY, approved: false,
    basis: "read per scan; daily is the re-score cadence",
    consequence: "governance pillar contributes nothing past withhold",
  },
  sanctions_list: {
    owner_job: "sanctions-refresh", owner_issue: "#116",
    cadence_ms: 1 * DAY, stale_after_ms: 48 * HOUR, withhold_after_ms: 7 * DAY, approved: false,
    basis: "daily 03:17 cron; sanctions.js status reads this row (exactly 48 h is fresh; inclusive budget, #759)",
    consequence: "screening shows the list age; past withhold the seed floor is the only list",
  },
  provider_listing: {
    owner_job: "reconcile-registry", owner_issue: "#154",
    cadence_ms: 1 * DAY, stale_after_ms: 2 * DAY, withhold_after_ms: 7 * DAY, approved: false,
    basis: "daily 03:17 cron (worker/index.js); stale after two missed runs",
    consequence: "an old listing is not compared with the registry; the crosswalk coverage names its age",
  },
  nft_floor: {
    owner_job: "request-time (nft.js)", owner_issue: "#141",
    cadence_ms: 5 * MIN, stale_after_ms: 1 * HOUR, withhold_after_ms: 1 * DAY, approved: false,
    basis: "NFT_CACHE_TTL 300 s (worker/lib/nft.js)",
    consequence: "floor value excluded from totals past withhold",
  },
  rwa_dossier_review: {
    owner_job: "manual review", owner_issue: "#120",
    cadence_ms: 90 * DAY, stale_after_ms: 120 * DAY, withhold_after_ms: 365 * DAY, approved: false,
    basis: "curated dossier reviewed_at (test/rwa-provenance.mjs); quarterly review assumed",
    consequence: "dossier labelled overdue for review; past withhold its rating is withheld",
  },
});

export function budgetFor(dataset) {
  const b = DATASETS[dataset];
  // A dataset without a budget is a bug, not "fresh": fail loudly so CI
  // catches it (state `budget-unset` in the contract).
  if (!b) throw new Error(`freshness: no budget registered for dataset "${dataset}" (budget-unset)`);
  return b;
}

// How long a value of this dataset may still be served (as `stale`), in
// seconds: the withhold budget. For KV TTLs and the `stale_budget_seconds`
// label, so callers never read the budget fields themselves.
export function withholdSeconds(dataset) {
  return Math.floor(budgetFor(dataset).withhold_after_ms / 1000);
}

function toMs(asOf) {
  if (asOf == null || asOf === "") return null;
  if (typeof asOf === "number") return Number.isFinite(asOf) ? asOf : null;
  if (asOf instanceof Date) return Number.isFinite(asOf.getTime()) ? asOf.getTime() : null;
  if (typeof asOf === "string") {
    const t = Date.parse(asOf);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/**
 * Evaluate one value's freshness.
 *   dataset — a key of DATASETS
 *   asOf    — unix ms, Date or ISO-8601 string the value describes
 *   now     — unix ms (injectable for tests)
 * Returns { dataset, freshness, status, age_ms, as_of, stale_after_ms,
 *           withhold_after_ms, budget: "approved" | "provisional", usable }.
 * Boundaries: the freshness budget is inclusive (owner decision, #759,
 * 2026-12-16): age <= stale_after is fresh; stale_after < age <
 * withhold_after is stale; age >= withhold_after is expired.
 */
export function freshness(dataset, asOf, now = Date.now()) {
  const b = budgetFor(dataset);
  const t = toMs(asOf);
  const base = {
    dataset,
    as_of: t == null ? null : new Date(t).toISOString(),
    stale_after_ms: b.stale_after_ms,
    withhold_after_ms: b.withhold_after_ms,
    budget: b.approved ? "approved" : "provisional",
  };
  let f, age = null;
  if (t == null) f = FRESHNESS.UNKNOWN_AGE;
  else {
    age = now - t;
    if (age < -CLOCK_SKEW_MS) f = FRESHNESS.INVALID_AGE;
    else {
      const a = Math.max(0, age);
      f = a <= b.stale_after_ms ? FRESHNESS.FRESH : a < b.withhold_after_ms ? FRESHNESS.STALE : FRESHNESS.EXPIRED;
    }
  }
  return {
    ...base,
    freshness: f,
    status: STATUS_FOR[f],
    age_ms: age == null ? null : Math.max(0, age),
    usable: f === FRESHNESS.FRESH || f === FRESHNESS.STALE,
  };
}

// Worst-age summary per dataset, for the admin view (#148): given
// { dataset: asOf } returns rows sorted with the worst first.
export function freshnessReport(asOfByDataset, now = Date.now()) {
  const order = [FRESHNESS.INVALID_AGE, FRESHNESS.UNKNOWN_AGE, FRESHNESS.EXPIRED, FRESHNESS.STALE, FRESHNESS.FRESH];
  return Object.keys(DATASETS)
    .map((d) => freshness(d, asOfByDataset[d], now))
    .sort((x, y) => order.indexOf(x.freshness) - order.indexOf(y.freshness) || (y.age_ms ?? 0) - (x.age_ms ?? 0));
}
