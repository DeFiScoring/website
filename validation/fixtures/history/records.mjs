// Synthetic history records for #252. SYNTHETIC ONLY: the model family
// "fixture-protocol/lending", its versions, counts and values are invented
// to exercise the record rules. They describe no real model or asset.
export const RECORDING_STARTED = "2026-01-01";

export const PERIODS = Object.freeze([
  { subject_type: "protocol", class: "lending", version: "1", status: "retired", effective_from: "2026-01-01", effective_to: "2026-02-01", effective_date_status: "recorded",
    summary: "First fixture version.", validation_report: { status: "complete", data_range: "2025-07-01..2025-12-31", event_count: 41, model_version: "1", report_hash: "sha256:" + "1".repeat(64), metric: { name: "missed-event share", value: "0.220", horizon: "30 days" } } },
  { subject_type: "protocol", class: "lending", version: "2", status: "rolled_back", effective_from: "2026-02-01", effective_to: "2026-02-10", effective_date_status: "recorded",
    summary: "Fixture change to the liquidity factor; rolled back after a data defect.", validation_report: { status: "insufficient", data_range: "2025-07-01..2026-01-31", event_count: 3, model_version: "2", report_hash: "sha256:" + "2".repeat(64), metric: null } },
  { subject_type: "protocol", class: "lending", version: "1", status: "retired", effective_from: "2026-02-10", effective_to: "2026-03-01", effective_date_status: "recorded",
    summary: "Version 1 reinstated by rollback.", validation_report: null },
  { subject_type: "protocol", class: "lending", version: "3", status: "active", effective_from: "2026-03-01", effective_to: null, effective_date_status: "recorded",
    summary: "Fixture version 3.", validation_report: null },
]);

const ok = (snapshot_date, eligible, rated, withheld, excluded, unranked, entity, cap) =>
  ({ snapshot_date, cohort: "fixture-first-25", chain: "eip155:1", status: "complete", eligible, rated, withheld, excluded, unranked, entity_coverage: entity, cap_weighted_coverage: cap });

export const COVERAGE = Object.freeze([
  ok("2026-01-15", 25, 20, { insufficient: 2, unavailable: 1 }, 1, 1, "0.800000", "0.912345"),
  ok("2026-02-01", 25, 21, { insufficient: 2 }, 1, 1, "0.840000", "0.930001"),
  ok("2026-02-15", 26, 21, { insufficient: 2, stale: 1 }, 1, 1, "0.807692", "0.925000"),
  { snapshot_date: "2026-03-01", cohort: "fixture-first-25", chain: "eip155:1", status: "unknown", reason: "crawl_failed", served_cohort_date: "2026-02-15",
    eligible: null, rated: null, withheld: null, excluded: null, unranked: null, entity_coverage: null, cap_weighted_coverage: null },
  ok("2026-03-15", 26, 22, { insufficient: 1, unavailable: 1 }, 1, 1, "0.846154", "0.941000"),
  ok("2026-04-01", 25, 22, { insufficient: 1 }, 2, 0, "0.880000", "0.950500"),
]);

export const REVISIONS = Object.freeze([
  { revision_id: "rev_1", revised_at: "2026-01-20", snapshot_date: "2026-01-15", subject: "ast_fixture_subject_a", field: "severity", superseded_value: "62", new_value: "58",
    reason: "data_correction", explanation: "A supply input was double-counted in the fixture; corrected value recomputed from the archive." },
  { revision_id: "rev_2", revised_at: "2026-02-10", snapshot_date: "2026-02-01", subject: "protocol/lending", field: "model_version", superseded_value: "2", new_value: "1",
    reason: "model_rollback", rolled_back_version: "2", explanation: "Version 2 rolled back; snapshots from 2026-02-01 to 2026-02-10 restated under version 1." },
]);
