// #873 independent launch decisions: matrix integrity, synthetic core demo, paid-analysis gate. No external call.
import { readFileSync, existsSync } from "node:fs";
import { fixture, launchDemo } from "./fixtures/pro-acceptance/launch-demo.mjs";
import { hashOf } from "../worker/lib/pi-hash.js";
import { USES } from "../assets/js/pro/news-sources.js";
import { resolveCapabilities } from "../assets/js/pro/capabilities.js";
import { decide } from "../worker/lib/plan-rights.js";
import { defaultLayout, previewModel, setNotes } from "../assets/js/pro/composer.js";
import { toJSON, toCSV, parseCSV, verifyExport } from "../assets/js/pro/export.js";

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
check("draft evidence is pinned separately and cannot approve a release", mx.rows.flatMap((r) => r.draft_evidence ?? []).length > 0
  && mx.rows.every((r) => (r.draft_evidence ?? []).every((url) => /^https:\/\/github\.com\/DeFiScoring\/website\/blob\/[a-f0-9]{40}\/.+/.test(url))
    && r.evidence_status === "fixture_or_unverified"));
check("core portfolio does not depend on pricing, news, model or host rows", !JSON.stringify(mx.rows.find((r) => r.id === "core_portfolio").blockers).match(/pric|news|model|gpt|host|paid/i), null);
check("release blockers named: cross-account collateral, hidden cost, unauthorized disclosure, false assurance", mx.rules.release_blockers.length === 4, null);
check("research outcomes are not deployment authorization, and unsupported channels stay off",
  /not deployment approval/.test(mx.rules.research_is_not_authorization) && mx.rules.unsupported_channels === "off", null);

console.log("paid analysis gate");
const g = mx.paid_analysis_gate;
check("six conditions, none met ⇒ disabled", Object.keys(g.conditions).length === 6 && Object.values(g.conditions).every((c) => c.met === false) && g.state === "disabled", g);
check("gate state follows the conditions (disabled unless all met)", (Object.values(g.conditions).every((c) => c.met) ? "enabled_by_owner_only" : "disabled") === g.state, null);
check("panel judged on both 5 pp task improvement and 15% review time; unmeasured", g.panel_criteria.task_improvement_pp === 5 && g.panel_criteria.review_time_reduction_pct === 15 && g.panel_criteria.measured === false, null);
check("studies keep distinct thresholds, no participant outcomes and no recruitment approval",
  mx.studies.length === 4 && mx.studies.every((s) => s.state === "unrun" && s.recruitment === "not approved" && s.observed === null)
  && mx.studies.slice(0, 3).map((s) => `${s.threshold.numerator}/${s.threshold.denominator}/${s.threshold.max_seconds}`).join() === "10/12/45,5/6/180,3/4/null", mx.studies);
const rehearsal = g.panel_criteria.fixture_rehearsal;
check("panel fixture passes the point threshold, crosses zero and misses the scripted timing threshold; human gates are unmeasured",
  rehearsal.task_improvement_pp >= g.panel_criteria.task_improvement_pp && rehearsal.interval_95_pp[0] < 0
  && rehearsal.scripted_review_time_reduction_pct < g.panel_criteria.review_time_reduction_pct
  && rehearsal.live_arms_run === 0 && rehearsal.human_review_time_observed === false
  && Object.values(g.panel_criteria.observed).every((v) => v === null));

const browserPath = new URL("../docs/design/issue-713/launch-review/evidence/browser-results.json", import.meta.url);
const browserEvidence = JSON.parse(readFileSync(browserPath, "utf8"));
check("#833 frames cover the shared fixture, phone and desktop, and denied/interrupted states", browserEvidence.fixture_digest === fixture.fixture_digest
  && browserEvidence.frames.every((frame) => existsSync(new URL(frame.file, browserPath)))
  && browserEvidence.frames.some((frame) => frame.viewport.width === 390 && /denied/.test(frame.file))
  && browserEvidence.frames.some((frame) => frame.viewport.width === 1440 && /interrupted/.test(frame.file))
  && browserEvidence.unrun.includes("physical iOS Safari"));

console.log("synthetic core demonstration (no external RPC, no inference, no assistant)");
const realFetch = globalThis.fetch;
let outbound = 0;
globalThis.fetch = async () => { outbound++; throw new Error("external call attempted"); };
try {
  const { fixture_digest, ...body } = fixture;
  check("the report and cross-channel rehearsals use this same frozen specimen", fixture_digest === hashOf(body));
  const demo = launchDemo();
  const { portfolio, loans, trade, dispute, revision } = demo;
  check("Cold storage is breached at HF 0.8000 with a USD 400 deficit while Main wallet stays healthy",
    portfolio.cross_scope_health_factor === "suppressed" && portfolio.breached.length === 1
    && loans[0].alias === "Cold storage" && loans[0].hf === "0.8000" && loans[0].usd_buffer === "-400.00" && loans[1].hf === "1.2500", loans);
  check("the economic chart point retains the three receipt legs and labels venue volume separately",
    trade.ok && trade.evidence.length === 3 && trade.transaction.gave.amount === "200"
    && trade.venue_detail.pool_leg_inputs_total === "399.50" && /venue activity/.test(trade.venue_detail.note));
  check("two conflicting market windows are shown separately with their observation times",
    dispute.rows[0].value === "1.00" && dispute.rows[0].state === "unconfirmed" && dispute.rows[1].value === "0.87"
    && dispute.rows.every((row) => row.at) && dispute.notes.length === 1);
  const solo = { id: "synthetic_owner", plan: "pro", plan_status: "active" };
  const pay = decide("pro", "hosted_specialist_run", { flag: false, hosted_opt_in: false, reservation_ok: false });
  const caps = resolveCapabilities({ account: solo, flags: { pro_reports: true } });
  check("disabled hosted analysis leaves local Pro exports entitled", !pay.allowed
    && ["export_pdf", "export_csv", "export_json"].every((action) => caps.allowed.includes(action)));
  const preview = previewModel(revision, setNotes(defaultLayout(revision.sections), false));
  const json = toJSON(preview), csv = parseCSV(toCSV(preview));
  check("local JSON and CSV retain the revision, excluded position, and scoped risk without prior commentary",
    verifyExport(json).ok && JSON.parse(json).exclusions.length === 1 && !JSON.parse(json).commentary
    && csv.every((row) => row.revision_digest === revision.digest) && csv.some((row) => row.value === "-400" && row.id.includes("Cold storage")));
  const [owner, withdrawn] = demo.monitored.outcomes;
  check("a shared observation still alerts at zero AI budget and the removed book gets no projection",
    owner.ai_run === null && owner.alerts[0]?.kind === "deterministic" && withdrawn.dropped === "not_subscribed_at_projection" && !withdrawn.alerts.length);
  const missing = launchDemo({ missingMarket: true });
  check("without the market receipt the sealed view stays partial, both HF values are unknown and the interruption survives",
    missing.read.status === "partial" && missing.revision.state === "exceptions_only" && missing.revision.digest !== revision.digest
    && missing.loans.every((loan) => loan.hf === null && loan.usd_buffer === null)
    && missing.monitored.outcomes[0].alerts[0]?.kind === "monitoring_interruption");
  check("no fallback to external data was attempted", outbound === 0, outbound);
} finally { globalThis.fetch = realFetch; }

console.log("\nBrowser evidence runs separately. UNRUN: physical devices, four participant studies and owner approval.");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
