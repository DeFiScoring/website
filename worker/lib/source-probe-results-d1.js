// Persistence of source-monitor probe results (#201) in D1.
//
// The monitor (./source-monitor.js) stays pure: it reads upstreams and
// returns result rows. This module stores those rows in their own table,
// `source_probe_results`, and reads them back in the exact probeOnce() shape
// so aggregate() gives the same answer from D1 as from memory. It touches no
// other table and imports nothing but the monitor's error vocabulary (a
// static check in test/source-monitor.mjs enforces both).
//
// What is stored is the credential-free locator (#194 safeLocator), never a
// URL; a row that looks like it carries a URL or a credential is refused, not
// written. `at` is kept as given and also as epoch milliseconds (`at_ms`),
// which every filter, order and the idempotency key (source_id, probe_id,
// at_ms) use: ISO strings with and without fractional seconds do not sort
// as text.
//
// migrations/0062_source_probe_results.sql creates PROBE_RESULTS_SCHEMA
// unchanged. Nothing schedules the monitor or calls this module yet: the cron
// entry or separate Worker is #193's, separate probe credentials are S07's,
// and retention scheduling is #142's.
//
// Contract: docs/data-contracts/source-monitor.md.

import { PROBE_ERROR } from "./source-monitor.js";

export const PROBE_RESULTS_SCHEMA = `CREATE TABLE IF NOT EXISTS source_probe_results (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id          TEXT NOT NULL,
  probe_id           TEXT NOT NULL,
  request            TEXT NOT NULL CHECK (instr(request, '://') = 0),
  at                 TEXT NOT NULL,
  at_ms              INTEGER NOT NULL,
  ok                 INTEGER NOT NULL CHECK (ok IN (0, 1)),
  attempts           INTEGER NOT NULL CHECK (attempts >= 0),
  latency_ms         INTEGER,
  http_status        INTEGER,
  error              TEXT,
  refused            TEXT,
  drift_json         TEXT,
  value              REAL,
  data_as_of         INTEGER,
  retry_after_s      INTEGER,
  freshness_dataset  TEXT,
  recorded_at        TEXT NOT NULL,
  UNIQUE (source_id, probe_id, at_ms),
  CHECK ((ok = 1 AND error IS NULL) OR (ok = 0 AND error IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS source_probe_results_source_at ON source_probe_results (source_id, at_ms);
CREATE INDEX IF NOT EXISTS source_probe_results_at ON source_probe_results (at_ms);`;

export const PROBE_RESULTS_TABLE = "source_probe_results";

export const RESULT_PROBLEM = Object.freeze({
  BAD_IDS: "bad_ids",                   // source_id or probe_id missing
  BAD_TIME: "bad_time",                 // at is not an ISO-8601 UTC time
  BAD_OUTCOME: "bad_outcome",           // ok/error disagree, or an unknown error code
  URL_IN_REQUEST: "url_in_request",     // the request is not a locator: it has a scheme or user info
  CREDENTIAL_IN_REQUEST: "credential_in_request", // a key-like query parameter or path segment survived
  BAD_NUMBER: "bad_number",             // a numeric field is not a finite number (or null)
});

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const ERRORS = new Set(Object.values(PROBE_ERROR));
// The same parameter names safeLocator (worker/lib/evidence.js) drops. A
// locator that still has one was not built by safeLocator.
const SECRET_PARAM = /(^|[_-])(api[-_]?key|apikey|key|access[-_]?token|token|secret|password|auth|signature|sig)$/i;
// safeLocator replaces Alchemy-style key path segments with <key>.
const KEY_SEGMENT = /\/(v[23])\/(?!0x[0-9a-fA-F]{40}(?![0-9a-fA-F]))[A-Za-z0-9_-]{16,}(?=\/|$)|\/nft\/v3\/(?!<key>)[A-Za-z0-9_-]{16,}/;

const INSERT_COLUMNS = ["source_id", "probe_id", "request", "at", "at_ms", "ok", "attempts", "latency_ms", "http_status", "error",
  "refused", "drift_json", "value", "data_as_of", "retry_after_s", "freshness_dataset", "recorded_at"];
// D1 refuses more than 100 bound parameters per statement and runs a batch
// as one transaction; keep both small.
const ROWS_PER_STATEMENT = Math.floor(100 / INSERT_COLUMNS.length);
const STATEMENTS_PER_BATCH = 50;

const numOrNull = (v) => v === null || v === undefined || (typeof v === "number" && Number.isFinite(v));

/** Why a result row cannot be stored, or null. */
export function resultProblem(r) {
  if (!r || typeof r.source_id !== "string" || !r.source_id || typeof r.probe_id !== "string" || !r.probe_id) return RESULT_PROBLEM.BAD_IDS;
  if (typeof r.at !== "string" || !ISO_RE.test(r.at)) return RESULT_PROBLEM.BAD_TIME;
  if (typeof r.ok !== "boolean") return RESULT_PROBLEM.BAD_OUTCOME;
  if (r.ok ? r.error != null : !ERRORS.has(r.error)) return RESULT_PROBLEM.BAD_OUTCOME;
  const req = r.request;
  if (typeof req !== "string" || !/^[A-Z]+ [^\s]+$/.test(req) || req.includes("://")) return RESULT_PROBLEM.URL_IN_REQUEST;
  const target = req.slice(req.indexOf(" ") + 1);
  const host = target.split("/")[0];
  if (host.includes("@")) return RESULT_PROBLEM.URL_IN_REQUEST;
  const q = target.indexOf("?");
  const pathPart = q === -1 ? target.slice(host.length) : target.slice(host.length, q);
  if (KEY_SEGMENT.test(pathPart)) return RESULT_PROBLEM.CREDENTIAL_IN_REQUEST;
  if (q !== -1) {
    for (const pair of target.slice(q + 1).split("&")) {
      if (SECRET_PARAM.test(pair.split("=")[0])) return RESULT_PROBLEM.CREDENTIAL_IN_REQUEST;
    }
  }
  if (!Number.isInteger(r.attempts) || r.attempts < 0) return RESULT_PROBLEM.BAD_NUMBER;
  for (const k of ["latency_ms", "http_status", "value", "data_as_of", "retry_after_s"]) if (!numOrNull(r[k])) return RESULT_PROBLEM.BAD_NUMBER;
  return null;
}

function toRow(r, recordedAt) {
  return [r.source_id, r.probe_id, r.request, r.at, Date.parse(r.at), r.ok ? 1 : 0, r.attempts, r.latency_ms ?? null, r.http_status ?? null,
    r.error ?? null, r.refused ?? null, r.drift == null ? null : JSON.stringify(r.drift), r.value ?? null,
    r.data_as_of ?? null, r.retry_after_s ?? null, r.freshness_dataset ?? null, recordedAt];
}

/** A stored row back in the probeOnce() result shape. */
function fromRow(x) {
  const out = {
    source_id: x.source_id, probe_id: x.probe_id, request: x.request, at: x.at, ok: x.ok === 1,
    attempts: x.attempts, latency_ms: x.latency_ms, http_status: x.http_status, error: x.error,
  };
  if (x.refused != null) out.refused = x.refused;
  Object.assign(out, {
    drift: x.drift_json == null ? null : JSON.parse(x.drift_json), value: x.value, data_as_of: x.data_as_of,
    retry_after_s: x.retry_after_s, freshness_dataset: x.freshness_dataset,
  });
  return out;
}

/**
 * Store probe results. Rows with a problem are refused and reported; the
 * others are written. A replayed row (same source, probe and time) is
 * ignored. Returns { ok, written, duplicates, refused: [{ index, reason }] }.
 * A D1 error is reported, never thrown, and nothing of that batch is written.
 */
export async function recordProbeResults(db, results, { now = () => new Date().toISOString() } = {}) {
  const refused = [], good = [];
  results.forEach((r, index) => {
    const p = resultProblem(r);
    if (p) refused.push({ index, reason: p }); else good.push(r);
  });
  if (!good.length) return { ok: refused.length === 0, written: 0, duplicates: 0, refused };
  const at = now();
  const stmts = [];
  for (let i = 0; i < good.length; i += ROWS_PER_STATEMENT) {
    const chunk = good.slice(i, i + ROWS_PER_STATEMENT);
    const placeholders = chunk.map(() => `(${INSERT_COLUMNS.map(() => "?").join(", ")})`).join(", ");
    stmts.push(db.prepare(`INSERT OR IGNORE INTO source_probe_results (${INSERT_COLUMNS.join(", ")}) VALUES ${placeholders}`)
      .bind(...chunk.flatMap((r) => toRow(r, at))));
  }
  let written = 0;
  try {
    for (let i = 0; i < stmts.length; i += STATEMENTS_PER_BATCH) {
      const out = await db.batch(stmts.slice(i, i + STATEMENTS_PER_BATCH));
      for (const o of out) written += Number(o.meta?.changes ?? 0);
    }
  } catch (e) {
    return { ok: false, written, duplicates: 0, refused, error: "d1_error", detail: String(e?.message || e).slice(0, 200) };
  }
  return { ok: refused.length === 0, written, duplicates: good.length - written, refused };
}

/**
 * Results at or after `since` (ISO), oldest first, in the probeOnce() shape,
 * for aggregate(). `source_ids` narrows the read; omitted, every source.
 * Past `limit`, the newest rows are kept (aggregate judges the latest).
 */
export async function readProbeResults(db, { since, source_ids = null, limit = 10_000 } = {}) {
  if (typeof since !== "string" || !ISO_RE.test(since)) throw new TypeError("readProbeResults: since must be ISO-8601 UTC");
  const cap = Math.max(1, Math.min(Number(limit) || 10_000, 10_000));
  const cols = "id, at_ms, source_id, probe_id, request, at, ok, attempts, latency_ms, http_status, error, refused, drift_json, value, data_as_of, retry_after_s, freshness_dataset";
  const rows = [];
  if (source_ids === null) {
    const r = await db.prepare(`SELECT ${cols} FROM source_probe_results WHERE at_ms >= ? ORDER BY at_ms DESC, id DESC LIMIT ?`).bind(Date.parse(since), cap).all();
    rows.push(...r.results);
  } else {
    const ids = [...new Set(source_ids)];
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90);
      const r = await db.prepare(`SELECT ${cols} FROM source_probe_results WHERE at_ms >= ? AND source_id IN (${part.map(() => "?").join(", ")}) ORDER BY at_ms DESC, id DESC LIMIT ?`)
        .bind(Date.parse(since), ...part, cap).all();
      rows.push(...r.results);
    }
  }
  // Newest first across every part, keep `cap`, then oldest first.
  rows.sort((a, b) => b.at_ms - a.at_ms || b.id - a.id);
  return rows.slice(0, cap).reverse().map(fromRow);
}

/** Delete results older than `before` (ISO). Returns { deleted }. Not scheduled here (#142). */
export async function pruneProbeResults(db, { before }) {
  if (typeof before !== "string" || !ISO_RE.test(before)) throw new TypeError("pruneProbeResults: before must be ISO-8601 UTC");
  const r = await db.prepare("DELETE FROM source_probe_results WHERE at_ms < ?").bind(Date.parse(before)).run();
  return { deleted: Number(r.meta?.changes ?? 0) };
}
