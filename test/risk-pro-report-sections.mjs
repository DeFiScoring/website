// Risk R15/R16 (#783, #784): Pro report sections for the treasury schedule and performance attribution.
import { allocate, localInstant } from "../worker/lib/risk/cash-allocator.js";
import { returns, pathFromReturns, rollForward } from "../worker/lib/risk/performance-ledger.js";
import "./lib/net-guard.mjs";
import { reportSectionRouteChecks } from "./lib/report-section-route-checks.mjs";
import { sectionAccess, freePreview, treasurySection, performanceSection, correctSection, rowsCsv, exportSection, addToSnapshot } from "../worker/lib/risk/pro-report-sections.js";
import { buildReportRecord, verifyStored } from "../worker/lib/report-record.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const now = "2026-12-10T12:00:00Z";
const pro = { user_id: "u_test_1", tenant_id: "t_test_1", tier: "pro", entitlement_expires_at: "2027-01-01T00:00:00Z" };
const report = { id: "rpt_test_1", tenant_id: "t_test_1" };
const ev = [{ id: "ev_test_1", as_of: "2026-12-10T06:00:00Z" }];
{
  check("an entitled Pro user may add and export", sectionAccess({ session: pro, report, now, evidence: ev }).allowed);
  const free = sectionAccess({ session: { ...pro, tier: "free" }, report, now, evidence: ev });
  check("free: preview only, no export (402 upgrade_required)", !free.allowed && free.preview && free.reason === "upgrade_required");
  check("free preview states the value and grants no export", freePreview("treasury_schedule").export === false && freePreview("treasury_schedule").locked);
  check("missing permission (no session) → 401", sectionAccess({ session: null, report, now }).status === 401);
  check("expired entitlement → 402 entitlement_expired", sectionAccess({ session: { ...pro, entitlement_expires_at: "2026-12-01T00:00:00Z" }, report, now, evidence: ev }).reason === "entitlement_expired");
  check("cross-tenant report → 404, the same as missing", sectionAccess({ session: pro, report: { id: "x", tenant_id: "t_other" }, now }).status === 404);
  const no = (o, reason) => { const r = sectionAccess({ session: pro, report, now, evidence: ev, ...o }); return !r.allowed && r.reason === reason; };
  check("an expiry date that cannot be read counts as expired", no({ session: { ...pro, entitlement_expires_at: "never" } }, "entitlement_expired") && no({ session: { ...pro, entitlement_expires_at: "" } }, "entitlement_expired"));
  check("evidence with no date, an unreadable date or a date after now is stale", [{ id: "e" }, { id: "e", as_of: "x" }, { id: "e", as_of: "2027-01-01T00:00:00Z" }].every((e) => no({ evidence: [e] }, "stale_evidence")));
  check("no readable clock: no access, whatever the expiry date", no({ now: "x" }, "clock_unavailable") && no({ now: undefined, evidence: [] }, "clock_unavailable"));
  check("a report with no tenant on record reads as missing", no({ report: { id: "r" }, session: { ...pro, tenant_id: undefined } }, "not_found"));
  const st = sectionAccess({ session: pro, report, now, evidence: [{ id: "ev_old", as_of: "2026-12-08T00:00:00Z" }] });
  check("stale evidence blocks with its id", st.status === 409 && st.stale[0] === "ev_old");
}
// Treasury schedule from the #766 case.
const D = (d, h = 0) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
const input = {
  currency: "USD", settlement_tz: "America/New_York",
  sources: [
    { id: "cash_payroll", kind: "cash", amount: "50000", uses: ["payroll"] },
    { id: "cash_free", kind: "cash", amount: "60000" },
    { id: "rcpt_day4", kind: "receipt", amount: "30000", bank_credit_at: D(4) },
    { id: "rcpt_day4_moved", kind: "receipt", amount: "30000", bank_credit_at: D(2, 12), scenario: "receipt_moved_earlier" },
  ],
  bills: [
    { id: "payroll", category: "payroll", amount: "80000", due_at: localInstant("2026-12-01", "17:00", "America/New_York") },
    { id: "debt", category: "debt", amount: "60000", due_at: localInstant("2026-12-03", "17:00", "America/New_York") },
  ],
};
const cutoffs = { payroll: { utc: input.bills[0].due_at, local: "2026-12-01 17:00 America/New_York" }, debt: { utc: input.bills[1].due_at, local: "2026-12-03 17:00 America/New_York" } };
{
  const base = treasurySection(allocate(input, { priority: { version: "prio_test_1", order: [] } }), { as_of: now, policy_version: "prio_test_1", evidence_ids: ["ev_test_2", "ev_test_1"], settlement_tz: "America/New_York", cutoffs });
  const row = (s, id) => s.rows.find((r) => r.bill_id === id);
  check("schedule: payroll covered, debt short 30k", row(base, "payroll").shortfall === "0" && row(base, "debt").shortfall === "30000");
  check("rows carry UTC and local cutoff, policy version, evidence IDs, scenario label and exclusions",
    row(base, "debt").cutoff_utc === "2026-12-03T22:00:00.000Z" && row(base, "debt").cutoff_local.includes("America/New_York") && base.policy_version === "prio_test_1"
    && base.evidence_ids.join() === "ev_test_1,ev_test_2" && row(base, "debt").scenario === "baseline" && base.exclusions.some((x) => x.reason === "scenario_inactive"), base);
  const scen = treasurySection(allocate(input, { scenarios: ["receipt_moved_earlier"] }), { as_of: now, evidence_ids: ["ev_test_1"], settlement_tz: "America/New_York", cutoffs, scenario_label: "receipt_moved_earlier" });
  check("moving the day-4 receipt changes only the scenario section", row(scen, "debt").shortfall === "0" && scen.is_scenario && row(base, "debt").shortfall === "30000");
  const again = treasurySection(allocate(input, { priority: { version: "prio_test_1", order: [] } }), { as_of: now, policy_version: "prio_test_1", evidence_ids: ["ev_test_1", "ev_test_2"], settlement_tz: "America/New_York", cutoffs });
  check("identical inputs give an identical section hash (deterministic)", again.section_hash === base.section_hash);
  check("a covered_conditional or unresolved row never displays as settled", base.rows.every((r) => r.settled_display === (r.status === "covered_settled")));
  const csv = rowsCsv(base);
  check("CSV rows: header plus one row per bill, amounts as given", csv.split("\n").length === 4 && csv.includes("80000") && csv.includes("30000"), csv);
  check("the section is immutable", Object.isFrozen(base) && Object.isFrozen(base.rows[0]));

  const snap = addToSnapshot({ schema_version: "portfolio-exposure/1", sections: [] }, base);
  const rec = buildReportRecord({ type: "portfolio_exposure", subject: { type: "portfolio", id: "pf_test_1" }, snapshot: snap,
    inputs: { snapshot_ids: ["snap_test_1"], model_versions: ["m1"], registry_version: "r1" }, requested_by: "u_test_1", created_at: now },
    { random: () => new Uint8Array(16).fill(7) });
  check("the section joins the shared report record (no second generator) and verifies", rec.ok && verifyStored(rec.record).matches && rec.record.snapshot.sections[0].section_hash === base.section_hash);

  const corrected = correctSection(base, ({ revises }) => treasurySection(allocate({ ...input, sources: input.sources.map((s) => s.id === "cash_free" ? { ...s, amount: "65000" } : s) }), { as_of: now, policy_version: "prio_test_1", evidence_ids: ["ev_test_3"], settlement_tz: "America/New_York", cutoffs }, { revises }));
  check("corrected data creates a linked revision; the old section is kept unchanged", corrected.linked && corrected.previous.section_hash === base.section_hash && row(corrected.current, "debt").shortfall === "25000" && row(base, "debt").shortfall === "30000");

  const jobs = new Map();
  let calls = 0;
  const flaky = (s, f) => (++calls === 1 ? { ok: false, error: "renderer_unavailable" } : { ok: true, bytes: rowsCsv(s) });
  const access = sectionAccess({ session: pro, report, now, evidence: ev });
  const e1 = exportSection(jobs, base, "csv", access, flaky);
  const e2 = exportSection(jobs, base, "csv", access, flaky);
  const e3 = exportSection(jobs, base, "csv", access, flaky);
  check("export retry: failure, then success, then replay without re-rendering", e1.status === 503 && e2.status === 200 && e2.job.attempts === 2 && e3.replayed && calls === 2);
  const denied = exportSection(new Map(), base, "pdf", sectionAccess({ session: { ...pro, tier: "free" }, report, now, evidence: ev }), () => ({ ok: true, bytes: "x" }));
  check("a free role cannot obtain the paid export", denied.status === 402 && denied.error === "upgrade_required");
}
// Performance section from the #767 case.
{
  const r = returns(pathFromReturns("100", [{ r: "0.2" }, { flow: "900" }, { r: "-0.1" }]));
  const s = performanceSection({ window: { from: "2026-11-01", to: "2026-11-30" }, reporting_ccy: "USD", benchmark_version: "bm_test_1", fx_version: "fx_test_1",
    opening: "100", flows: [{ kind: "investment_gain", amount: "20" }, { kind: "deposit", amount: "900" }, { kind: "investment_loss", amount: "-102" }], returns: r, lp: { owed: "107", collected: "60" } });
  const line = (n) => s.rows.find((x) => x.line === n);
  check("performance: closing 918, investor −82, strategy 2/25 (+8%) with distinct denominators",
    line("closing").amount === "918" && line("investor_pnl").amount === "-82" && line("strategy_return_twr").amount === "2/25" && line("investor_pnl").denominator !== line("strategy_return_twr").denominator);
  check("waterfall reconciles: 100 + 20 + 900 − 102 = 918", 100 + 20 + 900 - 102 === Number(line("closing").amount));
  check("closed LP: 107 owed, 60 collected → 47 outstanding", line("lp_outstanding").amount === "47");
  check("no implied return guarantee", /no return is guaranteed/.test(s.disclaimer));
  const missing = returns({ opening: "100", periods: [{ end_value: null }] });
  const sm = performanceSection({ window: {}, reporting_ccy: "USD", benchmark_version: "b", fx_version: "f", opening: "100", flows: [], returns: missing, rankings_suspended: ["portfolio_rank"] });
  check("a partial-price case shows the missing mark and suspends the affected ranking", sm.withheld.includes("missing_flow_mark") && sm.rankings_suspended.includes("portfolio_rank"));
  const rf = (fx, revises) => performanceSection({ window: {}, reporting_ccy: "USD", benchmark_version: "b", fx_version: fx, opening: "100", flows: [], returns: r }, { revises });
  const old = rf("fx_test_1");
  const c = correctSection(old, ({ revises }) => rf("fx_test_2", revises));
  check("a revised FX rate never silently replaces an old report: linked revision, old kept", c.linked && c.previous.fx_version === "fx_test_1" && c.current.fx_version === "fx_test_2");
  const blocked = rollForward({ boundary_version: "b1", opening: "1000", reporting_ccy: "USD", versions: {}, lines: [{ kind: "income", amount: "1", ccy: "EUR" }] });
  check("missing FX/versions block the comparison before any section is built", blocked.comparison.state === "blocked");
}
{
  // #778 shared cell rule (assets/js/pro/export.js csvCell) for section rows too.
  const csv = rowsCsv({ rows: [{ label: '=HYPERLINK("http://x")', amount: "-82" }, { label: "@SUM(A1)", amount: "918" }, { label: "+1", amount: "0" }, { label: "a\rb", amount: "1" }] });
  const lines = csv.split("\n");
  check("section CSV is formula-safe: =, @ and + text cells are prefixed with '", lines[1].startsWith(`"'=HYPERLINK`) && lines[2].startsWith("'@SUM") && lines[3].startsWith("'+1"), csv);
  check("section CSV keeps negative decimals numeric (-82 is not prefixed)", lines[1].endsWith(",-82"), csv);
  check("section CSV quotes a bare carriage return", csv.includes('"a\rb"'), csv);
}
await reportSectionRouteChecks(check);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
