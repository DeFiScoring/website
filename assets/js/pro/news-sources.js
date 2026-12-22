// assets/js/pro/news-sources.js
// ----------------------------------------------------------------------------
// Reviewed source register and permitted-use admission for dated news and
// governance evidence (#853). Pure: no DOM, no network, no feed. Nothing here
// fetches anything: an item exists only because a reviewed source was
// registered with it. Defaults are synthetic documents and approved internal
// evidence.
//
//   validateSource(source)                        → problems[]
//   decideUse(source, { use, audience, territory, at }, { licenceCheck })
//                                                 → { allowed, reason }
//   itemTimes(item)                               → the six times, unknown kept unknown
//   newsComparison(register, items, ctx)          → comparison or an explicit "unavailable"
//   removeSource(state, source_id, at)            → { state, invalidated }
//   outputItems(state, items, output, ctx)        → items allowed in an export, recap or model context
//
// Fail-closed: an unknown use, an unreviewed or removed source, a missing
// right, a new audience or territory, an expired right, or a licensed source
// whose licence the register does not permit is denied, with the reason.
// ----------------------------------------------------------------------------

export const SOURCE_KINDS = Object.freeze([
  "onchain_event", "governance_record", "issuer_notice", "regulator_release", "licensed_reporting", "synthetic_document", "internal_evidence",
]);
/** Kinds that are not third-party news: they stay usable when no external source is admitted. */
export const FIRST_PARTY = Object.freeze(["onchain_event", "synthetic_document", "internal_evidence"]);
export const USES = Object.freeze(["internal_display", "model_ingestion", "derived_summary", "quote", "redistribution"]);
/** Retrieval policies a source may have. There is no remote browsing and no hidden feed. */
export const RETRIEVAL = Object.freeze(["manual_upload", "reviewed_snapshot", "onchain_index"]);
export const TIME_FIELDS = Object.freeze(["occurrence_at", "published_at", "first_observed_at", "effective_at", "corrected_at", "knowledge_cutoff"]);
/** Which use an output needs. A model context is ingestion; a recap is a derived summary; an export leaves the product. */
export const OUTPUT_USE = Object.freeze({ display: "internal_display", recap: "derived_summary", model_context: "model_ingestion", export: "redistribution" });
/** The licence-register channel a use maps to, for licensed reporting. */
const LICENCE_CHANNEL = { internal_display: "page", derived_summary: "page", quote: "page", redistribution: "export", model_ingestion: null };

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const OPAQUE = /^ev_[A-Za-z0-9_-]{4,64}$/;
const named = (value) => typeof value === "string" && value.trim().length > 0;
const values = (value) => Array.isArray(value) && value.length > 0 && value.every(named);

function timestamp(value) {
  if (typeof value !== "string" || !ISO.test(value)) return NaN;
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 19) === value.slice(0, 19) ? at : NaN;
}

export function validateSource(s) {
  const p = [];
  if (!s || typeof s !== "object") return ["not a source record"];
  if (!named(s.source_id)) p.push("missing source_id");
  if (!SOURCE_KINDS.includes(s.kind)) p.push("unknown source kind");
  if (!named(s.reviewed?.by) || !Number.isFinite(timestamp(s.reviewed.at))) p.push("not reviewed");
  if (!RETRIEVAL.includes(s.retrieval_policy)) p.push("retrieval policy not allowed");
  if (!Number.isInteger(s.retention_days) || s.retention_days < 0) p.push("missing retention");
  if (!Number.isFinite(timestamp(s.revision_at))) p.push("missing revision time");
  if (!OPAQUE.test(s.evidence_ref || "")) p.push("evidence reference is not opaque");
  if (s.kind === "licensed_reporting" && !s.licence_id) p.push("licensed reporting without a licence id");
  for (const u of Object.keys(s.rights || {})) if (!USES.includes(u)) p.push(`unknown use ${u}`);
  return p;
}

/**
 * May this source be used for `use`, for `audience` in `territory`, at `at`?
 * `licenceCheck(licence_id, channel, at)` is the licence register's decision
 * (worker/lib/licence-register.js fieldDecision); without it, licensed
 * reporting is denied.
 */
export function decideUse(source, { use, audience, territory, at } = {}, { licenceCheck = null } = {}) {
  if (!USES.includes(use)) return { allowed: false, reason: "unknown_use" };
  const problems = validateSource(source);
  if (problems.length) return { allowed: false, reason: "source_not_admitted", problems };
  if (source.removed_at) return { allowed: false, reason: "source_removed" };
  const r = source.rights?.[use];
  if (!r) return { allowed: false, reason: "permission_missing" };
  if (!named(audience) || !values(r.audiences) || !r.audiences.includes(audience)) return { allowed: false, reason: "audience_not_granted" };
  if (!named(territory) || !values(r.territories) || (!r.territories.includes("*") && !r.territories.includes(territory))) return { allowed: false, reason: "territory_not_granted" };
  const useTime = timestamp(at);
  if (!Number.isFinite(useTime)) return { allowed: false, reason: "time_unknown" };
  for (const bound of [r.from, r.until]) {
    if (bound != null && !Number.isFinite(timestamp(bound))) {
      return { allowed: false, reason: "right_time_invalid" };
    }
  }
  if (r.from != null && useTime < Date.parse(r.from)) return { allowed: false, reason: "right_not_yet_valid" };
  if (r.until != null && useTime >= Date.parse(r.until)) return { allowed: false, reason: "right_expired" };
  if (timestamp(source.reviewed.at) > useTime || timestamp(source.revision_at) > useTime) return { allowed: false, reason: "source_not_known_at_cutoff" };
  if (source.kind === "licensed_reporting") {
    const channel = LICENCE_CHANNEL[use];
    if (!channel || typeof licenceCheck !== "function") return { allowed: false, reason: "licence_not_checked" };
    const d = licenceCheck(source.licence_id, channel, at);
    if (d?.decision !== "permitted" && !(d?.decision === "permitted_with_attribution" && named(d.attribution))) {
      return { allowed: false, reason: `licence_${d?.reason || "withheld"}` };
    }
    return { allowed: true, attribution: d.attribution || null };
  }
  return { allowed: true };
}

/** Each time on its own. A missing or malformed time is "unknown", never filled from another. */
export function itemTimes(item) {
  return Object.fromEntries(TIME_FIELDS.map((f) => [f, Number.isFinite(timestamp(item?.[f])) ? item[f] : "unknown"]));
}

/**
 * The news comparison for a view. Without an admitted external source it is
 * "unavailable", and the permitted on-chain and internal evidence stays.
 */
export function newsComparison(register, items, ctx = {}) {
  const { items: visible } = outputItems({ sources: register }, items, "display", ctx);
  const firstPartyIds = new Set(register.filter((source) => FIRST_PARTY.includes(source?.kind)).map((source) => source.source_id));
  const external = visible.filter((it) => !firstPartyIds.has(it.source_id));
  const firstParty = visible.filter((it) => firstPartyIds.has(it.source_id));
  const hidden = items.length - visible.length;
  if (!external.length) {
    return { state: "unavailable", reason: "No external news source is admitted for this view.", evidence: firstParty, external: [], hidden_items: hidden, remote_browsing: false };
  }
  return { state: "available", evidence: firstParty, external, hidden_items: hidden, remote_browsing: false };
}

/** Register state: sources plus the caches built from their items. */
export function registerState(sources, caches = {}) {
  return { sources: sources.map((s) => ({ ...s })), caches: { ...caches } };
}

/**
 * Remove a source. Every cache holding one of its items is invalidated and
 * returned by key, so recaps, exports and model contexts are rebuilt without it.
 */
export function removeSource(state, source_id, at, items = []) {
  if (!state.sources.some((s) => s.source_id === source_id)) return { state, invalidated: [] };
  const removal = timestamp(at);
  if (!Number.isFinite(removal)) throw new TypeError("Removal requires a valid timestamp");
  const sources = state.sources.map((s) => s.source_id === source_id && !(timestamp(s.removed_at) <= removal) ? { ...s, removed_at: at } : s);
  const sourceByItem = new Map();
  for (const item of items) {
    const current = named(item.source_id) ? item.source_id : null;
    if (sourceByItem.has(item.item_id) && sourceByItem.get(item.item_id) !== current) sourceByItem.set(item.item_id, null);
    else sourceByItem.set(item.item_id, current);
  }
  // Keep a cache only when every dependency is known to come from another source.
  const kept = [];
  const invalidated = [];
  for (const [key, ids] of Object.entries(state.caches)) {
    if (ids.some((id) => !sourceByItem.get(id) || sourceByItem.get(id) === source_id)) invalidated.push(key);
    else kept.push([key, ids]);
  }
  invalidated.sort();
  return { state: { sources, caches: Object.fromEntries(kept) }, invalidated };
}

/** Items allowed into one output. A removed or restricted item never reappears here. */
export function outputItems(state, items, output, { audience, territory, at, cutoff = at, licenceCheck = null } = {}) {
  const use = Object.hasOwn(OUTPUT_USE, output) ? OUTPUT_USE[output] : null;
  if (!use) return { items: [], denied: items.map((i) => ({ item_id: i.item_id, reason: "unknown_output" })) };
  const byId = new Map();
  for (const source of state.sources) {
    if (named(source?.source_id)) byId.set(source.source_id, byId.has(source.source_id) ? null : source);
  }
  const asOf = timestamp(cutoff);
  if (!Number.isFinite(asOf) || asOf > timestamp(at)) return { items: [], denied: items.map((i) => ({ item_id: i.item_id, reason: "cutoff_unknown" })) };
  const out = [], denied = [];
  for (const it of items) {
    const s = byId.get(it.source_id);
    const d = s ? decideUse(s, { use, audience, territory, at }, { licenceCheck })
      : { allowed: false, reason: byId.has(it.source_id) ? "source_ambiguous" : "source_unknown" };
    let reason = d.reason;
    if (d.allowed && (timestamp(s.reviewed.at) > asOf || timestamp(s.revision_at) > asOf)) reason = "source_not_known_at_cutoff";
    if (d.allowed && (!(timestamp(it.first_observed_at) <= asOf) || (it.corrected_at != null && !(timestamp(it.corrected_at) <= asOf)))) {
      reason ||= "item_not_known_at_cutoff";
    }
    if (!reason && output === "recap" && !named(it.derived_summary)) reason = "summary_unavailable";
    if (reason) denied.push({ item_id: it.item_id, reason });
    else {
      const item = output === "recap" ? { item_id: it.item_id, source_id: it.source_id, ...itemTimes(it), derived_summary: it.derived_summary } : it;
      out.push(d.attribution ? { ...item, attribution: d.attribution } : item);
    }
  }
  return { items: out, denied };
}
