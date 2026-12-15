/* Synthetic collector pages for the protocol-token risk inputs (#182). Every value is invented,
 * describes no real asset and no customer wallet; licence_id is the repository's own synthetic
 * fixture licence (licence class `synthetic`). The pages are served to the generic fixture adapter
 * (worker/lib/ingest-adapters.js fixtureAdapter) by an injected fetch, so no network is used.
 *
 * Scenarios (#182 "Test fixtures"): complete, curated, missing_field, zero, malformed, rate_limited,
 * delayed, duplicate (the same page twice), conflicting (two sources disagree), late_correction.
 */
import { fixtureAdapter } from "../../../worker/lib/ingest-adapters.js";
import { collectRiskPage, SYNTHETIC_FIXTURE_LICENCE_ID, FEATURE_CONTRACTS } from "../../../worker/lib/risk-features.js";

export const UNITS = Object.fromEntries(Object.values(FEATURE_CONTRACTS).map((k) => [k.metric_key, k.unit]));

/** Synthetic sources: one per source class the manifest lists for these inputs. */
export const SOURCES = Object.freeze({
  indexer_a: { source_id: "synthetic_indexer_a", source_class: "indexer", evidence: { evidence_type: "chain_index", sub_kind: "event_logs" } },
  indexer_b: { source_id: "synthetic_indexer_b", source_class: "indexer", evidence: { evidence_type: "chain_index", sub_kind: "event_logs" } },
  // The #194 taxonomy has no order-book or pool-state sub-kind (request to S06); the exit cost at a
  // ladder size is a computation over book state (#177 exitCostOrderBook), so it travels as derived.
  market: { source_id: "synthetic_market", source_class: "market_feed", evidence: { evidence_type: "derived", sub_kind: "aggregate", inputs: ["fixture:risk-evidence/order-book"] } },
  curated: { source_id: "synthetic_curated", source_class: "curated_research", evidence: { evidence_type: "curated_research", sub_kind: "dossier" } },
});
/** Which source delivers which dataset (circulating supply comes from two). */
export const SOURCE_OF = Object.freeze({
  "pt.circulating_supply": ["indexer_a", "indexer_b"],
  "pt.liq_pol_share": ["indexer_a"],
  "pt.liq_ref_cost_bps": ["market"], "pt.liq_ref_insufficient_depth": ["market"], "pt.liq_venue_coverage": ["market"],
  "pt.unlock_share_in_horizon": ["curated"], "pt.mint_authority": ["curated"], "pt.controls_immutable": ["curated"], "pt.controls_eoa_upgrade": ["curated"],
  "pt.controls_min_delay_seconds": ["curated"], "pt.treasury_own_share": ["curated"], "pt.incident_review_age_days": ["curated"],
  "pt.incidents_in_lookback": ["curated"], "pt.incidents_unremediated": ["curated"],
});

/** A synthetic curated record (as_of, review_by, source, author_role); never a code constant in worker/. */
export const curatedRecord = (as_of, review_by) => ({ as_of, review_by, source: "fixture:risk-evidence/curated-dossier", author_role: "risk_research" });

/**
 * Observations per source for one subject from a feature map (key → [value, ISO time]), the shape of
 * test/fixtures/risk-cohort/cohort.mjs. The second circulating source carries supply × (1 + spread).
 */
export function observationsFor(subject_id, features) {
  const per = {};
  const add = (src, quantity, value, t) => (per[src] ||= []).push({ subject_id, quantity, value, unit: UNITS[quantity], observed_at: Date.parse(t) });
  for (const [key, [value, t]] of Object.entries(features)) {
    if (key === "pt.circulating_sources" || key === "pt.circulating_spread") continue;
    if (key === "pt.circulating_supply") {
      add("indexer_a", key, value, t);
      if (Number(features["pt.circulating_sources"]?.[0]) >= 2) add("indexer_b", key, String(Number(value) * (1 + Number(features["pt.circulating_spread"][0]))), t);
      continue;
    }
    for (const src of SOURCE_OF[key]) add(src, key, value, t);
  }
  return per;
}

/** Injected fetch serving page bodies by the `page` query parameter (the adapter's cursor). */
export function pageServer(pages) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const page = new URL(url).searchParams.get("page");
    const p = pages[page];
    if (!p) return new Response("not found", { status: 404 });
    if (p.http) return new Response("", { status: p.http, headers: p.retry_after ? { "retry-after": String(p.retry_after) } : {} });
    if (p.raw != null) return new Response(p.raw, { status: 200 });
    return new Response(JSON.stringify({ observations: p.observations, as_of: p.as_of ?? null, next_page: null }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, calls };
}

/**
 * Fetch one named page through the fixture adapter and write it with collectRiskPage.
 * `src` is a SOURCES key; `expected` lists the (subject, metric) pairs the run asked for.
 */
export async function collect(db, server, page, src, { ingested_at, run_id = `fixture:${page}`, expected = [], curated = null }) {
  const s = SOURCES[src];
  const res = await fixtureAdapter.fetchObservations(s.source_id, "risk-evidence", page, { fetch: server.fetch });
  return collectRiskPage(db, res, {
    source_id: s.source_id, source_class: s.source_class, ingested_at, run_id, expected, units: UNITS,
    evidence: { ...s.evidence, licence_id: SYNTHETIC_FIXTURE_LICENCE_ID, locator: `fixture:risk-evidence/${s.source_id}`, raw_ref: null },
    curated: s.source_class === "curated_research" ? curated : null,
  });
}

/**
 * Collect a whole cohort: one page per source, built from each subject's feature map.
 * Returns the per-source run results (subrequests, writes, cpu_ms).
 */
export async function collectCohort(db, members, { ingested_at, review_by }) {
  const bySource = {};
  for (const m of members) for (const [src, obs] of Object.entries(observationsFor(m.subject_id, m.features))) (bySource[src] ||= []).push(...obs);
  const pages = Object.fromEntries(Object.entries(bySource).map(([src, observations]) => [`cohort-${src}`, { observations }]));
  const server = pageServer(pages);
  const runs = {};
  for (const src of Object.keys(bySource).sort()) {
    runs[src] = await collect(db, server, `cohort-${src}`, src, { ingested_at, run_id: `cohort:${ingested_at}`, curated: curatedRecord(ingested_at, review_by) });
  }
  return { runs, fetches: server.calls.length };
}
