// worker/lib/risk/pro-report-sections.js
// ----------------------------------------------------------------------------
// Risk R15 (#783) and R16 (#784): Pro report sections for the treasury
// payment calendar and for performance attribution.
//
// A section is a frozen block of snapshot content plus machine-readable rows.
// It is added to the shared report snapshot that report-record.js hashes and
// stores; there is no second report generator. This module decides access,
// freezes the section, builds export rows, keeps corrections as linked
// revisions and makes export retries idempotent. It never initiates a payment,
// withdrawal, transfer or investment action.
// Contract: docs/data-contracts/risk-pro-report-sections.md.
// ----------------------------------------------------------------------------

import { canonicalJson } from "../report-record.js";
import { TIER_RANK } from "../tiers.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Q } from "./liquidation-journal.js";
import { annexRows, reconcile } from "./fx-treasury.js";
import { csvCell } from "../../../assets/js/pro/export.js";

export const PRO_SECTION_VERSION = "pro-report-section/1";
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const hash = (v) => "sha256:" + hex(sha256(new TextEncoder().encode(canonicalJson(v))));

/**
 * Access to add or export a section. A free preview never grants export.
 * session: { user_id, tenant_id, tier, entitlement_expires_at }
 * report:  { id, tenant_id, owner }
 * A clock, expiry or evidence date that cannot be read never grants access.
 */
export function sectionAccess({ session, report, now, evidence = [], max_evidence_age_hours = 24 }) {
  if (!session?.user_id) return { allowed: false, status: 401, reason: "not_authenticated", preview: false };
  if (report && (!report.tenant_id || report.tenant_id !== session.tenant_id)) return { allowed: false, status: 404, reason: "not_found", preview: false }; // cross-tenant looks missing
  if ((TIER_RANK[session.tier] ?? 0) < TIER_RANK.pro) return { allowed: false, status: 402, reason: "upgrade_required", preview: true };
  const at = Date.parse(now);
  if (!Number.isFinite(at)) return { allowed: false, status: 503, reason: "clock_unavailable", preview: false };
  if (session.entitlement_expires_at != null && !(Date.parse(session.entitlement_expires_at) > at)) return { allowed: false, status: 402, reason: "entitlement_expired", preview: true };
  // Evidence with no readable date, or dated after now, is not fresh.
  const age = (e) => (at - Date.parse(e.as_of)) / 3.6e6;
  const stale = evidence.filter((e) => !(age(e) >= 0 && age(e) <= max_evidence_age_hours)).map((e) => e.id);
  if (stale.length) return { allowed: false, status: 409, reason: "stale_evidence", stale, preview: true };
  return { allowed: true, status: 200, reason: null, preview: false };
}

/** Free preview: what the section would contain, without amounts or export. */
export function freePreview(kind) {
  return {
    kind, locked: true, export: false,
    value: kind === "fx_treasury_annex"
      ? "Bills in several currencies against the cash that arrives in time, with the rate, fee and receipt behind each amount."
      : kind === "treasury_schedule"
      ? "A dated schedule of which bills are covered, by which sources, with time zones, evidence IDs and exclusions."
      : "A reconciled return bridge separating your deposits from investment gain, with LP receivables and missing marks.",
  };
}

/**
 * Freeze a treasury schedule section from an allocator result (cash-allocator.js).
 * ctx: { policy_version, evidence_ids, scenario_label, settlement_tz, cutoffs: {bill_id: {utc, local}}, as_of }
 */
export function treasurySection(alloc, ctx, { revises = null } = {}) {
  // A caller-supplied cutoff must agree with the dated obligation the
  // allocator ran on; a contradicting one is refused, never written (#783).
  for (const b of alloc.bills) {
    const given = ctx.cutoffs?.[b.id]?.utc, own = b.cutoff_at ?? b.due_at;
    if (given && own && Date.parse(given) !== Date.parse(own))
      throw new Error(`cutoff mismatch for ${b.id}: context ${given}, obligation ${own}`);
  }
  const rows = alloc.bills.map((b) => ({
    bill_id: b.id, amount: b.amount, covered: b.covered, shortfall: b.shortfall,
    shortfall_low: b.shortfall_range.low, shortfall_high: b.shortfall_range.high, status: b.status,
    due_at: b.due_at ?? null,
    cutoff_utc: b.cutoff_at ?? b.due_at ?? ctx.cutoffs?.[b.id]?.utc ?? null, cutoff_local: ctx.cutoffs?.[b.id]?.local ?? null, settlement_tz: ctx.settlement_tz,
    sources: b.sources.map((s) => `${s.id}:${s.amount}`).join(";"),
    policy_version: alloc.priority_version, scenario: ctx.scenario_label ?? "baseline",
    // An unresolved beneficiary receipt can never be shown as settled.
    settled_display: b.status === "covered_settled",
  }));
  return freeze("treasury_schedule", {
    as_of: ctx.as_of, currency: alloc.currency, allocator_version: alloc.version, policy_version: ctx.policy_version ?? alloc.priority_version,
    scenario_label: ctx.scenario_label ?? "baseline", is_scenario: (ctx.scenario_label ?? "baseline") !== "baseline",
    evidence_ids: [...(ctx.evidence_ids ?? [])].sort(), exclusions: [...alloc.excluded_sources, ...alloc.excluded_bills],
    rows,
  }, revises);
}

/**
 * Freeze the multi-currency annex (#829) from obligationView() results of fx-treasury.js.
 * ctx: { as_of, obligations: [{ id, ccy, amount, … }], evidence_ids }
 * One row per obligation and rate view, each in its own currency; nothing is
 * converted or added up here. Original and restated views stand side by side.
 * Refused: a view without its obligation, two views with one key, and a rate or
 * a cutoff dated after the section.
 */
export function fxTreasurySection(views, ctx, { revises = null } = {}) {
  const at = Date.parse(ctx.as_of);
  if (!Number.isFinite(at)) throw new Error("the annex needs the time it was frozen");
  if (!views?.length) throw new Error("the annex needs at least one obligation");
  const annex = annexRows(views);
  // Per rate view: the same bill at original and at restated rates is two rows, not a repeat.
  for (const view of new Set(views.map((v) => v.rate_view))) {
    const check = reconcile(views.filter((v) => v.rate_view === view), annex.filter((r) => r.rate_view === view));
    if (!check.ok) throw new Error(`the annex does not reconcile: ${check.mismatches.join(", ")}`);
  }
  const rows = annex.map((r, i) => {
    const v = views[i], own = (ctx.obligations ?? []).filter((o) => o.id === v.obligation);
    if (own.length !== 1 || own[0].ccy !== v.ccy) throw new Error(`no single obligation for ${v.obligation} in ${v.ccy}`);
    if (Date.parse(v.known_by) > at || v.rows.some((l) => Date.parse(l.rate_as_of) > at)) throw new Error(`${v.obligation}: a rate or cutoff is dated after the annex`);
    return { ...r, amount: Q.of(own[0].amount).toString(), spendable: v.spendable_by_deadline, known_by: v.known_by, valued: v.valued };
  });
  return freeze("fx_treasury_annex", {
    as_of: ctx.as_of, fx_treasury_version: views[0].version, valuation_basis: views[0].valuation_basis,
    evidence_ids: [...(ctx.evidence_ids ?? [])].sort(), exclusions: [], rows,
    legs: views.flatMap((v) => v.rows.map((l) => ({ obligation: v.obligation, rate_view: v.rate_view, ccy: v.ccy, ...l }))),
  }, revises);
}

/**
 * Freeze a performance attribution section from performance-ledger results.
 * parts: { window, reporting_ccy, benchmark_version, returns, lp?: { owed, collected }, fx_version, rankings_suspended: [], as_of?, evidence_ids? }
 */
const EXTERNAL_FLOW_KINDS = new Set(["contribution", "deposit", "withdrawal", "transfer_in", "transfer_out", "external_flow"]);

export function performanceSection(parts, { revises = null } = {}) {
  const r = parts.returns;
  // Bridge to source cash flows (#784): external flow lines must equal the
  // ledger's own external flows (contributed − opening), and opening +
  // external flows + investment result = closing. The investment result is
  // its own line, added when the caller states none.
  const reasons = [];
  const external = parts.flows.filter((f) => EXTERNAL_FLOW_KINDS.has(f.kind));
  const investment = parts.flows.filter((f) => !EXTERNAL_FLOW_KINDS.has(f.kind));
  const sum = (xs) => xs.reduce((a, f) => a.add(f.amount), Q.of(0));
  let added = null, reconciles = null;
  if (r.closing != null && r.contributed != null) {
    const ledgerExternal = Q.of(r.contributed).sub(parts.opening);
    if (sum(external).cmp(ledgerExternal) !== 0) reasons.push("flows_do_not_reconcile");
    const result = Q.of(r.closing).sub(parts.opening).sub(sum(external));
    if (!investment.length) added = { line: "investment_result", amount: result.toString() };
    else if (sum(investment).cmp(result) !== 0) reasons.push("bridge_does_not_reconcile");
    reconciles = reasons.length === 0;
  }
  const rows = [
    { line: "opening", amount: parts.opening },
    ...parts.flows.map((f) => ({ line: f.kind, amount: f.amount })),
    ...(added ? [added] : []),
    { line: "closing", amount: r.closing ?? null },
    { line: "investor_pnl", amount: r.investor_pnl ?? null, denominator: "money (reporting currency)" },
    { line: "strategy_return_twr", amount: r.strategy_return ?? null, denominator: "time-weighted, per unit invested" },
  ];
  if (parts.lp) rows.push({ line: "lp_outstanding", amount: Q.of(parts.lp.owed).sub(parts.lp.collected).toString(), owed: parts.lp.owed, collected: parts.lp.collected });
  return freeze("performance_attribution", {
    ...(parts.as_of && { as_of: parts.as_of }), ...(parts.evidence_ids && { evidence_ids: [...parts.evidence_ids].sort() }),
    window: parts.window, reporting_ccy: parts.reporting_ccy, benchmark_version: parts.benchmark_version, fx_version: parts.fx_version,
    withheld: [...(r.withheld ?? []), ...reasons], reconciles, rankings_suspended: parts.rankings_suspended ?? [], exclusions: parts.exclusions ?? [],
    disclaimer: "Past results; no return is guaranteed and no investment action is taken.", rows,
  }, revises);
}

function freeze(kind, content, revises) {
  const body = { schema: PRO_SECTION_VERSION, kind, ...content, revises: revises ? { section_hash: revises.section_hash } : null };
  const section = { ...body, section_hash: hash(body) };
  return deepFreeze(JSON.parse(JSON.stringify(section)));
}
function deepFreeze(o) { Object.values(o).forEach((v) => v && typeof v === "object" && deepFreeze(v)); return Object.freeze(o); }

/**
 * A correction never replaces the old section: the new one names the old
 * hash, and both remain. A changed FX rate is a correction like any other.
 */
export function correctSection(old, rebuild) {
  const next = rebuild({ revises: old });
  return { previous: old, current: next, linked: next.revises?.section_hash === old.section_hash };
}

/** Machine-readable rows as CSV text (RFC 4180 quoting). Identical amounts are written as given. */
export function rowsCsv(section) {
  const cols = [...new Set(section.rows.flatMap((r) => Object.keys(r)))];
  // The shared #778 cell rule (assets/js/pro/export.js csvCell): formula-safe
  // text (=, +, -, @, tab, CR prefixed with '), decimals kept numeric, and
  // quoting for comma, quote, CR and LF. One rule for every Pro export.
  return [cols.map(csvCell).join(","), ...section.rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n") + "\n";
}

/**
 * Export with idempotent retries: one export per (section_hash, format).
 * jobs: Map; render: (section, format) => { ok, bytes? , error? }
 */
export function exportSection(jobs, section, format, access, render) {
  if (!access.allowed) return { status: access.status, error: access.reason };
  const key = `${section.section_hash}|${format}`;
  const prev = jobs.get(key);
  if (prev?.state === "done") return { status: 200, job: prev, replayed: true };
  const out = render(section, format);
  const job = { key, format, attempts: (prev?.attempts ?? 0) + 1, state: out.ok ? "done" : "failed", error: out.ok ? null : out.error, digest: out.ok ? hash(out.bytes) : null };
  jobs.set(key, job);
  return { status: out.ok ? 200 : 503, job, replayed: false };
}

/** Add a frozen section to an existing report snapshot (copy, not mutation). */
export function addToSnapshot(snapshot, section) {
  const sections = [...(snapshot.sections ?? []).filter((s) => s.section_hash !== section.section_hash), section];
  return { ...snapshot, sections };
}
