// Synthetic #194 envelope provenance for lineage test observations.
// recordObservation() writes through the #197 contract, which validates a
// full envelope; these supply the fields a lineage observation does not carry
// (evidence type, licence, locator, raw_ref). Offline and credential-free:
// locators are fixture: names, licences are the #195 "unregistered"
// placeholder and raw_ref is null until #196.
const HASH = "5e1f" + "0".repeat(60); // synthetic document hash, not a real filing

const BY_SOURCE_CLASS = {
  market_feed: { evidence_type: "market_feed", sub_kind: "spot_price" },
  indexer: { evidence_type: "chain_index", sub_kind: "event_logs" },
  issuer_filing: {
    evidence_type: "issuer_disclosure", sub_kind: "filing",
    document_date: "2026-11-30", document_hash: HASH, publisher: "synthetic-issuer", reviewer: "synthetic-reviewer",
  },
};

export function syntheticEvidence(source_class) {
  const e = BY_SOURCE_CLASS[source_class];
  if (!e) throw new Error(`syntheticEvidence: no fixture for source_class ${source_class}`);
  return { ...e, licence_id: "unregistered", locator: `fixture:lineage/${source_class}`, raw_ref: null };
}
