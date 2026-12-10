// #253 frozen-cohort comparison rehearsal: reproducible hashes, lineage,
// disclosure, freshness and abstention, end to end on the #245 archive.
// SYNTHETIC: products are invented stand-ins; nothing is a finding about a
// real product, and no superiority claim is made or implied.
import { admit, buildArchive } from "../validation/lib/pit-archive.js";
import { seededRandom } from "../validation/lib/canonical.js";
import { rehearse, verifyLineage, ownProductEvidence, freshnessAudit } from "../validation/lib/benchmark-rehearsal.js";
import { lintComparativeClaims, CRITERIA } from "../validation/lib/benchmark.js";
import { generateDeliveries, depthBucket, dayDate, SOURCES, UNIVERSE, fixtureId } from "../validation/fixtures/pit-archive/generate.mjs";
import { frozenCohort, products as fixtureProducts, RULES } from "../validation/fixtures/benchmark/products.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 400)));
}

const DATE = dayDate(15), COLLECTED = "2026-01-16T12:00:00.000Z";
const at = (day, hh) => `${dayDate(day)}T${hh}:00:00.000Z`;
// Two provider gaps on the freeze day, delivered as restatements before the cutoff.
const GAPS = [2, 9].map((i) => ({ kind: "observation", subject_id: fixtureId("ast", i), source: "src_fixture_prices", dataset: "price_usd",
  observed_at: `${dayDate(15)}T00:00:00.000Z`, effective_date: dayDate(15), unit: "USD", value: null, status: "unavailable", reason: "provider_outage", ingested_at: at(15, "09") }));
// A restatement for day 15 that arrives after the freeze: it must not move anything.
const LATE = { kind: "observation", subject_id: fixtureId("ast", 3), source: "src_fixture_prices", dataset: "price_usd",
  observed_at: `${dayDate(15)}T00:00:00.000Z`, effective_date: dayDate(15), unit: "USD", value: 1, status: "observed", ingested_at: at(40, "09") };

function archiveFrom(extra = [], seed = 0) {
  let d = [...generateDeliveries().deliveries, ...extra];
  if (seed) { const r = seededRandom(seed); d = d.map((x) => [r(), x]).sort((a, b) => a[0] - b[0]).map(([, x]) => x); }
  return buildArchive(d.map((x) => admit(x, { licences: SOURCES, derive: depthBucket })));
}

function inputs(archive, { rules = RULES, mutate = (p) => p } = {}) {
  const fc = frozenCohort();
  const caps = Object.fromEntries(fc.subjects.map((s) => [s.subject_id, s.cap_usd]));
  const manifestLike = { subjects: fc.subjects.map((s) => s.subject_id), date: DATE, cutoff: null };
  const own = ownProductEvidence(archive, { ...manifestLike, cutoff: `${dayDate(15)}T23:59:59.999Z` }, { dataset: "price_usd", max_age_ms: 2 * 86400000, replay_dates: [dayDate(5), dayDate(10)] });
  const list = [{ id: "own_product_fixture", terms_review: { recorded_at: "2026-01-10", permitted: [...CRITERIA] }, evidence: own.evidence }, ...fixtureProducts(fc)].map(mutate);
  return {
    archive, universe: UNIVERSE, date: DATE, products: { caps, list }, rules, collected_at: COLLECTED, scorer_version: "fixture-scorer@1",
    raters: { a: { i1: "reachable", i2: "reachable", i3: "unreachable" }, b: { i1: "reachable", i2: "unreachable", i3: "unreachable" }, order: ["unreachable", "reachable"] },
    disclosure: {
      limitations: ["Synthetic rehearsal: invented products and data.", "min_events pending baseline measurement: no warning precision is reported.", "One collection date only."],
      publication: { retained_evidence: [], published_cells: [], owner_approval: null, terms_reviews: ["own_product_fixture", "synthetic_product_a", "synthetic_product_b"] },
    },
    _own: own,
  };
}

const A = archiveFrom(GAPS);
const IN = inputs(A);
const B = rehearse(IN);

// ── frozen cohort and reproducible hashes ──
const B0 = rehearse(inputs(archiveFrom([])));
check("cohort: on the plain #245 archive the rehearsal freezes exactly the #253 fixture manifest; the gap records change only its inputs",
  B0.lineage.cohort_manifest_hash === frozenCohort().manifest_hash && B.lineage.cohort_manifest_hash !== B0.lineage.cohort_manifest_hash && B.manifest.subjects.join() === B0.manifest.subjects.join(), { a: B.lineage.cohort_manifest_hash, b: frozenCohort().manifest_hash });
check("cohort: every manifest input resolves in the archive", B.lineage.manifest_inputs_resolved.split("/")[0] === B.lineage.manifest_inputs_resolved.split("/")[1], B.lineage.manifest_inputs_resolved);
check("cohort: includes the subject delisted after the freeze (day 20)", B.manifest.subjects.includes(fixtureId("ast", 7)));
const B2 = rehearse(inputs(archiveFrom(GAPS)));
check("hash: rerun reproduces lineage_hash and table_hash byte for byte", B2.lineage_hash === B.lineage_hash && B2.table.table_hash === B.table.table_hash);
const B3 = rehearse(inputs(archiveFrom(GAPS, 99)));
check("hash: archive delivery order does not change any hash", B3.lineage_hash === B.lineage_hash, { a: B.lineage, b: B3.lineage });
const BL = rehearse(inputs(archiveFrom([...GAPS, LATE])));
check("hash: a restatement ingested after the freeze moves nothing", BL.lineage_hash === B.lineage_hash && BL.manifest.manifest_hash === B.manifest.manifest_hash);

// ── lineage ──
check("lineage: names protocol, scorer, archive, cohort, rules, caps, evidence, terms and collection time",
  ["protocol", "scorer_version", "archive_replay_hash", "cohort_manifest_hash", "rules_hash", "cap_weights_hash", "evidence_hashes", "terms_reviews_hash", "collected_at", "table_hash"].every((k) => B.lineage[k]), Object.keys(B.lineage));
check("lineage: verifyLineage recomputes every field from the inputs", verifyLineage(B, IN).ok);
const vr = verifyLineage(B, inputs(A, { rules: { ...RULES, horizon_hours: 48 } }));
check("lineage: a changed rule is named (rules_hash, table_hash)", !vr.ok && vr.diffs.includes("rules_hash") && vr.diffs.includes("table_hash") && !vr.diffs.includes("cohort_manifest_hash"), vr);
const ve = verifyLineage(B, inputs(A, { mutate: (p) => (p.id === "synthetic_product_b" ? { ...p, evidence: { ...p.evidence, replay: { ...p.evidence.replay, requests: p.evidence.replay.requests.slice(1) } } } : p) }));
check("lineage: edited evidence for one product is named (evidence_hashes, table_hash)", !ve.ok && ve.diffs.includes("evidence_hashes") && ve.diffs.includes("table_hash"), ve);
const va = verifyLineage(B, inputs(archiveFrom([])));
check("lineage: a different archive is named (archive_replay_hash)", !va.ok && va.diffs.includes("archive_replay_hash"), va);

// ── abstention ──
const own = IN._own;
const ownRow = B.table.products.find((p) => p.product === "own_product_fixture");
check("abstention: own product rated + abstained = frozen cohort", own.rated.length + own.abstained.length === B.manifest.subjects.length, { r: own.rated.length, a: own.abstained.length });
check("abstention: the two provider gaps abstain with their reason, not dropped or zeroed",
  own.abstained.filter((x) => x.reason === "provider_outage").map((x) => x.subject_id).sort().join() === [fixtureId("ast", 2), fixtureId("ast", 9)].sort().join(), own.abstained);
check("abstention: abstentions stay in the coverage denominator", ownRow.cells.coverage.value.cohort === 30 && ownRow.cells.coverage.value.rated === 28 && ownRow.cells.coverage.value.entity_share === "0.933333", ownRow.cells.coverage);

// ── freshness ──
const fa = freshnessAudit(ownRow.cells.freshness, COLLECTED, { max_age_hours: 48 });
check("freshness: abstained subjects are counted undated, never fresh", fa.undated === 2 && fa.sampled === 30, fa);
check("freshness: ages are measured at collection time from stated observation times", fa.median_age_hours === 36 && fa.max_age_hours === 36 && fa.stale_at_collection === false, fa);
check("replay: own-product past-date requests resolve from the archive", ownRow.cells.replay.value.retrieved === ownRow.cells.replay.value.requested, ownRow.cells.replay);

// ── disclosure and publication ──
const d = B.disclosure;
check("disclosure: cohort date, manifest hash, ended count and collection time are stated", d.cohort.includes(DATE) && d.cohort.includes("sha256:") && d.collected_at === COLLECTED && d.synthetic === true, d.cohort);
check("disclosure: every non-assessed cell is listed with its reason (own product and products without terms)",
  ["own_product_fixture.evidence_accessibility: not_assessed (no_evidence_retained)", "synthetic_product_c.coverage: not_assessed (no_terms_review)"].every((x) => d.not_assessed.includes(x)), d.not_assessed);
check("disclosure: statement has no comparative claim and no forecast/guarantee wording",
  lintComparativeClaims(d.statement).length === 0 && !/\b(guarantee|predicts?|forecasts? (?!of)|will (?:not )?(?:default|fail))/i.test(d.statement.replace(/not a statement of future performance/, "")) && lintComparativeClaims(d.limitations.join("\n")).length === 0, d.statement);
check("publication: stays internal_only without owner approval, terms review and traced evidence",
  B.publication.status === "internal_only" && ["no_owner_approval", "no_terms_review:synthetic_product_c"].every((r) => B.publication.reasons.includes(r)), B.publication.reasons.slice(0, 6));
check("raters: agreement and the conservative resolution are recorded", B.agreement.agreement_rate === "0.6667" && B.agreement.resolved.i2 === "unreachable");
check("rehearsal: no product order or ranking field in the table", !JSON.stringify(B.table).match(/"rank"|"winner"|"best"/));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
