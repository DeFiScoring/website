// worker/lib/sources/contract.js — the market-data source adapter contract (#162).
// ----------------------------------------------------------------------------
// Contract: docs/data-contracts/market-ingestion.md.
//
// An adapter turns one batch of subjects into typed per-subject records, or
// the whole batch into one typed failure. It never returns 0 (or any other
// value) for "unknown": a failure has no value at all.
//
// Adapters do not call the network themselves. They describe a request; the
// ingester sends it through an injected transport (callSource below), so
// every outbound call has one timeout, one failure taxonomy and one
// credential-free locator, and CI runs on recorded responses only.
// ----------------------------------------------------------------------------

import { safeLocator } from "../evidence.js";
import { registerProblems } from "../licence-register.js";
import { rightDecision } from "../source-rights.js";
import REGISTER from "../../../docs/data-contracts/source-licences.json" with { type: "json" };

/** Whole-batch failures. Each is distinct; none carries a value. */
export const FAILURES = Object.freeze(["timeout", "http-error", "malformed", "rate-limited", "empty-success"]);

/** Per subject and source, after one batch (issue #162 "States"). */
export const SUBJECT_OUTCOMES = Object.freeze([
  "observed", "observed-zero", "unavailable", "malformed", "rate-limited", "stale", "unchanged",
  // whole-batch failures map onto subjects as themselves:
  "timeout", "http-error", "empty-success",
]);

export const SOURCE_STATES = Object.freeze(["healthy", "degraded", "disabled"]);

/** Datasets an adapter may offer. `supply:<definition>` uses the #160 definitions. */
export const DATASETS = Object.freeze(["price", "supply:circulating", "supply:total", "supply:max"]);

const DEFAULT_TIMEOUT_MS = 8000;

export class SourceFailure extends Error {
  constructor(kind, detail) {
    super(`${kind}${detail ? `: ${detail}` : ""}`);
    if (!FAILURES.includes(kind)) throw new Error(`unknown source failure kind ${kind}`);
    this.name = "SourceFailure";
    this.kind = kind;
  }
}

/**
 * Whether a source may run. A live source needs a recorded licence and a
 * recorded redistribution class (#161, #114, #195). Naming one is not having
 * one: the licence must be in the register, for this source, in force, and its
 * terms must allow the response to be stored, because no row is written
 * without its stored response (#196).
 * Recorded (fixture) sources run only where the caller allows them (CI).
 * Returns { enabled: boolean, state, reason }.
 */
export function sourceGate(source, { allowRecorded = false, register = REGISTER, now = Date.now() } = {}) {
  if (!source || typeof source.source_id !== "string" || !source.source_id) {
    return { enabled: false, state: "disabled", reason: "invalid-source" };
  }
  if (source.enabled === false) return { enabled: false, state: "disabled", reason: "operator-disabled" };
  if (source.recorded) {
    return allowRecorded
      ? { enabled: true, state: "healthy", reason: "recorded" }
      : { enabled: false, state: "disabled", reason: "recorded-source-outside-test" };
  }
  const lic = source.licence_id;
  if (!lic || lic === "unregistered") return { enabled: false, state: "disabled", reason: "unlicensed" };
  if (!source.redistribution) return { enabled: false, state: "disabled", reason: "redistribution-unrecorded" };
  const no = (reason) => ({ enabled: false, state: "disabled", reason });
  if (registerProblems(register).length) return no("register-invalid");
  const row = register.licences.find((l) => l.licence_id === lic);
  if (!row) return no("licence-not-in-register");
  if (row.source !== source.source_id) return no("licence-of-another-source");
  if (row.redistribution !== source.redistribution) return no("redistribution-differs-from-register");
  const store = rightDecision(register, lic, "store_raw", now);
  if (!store.permitted) return no(store.reason);
  return { enabled: true, state: "healthy", reason: null };
}

/** Lower-case hex SHA-256 of a string (Web Crypto; Workers and Node 20+). */
export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Send one adapter request through `transport` and classify the response.
 * transport(req, { signal }) → { status, text, headers? } | throws.
 * Returns { ok: true, text, hash, locator, received_at }
 *      or { ok: false, failure, detail, locator, received_at }.
 * Only `failure` kinds from FAILURES are returned; nothing here yields a value.
 */
export async function callSource(transport, req, { timeoutMs = DEFAULT_TIMEOUT_MS, now = () => Date.now() } = {}) {
  const locator = safeLocator(req.method || "GET", req.url);
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => { ctl?.abort(); resolve({ __timeout: true }); }, timeoutMs);
  });
  let res;
  try {
    res = await Promise.race([transport(req, { signal: ctl?.signal }), timeout]);
  } catch (e) {
    const isTimeout = e && (e.name === "AbortError" || e.name === "TimeoutError" || /timed? ?out/i.test(e.message || ""));
    return { ok: false, failure: isTimeout ? "timeout" : "http-error", detail: short(e?.message), locator, received_at: now() };
  } finally {
    clearTimeout(timer);
  }
  const received_at = now();
  if (res && res.__timeout) return { ok: false, failure: "timeout", detail: `no response in ${timeoutMs} ms`, locator, received_at };
  if (!res || typeof res.status !== "number") return { ok: false, failure: "malformed", detail: "transport returned no status", locator, received_at };
  if (res.status === 429) return { ok: false, failure: "rate-limited", detail: retryAfter(res.headers), locator, received_at };
  if (res.status < 200 || res.status > 299) return { ok: false, failure: "http-error", detail: `HTTP ${res.status}`, locator, received_at };
  if (typeof res.text !== "string") return { ok: false, failure: "malformed", detail: "body is not text", locator, received_at };
  return { ok: true, text: res.text, hash: await sha256Hex(res.text), locator, received_at };
}

function retryAfter(headers) {
  const v = headers && (typeof headers.get === "function" ? headers.get("retry-after") : headers["retry-after"]);
  return v ? `retry-after ${v}` : null;
}
function short(s, n = 200) { return s == null ? null : String(s).slice(0, n); }

/**
 * JSON.parse that keeps every number as its exact source text (V8 ≥ 11.4
 * passes `context.source` to the reviver). Where the runtime cannot do that,
 * numbers come back as { inexact: n } so the adapter reports them malformed
 * instead of storing a rounded value.
 */
export function parseExactJson(text) {
  return JSON.parse(text, function reviver(_k, v, ctx) {
    if (typeof v !== "number") return v;
    return ctx && typeof ctx.source === "string" ? { exact: ctx.source } : { inexact: v };
  });
}

const DEC_RE = /^(0|[1-9]\d*)(\.\d+)?$/;
const INT_RE = /^(0|[1-9]\d*)$/;

/** A non-negative decimal string from a JSON value kept by parseExactJson, or null. */
export function exactDecimal(v, { integer = false } = {}) {
  const s = typeof v === "string" ? v : v && typeof v.exact === "string" ? v.exact : null;
  if (s == null || /e/i.test(s)) return null;
  return (integer ? INT_RE : DEC_RE).test(s) ? s : null;
}

/** A unix-ms integer from a JSON value kept by parseExactJson, or null. */
export function exactInt(v) {
  const s = v && typeof v.exact === "string" ? v.exact : typeof v === "string" ? v : null;
  if (s == null || !INT_RE.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Check one adapter record before it reaches storage. Returns the record's
 * outcome: a typed failure string, or null when the record is well formed.
 */
export function recordProblem(dataset, r) {
  if (!r || typeof r !== "object") return "malformed";
  if (dataset === "price") {
    if (r.value == null) return "malformed";
    if (!/^[A-Z]{3}$/.test(r.unit || "")) return "malformed";
  } else {
    if (r.value == null || !Number.isInteger(r.decimals) || r.decimals < 0 || r.decimals > 36) return "malformed";
  }
  if (r.observed_at != null && !Number.isSafeInteger(r.observed_at)) return "malformed";
  return null;
}
