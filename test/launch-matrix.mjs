// #873 independent launch decisions: matrix integrity, synthetic core demo, paid-analysis gate. No external call.
import { readFileSync, existsSync } from "node:fs";
import { buildPortfolioStore, POSITIONS, VALUATION } from "./fixtures/portfolio/book.mjs";
import { portfolioLoans } from "../worker/lib/loan-health.js";
import { netPnl } from "../worker/lib/flow-reconcile.js";
import * as M from "../worker/lib/portfolio-membership.js";
import * as V from "../worker/lib/portfolio-cutoff.js";
import { USES } from "../assets/js/pro/news-sources.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const mx = JSON.parse(readFileSync(new URL("../docs/decisions/launch-matrix.json", import.meta.url), "utf8"));

console.log("matrix");
const need = ["core_portfolio", "pro_report", "news_metadata", "news_summary", "news_fulltext_in_analysis", "news_quote", "news_redistribution", "model_route_gpt_oss_20b", "model_route_gpt_oss_120b", "billing_settlement", "scheduled_review", "chatgpt", "claude", "local_mcp", "offline_file"];
check("a separate row for every required release", need.every((id) => mx.rows.some((r) => r.id === id)) && new Set(mx.rows.map((r) => r.id)).size === mx.rows.length, mx.rows.map((r) => r.id));
check("each row records purpose, evidence, accountable role, blockers, review date, flag and rollback", mx.rows.every((r) => r.purpose && Array.isArray(r.evidence) && r.accountable_role && r.blockers.length && /^\d{4}-\d{2}-\d{2}$/.test(r.review_by) && r.flag && r.rollback), null);
check("no row is approved; every decision is the owner's", mx.rows.every((r) => r.decision === "pending_owner"), mx.rows.filter((r) => r.decision !== "pending_owner"));
check("each news permission has its own pending row, and no other row implicitly grants a permission",
  USES.every((use) => mx.rows.filter((r) => r.news_permission === use).length === 1) &&
  mx.rows.filter((r) => r.news_permission).every((r) => USES.includes(r.news_permission) && r.decision === "pending_owner" && r.released === false),
  mx.rows.filter((r) => r.news_permission).map((r) => [r.id, r.news_permission]));
check("no approved purpose or released row without owner decision", mx.rows.every((r) => r.approved_purpose === null && r.released === false), null);
check("every cited test file exists", mx.rows.flatMap((r) => r.evidence).map((e) => e.split(" ")[0]).every((f) => existsSync(new URL("../" + f, import.meta.url))), mx.rows.flatMap((r) => r.evidence).filter((e) => !existsSync(new URL("../" + e.split(" ")[0], import.meta.url))));
check("core portfolio does not depend on pricing, news, model or host rows", !JSON.stringify(mx.rows.find((r) => r.id === "core_portfolio").blockers).match(/pric|news|model|gpt|host|paid/i), null);
check("release blockers named: cross-account collateral, hidden cost, unauthorized disclosure, false assurance", mx.rules.release_blockers.length === 4, null);
check("research outcomes are not deployment authorization", /not deployment approval/.test(mx.rules.research_is_not_authorization), null);

console.log("paid analysis gate");
const g = mx.paid_analysis_gate;
check("six conditions, none met ⇒ disabled", Object.keys(g.conditions).length === 6 && Object.values(g.conditions).every((c) => c.met === false) && g.state === "disabled", g);
check("gate state follows the conditions (disabled unless all met)", (Object.values(g.conditions).every((c) => c.met) ? "enabled_by_owner_only" : "disabled") === g.state, null);
check("panel judged on both 5 pp task improvement and 15% review time; unmeasured", g.panel_criteria.task_improvement_pp === 5 && g.panel_criteria.review_time_reduction_pct === 15 && g.panel_criteria.measured === false, null);
check("studies recorded with targets, unrun, recruitment not approved", mx.studies.length === 4 && mx.studies.every((s) => s.state === "unrun" && s.recruitment === "not approved"), mx.studies);

console.log("synthetic core demonstration (no external RPC, no inference, no assistant)");
const realFetch = globalThis.fetch;
let outbound = 0;
globalThis.fetch = async () => { outbound++; throw new Error("external call attempted"); };
try {
  const ps = buildPortfolioStore();
  const loans = portfolioLoans(POSITIONS);
  const pnl = netPnl(VALUATION);
  check("breached loan found per scope (W2 0.8000, deficit 500.00); no pooled HF", loans.breached.length === 1 && loans.scopes[0].health_factor === "0.8000" && loans.scopes[0].deficit_usd === "500.00" && loans.cross_scope_health_factor === "suppressed", loans.scopes);
  check("flow-adjusted P&L 150.00 and supported subtotal 18000.00", pnl.pnl === "150.00" && ps.books.get("book_north").revisions[1].subtotal_usd === "18000.00", null);
  // Missing source → no live-data claim, no fallback.
  let book = M.emptyBook("book_demo", "ten_demo");
  const T = Date.parse("2026-12-16T12:00:00Z");
  book = M.applyChange(book, { op: "join", chain: 1, address: "0x00000000000000000000000000000000000000d1", source: "linked", effective_at: T - 864e5, known_at: T - 864e5 }, { tenant_id: "ten_demo", expected_version: book.version }).book;
  const view = V.sealView({ tenant_id: "ten_demo", snapshot: M.snapshotAt(book, T), membership_version: book.version, cutoff: T,
    policy: { revision: "pol-1", market: [], token: [], fx: [], supported_chains: ["eip155:1"] }, reads: [] });
  const liveClaim = view.status === "complete";
  check("a missing wallet source leaves the view incomplete: no live-data claim", !liveClaim && view.status !== "complete", { status: view.status });
  check("no fallback to external data was attempted", outbound === 0, outbound);
} finally { globalThis.fetch = realFetch; }

console.log("\nUNRUN: real phone/browser compatibility; the four studies; #833 frames (Claude Design). Owner decides every row.");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
