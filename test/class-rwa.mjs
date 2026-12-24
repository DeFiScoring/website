/* RWA class model slice (#190): six factor groups from dated evidence, review expiry, counterevidence,
 * size never read for severity, no default subject, gate artifacts. Synthetic dossiers only.
 * Standalone: `node test/class-rwa.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels } from "../worker/lib/model-registry.js";
import {
  NEGATIVE_FIXTURE_KINDS, recordArtifact, gateMissing, gateFor,
  cardProblems, exclusionsProblems, hierarchyProblems, fixturesProblems, confidenceProblems,
} from "../worker/lib/class-gate.js";
import { decide } from "../worker/lib/asset-bands.js";
import { SOURCES_BY_FACTOR, RECOURSE_KINDS } from "../worker/lib/class-rwa.js";
import { FACTOR_GROUPS, SIZE_FIELDS, evaluateRwa, toDecideInput, selectSubjects, unsetThresholds } from "../worker/lib/class-rwa.js";
import { FIXTURES, FIXTURE_PARAMS, DECIDE_PARAMS, AS_OF, complete, daysBefore } from "./fixtures/class-rwa/dossiers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const ART = JSON.parse(read("docs/models/classes/rwa/artifacts.json"));
const DRAFT = JSON.parse(read("docs/models/classes/rwa/params.draft.json"));
const CARD = read("docs/models/cards/rwa.md");
const PROC = read("docs/models/rwa-evidence-review.md");

function run(dossier, params = FIXTURE_PARAMS) {
  const ev = evaluateRwa(dossier, params, { as_of: AS_OF });
  const inp = toDecideInput(ev, { as_of: AS_OF, gate_passed: true, model_state: "active", coverage: 1, sources: 3, history_days: 60 });
  return { ev, dec: inp && decide(inp, DECIDE_PARAMS) };
}
function meets(e, { ev, dec }) {
  const bad = [];
  if (e.subject_state && ev.subject_state !== e.subject_state) bad.push(["subject_state", ev.subject_state]);
  if (e.reason && !e.decision && ev.reason !== e.reason) bad.push(["reason", ev.reason]);
  if (e.decision === "rated" && dec?.state !== "rated") bad.push(["decision", dec?.state, dec?.reasons]);
  if (e.decision === "not_rated" && (!dec || dec.state === "rated" || !dec.reasons.includes(e.reason))) bad.push(["decision", dec?.state, dec?.reasons]);
  if (e.confidence && ev.confidence_level !== e.confidence) bad.push(["confidence", ev.confidence_level]);
  if (e.band && dec?.overall?.band !== e.band) bad.push(["band", dec?.overall?.band]);
  if (e.dimension && ev.dimensions.find((d) => d.key === e.dimension.key)?.severity !== e.dimension.severity) bad.push(["dimension", e.dimension.key]);
  if (e.factor && ev.factors[e.factor.key]?.state !== e.factor.state) bad.push(["factor", ev.factors[e.factor.key]]);
  if (e.note && !ev.notes?.includes(e.note)) bad.push(["note", ev.notes]);
  if ("nav_age_days" in e && ev.display?.nav_age_days !== e.nav_age_days) bad.push(["nav_age_days", ev.display?.nav_age_days]);
  return bad;
}

// ── 1. fixtures ─────────────────────────────────────────────────────────────
const outcome = new Map();
for (const f of FIXTURES) {
  const r = run(f.dossier);
  const bad = meets(f.expect, r);
  outcome.set(f.id, { ...r, ok: !bad.length });
  check(`fixture ${f.id} (${f.kind}): ${f.note}`, !bad.length, bad);
}

// ── 2. each factor group needs dated evidence ───────────────────────────────
for (const factor of FACTOR_GROUPS) {
  const { ev, dec } = run(complete(`rwa_drop_${factor}`, {}, (l) => l.filter((e) => e.factor !== factor)));
  check(`no evidence for ${factor} → undocumented, overall withheld`,
    ev.factors[factor].state === "undocumented" && dec && dec.state !== "rated" && dec.reasons.includes("required_dimension_insufficient"), { f: ev.factors[factor], dec: dec?.state });
}
{
  const { dec } = run(complete("rwa_no_ref", {}, (l) => l.map((e) => (e.factor === "settlement" ? { ...e, document_ref: "" } : e))));
  check("evidence item without a document reference is not evidence", dec.state !== "rated" && dec.reasons.includes("required_dimension_insufficient"));
}

// ── 3. issuer names confer nothing; no default subject ──────────────────────
{
  const named = run(complete("rwa_named", { entities: { issuer: null, issuer_name: "Large Famous Asset Manager", custodians: ["ent_custodian_1"] } }));
  const anon = run(complete("rwa_anon", { entities: { issuer: null, custodians: ["ent_custodian_1"] } }));
  check("issuer name with no entity id: unassigned, no dimensions, no decision", named.ev.subject_state === "unassigned" && !named.ev.dimensions.length && named.dec === null);
  check("a name changes nothing compared with no name", JSON.stringify({ ...named.ev, subject_id: 0 }) === JSON.stringify({ ...anon.ev, subject_id: 0 }));
  check("empty feed, no holdings → no subject selected", selectSubjects([], [], { rwa_ok: complete("rwa_ok") }).length === 0);
  check("feed rows without a reviewed dossier are not selected; no fallback subject",
    selectSubjects([{ subject_id: "rwa_x" }, { subject_id: "rwa_y" }], [], { rwa_ok: complete("rwa_ok") }).length === 0);
  check("holdings first, then feed, only with dossiers, no duplicates",
    JSON.stringify(selectSubjects([{ subject_id: "a" }, { subject_id: "b" }], [{ subject_id: "b" }], { a: {}, b: {} })) === JSON.stringify(["b", "a"]));
}

// ── 4. size never alters severity (property) ────────────────────────────────
{
  const sizes = [0, 1, 1e3, 1e6, 1e9, 1e12, null];
  let same = true, checked = 0;
  for (const f of FIXTURES) {
    const ref = JSON.stringify(run(f.dossier).ev.dimensions);
    for (const s of sizes) for (const k of SIZE_FIELDS) {
      const d = { ...f.dossier, size: { ...f.dossier.size, [k]: s } };
      checked++;
      if (JSON.stringify(run(d).ev.dimensions) !== ref) { same = false; console.log("  size changed", f.id, k, s); }
    }
  }
  check(`size fields never alter any dimension (${FIXTURES.length} fixtures × ${SIZE_FIELDS.length} fields × ${sizes.length} values)`, same && checked > 300);
  check("draft parameters read no size field for severity", Array.isArray(DRAFT.size_fields_read_for_severity) && DRAFT.size_fields_read_for_severity.length === 0);
  const big = outcome.get("large_no_redemption");
  check("large size with no recourse is still severe", big.dec.overall.band === "severe" && big.ev.display.size.nav_total === 9e11);
}

// ── 5. what every rated item shows ──────────────────────────────────────────
{
  const rated = FIXTURES.map((f) => outcome.get(f.id)).filter((o) => o.dec?.state === "rated");
  check("every rated item shows NAV age, review and next-review dates", rated.length >= 5 && rated.every((o) => Number.isFinite(o.ev.display.nav_age_days) && o.ev.display.reviewed_at && o.ev.display.next_review_at));
  check("every rated item links each dimension to its evidence items and date",
    rated.every((o) => o.ev.dimensions.every((d) => d.evidence_ids.length >= 1 && d.evidence_date && d.evidence_ids.every((id) => o.ev.display.evidence_ids.includes(id)))));
  const nav = outcome.get("complete_recent").ev.dimensions.find((d) => d.key === "nav_valuation");
  check("NAV source is recorded (published report vs on-chain feed)", nav.nav_source === "published_report");
  const onchain = run(complete("rwa_onchain", {}, (l) => l.map((e) => (e.factor === "nav_valuation" ? { ...e, source_class: "node_rpc", finding: { ...e.finding, nav_source: "onchain_feed" } } : e))));
  check("on-chain NAV feed distinguished and used at its own severity", onchain.ev.dimensions.find((d) => d.key === "nav_valuation").severity === FIXTURE_PARAMS.nav_valuation.onchain_feed_severity);
}

// ── 6. review expiry and counterevidence ladders ────────────────────────────
{
  const at = (days) => run(complete("rwa_rv", { review: { reviewed_at: "2026-01-01T00:00:00.000Z", next_review_at: new Date(Date.parse(AS_OF) - days * 86400000).toISOString(), reviewers: ["reviewer_a", "reviewer_b"] } }));
  const c0 = at(-1), c1 = at(29), c2 = at(31);
  check("review: current → High; expired within grace → Medium; past grace → review_expired, not rated",
    c0.ev.confidence_level === "High confidence" && c1.ev.confidence_level === "Medium confidence" && c1.dec.state === "rated" && c2.ev.subject_state === "review_expired" && c2.dec === null);
  const noReview = run(complete("rwa_norev", { review: {} }));
  check("no review record → review_pending, not rated", noReview.ev.subject_state === "review_pending" && noReview.dec === null);
  const stack = run(complete("rwa_stack", { review: { reviewed_at: "2026-01-01T00:00:00.000Z", next_review_at: "2026-11-20T00:00:00.000Z", reviewers: ["reviewer_a", "reviewer_b"] } },
    (l) => l.map((e) => (e.factor === "nav_valuation" ? { ...e, finding: { ...e.finding, frequency_days: 30, valuation_at: "2026-11-25T00:00:00.000Z" } } : e))));
  check("two lowering conditions stack to Low confidence", stack.ev.confidence_level === "Low confidence", stack.ev.notes);
  const oneResolver = run(complete("rwa_half", {}, (l) => [...l, { id: "e_c", subject_id: "rwa_half", factor: "reserve_attestation", contradicts: "e_att", document_ref: "synthetic-doc/c", document_date: "2026-11-25T00:00:00.000Z",
    source_class: "curated_research", reviewers: ["reviewer_a"], resolution: { outcome: "superseded", reviewers: ["reviewer_a"] } }]));
  check("counterevidence resolved by one reviewer stays unresolved → sources_in_conflict", oneResolver.dec.reasons.includes("sources_in_conflict"));
}

// ── 7. draft parameters abstain ─────────────────────────────────────────────
{
  const leaves = [];
  (function walk(o) { for (const v of Object.values(o)) { if (v && typeof v === "object") walk(v); else leaves.push(v); } })(DRAFT.params);
  check("published draft parameters: every limit and severity is null", leaves.length >= 20 && leaves.every((v) => v === null));
  check("draft onboarding is null with no effective date", Object.values(DRAFT.onboarding).every((v) => v === null));
  const d = run(complete("rwa_draft"), DRAFT.params);
  check("draft parameters → withheld, class_model_not_ready, unset thresholds listed", d.ev.subject_state === "withheld" && d.ev.reason === "class_model_not_ready" && d.ev.unset.length >= 15 && d.dec === null, d.ev);
  check("fixture parameters leave nothing unset", unsetThresholds(FIXTURE_PARAMS).length === 0);
  check("required factor groups agree between module and draft", JSON.stringify(DRAFT.required) === JSON.stringify(FACTOR_GROUPS) && JSON.stringify(DECIDE_PARAMS.dimensions.required) === JSON.stringify(FACTOR_GROUPS));
  const { ev } = run(complete("rwa_gate"));
  const g = decide({ ...toDecideInput(ev, { as_of: AS_OF, gate_passed: false, model_state: "shadow", coverage: 1, sources: 3, history_days: 60 }) }, DECIDE_PARAMS);
  check("gate not passed → decide() withholds with class_model_not_ready", g.state !== "rated" && g.reasons.includes("class_model_not_ready"));
}

// ── 8. gate artifacts ───────────────────────────────────────────────────────
const tally = (k) => { const xs = FIXTURES.filter((f) => f.kind === k); const passed = xs.filter((f) => outcome.get(f.id).ok).length; return { count: xs.length, passed, failed: xs.length - passed }; };
const fixturesArtifact = { positive: tally("positive"), negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, tally(k)])) };
check("card passes the #186 card check", cardProblems({ markdown: CARD }).length === 0, cardProblems({ markdown: CARD }));
check("exclusions, source hierarchy and confidence rules pass",
  !exclusionsProblems(ART.exclusions).length && !hierarchyProblems(ART.source_hierarchy).length && !confidenceProblems(ART.confidence_rules).length,
  [exclusionsProblems(ART.exclusions), hierarchyProblems(ART.source_hierarchy), confidenceProblems(ART.confidence_rules)]);
check("fixtures artifact derived from results passes (every negative kind present)", fixturesProblems(fixturesArtifact).length === 0, fixturesProblems(fixturesArtifact));
{
  const table = Object.fromEntries([...CARD.matchAll(/^\| (\w+) \| (\d+) \| (\d+) \| (\d+) \|$/gm)].map((m) => [m[1], { count: +m[2], passed: +m[3], failed: +m[4] }]));
  const expected = { positive: fixturesArtifact.positive, ...fixturesArtifact.negative };
  check("card fixture table matches the fixtures artifact", Object.keys(table).length === 7 && Object.entries(table).every(([k, v]) => JSON.stringify(v) === JSON.stringify(expected[k])), { table, expected });
}
check("every exclusion id is named in the card", ART.exclusions.items.every((e) => CARD.includes("`" + e.id + "`")));
check("source hierarchy covers all six factor groups", FACTOR_GROUPS.every((k) => ART.source_hierarchy.features.some((f) => f.feature === k)));
check("every reason the module can give for exclusion is in the exclusions artifact",
  FIXTURES.map((f) => outcome.get(f.id).ev).filter((e) => e.subject_state === "excluded" || e.subject_state === "unassigned").every((e) => ART.exclusions.items.some((x) => x.id === e.reason)));
{
  const T0 = "2026-12-10T00:00:00.000Z";
  const db = new D1(path.join(root, "migrations"));
  await registerLegacyModels(db, T0);
  await registerFamily(db, { family_id: "rwa-risk", quantity: "risk_severity", description: "#190 draft", outside_gate: 0 }, T0);
  const v = await registerVersion(db, { family_id: "rwa-risk", version: "0.1.0-draft", class_label: "rwa", subject_types: ["asset"], params: DECIDE_PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/rwa.md" }, T0);
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "draft", at: T0 });
  const content = { model_card: { markdown: CARD }, exclusions: ART.exclusions, source_hierarchy: ART.source_hierarchy, fixtures: fixturesArtifact, confidence_rules: ART.confidence_rules };
  for (const [k, c] of Object.entries(content)) await recordArtifact(db, v.version_id, k, c, { author_role: "risk_research", at: T0 });
  const missing = await gateMissing(db, v.version_id);
  check("all five artifacts pass structurally; only reviewer sign-off is missing", missing.length === 5 && missing.every((m) => m.endsWith("(no reviewer sign-off)")), missing);
  let err = null;
  try { await transition(db, v.version_id, "canary", { actor_role: "model_owner", reason: "attempt", at: T0, gate: gateFor(db) }); } catch (e) { err = e; }
  check("promotion refused while the gate is not passed", err?.code === "gate_not_passed", err?.message);
}

// ── 9. claims: no legal-standing, eligibility or suitability statement ──────
{
  const outputs = JSON.stringify(FIXTURES.map((f) => outcome.get(f.id)));
  check("outputs carry no compliance, eligibility, suitability or legal-advice wording", !/complian|eligib|suitab|legal advice|accredited|qualified investor/i.test(outputs));
  for (const [name, md] of [["card", CARD], ["review procedure", PROC]]) {
    const affirm = md.split(/(?<=[.!?])\s+/).filter((s) => /complian|eligib|suitab|legal advice|regulatory standing/i.test(s) && !/\b(not|never|no)\b/i.test(s));
    check(`${name}: any legal/eligibility wording appears only in a negation`, affirm.length === 0, affirm);
  }
  check("card and procedure name the owner and the deferred dependencies", /Owner:/.test(CARD) && /#184/.test(PROC) && /#116/.test(PROC) && /#117/.test(PROC));
}

// ── S05-035: attestation age runs from its period end; scope is read ───────
{
  const swapAtt = (fn) => (l) => l.map((e) => (e.factor === "reserve_attestation" ? fn(e) : e));
  const ev = (d) => evaluateRwa(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const att = (e) => e.dimensions.find((d) => d.key === "reserve_attestation");
  const base = ev(complete("rwa_att_base"));
  check("attestation: a full-holdings attestation published 20 days ago leaves confidence high", base.confidence_level === "High confidence" && att(base).attestation.scope === "holdings", base.confidence_level);
  const oldPeriod = ev(complete("rwa_att_period", {}, swapAtt((e) => ({ ...e, document_date: daysBefore(5), finding: { ...e.finding, period_end: daysBefore(150) } }))));
  check("attestation: published 5 days ago about a period that ended 150 days ago is stale (age from period end)",
    att(oldPeriod).state === "stale" && att(oldPeriod).attestation.period_end === daysBefore(150) && att(oldPeriod).attestation.age_days === 150, att(oldPeriod));
  const midPeriod = ev(complete("rwa_att_mid", {}, swapAtt((e) => ({ ...e, document_date: daysBefore(2), finding: { ...e.finding, period_end: daysBefore(60) } }))));
  check("attestation: a recent publication about a 60-day-old period lowers confidence (past the confidence limit)",
    midPeriod.confidence_level === "Medium confidence" && midPeriod.notes.includes("attestation_past_confidence_limit"), midPeriod.notes);
  const partial = ev(complete("rwa_att_partial", {}, swapAtt((e) => ({ ...e, finding: { ...e.finding, scope: "cash_only" } }))));
  check("attestation: a partial scope lowers confidence and leaves severity unchanged",
    partial.confidence_level === "Medium confidence" && partial.notes.includes("attestation_scope_partial") && att(partial).severity === att(base).severity, partial.notes);
  const noScope = ev(complete("rwa_att_noscope", {}, swapAtt((e) => ({ ...e, finding: { ...e.finding, scope: undefined } }))));
  check("attestation: an unstated scope lowers confidence", noScope.notes.includes("attestation_scope_unstated") && noScope.confidence_level === "Medium confidence");
  const badPeriod = ev(complete("rwa_att_bad", {}, swapAtt((e) => ({ ...e, finding: { ...e.finding, period_end: "not-a-date" } }))));
  check("attestation: an unparseable period end falls back to the publication date, recorded as no period", att(badPeriod).attestation.period_end === null && att(badPeriod).state === "assessed");
}

// ── S05-033: NAV past the issuer's disclosed valuation frequency is withheld ──
{
  const ev = (d) => evaluateRwa(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const navDim = (e) => e.dimensions.find((d) => d.key === "nav_valuation");
  const withNav = (id, age, finding) => complete(id, {}, (l) => l.map((e) => (e.factor === "nav_valuation" ? { ...e, document_date: daysBefore(age), finding: { ...e.finding, valuation_at: daysBefore(age), ...finding } } : e)));
  const daily = ev(withNav("rwa_nav_daily_late", 2, { frequency_days: 1 }));
  check("NAV: a daily-valued fund whose latest NAV is 2 days old is stale (overdue vs disclosed frequency) though inside both limits",
    navDim(daily).state === "stale" && navDim(daily).nav_stale_reason === "nav_overdue_vs_disclosed_frequency" && navDim(daily).nav_disclosure.bound_days === 1, navDim(daily));
  const r = run(withNav("rwa_nav_daily_late_dec", 2, { frequency_days: 1 }));
  check("NAV: overdue vs disclosure is not rated (input_stale)", r.dec?.state !== "rated" && r.dec?.reasons?.includes("input_stale"), r.dec?.reasons);
  check("NAV: overdue NAV withholds the NAV-derived size and says why; other size fields stay", daily.display.size.nav_total === null
    && daily.display.nav_total_withheld === "nav_overdue_vs_disclosed_frequency" && daily.display.size.distributed === 1_000_000);
  const lag = ev(withNav("rwa_nav_lag", 2, { frequency_days: 1, publication_lag_days: 1 }));
  check("NAV: a disclosed publication lag extends the bound (1 + 1 day, 2 days old is current)", navDim(lag).state === "assessed" && navDim(lag).nav_disclosure.bound_days === 2 && lag.display.size.nav_total === 1_150_000);
  const weekly = ev(withNav("rwa_nav_weekly", 5, { frequency_days: 7 }));
  check("NAV: a weekly NAV 5 days old is current; only the class confidence limit applies", navDim(weekly).state === "assessed" && weekly.notes.includes("nav_age_past_confidence_limit") && !weekly.notes.includes("nav_overdue_vs_disclosed_frequency"));
  const monthly = ev(withNav("rwa_nav_monthly", 15, { frequency_days: 30 }));
  check("NAV: the class abstention limit still binds when the disclosed frequency is looser", navDim(monthly).nav_stale_reason === "nav_age_past_abstention_limit" && monthly.display.size.nav_total === null);
  const unstated = ev(withNav("rwa_nav_nofreq", 1, { frequency_days: undefined }));
  check("NAV: an unstated (or non-positive) frequency lowers confidence and is published as null, never assumed",
    unstated.confidence_level === "Medium confidence" && unstated.notes.includes("nav_disclosed_frequency_unstated") && navDim(unstated).nav_disclosure.frequency_days === null
    && ev(withNav("rwa_nav_zero", 1, { frequency_days: 0 })).notes.includes("nav_disclosed_frequency_unstated"));
  // #190: limits compare the exact age; only the published figure is rounded (DFS-20261218-S13).
  const fiveMin = 5 / 1440;
  const justPast = ev(withNav("rwa_nav_conf_5min", 3 + fiveMin, { frequency_days: 7 }));
  check("#190 NAV: 3 days and 5 minutes is past a 3-day confidence limit, though it displays as 3.00",
    justPast.notes.includes("nav_age_past_confidence_limit") && justPast.display.nav_age_days === 3, { notes: justPast.notes, age: justPast.display.nav_age_days });
  const atLimit = ev(withNav("rwa_nav_conf_exact", 3, { frequency_days: 7 }));
  check("#190 NAV: exactly at the confidence limit is not past it", !atLimit.notes.includes("nav_age_past_confidence_limit"), atLimit.notes);
  const overdue = ev(withNav("rwa_nav_bound_5min", 2 + fiveMin, { frequency_days: 1, publication_lag_days: 1 }));
  check("#190 NAV: 5 minutes past the disclosed bound is overdue and withholds NAV", navDim(overdue).nav_stale_reason === "nav_overdue_vs_disclosed_frequency" && overdue.display.size.nav_total === null, navDim(overdue));
  const abst = ev(withNav("rwa_nav_abstain_5min", 10 + fiveMin, { frequency_days: 30 }));
  check("#190 NAV: 5 minutes past the abstention limit is stale", navDim(abst).nav_stale_reason === "nav_age_past_abstention_limit", navDim(abst));
  // Owner decisions 2026-12-23 (#190): later-dated and conflicting NAVs support no figure.
  const later = ev(withNav("rwa_nav_later", 1, { frequency_days: 7, valuation_at: daysBefore(-1) }));
  check("#190 NAV: valued after the evaluation time is insufficient, with no age and no total", navDim(later).state === "insufficient" && navDim(later).reason === "nav_valued_after_evaluation_time"
    && later.display.nav_age_days === null && later.display.size.nav_total === null && later.display.nav_total_withheld === "nav_valued_after_evaluation_time" && later.display.size.distributed === 1_000_000, navDim(later));
  check("#190 NAV: a later-dated valuation is not rated", run(withNav("rwa_nav_later_dec", 1, { frequency_days: 7, valuation_at: daysBefore(-1) })).dec?.state !== "rated");
  const bad = ev(withNav("rwa_nav_baddate", 1, { frequency_days: 7, valuation_at: "last week" }));
  check("#190 NAV: a valuation time that is not a date is insufficient, never fresh", navDim(bad).state === "insufficient" && navDim(bad).reason === "nav_valuation_time_invalid" && bad.display.size.nav_total === null, navDim(bad));
  const second = (id, patch, finding) => complete(id, {}, (l) => { const e = l.find((x) => x.factor === "nav_valuation"); return [...l, { ...e, id: "e_nav_second", finding: { ...e.finding, ...finding }, ...patch }]; });
  const clash = ev(second("rwa_nav_clash", {}, { frequency_days: 7 }));
  check("#190 NAV: two different findings on one date conflict and withhold the total", navDim(clash).state === "conflicting" && clash.display.size.nav_total === null && clash.display.nav_total_withheld === "nav_conflicting", navDim(clash));
  const same = ev(second("rwa_nav_same", {}, {}));
  check("#190 NAV: two documents that agree still show the total", navDim(same).state === "assessed" && same.display.size.nav_total === 1_150_000 && same.display.nav_total_withheld === null, navDim(same));
  const none = ev(complete("rwa_nav_none", {}, (l) => l.filter((e) => e.factor !== "nav_valuation")));
  check("NAV: no NAV evidence withholds the NAV-derived size (nav_undocumented)", none.display.size.nav_total === null && none.display.nav_total_withheld === "nav_undocumented");
}

// ── S05-036: settlement and recourse rest on dated documentary terms ───────
{
  const ev = (d) => evaluateRwa(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const D = (e, k) => e.dimensions.find((d) => d.key === k);
  const edit = (factor, fn) => (l) => l.map((e) => (e.factor === factor ? fn(e) : e));
  const art = Object.fromEntries(ART.source_hierarchy.features.map((f) => [f.feature, f.sources]));
  check("each factor's readable source classes equal the class source hierarchy artifact",
    FACTOR_GROUPS.every((f) => JSON.stringify(SOURCES_BY_FACTOR[f]) === JSON.stringify(art[f])), { code: SOURCES_BY_FACTOR, art });
  const base = ev(complete("rwa_terms_base"));
  check("terms read are published with document ref, date and source", D(base, "settlement").terms?.document_ref === "synthetic-doc/rwa_terms_base/e_settle"
    && D(base, "settlement").terms.source_class === "issuer_filing" && D(base, "gates_recourse").terms?.document_date === daysBefore(20) && base.ignored_evidence.length === 0);
  const chain = ev(complete("rwa_terms_chain", {}, edit("settlement", (e) => ({ ...e, source_class: "indexer" }))));
  check("a settlement term from a chain read is not read (source_not_in_hierarchy); the factor is undocumented",
    D(chain, "settlement").state === "insufficient" && chain.ignored_evidence.some((i) => i.id === "e_settle" && i.reason === "source_not_in_hierarchy"), chain.ignored_evidence);
  const gateRpc = ev(complete("rwa_terms_gaterpc", {}, edit("gates_recourse", (e) => ({ ...e, source_class: "node_rpc" }))));
  check("gate rights and recourse from a node read are not terms (terms_need_documentary_source); gates used still come from dated events",
    D(gateRpc, "gates_recourse").state === "insufficient" && gateRpc.ignored_evidence.some((i) => i.reason === "terms_need_documentary_source"), gateRpc.ignored_evidence);
  const future = ev(complete("rwa_terms_future", {}, (l) => [...edit("settlement", (e) => e)(l),
    { ...l.find((e) => e.factor === "settlement"), id: "e_settle_new", document_date: daysBefore(3), finding: { settlement_days: 10, restricted: true, effective_from: daysBefore(-30) } }]));
  check("amended terms published before the as-of but effective after it are not read; the terms in force are",
    D(future, "settlement").terms.document_ref.endsWith("/e_settle") && D(future, "settlement").severity === D(base, "settlement").severity
    && future.ignored_evidence.some((i) => i.id === "e_settle_new" && i.reason === "terms_not_yet_effective"), D(future, "settlement"));
  const inForce = ev(complete("rwa_terms_inforce", {}, (l) => [...l,
    { ...l.find((e) => e.factor === "settlement"), id: "e_settle_new", document_date: daysBefore(3), finding: { settlement_days: 10, restricted: true, effective_from: daysBefore(1) } }]));
  check("once effective, the amended terms are read", D(inForce, "settlement").terms.effective_from === daysBefore(1) && D(inForce, "settlement").severity > D(base, "settlement").severity);
  const expired = ev(complete("rwa_terms_expired", {}, edit("gates_recourse", (e) => ({ ...e, finding: { ...e.finding, effective_until: daysBefore(2) } }))));
  check("terms whose effective period ended are not read (terms_expired)", D(expired, "gates_recourse").state === "insufficient" && expired.ignored_evidence.some((i) => i.reason === "terms_expired"));
  const badDate = ev(complete("rwa_terms_baddate", {}, edit("settlement", (e) => ({ ...e, finding: { ...e.finding, effective_from: "soon" } }))));
  check("an unparseable effective date is not read (terms_effective_date_invalid)", badDate.ignored_evidence.some((i) => i.reason === "terms_effective_date_invalid"));
  const noDays = ev(complete("rwa_terms_nodays", {}, edit("settlement", (e) => ({ ...e, finding: { restricted: false } }))));
  check("an unstated settlement period is insufficient (settlement_indicator_unstated), not scored as the worst case",
    D(noDays, "settlement").state === "insufficient" && D(noDays, "settlement").severity === undefined && D(noDays, "settlement").missing_indicators.join() === "settlement_days" && noDays.notes.includes("settlement_indicator_unstated"));
  const noRestr = ev(complete("rwa_terms_norestr", {}, edit("settlement", (e) => ({ ...e, finding: { settlement_days: 2 } }))));
  check("an unstated transfer restriction is insufficient, not read as unrestricted", D(noRestr, "settlement").missing_indicators?.join() === "restricted");
  const oddRecourse = ev(complete("rwa_terms_recourse", {}, edit("gates_recourse", (e) => ({ ...e, finding: { gate_right: false, recourse: "best_efforts" } }))));
  check(`a recourse value outside ${RECOURSE_KINDS.join("/")} is insufficient, not read as recourse`, D(oddRecourse, "gates_recourse").state === "insufficient" && D(oddRecourse, "gates_recourse").missing_indicators.join() === "recourse");
  const noGateRight = run(complete("rwa_terms_nogate", {}, edit("gates_recourse", (e) => ({ ...e, finding: { recourse: "claim_on_issuer" } }))));
  check("an unstated gate right withholds the rating (required_dimension_insufficient)", noGateRight.dec?.state !== "rated" && noGateRight.dec?.reasons?.includes("required_dimension_insufficient"), noGateRight.dec?.reasons);
}

// ── #621 regressions: point in time, same-day conflicts and redelivery ──────
{
  const E = (d) => evaluateRwa(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const dimOf = (o, k) => o.dimensions.find((x) => x.key === k);
  const base = complete("rwa_621_base");
  const future = E(complete("rwa_621_future_review", { review: { reviewed_at: daysBefore(-5), next_review_at: daysBefore(-95), reviewers: ["r1", "r2"] } }));
  check("#621: a review recorded after the evaluation time is not known yet (review_pending, display shows no review)",
    future.subject_state === "review_pending" && future.notes.includes("review_recorded_after_evaluation_time") && future.display.reviewed_at === null, { s: future.subject_state, d: future.display });
  const twin = (list) => [...list, { ...list.find((e) => e.factor === "legal_claim"), id: "e_legal_twin", finding: { instrument: "fund_share", position: "subordinated", governing_law_recorded: true } }];
  const a = E(complete("rwa_621_sameday", {}, twin)), b = E(complete("rwa_621_sameday", {}, (l) => twin(l).reverse()));
  check("#621: two same-day items with different findings are conflicting, in either input order",
    dimOf(a, "legal_claim").state === "conflicting" && JSON.stringify(dimOf(a, "legal_claim")) === JSON.stringify(dimOf(b, "legal_claim")) && dimOf(a, "legal_claim").same_day_conflict.length === 2, dimOf(a, "legal_claim"));
  const agree = E(complete("rwa_621_agree", {}, (l) => [...l, { ...l.find((e) => e.factor === "legal_claim"), id: "e_legal_copy" }]));
  check("#621: same-day items that agree are not a conflict; the pick is by id, not input order", dimOf(agree, "legal_claim").state === dimOf(E(base), "legal_claim").state);
  const dup = E(complete("rwa_621_dup", {}, (l) => [...l, l[0]]));
  check("#621: an identical redelivered evidence item collapses (ids listed once)", JSON.stringify(dup.display.evidence_ids) === JSON.stringify(E(base).display.evidence_ids));
  const clash = E(complete("rwa_621_clash", {}, (l) => [...l, { ...l[0], document_ref: "a-different-document" }]));
  check("#621: two different items under one id are both ignored, with a reason", !clash.display.evidence_ids.includes(base.evidence[0].id) && (clash.ignored_evidence || []).some((x) => x.reason === "duplicate_id_conflicting_content"), clash.ignored_evidence);
}

// ── #621 robustness regression (NAV limit compared on the exact age) ────────
{
  const at = new Date(Date.parse(AS_OF) + 60000).toISOString(); // one minute past the fixture's 1-day disclosed frequency
  const ev = evaluateRwa(complete("rwa_nav_edge"), FIXTURE_PARAMS, { as_of: at });
  const nav = ev.dimensions.find((d) => d.key === "nav_valuation");
  check("#621: a NAV one minute past its disclosed frequency is stale (age is not rounded before the comparison)",
    nav.state === "stale" && nav.nav_stale_reason === "nav_overdue_vs_disclosed_frequency" && nav.nav_age_days === 1, nav);
}

// ── evidence fields (#190): priority, instrument, custodian, reviewer, attestation type ──
{
  const swap = (factor, fn) => (l) => l.map((e) => (e.factor === factor ? fn(e) : e));
  const evalWith = (id, over, fn = (l) => l) => evaluateRwa(complete(id, over, fn), FIXTURE_PARAMS, { as_of: AS_OF });
  const dimOf = (ev, key) => ev.dimensions.find((d) => d.key === key);
  const base = evalWith("rwa_fields");
  const legal = dimOf(base, "legal_claim");
  check("#190: the legal dimension names the priority, the instrument and the structure it read",
    legal.state === "assessed" && legal.position === "senior_unsecured" && legal.instrument === "fund_share" && legal.structure === "fund_share", legal);
  const direct = dimOf(evalWith("rwa_direct", {}, swap("legal_claim", (e) => ({ ...e, finding: { ...e.finding, instrument: "direct_claim" } }))), "legal_claim");
  check("#190: a direct_claim finding on a fund_share subject is conflicting, never assessed",
    direct.state === "conflicting" && direct.conflict_reason === "instrument_differs_from_structure" && direct.severity === undefined, direct);
  const noInst = dimOf(evalWith("rwa_noinst", {}, swap("legal_claim", (e) => ({ ...e, finding: { position: "senior_secured" } }))), "legal_claim");
  check("#190: an unstated instrument is insufficient and is named", noInst.state === "insufficient" && noInst.missing_indicators.includes("instrument"), noInst);
  const d = complete("rwa_nocust");
  const noCust = evaluateRwa({ ...d, entities: { ...d.entities, custodians: [] } }, FIXTURE_PARAMS, { as_of: AS_OF });
  const cust = dimOf(noCust, "issuer_custodian");
  check("#190: no custodian entity is insufficient, not independence", cust.state === "insufficient" && cust.missing_indicators.includes("custodian") && cust.severity === undefined, cust);

  const unread = evalWith("rwa_norev", {}, swap("settlement", (e) => ({ ...e, reviewers: [] })));
  check("#190: a finding with no reviewer is not read, and the reason is listed",
    dimOf(unread, "settlement").state === "insufficient" && unread.ignored_evidence.some((x) => x.factor === "settlement" && x.reason === "no_reviewer"), unread.ignored_evidence);
  const counter = evalWith("rwa_counter", {}, (l) => { const e = l.find((x) => x.factor === "legal_claim");
    return [...l, { ...e, id: "e_counter", contradicts: e.id, reviewers: [], document_date: daysBefore(2), finding: { instrument: "fund_share", position: "equity_like" } }]; });
  check("#190: unreviewed counterevidence is never dropped: the factor stays conflicting",
    dimOf(counter, "legal_claim").state === "conflicting" && !counter.ignored_evidence.some((x) => x.id === "e_counter"), dimOf(counter, "legal_claim"));
  const att = (finding) => evalWith("rwa_att", {}, swap("reserve_attestation", (e) => ({ ...e, finding: { ...e.finding, ...finding } })));
  const shown = (ev) => dimOf(ev, "reserve_attestation").attestation;
  check("#190: the attestation type is shown as the document states it", shown(att({ type: "attestation" }))?.type === "attestation" && shown(att({ type: "audit" }))?.type === "audit", shown(att({})));
  check("#190: an unstated attestation type is shown as null, never as an audit", shown(att({ type: undefined }))?.type === null, shown(att({ type: undefined })));
  check("#190: an unstated reporting period is flagged; a stated one is not",
    att({ period_end: undefined }).notes.includes("attestation_period_unstated") && !att({ period_end: daysBefore(20) }).notes.includes("attestation_period_unstated"), att({ period_end: daysBefore(20) }).notes);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
