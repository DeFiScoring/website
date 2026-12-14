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
  CRITERIA, CELL_STATES, scoreProduct, comparisonTable, raterAgreement, publicationCheck, lintComparativeClaims, ratio,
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

// --- publication rule ------------------------------------------------------------------
{
  const allCells = table.products.flatMap((p) => CRITERIA.map((k) => `${p.product}.${k}`));
  const refs = table.products.flatMap((p) => Object.values(p.cells).map((x) => x.evidence_ref).filter(Boolean));
  const full = {
    retained_evidence: refs, published_cells: allCells, limitations: ["synthetic rehearsal"],
    owner_approval: { by: "designated-owner", at: "2026-01-20" }, terms_reviews: ["synthetic_product_a", "synthetic_product_b", "synthetic_product_c"],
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
  check("lint accepts linked comparisons and non-comparative sentences", good.every((s) => lintComparativeClaims(s).length === 0), good.map((s) => lintComparativeClaims(s)));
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
  const hits = files.flatMap((f) => lintComparativeClaims(fs.readFileSync(f, "utf8"), { file: path.relative(root, f) }));
  check(`site copy (${files.length} pages): no comparative claim without a linked comparison record`, files.length > 5 && hits.length === 0, hits);
}

check("ratio() is exact and half-up (2/3 → 0.666667; 1/8 at 2dp → 0.13)", ratio(2n, 3n) === "0.666667" && ratio(1n, 8n, 2) === "0.13");

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
