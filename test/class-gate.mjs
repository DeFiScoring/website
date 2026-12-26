/* Class readiness gate (#186). Real migrations on the node:sqlite D1 shim.
 * Standalone: `node test/class-gate.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { recordObservation, observationsAsOf, buildCrossSourceFeature, recordFeature } from "../worker/lib/lineage.js";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels } from "../worker/lib/model-registry.js";
import {
  ARTIFACTS, CLASS_TRACKS, CARD_HEADINGS, BANNED_CARD_WORDS, NEGATIVE_FIXTURE_KINDS,
  recordArtifact, gateMissing, gateFor, recordGateEvent, classReadiness, gateStatusTable, renderGateStatusTable,
  cardProblems, exclusionsProblems, matchExclusion, exclusionFor, exclusionFacts,
} from "../worker/lib/class-gate.js";
import { decide, REFERENCE_BANDS } from "../worker/lib/asset-bands.js";
import { runPublicationJob, getSnapshot } from "../worker/lib/snapshot.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const T0 = "2026-12-09T00:00:00.000Z";
const migrations = path.join(root, "migrations");

// ── fixtures ────────────────────────────────────────────────────────────────
const params = {
  quantity: "risk_severity", direction: "higher_is_more_risk", horizon: "P30D",
  severity_scale: { min: 0, max: 100 }, bands: REFERENCE_BANDS.bands.map((b) => ({ ...b })), hysteresis: 2,
  dimensions: { required: ["liquidity", "concentration"], optional: [] }, aggregation: { method: "worst_of" },
  // Synthetic thresholds for fixtures only.
  onboarding: { min_required_assessed: 2, min_coverage: 0.5, min_sources: 1, max_input_age_days: 7, min_history_days: 1, effective_from: "2026-01-01" },
};
const card = (over = {}) => ({
  markdown: "# Model card: stablecoin\n\n" + CARD_HEADINGS.map((h) =>
    `## ${h}\n${over[h] ?? (h === "Validation status" ? "Not yet validated against outcomes." : `Synthetic fixture text for ${h}.`)}\n`).join("\n"),
});
const GOOD = {
  model_card: card(),
  exclusions: { items: [{ id: "algorithmic_unbacked", description: "Algorithmic stablecoins with no reserve claim.", reason_code: "subject_excluded" }] },
  source_hierarchy: { features: [{ feature: "peg_deviation_30d", sources: ["market_feed", "indexer"], corroboration_min: 2, tie_break: "higher rank wins", max_age_days: null, on_disagreement: "withhold" }] },
  fixtures: {
    positive: { count: 3, passed: 3, failed: 0 },
    negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, { count: 1, passed: 1, failed: 0 }])),
  },
  confidence_rules: {
    labels: ["Low confidence", "Medium confidence", "High confidence"],
    factors: ["source_count", "source_agreement", "input_age", "coverage"],
    derivation: "High needs two agreeing sources under max age and full coverage; one source or partial coverage is Medium; otherwise Low.",
    min_for_overall: "Medium confidence",
  },
};
const signed = { author_role: "risk_research", reviewer_role: "model_reviewer", at: T0 };

async function freshDb({ cardRef = "docs/models/cards/stablecoin.md" } = {}) {
  const db = new D1(migrations);
  await registerLegacyModels(db, T0);
  await registerFamily(db, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T0);
  const v = await registerVersion(db, { family_id: "stablecoin-risk", version: "1.0.0", class_label: "stablecoin", subject_types: ["asset"], params, author_role: "risk_research", card_ref: cardRef }, T0);
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "fixture", at: T0 });
  return { db, vid: v.version_id };
}
async function promoteRefusal(db, vid) {
  try { await transition(db, vid, "canary", { actor_role: "model_owner", reason: "fixture", at: T0, gate: gateFor(db) }); return null; }
  catch (e) { return e; }
}

// ── 1. a version missing each artifact in turn ──────────────────────────────
for (const missing of ARTIFACTS) {
  const { db, vid } = await freshDb();
  for (const a of ARTIFACTS) if (a !== missing) await recordArtifact(db, vid, a, GOOD[a], signed);
  const e = await promoteRefusal(db, vid);
  check(`missing ${missing}: promotion refused, message names it`,
    e && e.code === "gate_not_passed" && e.message.includes(missing) && ARTIFACTS.filter((a) => a !== missing).every((a) => !e.message.includes(a + " (")), e?.message);
}

// Unsigned artifact, failing content, missing card ref.
{
  const { db, vid } = await freshDb();
  for (const a of ARTIFACTS) await recordArtifact(db, vid, a, GOOD[a], a === "fixtures" ? { author_role: "risk_research", at: T0 } : signed);
  const e = await promoteRefusal(db, vid);
  check("an artifact without reviewer sign-off refuses promotion", e?.message.includes("fixtures (no reviewer sign-off)"), e?.message);
}
{
  const { db, vid } = await freshDb();
  for (const a of ARTIFACTS) await recordArtifact(db, vid, a, a === "fixtures"
    ? { ...GOOD.fixtures, negative: { ...GOOD.fixtures.negative, adversarial_lookalike: { count: 1, passed: 0, failed: 1 } } } : GOOD[a], signed);
  const e = await promoteRefusal(db, vid);
  check("a failing negative fixture refuses promotion", e?.message.includes("fixtures_not_all_passing"), e?.message);
}
{
  const { db, vid } = await freshDb({ cardRef: null });
  for (const a of ARTIFACTS) await recordArtifact(db, vid, a, GOOD[a], signed);
  const e = await promoteRefusal(db, vid);
  check("a version without a card reference refuses promotion", e?.message.includes("no card reference"), e?.message);
}
{
  const { db, vid } = await freshDb();
  let threw = false;
  try { await recordArtifact(db, vid, "exclusions", GOOD.exclusions, { author_role: "x", reviewer_role: "x" }); } catch { threw = true; }
  check("the author cannot sign off their own artifact", threw);
}

// ── 2. complete version: passes, publishes; later suspended ────────────────
const { db, vid } = await freshDb();
for (const a of ARTIFACTS) await recordArtifact(db, vid, a, GOOD[a], signed);
check("complete version: gateMissing is empty", (await gateMissing(db, vid)).length === 0, await gateMissing(db, vid));
{ // sign-off and age rules (#186): each defect is its own version-level copy of a passing set
  const { db: d2, vid: v } = await freshDb();
  for (const a of ARTIFACTS) await recordArtifact(d2, v, a, GOOD[a], signed);
  const again = async (artifact, content, by) => { await recordArtifact(d2, v, artifact, content, by); const m = await gateMissing(d2, v); await recordArtifact(d2, v, artifact, GOOD[artifact], signed); return m.join("; "); };
  const own = await again("fixtures", GOOD.fixtures, { author_role: "data_steward", reviewer_role: "risk_research", at: T0 });
  check("an artifact signed off by the version's own author role does not pass, whoever wrote the artifact", own === "fixtures (signed off by the version's own author role)", own);
  const later = await again("fixtures", GOOD.fixtures, { ...signed, signed_off_at: "2099-01-01T00:00:00.000Z" });
  const unread = await again("fixtures", GOOD.fixtures, { ...signed, signed_off_at: "soon" });
  check("a sign-off dated after it was recorded, or with an unreadable date, does not pass", [later, unread].every((m) => m === "fixtures (sign-off dated after it was recorded)"), [later, unread]);
  const { hierarchyProblems } = await import("../worker/lib/class-gate.js");
  const age = (x) => hierarchyProblems({ features: GOOD.source_hierarchy.features.map((f, i) => (i ? f : { ...f, max_age_days: x }))}).filter((p) => /max_age/.test(p)).length;
  check("max_age_days is a positive number, or null while not set", [0, -5, "never", "30", NaN, Infinity, true, undefined].every((x) => age(x) === 1) && [null, 1, 0.5, 365].every((x) => age(x) === 0));
  const { confidenceProblems, fixturesProblems } = await import("../worker/lib/class-gate.js");
  const first = (o) => hierarchyProblems({ features: GOOD.source_hierarchy.features.map((f, i) => (i ? f : { ...f, ...o })) }).length;
  const [src] = GOOD.source_hierarchy.features[0].sources;
  check("a source named twice, an unknown source, and a corroboration count that is not a whole number from 1 are refused", [{ sources: [src, src] }, { sources: ["no-such-class"] }, { corroboration_min: 0 }, { corroboration_min: 1.5 }, { corroboration_min: "2" }].every((o) => first(o) === 1) && first({ corroboration_min: 1 }) === 0);
  const conf = (o) => confidenceProblems({ ...GOOD.confidence_rules, ...o }).length;
  check("confidence rules: an empty factor list and a derivation that is not text are refused", conf({ factors: [] }) === 1 && conf({ derivation: Array(30).fill("x") }) === 1 && conf({ derivation: "x".repeat(19) }) === 1 && conf({ derivation: "x".repeat(20) }) === 0);
  check("fixtures or confidence rules that are only text are refused", fixturesProblems("all pass").join() === "fixtures_missing" && confidenceProblems("high").join() === "confidence_rules_missing");
  check("the restored set passes again", (await gateMissing(d2, v)).length === 0);
}
check("complete version: promotion to canary succeeds", (await promoteRefusal(db, vid)) === null);
let passedEarly = true;
try { await recordGateEvent(db, "stablecoin", "passed", { version_id: "wallet-credit@2026.11", actor_role: "model_reviewer", reason: "x", at: T0 }); } catch { passedEarly = false; }
check("a passed event cannot be recorded for a version whose artifacts do not pass", !passedEarly);
await transition(db, vid, "active", { actor_role: "model_owner", reason: "fixture", at: T0, gate: gateFor(db) });
check("active but gate event not yet recorded → not ready", (await classReadiness(db, "stablecoin")).ready === false);
await recordGateEvent(db, "stablecoin", "passed", { version_id: vid, actor_role: "model_reviewer", reason: "all five artifacts signed off", at: T0 });
const ready = await classReadiness(db, "stablecoin");
check("active + passed → class ready", ready.ready && ready.version_id === vid, ready);

const cohort = [
  { id: "usdx", dims: [{ key: "liquidity", state: "assessed", severity: 30, as_of: T0 }, { key: "concentration", state: "assessed", severity: 45, as_of: T0 }] },
  { id: "usdy", dims: [{ key: "liquidity", state: "assessed", severity: 10, as_of: T0 }, { key: "concentration", state: "assessed", severity: 12, as_of: T0 }] },
  { id: "usdz", excluded_by: "algorithmic_unbacked", dims: [{ key: "liquidity", state: "assessed", severity: 70, as_of: T0 }, { key: "concentration", state: "assessed", severity: 70, as_of: T0 }] },
];
async function publish(dbx) {
  const r = await classReadiness(dbx, "stablecoin");
  const model = { subject_types: ["asset"], classes: ["stablecoin"], gate_passed: r.ready, state: r.ready ? "active" : "unknown" };
  return cohort.map((s) => ({ id: s.id, ...decide({
    now: T0, subject: { type: "asset", class: "stablecoin", excluded_by: s.excluded_by }, model,
    dimensions: s.dims, coverage: 1, sources: 2, history_days: 10,
  }, params) }));
}
const pub1 = await publish(db);
const frozen1 = JSON.stringify(pub1);
check("with a passed gate, eligible subjects are rated", pub1.filter((x) => x.state === "rated").map((x) => x.id).join() === "usdx,usdy", pub1.map((x) => [x.id, x.state]));
check("a subject matching an exclusion is withheld with the exclusion code", pub1.find((x) => x.id === "usdz").reasons[0] === "subject_excluded");

await recordGateEvent(db, "stablecoin", "suspended", { version_id: vid, actor_role: "model_reviewer", reason: "defect found in peg feature", at: "2026-12-10T00:00:00.000Z" });
const pub2 = await publish(db);
check("after suspension, the next publication has no overall ratings", pub2.every((x) => x.overall === null), pub2.map((x) => [x.id, x.state]));
check("after suspension, non-excluded subjects are withheld with class_model_not_ready",
  pub2.filter((x) => x.id !== "usdz").every((x) => x.reasons[0] === "class_model_not_ready"));
check("after suspension, assessed dimensions may still be shown", pub2.find((x) => x.id === "usdx").dimensions.length === 2);
check("the earlier publication is unchanged by the suspension", JSON.stringify(pub1) === frozen1);
let evUpd = false, artDel = false;
try { await db.prepare("UPDATE class_gate_events SET state='passed'").run(); } catch (e) { evUpd = /append-only/.test(e.message); }
try { await db.prepare("DELETE FROM model_gate_artifacts").run(); } catch (e) { artDel = /append-only/.test(e.message); }
check("gate events and artifacts are append-only", evUpd && artDel);

// ── 3. a subject whose class has no passed version ──────────────────────────
{
  const { db: d } = await freshDb();
  const r = await classReadiness(d, "stablecoin");
  const model = { subject_types: ["asset"], classes: ["stablecoin"], gate_passed: r.ready, state: "shadow" };
  const out = cohort.filter((s) => !s.excluded_by).map((s) => decide({ now: T0, subject: { type: "asset", class: "stablecoin" }, model, dimensions: s.dims, coverage: 1, sources: 2, history_days: 10 }, params));
  check("no passed version: 100% of the class's subjects are withheld with class_model_not_ready",
    out.every((x) => x.reasons[0] === "class_model_not_ready" && x.overall === null), out.map((x) => x.reasons));
  check("no passed version: individual dimensions are still shown", out.every((x) => x.state === "partially_assessed" && x.dimensions.length === 2));
}

// ── 3b. exclusions matched from the stored artifact (#186) ──────────────────
{
  const EXCL = { items: [
    { id: "algorithmic_unbacked", description: "Algorithmic stablecoins with no reserve claim.", reason_code: "subject_excluded",
      match: { all: [{ field: "backing", equals: "algorithmic" }, { field: "reserve_claim", equals: false }] } },
    { id: "routed_to_derivative_model", description: "Wrapped or bridged representations; assessed under #191.", reason_code: "subject_model_mismatch",
      match: { field: "form", in: ["wrapped", "bridged"] } },
    { id: "descriptive_only", description: "Described for readers; no machine match yet.", reason_code: "subject_excluded" },
  ] };
  check("#186: an exclusions artifact with well-formed matches passes its check", exclusionsProblems(EXCL).length === 0, exclusionsProblems(EXCL));
  // An unread fact is never "does not match": the subject would slip past its exclusion.
  check("#186: a null, undefined or absent fact leaves the exclusion undetermined and names the fact", [{ backing: null }, { backing: undefined }, {}, null, undefined].every((o) => {
    const r = matchExclusion(o && { form: "native", reserve_claim: false, ...o }, EXCL);
    return r?.undetermined === true && r.excluded_by === "algorithmic_unbacked" && r.missing_facts.includes("backing");
  }) && matchExclusion({ form: "native", reserve_claim: false, backing: "fiat" }, EXCL) === null);
  const item = (o) => exclusionsProblems({ items: [{ ...EXCL.items[0], ...o }] });
  const field = { field: "backing", equals: "x" };
  check("#186: a match that states two rules at once is refused; one rule is accepted", [{ all: [field], any: [field] }, { ...field, all: [field] }, { ...field, any: [field] }].every((match) => item({ match }).length === 1) && [field, { all: [field] }, { any: [field] }].every((match) => !item({ match }).length));
  check("#186: a match that is a list, or whose field is not a name, is refused", [[field], { field: 5, equals: 1 }, { field: "", equals: 1 }, "x", null].every((match) => item({ match }).length === 1));
  check("#186: an exclusion without an id is refused", item({ id: "" }).length > 0 && item({ id: undefined }).length > 0);
  check("#186: a malformed match fails the exclusions check, naming the item",
    exclusionsProblems({ items: [{ ...EXCL.items[0], match: { field: "backing" } }] }).includes("exclusion_match_invalid:algorithmic_unbacked"));
  const m1 = matchExclusion({ backing: "algorithmic", reserve_claim: false, form: "native" }, EXCL);
  check("#186: a subject whose facts match is excluded by that item with its reason code",
    m1?.excluded_by === "algorithmic_unbacked" && m1.exclusion_reason === "subject_excluded" && !m1.undetermined, m1);
  check("#186: an `in` match carries the item's own reason code", matchExclusion({ backing: "fiat", reserve_claim: true, form: "bridged" }, EXCL)?.exclusion_reason === "subject_model_mismatch");
  check("#186: facts that match nothing exclude nothing", matchExclusion({ backing: "fiat", reserve_claim: true, form: "native" }, EXCL) === null);
  const und = matchExclusion({ backing: "algorithmic", form: "native" }, EXCL);
  check("#186: a missing fact fails closed: excluded, marked undetermined, naming the fact",
    und?.excluded_by === "algorithmic_unbacked" && und.undetermined && und.missing_facts.join() === "reserve_claim", und);

  const { db: d, vid: vidx } = await freshDb();
  for (const a of ARTIFACTS) await recordArtifact(d, vidx, a, a === "exclusions" ? EXCL : GOOD[a], signed);
  check("#186: the stored artifact with matches still passes the gate", (await gateMissing(d, vidx)).length === 0, await gateMissing(d, vidx));
  const model = { subject_types: ["asset"], classes: ["stablecoin"], gate_passed: true, state: "active" };
  const decideWith = (ex) => decide({ now: T0, subject: { type: "asset", class: "stablecoin", ...(ex ? { excluded_by: ex.excluded_by, exclusion_reason: ex.exclusion_reason } : {}) },
    model, dimensions: cohort[0].dims, coverage: 1, sources: 2, history_days: 10 }, params);
  const facts = [
    { backing: "algorithmic", reserve_claim: false, form: "native" },
    { backing: "fiat", reserve_claim: true, form: "wrapped" },
    { backing: "fiat", reserve_claim: true, form: "native" },
  ];
  const outs = [];
  for (const f of facts) outs.push(decideWith(await exclusionFor(d, vidx, f)));
  check("#186: publication input from exclusionFor withholds matched subjects with the artifact's reason code and shows nothing",
    outs[0].reasons[0] === "subject_excluded" && outs[1].reasons[0] === "subject_model_mismatch" && outs.slice(0, 2).every((o) => o.overall === null && o.dimensions.length === 0),
    outs.map((o) => [o.state, o.reasons]));
  check("#186: an unmatched subject is rated as before", outs[2].state === "rated", outs[2]);
  check("#186: without excluded_by, decide() behaves exactly as before (no exclusion_reason read)", JSON.stringify(decideWith(null)) === JSON.stringify(outs[2]));

  // Standalone dimensions while the class is not ready.
  const stParams = { ...params, dimensions: { ...params.dimensions, standalone: ["liquidity"] } };
  const r = await classReadiness((await freshDb()).db, "stablecoin");
  const nr = decide({ now: T0, subject: { type: "asset", class: "stablecoin" }, model: { ...model, gate_passed: r.ready, state: "shadow" },
    dimensions: cohort[0].dims, coverage: 1, sources: 2, history_days: 10 }, stParams);
  check("#186: no passed version + standalone declaration: only the declared dimension is shown, overall withheld",
    nr.reasons[0] === "class_model_not_ready" && nr.overall === null && nr.dimensions.map((x) => x.key).join() === "liquidity", nr);
}

// ── 3c. every class exclusion, published ────────────────────────────────────
// One dossier per exclusion on every class card. The class module finds the
// exclusion, the stored artifact gives its reason code, and the publication job
// withholds the subject. A subject the module does not exclude is not withheld for it.
{
  // Literal specifiers, so test/intel-code-graph.mjs can follow them.
  const [der, nat, nft, tok, rwa, stb] = await Promise.all([
    import("./fixtures/class-derivative/positions.mjs"),
    import("./fixtures/class-native/networks.mjs"),
    import("./fixtures/class-nft/collections.mjs"),
    import("./fixtures/class-protocol-token/dossiers.mjs"),
    import("./fixtures/class-rwa/dossiers.mjs"),
    import("./fixtures/class-stablecoin/dossiers.mjs"),
  ]);
  const [mDer, mNat, mNft, mTok, mRwa, mStb] = await Promise.all([
    import("../worker/lib/class-derivative.js"),
    import("../worker/lib/class-native.js"),
    import("../worker/lib/class-nft.js"),
    import("../worker/lib/class-protocol-token.js"),
    import("../worker/lib/class-rwa.js"),
    import("../worker/lib/class-stablecoin.js"),
  ]);
  const byReason = (F, get) => Object.fromEntries(F.filter((f) => f.expect?.reason).map((f) => [f.expect.reason, get(f)]));
  const stbDossier = (g) => { const f = stb.negativesFor(g)[0].dossier; const { excluded_structure: _x, ...rest } = f; return rest; };
  const stable = (g) => ({ run: (d) => mStb.evaluateStablecoin(d, stb.FIXTURE_PARAMS, { as_of: stb.AS_OF, hybrid_rules: {} }), clean: stbDossier(g),
    // A structure or evidence label is set by a reviewer on the registry record; the module reads it.
    cases: { ...Object.fromEntries(["yield_bearing_wrapper", "bridged_representation", "tokenized_fund_share", "no_reserve_evidence", "collateral_unreadable", "no_redemption_path"].map((x) => [x, { ...stbDossier(g), excluded_structure: x }])),
      identity_not_verified: { ...stbDossier(g), identity_verified: false }, hybrid_without_rule: stb.FIXTURES.find((f) => f.id === "hybrid_without_rule").dossier } });
  const SETS = {
    "derivative/artifacts.json": { run: (p) => mDer.evaluatePosition(p, { edges: der.EDGES, ratings: der.RATINGS, P: der.FIXTURE_PARAMS, as_of: der.AS_OF }), clean: der.FIXTURES[0].position,
      cases: byReason(der.FIXTURES, (f) => f.position) },
    "native/artifacts.json": { run: (d) => mNat.evaluateNative(d, nat.FIXTURE_PARAMS, { as_of: nat.AS_OF }), clean: nat.pos(),
      cases: { ...byReason(nat.FIXTURES, (f) => f.dossier), identity_unresolved: nat.pos("ast_x", { network: {} }), not_a_native_asset: nat.pos("ast_x", { labels: { form: "governance_token" } }) } },
    "nft/artifacts.json": { run: (d) => mNft.evaluateNftCollection(d, nft.FIXTURE_PARAMS, { as_of: nft.AS_OF }), clean: nft.healthy(), cases: byReason(nft.FIXTURES, (f) => f.dossier) },
    "protocol-token/artifacts.json": { run: (d) => mTok.evaluateProtocolToken(d, tok.FIXTURE_PARAMS, { as_of: tok.AS_OF }), clean: tok.healthy("ok"),
      cases: { ...byReason(tok.FIXTURES, (f) => f.dossier), routed_to_stablecoin_model: tok.healthy("s", { labels: { class: "protocol_token", design: "stablecoin" } }),
        subject_ids_not_distinct: tok.healthy("same", { protocol_id: tok.healthy("same").subject_id }), supply_unverifiable: tok.healthy("sup", { supply_verifiable: false }) } },
    "rwa/artifacts.json": { run: (d) => mRwa.evaluateRwa(d, rwa.FIXTURE_PARAMS, { as_of: rwa.AS_OF }), clean: rwa.complete("rwa_ok"),
      cases: { ...byReason(rwa.FIXTURES, (f) => f.dossier), structure_unknown: rwa.complete("rwa_u", { labels: { class: "rwa", structure: "unheard_of" } }) } },
    ...Object.fromEntries(["fiat_backed", "crypto_collateralized", "algorithmic"].map((g) => [`stablecoin/${g}.artifacts.json`, stable(g)])),
  };
  const clsDir = path.join(root, "docs/models/classes");
  const files = fs.readdirSync(clsDir).flatMap((c) => fs.readdirSync(path.join(clsDir, c)).filter((f) => f.endsWith("artifacts.json")).map((f) => `${c}/${f}`));
  check(`#186: every class artifact file has published cases (${files.length})`, files.sort().join() === Object.keys(SETS).sort().join(), files);
  const wrong = [], problems = [], cleanWrong = []; let n = 0;
  for (const file of files) {
    const art = JSON.parse(fs.readFileSync(path.join(clsDir, file), "utf8")), set = SETS[file], label = art.class_label;
    problems.push(...exclusionsProblems(art.exclusions).map((p) => `${file}: ${p}`), ...art.exclusions.items.filter((e) => !e.match).map((e) => `${file}: ${e.id} has no match`));
    const db = new D1(migrations);
    await registerFamily(db, { family_id: "x-risk", quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, T0);
    const v = await registerVersion(db, { family_id: "x-risk", version: "1.0.0", class_label: label, subject_types: ["asset"], params, author_role: "risk_research", card_ref: "docs/models/cards/x.md" }, T0);
    for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, a === "exclusions" ? art.exclusions : a === "model_card" ? { markdown: GOOD.model_card.markdown.replace("stablecoin", label) } : GOOD[a], signed);
    for (const s of ["shadow", "canary", "active"]) await transition(db, v.version_id, s, { actor_role: "model_owner", reason: "fixture", at: T0, gate: gateFor(db) });
    await recordGateEvent(db, label, "passed", { version_id: v.version_id, actor_role: "model_reviewer", reason: "fixture", at: T0 });
    const cases = { ...Object.fromEntries(art.exclusions.items.map((e) => [e.id, set.run(set.cases[e.id] ?? {})])), clean: set.run(set.clean), unlisted: { subject_state: "excluded", reason: "a_reason_the_card_does_not_list" }, none_given: null };
    // The rated subject needs a stored input: a rating that names none is refused (#179).
    const S = { subject_type: "asset", subject_id: "clean" }, M = { ...S, metric_key: "price_usd" };
    await recordObservation(db, { ...M, unit: "USD", source_id: "feed_a", source_class: "market_feed", evidence: syntheticEvidence("market_feed", "synthetic/clean"), value_text: "1", status: "observed", observed_at: T0, ingested_at: T0 });
    const { feature, input_observation_ids } = buildCrossSourceFeature({ ...S, feature_key: "price_consensus", definition_version: "1", unit: "USD", window_start: T0, window_end: T0, computed_at: T0, required_sources: ["feed_a"] }, await observationsAsOf(db, M, T0));
    await recordFeature(db, feature, input_observation_ids);
    const p = await runPublicationJob(db, { cohort_id: "exclusions", family_id: "x-risk", class_label: label, as_of: T0, published_at: T0,
      subjects: Object.keys(cases).map((id) => ({ subject_type: "asset", subject_id: id })), evaluators: { "x-risk": () => params.dimensions.required.map((key) => ({ key, state: "assessed", severity: 10, as_of: T0 })) },
      contextFor: async (s) => ({ class: label, coverage: 1, sources: 2, history_days: 10, facts: exclusionFacts(cases[s.subject_id]) }) });
    const items = Object.fromEntries((await getSnapshot(db, p.snapshot_id)).items.map((i) => [i.subject.id, i]));
    for (const e of art.exclusions.items) {
      n++;
      const i = items[e.id];
      if (!(i.state === "withheld" && i.reasons[0] === e.reason_code && i.overall === null && i.dimensions.length === 0 && exclusionFacts(cases[e.id]).exclusion === e.id)) wrong.push([file, e.id, exclusionFacts(cases[e.id]), i.reasons]);
    }
    if (items.clean.state !== "rated" || items.unlisted.reasons[0] !== "subject_excluded" || items.none_given.reasons[0] !== art.exclusions.items[0].reason_code) cleanWrong.push([file, cases.clean, items.clean.reasons, items.unlisted.reasons, items.none_given.reasons]);
  }
  check("#186: every class exclusion has a match rule and a reason code that publication can show", problems.length === 0, problems);
  check(`#186: each of the ${n} exclusions, found by its class module, is published as withheld with the reason code on its card, and shows no dimension`, n > 30 && wrong.length === 0, wrong);
  check("#186: in each class a subject the module does not exclude is rated; a reason the card does not list and a missing finding both exclude", cleanWrong.length === 0, cleanWrong);
  check("#186: a matched exclusion cannot name a code publication would replace",
    exclusionsProblems({ items: [{ id: "x", description: "Synthetic exclusion.", reason_code: "input_stale", match: { field: "exclusion", equals: "x" } }] }).includes("exclusion_reason_code_not_publishable:x"));
}

// ── 4. card template and guarantee language ─────────────────────────────────
const tpl = read("docs/models/cards/_template.md");
const tplHeadings = [...tpl.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
check("card template headings are exactly CARD_HEADINGS, in order", JSON.stringify(tplHeadings) === JSON.stringify([...CARD_HEADINGS]), tplHeadings);
// Text outside every HTML comment (author notes). An explicit scan, not a regex: a comment ends at "-->" or "--!>",
// and an unterminated comment hides the rest of the file, so nothing after it counts as clean.
function outsideComments(text) {
  let out = "", i = 0;
  for (;;) {
    const open = text.indexOf("<!--", i);
    if (open < 0) return out + text.slice(i);
    out += text.slice(i, open);
    const ends = ["-->", "--!>"].map((e) => [text.indexOf(e, open + 4), e.length]).filter(([at]) => at >= 0).sort((a, b) => a[0] - b[0]);
    if (!ends.length) return out;
    i = ends[0][0] + ends[0][1];
  }
}
const tplBody = outsideComments(tpl).toLowerCase();
check("comment scan: both end tags close a comment; text after each is kept",
  outsideComments("a<!-- x -->b<!-- y --!>c") === "abc" && outsideComments("a<!-- never closed guaranteed") === "a");
check("card template invites no guarantee (no banned word outside the author note)", BANNED_CARD_WORDS.every((w) => !tplBody.includes(w)),
  BANNED_CARD_WORDS.filter((w) => tplBody.includes(w)));
for (const w of ["guaranteed", "certified", "compliant"]) {
  check(`a card using "${w}" is rejected`, cardProblems(card({ "Intended use": `Outputs are ${w} for listing decisions.` })).includes(`card_banned_word:${w}`));
}
check("a card with an empty section is rejected", cardProblems(card({ "Exclusions": "TODO" })).includes("card_section_empty:Exclusions"));
check("a card that does not state validation status is rejected", cardProblems(card({ "Validation status": "Looks good." })).includes("card_validation_status_unstated"));
const cardFiles = fs.readdirSync(path.join(root, "docs/models/cards")).filter((f) => f.endsWith(".md") && f !== "_template.md");
for (const f of cardFiles) {
  const p = cardProblems({ markdown: read("docs/models/cards/" + f) });
  check(`card ${f} passes the card check`, p.length === 0, p);
}

// ── 5. public gate-status table matches registry state ──────────────────────
const empty = new D1(migrations);
await registerLegacyModels(empty, T0);
const rows = await gateStatusTable(empty);
check("gate-status table lists all six class tracks", rows.length === 6 && CLASS_TRACKS.every((t) => rows.some((r) => r.class_label === t.class_label)));
check("legacy models do not make any class ready", rows.every((r) => r.overall_ratings.startsWith("withheld")));
const doc = read("docs/models/gate-status.md");
check("docs/models/gate-status.md table equals the registry's current state", doc.includes(renderGateStatusTable(rows)), renderGateStatusTable(rows));
const live = renderGateStatusTable(await gateStatusTable(db));
check("the table reflects a suspended class", /`stablecoin` .*\| suspended \|/.test(live), live);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
