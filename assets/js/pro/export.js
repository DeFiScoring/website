// assets/js/pro/export.js
// ----------------------------------------------------------------------------
// Local PDF (print), CSV and JSON from one preview model (#778). Everything
// is rendered in the browser from the exact preview that was shown; nothing
// is uploaded and nothing remote is referenced (no fonts, logos, trackers or
// renderers). Contract: docs/data-contracts/report-revision.md ("Exports").
//
//   filenameFor(model, ext)      "defiscoring-report-<cutoff day>-<digest 12>.<ext>" — no personal ids
//   toJSON(model)                schema "report-export/1", pretty, UTF-8
//   toCSV(model)                 typed rows, RFC 4180 quoting, formula-safe text cells
//   parseCSV(text)               independent re-import used by tests and the UI check
//   toPrintHTML(model)           self-contained document; @page A4/Letter; repeating headers;
//                                dates and states in words, where CSV and JSON keep the codes
//   deliver(env, { name, mime, text })  → { outcome: downloaded|requested|cancelled|blocked|unsupported }
//   verifyExport(text)           portable check (#870): JSON and CSV carry a seal over their own
//                                content, so an edit or a cut-off file is detected offline
// ----------------------------------------------------------------------------

import { isDecimal, canonicalJson, sha256Hex } from "./canon.js";
import { capital, codeText, dateText, knownCode, uncapital } from "./readable.js";

export const INTEGRITY_SCHEMA = "export-integrity/1";

export const EXPORT_SCHEMA = "report-export/1";
export const CSV_COLUMNS = Object.freeze([
  "record_type", "section", "id", "kind", "chain", "asset", "status", "reason",
  "value", "currency", "unit", "quantity", "unit_scale", "as_of", "coverage", "detail", "revision_digest", "account",
]);

export function filenameFor(model, ext) {
  const day = (model.cutoff || "").slice(0, 10).replace(/[^0-9-]/g, "") || "undated";
  const dig = (model.revision_digest || "").replace(/^sha256:/, "").slice(0, 12).replace(/[^0-9a-f]/g, "");
  const kind = model.output_mode === "standard" ? "report" : model.output_mode.replace(/_/g, "-");
  return `defiscoring-${kind}-${day}-${dig}.${ext}`;
}

function assertExportable(model) {
  if (!model || model.schema !== "report-preview/1") throw new TypeError("export needs a report-preview/1 model");
  if (model.status !== "ready" && model.status !== "withheld") throw new TypeError(`preview status ${model.status} cannot be exported`);
}

export function toJSON(model) {
  assertExportable(model);
  model = layoutScope(model);
  const out = {
    schema: EXPORT_SCHEMA,
    revision_id: model.revision_id, revision_digest: model.revision_digest, parent_revision: model.parent_revision,
    output_mode: model.output_mode, output_label: model.output_label,
    audience: model.audience, currency: model.currency, fx: model.fx,
    // Every `value` is a full amount in `currency`; the display unit only scales the `display` text.
    unit: "1", display_unit: model.unit,
    cutoff: model.cutoff, observed_at: model.observed_at, mode: model.mode,
    title: model.title, period: model.period, ...(model.simulated ? { simulated: model.simulated } : {}),
    model: model.model, methods: model.methods, policy_versions: model.policy_versions,
    coverage: model.coverage, qualifications: model.qualifications,
    sections: model.sections.map((s) => s.id),
    omitted_sections: (model.omitted_sections || []).map((s) => ({ id: s.id, reason: s.reason })),
    positions: model.positions, subtotals: model.subtotals, scenarios: model.scenarios,
    exclusions: model.exclusions, notes: model.notes.map((n) => ({ ...n, kind: "commentary" })), redactions: model.redactions,
    disclosures: model.disclosures.map((d) => d.text),
  };
  if (model.account_subtotals?.length) out.account_subtotals = model.account_subtotals;
  if (model.wallet_scope) out.wallet_scope = model.wallet_scope;
  if (model.consolidated_exposure) out.consolidated_exposure = model.consolidated_exposure;
  if (model.sources) out.sources = model.sources;
  if (model.flows) out.flows = model.flows;
  if (model.commentary) out.commentary = { ...model.commentary, origin: originOf(model.commentary) };
  if (model.commentary_refusal) out.commentary_omitted = model.commentary_omitted;
  if (model.attachments?.length) { out.attachments = model.attachments; out.attachments_basis = model.attachments_basis || { currency: model.currency, unit: "1" }; }
  if (model.left_out.length) out.left_out_by_layout = model.left_out;
  // Seal over the whole export (#870), written last so a truncated file loses it.
  out.integrity = { schema: INTEGRITY_SCHEMA, content_digest: "sha256:" + sha256Hex(canonicalJson(out)) };
  return JSON.stringify(out, null, 2) + "\n";
}

/** An accepted explanation is AI text. A preview made before the field existed has none, and says so too. */
const originOf = (commentary) => commentary.origin || "ai_generated";

/**
 * Section scope (S35). Every format carries only what the layout shows, so
 * PDF, CSV and JSON agree with the on-screen preview. Data whose section is
 * not in the layout is left out of all three and named in `left_out`, so an
 * empty list never reads as "nothing held". Identity (revision, digest,
 * sources) is not scoped: it is in every file.
 */
export const SECTION_SCOPE = Object.freeze([
  { data: "positions", section: "exposure" }, { data: "subtotals", section: "exposure" },
  { data: "consolidated_exposure", section: "exposure" },
  { data: "account_subtotals", section: "exposure" }, { data: "flows", section: "exposure" },
  { data: "baseline_loans", section: "loans" }, { data: "stress_scenarios", section: "scenarios" },
  { data: "exclusions", section: "coverage" }, { data: "notes", section: "notes" }, { data: "commentary", section: "notes" },
]);
export function layoutScope(model) {
  if (model.scoped) return model;
  const shown = new Set((model.sections || []).map((s) => s.id));
  const has = (d) => {
    const v = d === "baseline_loans" ? model.scenarios.filter((s) => s.id === "baseline") : d === "stress_scenarios" ? model.scenarios.filter((s) => s.id !== "baseline") : model[d];
    return Array.isArray(v) ? v.length > 0 : v != null;
  };
  const left_out = SECTION_SCOPE.filter((x) => !shown.has(x.section) && has(x.data)).map((x) => ({ data: x.data, section: x.section }));
  const out = (sec) => !shown.has(sec);
  return {
    ...model, scoped: true, left_out,
    positions: out("exposure") ? [] : model.positions,
    subtotals: out("exposure") ? [] : model.subtotals,
    account_subtotals: out("exposure") ? [] : model.account_subtotals,
    consolidated_exposure: out("exposure") ? null : model.consolidated_exposure,
    flows: out("exposure") ? null : model.flows,
    scenarios: model.scenarios.filter((s) => !out(s.id === "baseline" ? "loans" : "scenarios")),
    exclusions: out("coverage") ? [] : model.exclusions,
    notes: out("notes") ? [] : model.notes,
    commentary: out("notes") ? null : model.commentary,
  };
}

/* ---------------- CSV ---------------- */

/** Text that a spreadsheet would treat as a formula is prefixed with '. Decimals are left as numbers. */
export function csvCell(v) {
  if (v == null) return "";
  let s = String(v);
  if (!isDecimal(s) && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

export function toCSV(model) {
  assertExportable(model);
  model = layoutScope(model);
  const rows = [CSV_COLUMNS];
  const R = (o) => rows.push(CSV_COLUMNS.map((c) => o[c] ?? null));
  // Values are full amounts, never scaled, so the row unit is always 1 (a "1000" here would be read as ×1000).
  const base = { currency: model.currency, unit: "1", revision_digest: model.revision_digest };
  R({ ...base, record_type: "meta", id: "output_mode", detail: model.output_label, status: model.output_mode, as_of: model.cutoff });
  if (model.simulated) R({ ...base, record_type: "meta", id: "simulated", detail: model.simulated });
  R({ ...base, record_type: "meta", id: "title", detail: model.title });
  R({ ...base, record_type: "meta", id: "period", detail: model.period });
  R({ ...base, record_type: "meta", id: "model", detail: `${model.model.id}@${model.model.version}`, as_of: model.observed_at });
  for (const m of model.methods || []) R({ ...base, record_type: "meta", id: `method:${m.id}`, detail: m.version });
  R({ ...base, record_type: "meta", id: "coverage", coverage: model.coverage.label });
  if (model.omitted_sections?.length) R({ ...base, record_type: "meta", id: "omitted_sections", detail: model.omitted_sections.map((s) => `${s.id} (${s.reason})`).join("; ") });
  if (model.left_out.length) R({ ...base, record_type: "meta", id: "left_out_by_layout", detail: model.left_out.map((x) => `${x.data} (${x.section})`).join("; ") });
  if (model.unit !== "1") R({ ...base, record_type: "meta", id: "display_unit", detail: model.unit });
  for (const q of model.qualifications || []) R({ ...base, record_type: "meta", id: `qualification:${q.code}`, reason: q.field || q.currency || null, detail: (q.ids || []).join(" ") });
  if (model.redactions?.length) R({ ...base, record_type: "meta", id: "redactions", detail: model.redactions.join(" ") });
  if (model.fx) R({ ...base, record_type: "meta", id: "fx", detail: model.fx.rate, as_of: model.fx.as_of });
  if (model.wallet_scope) {
    for (const [status, value] of Object.entries(model.wallet_scope.counts)) R({ ...base, record_type: "wallet_scope", id: status, value });
    for (const wallet of model.wallet_scope.accounts) R({ ...base, record_type: "wallet_alias", id: wallet.alias, status: wallet.state });
  }
  for (const p of model.positions) {
    R({ ...base, record_type: "position", section: p.section, id: p.id, kind: p.kind, chain: p.chain, asset: p.asset,
      status: p.status, reason: p.reason, value: p.value ? p.value.value : null, quantity: p.quantity, unit_scale: p.unit_scale, as_of: p.observed_at, account: p.account,
      detail: p.evidence_ids.join(" ") });
  }
  for (const s of model.subtotals) {
    R({ ...base, record_type: "subtotal", section: s.section, kind: s.kind, value: s.value ? s.value.value : null, coverage: s.coverage.label });
  }
  for (const a of model.account_subtotals || []) {
    R({ ...base, record_type: "account_subtotal", id: a.account, account: a.account, kind: "holdings", value: a.holdings ? a.holdings.value : null, coverage: a.coverage });
    R({ ...base, record_type: "account_subtotal", id: a.account, account: a.account, kind: "debt", value: a.debt ? a.debt.value : null, coverage: a.coverage });
  }
  if (model.consolidated_exposure) for (const [kind, value] of Object.entries(model.consolidated_exposure)) {
    R({ ...base, record_type: "consolidated_exposure", kind, value: value?.value });
  }
  if (model.sources) {
    for (const f of ["membership_version", "snapshot_hash", "view_hash", "job_id", "policy_revision", "view_status"]) R({ ...base, record_type: "source", id: f, detail: model.sources[f], as_of: model.sources.cutoff });
    for (const m of model.sources.missing_partitions || []) R({ ...base, record_type: "source", id: m.ref, kind: m.kind, status: "unread", reason: m.reason, as_of: model.sources.cutoff });
  }
  if (model.flows) {
    for (const [k, n] of Object.entries(model.flows.counts)) R({ ...base, record_type: "flow_count", id: k, quantity: String(n) });
    for (const e of model.flows.economic) {
      R({ ...base, record_type: "flow", id: e.id, kind: e.kind, asset: e.gave.asset, quantity: e.gave.amount, status: "economic",
        detail: `received=${e.received.amount ?? "withheld"} ${e.received.asset};hops=${e.hops ?? ""}${e.accounts ? `;gave_from=${e.accounts.gave};received_by=${e.accounts.received}` : ""}${e.venue_detail ? `;venue_pool_leg_inputs=${e.venue_detail.pool_leg_inputs_total} (${e.venue_detail.note})` : ""}${e.evidence?.length ? `;evidence=${e.evidence.join(" ")}` : ""}` });
    }
    for (const c of model.flows.costs || []) R({ ...base, record_type: "flow", id: c.ref, kind: c.kind, asset: c.asset, quantity: c.amount, status: "cost" });
    for (const u of model.flows.unresolved) R({ ...base, record_type: "flow", id: u.ref, status: "unresolved", reason: u.reason });
    for (const q of model.flows.quarantine) R({ ...base, record_type: "flow", id: q.ref, status: "quarantined", reason: q.reason });
  }
  for (const sc of model.scenarios) {
    if (sc.accounts) R({ ...base, record_type: "scenario_assumption", section: sc.id, id: sc.label,
      detail: `${sc.assumptions} Wallets: ${sc.accounts.join(", ")}` });
    for (const m of sc.markets) {
      R({ ...base, record_type: "scenario", section: sc.id, id: m.account ? `${m.account} · ${m.market}` : m.market, status: m.status, reason: m.reason,
        value: m.buffer ? m.buffer.value : null, coverage: m.coverage, account: m.account,
        detail: `shock=${sc.shock};ltv=${m.ltv ?? ""};health_factor=${m.health_factor ?? ""};breach=${m.breach}` });
    }
  }
  for (const x of model.exclusions) R({ ...base, record_type: "exclusion", id: x.position_id, status: x.status, reason: x.reason, account: x.account });
  // Attached rows carry their own basis: frozen values are never converted or scaled (#783, #784).
  const abase = { ...base, ...(model.attachments_basis || {}) };
  for (const a of model.attachments || []) {
    const base = abase;
    R({ ...base, record_type: "attachment", section: a.section, id: a.id, kind: a.kind, as_of: a.as_of, detail: a.title, reason: a.source_route });
    a.rows.forEach((r, i) => R({ ...base, record_type: "attachment_row", section: a.section, id: `${a.id}#${i + 1}`, kind: a.kind,
      status: r.state, reason: r.reason, value: isDecimal(r.value || "") ? r.value : null, as_of: r.at || a.as_of,
      detail: `${r.label}${r.value != null && !isDecimal(r.value) ? `: ${r.value}` : ""}${r.evidence_id ? `;evidence=${r.evidence_id}` : ""}` }));
    for (const n of a.notes) R({ ...base, record_type: "attachment_note", section: a.section, id: a.id, detail: n });
  }
  for (const n of model.notes) R({ ...base, record_type: "note", id: n.id, kind: "commentary", detail: n.text });
  if (model.commentary) R({ ...base, record_type: "commentary", id: model.commentary.id, kind: model.commentary.method, detail: model.commentary.text, reason: `origin=${originOf(model.commentary)};evidence=${model.commentary.evidence_ids.join(" ")};accepted=${model.commentary.accepted_receipt}` });
  if (model.commentary_refusal) R({ ...base, record_type: "meta", id: "commentary_omitted", reason: model.commentary_omitted, detail: model.commentary_refusal });
  for (const d of model.disclosures) R({ ...base, record_type: "disclosure", id: d.id, detail: d.text });
  const body = rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  // Closing seal row (#870): row count and digest of every line above it. A cut-off file has no seal.
  const seal = CSV_COLUMNS.map((c) => (c === "record_type" ? "integrity" : c === "id" ? "end" : c === "detail" ? `rows=${rows.length - 1};sha256=${sha256Hex(body)}` : c === "revision_digest" ? model.revision_digest : c === "currency" ? model.currency : c === "unit" ? "1" : null));
  return "\ufeff" + body + seal.map(csvCell).join(",") + "\r\n";
}

/** RFC 4180 parser, written independently of toCSV. Strips a BOM; undoes the formula guard. */
export function parseCSV(text) {
  const src = text.replace(/^﻿/, "");
  const rows = [];
  let row = [], cell = "", q = false, quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (ch === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') { q = true; quoted = true; }
    else if (ch === ",") { row.push(cell); cell = ""; quoted = false; }
    else if (ch === "\r" && src[i + 1] === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; i++; quoted = false; }
    else if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; quoted = false; }
    else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] === "" ? null : (r[i] ?? null)])));
}

/**
 * Verify a JSON or CSV export offline (#870). Returns { ok, kind, reason? }:
 * reason is "truncated" when the seal or the file end is missing, and
 * "modified" when the content no longer matches its seal.
 */
export function verifyExport(text) {
  if (typeof text !== "string" || !text.length) return { ok: false, kind: null, reason: "empty" };
  const src = text.replace(/^\ufeff/, "");
  if (src.trimStart().startsWith("{")) {
    let doc;
    try { doc = JSON.parse(src); } catch { return { ok: false, kind: "json", reason: "truncated" }; }
    const { integrity, ...content } = doc || {};
    if (!integrity || integrity.schema !== INTEGRITY_SCHEMA) return { ok: false, kind: "json", reason: "truncated" };
    let digest;
    try { digest = "sha256:" + sha256Hex(canonicalJson(content)); } catch { return { ok: false, kind: "json", reason: "modified" }; }
    return digest === integrity.content_digest ? { ok: true, kind: "json", revision_digest: content.revision_digest } : { ok: false, kind: "json", reason: "modified" };
  }
  if (!src.endsWith("\r\n")) return { ok: false, kind: "csv", reason: "truncated" };
  const cut = src.lastIndexOf("\r\n", src.length - 3);
  if (cut < 0) return { ok: false, kind: "csv", reason: "truncated" };
  const body = src.slice(0, cut + 2), last = src.slice(cut + 2);
  const sealRow = parseCSV(CSV_COLUMNS.join(",") + "\r\n" + last)[0] || {};
  const m = /^rows=(\d+);sha256=([0-9a-f]{64})$/.exec(sealRow.detail || "");
  if (sealRow.record_type !== "integrity" || !m) return { ok: false, kind: "csv", reason: "truncated" };
  const dataRows = parseCSV(body).length;
  if (sha256Hex(body) !== m[2] || dataRows !== Number(m[1])) return { ok: false, kind: "csv", reason: "modified" };
  return { ok: true, kind: "csv", rows: dataRows, revision_digest: sealRow.revision_digest };
}

/* ---------------- print ---------------- */

const LEFT_OUT_LABEL = { positions: "holdings", subtotals: "subtotals", consolidated_exposure: "consolidated exposure", account_subtotals: "account subtotals", flows: "flows",
  baseline_loans: "loans at the cutoff", stress_scenarios: "stress scenarios", exclusions: "coverage exceptions", notes: "notes", commentary: "explanation" };

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// A short number or exact ratio in an attached table never wraps mid-value (#783, #784).
const SHORT_NUMBER = /^-?\d{1,15}(\.\d{1,12})?(\/\d{1,15})?$/;

const STATE = { assessed: "Assessed", missing: "No value", excluded: "Excluded", unsupported: "Not covered", computed: "Computed", no_debt: "No debt", withheld: "Withheld" };
export const stateText = (code) => (Object.hasOwn(STATE, code) ? STATE[code] : codeText(code));

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
/** The cells of one attached row as the document prints them, in column order. */
export const attachedRowText = (r) => ({
  // A value is a figure, a sentence, a time, an id or a stored code. An id stays
  // as it is stored, so that it can be found in the other files.
  label: r.label, value: r.value == null ? "—" : dateText(/_/.test(r.value) && (r.label === "Original event" || knownCode(r.value)) ? codeText(r.value) : r.value), state: stateText(r.state ?? ""),
  at: dateText(r.at ?? ""), evidence_id: r.evidence_id ?? "", reason: codeText(r.reason ?? ""),
});

/** What keeps a revision from being complete, each in words. */
export function qualificationText(q, total) {
  const n = (q.ids || []).length;
  switch (q.code) {
    case "positions_not_assessed": return total ? `${n} of ${count(total, "position", "positions")} ${n === 1 ? "has" : "have"} no value` : `${count(n, "position has", "positions have")} no value`;
    case "evidence_missing": return `${count(n, "position cites", "positions cite")} evidence that is not in this report`;
    case "evidence_stale": return `${count(n, "source reading was", "source readings were")} out of date`;
    case "evidence_retracted": return `${count(n, "source reading was", "source readings were")} withdrawn`;
    case "cutoff_incompatible": return `${count(n, "reading is", "readings are")} dated after the cutoff`;
    case "fx_unknown": return `there is no usable exchange rate for ${q.currency}`;
    case "missing_required_input": return q.field === "liquidation_threshold" ? `${count(n, "collateral position has", "collateral positions have")} no liquidation threshold` : `${uncapital(codeText(q.field || "an input"))} is missing`;
    case "empty_book": return "the portfolio holds no positions";
    default: return uncapital(codeText(q.code));
  }
}
/** Why the document is not a complete book, or "" when it does not claim to be partial. */
function partialReason(model) {
  if (model.output_mode !== "exceptions_only") return "";
  const why = model.qualifications.map((q) => qualificationText(q, model.coverage.total));
  return why.length ? `Why exceptions only: ${why.join("; ")}.` : `Why exceptions only: this layout lists exceptions and leaves out the holdings. All positions have a value.`;
}

export function toPrintHTML(model) {
  assertExportable(model);
  // Named beside a coverage exception even where the layout leaves the holdings out.
  const assetOf = new Map(model.positions.map((p) => [p.id, p.asset]));
  model = layoutScope(model);
  const size = model.paper === "Letter" ? "Letter" : "A4";
  const v = (x) => (x ? esc(x.display) : '<span class="na">not valued</span>');
  // A cell of ordinary words keeps them whole on paper; a long id or name may still break anywhere.
  const td = (text, cls = "") => {
    const t = String(text ?? ""), c = [cls, t.split(/[\s-]+/).every((w) => w.length <= 18) ? "w" : ""].filter(Boolean).join(" ");
    return `<td${c ? ` class="${c}"` : ""}>${esc(t)}</td>`;
  };
  const name = (t) => (String(t).length <= 18 ? `<span class="n">${esc(t)}</span>` : esc(t));
  // Tables too wide for a phone or the split view: each row becomes a card with its column names.
  const wide = {};
  const table = (cls, caption, heads, rows, cols = "") => {
    wide[cls] = heads;
    // A figure of 19 characters or more: smaller type, and on a phone a line of its own. It is never cut or split.
    const dense = />-?[\d.]{19,}[ <]/.test(rows) ? " dense" : "";
    return `<table class="wide ${cls}${dense}"><caption>${caption}</caption>${cols}<thead><tr>${heads.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table>`;
  };
  const cardCss = () => Object.entries(wide).flatMap(([cls, heads]) => heads.map((h, i) => `  .${cls} td:nth-child(${i + 1})::before{content:"${h}"}`)).join("\n");
  const sec = {};
  sec.summary = `<p><strong>${esc(model.output_label)}</strong>. Coverage: ${esc(model.coverage.label)}.</p>`;
  const scope = model.wallet_scope;
  const walletHeader = scope ? `<p>Wallet scope: ${scope.counts.included} included · ${scope.counts.excluded} excluded · ${scope.counts.unread} unread.</p>
    <p>${scope.accounts.map((a) => `${esc(a.alias)} · ${esc(a.state)}`).join(" / ")}</p>` : "";
  const byWallet = model.positions.some((p) => p.account);
  const byChain = !byWallet || model.positions.some((p) => p.chain);
  const posRows = model.positions.map((p) => `<tr>${td(p.id, "id")}${byWallet ? td(p.account) : ""}${td(p.kind)}${byChain ? td(p.chain) : ""}${td(p.asset)}${td(stateText(p.status) + (p.reason ? `: ${uncapital(codeText(p.reason))}` : ""))}<td class="num">${v(p.value)}</td>${td(dateText(p.observed_at))}</tr>`).join("");
  sec.exposure = `${table(byWallet ? "by-wallet" : "positions", `Positions (${esc(model.coverage.label)})`, ["ID", ...(byWallet ? ["Wallet"] : []), "Kind", ...(byChain ? ["Chain"] : []), "Asset", "Status", "Value", "Observed"], posRows)}
${table("subtotals", "Subtotals with coverage", ["Section", "Kind", "Assessed value", "Coverage"], model.subtotals.map((s) => `<tr>${td(s.section)}${td(s.kind)}<td class="num">${v(s.value)}</td>${td(s.coverage.label)}</tr>`).join(""))}`;
  const acctRows = model.account_subtotals || [];
  if (model.consolidated_exposure) sec.exposure += `<p>Consolidated assessed holdings ${v(model.consolidated_exposure.holdings)} · known debt ${v(model.consolidated_exposure.debt)}.</p>`;
  if (acctRows.length) sec.exposure += table("accounts", "By account (accounts are never netted)", ["Account", "Holdings assessed", "Debt assessed", "Coverage"], acctRows.map((a) => `<tr>${td(a.account)}<td class="num">${v(a.holdings)}</td><td class="num">${v(a.debt)}</td>${td(a.coverage)}</tr>`).join(""));
  if (model.flows) {
    const f = model.flows;
    sec.exposure += `${table("flows", "Flows: what you gave and received (venue legs are detail, not volume)", ["Transaction", "Gave", "Received", "Venue detail"], f.economic.map((e) => `<tr><td class="id">${esc(e.id)}</td><td class="num"><span class="n">${esc(e.gave.amount ?? "withheld")}</span> ${name(e.gave.asset)}${e.accounts ? `<br>${name(e.accounts.gave)}` : ""}</td><td class="num"><span class="n">${esc(e.received.amount ?? "withheld")}</span> ${name(e.received.asset)}${e.accounts ? `<br>${name(e.accounts.received)}` : ""}</td>${td(e.venue_detail ? `${e.hops ?? ""} hops; pool-leg inputs ${e.venue_detail.pool_leg_inputs_total} — ${e.venue_detail.note}` : "—")}</tr>`).join("") || '<tr><td colspan="4">None</td></tr>')}
<p>Internal transfers ${f.counts["internal"]} · contributions ${f.counts.contributions} · withdrawals ${f.counts.withdrawals} · unresolved ${f.counts.unresolved} · quarantined ${f.counts.quarantined}</p>${[...f.unresolved.map((u) => ["Unresolved", u]), ...f.quarantine.map((q) => ["Quarantined", q])].length ? `<ul>${[...f.unresolved.map((u) => ["Unresolved", u]), ...f.quarantine.map((q) => ["Quarantined", q])].map(([t, x]) => `<li>${t} <span class="id">${esc(x.ref)}</span>: ${esc(codeText(x.reason))}</li>`).join("")}</ul>` : ""}`;
    sec.exposure += f.costs?.length ? `<ul>${f.costs.map((c) => `<li>Cost <span class="id">${esc(c.ref)}</span>: ${esc(c.amount ?? "withheld")} ${esc(c.asset)} (${esc(c.kind)})</li>`).join("")}</ul>` : "";
  }
  const hasAcct = model.scenarios.some((sc) => sc.markets.some((m) => m.account));
  const scenRows = (list) => list.map((sc) => sc.markets.map((m) => `<tr>${td(sc.label)}${td(sc.shock)}${hasAcct ? td(m.account) : ""}${td(m.market)}${td(m.ltv ?? "—")}${td(m.health_factor_display)}<td class="num">${v(m.buffer)}</td>${td(m.breach ? "Breach" : m.at_threshold ? "At threshold" : stateText(m.status))}${td(m.coverage)}</tr>`).join("")).join("");
  const loanColumns = hasAcct ? `<colgroup>${[15, 7, 14, 13, 9, 10, 13, 10, 9].map((width) => `<col style="width:${width}%">`).join("")}</colgroup>` : "";
  const scenTable = (caption, list, none = "No lending positions") => table(hasAcct ? "scoped-loans" : "loans", caption, ["Scenario", "Shock", ...(hasAcct ? ["Account"] : []), "Market", "LTV", "Health factor", "Buffer", "State", "Coverage"], scenRows(list) || `<tr><td colspan="${hasAcct ? 9 : 8}">${none}</td></tr>`, loanColumns);
  sec.loans = scenTable("Loans at the cutoff", model.scenarios.filter((s) => s.id === "baseline"));
  const stress = model.scenarios.filter((s) => s.id !== "baseline");
  sec.scenarios = scenTable("Scenarios (assumption: in-scope collateral values × (1 + shock); debt and liquidation thresholds unchanged)", stress, stress.length ? undefined : "This report has no stress scenarios");
  sec.scenarios += model.scenarios.filter((s) => s.accounts).map((s) => `<p>${esc(s.label)} · ${esc(s.accounts.join(", "))}. ${esc(s.assumptions)}</p>`).join("");
  sec.coverage = `${table("exceptions", "Coverage exceptions", ["Position", "Asset", "Status", "Reason"], model.exclusions.map((x) => `<tr><td class="id">${esc(x.position_id)}${x.account ? `<br>${esc(x.account)}` : ""}</td>${td(assetOf.get(x.position_id) || "—")}${td(stateText(x.status))}${td(codeText(x.reason))}</tr>`).join("") || '<tr><td colspan="4">None</td></tr>')}
${model.qualifications.length ? `<ul>${model.qualifications.map((q) => `<li>${esc(capital(qualificationText(q, model.coverage.total)))}${q.ids ? ": " + esc(q.ids.join(", ")) : ""}</li>`).join("")}</ul>` : ""}`;
  const ab = model.attachments_basis;
  const basisNote = ab && (ab.currency !== model.currency || ab.unit !== model.unit)
    ? ` · values as frozen in ${esc(ab.currency)}, unit ${esc(ab.unit)}: not converted to ${esc(model.currency)}${model.unit !== "1" ? ` or scaled to unit ${esc(model.unit)}` : ""}`
    : "";
  const attached = (section) => (model.attachments || []).filter((a) => a.section === section).map((a) => `<div class="attached"><h3>${esc(a.title)}</h3>
<p class="tag">Attached section, as of ${esc(dateText(a.as_of))}${a.source_route ? ` · from ${esc(a.source_route)}` : ""} · frozen in this revision${basisNote}</p>
${table("annex", esc(a.title), ["Item", "Value", "State", "Time", "Evidence", "Reason"], a.rows.map((r) => [r, attachedRowText(r)]).map(([r, t]) => `<tr>${td(t.label)}<td${SHORT_NUMBER.test(r.value ?? "") ? ' class="num"' : ""}>${esc(t.value)}</td>${td(t.state)}${td(t.at)}<td class="id">${esc(t.evidence_id)}</td>${td(t.reason)}</tr>`).join(""))}
${a.notes.length ? `<ul>${a.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}</div>`).join("");
  // R15/R16 sections (#783, #784) attached to the exposure section, after the book's own tables.
  sec.exposure += attached("exposure");
  sec.incidents = attached("incidents") || `<p>Incidents recorded in this revision: ${model.qualifications.filter((q) => q.code === "evidence_retracted").length ? "evidence retracted (see coverage)" : "none"}.</p>`;
  const explain = model.commentary ? `<div class="commentary"><p class="tag">AI-generated text, not written by the author of this report</p><p class="tag">Explanation — not a computed figure. Method ${esc(model.commentary.method)}; evidence ${esc(model.commentary.evidence_ids.join(", "))}; accepted ${esc(model.commentary.accepted_receipt)}</p><p class="note">${esc(model.commentary.text)}</p></div>` : model.commentary_refusal ? `<p class="omitted">${esc(model.commentary_refusal)}</p>` : "";
  const shareableNotes = model.notes.filter((note) => note.visibility === "recipient");
  const privateNotes = model.notes.length - shareableNotes.length;
  sec.notes = explain + (shareableNotes.length ? `<div class="commentary"><p class="tag">Commentary — not a computed figure</p>${shareableNotes.map((n) => `<p class="note">${esc(n.text)}</p>`).join("")}</div>` : explain || privateNotes ? "" : "<p>No notes included.</p>")
    + (privateNotes ? `<p class="omitted">${privateNotes === 1 ? "1 private note is" : `${privateNotes} private notes are`} left out of the printed report. Your own CSV and JSON files include ${privateNotes === 1 ? "it" : "them"}.</p>` : "");
  sec.methodology = `<p>Model ${esc(model.model.id)} ${esc(model.model.version)}; methods ${model.methods.map((m) => esc(m.id + " " + m.version)).join(", ") || "none listed"}. Health factor = Σ(collateral × liquidation threshold) ÷ debt; buffer = Σ(collateral × liquidation threshold) − debt.</p>`;
  const src = model.sources;
  sec.appendix = attached("appendix") + `<p class="id">Revision ${esc(model.revision_id)}<br>Digest ${esc(model.revision_digest)}${model.parent_revision ? `<br>Parent ${esc(model.parent_revision)}` : ""}</p>${src ? `<table><caption>Source basis (one membership revision, one cutoff)</caption><tbody><tr><th>Membership version</th><td>${esc(src.membership_version)}</td></tr><tr><th>Snapshot</th><td class="id">${esc(src.snapshot_hash)}</td></tr><tr><th>View</th><td class="id">${esc(src.view_hash)} (${esc(uncapital(codeText(src.view_status)))})</td></tr><tr><th>Cutoff</th><td>${esc(dateText(src.cutoff))}</td></tr><tr><th>Policy</th><td>${esc(src.policy_revision)}</td></tr>${(src.missing_partitions || []).map((m) => `<tr><th>Unread ${esc(m.kind)}</th><td><span class="id">${esc(m.ref)}</span>: ${esc(uncapital(codeText(m.reason)))}</td></tr>`).join("")}</tbody></table>` : ""}`;
  const body = model.status === "withheld"
    ? `<p class="withheld">This revision is withheld: ${esc(model.qualifications.map((q) => qualificationText(q, model.coverage.total)).join("; "))}. No figures are printed.</p>`
    : model.sections.map((s) => `<section><h2>${esc(s.label)}</h2>${sec[s.id] || ""}</section>`).join("");
  const why = partialReason(model);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(model.title)} — ${esc(dateText(model.period))}</title>
<style>
@page{size:${size};margin:16mm 14mm 18mm}
body{font:10.5pt/1.45 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:#111;margin:0}
header.run{border-bottom:1px solid #999;padding-bottom:6px;margin-bottom:10px}
h1{font-size:16pt;margin:0 0 4px}h2{font-size:12pt;margin:16px 0 6px;break-after:avoid}
table{width:100%;border-collapse:collapse;margin:6px 0 10px;table-layout:auto}
thead{display:table-header-group}tr{break-inside:avoid}tbody tr:first-child{break-before:avoid}
th,td{border:1px solid #bbb;padding:3px 5px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.by-wallet,.by-wallet .id{font-size:8pt}
.loans,.scoped-loans{font-size:9pt}.scoped-loans td.num{white-space:normal}
/* Alternate digits and hyphens reach a PDF as private codes that some readers cannot turn back into figures. */
@media print{body{font-variant-ligatures:none}td.num{font-variant-numeric:normal}}
@media screen{body{margin:12px}}
@media screen and (max-width:700px){
  .wide,.wide tbody,.wide caption{display:block}
  .wide thead{position:absolute;width:1px;height:1px;clip-path:inset(50%)}
  .wide colgroup{display:none}
  .wide tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));margin-block:5px 10px}
  .wide td,.wide td.num{display:block;text-align:left;white-space:normal}
  .wide td::before{display:block;font:600 9pt system-ui,sans-serif}
${cardCss()}
  .wide td[colspan],.dense td.num{grid-column:1/-1}.wide td[colspan]::before{content:none}
}
.id{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:9pt;overflow-wrap:anywhere}
th,.w,.scoped-loans .num,.dense .num{overflow-wrap:normal}
.dense td.num{white-space:normal}.flows td.num{white-space:normal;overflow-wrap:anywhere}.dense,.dense .id{font-size:8pt}.n{white-space:nowrap}
caption{break-after:avoid;text-align:left;font-weight:600;padding:2px 0}
.mode{display:inline-block;border:2px solid #111;padding:2px 6px;font-weight:700}
.na{font-style:italic}.commentary{border-left:3px solid #777;padding-left:8px}.tag{font-size:9pt;font-weight:600}
.note{white-space:pre-wrap;overflow-wrap:anywhere}
${model.logo_placeholder ? ".logo{float:right;box-sizing:border-box;width:38mm;height:14mm;margin:0 0 6px 10px;border:1px dashed;display:grid;place-items:center;font-size:9pt}\n" : ""}footer.disc{border-top:1px solid #999;margin-top:14px;padding-top:6px;font-size:9pt;break-inside:avoid}
</style></head><body>
<header class="run">${model.logo_placeholder ? '<div class="logo">Logo space</div>' : ""}<h1>${esc(model.title)}</h1>
<p><span class="mode">${esc(model.output_label)}</span></p>${model.simulated ? `<p class="tag">${esc(model.simulated)}</p>` : ""}
${why ? `<p class="why">${esc(why)}</p>` : ""}
${model.left_out.length ? `<p class="omitted" data-left-out="${esc(model.left_out.map((x) => x.data).join(" "))}">Not in this report's layout, so left out of every format: ${model.left_out.map((x) => `${esc(LEFT_OUT_LABEL[x.data])} (${esc(x.section)} section)`).join(", ")}.</p>` : ""}
${model.omitted_sections?.length ? `<p class="omitted">Sections omitted from this report: ${model.omitted_sections.map((s) => `${esc(s.label)} (${s.reason === "notes_turned_off" ? "notes turned off" : "not included"})`).join(", ")}.</p>` : ""}
<p>Period ${esc(dateText(model.period))} · Cutoff ${esc(dateText(model.cutoff))} · Observed ${esc(dateText(model.observed_at))} · Currency ${esc(model.currency)}${model.unit !== "1" ? ` (unit ${esc(model.unit)})` : ""}${model.fx ? ` · FX ${esc(model.fx.rate)} as of ${esc(dateText(model.fx.as_of))}` : ""} · Mode ${model.simulated ? "simulated sample" : esc(model.mode)}</p>
${walletHeader}${model.redactions?.length ? `<p class="omitted">${model.redactions.length} ${model.redactions.length === 1 ? "field is" : "fields are"} withheld from this audience.</p>` : ""}</header>
<main>${body}</main>
<footer class="disc"><h2>Disclosures</h2><ul>${model.disclosures.map((d) => `<li>${esc(d.text)}</li>`).join("")}</ul>
<p class="id">Verification: revision ${esc(model.revision_id)} · ${esc(model.revision_digest)}</p></footer>
</body></html>`;
}

/* ---------------- delivery ---------------- */

export function browserDownload(name, mime, text) {
  return new Promise((resolve) => {
    try {
      const url = URL.createObjectURL(new Blob([text], { type: mime }));
      const a = Object.assign(document.createElement("a"), { href: url, download: name, rel: "noopener" });
      if (!("download" in a)) { URL.revokeObjectURL(url); resolve("blocked"); return; }
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      // A browser click requests a download; it cannot confirm a saved file.
      resolve("requested");
    } catch { resolve("blocked"); }
  });
}

/**
 * env = { download(name, mime, text) → Promise<"saved"|"requested"|"cancelled"|"blocked">, print?() }
 * Only "saved" counts as delivered. Anything else leaves the draft untouched
 * and offers the on-screen copy as the readable alternative.
 */
export async function deliver(env, { name, mime, text }) {
  if (!env || typeof env.download !== "function") return { outcome: "unsupported", delivered: false, alternative: "on_screen" };
  let r;
  try { r = await env.download(name, mime, text); } catch { r = "blocked"; }
  if (r === "saved") return { outcome: "downloaded", delivered: true };
  if (r === "requested") return { outcome: "requested", delivered: false, alternative: "on_screen" };
  return { outcome: r === "cancelled" ? "cancelled" : "blocked", delivered: false, alternative: "on_screen" };
}

export async function printReport(env, html) {
  if (!env || typeof env.print !== "function") return { outcome: "unsupported", delivered: false, alternative: "download_html" };
  try {
    const r = await env.print(html);
    return r === "printed" ? { outcome: "printed", delivered: true } : { outcome: "cancelled", delivered: false, alternative: "download_html" };
  } catch { return { outcome: "blocked", delivered: false, alternative: "download_html" }; }
}
