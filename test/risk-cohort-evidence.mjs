/* Risk-evidence collection contracts, feature computation and coverage-driven publication (#182).
 * Synthetic and offline: collector pages are served to the generic fixture adapter by an injected
 * fetch (test/fixtures/risk-evidence/pages.mjs); writes go through lineage → the #197 contract on
 * the node:sqlite D1 shim with the real migrations. Standalone: `node test/risk-cohort-evidence.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { manifestGaps, uncoveredCollectors } from "../worker/lib/evidence-manifest.js";
import { FEATURE_CONTRACTS, contractProblems, computeAndRecord, computeFeatures, curatedRecordProblems, metricKeysFor,
  REPO_LICENCE_REGISTER, SYNTHETIC_FIXTURE_REGISTER, FEATURE_DEFINITION_VERSION } from "../worker/lib/risk-features.js";
import { PT_FEATURES, protocolTokenFeatureEvaluator, coverageContext, uncoveredFactors, dossierFromFeatures } from "../worker/lib/risk-cohort.js";
import { observationsAsOf } from "../worker/lib/lineage.js";
import { canonicalJson } from "../worker/lib/model-registry.js";
import { runPublicationJob, getSnapshot, reconstruct } from "../worker/lib/snapshot.js";
import { setupRegistry, FAMILY, SYNTHETIC_RUN } from "./fixtures/risk-cohort/setup.mjs";
import { pageServer, collect, collectCohort, observationsFor, curatedRecord, UNITS } from "./fixtures/risk-evidence/pages.mjs";
import { MEMBERS, FRESH, AS_OF } from "./fixtures/risk-cohort/cohort.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const M = JSON.parse(fs.readFileSync(path.join(root, "docs/models/evidence-manifest.json"), "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const PT_IDS = M.entries.filter((e) => e.class_label === "protocol_token").map((e) => e.id);
const BUDGETS = Object.fromEntries(M.entries.map((e) => [e.id, SYNTHETIC_RUN.budget_seconds]));
const SYN = { manifest: M, register: SYNTHETIC_FIXTURE_REGISTER, budgets: BUDGETS, chain_family: SYNTHETIC_RUN.chain_family, published_reads: SYNTHETIC_RUN.published_reads };
const REAL = { manifest: M }; // the repository's own records: no licence (#195), no budget (#146), no published chain read
const subj = (id) => ({ subject_type: "asset", subject_id: id });
const healthy = MEMBERS.find((m) => m.subject_id === "tok_full");
const REVIEW_BY = "2027-06-01T00:00:00.000Z";
const featureRows = async (db) => (await db.prepare("SELECT COUNT(*) AS n FROM features").first()).n;
const obsRows = async (db) => (await db.prepare("SELECT COUNT(*) AS n FROM observations").first()).n;

// ── 1. collection contracts (the facts test) ───────────────────────────────
check("every contract names a manifest entry that lists its feature, dataset and factor", contractProblems(M).length === 0, contractProblems(M));
check("the contracts cover exactly the features the protocol-token evaluator reads, with the same units",
  JSON.stringify(Object.keys(FEATURE_CONTRACTS).sort()) === JSON.stringify(Object.keys(PT_FEATURES).sort()) && Object.entries(FEATURE_CONTRACTS).every(([k, c]) => c.unit === PT_FEATURES[k]));
check("facts test: every protocol-token card input has a collection contract", uncoveredCollectors(M, "protocol_token").length === 0, uncoveredCollectors(M, "protocol_token"));
for (const id of PT_IDS) {
  const cut = { ...M, entries: M.entries.map((e) => (e.id === id ? { ...e, collection: undefined } : e)) };
  check(`facts test bites: removing ${id}'s collection contract is reported`, JSON.stringify(uncoveredCollectors(cut, "protocol_token")) === JSON.stringify([id]) && contractProblems(cut).length > 0);
}
check("native crypto inputs have no collection contract and are reported, not hidden (#187 class model is S09's and not ready)",
  JSON.stringify(uncoveredCollectors(M, "native_crypto")) === JSON.stringify(M.entries.filter((e) => e.class_label === "native_crypto").map((e) => e.id)));
check("every collection contract names a fixture page that exists",
  PT_IDS.every((id) => { const [f] = M.entries.find((e) => e.id === id).collection.fixture_pages.split("#"); return fs.existsSync(path.join(root, f)); }));
check("a contract is not readiness: every protocol-token entry still lists its licence (#195), budget (#146) and collector gaps",
  manifestGaps(M).filter((g) => PT_IDS.includes(g.id)).every((g) => g.gaps.length === 3) && PT_IDS.every((id) => M.entries.find((e) => e.id === id).licence_record_ref === null));
check("the repository's licence register is empty (#195 pending): no source is assumed licensed", Object.keys(REPO_LICENCE_REGISTER).length === 0);
check("the only recorded licence is the synthetic fixture licence, class synthetic", Object.values(SYNTHETIC_FIXTURE_REGISTER).every((x) => x.licence_class === "synthetic"));

// ── 2. collection through the #197 contract ────────────────────────────────
{
  const db = new D1(path.join(root, "migrations"));
  const T1 = "2026-12-01T10:00:00.000Z", T2 = "2026-12-01T11:00:00.000Z", T3 = "2026-12-01T12:00:00.000Z";
  const t = (iso) => Date.parse(iso);
  const pages = {
    complete: { observations: [{ subject_id: "tok_a", quantity: "pt.circulating_supply", value: "1000000", unit: "token units", observed_at: t(T1) }] },
    second_source: { observations: [{ subject_id: "tok_a", quantity: "pt.circulating_supply", value: "1010000", unit: "token units", observed_at: t(T1) }] },
    correction: { observations: [{ subject_id: "tok_a", quantity: "pt.circulating_supply", value: "1000500", unit: "token units", observed_at: t(T1) }] },
    zero: { observations: [{ subject_id: "tok_a", quantity: "pt.liq_pol_share", value: "0", unit: "fraction", observed_at: t(T1) }] },
    missing_field: { observations: [{ subject_id: "tok_b", quantity: "pt.circulating_supply", value: "5", unit: "token units", observed_at: t(T1) }, { subject_id: "tok_b", value: "7", observed_at: t(T1) }] },
    rate_limited: { http: 429, retry_after: 30 },
    malformed: { raw: "{not json" },
    delayed: { observations: [{ subject_id: "tok_d", quantity: "pt.circulating_supply", value: "42", unit: "token units", observed_at: t(T1) }] },
  };
  const server = pageServer(pages);
  const exp = (s, m) => [{ subject_id: s, metric_key: m }];

  const c1 = await collect(db, server, "complete", "indexer_a", { ingested_at: T1 });
  const n1 = await obsRows(db);
  const c2 = await collect(db, server, "complete", "indexer_a", { ingested_at: T2 });
  check("complete page: one observation written, the page cost one subrequest", c1.written === 1 && c1.subrequests === 1, c1);
  check("duplicate delivery of the same page writes nothing new", c2.written === 0 && c2.replayed === 1 && (await obsRows(db)) === n1, c2);

  const before = await computeAndRecord(db, subj("tok_a"), T2, SYN);
  const supplyBefore = before.features.find((f) => f.feature_key === "pt.circulating_supply");
  const cc = await collect(db, server, "correction", "indexer_a", { ingested_at: T3 });
  check("late correction: appended as a revision that supersedes the earlier observation", cc.revisions === 1, cc);
  const all = (await db.prepare("SELECT value_text, state, revision FROM observations WHERE metric_key = 'pt.circulating_supply' AND source_id = 'synthetic_indexer_a' AND subject_id = 'asset:tok_a' ORDER BY revision").all()).results;
  check("the earlier observation stays readable (superseded, not deleted)", all.length === 2 && all[0].value_text === "1000000" && all[1].value_text === "1000500", all);
  const asOfBefore = await observationsAsOf(db, { subject_type: "asset", subject_id: "tok_a", metric_key: "pt.circulating_supply" }, T2);
  check("as known before the correction, the original value is returned", asOfBefore.length === 1 && asOfBefore[0].value_text === "1000000");
  const again = await computeAndRecord(db, subj("tok_a"), T2, SYN);
  check("features recomputed at the earlier time are byte-identical after the correction arrived",
    canonicalJson(again.features) === canonicalJson(before.features) && again.features.every((f, i) => f.feature_id === before.features[i].feature_id));
  const after = await computeAndRecord(db, subj("tok_a"), T3, SYN);
  check("features at a time after the correction use the corrected value", after.features.find((f) => f.feature_key === "pt.circulating_supply").value_text === "1000500" && supplyBefore.value_text === "1000000");

  await collect(db, server, "second_source", "indexer_b", { ingested_at: T3 });
  const conf = await computeAndRecord(db, subj("tok_a"), T3, SYN);
  const fv = (k) => conf.features.find((f) => f.feature_key === k);
  check("conflicting sources: both are counted, the spread is computed from them and the supply comes from one named source",
    fv("pt.circulating_sources").value_text === "2" && Number(fv("pt.circulating_spread").value_text) > 0 && fv("pt.circulating_supply").value_text === "1000500", [fv("pt.circulating_sources"), fv("pt.circulating_spread")]);

  await collect(db, server, "zero", "indexer_a", { ingested_at: T2 });
  const z = (await observationsAsOf(db, { subject_type: "asset", subject_id: "tok_a", metric_key: "pt.liq_pol_share" }, T3))[0];
  const zf = (await computeAndRecord(db, subj("tok_a"), T3, SYN)).features.find((f) => f.feature_key === "pt.liq_pol_share");
  const absent = (await computeAndRecord(db, subj("tok_none"), T3, SYN)).features.find((f) => f.feature_key === "pt.liq_pol_share");
  check("a real zero is stored observed_zero and gives a feature value \"0\", distinct from a missing input",
    z.status === "observed_zero" && zf.status === "observed" && zf.value_text === "0" && absent.status === "insufficient" && absent.value_text === null && absent.missingness[0].status === "missing", { z, zf, absent });

  const mf = await collect(db, server, "missing_field", "indexer_a", { ingested_at: T2 });
  check("missing field: the page is partial, the row without a dataset is not written", mf.page_status === "partial" && mf.written === 1, mf);

  const rl = await collect(db, server, "rate_limited", "indexer_a", { ingested_at: T2, expected: exp("tok_c", "pt.circulating_supply") });
  const ma = await collect(db, server, "malformed", "market", { ingested_at: T2, expected: exp("tok_c", "pt.liq_venue_coverage") });
  const rows = (await db.prepare("SELECT metric_key, status, value_text, job_run_id FROM observations WHERE subject_id = 'asset:tok_c' ORDER BY metric_key").all()).results;
  check("rate limited (429) and malformed pages: each expected input is recorded unavailable with no value",
    rl.failure_reason === "http_429" && ma.failure_reason === "malformed" && rows.length === 2 && rows.every((r) => r.status === "unavailable" && r.value_text === null), { rl, ma, rows });
  const attempts = (await db.prepare("SELECT COUNT(*) AS n FROM observation_attempts").first()).n;
  check("every write, including a failed page, has a recorded attempt", attempts >= 6, attempts);
  const cf = await computeAndRecord(db, subj("tok_c"), T3, SYN);
  const f429 = cf.features.find((f) => f.feature_key === "pt.circulating_supply"), fsrc = cf.features.find((f) => f.feature_key === "pt.circulating_sources");
  check("a provider failure gives an unavailable feature: never a zero and never a carried-forward value",
    f429.status === "unavailable" && f429.value_text === null && fsrc.status === "unavailable" && fsrc.value_text === null, [f429, fsrc]);
  check("…and the feature names the recorded failure (collector_failure:http_429)", f429.missingness[0].reason === "collector_failure:http_429", f429.missingness);
  check("an unavailable feature removes its factor from the dossier (no assessment from what remains)",
    uncoveredFactors(cf.features).includes("supply_unlocks") && uncoveredFactors(cf.features).includes("realizable_liquidity"));

  await collect(db, server, "delayed", "indexer_a", { ingested_at: T3 });
  const early = (await computeAndRecord(db, subj("tok_d"), T2, SYN)).features.find((f) => f.feature_key === "pt.circulating_supply");
  const late = (await computeAndRecord(db, subj("tok_d"), T3, SYN)).features.find((f) => f.feature_key === "pt.circulating_supply");
  check("delayed delivery: not known before it was ingested, then known with its original observation time",
    early.status === "insufficient" && late.value_text === "42" && late.window_end === T1, [early, late]);

  // curated records
  check("a curated record without review_by or author role is refused", curatedRecordProblems({ as_of: T1, source: "x" }).includes("curated_field_missing:review_by") &&
    curatedRecordProblems({ as_of: T1, review_by: REVIEW_BY, source: "x" }).includes("curated_field_missing:author_role"));
  const curatedPages = pageServer({ c: { observations: [{ subject_id: "tok_e", quantity: "pt.treasury_own_share", value: "0.2", unit: "fraction", observed_at: t(T1) }] } });
  const bad = await collect(db, curatedPages, "c", "curated", { ingested_at: T2, curated: { as_of: T1, source: "fixture" } });
  check("curated record without its fields is not written", bad.written === 0 && bad.rejected.length === 1, bad);
  const okc = await collect(db, curatedPages, "c", "curated", { ingested_at: T2, curated: curatedRecord(T1, "2026-12-01T11:30:00.000Z") });
  const env = JSON.parse((await db.prepare("SELECT envelope_json FROM observations WHERE subject_id = 'asset:tok_e'").first()).envelope_json);
  check("a curated record is stored as dated evidence (as-of, review-by, source, author role), not a code constant",
    okc.written === 1 && env.evidence_type === "curated_research" && env.reviewed_at === T1 && env.review_by && env.author_role === "risk_research" && env.curated_source);
  const fresh = (await computeAndRecord(db, subj("tok_e"), "2026-12-01T11:00:00.000Z", SYN)).features.find((f) => f.feature_key === "pt.treasury_own_share");
  const expired = (await computeAndRecord(db, subj("tok_e"), T3, SYN)).features.find((f) => f.feature_key === "pt.treasury_own_share");
  check("a curated record past its review-by date no longer counts (stale), and its factor withholds",
    fresh.value_text === "0.2" && expired.status === "insufficient" && expired.missingness[0].status === "stale" && uncoveredFactors([expired]).includes("treasury"), [fresh, expired]);

  // run cost
  check("each collector run records its subrequests and CPU time (node); no limit is set until baseline measurement (#146)",
    [c1, rl, ma, okc].every((r) => Number.isInteger(r.subrequests) && r.subrequests === 1 && typeof r.cpu_ms === "number" && r.cpu_ms >= 0) && !("limit" in c1));
  const { collectRiskPage } = await import("../worker/lib/risk-features.js");
  const nc = await collectRiskPage(db, { status: "empty", observations: [], subrequests: 1 }, { source_id: "s", source_class: "indexer", evidence: {}, ingested_at: T3, run_id: "r", cpuClock: () => null });
  check("CPU time where the runtime cannot measure it is null, never a guess", nc.cpu_ms === null && nc.subrequests === 1, nc);
}

// ── 3. determinism and licence gating of features ──────────────────────────
{
  const db = new D1(path.join(root, "migrations"));
  await collectCohort(db, [{ subject_id: "tok_full", features: healthy.features(FRESH) }], { ingested_at: FRESH, review_by: REVIEW_BY });
  const a = await computeAndRecord(db, subj("tok_full"), AS_OF, SYN);
  const n = await featureRows(db);
  const b = await computeAndRecord(db, subj("tok_full"), AS_OF, SYN);
  check("recomputing from stored observations for the same time is byte-identical and writes no row",
    canonicalJson(a.features) === canonicalJson(b.features) && (await featureRows(db)) === n);
  check("every feature carries its definition version, unit, window, sampling and input observation ids",
    a.features.every((f) => f.definition_version === FEATURE_DEFINITION_VERSION && f.unit && f.window_start <= f.window_end && f.sampling.rule && Array.isArray(f.input_observation_ids)));
  const rowsByMetric = {};
  for (const m of metricKeysFor()) rowsByMetric[m] = await observationsAsOf(db, { subject_type: "asset", subject_id: "tok_full", metric_key: m }, AS_OF);
  const pure1 = computeFeatures(rowsByMetric, { ...SYN, ...subj("tok_full"), as_of: AS_OF });
  const pure2 = computeFeatures(JSON.parse(JSON.stringify(rowsByMetric)), { ...SYN, ...subj("tok_full"), as_of: AS_OF });
  check("computeFeatures is pure: same rows in, same bytes out", canonicalJson(pure1) === canonicalJson(pure2));
  check("with fixture licence and budgets every healthy input is counted and the subject can rate", a.coverage.can_rate && a.features.every((f) => f.status === "observed"), a.coverage);

  const real = await computeAndRecord(db, subj("tok_full"), AS_OF, REAL);
  check("with the repository's records (no licence, no budget, no published chain read) every feature is insufficient, never valued",
    real.features.every((f) => f.status === "insufficient" && f.value_text === null), real.features.map((f) => f.status));
  check("…and each names why: licence_missing, or read_unpublished for chain reads (#195, S05-049)",
    real.features.every((f) => f.missingness.length && f.missingness.every((x) => ["licence_missing", "read_unpublished"].includes(x.status))));
  check("…and the coverage record cannot rate", !real.coverage.can_rate && real.coverage.inputs.every((i) => ["licence_missing", "read_unpublished"].includes(i.state)), real.coverage.inputs);
  const noBudget = await computeAndRecord(db, subj("tok_full"), AS_OF, { ...SYN, budgets: {} });
  check("a licensed input with its freshness budget unset is budget_unset and never counts", !noBudget.coverage.can_rate && noBudget.features.every((f) => f.value_text === null && f.missingness.some((x) => x.status === "budget_unset")));
  const polOnly = await computeAndRecord(db, subj("tok_full"), AS_OF, { ...SYN, published_reads: ["evm"], register: SYNTHETIC_FIXTURE_REGISTER, budgets: { ...BUDGETS, "pt.protocol_owned_liquidity": null } });
  const dz = dossierFromFeatures(polOnly.features, { subject_id: "tok_full", protocol_id: "p", reference_notional: 1 });
  check("one uncounted input of a factor (POL budget unset) withholds the whole factor, not just that field",
    dz.uncovered_factors.join() === "realizable_liquidity" && !dz.dossier.liquidity && polOnly.coverage.factors.realizable_liquidity === "partial");
  const immutable = uncoveredFactors([{ feature_key: "pt.controls_immutable", value_text: "1", status: "observed" }, { feature_key: "pt.controls_min_delay_seconds", value_text: null, status: "insufficient" }],
    { "pt.controls_immutable": 1 });
  check("a feature made not applicable by a sibling (no upgrade delay on a verified-immutable contract) does not withhold", immutable.length === 0);
}

// ── 4. the publication job reads the coverage record ───────────────────────
{
  const run = async (opts) => {
    const db = new D1(path.join(root, "migrations"));
    await setupRegistry(db, root);
    const pt = MEMBERS.filter((m) => m.class === "protocol_token");
    await collectCohort(db, pt.map((m) => ({ subject_id: m.subject_id, features: m.features(FRESH) })), { ingested_at: FRESH, review_by: REVIEW_BY });
    const cov = {};
    for (const m of pt) cov[m.subject_id] = (await computeAndRecord(db, subj(m.subject_id), AS_OF, opts)).coverage;
    const classOf = Object.fromEntries(MEMBERS.map((m) => [m.subject_id, m.class]));
    const EVAL = { "protocol-token-risk": protocolTokenFeatureEvaluator };
    for (const f of Object.values(FAMILY)) if (!EVAL[f]) EVAL[f] = () => { throw new Error(`evaluator for ${f} must not run`); };
    const p = await runPublicationJob(db, { cohort_id: "first-25-synthetic", familyFor: (c) => FAMILY[c], subjects: MEMBERS.map((m) => subj(m.subject_id)), as_of: AS_OF, published_at: AS_OF, evaluators: EVAL,
      contextFor: async (s) => coverageContext(cov[s.subject_id] || null, { class_label: classOf[s.subject_id], history_days: SYNTHETIC_RUN.history_days, evaluation: { subject_state: "assessable" } }) });
    const snap = await getSnapshot(db, p.snapshot_id);
    const rec = [];
    for (const m of MEMBERS) rec.push((await reconstruct(db, p.snapshot_id, "asset", m.subject_id, EVAL)).equal);
    return { snap, cov, rec, out: Object.fromEntries(snap.items.map((i) => [i.subject.id, i.state === "rated" ? "rated" : `withheld:${i.reasons[0]}`])) };
  };
  const syn = await run(SYN);
  check("synthetic run: each member's outcome is the #183 template's expected outcome, decided from collected evidence",
    MEMBERS.every((m) => syn.out[m.subject_id] === m.expect), syn.out);
  check("synthetic run: every item reconstructs from its lineage chain", syn.rec.every(Boolean), syn.rec);
  check("synthetic run: the item records the coverage and source count read from the coverage record",
    syn.snap.items.filter((i) => i.class_label === "protocol_token").every((i) => i.coverage.value === coverageContext(syn.cov[i.subject.id], { class_label: "protocol_token" }).coverage && i.coverage.sources === syn.cov[i.subject.id].counted_sources.length));
  const real = await run(REAL);
  check("repository run (no licence record, no budget): no member is rated", real.snap.items.every((i) => i.state !== "rated"), real.out);
  const reasons = Object.fromEntries(real.snap.items.map((i) => [i.subject.id, i.reasons]));
  check("…protocol tokens are withheld below the onboarding threshold with every required dimension insufficient; the other classes as class_model_not_ready",
    MEMBERS.every((m) => m.class === "protocol_token"
      ? reasons[m.subject_id][0] === "below_onboarding_threshold" && reasons[m.subject_id].includes("required_dimension_insufficient")
      : real.out[m.subject_id] === "withheld:class_model_not_ready"), reasons);
  check("…and every withheld item still reconstructs", real.rec.every(Boolean));
  check("no history_days evidence → null, which never passes the onboarding threshold", coverageContext(syn.cov.tok_full, { class_label: "protocol_token" }).history_days === null);
  check("observation units in fixtures match the contract units", Object.entries(observationsFor("x", healthy.features(FRESH))).every(([, obs]) => obs.every((o) => o.unit === UNITS[o.quantity])));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
if (failed) process.exitCode = 1;
