// tools/intel/lib/register.mjs: Master Register export import and
// reconciliation (INT-021, #1089). Interface `intel.register-export`.
//
// Input is an *approved offline export*: one CSV per sheet plus a
// manifest.json naming each file with its sha256 and row count. This module
// has no network code and reads no credentials. It never talks to Google
// Drive or Sheets. A restricted-identity fetch is documented in
// docs/intel/master-register.md but is not implemented.
//
//   loadExport({ manifestBytes, files })      verifies the bundle, or throws RegisterError
//   planImport(bundle, contract, previous?)   pure: deviations, accepted rows, report
//   importSnapshot({ db, cas, bundle, contract, now })
//       raw bytes to the evidence bucket (cas.mjs, #1088), then one atomic D1
//       batch (ei_register_*, migration 0003). Re-importing the same export
//       writes nothing.
//
//   node tools/intel/lib/register.mjs check <export-dir>   offline dry run, prints the report
//
// Web APIs only in the import path, so it can run in a Worker. The CLI uses node:fs.

import { sha256Hex, storeArtifact } from "./cas.mjs";

export class RegisterError extends Error {
  constructor(code, message, detail) { super(`${code}: ${message}`); this.name = "RegisterError"; this.code = code; this.detail = detail; }
}

const enc = new TextEncoder();
const decUtf8 = new TextDecoder("utf-8", { fatal: true });
// Letters and digits of any script: a heading in another alphabet is a name too.
const norm = (s) => String(s).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** The date part is a day that exists: Date.parse rolls 30 February into March. */
const realDay = (v, iso) => { const ms = Date.parse(iso); return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === v.slice(0, 10); };

// ── CSV (RFC 4180) ─────────────────────────────────────────────────────────
/** Parse CSV text into rows of strings. Each row carries its 1-based line number. */
export function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = "", i = 0, line = 1, rowLine = 1, quoted = false, fieldStarted = false;
  const endField = () => { row.push(field); field = ""; fieldStarted = false; };
  const endRow = () => { endField(); row.line = rowLine; rows.push(row); row = []; };
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++;
        const n = text[i];
        if (n !== undefined && n !== "," && n !== "\r" && n !== "\n") throw new RegisterError("csv-malformed", `text after a closing quote on line ${line}`);
        continue;
      }
      if (c === "\n") line++;
      field += c; i++; continue;
    }
    if (c === '"') {
      if (fieldStarted || field.length) throw new RegisterError("csv-malformed", `a quote inside an unquoted field on line ${line}`);
      quoted = true; fieldStarted = true; i++; continue;
    }
    if (c === ",") { endField(); i++; continue; }
    if (c === "\r") { if (text[i + 1] === "\n") i++; endRow(); line++; rowLine = line; i++; continue; }
    if (c === "\n") { endRow(); line++; rowLine = line; i++; continue; }
    field += c; fieldStarted = true; i++;
  }
  if (quoted) throw new RegisterError("csv-malformed", "unterminated quoted field");
  if (field.length || row.length || fieldStarted) endRow();
  return rows;
}

// ── value checks ───────────────────────────────────────────────────────────
const TYPE_CHECKS = {
  text: () => true,
  integer: (v) => /^-?[0-9]+$/.test(v),
  date: (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) && realDay(v, v + "T00:00:00Z"))
    || (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(v) && realDay(v, v)),
  "issue-ref": (v) => /^#\d+$/.test(v) || /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#\d+$/.test(v) || /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/(issues|pull)\/\d+$/.test(v),
};
function typeOk(col, v) {
  if (col.type === "enum") return (col.values || []).includes(v);
  const f = TYPE_CHECKS[col.type];
  if (!f) throw new RegisterError("contract-invalid", `unknown column type ${col.type}`);
  return f(v);
}
// Spreadsheet formula / CSV-injection prefixes. A leading - or + is fine for a plain number.
export const isFormulaLike = (v) => /^[=@\t\r]/.test(v) || (/^[+-]/.test(v) && !/^[+-]?\d+(\.\d+)?$/.test(v));

export const SECRET_PATTERNS = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["github-pat", /\bgithub_pat_[A-Za-z0-9_]{40,}\b/],
  ["aws-access-key", /\bA[KS]IA[0-9A-Z]{16}\b/],
  ["gitlab-token", /\bgl(?:pat|dt|rt|cbt|ptt|ft|soat|oas|agent|imt)-[A-Za-z0-9_.-]{20,}/],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["google-oauth-token", /\bya29\.[0-9A-Za-z_-]{20,}/],
  ["stripe-key", /\b[sr]k_(live|test)_[0-9A-Za-z]{16,}\b/],
  ["model-provider-key", /\bsk-(?:ant|proj|svcacct|admin)-[0-9A-Za-z_-]{16,}/],
  ["json-web-token", /\beyJ[0-9A-Za-z_-]{8,}\.eyJ[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}/],
  ["service-account-json", /"private_key"\s*:|"client_secret"\s*:/],
];
export function secretKind(v) { for (const [k, re] of SECRET_PATTERNS) if (re.test(v)) return k; return null; }

// ── bundle ─────────────────────────────────────────────────────────────────
const MANIFEST_KEYS = new Set(["schema", "version", "register_id", "method", "exported_at", "exported_by", "contract_version", "sheets"]);
const SHEET_KEYS = new Set(["name", "file", "sha256", "rows", "bytes"]);
const CREDENTIAL_KEY = /token|secret|password|passwd|credential|private_?key|api_?key|client_?id|auth/i;

/** The kinds of secret found in any string or key of a JSON value. */
function secretKindsIn(o, out = new Set()) {
  if (typeof o === "string") { const k = secretKind(o); if (k) out.add(k); }
  else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { secretKindsIn(k, out); secretKindsIn(v, out); }
  return out;
}
function walkKeys(o, out = []) {
  if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { out.push(k); walkKeys(v, out); }
  return out;
}

/**
 * Verify an export bundle. files: Map or object of file name → bytes (Uint8Array | string).
 * Returns { manifest, manifestBytes, manifestDigest, sheets: [{ name, file, bytes, text, digest, declaredRows }] }.
 */
export async function loadExport({ manifestBytes, files }, contract) {
  const mb = typeof manifestBytes === "string" ? enc.encode(manifestBytes) : manifestBytes;
  let manifest;
  try { manifest = JSON.parse(decUtf8.decode(mb)); } catch { throw new RegisterError("manifest-invalid", "manifest.json is not UTF-8 JSON"); }
  // First, so that no later message can repeat the value (a sheet name, for example).
  const secrets = [...secretKindsIn(manifest)];
  if (secrets.length) throw new RegisterError("manifest-credential", "the manifest carries a secret-like value; it is withheld here", { kinds: secrets });
  const credKeys = walkKeys(manifest).filter((k) => CREDENTIAL_KEY.test(k));
  if (credKeys.length) throw new RegisterError("manifest-credential", "the manifest carries credential-like fields; exports must not", { keys: credKeys });
  if (manifest?.schema !== "intel.register-export-manifest" || manifest.version !== 1) throw new RegisterError("manifest-invalid", "schema must be intel.register-export-manifest version 1");
  const unknown = Object.keys(manifest).filter((k) => !MANIFEST_KEYS.has(k));
  if (unknown.length) throw new RegisterError("manifest-invalid", "unknown manifest fields", { unknown });
  if (manifest.register_id !== contract.register_id) throw new RegisterError("manifest-invalid", "register_id does not match the contract", { got: manifest.register_id });
  if (!contract.export.methods.includes(manifest.method)) throw new RegisterError("manifest-invalid", `method must be one of ${contract.export.methods.join(", ")}`);
  if (typeof manifest.exported_at !== "string" || !TYPE_CHECKS.date(manifest.exported_at) || !manifest.exported_at.includes("T")) throw new RegisterError("manifest-invalid", "exported_at must be an ISO 8601 UTC timestamp");
  if (manifest.contract_version !== contract.version) throw new RegisterError("manifest-invalid", `export was made against contract version ${manifest.contract_version}, importer has ${contract.version}`);
  if (!Array.isArray(manifest.sheets) || manifest.sheets.length === 0) throw new RegisterError("manifest-invalid", "sheets must be a non-empty array");

  const fileMap = files instanceof Map ? files : new Map(Object.entries(files || {}));
  const nameRe = new RegExp(contract.export.file_name_pattern);
  const seenNames = new Set(), seenFiles = new Set();
  const sheets = [];
  for (const s of manifest.sheets) {
    const extra = Object.keys(s || {}).filter((k) => !SHEET_KEYS.has(k));
    if (extra.length) throw new RegisterError("manifest-invalid", "unknown sheet fields", { extra });
    if (typeof s.name !== "string" || !s.name.trim() || s.name.length > 100) throw new RegisterError("manifest-invalid", "sheet name must be 1-100 characters");
    if (seenNames.has(s.name)) throw new RegisterError("manifest-invalid", `sheet ${s.name} listed twice`);
    if (typeof s.file !== "string" || !nameRe.test(s.file) || s.file.includes("..")) throw new RegisterError("file-name-invalid", "file names are plain CSV names without directories", { file: String(s.file).slice(0, 120) });
    if (seenFiles.has(s.file)) throw new RegisterError("manifest-invalid", `file ${s.file} listed twice`);
    if (!/^[0-9a-f]{64}$/.test(s.sha256 || "")) throw new RegisterError("manifest-invalid", `sheet ${s.name}: sha256 must be 64 lowercase hex`);
    if (!Number.isInteger(s.rows) || s.rows < 0) throw new RegisterError("manifest-invalid", `sheet ${s.name}: rows must be a non-negative integer`);
    seenNames.add(s.name); seenFiles.add(s.file);
    const raw = fileMap.get(s.file);
    if (raw == null) throw new RegisterError("file-missing", `the manifest names ${s.file}, which is not in the bundle`);
    const bytes = typeof raw === "string" ? enc.encode(raw) : raw;
    if (bytes.byteLength > contract.export.max_file_bytes) throw new RegisterError("file-too-large", `${s.file} exceeds ${contract.export.max_file_bytes} bytes`);
    if (s.bytes != null && s.bytes !== bytes.byteLength) throw new RegisterError("file-size-mismatch", `${s.file}: manifest says ${s.bytes} bytes, file has ${bytes.byteLength}`);
    const digest = await sha256Hex(bytes);
    if (digest !== s.sha256) throw new RegisterError("file-digest-mismatch", `${s.file} does not match its manifest sha256`, { expected: s.sha256, actual: digest });
    let text;
    try { text = decUtf8.decode(bytes); } catch { throw new RegisterError("file-encoding", `${s.file} is not UTF-8`); }
    sheets.push({ name: s.name, file: s.file, bytes, text, digest, declaredRows: s.rows });
  }
  const strays = [...fileMap.keys()].filter((f) => !seenFiles.has(f));
  if (strays.length) throw new RegisterError("file-unlisted", "the bundle has files the manifest does not list", { files: strays });
  return { manifest, manifestBytes: mb, manifestDigest: await sha256Hex(mb), sheets };
}

// ── analysis (pure) ────────────────────────────────────────────────────────
function analyzeHeader(sheet, header, spec, dev) {
  const byNorm = new Map();
  // Two columns clash when the row data could hold only one of them, or when both could be the same contracted column.
  const contracted = new Set(spec.columns.map((c) => norm(c.name))), seen = new Set(), clash = new Set();
  header.forEach((h, i) => {
    const k = norm(h);
    if (seen.has(h) || (contracted.has(k) && byNorm.has(k))) { clash.add(i); dev({ code: "duplicate-column", sheet, column_name: h, detail: `column "${h}" appears more than once` }); }
    seen.add(h);
    if (!byNorm.has(k)) byNorm.set(k, i);
  });
  const mapping = new Map();              // expected name → header index
  const used = new Set();
  for (const col of spec.columns) {
    const exact = header.indexOf(col.name);
    if (exact !== -1) { mapping.set(col.name, exact); used.add(exact); continue; }
    const ni = byNorm.get(norm(col.name));
    if (ni !== undefined && !used.has(ni)) {
      mapping.set(col.name, ni); used.add(ni);
      dev({ code: "renamed-column", sheet, column_name: col.name, detail: `expected "${col.name}", export has "${header[ni]}"; mapped by normalized name` });
      continue;
    }
    if (col.required) dev({ code: "missing-required-column", sheet, column_name: col.name, detail: `required column "${col.name}" is absent; sheet blocked` });
    else dev({ code: "missing-column", sheet, column_name: col.name, detail: `expected column "${col.name}" is absent` });
  }
  header.forEach((h, i) => { if (!used.has(i) && !clash.has(i)) dev({ code: "extra-column", sheet, column_name: h, detail: `column "${h}" is not in the contract; kept in the raw snapshot and the row data` }); });
  const order = spec.columns.filter((c) => mapping.has(c.name)).map((c) => mapping.get(c.name));
  if (order.some((v, i) => i > 0 && v < order[i - 1])) dev({ code: "reordered-columns", sheet, detail: "contracted columns are in a different order than the contract; matched by name" });
  return mapping;
}

/**
 * Analyse a verified bundle against the contract. `previous` (optional) is
 * { maxExportedAt } from D1. Returns { refused, deviations, sheets: [...] }.
 */
export function planImport(bundle, contract, previous = {}) {
  const deviations = [];
  const sev = (code) => contract.deviation_codes[code] || "warning";
  const dev = (d) => deviations.push({ severity: sev(d.code), sheet: null, column_name: null, row_id: null, line: null, ...d });
  const exportedAt = Date.parse(bundle.manifest.exported_at);
  if (previous.maxExportedAt != null && exportedAt < previous.maxExportedAt) {
    dev({ code: "export-older-than-previous", detail: `exported_at ${bundle.manifest.exported_at} is older than an export already imported` });
  }
  const sheets = [];
  // Secret scan of every sheet before anything else. One hit refuses the whole
  // snapshot, and the plan then holds only the locations: no other deviation,
  // header or id, any of which could repeat the value.
  const secrets = scanSecrets(bundle.sheets, dev);
  if (secrets) return { refused: true, deviations: sortDeviations(deviations), sheets: secrets };
  for (const s of bundle.sheets) {
    const spec = Object.hasOwn(contract.sheets, s.name) ? contract.sheets[s.name] : undefined;
    let rows;
    const out = { name: s.name, file: s.file, digest: s.digest, declared: s.declaredRows, parsed: 0, blank: 0, accepted: [], rejected: 0, rejectedIds: new Set(), header: [], status: "imported" };
    sheets.push(out);
    try { rows = parseCsv(s.text); } catch (e) { dev({ code: "csv-malformed", sheet: s.name, detail: e.message }); out.status = "blocked"; continue; }
    if (!rows.length) { dev({ code: "empty-sheet", sheet: s.name, detail: "no header row" }); out.status = "blocked"; continue; }
    const header = rows[0].map((h) => h.trim());
    out.header = header;
    const data = rows.slice(1);
    const isBlank = (r) => r.every((v) => v.trim() === "");
    out.blank = data.filter(isBlank).length;
    const live = data.filter((r) => !isBlank(r));
    out.parsed = live.length;
    if (live.length > contract.export.max_rows_per_sheet) { dev({ code: "row-count-mismatch", sheet: s.name, detail: `more than ${contract.export.max_rows_per_sheet} rows` }); out.status = "blocked"; continue; }
    if (s.declaredRows !== live.length) dev({ code: "row-count-mismatch", sheet: s.name, detail: `manifest declares ${s.declaredRows} rows, CSV has ${live.length}` });
    if (!spec) { dev({ code: "unknown-sheet", sheet: s.name, detail: "not in the contract; raw snapshot kept, rows not imported" }); out.status = "blocked"; out.rejected = live.length; continue; }
    const before = deviations.length;
    const mapping = analyzeHeader(s.name, header, spec, dev);
    if (deviations.slice(before).some((d) => d.severity === "blocking")) { out.status = "blocked"; out.rejected = live.length; continue; }
    const idIdx = mapping.get(spec.id_column);
    out.idHeader = header[idIdx];
    const ids = new Map(), broken = new Map(); // broken: ids of rows refused for their own fault, with their lines
    const refuseRow = (r, rid) => { r.rejected = true; if (rid && rid.length <= 200) { out.rejectedIds.add(rid); broken.set(rid, [...(broken.get(rid) ?? []), r.line]); } };
    for (const r of live) {
      if (r.length !== header.length) { dev({ code: "ragged-row", sheet: s.name, line: r.line, detail: `${r.length} cells, header has ${header.length}` }); refuseRow(r, (r[idIdx] ?? "").trim()); continue; }
      const id = r[idIdx].trim();
      if (!id) { dev({ code: "blank-id", sheet: s.name, line: r.line, detail: `blank ${spec.id_column}` }); r.rejected = true; continue; }
      if (id.length > 200) { dev({ code: "blank-id", sheet: s.name, line: r.line, detail: `${spec.id_column} longer than 200 characters` }); r.rejected = true; continue; }
      // An id is taken as written or not at all. Trimmed, it would be an id that nobody wrote.
      if (id !== r[idIdx]) { dev({ code: "id-whitespace", sheet: s.name, row_id: id, line: r.line, detail: `${spec.id_column} has spaces around it; not imported until the register is corrected` }); refuseRow(r, id); continue; }
      if (!ids.has(id)) ids.set(id, []);
      ids.get(id).push(r);
    }
    for (const [id, group] of ids) {
      const lines = [...group.map((g) => g.line), ...(broken.get(id) ?? [])].sort((a, b) => a - b);
      if (lines.length > 1) {
        dev({ code: "duplicate-id", sheet: s.name, row_id: id, line: lines[0], detail: `${lines.length} rows share this id (lines ${lines.join(", ")}); none imported` });
        group.forEach((g) => { g.rejected = true; });
        out.rejectedIds.add(id);
        continue;
      }
      const r = group[0];
      for (const col of spec.columns) {
        if (!mapping.has(col.name)) continue;
        const v = r[mapping.get(col.name)].trim();
        if (!v) { if (col.required) dev({ code: "required-blank", sheet: s.name, row_id: id, line: r.line, column_name: col.name, detail: `${col.name} is blank` }); continue; }
        if (!typeOk(col, v)) dev({ code: "type-mismatch", sheet: s.name, row_id: id, line: r.line, column_name: col.name, detail: `expected ${col.type}${col.values ? ` (${col.values.join("|")})` : ""}, got "${v.slice(0, 80)}"` });
      }
      r.forEach((v, ci) => { if (isFormulaLike(v)) dev({ code: "formula-cell", sheet: s.name, row_id: id, line: r.line, column_name: header[ci], detail: "starts like a spreadsheet formula; stored as text, never evaluated" }); });
      const dataObj = Object.create(null); // a column may be named __proto__
      header.forEach((h, ci) => { dataObj[h] = r[ci]; });
      out.accepted.push({ id, line: r.line, data: dataObj });
    }
    out.rejected = live.filter((r) => r.rejected).length;
  }
  for (const name of Object.keys(contract.sheets)) {
    if (!bundle.sheets.some((s) => s.name === name)) dev({ code: "missing-sheet", sheet: name, detail: "contract sheet absent from this export; its previous rows are kept, not removed" });
  }
  return { refused: false, deviations: sortDeviations(deviations), sheets };
}
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function sortDeviations(deviations) {
  return deviations.sort((a, b) => cmp(a.sheet ?? "", b.sheet ?? "") || (a.line ?? 0) - (b.line ?? 0) || cmp(a.code, b.code) || cmp(a.column_name ?? "", b.column_name ?? "") || cmp(a.row_id ?? "", b.row_id ?? ""));
}

/** Report secret-like values by location. Returns null when there are none, else empty per-sheet results. */
function scanSecrets(bundleSheets, dev) {
  let hits = 0;
  const out = bundleSheets.map((s) => {
    const hit = (kind, line, column_name) => { hits++; dev({ code: "secret-like-value", sheet: s.name, line, column_name, detail: `a ${kind} pattern; value withheld` }); };
    let rows = null;
    try { rows = parseCsv(s.text); } catch { /* unparseable: scanned as raw text below */ }
    if (rows) {
      const column = (ci) => { const h = rows[0]?.[ci]; return h == null || secretKind(h) ? null : h; };
      rows.forEach((r) => r.forEach((v, ci) => { const k = secretKind(v); if (k) hit(k, r.line, column(ci)); }));
    } else {
      const k = secretKind(s.text) || secretKind(s.text.replace(/""/g, '"'));
      if (k) hit(k, null, null);
    }
    const parsed = rows ? rows.slice(1).filter((r) => r.some((v) => v.trim() !== "")).length : 0;
    return { name: s.name, file: s.file, digest: s.digest, declared: s.declaredRows, parsed, blank: rows ? Math.max(rows.length - 1 - parsed, 0) : 0, accepted: [], rejected: parsed, rejectedIds: new Set(), header: [], status: "blocked" };
  });
  return hits ? out : null;
}

/** Stable JSON: sorted keys, so the content digest does not depend on column order. */
export function canonicalJson(obj) {
  return JSON.stringify(Object.keys(obj).sort().reduce((o, k) => { o[k] = obj[k]; return o; }, Object.create(null)));
}

// ── import (D1 + R2) ───────────────────────────────────────────────────────
export function snapshotId(manifestDigest) { return "rsn_" + manifestDigest.slice(0, 24); }

async function previousState(db, sheetNames) {
  const max = await db.prepare("SELECT MAX(exported_at) m FROM ei_register_snapshots").first("m");
  const bySheet = new Map();
  for (const sheet of sheetNames) {
    const prev = await db.prepare(`SELECT ss.snapshot_id id FROM ei_register_snapshot_sheets ss JOIN ei_register_snapshots s ON s.id = ss.snapshot_id
        WHERE ss.sheet = ? AND ss.status = 'imported' ORDER BY s.seq DESC LIMIT 1`).bind(sheet).first("id");
    const prevIds = prev ? (await db.prepare("SELECT row_id FROM ei_register_snapshot_rows WHERE snapshot_id = ? AND sheet = ?").bind(prev, sheet).all()).results.map((r) => r.row_id) : [];
    const latest = (await db.prepare(`SELECT row_id, version, content_digest FROM ei_register_rows r
        WHERE sheet = ? AND version = (SELECT MAX(version) FROM ei_register_rows WHERE sheet = r.sheet AND row_id = r.row_id)`).bind(sheet).all()).results;
    bySheet.set(sheet, { prevSnapshot: prev, prevIds: new Set(prevIds), latest: new Map(latest.map((r) => [r.row_id, r])) });
  }
  return { maxExportedAt: max, bySheet };
}

function buildReport({ status, snapshot, plan, bundle, changes }) {
  const sheets = plan.sheets.map((s) => {
    const c = changes?.get(s.name) || { added: [], changed: [], unchanged: [], removed: [] };
    const reconciled = s.parsed === s.accepted.length + s.rejected;
    return {
      sheet: s.name, status: s.status, rows_declared: s.declared, rows_parsed: s.parsed, rows_accepted: s.accepted.length, rows_rejected: s.rejected, blank_rows: s.blank,
      ids: s.accepted.map((a) => a.id).sort(),
      rejected_ids: [...s.rejectedIds].sort(), // in this export but not imported, so not "removed"
      added: c.added.sort(), changed: c.changed.sort(), removed: c.removed.sort(), unchanged: c.unchanged.length,
      counts_reconcile: reconciled && s.declared === s.parsed,
    };
  });
  const by = (sev) => plan.deviations.filter((d) => d.severity === sev).length;
  return {
    schema: "intel.register-reconciliation", version: 1, status, snapshot_id: snapshot,
    manifest_digest: bundle.manifestDigest, exported_at: bundle.manifest.exported_at,
    totals: {
      sheets: sheets.length, rows_parsed: sum(sheets, "rows_parsed"), rows_accepted: sum(sheets, "rows_accepted"), rows_rejected: sum(sheets, "rows_rejected"),
      added: sheets.reduce((n, s) => n + s.added.length, 0), changed: sheets.reduce((n, s) => n + s.changed.length, 0), removed: sheets.reduce((n, s) => n + s.removed.length, 0),
      deviations: plan.deviations.length, blocking: by("blocking"), warnings: by("warning"), info: by("info"),
    },
    counts_reconcile: sheets.every((s) => s.counts_reconcile),
    sheets,
    deviations: plan.deviations,
  };
}
const sum = (a, k) => a.reduce((n, x) => n + x[k], 0);

export async function importSnapshot({ db, cas, bundle, contract, now = () => Date.now() }) {
  const sid = snapshotId(bundle.manifestDigest);
  const existing = await db.prepare("SELECT id FROM ei_register_snapshots WHERE manifest_digest = ?").bind(bundle.manifestDigest).first("id");
  if (existing) return { status: "already-imported", snapshot_id: existing, writes: { r2: 0, d1: 0 } };

  const prev = await previousState(db, bundle.sheets.map((s) => s.name));
  const plan = planImport(bundle, contract, { maxExportedAt: prev.maxExportedAt });
  if (plan.refused) return { status: "refused", snapshot_id: null, writes: { r2: 0, d1: 0 }, report: buildReport({ status: "refused", snapshot: null, plan, bundle }) };

  // 1. raw snapshot bytes, R2 first (cas.mjs dedups identical files)
  let r2 = 0;
  const t = now();
  const put = async (bytes, mediaType) => { const r = await storeArtifact({ cas, db, bytes, mediaType, schemaId: "register-export/1", now: () => t }); if (r.status === "stored") r2++; return r; };
  await put(bundle.manifestBytes, "application/json");
  for (const s of bundle.sheets) await put(s.bytes, "text/csv");

  // 2. one atomic D1 batch
  const stmts = [];
  const changes = new Map();
  const imported = plan.sheets.filter((s) => s.status === "imported");
  const rowCount = imported.reduce((n, s) => n + s.accepted.length, 0);
  stmts.push(db.prepare(`INSERT INTO ei_register_snapshots (id, manifest_digest, register_id, method, exported_at, imported_at, contract_version, sheet_count, row_count, deviation_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(sid, bundle.manifestDigest, bundle.manifest.register_id, bundle.manifest.method,
      Date.parse(bundle.manifest.exported_at), t, contract.version, plan.sheets.length, rowCount, plan.deviations.length));
  for (const s of plan.sheets) {
    stmts.push(db.prepare(`INSERT INTO ei_register_snapshot_sheets (snapshot_id, sheet, csv_digest, status, rows_declared, rows_parsed, rows_accepted, header_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(sid, s.name, s.digest, s.status, s.declared, s.parsed, s.accepted.length, JSON.stringify(s.header)));
    if (s.status !== "imported") continue;
    const p = prev.bySheet.get(s.name);
    const c = { added: [], changed: [], unchanged: [], removed: [] };
    const here = new Set();
    for (const a of s.accepted) {
      here.add(a.id);
      const json = canonicalJson(a.data);
      const digest = await sha256Hex(json);
      const latest = p.latest.get(a.id);
      let version = latest?.version ?? 0;
      if (!latest || latest.content_digest !== digest) {
        version += 1;
        stmts.push(db.prepare("INSERT INTO ei_register_rows (sheet, row_id, version, content_digest, data_json, first_snapshot_id) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(s.name, a.id, version, digest, json, sid));
      }
      if (!latest) c.added.push(a.id);                              // never seen before
      else if (latest.content_digest !== digest) c.changed.push(a.id); // new version
      else if (!p.prevIds.has(a.id)) c.added.push(a.id);             // back after a removal, unchanged
      else c.unchanged.push(a.id);
      stmts.push(db.prepare("INSERT INTO ei_register_snapshot_rows (snapshot_id, sheet, row_id, version) VALUES (?, ?, ?, ?)").bind(sid, s.name, a.id, version));
    }
    for (const id of p.prevIds) if (!here.has(id) && !s.rejectedIds.has(id)) c.removed.push(id);
    changes.set(s.name, c);
  }
  plan.deviations.forEach((d, i) => stmts.push(db.prepare(`INSERT INTO ei_register_deviations (snapshot_id, seq, sheet, code, severity, column_name, row_id, line, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(sid, i + 1, d.sheet, d.code, d.severity, d.column_name, d.row_id, d.line, d.detail.slice(0, 2000))));
  try {
    await db.batch(stmts);
  } catch (e) {
    // A concurrent import of the same export won the race: nothing of ours was written.
    const won = await db.prepare("SELECT id FROM ei_register_snapshots WHERE manifest_digest = ?").bind(bundle.manifestDigest).first("id");
    if (won) return { status: "already-imported", snapshot_id: won, writes: { r2, d1: 0 } };
    throw e;
  }
  return { status: "imported", snapshot_id: sid, writes: { r2, d1: stmts.length }, report: buildReport({ status: "imported", snapshot: sid, plan, bundle, changes }) };
}

// ── CLI: offline dry run ───────────────────────────────────────────────────
if (typeof process !== "undefined" && process.argv?.[1] && import.meta.url === (await import("node:url")).pathToFileURL(process.argv[1]).href) {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const [cmd, dir] = process.argv.slice(2);
  if (cmd !== "check" || !dir) { console.error("usage: node tools/intel/lib/register.mjs check <export-dir>"); process.exit(2); }
  const contract = JSON.parse(fs.readFileSync(new URL("../contracts/master-register.v2.json", import.meta.url), "utf8"));
  const files = new Map();
  for (const f of fs.readdirSync(dir)) if (f !== "manifest.json" && fs.statSync(path.join(dir, f)).isFile()) files.set(f, new Uint8Array(fs.readFileSync(path.join(dir, f))));
  try {
    const bundle = await loadExport({ manifestBytes: new Uint8Array(fs.readFileSync(path.join(dir, "manifest.json"))), files }, contract);
    const plan = planImport(bundle, contract);
    const report = buildReport({ status: plan.refused ? "refused" : "dry-run", snapshot: snapshotId(bundle.manifestDigest), plan, bundle });
    console.log(JSON.stringify(report, null, 2));
    process.exit(plan.refused || report.totals.blocking ? 1 : 0);
  } catch (e) {
    console.log(JSON.stringify({ status: "rejected", error: e.code || "error", message: e.message, detail: e.detail ?? null }, null, 2));
    process.exit(1);
  }
}
