// worker/lib/risk/diligence-annex.js
// ----------------------------------------------------------------------------
// Validation S8 (#808): an optional institutional diligence annex for a
// reviewed exposure report.
//
// Facts are typed per asset kind and each carries subject, source, observed
// and effective dates, restriction, reviewer, verification state and recheck
// date. Missing and conflicting attributes stay explicit. A wrapper's name
// never implies enforceability, accounting treatment, investor protection or
// legal immunity: such statements are rejected unless a reviewed fact says
// exactly that. Unreviewed jurisdictional interpretations and rule mappings
// past their recheck date are suppressed.
//
// The PDF and the machine-readable package are rendered from one permitted
// annex. Restricted raw material is omitted and replaced by an explicit
// limitation. Corrections are linked versions; a historical annex presented
// as current is rejected. External use stays disabled until scope, source
// rights, intended-use review and an independent sign-off all pass. The core
// Pro report never depends on this module.
// Contract: docs/data-contracts/risk-diligence-annex.md.
// ----------------------------------------------------------------------------
import { canonicalJson, digestOf } from "../../../assets/js/pro/canon.js";

export const ANNEX_VERSION = "diligence-annex/1";
export const ASSET_KINDS = Object.freeze({
  native_asset: ["chain", "issuance_policy", "governance_role"],
  stablecoin: ["issuer", "reserve_composition", "redemption_access", "transfer_restrictions", "governance_role"],
  wrapped_claim: ["underlying", "custodian", "redemption_access", "transfer_restrictions"],
  lending_receipt: ["underlying", "market", "redemption_access", "transfer_restrictions"],
  tokenized_rwa: ["issuer", "legal_wrapper", "underlying", "redemption_access", "transfer_restrictions", "jurisdictional_interpretation"],
  governance_token: ["issuer", "legal_wrapper", "governance_role", "transfer_restrictions"],
});
export const FACT_FIELDS = Object.freeze(["subject", "attribute", "source", "observed_at", "effective_at", "restriction", "reviewer", "verification", "recheck_at"]);
export const VERIFICATION = Object.freeze(["verified", "unverified", "conflicting"]);
export const MODEL_KINDS = Object.freeze(["deterministic_reconciliation", "statistical_model", "ai_explanation"]);
// Text that would let a name or description imply a legal or accounting status (#808, S18-F11):
// enforceability, insolvency remoteness, investor protection, legal immunity or accounting treatment.
// A word list cannot be complete; it is applied to every string in a value, and the annex states
// that classification remains with the reviewer.
const LEGAL_IMPLICATION = new RegExp([
  "enforceab", "legally[- ]binding", "binding claim",
  "bankruptcy[- ]remote", "insolvency[- ]remote", "ring[- ]fenced", "creditor[- ]proof",
  "legal(?:ly)?[- ]immun", "immune from",
  "investor[- ]protect", "protected investors?", "deposit[- ]protect", "insured", "guaranteed",
  "accounting treatment", "off[- ]balance[- ]sheet", "cash[- ]equivalents?",
].map((t) => `\\b${t}`).join("|"), "i");
// Every string inside a value, however nested, so an object cannot carry an implication past the check.
const textOf = (v) => (v == null ? "" : typeof v === "string" ? v : typeof v === "object" ? Object.values(v).map(textOf).join(" ") : String(v));
const DATE_FIELDS = ["observed_at", "effective_at", "recheck_at"];

export function validateFact(kind, f) {
  const errs = [];
  // A null or empty value is as missing as an absent one (S18-F12).
  for (const k of FACT_FIELDS) if (f[k] === undefined || f[k] === null || f[k] === "") errs.push(`missing_${k}`);
  if (!ASSET_KINDS[kind]?.includes(f.attribute)) errs.push("attribute_not_typed_for_kind");
  if (f.verification != null && f.verification !== "" && !VERIFICATION.includes(f.verification)) errs.push("bad_verification");
  for (const k of DATE_FIELDS) if (f[k] != null && f[k] !== "" && !Number.isFinite(Date.parse(f[k]))) errs.push(`bad_date_${k}`);
  if (LEGAL_IMPLICATION.test(textOf(f.value)) && !f.reviewed_legal_statement) errs.push("legal_implication_from_name");
  return errs;
}

export function validateInventory(inv) {
  const errs = [];
  for (const m of inv) {
    if (!MODEL_KINDS.includes(m.kind)) errs.push({ id: m.id, error: "unknown_kind" });
    for (const k of ["version", "validation_state", "approved_use", "owner"]) if (!m[k]) errs.push({ id: m.id, error: `missing_${k}` });
  }
  return errs;
}

/** Build the permitted annex as of a date. */
export function buildAnnex({ subjects, facts, inventory, as_of, revision, supersedes = null }) {
  const rejected = [];
  for (const f of facts) {
    const s = subjects.find((x) => x.id === f.subject);
    if (!s) rejected.push({ subject: f.subject, attribute: f.attribute, errors: ["unknown_subject"] });
    else if (!ASSET_KINDS[s.kind].includes(f.attribute)) rejected.push({ subject: f.subject, attribute: f.attribute, errors: ["attribute_not_typed_for_kind"] });
  }
  const sections = subjects.map((s) => {
    const rows = ASSET_KINDS[s.kind].map((attr) => {
      const fs = facts.filter((f) => f.subject === s.id && f.attribute === attr);
      const valid = fs.filter((f) => { const e = validateFact(s.kind, f); if (e.length) rejected.push({ subject: s.id, attribute: attr, errors: e }); return !e.length; });
      if (!valid.length) return { attribute: attr, state: "missing", value: null, note: "no admissible record" };
      if (new Set(valid.map((f) => JSON.stringify(f.value))).size > 1 || valid.some((f) => f.verification === "conflicting")) return { attribute: attr, state: "conflicting", value: null, sources: valid.map((f) => f.source) };
      const f = valid[0];
      if (attr === "jurisdictional_interpretation" && f.verification !== "verified") return { attribute: attr, state: "suppressed", reason: "unreviewed_jurisdictional_interpretation" };
      if (f.recheck_at < as_of) return { attribute: attr, state: "suppressed", reason: "stale_rule_mapping", recheck_at: f.recheck_at };
      const restricted = f.restriction === "restricted_raw";
      return {
        attribute: attr, state: f.verification, value: restricted ? null : f.value,
        limitation: restricted ? "source permits citation only; raw extract withheld" : null,
        source: f.source, observed_at: f.observed_at, effective_at: f.effective_at, reviewer: f.reviewer, recheck_at: f.recheck_at,
      };
    });
    return { subject: s.id, kind: s.kind, rows, classification_note: "Classification remains with the reviewer." };
  });
  return { version: ANNEX_VERSION, revision, supersedes, as_of, sections, inventory: inventory.map(({ id, kind, version, validation_state, approved_use, owner }) => ({ id, kind, version, validation_state, approved_use, owner })), inventory_errors: validateInventory(inventory), rejected };
}

/** PDF model row: keep the legacy four display cells, followed by the
 * permitted provenance and limitations. Use only the already-filtered annex,
 * never the original source fact. Clone structured fields so editing a print
 * model cannot change the frozen annex that the machine package is built from.
 */
const copy = (value) => JSON.parse(canonicalJson(value));
const same = (a, b) => {
  try { return canonicalJson(a) === canonicalJson(b); } catch { return false; }
};
const printLine = (r) => [
  r.attribute, r.state, copy(r.value ?? ""), r.limitation ?? r.reason ?? r.note ?? "",
  copy({
    source: r.source ?? null, sources: r.sources ?? null,
    observed_at: r.observed_at ?? null, effective_at: r.effective_at ?? null,
    reviewer: r.reviewer ?? null, recheck_at: r.recheck_at ?? null,
    limitation: r.limitation ?? null, reason: r.reason ?? null, note: r.note ?? null,
  }),
];
const INVENTORY_FIELDS = ["id", "kind", "version", "validation_state", "approved_use", "owner"];

/** Two renderings of the same permitted annex. */
export function renderPdfModel(annex) {
  return {
    title: "Institutional diligence (optional appendix)", revision: annex.revision, as_of: annex.as_of,
    supersedes: annex.supersedes ?? null,
    pages: annex.sections.map((s) => ({
      heading: `${s.subject} (${s.kind})`, classification_note: s.classification_note,
      lines: s.rows.map(printLine),
    })),
    inventory: annex.inventory.map((m) => INVENTORY_FIELDS.map((k) => m[k] ?? null)),
  };
}
export function renderPackage(annex) {
  return JSON.stringify({ revision: annex.revision, as_of: annex.as_of, supersedes: annex.supersedes, sections: annex.sections, inventory: annex.inventory });
}
/** Export parity: read both renderings back and compare identity, rows and
 * permitted provenance cell by cell, including extra rows and malformed data.
 */
export function exportParity(pdf, pkg) {
  let p;
  try { p = JSON.parse(pkg); canonicalJson(p); } catch { return { equal: false, diffs: ["package"] }; }
  if (!Array.isArray(p?.sections) || !Array.isArray(p?.inventory) ||
      p.revision == null || p.as_of == null ||
      p.sections.some((s) => !s || !Array.isArray(s.rows) || s.rows.some((r) => !r || typeof r !== "object")) ||
      p.inventory.some((m) => !m || typeof m !== "object")) return { equal: false, diffs: ["package"] };
  if (!Array.isArray(pdf?.pages) || !Array.isArray(pdf?.inventory)) return { equal: false, diffs: ["pdf"] };
  const diffs = [];
  if (pdf.revision !== p.revision || pdf.as_of !== p.as_of) diffs.push("header");
  if ((pdf.supersedes ?? null) !== (p.supersedes ?? null)) diffs.push("supersedes");
  if (pdf.pages.length !== p.sections.length) diffs.push("pages");
  p.sections.forEach((s, i) => {
    const page = pdf.pages[i];
    if (page?.heading !== `${s.subject} (${s.kind})` || page?.classification_note !== s.classification_note) diffs.push(`${s.subject}.heading`);
    if (!Array.isArray(page?.lines) || page.lines.length !== s.rows.length) diffs.push(`${s.subject}.rows`);
    s.rows.forEach((r, j) => {
      const l = page?.lines?.[j];
      if (!same(l, printLine(r))) diffs.push(`${s.subject}.${r.attribute}`);
    });
  });
  if (pdf.inventory.length !== p.inventory.length) diffs.push("inventory");
  p.inventory.forEach((m, i) => {
    const row = pdf.inventory[i] ?? [];
    if (!Array.isArray(row) || row.length !== INVENTORY_FIELDS.length) diffs.push(`inventory.${m.id}.cells`);
    INVENTORY_FIELDS.forEach((k, j) => { if (!same(row[j], m[k] ?? null)) diffs.push(`inventory.${m.id}.${k}`); });
  });
  return { equal: diffs.length === 0, diffs };
}

/** Present an annex: a superseded revision cannot be shown as current. */
export function present(annex, { chain, as_current }) {
  const latest = chain.at(-1);
  if (as_current && annex.revision !== latest.revision) return { ok: false, reason: "historical_annex_presented_as_current", current: latest.revision };
  return { ok: true, label: as_current ? "current" : `historical (revision ${annex.revision}, as of ${annex.as_of})` };
}

export function externalUse(gates = {}) {
  const need = ["scope_review", "source_rights", "intended_use_review", "independent_signoff"];
  const missing = need.filter((g) => gates[g] !== "passed");
  return { enabled: missing.length === 0, missing };
}

/**
 * The core report is built without the annex; the annex is appended only
 * when present and entitled (#808 residual). The core is never changed: its
 * fields are copied unaltered and `core_digest` is identical with or without
 * the annex. An annex that would overwrite a core field, is dated after the
 * report's cutoff, or covers a subject outside the report's scope is withheld
 * with a reason instead of appended.
 *
 * `core_digest` covers every nested value, whatever the key order. A core that
 * holds a number JSON cannot carry (NaN, Infinity) is refused with a TypeError.
 */
export function buildReport(core, { annex = null, entitled = false } = {}) {
  const base = { ...core, core_digest: digestOf(core) };
  if (!annex || !entitled) return { ...base, appendix: "appendix" in core ? core.appendix : null, annex_status: annex ? "not_entitled" : "absent" };
  const withheld = (reason) => ({ ...base, appendix: "appendix" in core ? core.appendix : null, annex_status: "withheld", annex_reason: reason });
  if ("appendix" in core) return withheld("core_field_conflict");
  if (!core.as_of) return withheld("report_cutoff_unknown");
  if (annex.as_of > core.as_of) return withheld("annex_after_report_cutoff");
  if (!Array.isArray(core.subjects)) return withheld("report_scope_unknown");
  const outside = annex.sections.map((x) => x.subject).filter((x) => !core.subjects.includes(x));
  if (outside.length) return withheld("annex_subject_outside_report_scope");
  return { ...base, appendix: renderPdfModel(annex), annex_status: "appended" };
}
