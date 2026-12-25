// #253 comparison protocol rehearsal on SYNTHETIC products. Checks that the
// scorer reproduces hand-computed values for all six criteria, that per-cell
// states follow the access rules, that re-running gives the same table, that
// rater agreement and the publication rule behave, and that no published page
// makes a comparative claim without a comparison record. No real product is
// examined; nothing here is a finding about any product.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CRITERIA, CELL_STATES, scoreProduct, comparisonTable, raterAgreement, publicationCheck, publishedTextProblems, comparisonRecordProblems, lintComparativeClaims, ratio,
} from "../validation/lib/benchmark.js";
import { canonicalJson } from "../validation/lib/canonical.js";
import { frozenCohort, products, RULES, RATERS } from "../validation/fixtures/benchmark/products.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 500)));
}
const expected = JSON.parse(fs.readFileSync(path.join(root, "validation/fixtures/benchmark/expected.json"), "utf8"));
const strip = ({ evidence_ref, ...rest }) => rest;

// --- frozen cohort ------------------------------------------------------------
const cohort = frozenCohort();
check("frozen cohort: 30 subjects from the #245 fixture on day 15, with a manifest hash",
  cohort.subjects.length === expected.cohort_size && /^sha256:[0-9a-f]{64}$/.test(cohort.manifest_hash));
check("frozen cohort includes the subject later delisted (day 20)",
  (() => { const later = frozenCohort(); return later.manifest_hash === cohort.manifest_hash; })() && cohort.subjects.length === 30);

// --- rehearsal reproduces known values for all six criteria --------------------
const P = products(cohort);
const table = comparisonTable(cohort, P, RULES);
for (const id of ["synthetic_product_a", "synthetic_product_b"]) {
  const row = table.products.find((p) => p.product === id);
  for (const c of CRITERIA) {
    check(`${id}.${c} reproduces the known value`, canonicalJson(strip(row.cells[c])) === canonicalJson(expected[id][c]), { got: strip(row.cells[c]), want: expected[id][c] });
  }
}
const c = table.products.find((p) => p.product === "synthetic_product_c");
check("a product without a recorded terms review is not assessed on every criterion",
  CRITERIA.every((k) => c.cells[k].state === "not_assessed" && c.cells[k].reason === "no_terms_review"));
check("every cell uses one of the five protocol states",
  table.products.every((p) => Object.values(p.cells).every((x) => CELL_STATES.includes(x.state))));
check("every assessed cell cites an evidence reference",
  table.products.every((p) => Object.values(p.cells).every((x) => x.state !== "assessed" || typeof x.evidence_ref === "string")));

// --- warning precision only with enough events ----------------------------------
{
  const b = P.find((p) => p.id === "synthetic_product_b");
  const two = scoreProduct(cohort, b, { ...RULES, min_events: 2 }).cells.warning_precision;
  check("warning precision is reported once the minimum event count is met (rule exercise: min 2)",
    two.state === "assessed" && two.value.precision === "0.500000" && two.value.horizon_hours === 72, two);
  const pend = scoreProduct(cohort, b, RULES).cells.warning_precision;
  check("with the minimum pending (null), warning precision is insufficient_data with counts only, no rate",
    pend.state === "insufficient_data" && !("value" in pend) && pend.counts.followed_by_event === 2);
}

// --- repeatability ------------------------------------------------------------
{
  const again = comparisonTable(frozenCohort(), products(frozenCohort()), RULES);
  check("re-running the protocol on the same frozen cohort and evidence reproduces the table hash", again.table_hash === table.table_hash);
  const reordered = comparisonTable(cohort, products(cohort).reverse(), RULES);
  check("product order does not change the table", reordered.table_hash === table.table_hash);
  const changed = comparisonTable(cohort, P, { ...RULES, horizon_hours: 96 });
  check("changing a rule fixed before collection changes the table hash (rules are part of the record)", changed.table_hash !== table.table_hash);
}

// --- two raters -------------------------------------------------------------------
{
  const r = raterAgreement(RATERS.a, RATERS.b, { order: RATERS.order });
  check("rater agreement is reported (9/10 = 0.9000)", r.items === expected.raters.items && r.agreed === expected.raters.agreed && r.agreement_rate === expected.raters.agreement_rate, r);
  check("the disagreement is kept and resolved by the recorded rule (most conservative, pending third review)",
    r.disagreements.length === 1 && r.disagreements[0].item === expected.raters.disputed_item && r.disagreements[0].resolved === expected.raters.resolved && r.disagreements[0].rule === "most_conservative_pending_third_review", r.disagreements);
}

// --- terms, raters and empty evidence (#253) ------------------------------------
const withRaters = (p, over = {}) => (p.terms_review ? { ...p, rater_reviews: Object.fromEntries(["evidence_accessibility", "replay"].map((k) => [k,
  { a: { rater: "rater_1", labels: { i1: "reachable", i2: "reachable" } }, b: { rater: "rater_2", labels: { i1: "reachable", i2: "reachable" } }, order: RATERS.order, ...over }])) } : p);
{
  const a = P[0], cellsOf = (p) => scoreProduct(cohort, p, RULES).cells;
  const terms = (recorded_at) => cellsOf({ ...a, terms_review: { ...a.terms_review, recorded_at } });
  const refused = (cs) => CRITERIA.every((k) => cs[k].state === "not_assessed" && cs[k].reason === "terms_review_not_before_collection");
  check("terms: a review dated after the collection, on the same day, or not dated leaves every criterion not assessed",
    ["2026-01-17", "2026-01-16", a.collected_at, "", undefined, "soon"].every((d) => refused(terms(d))) && terms("2026-01-16T11:59:59.999Z").coverage.state === "assessed");
  const rate = (over) => cellsOf(withRaters(a, over)).replay;
  const split = { b: { rater: "rater_2", labels: { i1: "reachable", i2: "not_reachable" } } };
  const dis = rate(split);
  check("raters: a disagreement makes the cell disputed and hides its value", dis.state === "disputed" && !("value" in dis) && dis.disputed_items?.join() === "i2" && dis.agreement_rate === "0.5000", dis);
  check("raters: only a third person who labels every disputed item settles it",
    rate({ ...split, third_review: { rater: "rater_3", labels: { i2: "reachable" } } }).state === "assessed" &&
    rate({ ...split, third_review: { rater: "rater_1", labels: { i2: "reachable" } } }).state === "disputed" &&
    rate({ ...split, third_review: { rater: "rater_3", labels: { i1: "reachable" } } }).state === "disputed");
  check("raters: one person rating twice counts as one rater", rate({ b: { rater: "rater_1", labels: { i1: "reachable", i2: "reachable" } } }).raters === 1);
  const ev = (over) => cellsOf({ ...a, evidence: { ...a.evidence, ...over } });
  const empty = ev({ evidence_accessibility: { items: [] }, freshness: { items: [] }, replay: { requests: [] }, time_to_answer: { sessions: [] } });
  check("empty evidence is insufficient_data, never an assessed cell with no figure", ["evidence_accessibility", "freshness", "replay", "time_to_answer"].every((k) => empty[k].state === "insufficient_data" && empty[k].reason === "no_items"), empty);
  const future = ev({ freshness: { items: [{ subject_id: "x", newest_observation_at: "2026-01-16T14:00:00.000Z" }, { subject_id: "y", newest_observation_at: "2026-01-16T02:00:00.000Z" }], evidence_ref: "e" } }).freshness;
  check("freshness: an observation dated after the collection is undated, not the freshest", future.value.undated === 1 && future.value.median_age_hours === 10, future);
  const quiet = scoreProduct(cohort, { ...P[1], evidence: { ...P[1].evidence, warning_precision: { ...P[1].evidence.warning_precision, warnings: [] } } }, { ...RULES, min_events: 2 }).cells.warning_precision;
  check("warning precision with no warnings is insufficient_data", quiet.state === "insufficient_data" && quiet.reason === "no_warnings", quiet);
}

// --- publication rule ------------------------------------------------------------------
{
  const table = comparisonTable(cohort, P.map((p) => withRaters(p)), RULES);
  const allCells = table.products.flatMap((p) => CRITERIA.map((k) => `${p.product}.${k}`));
  const refs = table.products.flatMap((p) => Object.values(p.cells).map((x) => x.evidence_ref).filter(Boolean));
  const full = {
    retained_evidence: refs, published_cells: allCells, limitations: ["synthetic rehearsal"],
    published_text: `Cohort of ${cohort.date}, manifest ${cohort.manifest_hash}. Limitation: synthetic rehearsal. Product A covered 20 of 30 subjects.`,
    owner_approval: { by: "designated-owner", at: "2026-01-20", table_hash: table.table_hash }, terms_reviews: ["synthetic_product_a", "synthetic_product_b", "synthetic_product_c"],
  };
  check("publication: complete evidence, all cells, limitations, terms reviews and owner approval → publishable", publicationCheck(table, full).publishable);
  const noApproval = publicationCheck(table, { ...full, owner_approval: null });
  check("publication: no owner approval → internal_only", !noApproval.publishable && noApproval.reasons.includes("no_owner_approval"));
  const dropped = publicationCheck(table, { ...full, published_cells: allCells.filter((x) => x !== "synthetic_product_a.replay") });
  check("publication: omitting an unfavourable cell (A replay 0/4) → internal_only", !dropped.publishable && dropped.reasons.includes("omitted:synthetic_product_a.replay"));
  const untraced = publicationCheck(table, { ...full, retained_evidence: refs.filter((x) => x !== "ev_b_fresh") });
  check("publication: a figure without retained evidence → internal_only", untraced.reasons.includes("untraced:synthetic_product_b.freshness"));
  const noTerms = publicationCheck(table, { ...full, terms_reviews: ["synthetic_product_a"] });
  check("publication: a product without a terms review on record → internal_only", noTerms.reasons.includes("no_terms_review:synthetic_product_b"));
  const why = (over, tb = table) => publicationCheck(tb, { ...full, ...over }).reasons;
  check("publication: approval of another table, or before the collection, is not approval of this one",
    why({ owner_approval: { ...full.owner_approval, table_hash: "sha256:" + "0".repeat(64) } }).includes("approval_for_another_table") &&
    why({ owner_approval: { ...full.owner_approval, at: "2026-01-12" } }).includes("approval_not_after_collection") && why({ owner_approval: { ...full.owner_approval, at: "later" } }).includes("approval_not_after_collection"));
  const edited = structuredClone(table); edited.products[0].cells.coverage.value.rated = 30;
  check("publication: a figure edited after scoring breaks the table hash", why({}, edited).includes("table_hash_mismatch"));
  const single = comparisonTable(cohort, P, RULES);
  check("publication: a rubric cell without two raters → internal_only", why({ owner_approval: { ...full.owner_approval, table_hash: single.table_hash } }, single).includes("no_second_rater:synthetic_product_a.replay"));
  const late = comparisonTable(cohort, P.map((p) => withRaters(p.id === "synthetic_product_a" ? { ...p, terms_review: { ...p.terms_review, recorded_at: "2026-01-18" } } : p)), RULES);
  check("publication: terms read after the collection → internal_only", why({}, late).includes("terms_review_not_before_collection:synthetic_product_a"));
  const text = (t) => publishedTextProblems(t, { table, limitations: full.limitations });
  check("published text: complete text has no problem; no text at all → internal_only", text(full.published_text).length === 0 && why({ published_text: "" }).includes("no_published_text"));
  check("published text: a missing cohort date, manifest hash or limitation is named",
    ["text_without_cohort_date", "text_without_cohort_hash", "text_without_limitation:1"].every((r) => text("Product A covered 20 of 30 subjects.").includes(r)));
  check("published text: a superiority claim is refused even with a record link, and so is a guarantee",
    text(full.published_text + " Our data is fresher than competitors [comparison: cmp_x].").join() === "text_with_superiority_claim" && text(full.published_text + " Results are guaranteed.").join() === "text_with_guarantee");
  check("published text: a claim split over two lines is still found", text(full.published_text + " Our data is fresher\nthan competitors.").includes("text_with_superiority_claim"));
  check("publication: no limitations → internal_only", publicationCheck(table, { ...full, limitations: [] }).reasons.includes("no_limitations"));
}

// --- comparative-claim lint ----------------------------------------------------------
{
  const bad = [
    "Our scores are more accurate than other rating platforms.",
    "Fresher data than competitors, updated hourly.",
    "Unlike other tools, we show every input.",
    "The only risk platform that covers RWAs.",
    "DeFi Scoring outperforms its peers on coverage.",
  ];
  const H = "sha256:" + "a".repeat(64);
  const record = { id: "cmp_2026_01_rehearsal", table_hash: H, cohort: { manifest_hash: H, date: "2026-01-15" }, owner_approval: { by: "designated-owner", at: "2026-01-20" }, published_at: "2026-01-21" };
  const good = [
    "Fresher data than competitors on the frozen 2026-01-15 cohort [comparison: cmp_2026_01_rehearsal].",
    "The liquidation penalty is larger than any pillar's full contribution.",
    "This is the only route that is metered.",
    "Scores are recomputed daily.",
  ];
  check("lint flags each unlinked comparative claim", bad.every((s) => lintComparativeClaims(s).length === 1), bad.map((s) => lintComparativeClaims(s).length));
  const commented = "<p>Plain copy.</p>\n{%- comment -%}\n  beside the only score on this page\n{%- endcomment -%}\n<!-- unlike competitors -->\n<p>Unlike competitors we never sleep.</p>";
  const hc = lintComparativeClaims(commented);
  check("lint ignores Liquid and HTML comments (they never render) and keeps line numbers", hc.length === 1 && hc[0].line === 6, hc);
  check("lint accepts linked comparisons and non-comparative sentences", good.every((s) => lintComparativeClaims(s, { records: [record] }).length === 0), good.map((s) => lintComparativeClaims(s, { records: [record] })));
  check("lint refuses a link to a record that is not in the registry, incomplete, unapproved, withdrawn, or published before its approval",
    [[], [{ ...record, id: "cmp_other" }], [{ ...record, table_hash: null }], [{ ...record, owner_approval: null }], [{ ...record, withdrawn_at: "2026-02-01" }], [{ ...record, published_at: "2026-01-19" }]]
      .every((records) => lintComparativeClaims(good[0], { records })[0]?.unknown_records.join() === "cmp_2026_01_rehearsal"));
  const registry = JSON.parse(fs.readFileSync(path.join(root, "docs/validation/comparison-records.json"), "utf8")).records;
  check(`every comparison record in the registry is complete (${registry.length} today)`, registry.every((r) => comparisonRecordProblems(r).length === 0) && new Set(registry.map((r) => r.id)).size === registry.length);
  // Published site copy: every page the site build would publish.
  const SKIP = new Set(["node_modules", "test", "validation", "worker", "migrations", "scripts", "docs", "_site", ".git", ".github", "vendor", "_audits", "audits"]);
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (SKIP.has(e.name) || e.name.startsWith(".")) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(html|md)$/.test(e.name) && !/^(README|SECURITY|SECRETS|AUDIT|CHANGELOG)\.md$/.test(e.name)) files.push(p);
    }
  })(root);
  const hits = files.flatMap((f) => lintComparativeClaims(fs.readFileSync(f, "utf8"), { file: path.relative(root, f), records: registry }));
  check(`site copy (${files.length} pages): no comparative claim without a linked comparison record`, files.length > 5 && hits.length === 0, hits);
}

check("ratio() is exact and half-up (2/3 → 0.666667; 1/8 at 2dp → 0.13)", ratio(2n, 3n) === "0.666667" && ratio(1n, 8n, 2) === "0.13");

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
