// Self-serve Pro renewal economics (S35, extends #831). Synthetic inputs only:
// test/fixtures/pro-renewal/synthetic.json. No price is set and nothing is billed.
import fs from "node:fs";
import {
  METERS, DEDUCTIONS, NANOS, materialMeters, monthCost, unitEconomics,
  renewalTransitions, renewalGate, RENEWAL_GATE, lifetimeContribution, fmt,
} from "../scripts/validation/pro-renewal-economics.mjs";
import { RECURRING, economics } from "../scripts/validation/pilot-economics.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const FX = JSON.parse(fs.readFileSync(new URL("./fixtures/pro-renewal/synthetic.json", import.meta.url), "utf8"));
const { personal, advisor_issuing: advisor, empty_month: empty } = FX.usage;
const DED = FX.placeholder_deductions;

/* ---------- categories ---------- */
check("every meter maps to exactly one #831 recurring category", Object.values(METERS).every((m) => RECURRING.includes(m.category)));
check("payment processing is a revenue deduction, not a cost category", DEDUCTIONS.every((d) => !(d in METERS)) && !RECURRING.includes("payment"));
check("the #831 pilot calculator is unchanged and still blocks margin on a missing analyst cost",
  economics({ scenarios: { c: { source: 1, compute: 1, storage: 1, delivery: 1, render: 1, support: 1, analyst: null } }, workspaces: [{ id: "w", completed_reviews: 1 }], rules: Object.fromEntries(RECURRING.map((c) => [c, "equal"])), revenue: { w: 10 } }).c.margin_claim_allowed === false);

/* ---------- marginal cost by path ---------- */
const cost = monthCost(personal, FX.scenarios.central);
check("categories reconcile to the line total", Object.values(cost.by_category).reduce((a, b) => a + b, 0) === cost.total && cost.total === Object.values(cost.lines).reduce((a, b) => a + b, 0));
check("personal path: no render, signing, issued storage, delivery, sync or analyst cost is material",
  ["issue_render_job", "issue_signing", "issued_copy_storage", "recipient_delivery", "draft_sync_write", "analyst_minute"].every((k) => !materialMeters(personal).includes(k) && cost.lines[k] === 0));
const U = unitEconomics({ usage: personal, scenarios: FX.scenarios, deductions: DED });
const A = unitEconomics({ usage: advisor, scenarios: FX.scenarios, deductions: DED });
check("a local report costs only its capability checks: 1,200 requests × 500 nanos ÷ 450 reports = 1,333 nanos (central)", U.central.cost_per_local_report === 1333, U.central.cost_per_local_report);
check("an issued copy costs render + signing: (5,000,000 + 1,000,000) nanos each (central)", A.central.cost_per_issued_copy === 6_000_000, A.central.cost_per_issued_copy);
check("issuing raises the variable cost per subscriber-month above the personal path in every scenario",
  ["low", "central", "high"].every((s) => A[s].variable_cost_per_paid_subscriber_month > U[s].variable_cost_per_paid_subscriber_month));
check("low ≤ central ≤ high for cost per paid subscriber-month", U.low.cost_per_paid_subscriber_month <= U.central.cost_per_paid_subscriber_month && U.central.cost_per_paid_subscriber_month <= U.high.cost_per_paid_subscriber_month);
check("AI commentary is pass-through and never part of report cost", unitEconomics({ usage: { ...personal, ai_accepted_nanos: 9e9 }, scenarios: FX.scenarios, deductions: DED }).central.total === U.central.total);

/* ---------- prices: none chosen ---------- */
check("no price: contribution is null, break-even is reported, margin claims blocked with price_not_set",
  U.central.contribution_per_paid_subscriber_month === null && U.central.break_even_price_with_fixed > 0 && !U.central.margin_claim_allowed && U.central.blocked_by.includes("price_not_set"));
check("break-even covers deductions: at that price, net of fees, cost is met",
  (() => { const p = U.central.break_even_price_with_fixed; const net = p - Math.round(p * DED.payment_percent_bp / 10000) - DED.payment_fixed; return net >= U.central.cost_per_paid_subscriber_month && net - U.central.cost_per_paid_subscriber_month < 2; })());
check("unknown payment deductions block break-even and margin", (() => { const x = unitEconomics({ usage: personal, scenarios: FX.scenarios, deductions: {} }).central; return x.break_even_price_with_fixed === null && x.blocked_by.includes("payment_deductions"); })());
const grid = FX.test_price_grid_nanos.map((p) => unitEconomics({ usage: personal, scenarios: FX.scenarios, price_nanos: p, deductions: DED }).central.contribution_per_paid_subscriber_month);
check("contribution rises with the test price grid and is an integer", grid.every(Number.isSafeInteger) && grid[0] < grid[1] && grid[1] < grid[2], grid);

/* ---------- missing and empty ---------- */
const noSupport = unitEconomics({ usage: personal, scenarios: { central: { ...FX.scenarios.central, support_contact: null } }, price_nanos: FX.test_price_grid_nanos[1], deductions: DED }).central;
check("a missing material cost (support) blocks every total, contribution and margin claim", noSupport.total === null && noSupport.contribution_per_paid_subscriber_month === null && noSupport.cost_per_paid_subscriber_month === null && noSupport.blocked_by.includes("support_contact"));
const noRender = unitEconomics({ usage: personal, scenarios: { central: { ...FX.scenarios.central, issue_render_job: null } }, price_nanos: FX.test_price_grid_nanos[1], deductions: DED }).central;
check("a missing cost that is not material for this usage (render on the personal path) does not block", noRender.total === U.central.total && noRender.margin_claim_allowed);
check("the same missing render cost blocks the issuing path", unitEconomics({ usage: advisor, scenarios: { central: { ...FX.scenarios.central, issue_render_job: null } }, deductions: DED }).central.total === null);
const E = unitEconomics({ usage: empty, scenarios: FX.scenarios, price_nanos: FX.test_price_grid_nanos[1], deductions: DED }).central;
check("zero paid subscriber-months: unit cost undefined (null, never 0) and margin blocked", E.cost_per_paid_subscriber_month === null && E.cost_per_local_report === null && !E.margin_claim_allowed && E.blocked_by.includes("no_paid_subscriber_months"));
check("a fractional rate is refused rather than rounded silently", (() => { try { monthCost(personal, { ...FX.scenarios.central, capability_request: 0.3 }); return false; } catch (e) { return /integer/.test(e.message); } })());

/* ---------- renewal ---------- */
// Deterministic synthetic cohort: 60 subscribers over 4 monthly periods.
const PERIODS = ["2026-08", "2026-09", "2026-10", "2026-11"];
const STATES = ["paid", "paid", "paid", "paid", "paid", "paid", "cancelled", "paid", "pending", "unknown"];
const cohort = Array.from({ length: 60 }, (_, i) => {
  let stopped = false;
  return { id: `s${i}`, periods: PERIODS.map((period, k) => {
    if (k === 0) return { period, status: "paid", paid_at: `${period}-01` };
    if (stopped) return { period, status: "cancelled" };
    const st = STATES[(i * 7 + k * 3) % STATES.length];
    if (st === "cancelled") stopped = true;
    return { period, status: st, ...(st === "paid" ? { paid_at: `${period}-0${1 + (i % 8)}` } : {}) };
  }) };
});
const T = renewalTransitions(cohort);
check("transitions: counts reconcile to the total and the rate uses resolved transitions only",
  Object.values(T.counts).reduce((a, b) => a + b, 0) === T.transitions && T.renewal_rate === T.counts.renewed_paid / T.resolved, T.counts);
check("bounds bracket the measured rate", T.renewal_rate_bounds[0] <= T.renewal_rate && T.renewal_rate <= T.renewal_rate_bounds[1], T.renewal_rate_bounds);
check("a paid period without a payment date is unknown, not renewed", (() => { const x = renewalTransitions([{ id: "u", periods: [{ period: "a", status: "paid", paid_at: "a" }, { period: "b", status: "paid" }] }]); return x.counts.unknown === 1 && x.counts.renewed_paid === 0 && x.undated_paid.length === 1; })());
check("pending and unknown are never imputed as renewed or cancelled", (() => { const x = renewalTransitions([{ id: "p", periods: [{ period: "a", status: "paid", paid_at: "a" }, { period: "b", status: "pending" }] }]); return x.renewal_rate === null && x.counts.pending === 1; })());
check("refunded counts against renewal and is reported on its own", (() => { const x = renewalTransitions([{ id: "r", periods: [{ period: "a", status: "paid", paid_at: "a" }, { period: "b", status: "refunded" }] }]); return x.renewal_rate === 0 && x.counts.refunded === 1; })());
const G = renewalGate(cohort);
check(`gate on the synthetic cohort: ${G.result} (unresolved share ${G.unresolved_share?.toFixed(3)})`, G.result === "insufficient_evidence" ? G.reasons.length > 0 && G.expected_paid_months === null : G.expected_paid_months > 1, G);
check("an empty cohort is insufficient evidence with no rate", (() => { const g = renewalGate([]); return g.result === "insufficient_evidence" && g.renewal_rate === null && g.expected_paid_months === null; })());
const clean = Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, periods: PERIODS.map((period, k) => ({ period, status: k === 3 && i % 4 === 0 ? "cancelled" : "paid", paid_at: `${period}-02` })) }));
const CG = renewalGate(clean);
check("a fully resolved cohort is measured: 120 transitions, 110 renewed", CG.result === "measured" && CG.resolved === 120 && CG.counts.renewed_paid === 110 && Math.abs(CG.expected_paid_months - 12) < 1e-9, CG);
check("gate thresholds are marked as proposals, not decisions", RENEWAL_GATE.proposed === true);
const LT = lifetimeContribution(unitEconomics({ usage: personal, scenarios: FX.scenarios, price_nanos: FX.test_price_grid_nanos[1], deductions: DED }), CG);
check("lifetime contribution only when both contribution and a measured renewal exist", Number.isSafeInteger(LT.central) && lifetimeContribution(U, CG).central === null && lifetimeContribution(unitEconomics({ usage: personal, scenarios: FX.scenarios, price_nanos: 1, deductions: DED }), G).central === (G.expected_paid_months == null ? null : LT.central));
check("formatting keeps unknown as 'unknown'", fmt(null) === "unknown" && fmt(NANOS) === "1.0000");

const passed = results.filter((r) => r.ok).length;
console.log(`\npro-renewal-economics: ${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
