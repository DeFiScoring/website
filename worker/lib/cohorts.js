// Cohorts and last-complete-cohort selection (#198). Pure: no I/O, no
// bindings, no clock. Storage (D1 `cohorts` rows and a `current_cohort`
// pointer per dataset) is a later, #200-allocated migration; this module
// fixes the rules that storage must follow.
//
// A crawl writes items into a *staging* cohort. The cohort becomes
// *complete* when every expected subject has an item, observed or carrying
// an explicit exception status (#119). Only a complete cohort is promoted,
// by one compare-and-swap of the dataset's pointer. A failed or incomplete
// crawl never moves the pointer, so readers keep the last complete cohort
// with its original as_of, labelled stale once past the freshness budget.
//
// Freshness budgets belong to #146 (worker/lib/freshness.js). selectServed()
// takes the evaluation as an injected function with that module's result
// shape: { freshness: "fresh"|"stale"|"expired"|"unknown-age"|"invalid-age",
// status, usable, age_ms }.
//
// Contract: docs/data-contracts/cohorts.md.

export const COHORTS_CONTRACT_VERSION = "1";

export const COHORT_STATE = Object.freeze({
  STAGING: "staging",
  COMPLETE: "complete",
  PROMOTED: "promoted",
  SUPERSEDED: "superseded",
  ABANDONED: "abandoned",
});

export const VIEW = Object.freeze({
  FRESH: "fresh",
  STALE: "stale",
  PARTIAL: "partial",
  UNAVAILABLE: "unavailable",
});

// #119 words. Every one of them is an explicit answer about a subject, so any
// of them satisfies completeness; a subject with no item does not.
export const ITEM_STATUSES = Object.freeze([
  "observed", "observed_zero", "stale", "partial", "unavailable",
  "insufficient", "unpriced", "demo", "conflicting",
]);
const OBSERVED = new Set(["observed", "observed_zero"]);

// Stable reason codes. Documented one by one in cohorts.md.
export const REASON = Object.freeze({
  NO_COMPLETE_COHORT: "no_complete_cohort",
  PROMOTED_COHORT_MISSING: "promoted_cohort_missing",
  WITHIN_BUDGET: "within_budget",
  PAST_STALE_BUDGET: "past_stale_budget",
  PAST_WITHHOLD_BUDGET: "past_withhold_budget",
  UNKNOWN_AGE: "unknown_age",
  INVALID_AGE: "invalid_age",
  PARTIAL_BY_POLICY: "partial_by_policy",
  MISSING_SUBJECTS: "missing_subjects",
  UNEXPECTED_SUBJECTS: "unexpected_subjects",
  BELOW_MIN_COVERAGE: "below_min_coverage",
  NOT_STAGING: "not_staging",
  NOT_COMPLETE: "not_complete",
  POINTER_MOVED: "pointer_moved",
  OLDER_THAN_CURRENT: "older_than_current",
  DATASET_MISMATCH: "dataset_mismatch",
  WITHDRAWN: "withdrawn",
  CACHED_NOT_CURRENT: "cached_not_current",
  CACHED_NOT_PROMOTED: "cached_not_promoted",
  CACHED_UNREADABLE: "cached_unreadable",
  DUPLICATE_SUBJECT: "duplicate_subject",
  BAD_STATUS: "bad_status",
  VALUE_WITHOUT_OBSERVATION: "value_without_observation",
  CRAWL_FAILED: "crawl_failed",
  NO_OBSERVATIONS: "no_observations",
});

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function fail(reason, extra = {}) {
  return { ok: false, reason, ...extra };
}

/** A new staging cohort. as_of is the observation time the cohort describes. */
export function newCohort({ dataset, cohort_id, as_of, started_at }) {
  if (!dataset || !cohort_id) throw new TypeError("newCohort: dataset and cohort_id required");
  if (!ISO_RE.test(as_of || "") || !ISO_RE.test(started_at || "")) throw new TypeError("newCohort: as_of and started_at must be ISO-8601 UTC");
  return Object.freeze({
    dataset, cohort_id, as_of, started_at,
    state: COHORT_STATE.STAGING, items: Object.freeze({}), reason: null,
    completed_at: null, coverage: null, partial: false,
  });
}

/**
 * Add one subject's item to a staging cohort. Returns { ok, cohort } or
 * { ok:false, reason }. An item is { subject_id, status, value?, reason? }.
 * A non-observed status carries a reason and no value (no zero-fill).
 * Re-adding the same subject with identical content is a no-op (replay);
 * different content is refused: a crawl does not restate inside a cohort.
 */
export function addItem(cohort, item) {
  if (cohort.state !== COHORT_STATE.STAGING) return fail(REASON.NOT_STAGING);
  if (!item || !item.subject_id) return fail(REASON.BAD_STATUS);
  if (!ITEM_STATUSES.includes(item.status)) return fail(REASON.BAD_STATUS);
  if (!OBSERVED.has(item.status) && item.status !== "partial" && item.status !== "stale") {
    if (item.value !== undefined && item.value !== null) return fail(REASON.VALUE_WITHOUT_OBSERVATION);
    if (!item.reason) return fail(REASON.BAD_STATUS, { detail: "non-observed item needs a reason" });
  }
  const norm = canonical({ subject_id: item.subject_id, status: item.status, value: item.value ?? null, reason: item.reason ?? null });
  const prev = cohort.items[item.subject_id];
  if (prev) {
    if (canonical(prev) === norm) return { ok: true, cohort, replayed: true };
    return fail(REASON.DUPLICATE_SUBJECT, { subject_id: item.subject_id });
  }
  const items = Object.freeze({ ...cohort.items, [item.subject_id]: JSON.parse(norm) });
  return { ok: true, cohort: Object.freeze({ ...cohort, items }) };
}

/**
 * Completeness of a cohort against the expected subject list (from the
 * registry, #110). Returns { complete, coverage, observed, exceptions,
 * missing, unexpected }. coverage = observed subjects / expected.
 */
export function completeness(cohort, expectedSubjects) {
  const expected = new Set(expectedSubjects);
  const present = Object.keys(cohort.items);
  const missing = [...expected].filter((s) => !(s in cohort.items)).sort();
  const unexpected = present.filter((s) => !expected.has(s)).sort();
  const observed = present.filter((s) => expected.has(s) && OBSERVED.has(cohort.items[s].status)).length;
  const exceptions = present.filter((s) => expected.has(s) && !OBSERVED.has(cohort.items[s].status)).sort();
  return {
    complete: missing.length === 0 && unexpected.length === 0 && expected.size > 0,
    coverage: expected.size ? observed / expected.size : 0,
    observed, exceptions, missing, unexpected,
  };
}

/**
 * Close a crawl. A cohort meeting the rule becomes `complete`. Otherwise it
 * stays unpromotable: `abandoned` with the reason (missing subjects, nothing
 * observed at all, coverage below policy). policy: { allowPartial?: boolean, minCoverage?: number }.
 * allowPartial lets a dataset whose policy explicitly permits it complete
 * with missing subjects, marked partial with its coverage.
 */
export function finalize(cohort, expectedSubjects, { completed_at, policy = {} } = {}) {
  if (cohort.state !== COHORT_STATE.STAGING) return fail(REASON.NOT_STAGING);
  const c = completeness(cohort, expectedSubjects);
  const minCoverage = policy.minCoverage ?? 0;
  let reason = null;
  if (c.unexpected.length) reason = REASON.UNEXPECTED_SUBJECTS;
  else if (c.missing.length && !policy.allowPartial) reason = REASON.MISSING_SUBJECTS;
  // A crawl in which nothing was observed is a failed crawl, whatever the
  // policy: promoting it would replace the last complete cohort with nothing.
  // A verified empty read is observed_zero, which counts as observed.
  else if (c.observed === 0) reason = REASON.NO_OBSERVATIONS;
  else if (c.coverage < minCoverage) reason = REASON.BELOW_MIN_COVERAGE;
  if (reason) {
    return { ok: false, reason, completeness: c, cohort: Object.freeze({ ...cohort, state: COHORT_STATE.ABANDONED, reason, coverage: c.coverage }) };
  }
  return {
    ok: true, completeness: c,
    cohort: Object.freeze({
      ...cohort, state: COHORT_STATE.COMPLETE, completed_at: completed_at ?? null,
      coverage: c.coverage, partial: c.missing.length > 0,
      reason: c.missing.length ? REASON.PARTIAL_BY_POLICY : null,
    }),
  };
}

/** Mark a crawl as failed without touching anything already promoted. */
export function abandon(cohort, reason = REASON.CRAWL_FAILED) {
  if (cohort.state !== COHORT_STATE.STAGING && cohort.state !== COHORT_STATE.COMPLETE) return fail(REASON.NOT_STAGING);
  return { ok: true, cohort: Object.freeze({ ...cohort, state: COHORT_STATE.ABANDONED, reason }) };
}

/** Empty pointer for a dataset: nothing has ever been promoted. */
export function emptyPointer(dataset) {
  return Object.freeze({ dataset, current: null, previous: null, version: 0 });
}

/**
 * Promote a complete cohort by compare-and-swap on the pointer. `expected`
 * is the pointer version the caller read; if the pointer moved since, this
 * promotion loses (POINTER_MOVED) and the cohort is reported superseded.
 * A cohort describing an older as_of than the current one never replaces it.
 * Returns { ok, pointer, promoted, superseded } or { ok:false, reason, cohort }.
 * `current` is the currently promoted cohort object (or null).
 */
export function promote(pointer, cohort, { expectedVersion, current = null }) {
  if (cohort.dataset !== pointer.dataset) return fail(REASON.DATASET_MISMATCH);
  if (cohort.state !== COHORT_STATE.COMPLETE) return fail(REASON.NOT_COMPLETE);
  if (pointer.version !== expectedVersion) {
    return fail(REASON.POINTER_MOVED, { cohort: Object.freeze({ ...cohort, state: COHORT_STATE.SUPERSEDED, reason: REASON.POINTER_MOVED }) });
  }
  if (current && current.cohort_id === pointer.current && current.as_of > cohort.as_of) {
    return fail(REASON.OLDER_THAN_CURRENT, { cohort: Object.freeze({ ...cohort, state: COHORT_STATE.SUPERSEDED, reason: REASON.OLDER_THAN_CURRENT }) });
  }
  const next = Object.freeze({ dataset: pointer.dataset, current: cohort.cohort_id, previous: pointer.current, version: pointer.version + 1 });
  return {
    ok: true,
    pointer: next,
    promoted: Object.freeze({ ...cohort, state: COHORT_STATE.PROMOTED }),
    superseded: current ? Object.freeze({ ...current, state: COHORT_STATE.SUPERSEDED, reason: null }) : null,
  };
}

const FRESHNESS_TO_VIEW = {
  fresh: [VIEW.FRESH, REASON.WITHIN_BUDGET, true],
  stale: [VIEW.STALE, REASON.PAST_STALE_BUDGET, true],
  expired: [VIEW.STALE, REASON.PAST_WITHHOLD_BUDGET, false],
  "unknown-age": [VIEW.STALE, REASON.UNKNOWN_AGE, false],
  "invalid-age": [VIEW.STALE, REASON.INVALID_AGE, false],
};

/**
 * What readers get. Never an empty or partial substitute for the promoted
 * cohort, never a fresh label on data past its budget.
 *
 *   pointer    the dataset's pointer
 *   getCohort  (cohort_id) => cohort | null
 *   evaluate   (as_of) => #146 freshness result
 *   latest     optional: the most recent crawl's cohort (any state), so the
 *              answer can say why it is not fresher (e.g. abandoned: crawl_failed)
 *
 * Returns { view, reason, usable, status, cohort_id, as_of, age_ms, coverage,
 *           items, refresh }.
 * `usable` follows #146: false once past the withhold budget (shown, not
 * used in scores/ranks). `status` is the #119 word for the cohort as a whole.
 */
export function selectServed({ pointer, getCohort, evaluate, latest = null, withdrawn = () => false }) {
  const refresh = latest && latest.cohort_id !== pointer.current
    ? { cohort_id: latest.cohort_id, state: latest.state, reason: latest.reason ?? null }
    : null;
  if (!pointer.current) {
    return { view: VIEW.UNAVAILABLE, reason: REASON.NO_COMPLETE_COHORT, usable: false, status: "unavailable",
      cohort_id: null, as_of: null, age_ms: null, coverage: null, items: null, refresh };
  }
  // A withdrawn publication is never served as current, even if it is the
  // pointer's cohort: the answer is an explicit unavailability.
  if (withdrawn(pointer.current) === true) {
    return { view: VIEW.UNAVAILABLE, reason: REASON.WITHDRAWN, usable: false, status: "unavailable",
      cohort_id: pointer.current, as_of: null, age_ms: null, coverage: null, items: null, refresh };
  }
  const c = getCohort(pointer.current);
  if (!c) {
    return { view: VIEW.UNAVAILABLE, reason: REASON.PROMOTED_COHORT_MISSING, usable: false, status: "unavailable",
      cohort_id: pointer.current, as_of: null, age_ms: null, coverage: null, items: null, refresh };
  }
  const f = evaluate(c.as_of);
  const [view0, reason0, usable] = FRESHNESS_TO_VIEW[f.freshness] || [VIEW.STALE, REASON.UNKNOWN_AGE, false];
  // A partial cohort (allowed by policy) is labelled partial while fresh; once
  // past budget, staleness is the more urgent fact and wins the label.
  const view = c.partial && view0 === VIEW.FRESH ? VIEW.PARTIAL : view0;
  const reason = c.partial && view0 === VIEW.FRESH ? REASON.PARTIAL_BY_POLICY : reason0;
  const status = !usable ? "unavailable" : view === VIEW.STALE ? "stale" : view === VIEW.PARTIAL ? "partial" : "observed";
  return {
    view, reason, usable, status,
    cohort_id: c.cohort_id, as_of: c.as_of, age_ms: f.age_ms ?? null,
    coverage: c.coverage, items: c.items, refresh,
  };
}

/**
 * Read a cohort through a cache copy without trusting the copy. The pointer
 * (read from D1) decides which cohort is current; a cached copy is used only
 * when it is that cohort, promoted, and not withdrawn. Any other copy (an
 * older cohort left under a fixed key, a superseded one written by a late
 * cache warmer, unreadable bytes) is refused and the cohort is read from the
 * store instead. Returns { cohort, source: "cache"|"store"|null, refused }.
 */
export function readCachedCohort({ pointer, cachedText, getCohort, withdrawn = () => false }) {
  if (!pointer.current) return { cohort: null, source: null, refused: null };
  if (withdrawn(pointer.current) === true) return { cohort: null, source: null, refused: REASON.WITHDRAWN };
  let refused = null;
  if (cachedText != null) {
    let c = null;
    try { c = deserializeCohort(cachedText); } catch { refused = REASON.CACHED_UNREADABLE; }
    if (c) {
      if (c.dataset !== pointer.dataset) refused = REASON.DATASET_MISMATCH;
      else if (c.cohort_id !== pointer.current) refused = REASON.CACHED_NOT_CURRENT;
      else if (c.state !== COHORT_STATE.PROMOTED) refused = REASON.CACHED_NOT_PROMOTED;
      else return { cohort: c, source: "cache", refused: null };
    }
  }
  const fromStore = getCohort(pointer.current);
  return { cohort: fromStore ?? null, source: fromStore ? "store" : null, refused };
}

// ---------- serialization: one byte form for D1 rows, KV copies and tests ----------

function canonical(v) {
  return JSON.stringify(sortDeep(v));
}
function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sortDeep(v[k]);
    return o;
  }
  return v;
}

/** Canonical bytes of a cohort: what D1 stores and KV caches. */
export function serializeCohort(cohort) {
  return canonical(cohort);
}

/** Inverse of serializeCohort; the result is frozen like a built cohort. */
export function deserializeCohort(text) {
  const c = JSON.parse(text);
  c.items = Object.freeze(c.items);
  return Object.freeze(c);
}

/** sha256 of the canonical bytes, "sha256:<hex>". */
export async function cohortHash(cohort) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serializeCohort(cohort)));
  return "sha256:" + [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
