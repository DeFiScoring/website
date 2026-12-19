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
import { csvCell } from "../../../assets/js/pro/export.js";

export const PRO_SECTION_VERSION = "pro-report-section/1";
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const hash = (v) => "sha256:" + hex(sha256(new TextEncoder().encode(canonicalJson(v))));

/**
 * Access to add or export a section. A free preview never grants export.
 * session: { user_id, tenant_id, tier, entitlement_expires_at }
 * report:  { id, tenant_id, owner }
 */
export function sectionAccess({ session, report, now, evidence = [], max_evidence_age_hours = 24 }) {
  if (!session?.user_id) return { allowed: false, status: 401, reason: "not_authenticated", preview: false };
  if (report && report.tenant_id !== session.tenant_id) return { allowed: false, status: 404, reason: "not_found", preview: false }; // cross-tenant looks missing
  if ((TIER_RANK[session.tier] ?? 0) < TIER_RANK.pro) return { allowed: false, status: 402, reason: "upgrade_required", preview: true };
  if (session.entitlement_expires_at && Date.parse(session.entitlement_expires_at) <= Date.parse(now)) return { allowed: false, status: 402, reason: "entitlement_expired", preview: true };
  const stale = evidence.filter((e) => (Date.parse(now) - Date.parse(e.as_of)) / 3.6e6 > max_evidence_age_hours).map((e) => e.id);
  if (stale.length) return { allowed: false, status: 409, reason: "stale_evidence", stale, preview: true };
  return { allowed: true, status: 200, reason: null, preview: false };
}

/** Free preview: what the section would contain, without amounts or export. */
export function freePreview(kind) {
  return {
    kind, locked: true, export: false,
    value: kind === "treasury_schedule"
      ? "A dated schedule of which bills are covered, by which sources, with time zones, evidence IDs and exclusions."
      : "A reconciled return bridge separating your deposits from investment gain, with LP receivables and missing marks.",
  };
}

/**
 * Freeze a treasury schedule section from an allocator result (cash-allocator.js).
 * ctx: { policy_version, evidence_ids, scenario_label, settlement_tz, cutoffs: {bill_id: {utc, local}}, as_of }
 */
export function treasurySection(alloc, ctx, { revises = null } = {}) {
  const rows = alloc.bills.map((b) => ({
    bill_id: b.id, amount: b.amount, covered: b.covered, shortfall: b.shortfall,
    shortfall_low: b.shortfall_range.low, shortfall_high: b.shortfall_range.high, status: b.status,
    cutoff_utc: ctx.cutoffs?.[b.id]?.utc ?? null, cutoff_local: ctx.cutoffs?.[b.id]?.local ?? null, settlement_tz: ctx.settlement_tz,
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
 * Freeze a performance attribution section from performance-ledger results.
 * parts: { window, reporting_ccy, benchmark_version, returns, lp?: { owed, collected }, fx_version, rankings_suspended: [] }
 */
export function performanceSection(parts, { revises = null } = {}) {
  const r = parts.returns;
  const rows = [
    { line: "opening", amount: parts.opening },
    ...parts.flows.map((f) => ({ line: f.kind, amount: f.amount })),
    { line: "closing", amount: r.closing ?? null },
    { line: "investor_pnl", amount: r.investor_pnl ?? null, denominator: "money (reporting currency)" },
    { line: "strategy_return_twr", amount: r.strategy_return ?? null, denominator: "time-weighted, per unit invested" },
  ];
  if (parts.lp) rows.push({ line: "lp_outstanding", amount: Q.of(parts.lp.owed).sub(parts.lp.collected).toString(), owed: parts.lp.owed, collected: parts.lp.collected });
  return freeze("performance_attribution", {
    window: parts.window, reporting_ccy: parts.reporting_ccy, benchmark_version: parts.benchmark_version, fx_version: parts.fx_version,
    withheld: r.withheld ?? [], rankings_suspended: parts.rankings_suspended ?? [], exclusions: parts.exclusions ?? [],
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
