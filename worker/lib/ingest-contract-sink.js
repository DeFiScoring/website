// worker/lib/ingest-contract-sink.js — the `contract` sink of the ingestion
// scheduler (#144): every page is written through applyBatch() (#197), so
// replay, retry, restatement and poison input follow
// docs/data-contracts/ingestion-idempotency.md on live ingestion too.
//
// The adapter supplies the facts: each observation carries its #194 envelope
// in `envelope`, or names a record it could not parse in `malformed`. The
// sink invents no evidence type, source class or licence. A row without an
// envelope is a dead letter, not a guess, and the page then reads partial.
//
// Cost: one D1 read per observation plus one for the attempt, and one atomic
// D1 batch per page. Keep a page small enough for the per-invocation limits
// in docs/architecture/data-plane.json.
import { applyBatch, attemptIdFor, BATCH_STATUS } from "./ingest-contract.js";
import { d1ObservationStore } from "./observation-store-d1.js";

export const contractSink = Object.freeze({
  id: "contract",
  async write(env, { source, partition, observations, runId, now, page }) {
    if (!observations.length) return { written: 0, dead_letters: 0 };
    const items = observations.map((o) => (o?.envelope ? { envelope: o.envelope }
      : { malformed: o?.malformed || { reason: "missing_envelope", detail: o?.subject_id ? String(o.subject_id) : null } }));
    // Page identity plus a digest of its facts: a re-read of the same page is
    // the same attempt, and one that returned different facts is a new one.
    const attempt_id = await attemptIdFor({ source_id: source, partition, cursor: page?.cursor, as_of: page?.as_of }, items);
    const r = await applyBatch(d1ObservationStore(env.HEALTH_DB), items, {
      run_id: runId == null ? `tick:${now}` : `job_run:${runId}`, attempt_id, ingested_at: new Date(now).toISOString(),
    });
    if (r.status === BATCH_STATUS.REFUSED) throw new Error(`contract sink: ${r.reason}`);
    // A replayed attempt wrote nothing now; its dead letters still make the page partial.
    return { written: r.replayed_attempt ? 0 : r.counts.new + r.counts.revision, dead_letters: r.counts.dead_letter };
  },
});
