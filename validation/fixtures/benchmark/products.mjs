// Rehearsal fixture for the #253 comparison protocol. SYNTHETIC: "Product A",
// "Product B" and "Product C" are invented stand-ins, not real products, and
// their values were chosen by hand so the scorer's output can be checked
// against expected.json. Nothing here is an observation of any real service.
//
// The frozen cohort is the #245 fixture universe on day 15 (30 subjects,
// including the one delisted on day 20), with synthetic cap weights
// (i + 1) * 1,000,000 USD as exact decimal strings.
import { admit, buildArchive, cohortManifest } from "../../lib/pit-archive.js";
import { generateDeliveries, depthBucket, dayDate, SOURCES, UNIVERSE } from "../pit-archive/generate.mjs";

export function frozenCohort() {
  const { deliveries } = generateDeliveries();
  const archive = buildArchive(deliveries.map((d) => admit(d, { licences: SOURCES, derive: depthBucket })));
  const m = cohortManifest(archive, { universe: UNIVERSE, date: dayDate(15) });
  return {
    manifest_hash: m.manifest_hash,
    date: m.date,
    subjects: m.subjects.map((subject_id, i) => ({ subject_id, cap_usd: `${(i + 1) * 1000000}.000000` })),
  };
}

export const RULES = Object.freeze({ horizon_hours: 72, min_events: null }); // min_events pending baseline measurement

export function products(cohort) {
  const ids = cohort.subjects.map((s) => s.subject_id);
  const ALL = ["coverage", "evidence_accessibility", "freshness", "replay", "warning_precision", "time_to_answer"];
  const t = (h) => new Date(Date.parse("2026-01-16T12:00:00.000Z") - h * 3600000).toISOString();
  return [
    {
      id: "synthetic_product_a",
      terms_review: { recorded_at: "2026-01-10", permitted: ALL },
      collected_at: "2026-01-16T12:00:00.000Z",
      evidence: {
        coverage: { rated: ids.slice(0, 20), evidence_ref: "ev_a_coverage" },
        evidence_accessibility: { items: [
          { subject_id: ids[0], signed_out_reachable: true, steps: 1 },
          { subject_id: ids[1], signed_out_reachable: true, steps: 2 },
          { subject_id: ids[2], signed_out_reachable: true, steps: 2 },
          { subject_id: ids[3], signed_out_reachable: true, steps: 3 },
          { subject_id: ids[4], signed_out_reachable: false, steps: null },
        ], evidence_ref: "ev_a_access" },
        freshness: { items: [
          { subject_id: ids[0], newest_observation_at: t(1) },
          { subject_id: ids[1], newest_observation_at: t(3) },
          { subject_id: ids[2], newest_observation_at: t(6) },
        ], evidence_ref: "ev_a_fresh" },
        replay: { requests: ids.slice(0, 4).map((s) => ({ subject_id: s, as_of_date: "2026-01-05", retrieved: false })), evidence_ref: "ev_a_replay" },
        warning_precision: { publishes_dated_history: false, warnings: [], events: [], evidence_ref: "ev_a_warn" },
        time_to_answer: { sessions: [
          { question: "q1", seconds: 30, success: true }, { question: "q2", seconds: 50, success: true },
          { question: "q3", seconds: 70, success: true }, { question: "q4", seconds: 400, success: false },
        ], evidence_ref: "ev_a_tta" },
      },
    },
    {
      id: "synthetic_product_b",
      terms_review: { recorded_at: "2026-01-10", permitted: ALL.filter((c) => c !== "time_to_answer") },
      collected_at: "2026-01-16T12:00:00.000Z",
      evidence: {
        coverage: { rated: ids.slice(20), evidence_ref: "ev_b_coverage" },
        evidence_accessibility: { items: [
          { subject_id: ids[20], signed_out_reachable: true, steps: 4 },
          ...ids.slice(21, 25).map((s) => ({ subject_id: s, signed_out_reachable: false, steps: null })),
        ], evidence_ref: "ev_b_access" },
        freshness: { items: [
          { subject_id: ids[20], newest_observation_at: t(24) },
          { subject_id: ids[21], newest_observation_at: t(48) },
          { subject_id: ids[22], newest_observation_at: null },
        ], evidence_ref: "ev_b_fresh" },
        replay: { requests: ids.slice(20, 24).map((s, i) => ({ subject_id: s, as_of_date: "2026-01-05", retrieved: i < 3 })), evidence_ref: "ev_b_replay" },
        warning_precision: {
          publishes_dated_history: true,
          warnings: [
            { subject_id: ids[20], t: "2026-01-02T00:00:00.000Z" },
            { subject_id: ids[21], t: "2026-01-03T00:00:00.000Z" },
            { subject_id: ids[22], t: "2026-01-04T00:00:00.000Z" },
            { subject_id: ids[23], t: "2026-01-05T00:00:00.000Z" },
          ],
          events: [
            { subject_id: ids[20], start: "2026-01-03T00:00:00.000Z" },   // 24h after warning: hit
            { subject_id: ids[21], start: "2026-01-05T12:00:00.000Z" },   // 60h after: hit
            { subject_id: ids[22], start: "2026-01-09T00:00:00.000Z" },   // 120h after: outside 72h
          ],
          evidence_ref: "ev_b_warn",
        },
      },
    },
    { id: "synthetic_product_c", terms_review: null, collected_at: "2026-01-16T12:00:00.000Z", evidence: {} },
  ];
}

/** Two raters on the same accessibility items (labels: not_reachable < reachable). */
export const RATERS = Object.freeze({
  order: ["not_reachable", "reachable"],
  a: { i1: "reachable", i2: "reachable", i3: "not_reachable", i4: "reachable", i5: "not_reachable", i6: "reachable", i7: "reachable", i8: "not_reachable", i9: "reachable", i10: "reachable" },
  b: { i1: "reachable", i2: "reachable", i3: "not_reachable", i4: "reachable", i5: "not_reachable", i6: "reachable", i7: "not_reachable", i8: "not_reachable", i9: "reachable", i10: "reachable" },
});
