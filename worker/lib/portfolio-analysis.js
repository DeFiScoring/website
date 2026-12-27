/**
 * worker/lib/portfolio-analysis.js — read-only server adapter that turns a
 * stored portfolio into one reproducible analysis: priced positions as of a
 * price snapshot, look-through (#230), concentration, and optionally one
 * scenario run (#231). Fixture-only: the reader is injected; no D1 adapter,
 * route or migration is included.
 *
 * Contract: docs/data-contracts/portfolio-adapter.md.
 *
 * Rules (each pinned by test/portfolio-adapter.mjs):
 *   - Read-only. The reader is reached only through a guard that allows the
 *     four read methods; any other method throws `read_only_violation`, and
 *     everything read is copied, so the adapter cannot change its source.
 *   - No look-ahead. A price observed after the analysis `as_of` is not used
 *     (the position is unpriced, and the reason is listed). A price older than
 *     `max_price_age_ms` makes the position stale.
 *   - Quantity × price is exact (decimal strings). A JS number price is refused.
 *   - No double count. Look-through value must equal priced position value
 *     exactly, or the analysis throws (conservation).
 *   - Provenance survives: each position and leg can be traced to its source
 *     and file row.
 *   - Inputs and as-of are attached; the same inputs give the same
 *     `analysis_id` and byte-identical output.
 *   - Uncertainty is explicit: every reason a figure is partial is listed,
 *     and every scenario result has a range or "range not available".
 *   - A failed read is never a zero total. When every stored position is a
 *     failed read, totals.valued is null, with valued_status "unavailable"
 *     and a reason; "0" is reserved for holdings that were read.
 *   - A relationship dated after `as_of` was not known then. It is not
 *     followed: its share stays opaque, and the reason is listed.
 *   - Every amount is in the currency of the prices, which `base_currency` in
 *     the output names. A portfolio kept in another currency gets its total in
 *     that currency as a separate `converted` block, and only from a dated
 *     rate the caller supplies. Without one, nothing is relabelled.
 *   - The output is deeply frozen.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import * as D from "./decimal.js";
import { lookThrough, concentration, DEFAULT_MAX_DEPTH, graphKnownBy } from "./lookthrough.js";
import { runScenario, canonicalJson } from "./scenarios.js";

// 1.1.0 (#229): when no position was read at all (every read failed), the
// valued total is null with valued_status "unavailable" and a reason, never "0".
// 1.2.0 (#230): inputs.base_currency is the currency of the amounts, not the
// portfolio's setting; `converted` and `requested_currency` cover the rest.
// Relationships dated after as_of are not followed.
export const ANALYSIS_CONTRACT_VERSION = "1.2.0";
export const READ_METHODS = Object.freeze(["getPortfolio", "listPositions", "getPrices", "getGraph"]);
export const DEFAULT_DIMENSIONS = Object.freeze(["underlying", "issuer", "bridge", "chain"]);
export const DEFAULT_MAX_PRICE_AGE_MS = 24 * 3600_000;

const NOTHING_READ = "every source read failed: nothing was read, so there is no total";

export class ReadOnlyViolation extends Error {
  constructor(prop) { super(`read_only_violation: ${String(prop)}`); this.code = "read_only_violation"; }
}

/** Wrap a reader so only READ_METHODS can be called, and every result is a copy. */
export function readOnly(reader, allowed = READ_METHODS) {
  return new Proxy(Object.create(null), {
    get(_, prop) {
      if (!allowed.includes(prop)) throw new ReadOnlyViolation(prop);
      const fn = reader?.[prop];
      if (typeof fn !== "function") throw new TypeError(`reader.${String(prop)} is not a function`);
      return async (...args) => structuredClone(await fn.apply(reader, args));
    },
    set(_, prop) { throw new ReadOnlyViolation(prop); },
    defineProperty(_, prop) { throw new ReadOnlyViolation(prop); },
    deleteProperty(_, prop) { throw new ReadOnlyViolation(prop); },
  });
}

/**
 * reader: {
 *   getPortfolio(id)            → { portfolio_id, base_currency, name? } | null
 *   listPositions(id)           → [{ position_id, source_id, holder_ref, chain, asset_id|null,
 *                                    quantity, read: "ok"|"failed", provenance, oracle_feeds?, lending? }]
 *   getPrices(snapshot_id)      → { snapshot_id, as_of, currency? (default USD), prices: { [asset_id]: { price, as_of, source } } } | null
 *   getGraph(registry_version)  → { registry_version, graph } | null
 * }
 * opts: { portfolio_id, as_of (ISO), price_snapshot_id, registry_version,
 *         dimensions?, max_depth?, max_price_age_ms?, scenario?: { template_id,
 *         template_version, horizon?, parameters, thresholds? }, evidence?,
 *         fx?: { pair: "USD/EUR", rate, as_of, source, version? } }
 * fx.rate is the price of one unit of the price currency in the portfolio's
 * currency. It values a total; it is not a price anyone can trade at.
 *
 * Returns { ok: true, analysis } (frozen) or { ok: false, error, http, … }.
 */
export async function analyzePortfolio(reader, opts) {
  const r = readOnly(reader);
  const { portfolio_id, as_of, price_snapshot_id, registry_version } = opts || {};
  const asOfMs = Date.parse(as_of);
  if (typeof portfolio_id !== "string" || !portfolio_id) return fail("invalid_request", 400, { field: "portfolio_id" });
  if (typeof as_of !== "string" || !Number.isFinite(asOfMs)) return fail("invalid_request", 400, { field: "as_of" });
  const maxAge = opts.max_price_age_ms ?? DEFAULT_MAX_PRICE_AGE_MS;
  const dims = opts.dimensions ?? DEFAULT_DIMENSIONS;

  const portfolio = await r.getPortfolio(portfolio_id);
  if (!portfolio) return fail("not_found", 404, { portfolio_id });
  const snapshot = await r.getPrices(price_snapshot_id);
  if (!snapshot) return fail("insufficient_inputs", 422, { missing: [{ input: "price_snapshot", id: price_snapshot_id ?? null }] });
  const registry = await r.getGraph(registry_version);
  if (!registry) return fail("insufficient_inputs", 422, { missing: [{ input: "registry", id: registry_version ?? null }] });
  const stored = await r.listPositions(portfolio_id);
  const priceCurrency = snapshot.currency ?? "USD";
  const wantedCurrency = portfolio.base_currency ?? "USD";

  const uncertainty = [];
  const note = (code, detail) => uncertainty.push({ code, ...detail });
  const provenance = {};
  const priced = [], notUsed = [], stale = [];

  for (const p of stored) {
    provenance[p.position_id] = { source_id: p.source_id, ...(p.provenance || {}) };
    const row = {
      position_id: p.position_id, source_id: p.source_id, holder_ref: p.holder_ref ?? null,
      chain: p.chain ?? null, asset_id: p.asset_id ?? null, quantity: p.quantity,
      value: null, read: p.read ?? "ok",
    };
    if (p.oracle_feeds) row.oracle_feeds = p.oracle_feeds;
    if (p.lending) row.lending = p.lending;
    const quote = p.asset_id ? snapshot.prices?.[p.asset_id] : null;
    if (row.read !== "failed" && quote && D.isDecimal(row.quantity)) {
      if (!D.isDecimal(quote.price)) throw new TypeError(`price for ${p.asset_id} must be a decimal string`);
      const qAt = Date.parse(quote.as_of);
      if (!Number.isFinite(qAt) || qAt > asOfMs) {
        notUsed.push({ position_id: p.position_id, asset_id: p.asset_id, reason: "price_after_as_of", price_as_of: quote.as_of ?? null });
      } else {
        row.value = D.mul(row.quantity, quote.price);
        row.price_as_of = quote.as_of;
        if (asOfMs - qAt > maxAge) { row.stale = true; stale.push({ position_id: p.position_id, asset_id: p.asset_id, price_as_of: quote.as_of }); }
      }
    }
    priced.push(row);
  }

  const known = graphKnownBy(registry.graph, asOfMs);
  if (known.later.length) note("relationship_after_as_of", { count: known.later.length, relationships: known.later, effect: "not followed; its share is opaque" });

  const lt = lookThrough(priced, known.graph, {
    maxDepth: opts.max_depth ?? DEFAULT_MAX_DEPTH,
    inputs: { registry_version: registry.registry_version, price_snapshot_id: snapshot.snapshot_id },
  });
  // Conservation: look-through only redistributes value; it never adds any.
  if (D.cmp(lt.totals.valued, lt.totals.positions_valued) !== 0) {
    throw new Error(`conservation failed: legs ${lt.totals.valued} vs positions ${lt.totals.positions_valued}`);
  }

  const conc = describe(lt, known.graph, { dims, maxDepth: opts.max_depth ?? DEFAULT_MAX_DEPTH, maxAge, stale, notUsed, note });

  const nothingRead = stored.length > 0 && stored.every((x) => x.read === "failed");
  const converted = wantedCurrency === priceCurrency ? null
    : convertTotals(nothingRead ? null : lt.totals, priceCurrency, wantedCurrency, opts.fx, { asOfMs, maxAge });
  if (converted?.valued === null) note("base_currency_not_converted", { requested: wantedCurrency, amounts_in: priceCurrency, reason: converted.reason });

  let scenario = null;
  if (opts.scenario) {
    const res = runScenario({
      ...opts.scenario, subject: { type: "portfolio", id: portfolio_id }, as_of,
    }, {
      snapshot_ids: [snapshot.snapshot_id], registry_version: registry.registry_version,
      legs: lt.legs, evidence: opts.evidence || {},
    });
    if (!res.ok) return res;
    scenario = res.run;
    for (const x of scenario.results) {
      if (x.status === "range_not_available") note("scenario_range_not_available", { metric: x.metric, reason: x.reason ?? null });
    }
  }

  const inputs = {
    portfolio_id, as_of, base_currency: priceCurrency,
    ...(converted ? { requested_currency: wantedCurrency } : {}),
    price_snapshot: { id: snapshot.snapshot_id, as_of: snapshot.as_of },
    registry_version: registry.registry_version,
    max_depth: opts.max_depth ?? DEFAULT_MAX_DEPTH, max_price_age_ms: maxAge,
    positions_sha256: hex(sha256(new TextEncoder().encode(canonicalJson(
      [...stored].sort((a, b) => (a.position_id < b.position_id ? -1 : 1)))))),
    position_count: stored.length,
  };
  const analysis = {
    contract_version: ANALYSIS_CONTRACT_VERSION,
    analysis_id: null,
    kind: "portfolio_analysis",
    inputs,
    totals: {
      valued: nothingRead ? null : lt.totals.valued, opaque: lt.totals.opaque,
      ...(nothingRead ? { valued_status: "unavailable", valued_reason: NOTHING_READ } : {}),
      unpriced_count: lt.totals.unpriced_count, unknown_count: lt.totals.unknown_count,
      unavailable_count: lt.totals.unavailable_count, duplicate_count: lt.totals.duplicate_count,
    },
    ...(converted ? { converted } : {}),
    lookthrough: { lookthrough_id: lt.lookthrough_id, legs: lt.legs, edges: lt.edges, guards: lt.guards, duplicates: lt.duplicates },
    concentration: conc,
    scenario,
    provenance,
    uncertainty,
  };
  analysis.analysis_id = "pfa_" + hex(sha256(new TextEncoder().encode(canonicalJson({
    inputs, ...(converted ? { converted } : {}), lookthrough_id: lt.lookthrough_id, scenario_run_id: scenario?.run_id ?? null,
  })))).slice(0, 32);
  return { ok: true, analysis: deepFreeze(analysis) };
}

/** Lists why the figures of a look-through are partial, and returns its concentration by each dimension. */
function describe(lt, graph, { dims, maxDepth, maxAge, stale, notUsed, note }) {
  const byStatus = (s) => lt.legs.filter((l) => l.status === s && l.direct !== false).map((l) => l.position_id);
  const unpriced = uniq(lt.legs.filter((l) => l.status === "unpriced").map((l) => l.position_id)).sort();
  const unknown = uniq(byStatus("unknown_asset")).sort();
  const unavailable = uniq(byStatus("unavailable")).sort();
  if (unpriced.length) note("unpriced_positions", { count: unpriced.length, position_ids: unpriced, effect: "excluded from valued totals" });
  if (notUsed.length) note("price_after_as_of", { count: notUsed.length, positions: notUsed, effect: "treated as unpriced; no look-ahead" });
  if (stale.length) note("stale_prices", { count: stale.length, positions: stale, max_age_ms: maxAge });
  if (unknown.length) note("unknown_assets", { count: unknown.length, position_ids: unknown, effect: "excluded from valued totals" });
  if (unavailable.length) note("unavailable_reads", { count: unavailable.length, position_ids: unavailable, effect: "no value and no zero" });
  if (!D.isZero(lt.totals.opaque)) {
    note("opaque_value", { value: lt.totals.opaque, share_of_valued: D.div(lt.totals.opaque, lt.totals.valued, 12),
      effect: "counted in the denominator, matched by no concentration key or scenario shock" });
  }
  if (lt.guards.max_depth_hit) note("max_depth_hit", { max_depth: maxDepth });
  if (lt.guards.cycles.length) note("cycles", { cycles: lt.guards.cycles });
  if (lt.duplicates.length) note("duplicates_removed", { count: lt.duplicates.length, duplicates: lt.duplicates });

  const conc = {};
  for (const by of dims) conc[by] = concentration(lt, by, graph);
  return conc;
}

/**
 * The same analysis from one stored look-through run (#230). The run holds its
 * valued rows and its relationships, so no price is read and nothing is priced
 * again. found: { run, result, graph, input_positions } of the portfolio store,
 * or run null for a portfolio with no holding. scenario: a stored scenario run
 * of this look-through, or null.
 */
export function analysisFromRun({ portfolio_id, requested_currency = null, found, depth = null, scenario = null, changed = null, as_of = null }) {
  const { run, graph = {}, input_positions: rows = [] } = found;
  const maxDepth = depth ?? run?.max_depth ?? DEFAULT_MAX_DEPTH;
  const lt = !run ? lookThrough([], {}) : maxDepth === run.max_depth ? found.result : lookThrough(rows, graph, { maxDepth, inputs: found.result.inputs });
  const uncertainty = [];
  const note = (code, detail) => uncertainty.push({ code, ...detail });
  const stale = rows.filter((p) => p.stale).map((p) => ({ position_id: p.position_id, asset_id: p.asset_id, price_as_of: p.price_as_of ?? null }));
  const concentration = describe(lt, graph, { dims: DEFAULT_DIMENSIONS, maxDepth, maxAge: DEFAULT_MAX_PRICE_AGE_MS, stale, notUsed: [], note });
  if (changed) note("positions_changed_since_run", { effect: "the figures are those of the stored run" });
  const nothingRead = rows.length > 0 && rows.every((p) => p.read === "failed");
  const currency = run?.currency ?? requested_currency ?? "USD";
  const converted = requested_currency && requested_currency !== currency ? convertTotals(lt.totals, currency, requested_currency, null, {}) : null;
  if (converted) note("base_currency_not_converted", { requested: requested_currency, amounts_in: currency, reason: converted.reason });
  const inputs = {
    portfolio_id, as_of: run?.as_of ?? as_of, base_currency: currency, ...(converted ? { requested_currency } : {}),
    // The run keeps the time of each price, not of the whole snapshot: the newest one used is stated.
    price_snapshot: run ? { id: lt.inputs.price_snapshot_id, as_of: rows.map((p) => p.price_as_of).filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null } : null,
    registry_version: lt.inputs.registry_version, max_depth: maxDepth, max_price_age_ms: DEFAULT_MAX_PRICE_AGE_MS,
    positions_sha256: hex(sha256(new TextEncoder().encode(canonicalJson([...rows].sort((a, b) => (a.position_id < b.position_id ? -1 : 1)))))),
    position_count: rows.length,
  };
  const analysis = {
    contract_version: ANALYSIS_CONTRACT_VERSION, analysis_id: null, kind: "portfolio_analysis", inputs,
    totals: {
      valued: nothingRead ? null : lt.totals.valued, opaque: lt.totals.opaque,
      ...(nothingRead ? { valued_status: "unavailable", valued_reason: NOTHING_READ } : {}),
      unpriced_count: lt.totals.unpriced_count, unknown_count: lt.totals.unknown_count,
      unavailable_count: lt.totals.unavailable_count, duplicate_count: lt.totals.duplicate_count,
    },
    ...(converted ? { converted } : {}),
    lookthrough: { lookthrough_id: lt.lookthrough_id, legs: lt.legs, edges: lt.edges, guards: lt.guards, duplicates: lt.duplicates },
    concentration, scenario,
    provenance: Object.fromEntries(rows.map((p) => [p.position_id, { source_id: p.source_id }])),
    uncertainty,
  };
  analysis.analysis_id = "pfa_" + hex(sha256(new TextEncoder().encode(canonicalJson({ inputs, lookthrough_id: lt.lookthrough_id, scenario_run_id: scenario?.run_id ?? null })))).slice(0, 32);
  return deepFreeze(analysis);
}

/** Totals in the portfolio's own currency, or null with the reason. Exact: no rounding. */
function convertTotals(totals, from, to, fx, { asOfMs, maxAge }) {
  const refuse = (reason) => ({ currency: to, valued: null, opaque: null, reason });
  if (!totals) return refuse("nothing_was_read");
  if (!fx) return refuse("no_fx_rate");
  if (fx.pair !== `${from}/${to}`) return refuse("fx_pair_mismatch");
  if (!D.isDecimal(fx.rate) || D.cmp(fx.rate, "0") <= 0) return refuse("invalid_fx_rate");
  const at = Date.parse(fx.as_of);
  if (!Number.isFinite(at) || !fx.source) return refuse("fx_rate_undated_or_unsourced");
  if (at > asOfMs) return refuse("fx_rate_after_as_of");
  if (asOfMs - at > maxAge) return refuse("stale_fx_rate");
  return { currency: to, valued: D.mul(totals.valued, fx.rate), opaque: D.mul(totals.opaque, fx.rate),
    fx: { pair: fx.pair, rate: D.normalize(fx.rate), as_of: fx.as_of, source: fx.source, version: fx.version ?? null } };
}

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}
function uniq(a) { return [...new Set(a)]; }
function hex(b) { return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""); }
function fail(error, http, detail) { return { ok: false, error, http, ...detail }; }
