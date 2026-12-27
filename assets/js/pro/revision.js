// assets/js/pro/revision.js
// ----------------------------------------------------------------------------
// Frozen, typed report revision (#775). One `report-revision/1` object drives
// preview, print, CSV, JSON, review and issuance; nothing re-reads page text
// or makes a new observation. Contract: docs/data-contracts/report-revision.md.
//
//   buildRevision(input)          → { ok, revision } | { ok:false, error, field }
//   verifyRevision(revision)      → { ok, digest, expected }
//   lendingMetrics(positions, opts) per market: LTV, HF, liquidation buffer (exact decimals)
//   coverageOf(rows)              → { assessed, total, missing, excluded, unsupported, label }
//   SECTION_SCHEMAS               extension sections and their optional dimensions
//
// Digest: sha256 over the canonical JSON of every content field. Rows are
// sorted by id first, so a reordered source produces the same digest; any
// changed input, section selection, audience or model produces a new one.
// ----------------------------------------------------------------------------

import { canonicalJson, sha256Hex, dec, isDecimal, freezeCopy } from "./canon.js";

export const REVISION_SCHEMA = "report-revision/1";
export const STATES = Object.freeze(["complete", "exceptions_only", "historical", "withheld"]);
export const POSITION_STATUS = Object.freeze(["assessed", "missing", "excluded", "unsupported"]);
export const EVIDENCE_STATUS = Object.freeze(["current", "stale", "retracted"]);
export const AUDIENCES = Object.freeze(["owner", "client", "reviewer", "public"]);
export const SECTION_IDS = Object.freeze([
  "summary", "exposure", "loans", "scenarios", "incidents", "coverage", "notes", "methodology", "appendix",
]);

/**
 * Extension sections (#775, #814). `required` must be present for an
 * unqualified result; `optional` dimensions may be absent with a reason.
 */
export const SECTION_SCHEMAS = Object.freeze({
  wallet:     { required: ["address_alias", "chains"], optional: ["execution_context", "first_seen"] },
  protocol:   { required: ["protocol", "deployment"], optional: ["governance", "oracle", "audit_refs"] },
  collateral: { required: ["asset", "quantity", "price"], optional: ["oracle", "liquidity_depth"] },
  stablecoin: { required: ["asset", "peg"], optional: ["redeemability", "reserve_attestation"] },
  lending:    { required: ["market", "collateral", "debt", "liquidation_threshold"], optional: ["borrow_rate", "utilization"] },
  vault:      { required: ["vault", "share_quantity"], optional: ["curator", "waterfall", "pending_exit"] },
  rwa:        { required: ["asset", "issuer"], optional: ["legal_review", "redemption", "holder_eligibility"] },
  nft:        { required: ["collection"], optional: ["floor", "liquidity", "item_traits"] },
});

const VALUE_SCALE = 2;  // currency display scale
const RATIO_SCALE = 6;

/* ---------------- coverage ---------------- */

/** Counts, never a share of value: "1 of 3 assessed". */
export function coverageOf(rows) {
  const c = { assessed: 0, total: rows.length, missing: 0, excluded: 0, unsupported: 0 };
  for (const r of rows) c[r.status] = (c[r.status] || 0) + 1;
  c.label = `${c.assessed} of ${c.total} assessed`;
  c.complete = c.total > 0 && c.assessed === c.total;
  return c;
}

/* ---------------- lending ---------------- */

/**
 * Per market: LTV = debt ÷ collateral; HF = Σ(collateral × LT) ÷ debt;
 * buffer = Σ(collateral × LT) − debt (the value that can be lost before
 * liquidation). A shock multiplies every collateral value by (1 + shock).
 * Debt 0 → HF is null with `no_debt` (never Infinity). Any unassessed leg in
 * the market withholds that market's metrics.
 */
export function lendingMetrics(positions, { shock = "0", accounts = null, exact = false } = {}) {
  const markets = new Map();
  for (const p of positions) {
    if (p.kind !== "collateral" && p.kind !== "debt") continue;
    // Accounts are never netted against each other (#850): the group is the
    // account's collateral scope in a market, not the market.
    // The leading separator keeps an account-less market id that itself contains "|" whole.
    const m = `${p.account_id || ""}|${p.market_id || "default"}`;
    if (!markets.has(m)) markets.set(m, []);
    markets.get(m).push(p);
  }
  const factor = dec.add("1", shock);
  const out = [];
  for (const [market, rows] of [...markets.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const cov = coverageOf(rows.map((r) => ({ status: r.status })));
    const cut = market.indexOf("|");
    const [acct, mkt] = [market.slice(0, cut), market.slice(cut + 1)];
    const base = acct ? { market: mkt, account_id: acct, shock, coverage: cov } : { market: mkt, shock, coverage: cov };
    const blocked = rows.filter((r) => r.status !== "assessed");
    if (blocked.length) {
      out.push({ ...base, status: "withheld", reason: blocked.some((r) => r.status === "missing") ? "missing_input" : "leg_not_assessed",
        ltv: null, health_factor: null, buffer: null });
      continue;
    }
    const missingLT = rows.find((r) => r.kind === "collateral" && !isDecimal(r.liquidation_threshold));
    if (missingLT) {
      out.push({ ...base, status: "withheld", reason: "missing_liquidation_threshold", ltv: null, health_factor: null, buffer: null });
      continue;
    }
    let collateral = "0", adjusted = "0", debt = "0";
    for (const r of rows) {
      const v = valueOf(r);
      if (r.kind === "collateral") {
        // A scoped scenario shocks only the named accounts' collateral.
        const shocked = !accounts || accounts.includes(r.account_id) ? dec.mul(v, factor) : v;
        collateral = dec.add(collateral, shocked);
        adjusted = dec.add(adjusted, dec.mul(shocked, r.liquidation_threshold));
      } else debt = dec.add(debt, v);
    }
    const noDebt = dec.isZero(debt);
    out.push({
      ...base,
      status: noDebt ? "no_debt" : "computed",
      collateral_value: dec.round(collateral, VALUE_SCALE),
      debt_value: dec.round(debt, VALUE_SCALE),
      ltv: noDebt || dec.isZero(collateral) ? (noDebt ? "0" : null) : dec.round(dec.div(debt, collateral, 12), RATIO_SCALE),
      health_factor: noDebt ? null : dec.divBelowOne(adjusted, debt, RATIO_SCALE),
      buffer: dec.round(dec.sub(adjusted, debt), VALUE_SCALE),
      breach: noDebt ? false : dec.cmp(adjusted, debt) < 0,
      at_threshold: noDebt ? false : dec.cmp(adjusted, debt) === 0,
      // For display in another currency or unit: convert first, round once. Never stored in a revision.
      ...(exact ? { buffer_exact: dec.sub(adjusted, debt) } : {}),
    });
  }
  return out;
}

export function valueOf(p) {
  if (p.value != null) return p.value;
  return dec.mul(p.quantity, p.price);
}

/* ---------------- attached sections (#811, #813–#815) ---------------- */

// A section built on another screen (an alert case, a protocol dossier, a
// class section, a look-through) and added to a report. It is frozen into the
// revision: its rows are text the source screen produced, never recomputed
// here, and the digest covers them. Kind decides the report section it
// renders in.
export const ATTACHMENT_KINDS = Object.freeze({
  incident: "incidents", protocol_evidence: "appendix", class_section: "appendix", lookthrough: "appendix", flow_trace: "appendix", news_incident: "incidents",
  // R15/R16 (#783, #784): frozen pro-report-section/1 blocks (risk-sections.js); core figures, so they print in the body.
  treasury_schedule: "exposure", performance_attribution: "exposure", fx_treasury_annex: "exposure",
});
const ATTACHMENT_ROW_FIELDS = ["label", "value", "state", "at", "evidence_id", "reason"];

function attachmentsOf(list, input) {
  if (!Array.isArray(list)) return { ok: false, error: "attachments_not_list" };
  const out = [];
  const seen = new Set();
  for (const a of list) {
    if (!a || !OPAQUE.test(a.id || "")) return { ok: false, error: "attachment_invalid_id" };
    if (seen.has(a.id)) return { ok: false, error: "attachment_duplicate_id" };
    seen.add(a.id);
    if (!ATTACHMENT_KINDS[a.kind]) return { ok: false, error: "attachment_unknown_kind" };
    if (!ISO.test(a.as_of || "")) return { ok: false, error: "attachment_undated" };
    // A section dated after the report's cutoff cannot be part of it.
    if (after(a.as_of, input.cutoff)) return { ok: false, error: "attachment_after_cutoff" };
    // Another book's context never enters this book's report.
    if (a.book_id != null && a.book_id !== input.book_id) return { ok: false, error: "attachment_other_book" };
    if (typeof a.title !== "string" || !a.title.trim()) return { ok: false, error: "attachment_untitled" };
    if (!Array.isArray(a.rows) || !a.rows.length) return { ok: false, error: "attachment_empty" };
    const rows = [];
    for (const r of a.rows) {
      if (!r || typeof r.label !== "string") return { ok: false, error: "attachment_row_invalid" };
      for (const k of Object.keys(r)) if (!ATTACHMENT_ROW_FIELDS.includes(k)) return { ok: false, error: "attachment_row_unknown_field" };
      if (r.at != null && !ISO.test(r.at)) return { ok: false, error: "attachment_row_invalid_time" };
      if (r.at != null && after(r.at, input.cutoff)) return { ok: false, error: "attachment_row_after_cutoff" };
      rows.push(Object.fromEntries(ATTACHMENT_ROW_FIELDS.map((k) => [k, r[k] == null ? null : String(r[k])])));
    }
    out.push({
      id: a.id, kind: a.kind, section: ATTACHMENT_KINDS[a.kind], title: a.title.trim(), as_of: a.as_of,
      source_route: typeof a.source_route === "string" && a.source_route.startsWith("/") && !a.source_route.startsWith("//") ? a.source_route : null,
      rows, notes: (Array.isArray(a.notes) ? a.notes : []).map(String),
    });
  }
  return { ok: true, attachments: out.sort(byId) };
}

/* ---------------- build ---------------- */

const fail = (error, field) => ({ ok: false, error, field });
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const OPAQUE = /^[A-Za-z0-9_.:-]{1,120}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const isTime = (t) => typeof t === "string" && ISO.test(t) && Number.isFinite(Date.parse(t));
// Instants, not text: "…00.900Z" sorts before "…00Z" as a string but is later.
const after = (a, b) => Date.parse(a) > Date.parse(b);

/**
 * input: {
 *   book_id, audience, currency, cutoff, observed_at, mode?: "current"|"historical",
 *   fx?: { [ccy]: { rate, as_of, evidence_id } }, evidence: [{ id, digest, status, observed_at }],
 *   positions: [{ id, kind, section, chain, asset, market_id?, quantity, unit_scale, price?, value?,
 *                 liquidation_threshold?, status, reason?, evidence_ids[], observed_at, extension? }],
 *   methods: [{ id, version }], model: { id, version }, scenarios: [{ id, shock, label? }],
 *   notes: [{ id, text, visibility: "owner"|"recipient" }], sections: [section ids in order],
 *   policy_versions: { [name]: version }, parent_revision?: digest, template_id?
 * }
 */
export function buildRevision(input) {
  if (!input || typeof input !== "object") return fail("invalid_input", null);
  for (const f of ["book_id", "cutoff", "observed_at", "currency", "audience"]) {
    if (input[f] == null) return fail("missing_required", f);
  }
  if (!OPAQUE.test(input.book_id)) return fail("book_id_not_opaque", "book_id");
  if (!AUDIENCES.includes(input.audience)) return fail("invalid_audience", "audience");
  if (!isTime(input.cutoff) || !isTime(input.observed_at)) return fail("invalid_time", "cutoff");
  if (!/^[A-Z]{3}$/.test(input.currency)) return fail("invalid_currency", "currency");
  const sections = (input.sections || SECTION_IDS.slice()).slice();
  for (const s of sections) if (!SECTION_IDS.includes(s)) return fail("unknown_section", s);
  let attachments = null;
  if (input.attachments != null && !(Array.isArray(input.attachments) && input.attachments.length === 0)) {
    const at = attachmentsOf(input.attachments, input);
    if (!at.ok) return fail(at.error, "attachments");
    attachments = at.attachments;
    // An attached section selects the report section it renders in.
    for (const a of attachments) if (!sections.includes(a.section)) sections.push(a.section);
  }
  if (!input.model || !input.model.id || !input.model.version) return fail("missing_required", "model");

  const positions = [];
  const seenPositions = new Set();
  for (const p of input.positions || []) {
    if (!OPAQUE.test(p.id || "")) return fail("invalid_position_id", "positions");
    // A repeated row would be summed twice.
    if (seenPositions.has(p.id)) return fail("duplicate_position_id", `positions.${p.id}`);
    seenPositions.add(p.id);
    if (p.observed_at != null && !isTime(p.observed_at)) return fail("invalid_time", `positions.${p.id}.observed_at`);
    if (!POSITION_STATUS.includes(p.status)) return fail("invalid_status", `positions.${p.id}`);
    if (p.status === "assessed") {
      if (p.value == null && !(isDecimal(p.quantity) && isDecimal(p.price))) return fail("assessed_without_value", `positions.${p.id}`);
      if (p.value != null && !isDecimal(p.value)) return fail("value_not_decimal", `positions.${p.id}`);
      // A negative leg or a threshold written as a percentage turns a breach into a healthy loan.
      if ((p.kind === "debt" || p.kind === "collateral") && dec.cmp(valueOf(p), "0") < 0) return fail("negative_lending_value", `positions.${p.id}`);
      if (p.kind === "collateral" && isDecimal(p.liquidation_threshold) && (dec.cmp(p.liquidation_threshold, "0") < 0 || dec.cmp(p.liquidation_threshold, "1") > 0)) return fail("liquidation_threshold_out_of_range", `positions.${p.id}`);
    } else if (!p.reason) return fail("unassessed_without_reason", `positions.${p.id}`);
    if (p.section && SECTION_SCHEMAS[p.section]) {
      const missing = SECTION_SCHEMAS[p.section].required.filter((k) => !(k in (p.extension || {})));
      if (missing.length && p.status === "assessed") return fail("extension_missing_required", `positions.${p.id}.${missing[0]}`);
    }
    positions.push({
      id: p.id, kind: p.kind || "holding", section: p.section || null, chain: p.chain || null, asset: p.asset || null,
      market_id: p.market_id || null, quantity: p.quantity ?? null, unit_scale: p.unit_scale ?? null,
      price: p.price ?? null, value: p.status === "assessed" ? dec.norm(valueOf(p)) : null,
      liquidation_threshold: p.liquidation_threshold ?? null, status: p.status, reason: p.reason || null,
      evidence_ids: [...(p.evidence_ids || [])].sort(), observed_at: p.observed_at || input.observed_at,
      extension: p.extension || null, optional_absent: p.optional_absent || null,
      // Present only for multi-account books, so single-book revisions keep their digests.
      ...(p.account_id ? { account_id: String(p.account_id), account_label: p.account_label ? String(p.account_label) : null } : {}),
    });
    if (p.account_id && !OPAQUE.test(String(p.account_id))) return fail("account_id_not_opaque", `positions.${p.id}`);
  }
  positions.sort(byId);

  const seenEvidence = new Set();
  for (const e of input.evidence || []) {
    if (seenEvidence.has(e.id)) return fail("duplicate_evidence_id", `evidence.${e.id}`);
    seenEvidence.add(e.id);
    if (e.status && !EVIDENCE_STATUS.includes(e.status)) return fail("invalid_evidence_status", `evidence.${e.id}`);
    if (!isTime(e.observed_at)) return fail("evidence_undated", `evidence.${e.id}`);
  }
  const evidence = [...(input.evidence || [])].map((e) => ({ id: e.id, digest: e.digest, status: e.status || "current", observed_at: e.observed_at })).sort(byId);
  const notes = [...(input.notes || [])].map((n) => ({ id: n.id, text: String(n.text), visibility: n.visibility === "recipient" ? "recipient" : "owner" })).sort(byId);
  const seenScenarios = new Set(["baseline"]);
  const accountIds = new Set(positions.map((p) => p.account_id).filter(Boolean));
  for (const s of input.scenarios || []) {
    // "baseline" is the unshocked book; a second row under any id would replace the first one's figures.
    if (!OPAQUE.test(s.id || "") || s.id === "baseline") return fail("invalid_scenario_id", "scenarios");
    if (seenScenarios.has(s.id)) return fail("duplicate_scenario_id", `scenarios.${s.id}`);
    seenScenarios.add(s.id);
    if (!isDecimal(s.shock)) return fail("scenario_shock_not_decimal", `scenarios.${s.id}`);
    if (dec.cmp(s.shock, "-1") < 0) return fail("scenario_shock_below_total_loss", `scenarios.${s.id}`);
    // A scope that names no account in the book would print unshocked figures as a stress result.
    if (Array.isArray(s.accounts) && (!s.accounts.length || s.accounts.some((a) => !accountIds.has(String(a)) && !(input.wallet_scope || []).some((w) => w?.ref === a)))) return fail("scenario_unknown_account", `scenarios.${s.id}`);
  }
  const scenarios = [...(input.scenarios || [])].map((s) => {
    return { id: s.id, shock: dec.norm(s.shock), label: s.label || null, ...(Array.isArray(s.accounts) ? { accounts: [...s.accounts].map(String).sort() } : {}) };
  }).sort(byId);

  const qualifications = qualify(input, positions, evidence);
  const lending = { baseline: lendingMetrics(positions) };
  for (const s of scenarios) lending[s.id] = lendingMetrics(positions, { shock: s.shock, accounts: s.accounts || null });

  const subtotals = subtotalsOf(positions);
  const content = {
    schema: REVISION_SCHEMA,
    book_id: input.book_id,
    audience: input.audience,
    currency: input.currency,
    cutoff: input.cutoff,
    observed_at: input.observed_at,
    mode: input.mode === "historical" ? "historical" : "current",
    fx: input.fx || {},
    evidence, positions, notes, scenarios,
    // The selection, not the order: order is presentation (composer layout) and never changes the revision.
    sections: SECTION_IDS.filter((id) => sections.includes(id)),
    methods: [...(input.methods || [])].sort(byId),
    model: { id: input.model.id, version: input.model.version },
    policy_versions: input.policy_versions || {},
    exclusions: positions.filter((p) => p.status !== "assessed").map((p) => ({ position_id: p.id, status: p.status, reason: p.reason })),
    parent_revision: input.parent_revision || null,
    template_id: input.template_id || null,
    state: qualifications.state,
    qualifications: qualifications.reasons,
    subtotals,
    coverage: coverageOf(positions),
    lending,
  };
  // Optional, digest-bound extensions. Absent fields are left out entirely.
  if (positions.some((p) => p.account_id)) content.account_subtotals = accountSubtotalsOf(positions);
  if (input.wallet_scope != null) {
    const scope = walletScopeOf(input.wallet_scope, positions);
    if (!scope.ok) return fail("invalid_wallet_scope", "wallet_scope");
    content.wallet_scope = scope.wallet_scope;
    const assessed = positions.filter((p) => p.status === "assessed");
    const sumAssessed = (rows) => rows.length ? dec.round(dec.sum(rows.map((p) => p.value)), VALUE_SCALE) : null;
    content.consolidated_exposure = {
      holdings: sumAssessed(assessed.filter((p) => p.kind !== "debt")),
      debt: sumAssessed(assessed.filter((p) => p.kind === "debt")),
    };
  }
  if (input.sources) {
    const src = sourcesOf(input.sources);
    if (!src.ok) return fail(src.error, "sources");
    content.sources = src.sources;
  }
  if (input.flows) {
    const fl = flowsOf(input.flows, content.wallet_scope);
    if (!fl.ok) return fail(fl.error, "flows");
    content.flows = fl.flows;
  }
  if (attachments) content.attachments = attachments;
  const digest = "sha256:" + sha256Hex(canonicalJson(content));
  const revision = freezeCopy({ ...content, digest, revision_id: "rev_" + digest.slice(7, 31) });
  return { ok: true, revision };
}

/** A conversion rate must be a positive decimal: zero would print every figure as 0.00. */
export const usableRate = (rate) => isDecimal(rate) && dec.cmp(rate, "0") > 0;

/**
 * Whether text holds an EVM address (with or without 0x), a run of characters
 * shaped like a base58 address, or a bech32 one. `_` ends a run, so an address
 * in Markdown emphasis or after a prefix is found. No lookbehind: older Safari
 * cannot load a file that has one.
 */
export const holdsAddress = (text) =>
  /0x[0-9a-f]{40}|(?:^|[^a-z0-9])(?:[0-9a-f]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|[a-z]{2,15}1[02-9ac-hj-np-z]{38,})(?![a-z0-9])/i.test(text);

/** A report alias is a short label, never a pasted wallet address or identity. */
export function scopedLabel(value, fallback) {
  return typeof value === "string" && /^[\p{L}\p{N}][\p{L}\p{N} _.'’-]{0,63}$/u.test(value)
    && !holdsAddress(value) ? value : fallback;
}

function walletScopeOf(rows, positions) {
  if (!Array.isArray(rows)) return { ok: false };
  const states = ["included", "excluded", "unread"];
  const byId = new Map();
  for (const [i, row] of rows.entries()) {
    if (typeof row?.ref !== "string" || !/^acct_[a-z0-9]+$/.test(row.ref) || byId.has(row.ref) || !states.includes(row.state)) return { ok: false };
    byId.set(row.ref, { ref: row.ref, label: scopedLabel(row.label, `Account ${i + 1}`), state: row.state });
  }
  if (positions.some((p) => p.account_id && (!byId.has(p.account_id) || (byId.get(p.account_id).state === "excluded" && p.status === "assessed")))) return { ok: false };
  const accounts = [...byId.values()].sort((a, b) => a.ref.localeCompare(b.ref));
  return { ok: true, wallet_scope: { accounts, counts: Object.fromEntries(states.map((state) => [state, accounts.filter((a) => a.state === state).length])) } };
}

/** Recompute the digest from the content fields. */
export function verifyRevision(revision) {
  const { digest, revision_id, ...content } = revision;
  const expected = "sha256:" + sha256Hex(canonicalJson(content));
  return { ok: expected === digest && revision_id === "rev_" + expected.slice(7, 31), digest, expected };
}

/** Per-account subtotals: every account's assessed value and coverage, summing to the book. */
function accountSubtotalsOf(positions) {
  const groups = new Map();
  for (const p of positions) {
    const k = p.account_id || "unassigned";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  return [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([account_id, rows]) => ({
    account_id,
    account_label: rows.find((r) => r.account_label)?.account_label || null,
    holdings_value_assessed: dec.round(dec.sum(rows.filter((r) => r.status === "assessed" && r.kind !== "debt").map((r) => r.value)), VALUE_SCALE),
    debt_value_assessed: dec.round(dec.sum(rows.filter((r) => r.status === "assessed" && r.kind === "debt").map((r) => r.value)), VALUE_SCALE),
    coverage: coverageOf(rows),
    position_ids: rows.map((r) => r.id),
  }));
}

/**
 * Source basis (#844/#847): the one membership revision and sealed view every
 * row was read from. A report cannot mix bases; the bridge refuses before here.
 */
export const SOURCE_FIELDS = Object.freeze(["membership_version", "snapshot_hash", "view_hash", "job_id", "cutoff", "policy_revision", "view_status"]);
function sourcesOf(src) {
  for (const f of SOURCE_FIELDS) if (src[f] == null) return { ok: false, error: "source_basis_incomplete" };
  if (!Number.isInteger(src.membership_version) || src.membership_version < 1) return { ok: false, error: "source_basis_incomplete" };
  if (!ISO.test(src.cutoff)) return { ok: false, error: "invalid_time" };
  const out = {};
  for (const f of SOURCE_FIELDS) out[f] = src[f];
  out.missing_partitions = [...(src.missing_partitions || [])].map((m) => ({ kind: String(m.kind), ref: String(m.ref), reason: String(m.reason) }))
    .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return { ok: true, sources: out };
}

/**
 * Flows (#849): economic transactions as the member gave and received them.
 * Venue (pool-leg) totals are kept as detail and are never a volume.
 */
function flowsOf(f, walletScope) {
  const tx = [];
  const accounts = new Set(walletScope?.accounts.filter((account) => account.state !== "excluded").map((account) => account.ref));
  for (const e of f.economic || []) {
    if (!OPAQUE.test(e.id || "")) return { ok: false, error: "invalid_flow_id" };
    if (!isDecimal(e.gave?.amount) || !isDecimal(e.received?.amount)) return { ok: false, error: "flow_amount_not_decimal" };
    if (e.accounts && [e.accounts.gave, e.accounts.received].some((a) => a !== null && !accounts.has(a))) return { ok: false, error: "flow_account_outside_scope" };
    tx.push({ id: e.id, kind: e.kind || "swap", gave: { asset: String(e.gave.asset), amount: dec.norm(e.gave.amount) },
      received: { asset: String(e.received.asset), amount: dec.norm(e.received.amount) }, hops: e.hops ?? null,
      ...(e.accounts ? { accounts: { gave: e.accounts.gave, received: e.accounts.received } } : {}),
      venue_detail: e.pool_leg_inputs_total == null ? null : { pool_leg_inputs_total: dec.norm(e.pool_leg_inputs_total), note: "venue activity, not member volume" },
      // Source receipts the transaction was derived from (#852), kept in event order.
      evidence: Array.isArray(e.evidence) ? e.evidence.map(String) : [] });
    if (tx.at(-1).evidence.some((x) => !OPAQUE.test(x))) return { ok: false, error: "invalid_flow_evidence" };
  }
  tx.sort(byId);
  const costs = [];
  for (const c of f.costs || []) {
    if (!OPAQUE.test(String(c.ref || "")) || !isDecimal(c.amount)) return { ok: false, error: "invalid_flow_cost" };
    costs.push({ ref: String(c.ref), kind: String(c.kind || "fee"), asset: String(c.asset), amount: dec.norm(c.amount) });
  }
  costs.sort((a, b) => (a.ref < b.ref ? -1 : 1));
  const count = (k) => (f[k] || []).length;
  return { ok: true, flows: {
    manifest_hash: f.manifest_hash || null, branch: f.branch || null,
    economic: tx,
    costs,
    counts: { internal: count("internal"), contributions: count("contributions"), withdrawals: count("withdrawals"), unresolved: count("unresolved"), quarantined: count("quarantine"), duplicates: count("duplicates") },
    unresolved: (f.unresolved || []).map((u) => ({ ref: String(u.ref), reason: String(u.reason) })).sort((a, b) => (a.ref < b.ref ? -1 : 1)),
    quarantine: (f.quarantine || []).map((u) => ({ ref: String(u.ref), reason: String(u.reason) })).sort((a, b) => (a.ref < b.ref ? -1 : 1)),
  } };
}

function subtotalsOf(positions) {
  const groups = new Map();
  for (const p of positions) {
    const key = `${p.section || "holdings"}|${p.kind}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const out = [];
  for (const [key, rows] of [...groups.entries()].sort()) {
    const [section, kind] = key.split("|");
    const assessed = rows.filter((r) => r.status === "assessed");
    out.push({
      section, kind,
      value_assessed: dec.round(dec.sum(assessed.map((r) => r.value)), VALUE_SCALE),
      coverage: coverageOf(rows),
      position_ids: rows.map((r) => r.id),
    });
  }
  return out;
}

/**
 * State and reasons. Any disqualifier prevents an unqualified `complete`.
 *   withheld       retracted evidence, unknown FX for a non-USD currency,
 *                  a position observed after the cutoff
 *   historical     mode explicitly historical (dated, stale evidence allowed)
 *   exceptions_only any missing / excluded / unsupported row, stale evidence
 *                  in current mode, or a missing required input
 */
function qualify(input, positions, evidence) {
  const reasons = [];
  const retracted = evidence.filter((e) => e.status === "retracted");
  if (retracted.length) reasons.push({ code: "evidence_retracted", ids: retracted.map((e) => e.id) });
  if (input.currency !== "USD") {
    const fx = input.fx?.[input.currency];
    if (!usableRate(fx?.rate)) reasons.push({ code: "fx_unknown", currency: input.currency });
  }
  const late = [...positions, ...evidence].filter((x) => after(x.observed_at, input.cutoff));
  if (late.length) reasons.push({ code: "cutoff_incompatible", ids: late.map((x) => x.id) });
  const withheld = reasons.length > 0;

  const unassessed = positions.filter((p) => p.status !== "assessed");
  if (unassessed.length) reasons.push({ code: "positions_not_assessed", ids: unassessed.map((p) => p.id) });
  const known = new Set(evidence.map((e) => e.id));
  const unbacked = positions.filter((p) => p.status === "assessed" && p.evidence_ids.some((id) => !known.has(id)));
  if (unbacked.length) reasons.push({ code: "evidence_missing", ids: unbacked.map((p) => p.id) });
  const stale = evidence.filter((e) => e.status === "stale");
  if (stale.length && input.mode !== "historical") reasons.push({ code: "evidence_stale", ids: stale.map((e) => e.id) });
  const missingLT = positions.filter((p) => p.kind === "collateral" && p.status === "assessed" && p.section === "lending" && !isDecimal(p.liquidation_threshold));
  if (missingLT.length) reasons.push({ code: "missing_required_input", field: "liquidation_threshold", ids: missingLT.map((p) => p.id) });
  if (!positions.length) reasons.push({ code: "empty_book" });

  let state;
  if (withheld) state = "withheld";
  else if (input.mode === "historical") state = "historical";
  else if (reasons.length) state = "exceptions_only";
  else state = "complete";
  return { state, reasons };
}
