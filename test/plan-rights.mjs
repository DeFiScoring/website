// #856 plan rights vs legacy allowances vs metered AI vs Pro reports. Fixtures only.
import * as P from "../worker/lib/plan-rights.js";
import { TIERS } from "../worker/lib/tiers.js";
import { resolveCapabilities } from "../assets/js/pro/capabilities.js";
import { readFileSync } from "node:fs";
import { Liquid } from "liquidjs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const tiersBefore = JSON.stringify(TIERS);
const on = { flag: true, flags: { pro_reports: true } };

console.log("Pro reports with zero AI balance and no reviewer seat");
for (const a of ["report_save", "report_export_pdf", "report_export_csv", "report_export_json"]) {
  const d = P.decide("pro", a, { ...on, ai_balance_nano: 0n, reviewer_seat: false });
  check(`Pro ${a}: allowed, consumes nothing`, d.allowed && d.consumes === "none" && d.inference_tokens === 0, d);
}
check("Free cannot save a report (upgrade)", P.decide("free", "report_save", on).reason === "upgrade_required", null);
check("flag off: Pro PDF export follows the public table (Plus and above)", !P.decide("pro", "report_export_pdf", {}).allowed && P.decide("plus", "report_export_pdf", {}).allowed, null);
check("flag off: no new CSV/JSON report export appears", !P.decide("plus", "report_export_csv", {}).allowed, null);
check("existing local and anonymous exports stay available on every plan, flag on or off", ["free", "pro", "plus", "organization", "expired"].every((k) => P.decide(k, "local_file_export", {}).allowed && P.decide(k, "anonymous_export", on).allowed), null);
check("expired: saved reports stay exportable, no new report", P.decide("expired", "report_export_json", { ...on, existing_report: true }).allowed && !P.decide("expired", "report_save", on).allowed, null);
check("restricted: no report export", !P.decide("restricted", "report_export_pdf", on).allowed, null);
check("enterprise subscription and organization account kind have identical report rights and tier metadata",
  JSON.stringify(P.decide("enterprise", "report_export_pdf", on)) === JSON.stringify(P.decide("organization", "report_export_pdf", on))
  && JSON.stringify(P.invoiceBoundary("enterprise")) === JSON.stringify(P.invoiceBoundary("organization")), null);
check("unknown subscription tier is not an account kind", P.decide("constructor", "report_save", on).reason === "unknown_account", null);
check("anonymous public exports remain available to a restricted account", P.decide("restricted", "anonymous_export", on).allowed && resolveCapabilities({}).allowed.includes("rwa_local_export"));
const reportActions = { report_save: "local_save", report_export_pdf: "export_pdf", report_export_csv: "export_csv", report_export_json: "export_json" };
for (const kind of P.ACCOUNT_KINDS) {
  const member = { flags: { pro_reports: true }, account: { id: "member", plan: kind === "organization" ? "enterprise" : ["expired", "restricted"].includes(kind) ? "pro" : kind,
    plan_status: kind === "expired" ? "expired" : "active" }, book: { owner_id: "member", kind: "personal", membership: { revoked: kind === "restricted" } } };
  const caps = resolveCapabilities(member);
  check(`${kind}: plan preview and the Worker capability resolver agree on new personal report actions`,
    Object.entries(reportActions).every(([action, capability]) => P.decide(kind, action, on).allowed === caps.allowed.includes(capability)), caps);
}

console.log("hosted run is a separate opt-in; nothing deterministic consumes tokens");
check("hosted run without opt-in is refused", P.decide("plus", "hosted_specialist_run", { ...on, reservation_ok: true }).reason === "separate_opt_in_required", null);
check("hosted run without a budget reservation is refused", P.decide("plus", "hosted_specialist_run", { ...on, hosted_opt_in: true }).reason === "budget_reservation_required", null);
check("hosted run with both is metered separately", P.decide("pro", "hosted_specialist_run", { ...on, hosted_opt_in: true, reservation_ok: true }).consumes === "metered_usage", null);
check("hosted run is not offered before the flag", P.decide("plus", "hosted_specialist_run", { hosted_opt_in: true, reservation_ok: true }).reason === "not_offered_before_flag", null);
for (const a of ["cache_hit", "deterministic_scenario", "alert_evaluation", "mcp_read", "local_file_export"]) {
  const ds = P.ACCOUNT_KINDS.map((k) => P.decide(k, a, on));
  check(`${a}: zero inference tokens for every account`, ds.every((d) => d.consumes === "none" && d.inference_tokens === 0), ds);
}
check("MCP read names possible host fees", /host/.test(P.decide("pro", "mcp_read", on).host_fees), null);
const legacy = P.decide("pro", "legacy_explanation", { legacy_used_today: 3 });
check("legacy explanation uses the existing daily allowance (Pro 20/day), not metered usage", legacy.allowed && legacy.consumes === "legacy_allowance" && legacy.remaining_after === 16, legacy);
const spent = P.decide("pro", "legacy_explanation", { legacy_used_today: 20, ...on, hosted_opt_in: true, reservation_ok: true });
check("an exhausted allowance is refused, never silently rebilled as metered", !spent.allowed && spent.consumes === "legacy_allowance" && /never/.test(Object.keys(spent).join()) , spent);
check("Free has no legacy explanations", P.decide("free", "legacy_explanation", {}).reason === "plan_has_no_explanations", null);
check("an unavailable daily counter cannot spend a legacy explanation or fall through to metered usage",
  P.decide("pro", "legacy_explanation", { ...on, legacy_used_today: null, hosted_opt_in: true, reservation_ok: true }).reason === "daily_allowance_unknown");

console.log("compatibility matrix");
const m = P.compatibilityMatrix();
check("matrix covers 6 account kinds × every action × flag off/on", m.length === (P.NON_INFERENCE.length + 2) * 2 && m.every((r) => Object.keys(r.cells).length === 6), m.length);
check("no matrix cell for a non-inference action consumes anything", m.filter((r) => P.NON_INFERENCE.includes(r.action)).every((r) => Object.values(r.cells).every((c) => c.consumes === "none")), null);
const pricing = readFileSync(new URL("../pricing/index.html", import.meta.url), "utf8");
const pricingTable = pricing.match(/<tbody>[\s\S]*?<\/tbody>/)[0];
const liquid = new Liquid();
for (const preview of [false, true]) {
  const html = await liquid.parseAndRender(pricingTable, { site: { pro_reports: preview } });
  const row = html.match(/<tr><th>(?:Personal reports: create, save, PDF, CSV and JSON export|PDF report export)[\s\S]*?<\/tr>/g) ?? [];
  const offered = new Map([...((row[0] || "").matchAll(/<td data-tier-label="([^"]+)">([✓—])<\/td>/g))]
    .map(([, tier, value]) => [tier.toLowerCase(), value === "✓"]));
  const mismatches = [];
  for (const tier of ["free", "pro", "plus", "enterprise"]) {
    for (const action of ["report_save", "report_export_pdf", "report_export_csv", "report_export_json"]) {
      const published = preview || action === "report_export_pdf" ? offered.get(tier) : false;
      if (P.decide(tier, action, { flags: { pro_reports: preview } }).allowed !== published) mismatches.push(`${tier}.${action}`);
    }
  }
  check(`rendered pricing ${preview ? "preview" : "legacy"} row agrees with plan rights for all four tiers and formats`,
    row.length === 1 && offered.size === 4 && mismatches.length === 0, mismatches);
}

console.log("capacity: linked vs watched, renewal, cancellation, ten-to-three downgrade");
const linked = Array.from({ length: 10 }, (_, i) => `w${i}`);
const watched = Array.from({ length: 60 }, (_, i) => `x${i}`);
const scheduled = [{ id: "s1", wallet: "w0", state: "active" }, { id: "s2", wallet: "w7", state: "active" }, { id: "s3", wallet: "x55", state: "active" }];
check("renewal on Plus keeps all ten linked", P.capacityChange({ linked, watched, scheduled }, "plus").linked.active.length === 10, null);
const noSel = P.capacityChange({ linked, watched, scheduled }, "pro");
check("downgrade 10 → 3 without a selection is refused", noSel.code === "selection_required" && noSel.keep === 3, noSel);
check("a selection of the wrong size is refused", P.capacityChange({ linked, watched, scheduled }, "pro", { selection: ["w0", "w1"] }).code === "invalid_selection", null);
const dg = P.capacityChange({ linked, watched, scheduled }, "pro", { selection: ["w0", "w3", "w5"] });
check("with a selection, three stay active and seven keep their history inactive", dg.ok && dg.linked.active.join() === "w0,w3,w5" && dg.linked.inactive_history_kept.length === 7 && dg.deleted.length === 0, dg.linked);
check("watched capacity is separate (Pro 50): ten watched pause, history kept", dg.watched.active.length === 50 && dg.watched.paused_history_kept.length === 10, null);
check("scheduled work for excess wallets pauses; retained work continues", dg.scheduled.find((s) => s.id === "s1").state === "active" && dg.scheduled.find((s) => s.id === "s2").state === "paused_over_capacity" && dg.scheduled.find((s) => s.id === "s3").state === "paused_over_capacity", dg.scheduled);
const overlap = P.capacityChange({ linked, watched: ["w7", ...watched], scheduled: [
  { wallet: "w7", scope: "linked", state: "active" }, { wallet: "w7", scope: "watched", state: "active" },
  { wallet: "w7", state: "active" }, { wallet: "w7", scope: "linked", state: "canceled" },
] }, "pro", { selection: ["w0", "w3", "w5"] });
check("overlapping watch access cannot keep an excess linked schedule running or rewrite a canceled one",
  overlap.scheduled.map((entry) => entry.state).join() === "paused_over_capacity,active,paused_over_capacity,canceled", overlap.scheduled);
const cancel = P.capacityChange({ linked: ["w0", "w1"], watched: [], scheduled: [] }, "expired", { selection: ["w1"] });
check("cancellation (expired) keeps one linked active, the other's history kept", cancel.ok && cancel.linked.active.join() === "w1" && cancel.linked.inactive_history_kept.join() === "w0", cancel);

console.log("invoice boundary; no price or entitlement change");
const inv = P.invoiceBoundary("pro", { flag: true });
check("invoice: subscription line from tiers.js, metered AI not billed, checkout unresolved", inv.subscription.list_price_usd_month === 15 && inv.metered_ai.billed === false && inv.checkout_dependency === "unresolved", inv);
check("TIERS (prices and limits) are unchanged after every call", JSON.stringify(TIERS) === tiersBefore, null);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
