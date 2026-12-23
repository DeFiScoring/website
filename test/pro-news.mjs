// #853–#855: source admission by permitted use, grouping by origin with
// disputed claims kept apart, and news mapped to holdings with corrections.
// Synthetic documents only; fetch is refused for the whole run.
import { newsReplayCases, reviewNewsReplay } from "../scripts/replay-news-claims.mjs";
import { decideUse, validateSource, itemTimes, newsComparison, registerState, removeSource, outputItems } from "../assets/js/pro/news-sources.js";
import { groupByOrigin, combinable, combine, asKnown, governanceStage, conflictTable, evaluateHoldout } from "../assets/js/pro/claim-groups.js";
import { affectedHoldings, applyClaim, sideBySide, applyCorrection, incidentState, onArticleChanged, newsIncidentAttachment, reviewNewsReportSection } from "../assets/js/pro/news-impact.js";
import { SOURCES, LICENCES, ITEMS, USD_REPLAY, GOVERNANCE, NEWS_BOOK, NEWS_CLAIMS, STATEMENT, OBSERVATION, NEWS_AT } from "../assets/js/pro/news-samples.js";
import { fieldDecision, registerProblems } from "../worker/lib/licence-register.js";
import { attachmentDraft } from "../assets/js/pro/attachments.js";
import { buildRevision } from "../assets/js/pro/revision.js";
import { previewModel, defaultLayout } from "../assets/js/pro/composer.js";
import { TEMPLATES } from "../assets/js/pro/library.js";
import { toPrintHTML, toCSV, toJSON } from "../assets/js/pro/export.js";

globalThis.fetch = () => { throw new Error("network refused in this suite"); };
let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  " + String(JSON.stringify(d)).slice(0, 400)}`); };
const src = (id) => SOURCES.find((s) => s.source_id === id);
const licenceCheck = (id, ch, at) => fieldDecision(LICENCES, id, ch, Date.parse(at));
const ctx = { audience: "owner", territory: "EU", at: NEWS_AT, licenceCheck };

console.log("#853 permitted use");
check("the synthetic licence register is itself valid", registerProblems(LICENCES).length === 0, registerProblems(LICENCES));
check("every sample source passes review", SOURCES.every((s) => validateSource(s).length === 0), SOURCES.map(validateSource));
check("allowed: internal display of on-chain evidence", decideUse(src("src_chain"), { use: "internal_display", audience: "owner", territory: "EU", at: NEWS_AT }).allowed);
const governanceSource = { ...src("src_issuer"), source_id: "src_governance", evidence_ref: "ev_gov_vote", kind: "governance_record" };
check("reviewed governance records support an explicit purpose with retention and an opaque evidence ref", validateSource(governanceSource).length === 0 && decideUse(governanceSource, { use: "internal_display", ...ctx }).allowed && decideUse(governanceSource, { use: "redistribution", ...ctx }).reason === "permission_missing");
check("denied: model ingestion of an issuer notice (no right)", decideUse(src("src_issuer"), { use: "model_ingestion", audience: "owner", territory: "EU", at: NEWS_AT }).reason === "permission_missing");
check("allowed: a derived summary of licensed reporting, with its attribution", (() => { const d = decideUse(src("src_wire"), { use: "derived_summary", ...ctx }, { licenceCheck }); return d.allowed && d.attribution === "Synthetic Wire"; })());
check("denied: third-party redistribution of licensed reporting", decideUse(src("src_wire"), { use: "redistribution", ...ctx }, { licenceCheck }).allowed === false);
check("denied: licensed reporting when the licence register was not consulted", decideUse(src("src_wire"), { use: "internal_display", ...ctx }).reason === "licence_not_checked");
check("denied: a new audience", decideUse(src("src_wire"), { use: "internal_display", ...ctx, audience: "team" }, { licenceCheck }).reason === "audience_not_granted");
check("denied: a territory not granted", decideUse(src("src_wire"), { use: "internal_display", ...ctx, territory: "APAC" }, { licenceCheck }).reason === "territory_not_granted");
const withoutTerritories = { ...src("src_chain"), rights: { internal_display: { audiences: ["owner"] } } };
check("denied: missing territory list or missing requested territory", [
  decideUse(withoutTerritories, { use: "internal_display", ...ctx }),
  decideUse(src("src_chain"), { use: "internal_display", ...ctx, territory: undefined }),
].every((d) => d.reason === "territory_not_granted"));
check("denied: an expired right", decideUse(src("src_reg"), { use: "internal_display", ...ctx }).reason === "right_expired");
check("denied: a right expires at its declared end instant", decideUse(src("src_wire"), { use: "internal_display", ...ctx, at: "2026-12-31T00:00:00Z" }, { licenceCheck }).reason === "right_expired");
check("denied: a right whose licence expired in the register", decideUse(src("src_wire"), { use: "internal_display", ...ctx, at: "2026-12-30T00:00:00Z" }, { licenceCheck: (id, ch) => fieldDecision(LICENCES, id, ch, Date.parse("2027-02-01")) }).allowed === false);
check("denied: a missing, unrecognized or unattributed licence result", [null, {}, { decision: "permitted_with_attribution" }].every((result) =>
  !decideUse(src("src_wire"), { use: "derived_summary", ...ctx }, { licenceCheck: () => result }).allowed));
check("denied: an unknown use", decideUse(src("src_chain"), { use: "training", ...ctx }).reason === "unknown_use");
check("denied: an unreviewed source", decideUse({ ...src("src_chain"), reviewed: null }, { use: "internal_display", ...ctx }).reason === "source_not_admitted");
check("denied: source revision or review after use", [
  { ...src("src_chain"), revision_at: "2026-12-11T00:00:00Z" },
  { ...src("src_chain"), reviewed: { by: "reviewer_1", at: "2026-12-11T00:00:00Z" } },
].every((s) => decideUse(s, { use: "internal_display", ...ctx }).reason === "source_not_known_at_cutoff"));
check("refused: remote browsing is not a retrieval policy", validateSource({ ...src("src_chain"), retrieval_policy: "remote_browsing" }).includes("retrieval policy not allowed"));
check("refused: a raw URL as the evidence reference", validateSource({ ...src("src_chain"), evidence_ref: "https://example.test/a" }).includes("evidence reference is not opaque"));

const t = itemTimes(ITEMS.find((i) => i.item_id === "it_reg"));
check("six times kept apart; an unknown occurrence stays unknown", t.occurrence_at === "unknown" && t.published_at === "2026-03-12T18:00:00Z" && t.first_observed_at === "2026-03-12T18:30:00Z" && t.corrected_at === "unknown" && t.knowledge_cutoff === NEWS_AT, t);
const ti = itemTimes(ITEMS.find((i) => i.item_id === "it_issuer"));
check("publication, first observation and correction are not merged", ti.published_at !== ti.first_observed_at && ti.corrected_at === "2026-03-13T09:00:00Z" && ti.effective_at === "unknown");
check("impossible calendar dates stay unknown without changing other timestamps", itemTimes({ ...ITEMS[0], first_observed_at: "2026-02-30T02:05:00Z" }).first_observed_at === "unknown" && itemTimes(ITEMS[0]).effective_at === "2026-03-11T02:00:00Z");

const onlyChain = newsComparison(SOURCES.filter((s) => s.kind === "onchain_event"), ITEMS, ctx);
check("no admitted external source: the news comparison is unavailable", onlyChain.state === "unavailable" && /No external news source/.test(onlyChain.reason));
check("…and the permitted on-chain evidence remains", onlyChain.evidence.map((i) => i.item_id).join() === "it_peg_chain" && onlyChain.remote_browsing === false);
const full = newsComparison(SOURCES, ITEMS, ctx);
check("with admitted sources the comparison is available and the expired source stays hidden", full.state === "available" && full.external.some((i) => i.item_id === "it_wire") && !full.external.some((i) => i.item_id === "it_reg") && full.hidden_items === 1, full);

const st = registerState(SOURCES, { recap_book: ["it_issuer", "it_peg_chain"], export_q1: ["it_peg_chain"], model_ctx_1: ["it_issuer"] });
const before = outputItems(st, ITEMS, "recap", ctx);
check("before removal the issuer notice is in a recap", before.items.some((i) => i.item_id === "it_issuer"));
const wireItem = ITEMS.find((item) => item.item_id === "it_wire");
const wireRecap = outputItems(st, [{ ...wireItem, article_body: "Unlicensed example text" }], "recap", ctx).items[0];
check("a recap carries the reviewed derivative and attribution without the article or its title", wireRecap?.attribution === "Synthetic Wire" && wireRecap.derived_summary === wireItem.derived_summary && !Object.hasOwn(wireRecap, "article_body") && !Object.hasOwn(wireRecap, "title"));
check("derived rights without a reviewed summary do not emit a recap item", outputItems(st, [{ ...wireItem, derived_summary: null }], "recap", ctx).denied[0]?.reason === "summary_unavailable");
const timeCases = [
  { ...ITEMS[0], item_id: "it_future", first_observed_at: "2026-12-10T13:00:00Z" },
  { ...ITEMS[0], item_id: "it_untimed", first_observed_at: null },
  { ...ITEMS[0], item_id: "it_corrected_later", corrected_at: "2026-12-10T13:00:00Z" },
  { ...ITEMS[0], item_id: "it_corrected_unknown", corrected_at: "unknown" },
  { ...ITEMS[0], item_id: "it_effective_later", effective_at: "2026-12-15T00:00:00Z" },
];
const timed = outputItems(st, timeCases, "display", ctx);
check("first observation and correction enforce the cutoff while a future effective date stays independent", timed.items.map((i) => i.item_id).join() === "it_effective_later" && timed.denied.length === 4 && timed.denied.every((d) => d.reason === "item_not_known_at_cutoff"));
check("a historical cutoff does not assume a later review", outputItems(st, ITEMS.slice(0, 1), "display", { ...ctx, cutoff: "2026-11-15T00:00:00Z" }).denied[0]?.reason === "source_not_known_at_cutoff");
check("duplicate source records are ambiguous for both display and other outputs", outputItems(registerState([src("src_chain"), src("src_chain")]), ITEMS.slice(0, 1), "export", ctx).denied[0]?.reason === "source_ambiguous" && newsComparison([src("src_chain"), src("src_chain")], ITEMS, ctx).evidence.length === 0);
check("only the expressly permitted evidence reaches the report recipient", outputItems(st, ITEMS, "export", { ...ctx, audience: "recipient" }).items.map((i) => i.item_id).join() === "it_peg_chain");
const rm = removeSource(st, "src_issuer", "2026-12-10T13:00:00Z", ITEMS);
check("removal invalidates exactly the caches that held its items", JSON.stringify(rm.invalidated) === JSON.stringify(["model_ctx_1", "recap_book"]) && rm.state.caches.export_q1, rm.invalidated);
const partial = removeSource(st, "src_issuer", "2026-12-10T13:00:00Z", ITEMS.slice(0, 1));
check("incomplete cache provenance invalidates unknown dependencies and preserves known unaffected caches", partial.invalidated.join() === rm.invalidated.join() && partial.state.caches.export_q1);
const retry = removeSource(rm.state, "src_issuer", "2026-12-11T13:00:00Z", ITEMS);
check("retry keeps the original removal time and remaining cache", !retry.invalidated.length && retry.state.caches.export_q1 && retry.state.sources.find((s) => s.source_id === "src_issuer").removed_at === "2026-12-10T13:00:00Z");
for (const out of ["recap", "export", "model_context", "display"]) {
  const r = outputItems(rm.state, ITEMS, out, ctx);
  check(`after removal the item never reappears in a ${out}`, !r.items.some((i) => i.item_id === "it_issuer") && r.denied.some((d) => d.item_id === "it_issuer"), r);
}
check("on-chain evidence is still exportable after the removal", outputItems(rm.state, ITEMS, "export", ctx).items.some((i) => i.item_id === "it_peg_chain"));
const removedChain = removeSource(st, "src_chain", "2026-12-10T13:00:00Z", ITEMS);
check("removal revokes a previously granted export and model use even at an older cutoff", ["export", "model_context"].every((out) => outputItems(removedChain.state, ITEMS, out, ctx).denied.some((d) => d.item_id === "it_peg_chain" && d.reason === "source_removed")));
check("restricted licensed reporting never enters an export or a model context", !outputItems(st, ITEMS, "export", ctx).items.some((i) => i.item_id === "it_wire") && !outputItems(st, ITEMS, "model_context", ctx).items.some((i) => i.item_id === "it_wire"));

console.log("#854 origin and disputed claims");
const disc = groupByOrigin(USD_REPLAY.filter((r) => r.origin_ref === "orig_issuer_disclosure"));
check("five syndicated copies of one disclosure are one known root", disc.known_roots === 1 && disc.roots[0].copies === 5 && disc.roots[0].publishers.length === 5, disc);
const voices = groupByOrigin(USD_REPLAY.filter((r) => ["r_voice_a", "r_voice_b"].includes(r.report_id)));
check("two distinct voices repeating the same trades are one independent observation", voices.known_roots === 2 && voices.independent_observations === 1 && voices.distinct_publishers.length === 2, voices);
const withBlog = groupByOrigin(USD_REPLAY);
check("unknown lineage stays uncertain: listed, not merged, not counted", withBlog.uncertain.length === 1 && withBlog.uncertain[0].report_id === "r_blog" && !withBlog.roots.some((g) => g.reports.includes("r_blog")) && /not counted as independent/.test(withBlog.note));
const low = USD_REPLAY.find((r) => r.report_id === "r_voice_a"), open = USD_REPLAY.find((r) => r.report_id === "r_hourly");
const c1 = combinable(low, open);
check("an instantaneous low and an hourly open are not the same observation", !c1.ok && c1.reasons.some((x) => /instantaneous market low vs an hourly opening price/.test(x)), c1);
const m = combine([low, open]);
check("…so they are never averaged", !m.ok && m.reason === "not_combinable", m);
const oracle = USD_REPLAY.find((r) => r.report_id === "r_oracle"), settle = USD_REPLAY.find((r) => r.report_id === "r_settle"), issuer = USD_REPLAY.find((r) => r.report_id === "r_disc_1");
check("the contract's oracle and settlement stay separate families", combinable(oracle, settle).reasons.some((x) => /oracle vs settlement/.test(x)));
check("the issuer claim is a different measure and family from market prices", !combinable(issuer, low).ok && combinable(issuer, low).reasons.includes("different measure"));
const secondLow = { ...low, report_id: "r_second_low", origin_ref: "second_origin", data_origin: "second_observer", claim: { ...low.claim, value: "0.89" } };
check("two independent observations on the same basis can be combined", combine([low, secondLow]).value === "0.88");
check("a copied observation and an observation with unknown lineage are both withheld from averaging",
  combine([low, { ...low, report_id: "copy" }]).reason === "shared_origin"
  && combine([low, { ...secondLow, lineage: "unknown" }]).reason === "independence_unknown");
const ambiguousRoot = groupByOrigin([low, { ...secondLow, origin_ref: low.origin_ref }]);
check("conflicting data origins do not gain independence from input order", ambiguousRoot.known_roots === 1 && ambiguousRoot.independent_observations === 0
  && ambiguousRoot.uncertain[0]?.reason === "conflicting data origins");
check("distinct observation times and deployments cannot be averaged", combinable(low, { ...secondLow.claim, at: "2026-03-11T03:00:00.000001Z" }).reasons.includes("different observation time")
  && combinable(low, { ...secondLow.claim, deployment_ref: "other_deployment" }).reasons.includes("different deployment"));
check("equivalent timestamp representations match and missing or invalid dimensions are refused",
  combinable(low, { ...secondLow.claim, at: "2026-03-11T03:00:00.000Z" }).ok
  && combinable(low, { ...secondLow.claim, at: "2026-02-30T03:00:00Z", family: null }).reasons.includes("unknown observation time"));
check("malformed values return a refusal", combine([{ ...low.claim, value: "unavailable" }]).reason === "value not decimal");
const g1 = governanceStage(GOVERNANCE, "2026-11-03T00:00:00Z"), g2 = governanceStage(GOVERNANCE, "2026-11-06T00:00:00Z"), g3 = governanceStage(GOVERNANCE, "2026-11-10T00:00:00Z");
check("proposed, voted and executed are distinct; only executed is in effect", g1.stage === "proposed" && !g1.in_effect && g2.stage === "voted" && !g2.in_effect && g3.stage === "executed" && g3.in_effect, [g1, g2, g3]);
check("finalized is distinct from executed", governanceStage([...GOVERNANCE, { stage: "finalized", first_observed_at: "2026-11-20T00:00:00Z" }], "2026-11-21T00:00:00Z").stage === "finalized");
const staged = [{ stage: "executed", first_observed_at: "2026-11-09T00:00:00Z", effective_at: "2026-11-11T00:00:00Z" },
  { stage: "finalized", first_observed_at: "2026-11-10T00:00:00Z" }];
check("finality does not bring a scheduled activation forward", !governanceStage(staged, "2026-11-10T12:00:00Z").in_effect
  && governanceStage(staged, "2026-11-11T00:00:00Z").in_effect);
const k1 = asKnown(USD_REPLAY, "2026-03-11T06:00:00Z");
check("as known on 11 March: the hourly figure is current; the later correction is not visible", k1.current.includes("r_hourly") && !k1.current.includes("r_hourly_fix") && !k1.current.includes("r_settle"), k1);
const k2 = asKnown(USD_REPLAY, "2026-03-14T00:00:00Z");
check("once the correction is observed it supersedes the original", k2.current.includes("r_hourly_fix") && k2.superseded.includes("r_hourly"));
check("adding the correction and recovery later does not change the 11 March answer (no look-ahead)", JSON.stringify(asKnown(USD_REPLAY.filter((r) => !["r_hourly_fix", "r_settle"].includes(r.report_id)), "2026-03-11T06:00:00Z")) === JSON.stringify(k1));
check("a correction cannot supersede a different deployment's observation", asKnown([open, {
  ...open, report_id: "other_deployment", supersedes: open.report_id, first_observed_at: "2026-03-13T00:00:00Z", claim: { ...open.claim, deployment_ref: "other_deployment" },
}], "2026-03-14T00:00:00Z").unresolved_supersession?.[0].supersedes === open.report_id);
check("raw and repeated references are removed from the review table", conflictTable([{ ...open,
  supporting_evidence: ["ev_reference", "https://example.test/source", "ev_reference"],
}], "2026-03-12T00:00:00Z").rows[0]?.entries[0].supporting_evidence.join() === "ev_reference");
const futureReuse = { ...open, first_observed_at: "2026-03-15T00:00:00Z", claim: { ...open.claim, value: "1.00" } };
check("a later duplicate ID cannot replace the value shown at an earlier cutoff", conflictTable([open, futureReuse], "2026-03-12T00:00:00Z").rows[0]?.entries[0].value === open.claim.value
  && asKnown([open, futureReuse], "2026-03-16T00:00:00Z").not_placed.includes(open.report_id));
const ct = conflictTable(USD_REPLAY, "2026-03-11T06:00:00Z");
const priceRow = ct.rows.find((r) => r.measure === "price_usd");
check("the conflict table keeps families and incompatible bases side by side without calling them disputes", !priceRow.disputed && priceRow.families.join() === "market,oracle"
  && priceRow.incomparable.some(({ ids, reasons }) => ids.includes("r_hourly") && ids.includes("r_voice_a") && reasons.some((reason) => reason.includes("different window"))), priceRow);

const replay = reviewNewsReplay();
const knownPrice = replay.conflict_tables.before.rows.find((row) => row.measure === "price_usd");
const disagreement = knownPrice.entries.find((entry) => entry.report_id === "r_independent_low");
check("a comparable disagreement retains both readings and its supporting and contradicting evidence", knownPrice.disputed
  && knownPrice.conflicts.some(([a, b]) => a === "r_independent_low" && b === "r_voice_a") && disagreement.value === "0.89"
  && disagreement.supporting_evidence.includes("ev_r_independent_low") && disagreement.contradicting_evidence.includes("ev_r_voice_a"));
check("the later conflict table preserves separate settlement evidence and retires the hourly original", replay.conflict_tables.after.superseded.includes("r_hourly")
  && replay.conflict_tables.after.rows.some((row) => row.families.includes("settlement") && row.entries.some((entry) => entry.supersedes === "r_hourly")));
const ev = replay.holdout;
check("holdout: every case matches the written answer key", ev.correct === ev.cases && ev.cases === 15, ev.results.filter((result) => result.errors.length));
check("holdout: zero erroneous combinations and zero missed corrections are recorded", ev.erroneous_combinations.length === 0 && ev.missed_corrections.length === 0 && ev.look_ahead.length === 0, ev);
const { replayCase } = await import("../assets/js/pro/claim-groups.js");
const bad = evaluateHoldout(newsReplayCases(), (scenario) => {
  const observed = replayCase(scenario);
  if (scenario.id === "incompatible_basis") observed.combination = { ok: true, value: "0.89" };
  if (scenario.id === "observed_correction_and_recovery") { observed.current.push("r_hourly"); observed.superseded = []; }
  if (scenario.id === "before_correction_and_recovery") observed.current.push("r_hourly_fix");
  return observed;
});
check("the holdout detects a bad average, missed correction and look-ahead as separate errors", bad.correct === 12
  && bad.erroneous_combinations[0]?.id === "incompatible_basis" && bad.missed_corrections[0]?.reports.join() === "r_hourly"
  && bad.look_ahead[0]?.reports.join() === "r_hourly_fix", bad.results.filter((result) => result.errors.length));

console.log("#855 holdings, corrections and the incident view");
const reach = affectedHoldings(NEWS_BOOK, "SYNUSD", NEWS_AT);
check("one issuer change reaches the wallet stablecoin and the vault-backed lending position", reach.holdings.map((h) => h.id).join() === "h_wallet_synusd,h_lend_vault", reach);
check("the lending position, reached by two paths, is counted once: exposure 1,500.00, not 2,000.00", reach.exposure_value === "1500.00" && reach.holdings.find((h) => h.id === "h_lend_vault").paths.length === 2);
check("an edge that ended last year is not followed", !reach.holdings.some((h) => h.id === "h_old"));
const repeated = affectedHoldings({ ...NEWS_BOOK, edges: [...NEWS_BOOK.edges, NEWS_BOOK.edges[0]] }, "SYNUSD", NEWS_AT);
check("a repeated dependency edge does not create duplicate paths or holdings", repeated.holdings[0].paths.length === 1 && repeated.exposure_value === "1500.00");
const unpricedBook = { ...NEWS_BOOK, holdings: NEWS_BOOK.holdings.map((holding) => holding.kind === "lending" ? { ...holding, value: null } : holding) };
const partialImpact = applyClaim(NEWS_CLAIMS[0], unpricedBook, NEWS_AT);
check("missing holdings values stay unavailable and the known subtotal is labelled partial", partialImpact.coverage === "partial"
  && partialImpact.exposure_value === "1000.00" && partialImpact.unpriced.join() === "h_lend_vault" && partialImpact.effective_impacts[1].value_before === null);
const eff = applyClaim(NEWS_CLAIMS[0], NEWS_BOOK, NEWS_AT);
check("an admitted deterministic issuer change in effect moves value and HF", eff.applied && eff.effective_impacts.find((r) => r.holding === "h_lend_vault").hf_after === "1.3300", eff);
check("a not-yet effective change and an invalid factor cannot apply at the cutoff",
  !applyClaim(NEWS_CLAIMS[0], NEWS_BOOK, "2026-12-09T10:30:00Z").applied
  && !applyClaim({ ...NEWS_CLAIMS[0], effect: { price_factor: "-0.95" } }, NEWS_BOOK, NEWS_AT).applied);
const separateHf = { ...NEWS_BOOK, holdings: NEWS_BOOK.holdings.map((holding) => ({ ...holding, hf_sensitive_subject: undefined })) };
check("a path alone does not establish a health-factor change", applyClaim(NEWS_CLAIMS[0], separateHf, NEWS_AT).effective_impacts[1].hf_after === "1.4000");
const rum = applyClaim(NEWS_CLAIMS[1], NEWS_BOOK, NEWS_AT);
check("a rumour cannot change protocol HF; its impact is listed as proposed", !rum.applied && rum.effective_impacts.length === 0 && rum.proposed_impacts.every((r) => r.hf_after === r.hf_before && r.value_after === r.value_before) && /never changes/.test(rum.reason), rum);
const ed = applyClaim({ ...NEWS_CLAIMS[0], claim_id: "cl_ed", kind: "editorial" }, NEWS_BOOK, NEWS_AT);
check("an editorial revision cannot change HF even when marked effective", !ed.applied);
const prop = applyClaim({ ...NEWS_CLAIMS[0], claim_id: "cl_prop", status: "proposed" }, NEWS_BOOK, NEWS_AT);
check("a proposed change is shown separately from the effective one", !prop.applied && prop.proposed_impacts.length === 2 && /Proposed, not in effect/.test(prop.reason));
const sbs = sideBySide(STATEMENT, OBSERVATION);
check("issuer statement and independent observation side by side; the unconfirmed figure is labelled", sbs.rows[0].label === "Unconfirmed figure" && sbs.rows[1].label === "Confirmed" && /Different time windows/.test(sbs.notes[0]), sbs);
check("denied text and an absent source are labelled, never filled", sideBySide({ ...STATEMENT, text_denied: true }, null).rows.map((r) => r.label).join("|") === "Text withheld: no right to show it|No source");
const records = [
  { id: "draft_1", type: "draft", claim_ids: ["cl_issuer_change"] },
  { id: "ver_3", type: "approved_version", claim_ids: ["cl_issuer_change"], body_hash: "sha256:v3" },
  { id: "asst_1", type: "assistant_result", claim_ids: ["cl_issuer_change"], uses_restricted: true },
  { id: "asst_2", type: "assistant_result", claim_ids: ["cl_issuer_change"] },
  { id: "draft_other", type: "draft", claim_ids: ["cl_x"] },
];
const cr = applyCorrection(records, { correction_id: "corr_1", claim_id: "cl_issuer_change", at: "2026-12-10T09:00:00Z" });
const byId = Object.fromEntries(cr.records.map((r) => [r.id, r]));
check("a correction flags the affected draft for review", byId.draft_1.needs_review === true && !byId.draft_other.needs_review);
check("the approved historical version is unchanged and linked to a dated correction", byId.ver_3.body_hash === "sha256:v3" && byId.ver_3.correction_links[0].at === "2026-12-10T09:00:00Z");
check("restricted replay is revoked; a permitted assistant result is only linked", byId.asst_1.replay === "revoked" && byId.asst_2.replay === undefined && byId.asst_2.correction_ids.includes("corr_1"));
check("the correction keeps an explicitly dated record of what it touched", cr.record.at === "2026-12-10T09:00:00Z" && cr.record.affected.join() === "asst_1,asst_2,draft_1,ver_3" && cr.record.lawful_record === true && cr.inference_calls === 0);
const sameCorrection = applyCorrection(cr.records, { correction_id: "corr_1", claim_id: "cl_issuer_change", at: "2026-12-10T09:00:00Z" });
check("retry preserves a single dated link for each permitted result and history record", JSON.stringify(sameCorrection.records) === JSON.stringify(cr.records)
  && byId.asst_2.correction_links[0].at === cr.record.at);
const erased = applyCorrection(records, { correction_id: "corr_2", claim_id: "cl_issuer_change", at: "2026-12-10T10:00:00Z", erase_required: true });
check("an erasure-required correction yields a minimal receipt while withdrawing replay", !erased.record.lawful_record && !erased.record.claim_id
  && erased.record.affected.length === 0 && erased.records.filter((r) => r.type === "assistant_result").every((r) => r.replay === "revoked"));
const none = incidentState({ claims: [], book: NEWS_BOOK, at: NEWS_AT });
check("no news: monitoring and deterministic reports stay usable", none.state === "no_news" && none.monitoring === "running" && none.deterministic_reports === "usable");
const view = incidentState({ claims: NEWS_CLAIMS, book: NEWS_BOOK, at: NEWS_AT });
const changed = onArticleChanged(view, "it_wire");
check("an article change marks the citing incident and starts no inference", changed.marked_for_review.join() === "cl_rumor" && changed.inference_calls === 0 && view.inference_calls === 0);
check("the incident view uses only admitted evidence at its cutoff", incidentState({ claims: NEWS_CLAIMS, book: NEWS_BOOK, at: NEWS_AT,
  evidence: [{ report_id: "it_wire", first_observed_at: "2026-12-11T00:00:00Z" }],
}).state === "no_news");
check("the incident view keeps independent evidence count, dissent and the challenge route", view.incidents[0].independent_evidence === 2 && view.incidents[0].dissent.length === 1 && /Challenge/.test(view.incidents[0].challenge));
const att = newsIncidentAttachment(view, { book_id: "bk_sample", at: NEWS_AT, comparison: sbs });
const changedView = incidentState({ claims: [{ ...NEWS_CLAIMS[0], effect: { price_factor: "0.96" } }, NEWS_CLAIMS[1]], book: NEWS_BOOK, at: NEWS_AT });
check("a report value change creates a distinct attachment revision even at the same cutoff", newsIncidentAttachment(changedView, {
  book_id: "bk_sample", at: NEWS_AT, comparison: sbs,
}).id !== att.id);
const rev = buildRevision(attachmentDraft({ book_id: "bk_sample", cutoff: NEWS_AT, attachments: [att] }));
check("the incident becomes a versioned Pro report section", rev.ok && rev.revision.attachments[0].kind === "news_incident", rev);
const html = toPrintHTML(previewModel(rev.revision, defaultLayout(TEMPLATES.find((x) => x.id === "personal_risk_review").sections), { audience: "owner" }));
check("the printed section separates effective and proposed impacts and keeps the unconfirmed label", /Effective: SYNUSD in wallet/.test(html) && /Proposed — not applied/.test(html) && /Unconfirmed figure/.test(html), html.slice(0, 200));
const att2 = newsIncidentAttachment(none, { book_id: "bk_sample", at: NEWS_AT });
check("the no-news section says so instead of being empty", att2.rows.length === 1 && att2.rows[0].state === "no_news");
const recipient = { ...ctx, audience: "recipient" };
const permitted = outputItems(st, ITEMS, "export", recipient).items;
const withEvidence = newsIncidentAttachment(view, { book_id: "bk_sample", at: NEWS_AT, comparison: sbs, evidence: permitted });
const saved = buildRevision(attachmentDraft({ book_id: "bk_sample", cutoff: NEWS_AT, attachments: [withEvidence] })).revision;
const savedModel = previewModel(saved, defaultLayout(TEMPLATES.find((x) => x.id === "personal_risk_review").sections), { audience: "owner" });
const reopened = reviewNewsReportSection(savedModel.attachments[0], permitted);
check("older drafts with unreferenced claims or statements keep only the permitted evidence row and their stored revision is untouched", reopened.rows.map((row) => row.evidence_id).join() === "it_peg_chain" && saved.attachments[0].rows.length > 1 && reopened.notes.some((note) => /Open News impact/.test(note)));
const afterExit = reviewNewsReportSection(reopened, outputItems(removedChain.state, ITEMS, "export", recipient).items);
check("an existing report after source exit omits the withdrawn evidence in print, CSV and JSON", [toPrintHTML, toCSV, toJSON].every((format) => {
  const rendered = format({ ...savedModel, attachments: [afterExit] });
  return rendered.includes("No news evidence cleared for redistribution") && !/0\.87|cl_issuer_change|On-chain redemptions paused/.test(rendered);
}));

console.log(`\npro-news: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
