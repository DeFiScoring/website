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

export function validateSource(s) {
  const p = [];
  if (!s || typeof s !== "object") return ["not a source record"];
  if (typeof s.source_id !== "string" || !s.source_id) p.push("missing source_id");
  if (!SOURCE_KINDS.includes(s.kind)) p.push("unknown source kind");
  if (!s.reviewed || !s.reviewed.by || !ISO.test(s.reviewed.at || "")) p.push("not reviewed");
  if (!RETRIEVAL.includes(s.retrieval_policy)) p.push("retrieval policy not allowed");
  if (!Number.isInteger(s.retention_days) || s.retention_days < 0) p.push("missing retention");
  if (!ISO.test(s.revision_at || "")) p.push("missing revision time");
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
  if (!Array.isArray(r.audiences) || !r.audiences.includes(audience)) return { allowed: false, reason: "audience_not_granted" };
  if (Array.isArray(r.territories) && !r.territories.includes("*") && !r.territories.includes(territory)) return { allowed: false, reason: "territory_not_granted" };
  const useTime = Date.parse(at);
  if (!ISO.test(at || "") || !Number.isFinite(useTime)) return { allowed: false, reason: "time_unknown" };
  for (const bound of [r.from, r.until]) {
    if (bound != null && (!ISO.test(bound) || !Number.isFinite(Date.parse(bound)))) {
      return { allowed: false, reason: "right_time_invalid" };
    }
  }
  if (r.from != null && useTime < Date.parse(r.from)) return { allowed: false, reason: "right_not_yet_valid" };
  if (r.until != null && useTime > Date.parse(r.until)) return { allowed: false, reason: "right_expired" };
  if (source.kind === "licensed_reporting") {
    const channel = LICENCE_CHANNEL[use];
    if (!channel || typeof licenceCheck !== "function") return { allowed: false, reason: "licence_not_checked" };
    const d = licenceCheck(source.licence_id, channel, at);
    if (!d || d.decision === "withheld") return { allowed: false, reason: `licence_${d?.reason || "withheld"}` };
    return { allowed: true, attribution: d.attribution || null };
  }
  return { allowed: true };
}

/** Each time on its own. A missing or malformed time is "unknown", never filled from another. */
export function itemTimes(item) {
  return Object.fromEntries(TIME_FIELDS.map((f) => [f, ISO.test(item?.[f] || "") ? item[f] : "unknown"]));
}

/**
 * The news comparison for a view. Without an admitted external source it is
 * "unavailable", and the permitted on-chain and internal evidence stays.
 */
export function newsComparison(register, items, { audience, territory, at, licenceCheck = null } = {}) {
  const byId = new Map(register.map((s) => [s.source_id, s]));
  const allowed = (it) => { const s = byId.get(it.source_id); return s && decideUse(s, { use: "internal_display", audience, territory, at }, { licenceCheck }).allowed; };
  const visible = items.filter(allowed);
  const external = visible.filter((it) => !FIRST_PARTY.includes(byId.get(it.source_id).kind));
  const firstParty = visible.filter((it) => FIRST_PARTY.includes(byId.get(it.source_id).kind));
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
  const sources = state.sources.map((s) => (s.source_id === source_id ? { ...s, removed_at: at } : s));
  const gone = new Set(items.filter((i) => i.source_id === source_id).map((i) => i.item_id));
  const invalidated = Object.keys(state.caches).filter((k) => state.caches[k].some((id) => gone.has(id))).sort();
  const caches = Object.fromEntries(Object.entries(state.caches).filter(([k]) => !invalidated.includes(k)));
  return { state: { sources, caches }, invalidated };
}

/** Items allowed into one output. A removed or restricted item never reappears here. */
export function outputItems(state, items, output, { audience, territory, at, licenceCheck = null } = {}) {
  const use = OUTPUT_USE[output];
  if (!use) return { items: [], denied: items.map((i) => ({ item_id: i.item_id, reason: "unknown_output" })) };
  const byId = new Map(state.sources.map((s) => [s.source_id, s]));
  const out = [], denied = [];
  for (const it of items) {
    const s = byId.get(it.source_id);
    const d = s ? decideUse(s, { use, audience, territory, at }, { licenceCheck }) : { allowed: false, reason: "source_unknown" };
    if (d.allowed) out.push(it); else denied.push({ item_id: it.item_id, reason: d.reason });
  }
  return { items: out, denied };
}
