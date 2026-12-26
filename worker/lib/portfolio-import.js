/**
 * worker/lib/portfolio-import.js — validate a pasted or uploaded position
 * file for a portfolio (#229). Pure: no D1, fetch or clock reads. Asset
 * resolution goes through an injected read-only resolver.
 *
 * Contract: docs/data-contracts/portfolio-adapter.md.
 *
 * Rules (each pinned by test/portfolio-adapter.mjs):
 *   - Quantities are decimal strings and are kept byte for byte, so an
 *     import followed by an export is unchanged. A JSON number quantity is
 *     refused, because JSON.parse has already rounded it.
 *   - Negative, exponent or non-numeric quantities, one with a comma in it, a missing identifier and
 *     an unsupported chain are row errors. Any row error means nothing is
 *     imported (`400 invalid_row`, with row numbers), or `422
 *     unsupported_chain` when that is the only kind of error.
 *   - A symbol is never resolved to an asset, even with one match: the row
 *     needs the user's choice and carries the candidates (#260: never price
 *     by ticker).
 *   - A chain + contract that does not resolve is kept as `unknown_asset`;
 *     it is never dropped.
 *   - Two rows for the same resolved asset are both kept and flagged; the
 *     user confirms before import (they may be two lots, or a mistake).
 *   - Every position carries provenance: source id, row number, the raw
 *     reference as written, and the file's sha256.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import * as D from "./decimal.js";

export const IMPORT_CONTRACT_VERSION = "1.0.0";
export const DEFAULT_LIMITS = Object.freeze({ max_bytes: 512 * 1024, max_rows: 5000 });
const ID_RE = /^ast_[0-9a-hjkmnp-tv-z]{1,26}$/;
const CONTRACT_RE = /^0x[0-9a-fA-F]{40}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
const COLUMNS = ["asset_id", "chain", "contract", "symbol", "quantity", "label", "as_of"];

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const enc = new TextEncoder();

/**
 * Parse file text into raw rows. format: "csv" | "json".
 * Returns { ok: true, rows: [{ row, ...fields }], file_sha256 } or
 * { ok: false, error, http, detail }.
 */
export function parseImportFile(text, { format, limits = DEFAULT_LIMITS } = {}) {
  if (typeof text !== "string") return fail("invalid_format", 400, { reason: "not_text" });
  const bytes = enc.encode(text);
  if (bytes.length > limits.max_bytes) return fail("file_too_large", 413, { max_bytes: limits.max_bytes, bytes: bytes.length });
  const file_sha256 = hex(sha256(bytes));
  let rows;
  if (format === "csv") {
    const r = parseCsv(text);
    if (!r.ok) return r;
    rows = r.rows;
  } else if (format === "json") {
    let data;
    try { data = JSON.parse(text); } catch { return fail("invalid_format", 400, { reason: "json_parse" }); }
    if (!Array.isArray(data)) return fail("invalid_format", 400, { reason: "json_not_array" });
    rows = data.map((o, i) => {
      const row = { row: i + 1 };
      if (!o || typeof o !== "object" || Array.isArray(o)) return { ...row, _shape: "not_object" };
      for (const k of COLUMNS) {
        if (o[k] === undefined || o[k] === null) continue;
        // Keep the raw type so a number quantity can be refused, not coerced.
        row[k] = typeof o[k] === "string" ? o[k].trim() : o[k];
      }
      return row;
    });
  } else {
    return fail("invalid_format", 400, { reason: "unknown_format" });
  }
  if (rows.length > limits.max_rows) return fail("file_too_large", 413, { max_rows: limits.max_rows, rows: rows.length });
  return { ok: true, rows, file_sha256 };
}

/**
 * Validate parsed rows into typed positions.
 *
 * ctx: { source_id, holder_ref?, file_sha256, chains: ["ethereum", …],
 *        resolver: { byId(id) → asset|null, byContract(chain, contract) → asset|null,
 *                    bySymbol(symbol) → asset[] } }
 * asset: { asset_id, chain?, symbol?, label? }
 *
 * Returns { ok: true, positions, needs_choice, warnings, requires_confirmation, provenance }
 * or { ok: false, error: "invalid_row" | "unsupported_chain", http, rows: [{ row, field, code }] }.
 */
export function validateImport(rows, ctx) {
  const { source_id, holder_ref = null, file_sha256 = null, chains = [], resolver } = ctx || {};
  if (typeof source_id !== "string" || !source_id) throw new TypeError("source_id required");
  if (!resolver) throw new TypeError("resolver required");
  const errors = [], positions = [], needs_choice = [], warnings = [];
  const chainSet = new Set(chains);

  for (const r of rows) {
    const rowErr = (field, code) => errors.push({ row: r.row, field, code });
    if (r._shape) { rowErr(r._shape === "has_comma" ? "quantity" : "row", r._shape); continue; }
    const before = errors.length;

    const q = r.quantity;
    if (q === undefined || q === "") rowErr("quantity", "required");
    else if (typeof q !== "string") rowErr("quantity", "must_be_string");
    else if (q.includes(",")) rowErr("quantity", "has_comma");
    else if (!D.isDecimal(q)) rowErr("quantity", /^-/.test(q) && D.isDecimal(q.slice(1)) ? "negative" : "not_decimal");
    else if (D.cmp(q, "0") < 0) rowErr("quantity", "negative");

    if (r.as_of !== undefined && (typeof r.as_of !== "string" || !ISO_RE.test(r.as_of) || !Number.isFinite(Date.parse(r.as_of)))) {
      rowErr("as_of", "not_iso8601");
    }
    for (const k of ["asset_id", "chain", "contract", "symbol", "label"]) {
      if (r[k] !== undefined && typeof r[k] !== "string") rowErr(k, "must_be_string");
    }

    const hasId = !!r.asset_id, hasContract = !!r.contract, hasSymbol = !!r.symbol;
    if (!hasId && !hasContract && !hasSymbol) rowErr("asset_id", "identifier_required");
    if (hasId && !ID_RE.test(r.asset_id)) rowErr("asset_id", "not_canonical");
    if (hasContract) {
      if (!r.chain) rowErr("chain", "required_with_contract");
      else if (!chainSet.has(r.chain)) rowErr("chain", "unsupported_chain");
      if (!CONTRACT_RE.test(r.contract)) rowErr("contract", "not_an_address");
    }
    if (errors.length > before) continue;

    const raw_ref = hasId ? r.asset_id : hasContract ? `${r.chain}:${r.contract.toLowerCase()}` : `symbol:${r.symbol}`;
    const provenance = { source_id, row: r.row, raw_ref, file_sha256 };
    const position_id = "pos_" + hex(sha256(enc.encode(`${source_id}\u0000${r.row}\u0000${raw_ref}`))).slice(0, 24);
    const common = {
      position_id, source_id, holder_ref: holder_ref ?? source_id,
      quantity: q, value: null, read: "ok", raw_ref,
      label: r.label ?? null, as_of: r.as_of ?? null, provenance,
    };

    if (hasId) {
      const a = resolver.byId(r.asset_id);
      positions.push({ ...common, asset_id: a ? a.asset_id : null, chain: a?.chain ?? null });
      if (!a) warnings.push({ row: r.row, code: "unknown_asset", raw_ref });
    } else if (hasContract) {
      const a = resolver.byContract(r.chain, r.contract.toLowerCase());
      positions.push({ ...common, asset_id: a ? a.asset_id : null, chain: r.chain });
      if (!a) warnings.push({ row: r.row, code: "unknown_asset", raw_ref });
    } else {
      const candidates = (resolver.bySymbol(r.symbol) || [])
        .map((a) => ({ asset_id: a.asset_id, chain: a.chain ?? null, label: a.label ?? a.name ?? null }))
        .sort((x, y) => (x.asset_id < y.asset_id ? -1 : 1));
      needs_choice.push({ row: r.row, position_id, symbol: r.symbol, quantity: q, candidates, provenance });
    }
  }

  if (errors.length) {
    const onlyChain = errors.every((e) => e.code === "unsupported_chain");
    return {
      ok: false,
      error: onlyChain ? "unsupported_chain" : "invalid_row",
      http: onlyChain ? 422 : 400,
      rows: errors.sort((a, b) => a.row - b.row || (a.field < b.field ? -1 : 1)),
    };
  }

  const byAsset = new Map();
  for (const p of positions) {
    if (!p.asset_id) continue;
    const k = `${p.chain}|${p.asset_id}`;
    byAsset.set(k, [...(byAsset.get(k) || []), p.provenance.row]);
  }
  for (const [k, list] of byAsset) {
    if (list.length > 1) warnings.push({ rows: list, code: "duplicate_asset", key: k.split("|")[1] });
  }
  warnings.sort((a, b) => (a.row ?? a.rows[0]) - (b.row ?? b.rows[0]));

  return {
    ok: true,
    positions,
    needs_choice,
    warnings,
    requires_confirmation: needs_choice.length > 0 || warnings.some((w) => w.code === "duplicate_asset"),
    provenance: { source_id, file_sha256, rows: rows.length, positions: positions.length, needs_choice: needs_choice.length },
  };
}

/**
 * Lot-preserving merge for confirmed duplicates: rows for the same asset in
 * one file become one position whose quantity is the exact sum, and whose
 * provenance lists every row. Used only after the user confirms.
 */
export function mergeConfirmedLots(positions) {
  const out = new Map();
  for (const p of positions) {
    const k = p.asset_id ? `${p.chain}|${p.asset_id}` : p.position_id;
    const prev = out.get(k);
    if (!prev) { out.set(k, { ...p, provenance: { ...p.provenance, rows: [p.provenance.row] } }); continue; }
    out.set(k, { ...prev, quantity: D.add(prev.quantity, p.quantity),
      provenance: { ...prev.provenance, rows: [...prev.provenance.rows, p.provenance.row] } });
  }
  return [...out.values()].sort((a, b) => (a.position_id < b.position_id ? -1 : 1));
}

/** Export positions back to CSV with quantities exactly as stored. */
export function exportCsv(positions) {
  const head = "asset_id,chain,contract,quantity,label,as_of";
  const lines = positions.map((p) => {
    const [chain, contract] = p.raw_ref && /^[a-z0-9-]+:0x/.test(p.raw_ref) ? p.raw_ref.split(":") : [p.chain ?? "", ""];
    return [p.asset_id ?? "", chain ?? "", contract, p.quantity ?? "", p.label ?? "", p.as_of ?? ""].map(csvCell).join(",");
  });
  return [head, ...lines].join("\n") + "\n";
}

/* ---------- CSV ---------- */

function parseCsv(text) {
  const records = [];
  let field = "", rec = [], inQ = false, i = 0;
  const src = text.replace(/^﻿/, "");
  while (i < src.length) {
    const c = src[i];
    if (inQ) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQ = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === "") { inQ = true; i++; continue; }
    if (c === ",") { rec.push(field); field = ""; i++; continue; }
    if (c === "\r") { i++; continue; }
    if (c === "\n") { rec.push(field); records.push(rec); rec = []; field = ""; i++; continue; }
    field += c; i++;
  }
  if (inQ) return fail("invalid_format", 400, { reason: "unterminated_quote" });
  if (field !== "" || rec.length) { rec.push(field); records.push(rec); }
  const nonEmpty = records.filter((r) => !(r.length === 1 && r[0].trim() === ""));
  if (!nonEmpty.length) return fail("invalid_format", 400, { reason: "empty" });
  const header = nonEmpty[0].map((h) => h.trim().toLowerCase());
  const unknown = header.filter((h) => !COLUMNS.includes(h));
  if (unknown.length) return fail("invalid_format", 400, { reason: "unknown_columns", columns: unknown });
  if (!header.includes("quantity")) return fail("invalid_format", 400, { reason: "quantity_column_required" });
  const rows = nonEmpty.slice(1).map((cells, idx) => {
    const row = { row: idx + 1 };
    header.forEach((h, j) => { const v = (cells[j] ?? "").trim(); if (v !== "") row[h] = v; });
    if (cells.length > header.length) row._shape = "too_many_cells";
    // 1,5 without quotes arrives as two cells: the surplus cells are the rest of
    // the quantity when they and the quantity itself are all numbers.
    const at = header.indexOf("quantity"), parts = cells.slice(at, at + 1 + cells.length - header.length);
    if (row._shape && parts.every((v) => /^\s*\d+(\.\d+)?\s*$/.test(v))) row._shape = "has_comma";
    // With the label left out the rest of the quantity lands in the label's place,
    // and no cell is surplus. A label that is a bare number is refused with it.
    if (!row._shape && header[at + 1] === "label" && /^\d+$/.test(row.quantity || "") && /^\d+(\.\d+)?$/.test(row.label || "")) row._shape = "has_comma";
    return row;
  });
  return { ok: true, rows };
}

function csvCell(v) {
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function fail(error, http, detail) { return { ok: false, error, http, ...detail }; }
