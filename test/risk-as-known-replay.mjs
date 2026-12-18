// Assurance X6 (#826): information-at-the-time replay. Synthetic analogues of a shared-pool
// overlap case and a reserve-news case; no licensed material.
import { asKnownPacket, restatedPacket, overlapOnce, policyResponse, compare, manifest, verifyManifest, recreate } from "../scripts/validation/as-known-replay.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const T = (d, h = 0) => new Date(Date.UTC(2026, 6, d, h)).toISOString();
const overlap = { case_id: "synthetic_pool_overlap", records: [
  { id: "o1", stage: "disclosure", attribution: "chain_fact", known_at: T(1), effective_at: T(1), subject: "pool_test_P", value: 0.1, source: "chain_fixture", admissible: true },
  { id: "o2", stage: "event_effect", attribution: "common_dependency", known_at: T(3, 6), effective_at: T(3), subject: "pool_test_P", value: 0.35, source: "chain_fixture", admissible: true },
  { id: "o3", stage: "detection", attribution: "offchain_statement", known_at: T(3, 12), effective_at: T(3), subject: "pool_test_P", value: "team statement", source: "forum_fixture", admissible: true },
  { id: "o4", stage: "intervention", attribution: "economic_claim", known_at: T(4), effective_at: T(4), subject: "pool_test_P", value: 0.3, source: "chain_fixture", admissible: true },
  { id: "o5", stage: "correction", attribution: "common_dependency", known_at: T(10), effective_at: T(3), corrects: "o2", value: 0.6, source: "chain_fixture", admissible: true },
  { id: "o6", stage: "recovery", attribution: "chain_fact", known_at: T(14), effective_at: T(14), subject: "pool_test_P", value: 0.05, source: "chain_fixture", admissible: true },
], unavailable: [{ from: T(2), to: T(3, 6), source: "indexer_fixture" }] };
const reserve = { case_id: "synthetic_reserve_news", records: [
  { id: "r1", stage: "disclosure", attribution: "offchain_statement", known_at: T(5), effective_at: T(5), subject: "coin_test_R", value: 0.9, source: "news_fixture", admissible: true },
  { id: "r2", stage: "detection", attribution: "economic_claim", known_at: T(6), effective_at: T(5), subject: "coin_test_R", value: 0.15, source: "attestation_fixture", admissible: true },
  { id: "r3", stage: "event_effect", attribution: "chain_fact", known_at: T(6), effective_at: T(6), subject: "coin_test_R", value: 0.25, source: "unlicensed_feed", admissible: false },
] };
const quiet = { case_id: "quiet_control", records: [
  { id: "q1", stage: "disclosure", attribution: "chain_fact", known_at: T(1), effective_at: T(1), subject: "pool_test_Q", value: 0.05, source: "chain_fixture", admissible: true },
] };
const params = { review_at: 0.2, restrict_at: 0.5 };
{
  const p = asKnownPacket(overlap, T(3, 8));
  check("as-known packet holds only records known by the decision time", p.inputs.map((r) => r.id).join() === "o1,o2");
  check("an unavailable record leaves an unresolved interval", p.unresolved.length === 1 && p.unresolved[0].state === "unresolved_interval");
  const r = restatedPacket(overlap, T(3, 8));
  check("the restated packet is distinct and applies the later correction", r.kind === "restated" && r.inputs.find((x) => x.id === "o2").value === 0.6 && r.inputs.find((x) => x.id === "o2").corrected_by === "o5");
  check("chain facts, dependencies, claims and off-chain statements stay separately attributed", new Set(overlap.records.map((x) => x.attribution)).size === 4);
  const ov = overlapOnce([{ dependency: "pool_test_P", position: "vault_A", amount: 400 }, { dependency: "pool_test_P", position: "vault_A", amount: 400 }, { dependency: "pool_test_P", position: "lend_B", amount: 300 }]);
  check("overlap is quantified once per dependency and position (700, not 1,100)", ov[0].amount === 700 && ov[0].paths.length === 2);
  const cmp = compare(overlap, [T(1, 12), T(3, 8), T(5)], params);
  check("policy response: watch → review as known at day 3", cmp[0].as_known === "watch" && cmp[1].as_known === "review", cmp);
  check("the restated facts reverse the day-3 conclusion (review → restrict) and this is reported", cmp[1].reverses && cmp[1].restated === "restrict");
  const qc = compare(quiet, [T(1, 12), T(5)], params);
  check("quiet control: no response change and no reversal", qc.every((x) => x.as_known === "watch" && !x.reverses));
}
{
  const p = asKnownPacket(reserve, T(5, 12));
  check("reserve news: an off-chain statement alone never restricts", policyResponse(p, params).response === "review");
  const p2 = asKnownPacket(reserve, T(7));
  check("a source that cannot be admitted is blocked from inference", p2.blocked.some((b) => b.id === "r3" && b.reason === "source_not_admitted") && !p2.inputs.some((r) => r.id === "r3"));
}
{
  const p = asKnownPacket(overlap, T(3, 8));
  const m = manifest(p, params);
  const store = Object.fromEntries(overlap.records.map((r) => [r.id, r]));
  check("paired manifest verifies against the store", verifyManifest(m, store, params).ok);
  const rec = recreate(m, store, params);
  check("independent recreation from the manifest alone gives the same dated decision", rec.ok && rec.response === policyResponse(p, params).response);
  const tampered = { ...store, o2: { ...store.o2, value: 0.9 } };
  const v = verifyManifest(m, tampered, params);
  check("a changed input fails digest verification", !v.ok && v.changed_inputs.includes("o2"));
  check("a changed policy parameter fails too", !verifyManifest(m, store, { ...params, restrict_at: 0.4 }).ok);
  check("recreation refuses on mismatch", recreate(m, tampered, params).reason === "digest_mismatch");
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
