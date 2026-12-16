// Adapter from a served API response to the closed #247 request record
// (REQUEST_FIELDS in ops-metrics.js). Definitions:
// docs/validation/operating-metrics.md §Adapter.
//
// This adapter is pure. It reads only what the response itself states: the
// HTTP status, when the response was served, and when its data was
// observed. It never invents a time. A response that does not say when its
// data was read is a measurement gap, not a fresh record. The adapter keeps
// no wallet, address, user, IP or account field, so a stored series cannot
// carry personal data.
//
// It covers GET /api/protocols (worker/handlers/protocols.js), whose body
// states `fetched_at` (ms epoch or null) and `timestamp` (ISO time of
// assembly). Other endpoints get their own mapping once they state their
// observation time; until then they are reported as `unmapped`.
import { validateRequestRecord } from "./ops-metrics.js";

const iso = (v) => (v == null ? null : typeof v === "number" ? new Date(v).toISOString() : Number.isNaN(Date.parse(v)) ? null : new Date(Date.parse(v)).toISOString());

export const MAPPINGS = Object.freeze({
  "/api/protocols": { class: "protocol", dataset: "catalog_tvl" },
});

/**
 * One request record from one served response.
 *   sample  { request_id, endpoint, http_status, body (parsed JSON or null), received_at }
 *   budgets { stale_after_s }: the freshness budget is an argument, pending baseline measurement.
 * data_state:
 *   failed   non-2xx, success: false, or an unparseable body
 *   partial  2xx, but some catalog items carry no upstream data (defillama null),
 *            or an upstream answer lacks a required input (defillama.missing non-empty, #580)
 *   stale    complete, but served_at − observed_at > stale_after_s
 *   fresh    complete, and within the budget
 *   null     2xx with no stated observation time (a measurement gap, never fresh)
 */
export function toRequestRecord(sample, { stale_after_s }) {
  const map = MAPPINGS[sample.endpoint];
  if (!map) return { status: "unmapped", endpoint: sample.endpoint };
  const b = sample.body;
  const served_at = iso(b?.timestamp) ?? iso(sample.received_at);
  const observed_at = iso(b?.fetched_at);
  const ok2xx = sample.http_status >= 200 && sample.http_status < 300;
  let data_state;
  if (!ok2xx || !b || b.success !== true) data_state = "failed";
  else if (Array.isArray(b.protocols) && b.enriched !== false && b.protocols.some((p) => p.defillama == null || (Array.isArray(p.defillama.missing) && p.defillama.missing.length > 0))) data_state = "partial";
  else if (!observed_at) data_state = null;
  else data_state = (Date.parse(served_at) - Date.parse(observed_at)) / 1000 > stale_after_s ? "stale" : "fresh";
  const record = {
    request_id: sample.request_id, endpoint: sample.endpoint, class: map.class, dataset: map.dataset,
    served_at, observed_at, ingested_at: observed_at, http_status: sample.http_status ?? null, data_state,
  };
  const v = validateRequestRecord(record);
  return v.ok ? { status: "ok", record } : { status: "refused", reason: v.reason, fields: v.fields };
}

/** Records plus a coverage statement: how many samples mapped, and how many had no observation time. */
export function adaptSamples(samples, budgets) {
  const out = samples.map((s) => toRequestRecord(s, budgets));
  const records = out.filter((o) => o.status === "ok").map((o) => o.record);
  return {
    records,
    coverage: {
      samples: samples.length, mapped: records.length, unmapped: out.filter((o) => o.status === "unmapped").length,
      refused: out.filter((o) => o.status === "refused").length,
      observation_time_missing: records.filter((r) => r.data_state !== "failed" && !r.observed_at).length,
    },
  };
}
