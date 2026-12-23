// test/news-evidence-probes.mjs: independent probes for #853, #854 and #855.
// Written from the acceptance text of the three issues, with its own fixtures.
// It does not import test/pro-news.mjs, its samples or the replay answer key.
// Everything is synthetic: no feed, no network, no model call.
import { decideUse, itemTimes, newsComparison, outputItems, registerState, removeSource, TIME_FIELDS, OUTPUT_USE } from "../assets/js/pro/news-sources.js";
import { asKnown, combinable, combine, conflictTable, governanceStage, groupByOrigin, evaluateHoldout, replayCase } from "../assets/js/pro/claim-groups.js";
import { affectedHoldings, applyClaim, applyCorrection, incidentState, onArticleChanged, sideBySide } from "../assets/js/pro/news-impact.js";
import { admitNews } from "../worker/lib/agent-news.js";

let pass = 0, fail = 0;
const check = (name, ok, detail) => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS " : "FAIL "} ${name}${ok ? "" : "  →  " + JSON.stringify(detail ?? null).slice(0, 400)}`);
};
globalThis.fetch = () => { throw new Error("news-evidence-probes: network access is not allowed"); };

const AT = "2027-02-01T12:00:00Z", REVIEWED = "2027-01-01T00:00:00Z", KNOWN = "2027-01-20T00:00:00Z";
const right = (o = {}) => ({ audiences: ["owner"], territories: ["CH"], ...o });
const source = (id, kind, uses, o = {}) => ({ source_id: id, kind, reviewed: { by: "reviewer-a", at: REVIEWED }, revision_at: REVIEWED,
  retrieval_policy: "reviewed_snapshot", retention_days: 30, evidence_ref: `ev_${id}_0001`, rights: Object.fromEntries(uses.map((u) => [u, right()])), ...o });
const item = (id, source_id, o = {}) => ({ item_id: id, source_id, title: `Title ${id}`, first_observed_at: KNOWN, derived_summary: `Summary ${id}`, ...o });
const ctx = { audience: "owner", territory: "CH", at: AT };

console.log("\n#853 AC1: each use is its own permission");
const notice = source("notice", "issuer_notice", ["internal_display", "derived_summary"]);
const chain = source("chain", "onchain_event", ["internal_display", "derived_summary", "model_ingestion", "redistribution"]);
const use = (s, u, o = {}) => decideUse(s, { use: u, ...ctx, ...o });
check("internal display is allowed", use(notice, "internal_display").allowed);
check("a permitted derived summary is allowed", use(notice, "derived_summary").allowed);
check("model ingestion without a grant is denied", use(notice, "model_ingestion").reason === "permission_missing");
check("third-party redistribution without a grant is denied", use(notice, "redistribution").reason === "permission_missing");
for (const [label, o] of [["a new audience", { audience: "client" }], ["a new territory", { territory: "US" }], ["no audience", { audience: undefined }], ["no time", { at: undefined }]]) {
  check(`${label} denies the use`, !use(notice, "internal_display", o).allowed);
}
const expiring = source("expiring", "issuer_notice", [], { rights: { internal_display: right({ until: AT }) } });
check("a right is expired at its end instant and valid one second before", use(expiring, "internal_display").reason === "right_expired"
  && use(expiring, "internal_display", { at: "2027-02-01T11:59:59Z" }).allowed);
check("an unreadable expiry denies, it does not mean unlimited", !use(source("bad", "issuer_notice", [], { rights: { internal_display: right({ until: "soon" }) } }), "internal_display").allowed);
check("an inherited property name is not a use or an output", !use(notice, "constructor").allowed && outputItems({ sources: [chain] }, [item("i", "chain")], "constructor", ctx).items.length === 0);
check("licensed reporting is denied until the licence register permits it",
  !use(source("wire", "licensed_reporting", ["internal_display"], { licence_id: "lic-x" }), "internal_display").allowed);

console.log("\n#853 AC2: six independent times");
const full = Object.fromEntries(TIME_FIELDS.map((f, n) => [f, `2027-01-0${n + 1}T00:00:00Z`]));
check("the six named times are kept", TIME_FIELDS.length === 6 && TIME_FIELDS.every((f) => itemTimes(full)[f] === full[f]));
for (const f of TIME_FIELDS) {
  const t = itemTimes({ ...full, [f]: undefined });
  check(`an unknown ${f} stays unknown and changes no other time`, t[f] === "unknown" && TIME_FIELDS.every((g) => g === f || t[g] === full[g]), t);
}
check("an impossible date is unknown", itemTimes({ published_at: "2027-02-30T00:00:00Z" }).published_at === "unknown");

console.log("\n#853 AC3: no admitted external source");
const onlyChain = newsComparison([chain], [item("c1", "chain")], ctx);
check("the comparison is unavailable and on-chain evidence stays", onlyChain.state === "unavailable" && onlyChain.evidence.length === 1 && onlyChain.remote_browsing === false);
const unregistered = newsComparison([chain], [item("c1", "chain"), item("x", "unregistered")], ctx);
check("an item from an unregistered source is hidden and counted, not shown", unregistered.state === "unavailable" && unregistered.external.length === 0 && unregistered.hidden_items === 1, unregistered);

console.log("\n#853 AC4: removal");
{
  const all = ["internal_display", "derived_summary", "model_ingestion", "redistribution"];
  const wide = source("wide", "issuer_notice", all);
  const items = [item("w1", "wide"), item("c1", "chain")];
  const before = Object.keys(OUTPUT_USE).map((o) => outputItems({ sources: [wide, chain] }, items, o, ctx).items.length);
  const r = removeSource(registerState([wide, chain], { recap: ["w1", "c1"], chain_only: ["c1"], unproven: ["ghost"] }), "wide", AT, items);
  check("before removal every output carries both items", before.every((n) => n === 2), before);
  check("caches that hold a removed or unproven item are invalidated; the other stays", r.invalidated.join() === "recap,unproven" && Object.keys(r.state.caches).join() === "chain_only", r);
  for (const o of Object.keys(OUTPUT_USE)) {
    const ids = outputItems(r.state, items, o, ctx).items.map((i) => i.item_id).join();
    check(`the removed item does not reappear in ${o}`, ids === "c1", ids);
    const old = outputItems(r.state, items, o, { ...ctx, cutoff: "2027-01-25T00:00:00Z" }).items.map((i) => i.item_id).join();
    check(`an older cutoff does not bring it back in ${o}`, old === "c1", old);
  }
  const view = { book_id: "b", view_hash: "h", cutoff: AT };
  const claims = [{ id: "k1", source: "wide", first_observed_at: KNOWN, text: "restricted" }, { id: "k2", source: "chain", first_observed_at: KNOWN, text: "chain" }];
  const admit = (sources) => admitNews(view, { book_id: "b", view_hash: "h", audience: "owner", territory: "CH", sources, claims });
  const had = admit([wide, chain]), has = admit(r.state.sources);
  check("the next model context omits the removed source and has a new digest", had.claims.length === 2 && has.claims.map((c) => c.id).join() === "k2" && had.digest !== has.digest, has);
}

console.log("\n#854 AC1: origin and independence");
const rep = (id, o = {}, claim = {}) => ({ report_id: id, publisher: `pub-${id}`, origin_ref: `o-${id}`, data_origin: `d-${id}`, lineage: "independent", first_observed_at: "2027-01-10T00:00:00Z", ...o,
  claim: { subject: "TESTUSD", measure: "price", value: "0.90", unit: "USD", window: "instant_low", family: "market", venue: "v1", at: "2027-01-10T00:00:00Z", ...claim } });
const five = [1, 2, 3, 4, 5].map((n) => rep(`s${n}`, { origin_ref: "root", data_origin: "root-data", lineage: n === 1 ? "independent" : "copy" }));
check("five syndicated copies are one root and one observation", groupByOrigin(five).known_roots === 1 && groupByOrigin(five).independent_observations === 1);
const voices = [rep("a", { data_origin: "same" }), rep("b", { data_origin: "same" })];
check("two voices with the same data are two roots and one observation", groupByOrigin(voices).known_roots === 2 && groupByOrigin(voices).independent_observations === 1);
const blog = groupByOrigin([...five, rep("blog", { lineage: "unknown" })]);
check("unknown lineage stays uncertain and adds nothing", blog.uncertain.length === 1 && blog.independent_observations === 1 && blog.known_roots === 1, blog);

console.log("\n#854 AC2: observations that cannot be averaged");
const low = rep("low"), open = rep("open", {}, { window: "hourly_open", value: "0.95" });
const why = combinable(low, open);
check("an instantaneous low and an hourly open are refused, with the reason in words", !combine([low, open]).ok && why.reasons.some((r) => /instantaneous market low vs an hourly opening price/.test(r)), why);
check("order does not matter", !combine([open, low]).ok);
const fams = ["issuer_claim", "settlement", "oracle"].map((family) => rep(family, {}, { family, window: "point_in_time", value: "1.00", venue: null }));
check("issuer claim, settlement and oracle stay separate entries, never combined", conflictTable(fams, AT).rows[0].families.join() === "issuer_claim,oracle,settlement"
  && !conflictTable(fams, AT).rows[0].disputed && [[0, 1], [0, 2], [1, 2]].every(([i, j]) => !combine([fams[i], fams[j]]).ok));
check("two comparable market readings that differ are a dispute, and both stay", (() => { const t = conflictTable([low, rep("low2", {}, { value: "0.88" })], AT).rows[0]; return t.disputed && t.entries.length === 2; })());

console.log("\n#854 AC3: stages and look-ahead");
const ev = (stage, t, o = {}) => ({ stage, first_observed_at: t, ...o });
const stages = [ev("proposed", "2027-01-01T00:00:00Z"), ev("voted", "2027-01-03T00:00:00Z"), ev("executed", "2027-01-05T00:00:00Z"), ev("finalized", "2027-01-07T00:00:00Z")];
check("each stage is named at its own time, and only executed or finalized is in effect",
  ["2027-01-02", "2027-01-04", "2027-01-06", "2027-01-08"].map((d) => { const s = governanceStage(stages, `${d}T00:00:00Z`); return `${s.stage}:${s.in_effect}`; }).join()
  === "proposed:false,voted:false,executed:true,finalized:true");
{
  const base = [rep("orig")], cutoff = "2027-01-11T00:00:00Z";
  const later = [rep("fix", { origin_ref: "o-orig", data_origin: "d-orig", supersedes: "orig", kind: "correction", first_observed_at: "2027-01-12T00:00:00Z" }, { value: "0.97" }),
    rep("recovery", { kind: "recovery", first_observed_at: "2027-01-13T00:00:00Z" }, { value: "1.00" })];
  check("a later correction or recovery leaves the earlier answer byte-identical", JSON.stringify(conflictTable(base, cutoff)) === JSON.stringify(conflictTable([...base, ...later], cutoff)));
  check("once observed, the correction retires the original", asKnown([...base, ...later], AT).superseded.join() === "orig");
}

console.log("\n#854 AC4: the scorecard catches errors");
{
  const cases = [
    { id: "quiet", at: "2027-01-01T00:00:00Z", reports: [low], expect: { current: [], independent_observations: 0 } },
    { id: "conflict", at: AT, reports: [low, open], combine_ids: ["low", "open"], expect: { combine_ok: false } },
    { id: "correction", at: AT, reports: [rep("orig"), rep("fix", { origin_ref: "o-orig", data_origin: "d-orig", supersedes: "orig", first_observed_at: "2027-01-12T00:00:00Z" })], expect: { superseded: ["orig"], current: ["fix"] } },
  ];
  const good = evaluateHoldout(cases);
  check("the replay matches this suite's own three cases", good.correct === 3, good.results);
  const bad = evaluateHoldout(cases, (c) => ({ ...replayCase(c), superseded: [], current: c.reports.map((r) => r.report_id), combination: { ok: true } }));
  check("a faulty replay is recorded as an erroneous combination, a missed correction and look-ahead",
    bad.correct === 0 && bad.erroneous_combinations.length === 1 && bad.missed_corrections.length === 1 && bad.look_ahead.length === 1, bad);
}

console.log("\n#855 AC1: one issuer change through a stablecoin, a vault and a loan");
const since = "2026-06-01T00:00:00Z", edge = (from, to, o = {}) => ({ from, to, valid_from: since, ...o });
const holdings = [{ id: "h_coin", label: "Stablecoin", value: "100" }, { id: "h_vault", label: "Vault share", value: "50" }, { id: "h_loan", label: "Loan", value: "30", protocol_hf: "1.5", hf_sensitive_subject: "TESTUSD" }];
const book = { holdings, edges: [edge("TESTUSD", "h_coin"), edge("TESTUSD", "h_vault"), edge("h_vault", "h_loan"), edge("TESTUSD", "h_loan")] };
const reach = affectedHoldings(book, "TESTUSD", AT);
check("all three are found and each value is counted once", reach.holdings.map((h) => h.id).join() === "h_coin,h_vault,h_loan" && reach.exposure_value === "180.00" && reach.coverage === "complete", reach);
const chained = affectedHoldings({ holdings, edges: book.edges.slice(0, 3) }, "TESTUSD", AT);
check("a loan reachable only through a held vault share is found", chained.holdings.some((h) => h.id === "h_loan") && chained.exposure_value === "180.00", chained);
check("a cycle ends and counts nothing twice", affectedHoldings({ holdings, edges: [...book.edges, edge("h_loan", "h_vault")] }, "TESTUSD", AT).exposure_value === "180.00");
const undated = affectedHoldings({ holdings, edges: [...book.edges.slice(0, 2), { from: "h_vault", to: "h_loan", valid_from: "unknown" }] }, "TESTUSD", AT);
check("a dependency with unreadable dates makes coverage partial", undated.coverage === "partial" && !undated.holdings.some((h) => h.id === "h_loan"), undated);
check("unreadable dates elsewhere in the book do not", affectedHoldings({ holdings, edges: [...book.edges, { from: "OTHER", to: "h_loan" }] }, "TESTUSD", AT).coverage === "complete");
const twice = (value) => affectedHoldings({ holdings: [...holdings, { ...holdings[0], value }], edges: book.edges }, "TESTUSD", AT);
check("one id listed twice counts once; with two values it is unpriced", twice("100").exposure_value === "180.00" && twice("100").coverage === "complete"
  && twice("999").coverage === "partial" && twice("999").unpriced.join() === "h_coin", twice("999"));
const claim = { claim_id: "k", subject: "TESTUSD", kind: "issuer_change", status: "effective", admitted: true, deterministic: true, effect: { price_factor: "0.9" }, observed_at: KNOWN, effective_at: KNOWN, sources: ["a1"] };
const hfOf = (c) => { const i = applyClaim(c, book, AT); return [...i.effective_impacts, ...i.proposed_impacts].find((r) => r.holding === "h_loan").hf_after; };
check("an admitted change in effect moves the health factor", hfOf(claim) === "1.3500", hfOf(claim));
for (const kind of ["rumor", "editorial"]) check(`a ${kind} cannot, even when marked admitted, deterministic and effective`, hfOf({ ...claim, kind }) === "1.5000" && !applyClaim({ ...claim, kind }, book, AT).applied);

console.log("\n#855 AC2: side by side");
{
  const s = sideBySide({ value: "1.00", window: "point_in_time", text: "secret quote", text_denied: true }, { value: "0.90", window: "instant_low", confirmed: true });
  check("denied text is withheld and the figure is still labelled unconfirmed", s.rows[0].text === null && /withheld/i.test(s.rows[0].label) && s.rows[0].figure === "Unconfirmed figure" && !JSON.stringify(s).includes("secret quote"));
  check("different windows are named", s.notes.length === 1 && /Different time windows/.test(s.notes[0]));
  check("an absent source is labelled, with no value", (() => { const r = sideBySide(null, null).rows; return r.every((x) => x.state === "absent" && x.value === null); })());
}

console.log("\n#855 AC3: corrections");
{
  const records = [{ id: "d", type: "draft", claim_ids: ["k"] }, { id: "v", type: "approved_version", claim_ids: ["k"], body: "as approved" },
    { id: "ok", type: "assistant_result", claim_ids: ["k"] }, { id: "no", type: "assistant_result", claim_ids: ["k"], uses_restricted: true }, { id: "other", type: "draft", claim_ids: ["z"] }];
  const frozen = JSON.stringify(records);
  const c = applyCorrection(records, { correction_id: "c1", claim_id: "k", at: AT });
  const by = Object.fromEntries(c.records.map((r) => [r.id, r]));
  check("the draft is flagged, the approved body is unchanged and linked, the permitted result is linked", by.d.needs_review && by.v.body === "as approved" && by.v.correction_links.length === 1 && by.ok.correction_links.length === 1);
  check("restricted replay is revoked with a date", by.no.replay === "revoked" && by.no.revoked_at === AT);
  check("an unrelated draft and the inputs are untouched", JSON.stringify(by.other) === JSON.stringify(records[4]) && JSON.stringify(records) === frozen);
  check("the dated record lists exactly the affected records", c.record.at === AT && c.record.lawful_record && c.record.affected.join() === "d,no,ok,v");
  const erased = applyCorrection(records, { correction_id: "c2", claim_id: "k", at: AT, erase_required: true });
  check("when erasure is required the receipt names no claim or record", !erased.record.lawful_record && !JSON.stringify(erased.record).includes('"k"') && erased.record.affected.length === 0);
}

console.log("\n#855 AC4: no news, and no inference");
{
  const none = incidentState({ claims: [{ ...claim, admitted: false }], book, at: AT });
  check("with no admitted news, monitoring and deterministic reports stay usable", none.state === "no_news" && none.monitoring === "running" && none.deterministic_reports === "usable");
  const changed = onArticleChanged(incidentState({ claims: [claim], book, at: AT }), "a1");
  check("an article change marks the incident for review and starts no inference", changed.marked_for_review.join() === "k" && changed.inference_calls === 0);
}

console.log("\nNOT RUN here: a human check of the #854 answer key, physical devices, assistive technology, any live source.");
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
