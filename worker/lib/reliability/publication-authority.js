// worker/lib/reliability/publication-authority.js — Reliability E2 (#754).
// ----------------------------------------------------------------------------
// Check the *current publication authority* before serving a cached response,
// honouring a conditional read (If-None-Match) or a historical download. Only
// a verified current package, or an explicit unavailability, may be served as
// current. After revocation or expiry, no successful current numeric result
// and no 304 that endorses the withdrawn package may be returned.
//
// Pure decision functions over an authority record and a request. Storage and
// routing stay in the Worker; this module is the single verdict point so the
// Worker and Pages agree.
// ----------------------------------------------------------------------------

export const PUBLICATION_AUTHORITY_VERSION = "1.1.0";

export const AUTHORITY_STATE = Object.freeze({
  CURRENT: "current",           // verified, eligible for serving now
  SUPERSEDED: "superseded",     // replaced by a successor
  WITHDRAWN: "withdrawn",       // revoked or expired
  UNKNOWN: "unknown",           // control-read outage / unresolved permission
});

export const VERDICT = Object.freeze({
  SERVE_CURRENT: "serve_current",
  SERVE_STALE_MARKED: "serve_stale_marked",   // historical view, clearly labelled
  UNAVAILABLE: "unavailable",                 // explicit unavailability (HTTP 200 unavailable, #591)
  DENIED: "denied",                           // fail closed
  REVALIDATE: "revalidate",                   // 304 only for an unchanged *eligible* package
});

/**
 * @typedef {object} Package
 * @property {string} id
 * @property {string} state        one of AUTHORITY_STATE
 * @property {string} etag         content identity
 * @property {string} observed_at  original observation time (ISO)
 * @property {string|null} successor  id of the superseding package, if any
 * @property {boolean} evidence_complete  required evidence present
 * @property {boolean} private    tenant-private variant
 */

/**
 * Decide what a read for a package may return.
 *
 * @param {Package} pkg              the resolved package (authority record)
 * @param {object} req
 * @param {boolean} req.control_read_ok   false during a control-read outage
 * @param {string|null} req.if_none_match client ETag, when sent
 * @param {boolean} req.historical  explicitly requesting a historical view
 * @param {boolean} req.same_tenant tenant isolation check already passed by router
 * @param {string} [req.cutoff]   ISO publication cutoff for an addressed historical read (#587)
 * @param {number} [req.current_generation]  recovery generation of the live selector
 */
export function decide(pkg, req = {}) {
  // Fail closed: a control-read outage or unresolved permission denies current use.
  if (req.control_read_ok === false) return { verdict: VERDICT.DENIED, reason: "control_read_outage" };
  if (!pkg) return { verdict: VERDICT.UNAVAILABLE, reason: "no_package" };
  // An explicit refusal of historical permission denies the view. A historical
  // read that does not carry a cutoff also needs permission (#754). An
  // addressed historical read (cutoff set, permission not explicitly refused)
  // is decided below.
  if (req.historical && req.historical_permitted === false) return { verdict: VERDICT.DENIED, reason: "historical_permission_unresolved" };
  if (req.historical && !req.cutoff && req.historical_permitted !== true) return { verdict: VERDICT.DENIED, reason: "historical_permission_unresolved" };
  // A selector restored from an older recovery generation cannot authorize current use.
  // `generation` is the selector generation; `recovery_generation` is the branch's
  // recovery counter. Either being older than the live selector denies current use.
  // A package that names `generation` and matches it is current even when
  // `recovery_generation` is absent (main's selector). A package that names only
  // `recovery_generation` is denied when that counter is missing or older.
  if (!req.historical && pkg.generation != null && req.current_generation != null && pkg.generation !== req.current_generation) {
    return { verdict: VERDICT.DENIED, reason: "restored_older_selector", generation: pkg.generation, current_generation: req.current_generation };
  }
  if (!req.historical && req.current_generation != null && pkg.recovery_generation != null && pkg.recovery_generation < req.current_generation) {
    return { verdict: VERDICT.DENIED, reason: "restored_older_selector" };
  }
  if (!req.historical && req.current_generation != null && pkg.generation == null && pkg.recovery_generation == null) {
    return { verdict: VERDICT.DENIED, reason: "restored_older_selector" };
  }
  // Addressed historical read: the package must have been published by the cutoff,
  // and its status is reported as of the cutoff, with any later change named separately.
  if (req.historical && req.cutoff) {
    const cut = Date.parse(req.cutoff);
    if (!Number.isFinite(cut)) return { verdict: VERDICT.DENIED, reason: "invalid_cutoff" };
    if (pkg.published_at == null || Date.parse(pkg.published_at) > cut) return { verdict: VERDICT.UNAVAILABLE, reason: "not_published_by_cutoff", cutoff: req.cutoff };
    if (pkg.evidence_complete === false) return { verdict: VERDICT.DENIED, reason: "missing_evidence" };
    const changedAt = pkg.withdrawn_at ?? pkg.superseded_at ?? null;
    const changedByCutoff = changedAt != null && Date.parse(changedAt) <= cut;
    return { verdict: VERDICT.SERVE_STALE_MARKED, reason: "as_of_cutoff", cutoff: req.cutoff, observed_at: pkg.observed_at,
      status_at_cutoff: changedByCutoff ? pkg.state : AUTHORITY_STATE.CURRENT,
      later_change: changedAt != null && !changedByCutoff ? { state: pkg.state, at: changedAt, successor: pkg.successor ?? null } : null,
      successor: changedByCutoff ? pkg.successor ?? null : null, http_endorse: false };
  }
  // Expiry is checked against the request clock: an expired package is withdrawn.
  if (pkg.state === AUTHORITY_STATE.CURRENT && pkg.expires_at && req.now && Date.parse(pkg.expires_at) <= Date.parse(req.now)) {
    pkg = { ...pkg, state: AUTHORITY_STATE.WITHDRAWN, withdrawn_reason: "expired" };
  }
  // Missing required evidence or mixed identities fail closed.
  if (pkg.evidence_complete === false) return { verdict: VERDICT.DENIED, reason: "missing_evidence" };
  if (pkg.identity_conflict === true) return { verdict: VERDICT.DENIED, reason: "identity_conflict" };

  if (pkg.state === AUTHORITY_STATE.WITHDRAWN) {
    // Never a successful current result, and never a 304 endorsing it.
    if (req.historical) return { verdict: VERDICT.SERVE_STALE_MARKED, reason: "withdrawn", observed_at: pkg.observed_at, successor: pkg.successor ?? null };
    return { verdict: VERDICT.DENIED, reason: "withdrawn", http_endorse: false };
  }
  if (pkg.state === AUTHORITY_STATE.SUPERSEDED) {
    if (req.historical) return { verdict: VERDICT.SERVE_STALE_MARKED, reason: "superseded", observed_at: pkg.observed_at, successor: pkg.successor ?? null };
    return { verdict: VERDICT.DENIED, reason: "superseded", successor: pkg.successor ?? null };
  }
  if (pkg.state === AUTHORITY_STATE.UNKNOWN) return { verdict: VERDICT.DENIED, reason: "authority_unknown" };

  // CURRENT: conditional revalidation is allowed only for an unchanged package.
  if (req.if_none_match && req.if_none_match === pkg.etag) {
    return { verdict: VERDICT.REVALIDATE, reason: "unchanged", etag: pkg.etag };
  }
  return { verdict: VERDICT.SERVE_CURRENT, reason: "current", etag: pkg.etag, observed_at: pkg.observed_at };
}

/**
 * Tenant isolation: a private package may only be served to its own tenant,
 * and a shared cache must never contain a private body.
 */
export function cacheable(pkg, sharedCache = true) {
  if (pkg && pkg.private && sharedCache) return { ok: false, reason: "private_not_in_shared_cache" };
  return { ok: true };
}

/**
 * What a request observes after a withdrawal lands mid-read. The authoritative
 * decision time is the withdrawal commit time; nothing already downloaded is
 * recalled, but no *new* current endorsement is issued after it.
 */
export function withdrawalObservation({ read_started_at, withdrawn_at, served_at, later_requests = [], pkg = null }) {
  const overlap = Date.parse(served_at) > Date.parse(withdrawn_at) && Date.parse(read_started_at) < Date.parse(withdrawn_at);
  // What each later request observes: decided against the authority record as
  // it stands at that request's time.
  const subsequent = later_requests.map((at) => {
    const state = Date.parse(at) >= Date.parse(withdrawn_at) ? AUTHORITY_STATE.WITHDRAWN : AUTHORITY_STATE.CURRENT;
    const v = decide(pkg ? { ...pkg, state } : { id: "?", state, etag: "", evidence_complete: true }, { now: at });
    return { at, verdict: v.verdict, reason: v.reason };
  });
  return {
    authoritative_decision_at: withdrawn_at,
    // A read that began before the commit and finished after it is recorded,
    // and decided as of its start: the bytes already sent stay sent.
    in_flight_overlap: overlap,
    in_flight_decided_as_of: overlap ? read_started_at : null,
    subsequent,
    recall_promised: false,   // policy: never promise recall of an already-downloaded file
  };
}

/**
 * Decide a read that a cache could answer. The cache never decides: the
 * authority record names the selected package, and cached bytes are served
 * only when they are that package's bytes. A redelivered cache warmer for a
 * superseded package, or a cached negative ("unavailable") entry from before a
 * promotion, can therefore never hide or replace the current package.
 *
 * @param {object} authority  { selected: Package|null, packages: Map<id, Package> }
 * @param {object|null} cached { package_id, etag, negative?: boolean }
 * @param {object} req        as for decide(), plus now
 * @returns {{verdict, reason, source: "cache"|"origin"|"none", package_id}}
 */
export function decideCachedRead(authority, cached, req = {}) {
  const selected = authority?.selected ?? null;
  const v = decide(selected, req);
  const usable = v.verdict === VERDICT.SERVE_CURRENT || v.verdict === VERDICT.REVALIDATE;
  if (!usable) return { ...v, source: "none", package_id: selected?.id ?? null };
  const match = cached && !cached.negative && cached.package_id === selected.id && cached.etag === selected.etag;
  const discard = cached && !match ? (cached.negative ? "stale_negative_cache" : "cache_not_selected_package") : null;
  return { ...v, source: match ? "cache" : "origin", package_id: selected.id, discarded: discard };
}

/** HTTP mapping for a verdict: no 304 or numeric 200 unless the verdict allows it. */
export function httpFor(verdict) {
  switch (verdict) {
    case VERDICT.REVALIDATE: return { status: 304, current: true, cache: "public, max-age=60, must-revalidate" };
    case VERDICT.SERVE_CURRENT: return { status: 200, current: true, cache: "public, max-age=60, must-revalidate" };
    case VERDICT.SERVE_STALE_MARKED: return { status: 200, current: false, cache: "public, max-age=60, must-revalidate" };
    default: return { status: 200, current: false, cache: "no-store", unavailable: true }; // #591: unavailable is 200 + no-store
  }
}
