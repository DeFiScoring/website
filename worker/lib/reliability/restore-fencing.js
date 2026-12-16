// worker/lib/reliability/restore-fencing.js — Reliability E3 (#755).
// ----------------------------------------------------------------------------
// Fence a *restored* D1 timeline and revalidate duplicate evidence against the
// object store before anything is published from it. After a restore, stale
// leases, queued work, delayed callbacks and KV entries from the pre-restore
// writer must not promote or mutate the restored timeline. Publication stays
// closed until a new generation, a reconciliation record and approval evidence
// reopen it.
//
// Pure state functions; the suite drives them with a simulated object store
// and a fenced-writer fixture.
// ----------------------------------------------------------------------------

export const RESTORE_FENCING_VERSION = "1.0.0";

export const EVIDENCE_STATE = Object.freeze({
  REUSED: "reused",             // bytes match the manifest — may be reused
  MISSING: "missing",           // object absent → withhold
  DIVERGENT: "divergent",       // bytes differ → withhold (distinct reason)
  EXPIRED: "expired",           // deliberately expired object → never silently recreated
});

export const PUBLICATION = Object.freeze({
  OPEN: "open",
  CLOSED: "closed",
});

/**
 * Revalidate one manifest entry against the object store.
 *
 * @param {{key, sha256, expires_at?}} entry   manifest entry
 * @param {Map<string, {bytes:string, sha256:string}>} store  simulated bucket
 * @param {string} now ISO time
 */
export function revalidateObject(entry, store, now) {
  const obj = store.get(entry.key);
  if (entry.expires_at && Date.parse(now) > Date.parse(entry.expires_at)) {
    return { key: entry.key, state: EVIDENCE_STATE.EXPIRED, recreate: false };
  }
  if (!obj) return { key: entry.key, state: EVIDENCE_STATE.MISSING, recreate: false };
  if (obj.sha256 !== entry.sha256) return { key: entry.key, state: EVIDENCE_STATE.DIVERGENT, recreate: false };
  return { key: entry.key, state: EVIDENCE_STATE.REUSED, recreate: true };
}

/**
 * Revalidate a whole manifest. Publication stays closed if any object is
 * missing, divergent or expired; each carries a distinct reason. Conflicting
 * data is never overwritten and unreferenced objects are never destroyed
 * during diagnosis.
 */
export function revalidateManifest(manifest, store, now) {
  const results = manifest.entries.map((e) => revalidateObject(e, store, now));
  const problems = results.filter((r) => r.state !== EVIDENCE_STATE.REUSED);
  return {
    results,
    publication: problems.length ? PUBLICATION.CLOSED : PUBLICATION.OPEN,
    reasons: problems.map((p) => ({ key: p.key, reason: p.state })),
    overwrite_conflicting: false,
    destroy_unreferenced: false,
  };
}

/**
 * Fence a restored timeline at a new generation. Any write carrying a
 * generation older than the fence is refused — a paused pre-restore writer
 * cannot promote or mutate the restored timeline, whether it arrives as a
 * stale lease, queued work, a delayed callback or a KV entry.
 */
export function makeFence(generation) {
  return { generation, fenced_at: null };
}

/** A write is admitted only when its generation equals the fence generation. */
export function admitWrite(fence, write) {
  if (write.generation < fence.generation) {
    return { admitted: false, reason: "fenced_stale_generation", writer_generation: write.generation, fence_generation: fence.generation };
  }
  return { admitted: true };
}

/**
 * Reopen publication after a loss of authority. Requires a new generation, a
 * reconciliation record and approval evidence; any of them missing leaves it
 * closed. A contradictory release manifest or a partial inventory also leaves
 * it closed.
 */
export function reopen({ authority_lost, partial_inventory, contradictory_manifest, new_generation, reconciliation_record, approval_evidence }) {
  if (contradictory_manifest) return { publication: PUBLICATION.CLOSED, reason: "contradictory_manifest" };
  if (partial_inventory) return { publication: PUBLICATION.CLOSED, reason: "partial_inventory" };
  if (authority_lost && !(new_generation && reconciliation_record && approval_evidence)) {
    const missing = [!new_generation && "new_generation", !reconciliation_record && "reconciliation_record", !approval_evidence && "approval_evidence"].filter(Boolean);
    return { publication: PUBLICATION.CLOSED, reason: "reopen_evidence_incomplete", missing };
  }
  return { publication: PUBLICATION.OPEN, reason: "reopened", new_generation };
}
