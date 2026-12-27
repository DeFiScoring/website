// assets/js/pro/risk-sections.js
// ----------------------------------------------------------------------------
// R15 (#783) and R16 (#784) sections in the shared Pro report export.
//
// worker/lib/risk/pro-report-sections.js freezes a treasury schedule or a
// performance attribution section (schema "pro-report-section/1"). This module
// turns that frozen section into a report attachment (revision.js
// `attachments`). The shared local export (export.js) then prints, writes CSV
// and writes JSON from the same preview model as every other report section.
// There is no second report generator, and nothing is recomputed: every value
// is copied verbatim from the frozen section, as a string.
//
// Each material value gets its own row, so the generic attachment table shows
// it with its label, state, evidence and reason. Examples: a bill's amount,
// covered and shortfall amounts and the shortfall range; each bridge line;
// LP owed, collected and outstanding.
// reconcileSectionExports() then checks that the JSON, CSV and print outputs
// carry every one of those values.
//
//   treasuryAttachment(section, { book_id, report_currency })
//   performanceAttachment(section, { book_id, report_currency, as_of })
//   fxTreasuryAttachment(section, { book_id })
//   sectionValues(section)                       → [{ key, value }] material values of the frozen section
//   reconcileSectionExports(section, attachment, { json, csv, html }) → { ok, checked, rows, mismatches }
//   ratioText("2/25")                            → "exactly +8%" | "approximately +33.33% (rounded)"
//
// Pure: no DOM, no network. Contract: docs/data-contracts/risk-pro-report-export.md.
// ----------------------------------------------------------------------------

import { sha256Hex, isDecimal } from "./canon.js";
import { toIso } from "./attachments.js";
import { attachedRowText, parseCSV, esc } from "./export.js";

export const SECTION_SCHEMA = "pro-report-section/1";
export const RISK_SECTION_KINDS = Object.freeze({ treasury_schedule: "treasury_schedule", performance_attribution: "performance_attribution", fx_treasury_annex: "fx_treasury_annex" });

const HASH = /^sha256:[0-9a-f]{64}$/;
const str = (v) => (v == null ? null : String(v));
const idFor = (kind, parts) => `att_${kind}_${sha256Hex(JSON.stringify(parts)).slice(0, 16)}`;
const fail = (reason, detail) => ({ ok: false, reason, ...(detail ? { detail } : {}) });

function checkSection(section, kind) {
  if (!section || section.schema !== SECTION_SCHEMA) return fail("not_a_frozen_section");
  if (section.kind !== kind) return fail("wrong_section_kind", section.kind);
  if (!HASH.test(section.section_hash || "")) return fail("section_unhashed");
  if (!Array.isArray(section.rows) || !section.rows.length) return fail("section_empty");
  return null;
}

/* ---------------- exact ratio text ---------------- */

/**
 * A time-weighted return is frozen as an exact rational ("2/25") or decimal.
 * The text says whether the percentage is exact or rounded; the value itself
 * is never replaced by the rounded text.
 */
export function ratioText(v) {
  if (v == null) return null;
  const s = String(v).trim();
  let n, d;
  const frac = /^(-?\d+)\/(\d+)$/.exec(s);
  if (frac) { n = BigInt(frac[1]); d = BigInt(frac[2]); }
  else if (isDecimal(s)) {
    const [i, f = ""] = s.replace(/^-/, "").split(".");
    n = BigInt((s.startsWith("-") ? "-" : "") + i + f); d = 10n ** BigInt(f.length);
  } else return null;
  if (d === 0n) return null;
  // percentage = n*100/d; exact when d (reduced) divides n*100*10^k for small k.
  const sign = n < 0n ? "-" : "+";
  const a = (n < 0n ? -n : n) * 100n;
  for (let k = 0; k <= 6; k++) {
    const scaled = a * 10n ** BigInt(k);
    if (scaled % d === 0n) return `exactly ${sign}${fmtScaled(scaled / d, k)}%`;
  }
  const q = (a * 100n + d / 2n) / d; // percent × 100 (two decimals), half-up
  return `approximately ${sign}${fmtScaled(q / 100n, 0)}.${String(q % 100n).padStart(2, "0")}% (rounded)`;
}
function fmtScaled(v, k) {
  if (!k) return v.toString();
  const t = v.toString().padStart(k + 1, "0");
  return `${t.slice(0, -k)}.${t.slice(-k)}`.replace(/\.?0+$/, "");
}

/* ---------------- R15 treasury schedule ---------------- */

const BILL_STATE = {
  covered_settled: "covered, settled funds",
  covered_conditional: "covered, not yet settled",
  unresolved_bound: "unresolved (depends on unknown capacity)",
  short: "short",
};

export function treasuryAttachment(section, { book_id, report_currency } = {}) {
  const bad = checkSection(section, "treasury_schedule");
  if (bad) return bad;
  if (report_currency && section.currency !== report_currency) return fail("currency_mismatch", `${section.currency} section in a ${report_currency} report`);
  const as_of = toIso(section.as_of);
  if (!as_of) return fail("section_undated");
  const ccy = section.currency;
  const rows = [{
    label: section.is_scenario ? `Scenario: ${section.scenario_label} (hypothetical)` : "Recorded schedule (baseline)",
    state: section.is_scenario ? "scenario" : "baseline", at: as_of,
    reason: `policy ${section.policy_version}; allocator ${section.allocator_version}; currency ${ccy}`,
  }];
  for (const r of section.rows) {
    const due = r.cutoff_local || r.cutoff_utc ? `due ${r.cutoff_local ?? "local time not stated"} (UTC ${r.cutoff_utc ?? "not stated"}); settlement time zone ${r.settlement_tz ?? "not stated"}` : "due time not stated";
    const state = BILL_STATE[r.status] || r.status;
    rows.push({ label: `${r.bill_id} · amount due (${ccy})`, value: r.amount, state, reason: `${due}; scenario ${r.scenario}` });
    rows.push({ label: `${r.bill_id} · covered (${ccy})`, value: r.covered, state: r.settled_display ? "settled" : state, reason: r.sources ? `sources ${r.sources}` : "no source allocated" });
    const ranged = str(r.shortfall_low) !== str(r.shortfall_high);
    rows.push({ label: `${r.bill_id} · shortfall (${ccy})`, value: r.shortfall, state, reason: ranged ? `unknown capacity: shortfall lies between ${r.shortfall_low} and ${r.shortfall_high}` : null });
    if (ranged) {
      rows.push({ label: `${r.bill_id} · shortfall, lowest (${ccy})`, value: r.shortfall_low, state: "range_low", reason: "optimistic bound on unknown amounts" });
      rows.push({ label: `${r.bill_id} · shortfall, highest (${ccy})`, value: r.shortfall_high, state: "range_high", reason: "pessimistic bound on unknown amounts" });
    }
  }
  for (const e of section.evidence_ids || []) rows.push({ label: "Evidence cited", state: "cited", evidence_id: e });
  for (const x of section.exclusions || []) rows.push({ label: `Excluded: ${x.id}`, state: "excluded", reason: x.reason });
  rows.push(hashRow(section));
  const notes = [
    "Read-only schedule. No payment, withdrawal or transfer is initiated from this report.",
    "A receipt that is not settled to an eligible beneficiary is never shown as settled.",
  ];
  if (section.is_scenario) notes.unshift(`Hypothetical scenario "${section.scenario_label}". The recorded schedule is unchanged.`);
  return {
    ok: true,
    attachment: {
      id: idFor("treasury", [book_id ?? null, section.section_hash]), kind: "treasury_schedule", book_id: book_id ?? null, as_of,
      title: section.is_scenario ? `Treasury cash coverage — scenario ${section.scenario_label}` : "Treasury cash coverage schedule",
      source_route: "/prototype/risk-pro/treasury.html", rows: rows.map(clean), notes,
    },
  };
}

/* ---------------- multi-currency treasury annex (#829) ---------------- */

const FX_BUCKETS = {
  settled: "settled", guaranteed_by_deadline: "guaranteed by the deadline", conditional: "conditional, not spendable",
  restricted: "restricted, not spendable", late: "late, not spendable", unknown: "unknown, not spendable",
};
const FX_VIEW = { original: "original rates", restated: "restated rates" };
const words = (s) => String(s).replace(/_/g, " ");
/** An exact fraction keeps its form; the text beside it gives two decimals. */
function fractionText(v) {
  const m = /^(-?)(\d+)\/(\d+)$/.exec(String(v ?? ""));
  if (!m) return null;
  const c = (BigInt(m[2]) * 200n + BigInt(m[3])) / (2n * BigInt(m[3]));
  return `about ${m[1]}${c / 100n}.${String(c % 100n).padStart(2, "0")} (rounded)`;
}
const joined = (...parts) => parts.filter(Boolean).join("; ") || null;
const fxHead = (r) => `${r.obligation} · ${FX_VIEW[r.rate_view]}`;

/** Every obligation in its own currency: a report currency is never applied, and no total runs across currencies. */
export function fxTreasuryAttachment(section, { book_id } = {}) {
  const bad = checkSection(section, "fx_treasury_annex");
  if (bad) return bad;
  const as_of = toIso(section.as_of);
  if (!as_of) return fail("section_undated");
  const rows = [{ label: "Valuation basis", state: "frozen", at: as_of, reason: `${section.valuation_basis}; ${section.fx_treasury_version}` }];
  for (const r of section.rows) {
    const h = fxHead(r), row = (what, value, state, reason) => rows.push({ label: `${h} · ${what} (${r.ccy})`, value, state, reason: joined(reason, fractionText(value)) });
    row("amount due", r.amount, "due", `due UTC ${r.due_utc}; rates and receipts ${r.known_by ? `dated by ${r.known_by}` : "as supplied"}`);
    for (const [b, state] of Object.entries(FX_BUCKETS)) row(words(b), r[b], state);
    row("spendable by the deadline", r.spendable, "spendable", "settled plus guaranteed by the deadline");
    row("shortfall", r.shortfall, r.shortfall == null ? "withheld" : r.shortfall === "0" ? "covered" : "short", r.shortfall == null ? "an amount could not be valued, so no shortfall is stated" : null);
    for (const l of section.legs.filter((x) => x.obligation === r.obligation && x.rate_view === r.rate_view)) {
      const rate = l.rate_version ? `rate ${l.rate} (${words(l.side)}), version ${l.rate_version}, dated ${l.rate_as_of}, fee ${l.fee}` : null;
      row(`from ${l.leg}`, l.amount, l.amount == null ? "not valued" : FX_BUCKETS[l.bucket], joined(l.reason ? words(l.reason) : null, rate));
    }
  }
  for (const e of section.evidence_ids || []) rows.push({ label: "Evidence cited", state: "cited", evidence_id: e });
  rows.push(hashRow(section));
  return {
    ok: true,
    attachment: {
      id: idFor("fx_treasury", [book_id ?? null, section.section_hash]), kind: "fx_treasury_annex", book_id: book_id ?? null, as_of,
      title: "Cash by deadline in several currencies", source_route: "/prototype/risk-pro/treasury.html", rows: rows.map(clean),
      notes: [
        "Read-only schedule. No payment, exchange or transfer is initiated from this report.",
        "Each bill is in its own currency. Amounts in different currencies are not added up.",
        "Conditional, restricted, late and unknown amounts are never spendable cash.",
      ],
    },
  };
}

/* ---------------- R16 performance attribution ---------------- */

const LINE_LABEL = {
  opening: "Opening value", closing: "Closing value",
  investor_pnl: "Investor outcome", strategy_return_twr: "Strategy return (time-weighted ratio, not money)",
  deposit: "External flow: deposit", withdrawal: "External flow: withdrawal",
  investment_gain: "Investment gain", investment_loss: "Investment loss", income: "Income", fee: "Fee",
  lp_outstanding: "LP outstanding",
};

export function performanceAttachment(section, { book_id, report_currency, as_of } = {}) {
  const bad = checkSection(section, "performance_attribution");
  if (bad) return bad;
  if (report_currency && section.reporting_ccy !== report_currency) return fail("currency_mismatch", `${section.reporting_ccy} section in a ${report_currency} report`);
  // The section's window may be date-only; the report needs the time the window was frozen.
  const at = toIso(as_of ?? null);
  if (!at) return fail("section_undated", "performance sections need the time their window was frozen (as_of)");
  const ccy = section.reporting_ccy;
  const w = section.window || {};
  const rows = [{
    label: `Window ${w.from ?? "not stated"} to ${w.to ?? "not stated"}`, state: "frozen window", at,
    reason: `reporting currency ${ccy}; benchmark ${section.benchmark_version}; FX ${section.fx_version}`,
  }];
  for (const r of section.rows) {
    const base = LINE_LABEL[r.line] || r.line.replace(/_/g, " ");
    if (r.line === "strategy_return_twr") {
      rows.push({ label: base, value: r.amount, state: r.amount == null ? "withheld" : "ratio", reason: r.amount == null ? "not computable from the frozen marks" : `${ratioText(r.amount)}; denominator: ${r.denominator}` });
    } else if (r.line === "lp_outstanding") {
      rows.push({ label: `LP principal and fees owed (${ccy})`, value: r.owed, state: "owed" });
      rows.push({ label: `LP actually collected (${ccy})`, value: r.collected, state: "collected" });
      rows.push({ label: `${base} (${ccy})`, value: r.amount, state: "outstanding", reason: "owed minus collected" });
    } else {
      rows.push({ label: `${base} (${ccy})`, value: r.amount, state: r.amount == null ? "withheld" : r.denominator ? "money" : "ledger", reason: r.amount == null ? "missing mark: not valued, never zero" : r.denominator ? `denominator: ${r.denominator}` : null });
    }
  }
  for (const x of section.withheld || []) rows.push({ label: `Withheld: ${String(x).replace(/_/g, " ")}`, state: "withheld", reason: String(x) });
  for (const x of section.rankings_suspended || []) rows.push({ label: `Ranking suspended: ${String(x).replace(/_/g, " ")}`, state: "suspended", reason: "affected by a missing mark" });
  for (const x of section.exclusions || []) rows.push({ label: `Excluded: ${x.id ?? x}`, state: "excluded", reason: x.reason ?? null });
  rows.push(hashRow(section));
  return {
    ok: true,
    attachment: {
      id: idFor("performance", [book_id ?? null, section.section_hash]), kind: "performance_attribution", book_id: book_id ?? null, as_of: at,
      title: "Performance attribution and return bridge", source_route: "/prototype/risk-pro/performance.html", rows: rows.map(clean),
      notes: [
        section.disclaimer,
        "The investor outcome is money in the reporting currency; the strategy return is time-weighted per unit invested. They use different denominators and are not interchangeable.",
      ].filter(Boolean),
    },
  };
}

/** The section's own digest, and the one it corrects. Text, so it sits in the wide reason column. */
const hashRow = (section) => ({
  label: "Frozen section hash", state: section.revises ? "correction" : "original",
  reason: `${section.section_hash}${section.revises ? `; revises ${section.revises.section_hash}` : ""}`,
});

function clean(r) {
  const o = {};
  for (const k of ["label", "value", "state", "at", "evidence_id", "reason"]) if (r[k] != null) o[k] = String(r[k]);
  return o;
}

/* ---------------- reconciliation ---------------- */

/**
 * Every material value of the frozen section, keyed so a mismatch names what
 * differs, with the label of the attachment row that must carry it.
 */
export function sectionValues(section) {
  const out = [{ key: "section_hash", value: section.section_hash, row: "Frozen section hash" }];
  if (section.kind === "treasury_schedule") {
    for (const r of section.rows) {
      const ranged = str(r.shortfall_low) !== str(r.shortfall_high);
      const row = { amount: "amount due", covered: "covered", shortfall: "shortfall (", cutoff_utc: "amount due", cutoff_local: "amount due",
        shortfall_low: ranged ? "shortfall, lowest" : "shortfall (", shortfall_high: ranged ? "shortfall, highest" : "shortfall (" };
      for (const [f, label] of Object.entries(row)) if (r[f] != null) out.push({ key: `${r.bill_id}.${f}`, value: String(r[f]), row: `${r.bill_id} · ${label}` });
    }
    out.push({ key: "policy_version", value: section.policy_version, row: section.is_scenario ? "Scenario: " : "Recorded schedule" });
    for (const e of section.evidence_ids || []) out.push({ key: `evidence.${e}`, value: e, row: "Evidence cited" });
    for (const x of section.exclusions || []) out.push({ key: `exclusion.${x.id}`, value: x.reason, row: `Excluded: ${x.id}` });
    if (section.is_scenario) out.push({ key: "scenario_label", value: section.scenario_label, row: "Scenario: " });
  } else if (section.kind === "fx_treasury_annex") {
    for (const r of section.rows) {
      const h = fxHead(r), k = `${r.obligation}.${r.rate_view}`;
      const at = { amount: "amount due", due_utc: "amount due", known_by: "amount due", spendable: "spendable by the deadline", shortfall: "shortfall",
        ...Object.fromEntries(Object.keys(FX_BUCKETS).map((b) => [b, words(b)])) };
      for (const [f, what] of Object.entries(at)) out.push({ key: `${k}.${f}`, value: r[f], row: `${h} · ${what} (` });
    }
    for (const l of section.legs) for (const f of ["amount", "rate_version", "rate_as_of"])
      out.push({ key: `${l.obligation}.${l.rate_view}.${l.leg}.${f}`, value: l[f], row: `${fxHead(l)} · from ${l.leg} (` });
    for (const e of section.evidence_ids || []) out.push({ key: `evidence.${e}`, value: e, row: "Evidence cited" });
  } else {
    for (const r of section.rows) {
      if (r.line === "lp_outstanding") {
        out.push({ key: `${r.line}.owed`, value: str(r.owed), row: "LP principal and fees owed" });
        out.push({ key: `${r.line}.collected`, value: str(r.collected), row: "LP actually collected" });
      }
      if (r.amount != null) out.push({ key: `${r.line}.amount`, value: String(r.amount), row: LINE_LABEL[r.line] || r.line.replace(/_/g, " ") });
    }
    for (const f of ["benchmark_version", "fx_version", "reporting_ccy"]) out.push({ key: f, value: section[f], row: "Window " });
    for (const x of section.withheld || []) out.push({ key: `withheld.${x}`, value: String(x), row: "Withheld: " });
    for (const x of section.rankings_suspended || []) out.push({ key: `ranking_suspended.${x}`, value: String(x).replace(/_/g, " "), row: "Ranking suspended: " });
  }
  return out.filter((v) => v.value != null);
}

/**
 * Check that the JSON, CSV and print outputs of one report revision carry a
 * frozen section unaltered, row by row.
 *
 *   attachment  the adapter's output for this section (the expected rows)
 *
 * 1. Completeness: every material value of the frozen section appears in the
 *    expected row that must carry it (by label). A decimal must be a whole field or token, so "300" never
 *    matches inside "3000".
 * 2. JSON: the attachment's rows equal the expected rows exactly.
 * 3. CSV, read back with export.js's independent RFC 4180 parser: row i of the
 *    attachment has the expected value, state, reason, time and label.
 * 4. Print: row i of the attached table has the expected six cells.
 * A value moved between rows, edited or dropped in any one format is reported
 * with its format and row.
 */
export function reconcileSectionExports(section, attachment, { json, csv, html }) {
  const mismatches = [];
  const values = sectionValues(section);
  const exp = attachment.rows;
  for (const { key, value, row } of values) {
    const v = String(value);
    const fields = exp.filter((r) => !row || r.label.startsWith(row)).flatMap((r) => Object.values(r).map(String));
    const ok = isDecimal(v) ? fields.some((f) => f === v || splitTokens(f).includes(v)) : fields.some((f) => f.includes(v));
    if (!ok) mismatches.push({ format: "section", key, value: v, reason: "not_in_attachment" });
  }
  const cmp = (format, i, field, got, want) => { if ((got ?? null) !== (want ?? null)) mismatches.push({ format, row: i + 1, label: exp[i]?.label, field, got: got ?? null, want: want ?? null }); };

  // JSON
  let att = null;
  try { att = (JSON.parse(json).attachments || []).find((a) => a.id === attachment.id) || null; } catch { /* reported below */ }
  if (!att) mismatches.push({ format: "json", reason: "missing" });
  else {
    if (att.rows.length !== exp.length) mismatches.push({ format: "json", reason: "row_count", got: att.rows.length, want: exp.length });
    exp.forEach((r, i) => { for (const f of ROW_FIELDS) cmp("json", i, f, att.rows[i]?.[f], r[f]); });
  }

  // CSV
  let rows = [];
  try { rows = parseCSV(csv).filter((r) => r.record_type === "attachment_row" && (r.id || "").startsWith(attachment.id + "#")); } catch { /* reported below */ }
  if (!rows.length) mismatches.push({ format: "csv", reason: "missing" });
  else {
    if (rows.length !== exp.length) mismatches.push({ format: "csv", reason: "row_count", got: rows.length, want: exp.length });
    const byId = new Map(rows.map((r) => [r.id, r]));
    exp.forEach((r, i) => {
      const c = byId.get(`${attachment.id}#${i + 1}`) || {};
      const dec = r.value != null && isDecimal(r.value);
      cmp("csv", i, "value", c.value, dec ? r.value : null);
      cmp("csv", i, "state", c.status, r.state);
      cmp("csv", i, "reason", c.reason, r.reason);
      cmp("csv", i, "at", c.as_of, r.at || attachment.as_of);
      cmp("csv", i, "label", c.detail, `${r.label}${r.value != null && !dec ? `: ${r.value}` : ""}${r.evidence_id ? `;evidence=${r.evidence_id}` : ""}`);
    });
  }

  // print: the same rows, with dates and codes in words
  const block = printBlock(String(html || ""), attachment.title);
  if (!block) mismatches.push({ format: "print", reason: "missing" });
  else {
    if (block.length !== exp.length) mismatches.push({ format: "print", reason: "row_count", got: block.length, want: exp.length });
    exp.forEach((r, i) => {
      const cells = block[i] || [], want = attachedRowText(r);
      ["label", "value", "state", "at", "evidence_id", "reason"].forEach((f, j) => cmp("print", i, f, cells[j], want[f]));
    });
  }
  return { ok: mismatches.length === 0, checked: values.length, rows: exp.length, mismatches };
}
const ROW_FIELDS = ["label", "value", "state", "at", "evidence_id", "reason"];
const splitTokens = (s) => String(s).split(/[\s;:=,()]+/).filter(Boolean);
const unesc = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" }[e]));
/** Rows (as cell text) of the attached table titled `title` in a print document, or null. */
function printBlock(html, title) {
  const start = html.indexOf(`<div class="attached"><h3>${esc(title)}</h3>`);
  if (start < 0) return null;
  const end = html.indexOf("</tbody>", start);
  const body = html.slice(html.indexOf("<tbody>", start) + 7, end);
  return [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => unesc(c[1].replace(/<[^>]*>/g, ""))));
}
