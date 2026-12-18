// Synthetic specimens for R15/R16 sections in the shared Pro report export
// (#783, #784). Used by test/pro-risk-exports.mjs and by
// scripts/build-pro-risk-samples.mjs, which writes the export fixtures under
// test/fixtures/pro-reports/risk-sections/. Simulated data only: no wallet,
// customer, payment or market data.
import { allocate, localInstant } from "../../worker/lib/risk/cash-allocator.js";
import { returns, pathFromReturns } from "../../worker/lib/risk/performance-ledger.js";
import { treasurySection, performanceSection, correctSection } from "../../worker/lib/risk/pro-report-sections.js";
import { buildRevision } from "../../assets/js/pro/revision.js";
import { previewModel, defaultLayout } from "../../assets/js/pro/composer.js";
import { toJSON, toCSV, toPrintHTML } from "../../assets/js/pro/export.js";
import { treasuryAttachment, performanceAttachment } from "../../assets/js/pro/risk-sections.js";
import { attachmentDraft } from "../../assets/js/pro/attachments.js";

export const BOOK = "book_sample_north";
export const CUTOFF = "2026-12-10T13:00:00Z";
export const SECTION_AS_OF = "2026-12-10T12:00:00Z";
const TZ = "America/New_York";
const D = (d, h = 0) => new Date(Date.UTC(2026, 11, d, h)).toISOString();

/* ---------- R15: the #766 payroll / debt case ---------- */
export const TREASURY_INPUT = {
  currency: "USD", settlement_tz: TZ,
  sources: [
    { id: "cash_payroll", kind: "cash", amount: "50000", uses: ["payroll"] },
    { id: "cash_free", kind: "cash", amount: "60000" },
    { id: "rcpt_day4", kind: "receipt", amount: "30000", bank_credit_at: D(4) },
    { id: "rcpt_day4_moved", kind: "receipt", amount: "30000", bank_credit_at: D(2, 12), scenario: "receipt_moved_earlier" },
  ],
  bills: [
    { id: "payroll", category: "payroll", amount: "80000", due_at: localInstant("2026-12-01", "17:00", TZ) },
    { id: "debt", category: "debt", amount: "60000", due_at: localInstant("2026-12-03", "17:00", TZ) },
  ],
};
const CUTOFFS = {
  payroll: { utc: TREASURY_INPUT.bills[0].due_at, local: `2026-12-01 17:00 ${TZ}` },
  debt: { utc: TREASURY_INPUT.bills[1].due_at, local: `2026-12-03 17:00 ${TZ}` },
};
const PRIO = { version: "prio_sample_1", order: [] };
const tctx = (extra = {}) => ({ as_of: SECTION_AS_OF, policy_version: "prio_sample_1", evidence_ids: ["ev_sample_bank_1", "ev_sample_ledger_1"], settlement_tz: TZ, cutoffs: CUTOFFS, ...extra });

export function treasuryBaseline() { return treasurySection(allocate(TREASURY_INPUT, { priority: PRIO }), tctx()); }
export function treasuryScenario() {
  return treasurySection(allocate(TREASURY_INPUT, { scenarios: ["receipt_moved_earlier"], priority: PRIO }), tctx({ scenario_label: "receipt_moved_earlier" }));
}
/** Unknown facility capacity: the shortfall is a range, 0 to 80,000. */
export function treasuryUnknownCapacity() {
  const H = (h) => new Date(Date.parse("2026-12-11T00:00:00Z") + h * 3600e3).toISOString();
  const input = {
    currency: "USD", settlement_tz: "UTC",
    sources: [
      { id: "cash_ops", kind: "cash", amount: "20000" },
      { id: "claim_A", kind: "claim", reviewed: true, amount: "50000", available_at: H(12) },
      { id: "claim_B", kind: "claim", reviewed: true, amount: "50000", available_at: H(18) },
      { id: "facility", kind: "facility", limit: null, secured_by: ["claim_A", "claim_B"], available_at: H(0) },
    ],
    bills: [{ id: "bill_ops", category: "ops", amount: "100000", due_at: H(24) }],
  };
  return treasurySection(allocate(input, { priority: PRIO }), {
    as_of: SECTION_AS_OF, policy_version: "prio_sample_1", evidence_ids: ["ev_sample_facility_1"], settlement_tz: "UTC",
    cutoffs: { bill_ops: { utc: H(24), local: "2026-12-12 00:00 UTC" } },
  });
}
export function treasuryCorrection() {
  const base = treasuryBaseline();
  return correctSection(base, ({ revises }) => treasurySection(
    allocate({ ...TREASURY_INPUT, sources: TREASURY_INPUT.sources.map((s) => (s.id === "cash_free" ? { ...s, amount: "65000" } : s)) }, { priority: PRIO }),
    tctx({ evidence_ids: ["ev_sample_bank_2"] }), { revises }));
}

/* ---------- R16: the #767 bridge and closed LP ---------- */
const PERF_BASE = { window: { from: "2026-11-01", to: "2026-11-30" }, reporting_ccy: "USD", benchmark_version: "bm_sample_1", fx_version: "fx_sample_1" };
export const PERF_AS_OF = "2026-12-01T00:00:00Z";
export function performanceComplete(over = {}, opts = {}) {
  const r = returns(pathFromReturns("100", [{ r: "0.2" }, { flow: "900" }, { r: "-0.1" }]));
  return performanceSection({
    ...PERF_BASE, opening: "100", returns: r, lp: { owed: "107", collected: "60" },
    flows: [{ kind: "investment_gain", amount: "20" }, { kind: "deposit", amount: "900" }, { kind: "investment_loss", amount: "-102" }], ...over,
  }, opts);
}
/** A missing mark: closing and both returns withheld, the portfolio ranking suspended. */
export function performancePartial() {
  return performanceSection({
    ...PERF_BASE, opening: "100", flows: [], returns: returns({ opening: "100", periods: [{ end_value: null }] }),
    rankings_suspended: ["portfolio_rank"], exclusions: [{ id: "pos_sample_unpriced", reason: "no_price" }],
  });
}
export function performanceFxCorrection() {
  const old = performanceComplete();
  return correctSection(old, ({ revises }) => performanceComplete({ fx_version: "fx_sample_2" }, { revises }));
}

/* ---------- reports ---------- */
export const SECTIONS = ["summary", "exposure", "coverage", "methodology", "appendix"];

export function renderReport(attachments, { sections = SECTIONS, paper = "A4", title = "Treasury and performance review" } = {}) {
  const r = buildRevision(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments }));
  if (!r.ok) return { r };
  const layout = defaultLayout(sections);
  layout.settings = { ...layout.settings, title, period: "2026-11", paper };
  const model = previewModel(r.revision, layout, { audience: "owner" });
  return { r, model, json: toJSON(model), csv: toCSV(model), html: toPrintHTML(model) };
}

const att = (res) => { if (!res.ok) throw new Error(`specimen attachment refused: ${res.reason}`); return res.attachment; };
export const T = (s) => att(treasuryAttachment(s, { book_id: BOOK, report_currency: "USD" }));
export const P = (s) => att(performanceAttachment(s, { book_id: BOOK, report_currency: "USD", as_of: PERF_AS_OF }));

/** Named specimens written as export fixtures. Each: { sections: frozen sections, attachments }. */
export function specimens() {
  const tb = treasuryBaseline(), ts = treasuryScenario(), tu = treasuryUnknownCapacity(), tc = treasuryCorrection();
  const pc = performanceComplete(), pp = performancePartial(), pf = performanceFxCorrection();
  return {
    "treasury-baseline": [tb],
    "treasury-scenario": [ts],
    "treasury-unknown-capacity": [tu],
    "treasury-corrected": [tc.current],
    "performance-complete": [pc],
    "performance-partial": [pp],
    "performance-fx-corrected": [pf.current],
    "combined-review": [tb, pc],
  };
}
