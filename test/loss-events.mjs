// External loss events and the exploit taxonomy (#507). Synthetic events only:
// no fixture describes a real protocol. No network.
import { readFileSync, writeFileSync } from "node:fs";
import { D1 } from "./d1.mjs";
import { mintId } from "../worker/lib/ids.js";
import * as LE from "../worker/lib/loss-events.js";

const {
  LOSS_EVENTS_VERSION, TAXONOMY_VERSION, TAXONOMY_CHANGELOG, EVENT_KINDS, ROOT_CAUSES, FIELD_SPECS, UNKNOWN,
  mintEventId, isEventId, validateEvent, validateSubjectReview, ledgerAsOf, eventsForSubject, eventsByKind,
  lossRange, subjectStatus, coverage, compareDecimal, datasetProblems, datasetCoverage, renderDatasetCoverage,
} = LE;

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

let seq = 0;
const rnd = () => { const b = new Uint8Array(16); b[15] = ++seq; b[13] = 0x33; return b; };
const PRT_A = mintId("protocol", { random: rnd });     // the protocol where the event happened
const DEP_A1 = mintId("deployment", { random: rnd });  // two of its deployments
const DEP_A2 = mintId("deployment", { random: rnd });
const PRT_ORACLE = mintId("protocol", { random: rnd }); // an oracle protocol
const PRT_B = mintId("protocol", { random: rnd });     // depends on the oracle
const AST_C = mintId("asset", { random: rnd });        // never affected
const EV1 = mintEventId({ random: rnd }), EV2 = mintEventId({ random: rnd }), EV3 = mintEventId({ random: rnd });

const SRC1 = "fixture:postmortem-1", SRC2 = "fixture:tx-trace-1";
const event = (over = {}) => ({
  event_id: EV1, revision: 1, taxonomy_version: TAXONOMY_VERSION, event_kind: "contract_exploit", root_cause: "code_logic_error",
  state: "reported", first_seen_at: "2026-03-01T10:00:00Z", confirmed_at: "2026-03-01T14:00:00Z", resolved_at: "not_resolved",
  subjects: [{ subject_id: PRT_A, role: "origin" }, { subject_id: DEP_A1, role: "affected" }, { subject_id: DEP_A2, role: "affected" }],
  loss_channel: "funds_taken",
  loss_estimates: [{ state: "single_source", low: "1200000", high: "1200000", currency: "USD", method: "issuer_postmortem", source_confidence: "issuer_statement", source_ref: SRC1 }],
  recovery: { state: "unknown" }, remediation_status: "in_progress",
  timeline: [{ at: "2026-03-01T10:00:00Z", description: "First drain transaction.", source_ref: SRC2 }],
  sources: [{ source_ref: SRC1, role: "evidence" }],
  reviewer: "analyst:a", reviewed_at: "2026-03-05T00:00:00Z", review_by: "2026-09-05", recorded_at: "2026-03-05T00:00:00Z", ...over,
});

// ── ids and naming ─────────────────────────────────────────────────────────
check("event ids use the ele_ prefix and a #149-shaped body", isEventId(EV1) && EV1.length === 30 && !isEventId(PRT_A) && !isEventId("inc_" + EV1.slice(4)));
{
  const names = Object.keys(LE);
  const sql = readFileSync("test/fixtures/loss-events/proposed-loss-events.sql", "utf8");
  const sqlCode = sql.replace(/--.*$/gm, "");
  const tables = [...sqlCode.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
  const objects = [...sqlCode.matchAll(/CREATE (?:TABLE|INDEX|UNIQUE INDEX|TRIGGER) IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
  const lib = readFileSync("worker/lib/loss-events.js", "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^.*field_name_not_allowed.*$/m, ""); // the guard that rejects such names
  check("no exported name, field, table, index, trigger or code identifier uses 'incident' (#232 names)",
    !names.some((n) => /incident/i.test(n)) && !Object.keys(FIELD_SPECS).some((k) => /incident/i.test(k))
    && !objects.some((o) => /incident/i.test(o)) && !/incident/i.test(lib), { names, objects });
  check("every proposed table starts with external_loss_event and none is a #232 or review-queue table",
    tables.length === 5 && tables.every((t) => t.startsWith("external_loss_event")) && !tables.some((t) => /^(incidents?|incident_\w+|review_\w+)$/.test(t)));
  check("an entry carrying an incident-named field is rejected", validateEvent(event({ incident_id: "inc_x" })).problems.includes("field_name_not_allowed:incident_id"));
}

// ── taxonomy ────────────────────────────────────────────────────────────────
check("taxonomy v1 has the eight event kinds from #507",
  ["contract_exploit", "oracle_manipulation", "bridge_failure", "governance_or_admin_compromise", "malicious_upgrade", "insolvency", "chain_halt", "exit_fraud"].every((k) => EVENT_KINDS[k]) && Object.keys(EVENT_KINDS).length === 8);
check("root causes include an explicit unknown", ROOT_CAUSES.unknown && Object.values(ROOT_CAUSES).every((d) => d.length > 10));
{
  const added = TAXONOMY_CHANGELOG.flatMap((c) => c.added_kinds), addedC = TAXONOMY_CHANGELOG.flatMap((c) => c.added_causes);
  check("taxonomy is additive: the changelog accounts for every term exactly once and the last version is current",
    TAXONOMY_CHANGELOG.at(-1).version === TAXONOMY_VERSION && added.length === new Set(added).size && addedC.length === new Set(addedC).size
    && JSON.stringify([...added].sort()) === JSON.stringify(Object.keys(EVENT_KINDS).sort())
    && JSON.stringify([...addedC].sort()) === JSON.stringify(Object.keys(ROOT_CAUSES).sort()));
  check("an entry under an unknown taxonomy version or kind is rejected",
    validateEvent(event({ taxonomy_version: "0" })).problems.includes("taxonomy_version_unknown") && validateEvent(event({ event_kind: "rug" })).problems.includes("event_kind_invalid"));
  check("an impossible calendar date (2026-02-30) is invalid, not rolled over to March",
    validateEvent(event({ confirmed_at: "2026-02-30" })).problems.includes("confirmed_at_invalid")
    && validateEvent(event({ first_seen_at: "2026-02-30T00:00:00Z" })).problems.includes("first_seen_at_missing"));
  check("an end-of-day T24:00Z time and a leap day are valid; 2026-02-29 and 2026-04-31 are not",
    !validateEvent(event({ confirmed_at: "2026-01-01T24:00Z" })).problems.includes("confirmed_at_invalid")
    && !validateEvent(event({ confirmed_at: "2028-02-29" })).problems.includes("confirmed_at_invalid")
    && ["2026-02-29", "2026-04-31", "2100-02-29"].every((d) => validateEvent(event({ confirmed_at: d })).problems.includes("confirmed_at_invalid")));
}

// ── validation: reviewer, review date, review-by, ≥1 source ───────────────
check("a complete synthetic entry validates", validateEvent(event()).ok, validateEvent(event()).problems);
check("entries without reviewer, review date, review-by or an evidence source are rejected",
  validateEvent(event({ reviewer: "" })).problems.includes("reviewer_missing")
  && validateEvent(event({ reviewed_at: undefined })).problems.includes("reviewed_at_missing")
  && validateEvent(event({ review_by: null })).problems.includes("review_by_missing")
  && validateEvent(event({ sources: [] })).problems.includes("evidence_source_missing")
  && validateEvent(event({ sources: [{ source_ref: SRC1, role: "pointer" }] })).problems.includes("evidence_source_missing"));
check("timeline entries each need a source reference", validateEvent(event({ timeline: [{ at: "2026-03-01T10:00:00Z", description: "x" }] })).problems.includes("timeline_entry_unsourced"));
check("subjects must be registry ids with a role; at least one origin or affected",
  !validateEvent(event({ subjects: [{ subject_id: "uniswap", role: "origin" }] })).ok
  && !validateEvent(event({ subjects: [{ subject_id: PRT_A, role: "victim" }] })).ok
  && validateEvent(event({ subjects: [{ subject_id: PRT_B, role: "dependency" }] })).problems.includes("no_origin_or_affected_subject"));
check("corroborated needs two distinct evidence sources",
  validateEvent(event({ state: "corroborated" })).problems.includes("corroborated_needs_two_evidence_sources")
  && validateEvent(event({ state: "corroborated", sources: [{ source_ref: SRC1, role: "evidence" }, { source_ref: SRC2, role: "evidence" }] })).ok);

// ── loss figures ───────────────────────────────────────────────────────────
{
  const est = (o) => event({ loss_estimates: [{ state: "estimated", low: "1000000", high: "1500000", currency: "USD", method: "onchain_trace", source_confidence: "onchain_reconciled", source_ref: SRC2, ...o }] });
  check("a loss figure without method or source confidence is never accepted",
    validateEvent(est({ method: undefined })).problems.includes("loss_method_missing")
    && validateEvent(est({ source_confidence: undefined })).problems.includes("loss_source_confidence_missing"));
  check("low above high, non-decimal amounts and missing currency are rejected",
    validateEvent(est({ low: "2000000" })).problems.includes("loss_low_above_high") && !validateEvent(est({ low: 1e6 + 0.1 + "x" })).ok
    && validateEvent(est({ currency: "" })).problems.includes("loss_currency_missing"));
  check("unknown loss is explicit and carries no figure",
    validateEvent(event({ loss_estimates: [{ state: "unknown" }] })).ok && !validateEvent(event({ loss_estimates: [{ state: "unknown", low: "0", high: "0" }] })).ok
    && !validateEvent(event({ loss_estimates: [] })).ok);
  check("on-chain trace must be reconciled", validateEvent(est({ source_confidence: "issuer_statement" })).problems.includes("method_confidence_mismatch"));
  check("decimal comparison is exact", compareDecimal("10.5", "10.50") === 0 && compareDecimal("9.99", "10") < 0 && compareDecimal("100000000000000000001", "100000000000000000000") > 0);
}

// fixture: two sources with different loss figures — both kept, both cited
{
  const r = event({ loss_estimates: [
    { state: "single_source", low: "1200000", high: "1200000", currency: "USD", method: "issuer_postmortem", source_confidence: "issuer_statement", source_ref: SRC1 },
    { state: "estimated", low: "1300000", high: "1450000", currency: "USD", method: "onchain_trace", source_confidence: "onchain_reconciled", source_ref: SRC2 },
  ] });
  const lr = lossRange(r);
  check("fixture two sources, different figures: range spans both and cites both", validateEvent(r).ok && lr.low === "1200000" && lr.high === "1450000"
    && lr.sources.length === 2 && lr.sources.every((s) => s.method && s.source_confidence), lr);
  check("loss range never averages", !JSON.stringify(lr).includes("1325000") && !("mean" in lr) && !("average" in lr));
  check("mixed currencies are not converted", lossRange(event({ loss_estimates: [r.loss_estimates[0], { ...r.loss_estimates[1], currency: "EUR" }] })).state === "mixed_currency");
  check("unknown loss range", lossRange(event({ loss_estimates: [{ state: "unknown" }] })).state === "unknown");
}

// ── #195 sources ───────────────────────────────────────────────────────────
check("hack databases may only point a reviewer to an event; as evidence or as a loss source they are rejected",
  validateEvent(event({ sources: [{ source_ref: SRC1, role: "evidence" }, { source_ref: "https://defillama.com/hacks", role: "pointer" }] })).ok
  && !validateEvent(event({ sources: [{ source_ref: "https://rekt.news/x", role: "evidence" }] })).ok
  && !validateEvent(event({ sources: [{ source_ref: "https://hacked.slowmist.io/x", role: "evidence" }] })).ok
  && validateEvent(event({ loss_estimates: [{ state: "single_source", low: "1", high: "1", currency: "USD", method: "third_party_estimate", source_confidence: "third_party_report", source_ref: "https://api.llama.fi/hacks" }] })).problems.includes("loss_source_not_admitted_195"));

// ── ledger, as-of and look-ahead ───────────────────────────────────────────
const ledger = [
  event(),                                                                                     // EV1 r1: two deployments of one protocol
  event({ revision: 2, state: "corroborated", sources: [{ source_ref: SRC1, role: "evidence" }, { source_ref: SRC2, role: "evidence" }], recorded_at: "2026-04-01T00:00:00Z" }),
  event({ event_id: EV2, event_kind: "oracle_manipulation", root_cause: "oracle_design", first_seen_at: "2026-05-01T00:00:00Z", confirmed_at: UNKNOWN,
    subjects: [{ subject_id: PRT_ORACLE, role: "origin" }, { subject_id: PRT_B, role: "dependency" }], loss_estimates: [{ state: "unknown" }],
    recorded_at: "2026-05-03T00:00:00Z" }),                                                    // EV2: event on a dependency of PRT_B
  event({ event_id: EV3, first_seen_at: "2026-02-01T00:00:00Z", subjects: [{ subject_id: AST_C, role: "affected" }], recorded_at: "2026-06-01T00:00:00Z" }),
  event({ event_id: EV3, revision: 2, state: "retracted", first_seen_at: "2026-02-01T00:00:00Z", subjects: [{ subject_id: AST_C, role: "affected" }], recorded_at: "2026-06-10T00:00:00Z" }),
  // Look-ahead: an event dated before 2026-03-10, but recorded on 2026-08-01.
  event({ event_id: mintEventId({ random: rnd }), first_seen_at: "2026-02-15T00:00:00Z", subjects: [{ subject_id: PRT_B, role: "affected" }], recorded_at: "2026-08-01T00:00:00Z" }),
];
check("every ledger fixture validates", ledger.every((r) => validateEvent(r).ok), ledger.map((r) => validateEvent(r).problems));
{
  const s = eventsForSubject(ledger, DEP_A1, { as_of: "2026-12-01T00:00:00Z" });
  const s2 = eventsForSubject(ledger, DEP_A2, { as_of: "2026-12-01T00:00:00Z" });
  check("fixture one event on two deployments of one protocol: found from each deployment and from the protocol",
    s.found.length === 1 && s2.found[0].event_id === EV1 && eventsForSubject(ledger, PRT_A, { as_of: "2026-12-01T00:00:00Z" }).found.length === 1);
  check("as-of picks the revision recorded by then", ledgerAsOf(ledger, "2026-03-20T00:00:00Z").find((r) => r.event_id === EV1).state === "reported"
    && ledgerAsOf(ledger, "2026-04-02T00:00:00Z").find((r) => r.event_id === EV1).state === "corroborated");
  const dep = eventsForSubject(ledger, PRT_B, { as_of: "2026-06-01T00:00:00Z", roles: ["dependency"] });
  check("fixture event on a dependency: found by dependency role, not as origin or affected",
    dep.found.map((r) => r.event_id).join() === EV2 && eventsForSubject(ledger, PRT_B, { as_of: "2026-06-01T00:00:00Z", roles: ["origin", "affected"] }).found.length === 0);
  const r = eventsForSubject(ledger, AST_C, { as_of: "2026-12-01T00:00:00Z" });
  check("fixture retracted event: kept and visible, never counted as found", r.found.length === 0 && r.retracted.length === 1 && r.retracted[0].revision === 2);
  check("a retracted event is still found as it stood before retraction", eventsForSubject(ledger, AST_C, { as_of: "2026-06-05T00:00:00Z" }).found.length === 1);
  check("look-ahead: a record entered after as_of is invisible even though its event date is earlier",
    eventsForSubject(ledger, PRT_B, { as_of: "2026-07-01T00:00:00Z", roles: ["affected"] }).found.length === 0
    && eventsForSubject(ledger, PRT_B, { as_of: "2026-08-02T00:00:00Z", roles: ["affected"] }).found.length === 1);
  check("by kind, as of a date", eventsByKind(ledger, "oracle_manipulation", { as_of: "2026-12-01T00:00:00Z" }).length === 1
    && eventsByKind(ledger, "oracle_manipulation", { as_of: "2026-05-02T00:00:00Z" }).length === 0);
  check("as-of queries need an as_of", throws(() => ledgerAsOf(ledger, undefined)));
}

// ── subject answers: none recorded as of, stale, not reviewed ─────────────
const review = (subject_id, o = {}) => ({ subject_id, reviewer: "analyst:b", reviewed_at: "2026-10-01T00:00:00Z", review_by: "2027-04-01",
  taxonomy_version: TAXONOMY_VERSION, sources_searched: ["fixture:primary-search"], recorded_at: "2026-10-01T00:00:00Z", ...o });
const reviews = [review(AST_C), review(PRT_ORACLE, { reviewed_at: "2025-10-01T00:00:00Z", review_by: "2026-04-01", recorded_at: "2025-10-01T00:00:00Z" }), review(PRT_A)];
check("subject reviews validate; reviewer, dates and searched sources required",
  reviews.every((v) => validateSubjectReview(v).ok) && !validateSubjectReview(review(AST_C, { reviewer: "" })).ok
  && !validateSubjectReview(review(AST_C, { sources_searched: [] })).ok && !validateSubjectReview(review("x")).ok);
{
  const as_of = "2026-12-01T00:00:00Z";
  const cur = subjectStatus(ledger, reviews, AST_C, { as_of });
  const stale = subjectStatus([], reviews, PRT_ORACLE, { as_of });
  const none = subjectStatus(ledger, reviews, mintId("entity", { random: rnd }), { as_of });
  const found = subjectStatus(ledger, reviews, PRT_A, { as_of });
  check("fixture current none-recorded review: answer carries the review date", cur.state === "none_recorded_as_of" && cur.review.reviewed_at === "2026-10-01T00:00:00Z"
    && cur.copy.includes("2026-10-01") && cur.retracted_ids.length === 1, cur);
  check("fixture stale review: review_stale, not none recorded", stale.state === "review_stale");
  check("no review: not_reviewed", none.state === "not_reviewed");
  check("events found wins over a review", found.state === "events_found" && found.event_ids.join() === EV1);
  const copies = [cur, stale, none, found].map((x) => x.copy).join(" ");
  const out = JSON.stringify([cur, stale, none, found, lossRange(ledger[0]), coverage(reviews, [AST_C, PRT_A], { as_of })]);
  check("no output says or implies safe, secure or low risk", !/\b(safe|secure|safety|risk-free|low risk|no risk|clean record)\b/i.test(copies + out));
  check("no output derives a probability, rate, frequency or likelihood from counts",
    !/probab|likelihood|frequency|"rate"|per_year|annual/i.test(out) && !Object.keys(cur).some((k) => /count|rate|prob/i.test(k)));
}

// ── coverage ───────────────────────────────────────────────────────────────
{
  const as_of = "2026-12-01T00:00:00Z";
  const cohort = [AST_C, PRT_A, PRT_ORACLE, PRT_B];
  const c = coverage(reviews, cohort, { as_of });
  check("coverage reports reviewed over cohort with stale and not-reviewed separate",
    c.cohort_size === 4 && c.reviewed_current === 2 && c.reviewed_stale === 1 && c.not_reviewed === 1 && c.coverage.numerator === 2 && c.coverage.denominator === 4, c);
  check("coverage target is null until baseline measurement", c.target === null && /unset until baseline/.test(c.target_state));
  check("a review recorded after as_of does not count", coverage(reviews, cohort, { as_of: "2026-09-01T00:00:00Z" }).reviewed_current === 0);
  check("empty cohort coverage is unknown, not zero", coverage(reviews, [], { as_of }).coverage === UNKNOWN);
}

// ── reviewed dataset file ──────────────────────────────────────────────────
{
  const FILE = "docs/data-contracts/loss-events.dataset.json";
  const ds = JSON.parse(readFileSync(FILE, "utf8"));
  check("the reviewed dataset file validates (versions, cohorts, every entry and review)", datasetProblems(ds).length === 0, datasetProblems(ds));
  const rows = datasetCoverage(ds);
  check("dataset coverage: an unpublished cohort is listed with its reason and coverage unknown, never zero",
    rows.length >= 1 && rows.every((r) => r.state !== "not_published" || (r.coverage === UNKNOWN && r.reason && r.target === null)), rows);
  let doc = readFileSync("docs/data-contracts/loss-events.md", "utf8");
  const re = /<!-- generated:dataset-coverage -->\n[\s\S]*?\n<!-- \/generated:dataset-coverage -->/;
  const block = `<!-- generated:dataset-coverage -->\n${renderDatasetCoverage(rows)}\n<!-- /generated:dataset-coverage -->`;
  if (process.env.UPDATE_FIXTURES && re.test(doc)) { doc = doc.replace(re, block); writeFileSync("docs/data-contracts/loss-events.md", doc); }
  check("contract doc's dataset coverage table is generated from the dataset file (UPDATE_FIXTURES=1 regenerates)", re.exec(doc)?.[0] === block);

  // The same rules on a synthetic published cohort: entries outside it, or invalid, are rejected; coverage is measured.
  const pub = { ...ds, cohorts: [{ cohort_id: "synthetic", state: "published", subjects: [PRT_A, DEP_A1, DEP_A2, AST_C] }],
    records: [event()], reviews: [{ subject_id: AST_C, reviewer: "analyst:b", reviewed_at: "2026-10-01T00:00:00Z", review_by: "2027-04-01",
      taxonomy_version: TAXONOMY_VERSION, sources_searched: ["fixture:search"], recorded_at: "2026-10-01T00:00:00Z" }] };
  check("a synthetic published cohort with a valid entry and review passes", datasetProblems(pub).length === 0, datasetProblems(pub));
  const outside = { ...pub, reviews: [...pub.reviews, { ...pub.reviews[0], subject_id: PRT_B }] };
  check("an entry or review on a subject outside a published cohort is rejected",
    datasetProblems(outside).includes("review_1:subject_not_in_published_cohort")
    && datasetProblems({ ...pub, cohorts: [{ ...pub.cohorts[0], subjects: [AST_C] }] }).some((x) => x === "record_0:subject_not_in_published_cohort"));
  check("an entry without a reviewer is rejected from the dataset", datasetProblems({ ...pub, records: [event({ reviewer: "" })] }).some((x) => x.startsWith("record_0:") && x.includes("reviewer_missing")));
  check("an unpublished cohort may not carry subjects, and needs a reason",
    datasetProblems({ ...ds, cohorts: [{ cohort_id: "x", state: "not_published", subjects: [AST_C] }] }).join().includes("cohort_not_published_has_subjects:x")
    && datasetProblems({ ...ds, cohorts: [{ cohort_id: "x", state: "not_published", subjects: [] }] }).includes("cohort_reason_missing:x"));
  const pc = datasetCoverage(pub, { as_of: "2026-12-01T00:00:00Z" })[0];
  check("published cohort coverage counts current reviews over cohort size; target unset", pc.cohort_size === 4 && pc.coverage.numerator === 1 && pc.coverage.denominator === 4 && pc.target === null, pc);
  check("rendered coverage says nothing about safety or probability", !/\b(safe|secure|risk-free|probab|likelihood)/i.test(renderDatasetCoverage([...rows, pc])));
}

// ── contract document ──────────────────────────────────────────────────────
{
  const doc = readFileSync("docs/data-contracts/loss-events.md", "utf8");
  check("contract doc names library and taxonomy versions with a History line",
    doc.includes(`Version: ${LOSS_EVENTS_VERSION}`) && doc.includes(`Taxonomy version: ${TAXONOMY_VERSION}`) && doc.includes(`- ${LOSS_EVENTS_VERSION} (`));
  const missingF = Object.keys(FIELD_SPECS).filter((k) => !doc.includes(`| \`${k}\` |`));
  check("every field has type, unit and explicit unknown, and is in the doc",
    missingF.length === 0 && Object.values(FIELD_SPECS).every((s) => s.type && s.unit && s.unknown), missingF);
  check("every event kind and root cause is in the doc", [...Object.keys(EVENT_KINDS), ...Object.keys(ROOT_CAUSES)].every((k) => doc.includes(`| \`${k}\` |`)));
  check("doc keeps the #249 relation and does not change outcomes.md", /One ledger, not two/.test(doc) && /does not change `outcomes.md`/.test(doc));
}

// ── proposed schema ────────────────────────────────────────────────────────
{
  const db = new D1("./migrations");
  const sql = readFileSync("test/fixtures/loss-events/proposed-loss-events.sql", "utf8");
  let applied = true; try { db.db.exec(sql); db.db.exec(sql); } catch (e) { applied = e.message; }
  check("proposed schema applies (twice) after every landed migration", applied === true, applied);
  const ins = (table, row) => { try { const k = Object.keys(row); db.db.prepare(`INSERT INTO ${table} (${k.join(",")}) VALUES (${k.map(() => "?").join(",")})`).run(...Object.values(row)); return true; } catch { return false; } };
  for (const [term, definition] of Object.entries(EVENT_KINDS)) ins("external_loss_event_taxonomy", { taxonomy_version: "1", term_type: "event_kind", term, definition, added_at: "2026-12-14" });
  for (const [term, definition] of Object.entries(ROOT_CAUSES)) ins("external_loss_event_taxonomy", { taxonomy_version: "1", term_type: "root_cause", term, definition, added_at: "2026-12-14" });
  const ev = { event_id: EV1, revision: 1, taxonomy_version: "1", event_kind: "contract_exploit", root_cause: "code_logic_error", state: "reported",
    first_seen_at: "2026-03-01", confirmed_at: "unknown", resolved_at: "unknown", loss_channel: "funds_taken", recovery_state: "unknown",
    remediation_status: "unknown", reviewer: "analyst:a", reviewed_at: "2026-03-05", review_by: "2026-09-05", recorded_at: 1, recorded_by: "steward:t" };
  check("schema: a valid event inserts; an unknown kind and an incident-style id are refused",
    ins("external_loss_events", ev) && !ins("external_loss_events", { ...ev, revision: 2, event_kind: "rug" }) && !ins("external_loss_events", { ...ev, event_id: "inc_" + EV1.slice(4) }));
  check("schema: a reviewer is required", !ins("external_loss_events", { ...ev, revision: 3, reviewer: "" }));
  const lo = { event_id: EV1, revision: 1, kind: "loss_estimate", source_ref: SRC1, loss_state: "single_source", loss_low: "1", loss_high: "1", loss_currency: "USD" };
  check("schema: a loss figure without method and source confidence is refused",
    !ins("external_loss_event_sources", { ...lo, seq: 1 }) && !ins("external_loss_event_sources", { ...lo, seq: 2, loss_method: "issuer_postmortem" })
    && ins("external_loss_event_sources", { ...lo, seq: 3, loss_method: "issuer_postmortem", source_confidence: "issuer_statement" })
    && ins("external_loss_event_sources", { event_id: EV1, revision: 1, seq: 4, kind: "loss_estimate", source_ref: SRC1, loss_state: "unknown" }));
  check("schema: subjects need a registry id and a role", ins("external_loss_event_subjects", { event_id: EV1, revision: 1, subject_id: DEP_A1, role: "affected" })
    && !ins("external_loss_event_subjects", { event_id: EV1, revision: 1, subject_id: "uniswap-v3-pool-xxxxxxxxxxxxxx", role: "affected" })
    && !ins("external_loss_event_subjects", { event_id: EV1, revision: 1, subject_id: DEP_A2, role: "victim" }));
  let noDel = false; try { db.db.exec("DELETE FROM external_loss_events"); } catch { noDel = true; }
  let noUpd = false; try { db.db.exec("UPDATE external_loss_events SET state = 'retracted'"); } catch { noUpd = true; }
  let noTax = false; try { db.db.exec("DELETE FROM external_loss_event_taxonomy"); } catch { noTax = true; }
  check("schema: events are append-only (retract by revision) and the taxonomy is additive", noDel && noUpd && noTax);
  check("schema: reviews need searched sources", !ins("external_loss_event_reviews", { subject_id: AST_C, taxonomy_version: "1", reviewer: "a", reviewed_at: "x", review_by: "y", sources_searched: "[]", recorded_at: 1, recorded_by: "t" }));
}

// ── a review that cannot expire is no review ────────────────────────────────
{
  const as_of = "2026-12-01T00:00:00Z", st = (l) => subjectStatus([], l, AST_C, { as_of }).state;
  for (const [name, o] of [["without a review-by date", { review_by: null }], ["with an unreadable review-by date", { review_by: "later" }], ["without its own date", { reviewed_at: null }], ["dated after the question", { reviewed_at: "2027-01-01T00:00:00Z", review_by: "2027-06-01" }]])
    check(`a review ${name} does not count`, st([review(AST_C, o)]) === "not_reviewed", st([review(AST_C, o)]));
  const short = review(AST_C, { review_by: "2026-11-01" });
  check("two reviews of the same date: the one that expires first counts, in either order", st([short, review(AST_C)]) === "review_stale" && st([review(AST_C), short]) === "review_stale");
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
