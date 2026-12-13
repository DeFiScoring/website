// Frozen-cohort comparison rehearsal for #253: bundle, lineage and disclosure.
// Protocol: docs/validation/benchmark-protocol.md §7.
//
// This puts the pieces together the way a real run would, on synthetic
// inputs only:
//   the #245 archive and frozen cohort manifest
//   → own-product evidence derived from that archive as of the freeze
//   → the #253 scorer over every product
//   → a lineage record that hashes each input into the table
//   → a disclosure block and the publication check.
// verifyLineage() recomputes every hash from the inputs, so a reviewer can
// show that a published table came from exactly these inputs. Nothing is
// collected, and no product here is real.
import { contentHash } from "./canonical.js";
import { cohortManifest, resolveManifest, exportReplay, valueAt } from "./pit-archive.js";
import { comparisonTable, publicationCheck, raterAgreement, PROTOCOL_VERSION } from "./benchmark.js";

const HOUR = 3600000;

/**
 * Own-product evidence from the archive, as of the freeze (point in time).
 * Coverage: subjects whose `dataset` value is usable at the freeze cutoff
 * (decision time = knowledge time = manifest.cutoff).
 * Unavailable, conflicting or stale values are abstentions, kept in the
 * denominator. Freshness: the newest observation time each value carries.
 * Replay: a past-date request is retrievable when the archive resolves it.
 */
export function ownProductEvidence(archive, manifest, { dataset, max_age_ms, replay_dates }) {
  const knowledge_time = manifest.cutoff;
  const rated = [], abstained = [], fresh = [];
  for (const subject_id of manifest.subjects) {
    const v = valueAt(archive, { subject_id, dataset }, knowledge_time, { knowledge_time, max_age_ms });
    if (v && v.status === "observed") { rated.push(subject_id); fresh.push({ subject_id, newest_observation_at: v.as_of ?? null }); }
    else { abstained.push({ subject_id, reason: v ? (v.reason || v.status) : "no_observation" }); fresh.push({ subject_id, newest_observation_at: null }); }
  }
  const requests = replay_dates.flatMap((as_of_date) => manifest.subjects.slice(0, 3).map((subject_id) => {
    const T = `${as_of_date}T23:59:59.999Z`;
    const v = valueAt(archive, { subject_id, dataset }, T, { knowledge_time: T, max_age_ms });
    return { subject_id, as_of_date, retrieved: !!(v && v.status === "observed") };
  }));
  return {
    rated, abstained,
    evidence: {
      coverage: { rated, evidence_ref: "ev:own:coverage:" + contentHash(rated).slice(7, 19) },
      freshness: { items: fresh, evidence_ref: "ev:own:freshness:" + contentHash(fresh).slice(7, 19) },
      replay: { requests, evidence_ref: "ev:own:replay:" + contentHash(requests).slice(7, 19) },
    },
  };
}

/** Code version is passed in (a git blob or tag), so the lineage names the scorer that ran. */
export function rehearse({ archive, universe, date, cutoff = null, products, rules, collected_at, raters, scorer_version, disclosure }) {
  const manifest = cohortManifest(archive, { universe, date, cutoff });
  const resolution = resolveManifest(archive, manifest);
  const replay = exportReplay(archive, { from: date, to: date, knowledge_time: manifest.cutoff });
  const cohort = { manifest_hash: manifest.manifest_hash, date: manifest.date,
    subjects: manifest.subjects.map((subject_id) => ({ subject_id, cap_usd: products.caps[subject_id] })) };
  const list = products.list.map((p) => ({ ...p, collected_at }));
  const table = comparisonTable(cohort, list, rules);
  const agreement = raters ? raterAgreement(raters.a, raters.b, { order: raters.order }) : null;
  const lineage = {
    protocol: PROTOCOL_VERSION,
    scorer_version,
    archive_replay_hash: contentHash(replay),
    cohort_manifest_hash: manifest.manifest_hash,
    manifest_inputs_resolved: `${resolution.resolved}/${resolution.total}`,
    rules_hash: contentHash(rules),
    cap_weights_hash: contentHash(products.caps),
    evidence_hashes: Object.fromEntries(list.map((p) => [p.id, contentHash(p.evidence ?? null)]).sort(([a], [b]) => (a < b ? -1 : 1))),
    terms_reviews_hash: contentHash(Object.fromEntries(list.map((p) => [p.id, p.terms_review ?? null]))),
    collected_at,
    table_hash: table.table_hash,
  };
  const notAssessed = table.products.flatMap((p) => Object.entries(p.cells).filter(([, c]) => c.state !== "assessed").map(([k, c]) => `${p.product}.${k}: ${c.state}${c.reason ? ` (${c.reason})` : ""}`));
  const disclose = {
    cohort: `${universe} cohort of ${manifest.subjects.length} subjects frozen at ${manifest.date} (manifest ${manifest.manifest_hash.slice(0, 19)}…), ${manifest.ended.length} ended before the date`,
    collected_at,
    synthetic: true,
    limitations: disclosure.limitations,
    not_assessed: notAssessed,
    statement: "Historical, observed on the collection date only; not a ranking of products and not a statement of future performance.",
  };
  const check = publicationCheck(table, { ...disclosure.publication, limitations: disclosure.limitations });
  return { manifest, table, lineage, lineage_hash: contentHash(lineage), agreement, disclosure: disclose, publication: check };
}

/** Recompute every lineage hash from the same inputs; any difference names the field. */
export function verifyLineage(bundle, inputs) {
  const again = rehearse(inputs);
  const diffs = Object.keys(bundle.lineage).filter((k) => contentHash(bundle.lineage[k]) !== contentHash(again.lineage[k]));
  return { ok: diffs.length === 0 && again.lineage_hash === bundle.lineage_hash, diffs };
}

/** Ages in hours at collection for the freshness disclosure; undated items are listed, never counted as fresh. */
export function freshnessAudit(cell, collected_at, { max_age_hours }) {
  const v = cell.value;
  return { sampled: v.sampled, undated: v.undated, median_age_hours: v.median_age_hours, max_age_hours: v.max_age_hours,
    stale_at_collection: v.max_age_hours != null && v.max_age_hours > max_age_hours, collected_at, max_age_hours_rule: max_age_hours };
}
export { HOUR };
