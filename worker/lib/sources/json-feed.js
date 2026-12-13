// worker/lib/sources/json-feed.js — reference adapter for the documented
// `json-feed-v1` response shape (#162). Contract:
// docs/data-contracts/market-ingestion.md, "Reference adapter".
// ----------------------------------------------------------------------------
// This adapter names no vendor. It exists so the ingester, its fixtures and
// its failure semantics are built and tested before any feed contract is
// signed (#114). A vendor adapter implements the same two functions:
//
//   request(dataset, providerIds, at) → { method, url }
//   parse(dataset, text, providerIds) → Map(providerId → record | outcome)
//
// where record = { value, unit?, decimals?, observed_at|null } and outcome is
// one of 'unavailable' | 'malformed'. A whole-batch problem is thrown as a
// SourceFailure ('malformed' or 'empty-success').
//
// Shape (numbers may be JSON numbers or strings; both are read exactly):
//   price:  { "data": [ { "id", "price", "currency", "ts"? } ] }
//   supply: { "data": [ { "id", "amount", "decimals", "definition", "ts"? } ] }
// `ts` is unix seconds; absent means the source gave no observation time.
// ----------------------------------------------------------------------------

import { DATASETS, SourceFailure, exactDecimal, exactInt, parseExactJson } from "./contract.js";

export function jsonFeedAdapter(cfg) {
  const datasets = cfg.datasets || ["price"];
  for (const d of datasets) if (!DATASETS.includes(d)) throw new Error(`json-feed: unknown dataset ${d}`);
  if (!cfg.base_url) throw new Error("json-feed: base_url is required");
  return Object.freeze({
    source_id: cfg.source_id,
    kind: cfg.kind || "aggregator",
    licence_id: cfg.licence_id ?? null,
    redistribution: cfg.redistribution ?? null,
    recorded: !!cfg.recorded,
    enabled: cfg.enabled !== false,
    datasets,
    batch_size: cfg.batch_size || 25,
    request(dataset, providerIds) {
      const [kind, definition] = dataset.split(":");
      const u = new URL(`${cfg.base_url.replace(/\/$/, "")}/${kind}`);
      u.searchParams.set("ids", [...providerIds].sort().join(","));
      if (definition) u.searchParams.set("definition", definition);
      return { method: "GET", url: u.toString() };
    },
    parse(dataset, text, providerIds) {
      let body;
      try { body = parseExactJson(text); } catch { throw new SourceFailure("malformed", "body is not JSON"); }
      if (!body || !Array.isArray(body.data)) throw new SourceFailure("malformed", "no data array");
      if (body.data.length === 0) throw new SourceFailure("empty-success", "data array is empty");
      const wanted = new Set(providerIds);
      const out = new Map();
      const definition = dataset.split(":")[1] || null;
      for (const item of body.data) {
        const id = item && typeof item.id === "string" ? item.id : null;
        if (!id || !wanted.has(id) || out.has(id)) continue; // unrequested or repeated ids are ignored
        out.set(id, dataset === "price" ? priceRecord(item) : supplyRecord(item, definition));
      }
      for (const id of wanted) if (!out.has(id)) out.set(id, "unavailable");
      return out;
    },
  });
}

function observedAt(item) {
  if (item.ts === undefined || item.ts === null) return { ok: true, at: null };
  const s = exactInt(item.ts);
  if (s == null) return { ok: false };
  const ms = s * 1000;
  return Number.isSafeInteger(ms) ? { ok: true, at: ms } : { ok: false };
}

function priceRecord(item) {
  const value = exactDecimal(item.price);
  const t = observedAt(item);
  if (value == null || !t.ok || typeof item.currency !== "string") return "malformed";
  return { value, unit: item.currency.toUpperCase(), observed_at: t.at };
}

function supplyRecord(item, definition) {
  const value = exactDecimal(item.amount, { integer: true });
  const decimals = exactInt(item.decimals);
  const t = observedAt(item);
  if (value == null || decimals == null || !t.ok) return "malformed";
  if (definition && item.definition !== definition) return "malformed"; // a different supply is not this one
  return { value, decimals, observed_at: t.at };
}
