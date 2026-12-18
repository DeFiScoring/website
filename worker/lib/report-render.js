// worker/lib/report-render.js
// ----------------------------------------------------------------------------
// Deterministic renderers for stored report records (#234). Every format is
// rendered from the stored record only (worker/lib/report-record.js), never
// from page values, and carries the same identity block: report id, content
// hash, schema versions, as-of, model versions and citations. Pure: no D1,
// KV, fetch or clock. Contract: docs/data-contracts/report-record.md
// ("Rendering").
//
//   renderReport(record, format, { status })   → { ok, format, media_type, filename, body, artifact_hash }
//   verifyArtifact(record, format, body, opts) → { matches, artifact_hash, regenerated_hash, first_difference }
//   parseRendered(format, body)                → { report, fields } (the field table read back)
//   formatParity(record, opts)                 → { agree, mismatches[] } across every format
//
// The basis is the record's own content hash: a record whose stored content
// no longer hashes to it is never rendered. Each format lists the snapshot as
// a field table, one row per leaf (JSON pointer → canonical JSON value), so a
// null stays null, an unpriced or withheld row keeps its status, and nothing
// is formatted, rounded or filled. `status` (reportStatus()) is rendered in a
// cover section in every format; it is not part of the content hash, so a
// later supersession changes the cover and never the values.
//
// PDF is written directly (PDF 1.4, one Courier font, no dates, ASCII only),
// so its bytes are as deterministic as the other formats and its text layer
// can be read back for the field-by-field comparison.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJson, verifyStored } from "./report-record.js";

export const RENDER_VERSION = "report-render/1";
export const FORMATS = Object.freeze(["json", "csv", "html", "pdf"]);
const MEDIA = { json: "application/json", csv: "text/csv; charset=utf-8", html: "text/html; charset=utf-8", pdf: "application/pdf" };
// Identifiers a report cites, in this order, when the record's inputs have them.
const CITATION_KEYS = ["snapshot_ids", "lookthrough_id", "price_snapshot_id", "run_id", "incident_id"];
const HEADER_KEYS = ["report_id", "content_hash", "record_schema", "render_version", "type", "subject_type", "subject_id",
  "created_at", "snapshot_schema", "model_versions", "citations", "inputs", "status", "banner"];

const fail = (http, error, extra = {}) => ({ ok: false, http, error, ...extra });
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const hashText = (s) => "sha256:" + hex(sha256(new TextEncoder().encode(s)));
/** Canonical JSON with every non-ASCII character escaped: parses to the same value. */
const asciiJson = (v) => canonicalJson(v).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

/* ---------- the field model every format renders ---------- */

export function headerOf(record, status) {
  const inputs = record.inputs || {};
  const citations = [];
  for (const k of CITATION_KEYS) {
    const v = inputs[k];
    for (const x of Array.isArray(v) ? v : v == null ? [] : [v]) citations.push(`${k}:${x}`);
  }
  return {
    report_id: record.id,
    content_hash: record.content_hash,
    record_schema: record.record_schema,
    render_version: RENDER_VERSION,
    type: record.type,
    subject_type: record.subject?.type ?? null,
    subject_id: record.subject?.id ?? null,
    created_at: record.created_at,
    snapshot_schema: record.snapshot_schema,
    model_versions: inputs.model_versions ?? (inputs.template_id ? [`${inputs.template_id}@${inputs.template_version}`] : []),
    citations,
    inputs,
    status: status?.status ?? "current",
    banner: status?.banner ?? null,
  };
}

/** Leaves of the snapshot as [JSON pointer, value]; empty arrays and objects are leaves. */
export function flatten(value, path = "", out = []) {
  if (value !== null && typeof value === "object" && Object.keys(value).length) {
    const keys = Array.isArray(value) ? value.map((_, i) => i) : Object.keys(value).sort();
    for (const k of keys) flatten(value[k], `${path}/${String(k).replace(/~/g, "~0").replace(/\//g, "~1")}`, out);
  } else {
    out.push([path || "/", value === undefined ? null : value]);
  }
  return out;
}

function noticeText(banner) {
  if (!banner) return null;
  const what = banner.kind === "corrected" ? "corrected" : "superseded";
  return `Notice: a rating this report cites was ${what} on ${banner.at}. The values below are as generated and unchanged.` +
    (banner.changelog_url ? ` Changelog: ${banner.changelog_url}` : "");
}

/* ---------- renderers ---------- */

function renderJson(h, record) {
  return canonicalJson({ render_version: RENDER_VERSION, report: h, snapshot: record.snapshot }) + "\n";
}

const csvCell = (t) => (/[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t);
function renderCsv(h, fields) {
  const L = ["section,key,value"];
  for (const k of HEADER_KEYS) L.push(["report", k, canonicalJson(h[k])].map(csvCell).join(","));
  for (const [p, v] of fields) L.push(["field", p, canonicalJson(v)].map(csvCell).join(","));
  return L.join("\n") + "\n";
}

const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function renderHtml(h, fields) {
  const notice = noticeText(h.banner);
  const dl = HEADER_KEYS.map((k) => `<dt>${esc(k)}</dt><dd data-key="${esc(k)}" data-value="${esc(canonicalJson(h[k]))}">${esc(display(h[k]))}</dd>`).join("\n");
  const rows = fields.map(([p, v]) =>
    `<tr><th scope="row" data-path="${esc(p)}">${esc(p)}</th><td data-value="${esc(canonicalJson(v))}">${esc(display(v))}</td></tr>`).join("\n");
  return `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>Report ${esc(h.report_id)}</title></head><body>\n` +
    `<h1>Report ${esc(h.report_id)}</h1>\n` +
    (notice ? `<p role="note" data-banner="${esc(h.banner.kind)}">${esc(notice)}</p>\n` : "") +
    `<h2>Report identity</h2>\n<dl data-section="report">\n${dl}\n</dl>\n` +
    `<h2>Values</h2>\n<table data-section="fields"><thead><tr><th scope="col">Field</th><th scope="col">Value</th></tr></thead><tbody>\n${rows}\n</tbody></table>\n` +
    `</body></html>\n`;
}
// Shown text: strings without quotes, null as "null" (never blank), everything else as canonical JSON.
const display = (v) => (typeof v === "string" ? v : canonicalJson(v));

const PDF_WIDTH = 96;          // characters per printed line (Courier 7pt on A4)
const PDF_LINES = 100;         // printed lines per page
function pdfLines(h, fields) {
  const logical = [`Report ${h.report_id}`, ""];
  const notice = noticeText(h.banner);
  if (notice) logical.push(asciiOnly(notice), "");
  for (const k of HEADER_KEYS) logical.push(`${k}: ${asciiJson(h[k])}`);
  logical.push("", "Values");
  for (const [p, v] of fields) logical.push(`${asciiJson(p)} = ${asciiJson(v)}`);
  // Long lines wrap; a continuation chunk starts with "> ", which no logical line does.
  const out = [];
  for (const line of logical) {
    if (line.length <= PDF_WIDTH) { out.push(line); continue; }
    out.push(line.slice(0, PDF_WIDTH));
    for (let i = PDF_WIDTH; i < line.length; i += PDF_WIDTH - 2) out.push("> " + line.slice(i, i + PDF_WIDTH - 2));
  }
  return out;
}
const asciiOnly = (s) => s.replace(/[^\x20-\x7e]/g, "?");
const pdfString = (s) => "(" + s.replace(/[\\()]/g, (c) => "\\" + c) + ")";
function renderPdf(h, fields) {
  const lines = pdfLines(h, fields);
  const pages = [];
  for (let i = 0; i < lines.length; i += PDF_LINES) pages.push(lines.slice(i, i + PDF_LINES));
  // Objects: 1 catalog, 2 pages, 3 font, 4 info, then per page: page object, content stream.
  const objs = [];
  const kids = pages.map((_, i) => `${5 + 2 * i} 0 R`).join(" ");
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");
  objs.push(`<< /Title ${pdfString("Report " + h.report_id)} /Subject ${pdfString(h.content_hash)} /Producer ${pdfString(RENDER_VERSION)} >>`);
  pages.forEach((pg, i) => {
    const content = "BT /F1 7 Tf 8.2 TL 28 814 Td\n" + pg.map((l) => `${pdfString(l)} Tj T*`).join("\n") + "\nET";
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${6 + 2 * i} 0 R >>`);
    objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let body = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(body.length); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("");
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
}

/**
 * record: a stored report-record/1. opts.status: reportStatus(record, …)
 * (defaults to current). Refuses a record that fails its own hash, a deleted
 * record (tombstone), and a demo snapshot (demo exports are never recorded
 * or rendered as reports).
 */
export function renderReport(record, format, { status } = {}) {
  if (!FORMATS.includes(format)) return fail(400, "unknown_format", { formats: FORMATS });
  if (!record || record.deleted_at || !record.snapshot) return fail(410, "deleted");
  const snap = record.snapshot;
  if (snap.status === "demo" || snap.subject?.kind === "demo" || snap.watermark) return fail(422, "demo_not_rendered");
  if (!verifyStored(record).matches) return fail(500, "integrity_check_failed");
  const h = headerOf(record, status);
  const fields = flatten(snap);
  const body = format === "json" ? renderJson(h, record) : format === "csv" ? renderCsv(h, fields)
    : format === "html" ? renderHtml(h, fields) : renderPdf(h, fields);
  return { ok: true, format, media_type: MEDIA[format], filename: `${record.id}.${format}`, body, artifact_hash: hashText(body),
    content_hash: record.content_hash };
}

/**
 * Regenerate a format from the stored record and compare with an artifact
 * (for example a downloaded or stored copy). Byte comparison; the first
 * differing line is reported.
 */
export function verifyArtifact(record, format, body, opts = {}) {
  const r = renderReport(record, format, opts);
  if (!r.ok) return { matches: false, error: r.error, artifact_hash: typeof body === "string" ? hashText(body) : null, regenerated_hash: null, first_difference: null };
  const given = typeof body === "string" ? body : "";
  const a = given.split("\n"), b = r.body.split("\n");
  let first = null;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) { first = { line: i + 1, artifact: a[i] ?? null, regenerated: b[i] ?? null }; break; }
  }
  return { matches: given === r.body, artifact_hash: hashText(given), regenerated_hash: r.artifact_hash, first_difference: first };
}

/* ---------- reading a rendered format back (parity) ---------- */

const unesc = (t) => t.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" }[e]));
function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** → { report: {key: value}, fields: [[pointer, value]] } */
export function parseRendered(format, body) {
  const report = {}, fields = [];
  if (format === "json") {
    const j = JSON.parse(body);
    Object.assign(report, j.report);
    fields.push(...flatten(j.snapshot));
  } else if (format === "csv") {
    for (const [section, key, value] of parseCsv(body).slice(1)) {
      if (section === "report") report[key] = JSON.parse(value);
      else if (section === "field") fields.push([key, JSON.parse(value)]);
    }
  } else if (format === "html") {
    for (const m of body.matchAll(/<dd data-key="([^"]*)" data-value="([^"]*)">/g)) report[unesc(m[1])] = JSON.parse(unesc(m[2]));
    for (const m of body.matchAll(/<th scope="row" data-path="([^"]*)">[^<]*<\/th><td data-value="([^"]*)">/g)) fields.push([unesc(m[1]), JSON.parse(unesc(m[2]))]);
  } else if (format === "pdf") {
    const shown = [];
    for (const m of body.matchAll(/stream\n([\s\S]*?)\nendstream/g)) {
      for (const t of m[1].matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)) shown.push(t[1].replace(/\\([\\()])/g, "$1"));
    }
    const logical = [];
    for (const l of shown) { if (l.startsWith("> ") && logical.length) logical[logical.length - 1] += l.slice(2); else logical.push(l); }
    let inValues = false;
    for (const l of logical) {
      if (l === "Values") { inValues = true; continue; }
      if (!inValues) {
        const m = /^([a-z_]+): (.*)$/.exec(l);
        if (m && HEADER_KEYS.includes(m[1])) report[m[1]] = JSON.parse(m[2]);
        continue;
      }
      const m = /^("(?:[^"\\]|\\.)*") = (.*)$/.exec(l);
      if (m) fields.push([JSON.parse(m[1]), JSON.parse(m[2])]);
    }
  } else throw new TypeError("unknown format " + format);
  return { report, fields };
}

/**
 * Render every format from one record and read each back: the identity block
 * and every field must agree with the record, value for value.
 */
export function formatParity(record, opts = {}) {
  const want = { report: headerOf(record, opts.status), fields: flatten(record.snapshot) };
  const mismatches = [];
  for (const f of FORMATS) {
    const r = renderReport(record, f, opts);
    if (!r.ok) { mismatches.push({ format: f, error: r.error }); continue; }
    const got = parseRendered(f, r.body);
    for (const k of HEADER_KEYS) {
      if (canonicalJson(got.report[k] ?? null) !== canonicalJson(want.report[k] ?? null)) mismatches.push({ format: f, key: k });
    }
    if (canonicalJson(got.fields) !== canonicalJson(want.fields)) mismatches.push({ format: f, key: "fields", got: got.fields.length, want: want.fields.length });
  }
  return { agree: mismatches.length === 0, mismatches };
}
