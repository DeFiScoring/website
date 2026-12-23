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
import { applyBatch, attemptIdFor, reconcileReorg, BATCH_STATUS } from "./ingest-contract.js";
import { d1ObservationStore } from "./observation-store-d1.js";

const runKey = (runId, now) => (runId == null ? `tick:${now}` : `job_run:${runId}`);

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
      run_id: runKey(runId, now), attempt_id, ingested_at: new Date(now).toISOString(),
    });
    if (r.status === BATCH_STATUS.REFUSED) throw new Error(`contract sink: ${r.reason}`);
    // A replayed attempt wrote nothing now; its dead letters still make the page partial.
    return { written: r.replayed_attempt ? 0 : r.counts.new + r.counts.revision, dead_letters: r.counts.dead_letter };
  },
  /**
   * Pages re-read after a reorganisation: for each block they carry, stored
   * rows of the same chain and height under another hash are marked orphaned.
   * Call only for a re-read, never for a page that may predate the fork.
   */
  async reconcile(env, { observations, runId, now }) {
    const chains = new Map();
    for (const { envelope: e } of observations) {
      if (e?.evidence_type !== "chain_state" || !e.block_hash) continue;
      if (!chains.has(e.chain_id)) chains.set(e.chain_id, {});
      chains.get(e.chain_id)[e.block_number] = e.block_hash;
    }
    let orphaned = 0;
    for (const [chain_id, canonical] of chains) {
      const heights = Object.keys(canonical).map(Number);
      const r = await reconcileReorg(d1ObservationStore(env.HEALTH_DB), {
        chain_id, canonical, from_block: Math.min(...heights), to_block: Math.max(...heights), run_id: runKey(runId, now),
      });
      orphaned += r.orphaned;
    }
    return { orphaned };
  },
});
