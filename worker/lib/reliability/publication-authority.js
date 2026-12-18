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

export const PUBLICATION_AUTHORITY_VERSION = "1.0.0";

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
  // A selector restored from an older recovery generation cannot authorize current use.
  if (!req.historical && pkg.generation != null && req.current_generation != null && pkg.generation !== req.current_generation) {
    return { verdict: VERDICT.DENIED, reason: "restored_older_selector", generation: pkg.generation, current_generation: req.current_generation };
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
export function withdrawalObservation({ read_started_at, withdrawn_at, served_at }) {
  const overlap = Date.parse(served_at) > Date.parse(withdrawn_at) && Date.parse(read_started_at) < Date.parse(withdrawn_at);
  return {
    authoritative_decision_at: withdrawn_at,
    in_flight_overlap: overlap,
    recall_promised: false,   // never promise recall of an already-downloaded file
  };
}
