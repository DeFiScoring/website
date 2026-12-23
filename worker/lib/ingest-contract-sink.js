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
// D1 batch per page. A page of chain rows adds one read of the observations
// table per chain to look for replaced blocks. Keep a page small enough for the per-invocation limits
// in docs/architecture/data-plane.json.
import { applyBatch, attemptIdFor, holdsBatch, reconcileReorg, BATCH_STATUS } from "./ingest-contract.js";
import { d1ObservationStore } from "./observation-store-d1.js";

const runKey = (runId, now) => (runId == null ? `tick:${now}` : `job_run:${runId}`);

export const contractSink = Object.freeze({
  id: "contract",
  async write(env, { source, partition, observations, runId, now, page }) {
    if (!observations.length) return { written: 0, dead_letters: 0 };
    const items = observations.map((o) => {
      if (!o?.envelope) return { malformed: o?.malformed || { reason: "missing_envelope", detail: o?.subject_id ? String(o.subject_id) : null } };
      // A source may only speak for itself.
      if (o.envelope.source_id !== source) return { malformed: { reason: "source_mismatch", detail: String(o.envelope.source_id ?? "") } };
      return { envelope: o.envelope };
    });
    // Page identity plus a digest of its facts: a re-read of the same page is
    // the same attempt, and one that returned different facts is a new one.
    const attempt_id = await attemptIdFor({ source_id: source, partition, cursor: page?.cursor, as_of: page?.as_of }, items);
    const run_id = runKey(runId, now);
    const apply = (id) => applyBatch(d1ObservationStore(env.HEALTH_DB), items, { run_id, attempt_id: id, ingested_at: new Date(now).toISOString() });
    let r = await apply(attempt_id);
    // The page was just read, so it is the newest answer. If a value went A, B
    // and back to A, the id matches the first A but the store says B: that is a
    // restatement, not a replay.
    if (r.replayed_attempt && !(await holdsBatch(d1ObservationStore(env.HEALTH_DB), items))) r = await apply(`${attempt_id}|${run_id}`);
    if (r.status === BATCH_STATUS.REFUSED) throw new Error(`contract sink: ${r.reason}`);
    // A replayed attempt wrote nothing now; its dead letters still make the page partial.
    return { written: r.replayed_attempt ? 0 : r.counts.new + r.counts.revision, dead_letters: r.counts.dead_letter };
  },
  /**
   * After a page is stored: for each block it names, rows of the same chain and
   * height under another hash are marked orphaned, and a block the chain
   * returned to is current again. `block` is the page's own block, so a
   * replacement with no observations still retires the old rows. The page must
   * have been read just now; an old saved page would undo a reorganisation.
   */
  async reconcile(env, { source, observations, block = null, runId, now }) {
    const chains = new Map();
    const note = (chain_id, height, hash) => {
      if (!chains.has(chain_id)) chains.set(chain_id, {});
      chains.get(chain_id)[height] = hash;
    };
    for (const { envelope: e } of observations) {
      if (e?.evidence_type === "chain_state" && e.source_id === source && e.block_hash) note(e.chain_id, e.block_number, e.block_hash);
    }
    if (block?.hash) {
      const chain_id = block.chain_id ?? (chains.size === 1 ? [...chains.keys()][0] : await chainOf(env.HEALTH_DB, source, block.number));
      if (chain_id != null) note(chain_id, block.number, block.hash);
    }
    let orphaned = 0, restored = 0;
    for (const [chain_id, canonical] of chains) {
      const heights = Object.keys(canonical).map(Number);
      const r = await reconcileReorg(d1ObservationStore(env.HEALTH_DB), {
        chain_id, canonical, from_block: Math.min(...heights), to_block: Math.max(...heights), run_id: runKey(runId, now), ingested_at: new Date(now).toISOString(),
      });
      orphaned += r.orphaned; restored += r.restored;
    }
    return { orphaned, restored };
  },
});

/** The one chain this source has rows for at a height; null when it has none there. */
async function chainOf(db, source, height) {
  const { results } = await db.prepare(
    `SELECT DISTINCT json_extract(envelope_json, '$.chain_id') AS chain_id FROM observations
      WHERE source_id = ? AND evidence_type = 'chain_state' AND json_extract(envelope_json, '$.block_number') = ?`,
  ).bind(source, height).all();
  if (results.length > 1) throw new Error("contract sink: block_without_chain_id");
  return results[0]?.chain_id ?? null;
}
