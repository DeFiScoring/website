// assets/js/pro/report-packet.js
// ----------------------------------------------------------------------------
// The offline packet of one Pro report (#870): the figures of the preview on
// screen, in a file that a reader without a network can recompute. Built here
// in the browser; nothing is uploaded and no model is used. The page asks for
// the same permission as the JSON export before it calls this.
//
// Format ds-offline-packet/3, docs/data-contracts/offline-packet.md. A report
// holds no opening and closing balance, so `valuation` is null with a reason.
// Notes, wallet addresses, scenarios and commentary are never in the file.
// ----------------------------------------------------------------------------

import { dec, digestOf, fixed } from "./canon.js";
import { layoutScope } from "./export.js";
import { MAX_PACKET_BYTES, readPacket } from "./offline-reader.js";

export const REPORT_PACKET_SCHEMA = "ds-offline-packet/3";
export const PACKET_WARNING = "Copies already exported cannot be recalled or updated by DeFi Scoring.";

/** Why there is no packet, in words for the page. */
export const PACKET_REASONS = Object.freeze({
  not_ready: "The offline packet needs a report whose figures can be shown.",
  fields_restricted: "Some figures in this report are restricted, so it has no offline packet.",
  sections_hidden: "The offline packet needs the Exposure and Loans sections. Turn them on and preview again.",
  not_usd: "The offline packet is in US dollars. Show the report in USD, or start one from a portfolio priced in USD.",
  too_large: "This report is too large for an offline packet.",
  not_reproducible: "The figures could not be recomputed exactly, so no offline packet was made.",
});

const fail = (code) => ({ ok: false, code, reason: PACKET_REASONS[code] });

/**
 * model: the preview (previewModel); revision: the frozen report it was made from.
 * → { ok, packet, file: { name, mime, text } } | { ok: false, code, reason }
 */
export function reportPacket(model, revision, { now = Date.now() } = {}) {
  if (model?.status !== "ready" || model.audience !== "owner" || !revision || model.revision_digest !== revision.digest) return fail("not_ready");
  // A redacted copy could not be recomputed.
  if (model.redactions.length) return fail("fields_restricted");
  const shown = layoutScope(model), sections = shown.sections.map((s) => s.id);
  if (!sections.includes("exposure") || !sections.includes("loans")) return fail("sections_hidden");
  if (model.currency !== "USD") return fail("not_usd");

  // The preview rounds each amount for display. The packet carries the exact one, so sums and ratios can be repeated.
  const source = new Map(revision.positions.map((p) => [p.id, p])), rate = model.fx?.rate ?? "1";
  const amount = (id) => { const v = source.get(id).value; return v === null ? null : dec.round(dec.mul(v, rate), 18); };
  const alias = (row) => row.account || "Book";
  const scope = (market, row) => `${market}|${alias(row)}|account`;
  const assets = shown.positions.filter((p) => p.kind !== "debt");
  const loans = shown.positions.filter((p) => p.kind === "debt" || p.kind === "collateral");
  const health = (shown.scenarios.find((s) => s.id === "baseline")?.markets ?? [])
    .map((m) => ({ scope: scope(m.market, m), health_factor: m.health_factor, breached: m.breach }));
  const total = dec.sum(assets.filter((p) => p.status === "assessed").map((p) => amount(p.id)));

  const body = {
    schema: REPORT_PACKET_SCHEMA,
    ...(model.simulated ? { simulated: model.simulated } : {}),
    exported_at: new Date(now).toISOString(),
    book: { alias: model.title },
    revision: model.revision_id, revision_digest: model.revision_digest, cutoff: model.cutoff, mode: model.mode,
    method: { id: model.model.id, version: model.model.version },
    // This page cannot know whether a newer report exists.
    correction_at_export: { status: "unconfirmed_at_export" },
    units: { money: "USD, decimal string; totals 2 dp, half-even", health_factor: "ratio, 6 dp, half-even; below 1 never shows as 1", threshold: "ratio" },
    coverage: { assessed: model.coverage.assessed, total: model.coverage.total },
    scope_aliases: [...new Set(shown.positions.map(alias))],
    holdings: assets.map((p) => ({ id: p.id, alias: alias(p), asset: p.asset, value_usd: p.status === "assessed" ? amount(p.id) : null,
      supported: p.status === "assessed", ...(p.status === "assessed" ? {} : { reason: p.reason }) })),
    loan_inputs: loans.map((p) => ({ scope: scope(source.get(p.id).market_id || "default", p), side: p.kind, asset: p.asset,
      value_usd: p.status === "assessed" ? amount(p.id) : null,
      ...(p.kind === "collateral" && source.get(p.id).liquidation_threshold !== null ? { threshold: source.get(p.id).liquidation_threshold } : {}) })),
    valuation: null, valuation_reason: "not_in_report",
    published: { subtotal_usd: fixed(total, 2), unsupported: assets.filter((p) => p.status !== "assessed").map((p) => p.id),
      breached: health.filter((m) => m.breached).map((m) => m.scope),
      loans: health.map(({ breached, ...m }) => m), pnl_usd: null },
    limitations: ["The subtotal counts assessed assets. Debt is not subtracted.", "Holdings that were not assessed are listed and left out of the subtotal, not valued at zero.",
      "No health factor is given across accounts or markets.", "The report holds no opening and closing balance, so there is no profit or loss.",
      "This file is a snapshot at the cutoff; it does not update.", PACKET_WARNING],
    evidence_index: revision.evidence.map((e) => ({ id: e.id, class: "report", ...(/^sha256:[0-9a-f]{64}$/.test(e.digest ?? "") ? { digest: e.digest } : {}) })),
    permissions: { use: "personal analysis of this book", redistribution: "not granted", inference: "none generated by DeFi Scoring" },
    excluded: ["notes", "wallet addresses", "scenarios", "commentary", "authentication material"],
  };
  const packet = { ...body, digest: digestOf(body) };
  const text = JSON.stringify(packet, null, 2) + "\n";
  if (new TextEncoder().encode(text).length > MAX_PACKET_BYTES) return fail("too_large");
  // The file is only offered when the reader gets the report's own figures out of it.
  const read = readPacket(text, { now });
  if (read.state !== "checksum_ok" || !read.matches_published) return fail("not_reproducible");
  return { ok: true, packet, file: { name: `defiscoring-offline-${model.cutoff.slice(0, 10)}-${packet.digest.slice(7, 19)}.json`, mime: "application/json", text } };
}
