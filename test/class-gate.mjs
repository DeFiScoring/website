/* Class readiness gate (#186). Real migrations on the node:sqlite D1 shim.
 * Standalone: `node test/class-gate.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels } from "../worker/lib/model-registry.js";
import {
  ARTIFACTS, CLASS_TRACKS, CARD_HEADINGS, BANNED_CARD_WORDS, NEGATIVE_FIXTURE_KINDS,
  recordArtifact, gateMissing, gateFor, recordGateEvent, classReadiness, gateStatusTable, renderGateStatusTable,
  cardProblems, exclusionsProblems, matchExclusion, exclusionFor,
} from "../worker/lib/class-gate.js";
import { decide, REFERENCE_BANDS, HARD_REASONS } from "../worker/lib/asset-bands.js";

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

  // Every class fixture set: each exclusion in every stored class artifacts file withholds with its own reason code
  // (synthetic match on a fixture fact, since the S09 artifacts carry no machine match yet).
  const clsDir = path.join(root, "docs/models/classes");
  const sets = fs.readdirSync(clsDir).flatMap((c) => fs.readdirSync(path.join(clsDir, c)).filter((f) => f.endsWith("artifacts.json")).map((f) => path.join(clsDir, c, f)));
  const misses = [];
  let n = 0, withMatch = 0;
  for (const f of sets) {
    const ex = JSON.parse(fs.readFileSync(f, "utf8")).exclusions;
    if (!ex) continue;
    for (const it of ex.items) {
      n++;
      if (it.match !== undefined) withMatch++;
      const art = { items: ex.items.map((x) => ({ ...x, match: { field: "fixture_exclusion", equals: x.id } })) };
      const hit = matchExclusion({ fixture_exclusion: it.id }, art);
      const out = decideWith(hit);
      if (out.state !== "withheld" || out.reasons[0] !== (HARD_REASONS.includes(it.reason_code) ? it.reason_code : "subject_excluded") || out.dimensions.length) misses.push([path.relative(root, f), it.id, out.reasons]);
    }
  }
  check(`#186: every exclusion in every class artifact set (${sets.length} sets, ${n} exclusions) withholds with its reason code and shows no dimension`, n > 0 && misses.length === 0, misses);
  console.log(`INFO  class exclusions carrying a machine match today: ${withMatch}/${n} (S09 to add)`);

  // Standalone dimensions while the class is not ready.
  const stParams = { ...params, dimensions: { ...params.dimensions, standalone: ["liquidity"] } };
  const r = await classReadiness((await freshDb()).db, "stablecoin");
  const nr = decide({ now: T0, subject: { type: "asset", class: "stablecoin" }, model: { ...model, gate_passed: r.ready, state: "shadow" },
    dimensions: cohort[0].dims, coverage: 1, sources: 2, history_days: 10 }, stParams);
  check("#186: no passed version + standalone declaration: only the declared dimension is shown, overall withheld",
    nr.reasons[0] === "class_model_not_ready" && nr.overall === null && nr.dimensions.map((x) => x.key).join() === "liquidity", nr);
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
