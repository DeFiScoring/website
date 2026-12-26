// External loss events and the exploit taxonomy (#507). Synthetic events only:
// no fixture describes a real protocol. No network.
import { readFileSync, writeFileSync } from "node:fs";
import { D1 } from "./d1.mjs";
import { mintId } from "../worker/lib/ids.js";
import { d1LossEventStore } from "../worker/lib/loss-events-d1.js";
import { canonical } from "../worker/lib/evidence-rows.js";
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
  const sql = readFileSync("migrations/0052_loss_events.sql", "utf8");
  const sqlCode = sql.replace(/--.*$/gm, "");
  const tables = [...sqlCode.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
  const objects = [...sqlCode.matchAll(/CREATE (?:TABLE|INDEX|UNIQUE INDEX|TRIGGER) IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
  const lib = readFileSync("worker/lib/loss-events.js", "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^.*field_name_not_allowed.*$/m, ""); // the guard that rejects such names
  check("no exported name, field, table, index, trigger or code identifier uses 'incident' (#232 names)",
    !names.some((n) => /incident/i.test(n)) && !Object.keys(FIELD_SPECS).some((k) => /incident/i.test(k))
    && !objects.some((o) => /incident/i.test(o)) && !/incident/i.test(lib), { names, objects });
  check("every table starts with external_loss_event and none is a #232 or review-queue table",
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

// ── migration 0052 (node:sqlite) ───────────────────────────────────────────
{
  const db = new D1("./migrations");
  const sql = readFileSync("migrations/0052_loss_events.sql", "utf8");
  let applied = true; try { db.db.exec(sql); } catch (e) { applied = e.message; }
  check("0052 applies again on top of every migration (additive, IF NOT EXISTS)", applied === true, applied);
  const ins = (table, row) => { try { const k = Object.keys(row); db.db.prepare(`INSERT INTO ${table} (${k.join(",")}) VALUES (${k.map(() => "?").join(",")})`).run(...Object.values(row)); return true; } catch { return false; } };
  const terms = (type) => Object.fromEntries(db.db.prepare("SELECT term, definition FROM external_loss_event_taxonomy WHERE taxonomy_version = ? AND term_type = ? ORDER BY rowid").all(TAXONOMY_VERSION, type).map((r) => [r.term, r.definition]));
  check("0052 holds exactly the taxonomy in the code, and no event or review",
    canonical(terms("event_kind")) === canonical(EVENT_KINDS) && canonical(terms("root_cause")) === canonical(ROOT_CAUSES)
    && ["external_loss_events", "external_loss_event_reviews"].every((t) => db.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n === 0));
  // One revision in one transaction: children first, the event row last.
  const evRow = { event_id: EV1, revision: 1, taxonomy_version: "1", event_kind: "contract_exploit", root_cause: "code_logic_error", state: "reported",
    first_seen_at: "2026-03-01", confirmed_at: "unknown", resolved_at: "unknown", loss_channel: "funds_taken", recovery_state: "unknown",
    remediation_status: "unknown", reviewer: "analyst:a", reviewed_at: "2026-03-05", review_by: "2026-09-05", recorded_at: 1, recorded_by: "steward:t" };
  const key = { event_id: EV1, revision: 1 };
  const S = { subject: ["external_loss_event_subjects", { ...key, subject_id: DEP_A1, role: "affected" }], evidence: ["external_loss_event_sources", { ...key, seq: 1, kind: "source", role: "evidence", source_ref: SRC1 }],
    loss: ["external_loss_event_sources", { ...key, seq: 2, kind: "loss_estimate", loss_state: "unknown" }], event: ["external_loss_events", evRow] };
  const tx = (...rows) => { db.db.exec("BEGIN"); try { for (const [t, row] of rows) { const k = Object.keys(row); db.db.prepare(`INSERT INTO ${t} (${k.join(",")}) VALUES (${k.map(() => "?").join(",")})`).run(...Object.values(row)); } db.db.exec("COMMIT"); return true; } catch { try { db.db.exec("ROLLBACK"); } catch { /* COMMIT already failed closed */ } return false; } };
  const w = (name, over) => [S[name][0], { ...S[name][1], ...over }];
  check("schema: an event without a subject, an evidence source or a loss estimate is refused",
    !tx(S.evidence, S.loss, S.event) && !tx(S.subject, S.loss, S.event) && !tx(S.subject, S.evidence, S.event) && !tx(S.subject, w("evidence", { role: "pointer" }), S.loss, S.event));
  check("schema: subjects and sources without their event are refused at commit", !tx(S.subject, S.evidence, S.loss));
  check("schema: an unknown kind, an incident-style id, no reviewer and a wrong first revision are refused",
    !tx(S.subject, S.evidence, S.loss, w("event", { event_kind: "rug" })) && !tx(w("subject", { event_id: "inc_" + EV1.slice(4) }), w("evidence", { event_id: "inc_" + EV1.slice(4) }), w("loss", { event_id: "inc_" + EV1.slice(4) }), w("event", { event_id: "inc_" + EV1.slice(4) }))
    && !tx(S.subject, S.evidence, S.loss, w("event", { reviewer: "" })) && !tx(...["subject", "evidence", "loss", "event"].map((x) => w(x, { revision: 2 }))));
  const fig = { loss_state: "single_source", loss_low: "1", loss_high: "1", loss_currency: "USD", source_ref: SRC1 };
  check("schema: a loss figure without method and source confidence is refused; so are a figure on an unknown estimate and an unsourced figure",
    !tx(S.subject, S.evidence, w("loss", fig), S.event) && !tx(S.subject, S.evidence, w("loss", { ...fig, loss_method: "issuer_postmortem" }), S.event)
    && !tx(S.subject, S.evidence, w("loss", { loss_low: "0", loss_high: "0" }), S.event)
    && !tx(S.subject, S.evidence, w("loss", { ...fig, source_ref: null, loss_method: "issuer_postmortem", source_confidence: "issuer_statement" }), S.event));
  check("schema: subjects need a registry id and a role", !tx(w("subject", { subject_id: "uniswap-v3-pool-xxxxxxxxxxxxxx" }), S.evidence, S.loss, S.event) && !tx(w("subject", { role: "victim" }), S.evidence, S.loss, S.event));
  check("schema: a complete revision is stored, with an unknown loss that names no source", tx(S.subject, S.evidence, S.loss, S.event));
  check("schema: a stored revision is sealed: no subject, source or second copy can be added",
    !tx(w("subject", { subject_id: DEP_A2 })) && !tx(w("evidence", { seq: 9 })) && !tx(S.event));
  const no = (sql) => { try { db.db.exec(sql); return false; } catch { return true; } };
  check("schema: nothing is edited, deleted or replaced", ["external_loss_events", "external_loss_event_subjects", "external_loss_event_sources", "external_loss_event_taxonomy"].every((t) => no(`DELETE FROM ${t}`))
    && no("UPDATE external_loss_events SET state = 'retracted'") && no("INSERT OR REPLACE INTO external_loss_events SELECT * FROM external_loss_events")
    && no("INSERT OR REPLACE INTO external_loss_event_taxonomy SELECT taxonomy_version, term_type, term, 'other', added_at FROM external_loss_event_taxonomy LIMIT 1"));
  check("schema: reviews need searched sources", no(`INSERT INTO external_loss_event_reviews (subject_id, taxonomy_version, reviewer, reviewed_at, review_by, sources_searched, recorded_at, recorded_by) VALUES ('${AST_C}', '1', 'a', 'x', 'y', '[]', 1, 't')`));
}

// ── D1 store (worker/lib/loss-events-d1.js) ────────────────────────────────
{
  const db = new D1("./migrations"), store = d1LossEventStore(db), by = { recorded_by: "steward:t" };
  const n = (t) => db.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  const iso = (r) => ({ ...r, recorded_at: new Date(r.recorded_at).toISOString() });
  const order = (r) => ({ ...r, subjects: [...r.subjects].sort((a, b) => (a.subject_id + a.role < b.subject_id + b.role ? -1 : 1)) });
  const e1 = event();
  check("store: an event reads back as the record given", (await store.recordEvent(e1, by)).action === "recorded" && canonical((await store.records({ as_of: "2026-12-01" }))[0]) === canonical(order(iso(e1))), (await store.records({ as_of: "2026-12-01" }))[0]);
  check("store: the same revision again is unchanged; other content under it is refused", (await store.recordEvent(e1, by)).action === "unchanged" && (await store.recordEvent(event({ state: "disputed" }), by)).reason === "revision_exists" && n("external_loss_events") === 1);
  check("store: an invalid entry, an unattributed write, a repeated subject and a field with no column are refused",
    (await store.recordEvent(event({ reviewer: "" }), by)).problems.includes("reviewer_missing") && (await store.recordEvent(event({ event_id: EV2 }), {})).reason === "recorded_by_missing"
    && (await store.recordEvent(event({ event_id: EV2, subjects: [e1.subjects[0], e1.subjects[0]] }), by)).problems.join() === "subject_listed_twice"
    && (await store.recordEvent(event({ event_id: EV2, summary: "x" }), by)).problems.join() === "not_storable:summary"
    && (await store.recordEvent(event({ event_id: EV2, timeline: [{ ...e1.timeline[0], block: 7 }] }), by)).problems.join() === "not_storable:timeline" && n("external_loss_event_sources") === 3);
  const e2 = event({ revision: 2, root_cause: "oracle_design", subjects: [{ subject_id: PRT_A, role: "origin" }], recorded_at: "2026-04-01T00:00:00Z" });
  check("store: a revision that reclassifies needs a reason, keeps it, and cannot skip a number",
    (await store.recordEvent(e2, by)).reason === "revision_problem" && (await store.recordEvent({ ...e2, revision: 3, change_reason: "r" }, by)).reason === "revision_problem"
    && (await store.recordEvent({ ...e2, change_reason: "post-mortem v2" }, by)).ok && (await store.records({ as_of: "2026-12-01" }))[1].change_reason === "post-mortem v2");
  const march = await store.records({ as_of: "2026-03-31" });
  check("store: as of a date, later revisions are invisible", march.length === 1 && march[0].revision === 1 && (await store.records({ as_of: "2026-01-01" })).length === 0);
  check("store: a subject dropped by a later revision is found before it and not after",
    (await store.statusOf(DEP_A1, { as_of: "2026-03-31" })).state === "events_found" && (await store.statusOf(DEP_A1, { as_of: "2026-12-01" })).state === "not_reviewed" && (await store.statusOf(PRT_A, { as_of: "2026-12-01" })).state === "events_found");
  const e3 = event({ event_id: EV3, loss_estimates: [{ state: "unknown" }], timeline: [] });
  check("store: an unknown loss stays unknown, never 0", (await store.recordEvent(e3, by)).ok && lossRange((await store.records({ as_of: "2026-12-01" })).find((r) => r.event_id === EV3)).state === "unknown");
  const r = await store.recordEvent({ ...e3, revision: 2, state: "retracted", recorded_at: "2026-05-01T00:00:00Z" }, by);
  const st = await store.statusOf(DEP_A2, { as_of: "2026-12-01" });
  check("store: a retraction is a new revision, and the event is kept and listed as retracted", r.ok && st.retracted_ids.join() === EV3 && st.state === "not_reviewed" && n("external_loss_events") === 4, st);
  const both = await Promise.all(["a", "b"].map((x) => store.recordEvent(event({ event_id: EV2, reviewer: `analyst:${x}` }), by)));
  check("store: two writers racing on one revision store one; the loser is told and leaves no rows",
    both.filter((x) => x.ok).length === 1 && both.some((x) => x.reason === "revision_exists") && db.db.prepare("SELECT COUNT(*) AS n FROM external_loss_event_subjects WHERE event_id = ?").get(EV2).n === e1.subjects.length, both);
  const review = { subject_id: AST_C, reviewer: "analyst:a", reviewed_at: "2026-06-01T00:00:00Z", review_by: "2026-12-01", recorded_at: "2026-06-02T00:00:00Z", taxonomy_version: TAXONOMY_VERSION, sources_searched: ["fixture:index"] };
  const rr = [await store.recordReview(review, by), await store.recordReview(review, by)].map((x) => x.action).join();
  check("store: a review is stored once and changes not_reviewed into none recorded as of its date", rr === "recorded,unchanged" && (await store.statusOf(AST_C, { as_of: "2026-06-01" })).state === "not_reviewed"
    && (await store.statusOf(AST_C, { as_of: "2026-07-01" })).state === "none_recorded_as_of" && (await store.statusOf(AST_C, { as_of: "2026-12-20" })).state === "review_stale", rr);
  check("store: a review is not returned before it was recorded", (await store.reviewsFor(AST_C, { as_of: "2026-06-01T12:00:00Z" })).length === 0 && (await store.reviewsFor(AST_C, { as_of: "2026-06-02T00:00:00Z" })).length === 1);
  // Each guard on its own: the message names the table's own trigger.
  const guards = [];
  for (const t of ["external_loss_event_taxonomy", "external_loss_events", "external_loss_event_subjects", "external_loss_event_sources", "external_loss_event_reviews"]) {
    const col = db.db.prepare(`PRAGMA table_info(${t})`).all()[1].name;
    for (const [op, sql] of [["delete", `DELETE FROM ${t}`], ["edit", `UPDATE ${t} SET ${col} = ${col}`], ["replace", t === "external_loss_event_taxonomy"
      ? `INSERT OR REPLACE INTO ${t} SELECT taxonomy_version, term_type, term, 'other', added_at FROM ${t} LIMIT 1` : `INSERT OR REPLACE INTO ${t} SELECT * FROM ${t} LIMIT 1`]]) {
      let m0 = "accepted"; try { db.db.exec(sql); } catch (e) { m0 = e.message; }
      if (!m0.startsWith(`${t}:`)) guards.push([t, op, m0]);
    }
  }
  check("0052: every table refuses delete, edit and replace with its own message", guards.length === 0, guards);
  const cols = db.db.prepare("PRAGMA table_info(external_loss_events)").all().map((c) => c.name);
  const reclass = (cause, reason) => {
    const vals = { revision: "3", root_cause: `'${cause}'`, change_reason: reason, recorded_at: "recorded_at + 1" };
    const copy = (t, w0) => { const c = db.db.prepare(`PRAGMA table_info(${t})`).all().map((x) => x.name); return `INSERT INTO ${t} (${c.join(",")}) SELECT ${c.map((x) => (x === "revision" ? "3" : x)).join(",")} FROM ${t} WHERE event_id = '${EV3}' AND revision = 2${w0};`; };
    try { db.db.exec(`BEGIN; ${copy("external_loss_event_subjects", "")} ${copy("external_loss_event_sources", "")} INSERT INTO external_loss_events (${cols.join(",")}) SELECT ${cols.map((c) => vals[c] ?? c).join(",")} FROM external_loss_events WHERE event_id = '${EV3}' AND revision = 2; ROLLBACK;`); return "accepted"; }
    catch (e) { db.db.exec("ROLLBACK"); return e.message; }
  };
  check("0052: SQL alone refuses a revision that changes the root cause without a reason", reclass("oracle_design", "'why'") === "accepted" && reclass("code_logic_error", "NULL") === "accepted" && /change_reason/.test(reclass("oracle_design", "NULL")), [reclass("oracle_design", "'why'"), reclass("oracle_design", "NULL")]);
  const cov = await store.cohortCoverage([AST_C, PRT_A], { as_of: "2026-07-01" });
  check("store: coverage counts reviewed subjects, not events", cov.reviewed_current === 1 && cov.not_reviewed === 1);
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
