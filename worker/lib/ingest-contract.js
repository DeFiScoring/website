// Ingestion idempotency contract (#197). Every ingestion job writes
// observations through applyBatch(); nothing else may write the observation
// table (test/ingest-contract.mjs fails if a worker file does).
//
// What "the same work" means:
//   - Observation key: (source_id, subject_id, evidence_type, sub_kind,
//     dataset, time), where time is effective_at||observed_at, or for
//     chain_state the chain id, block number and block hash.
//   - Content hash: canonical JSON of the #194 envelope without its
//     provenance (ingested_at, locator, raw_ref, note). Equal hash under the
//     same key = redelivery: no new row (within one run the canonically
//     smaller provenance is kept, so arrival order never shows).
//   - Different content under an existing key = restatement: a new revision
//     n+1 that `supersedes` the previous hash; the old row is kept, marked
//     superseded. Nothing is overwritten.
//   - These match pit-archive/1 (#245): version key, hash without
//     ingested_at, earliest delivery wins, restatement appended, and two
//     different contents at one ingested_at are refused as ambiguous.
//   - Attempt ledger: an attempt id that already completed returns its
//     recorded result and writes nothing (lost acknowledgement, at-least-once
//     queue delivery), but only for the same facts: each attempt records a
//     batchDigest, and a reused id with different content is refused
//     (`refused`, attempt_id_reused), never swallowed as a replay.
//     attemptIdFor(page, items) builds page identity + digest. Tick/run/
//     checkpoint identity belongs to #142 (worker/lib/jobs.js).
//   - Late: an observation whose time is at or before the published cohort's
//     as_of is stored with late=true and never changes that cohort (#198).
//   - Reorg: chain_state rows whose block hash no longer matches the
//     canonical chain are marked orphaned (kept). Replacements have a new key
//     (new hash) and are applied exactly once like any other observation.
//   - Poison input: a malformed or invalid record goes to a dead-letter row
//     with its reason; the batch reports partial, never success.
//
// The store is an interface (see docs/data-contracts/ingestion-idempotency.md);
// test/lib/fake-observation-store.mjs implements it in memory. A D1
// implementation waits for the observation table (#175) and a #200 slot.

import { validateEnvelope } from "./evidence.js";

export const INGEST_CONTRACT_VERSION = "1";

export const OBS_STATE = Object.freeze({
  CURRENT: "current",
  SUPERSEDED: "superseded",
  ORPHANED: "orphaned",
});

export const BATCH_STATUS = Object.freeze({
  SUCCESS: "success",
  PARTIAL: "partial",
  FAILED: "failed",
  DUPLICATE: "duplicate",
  // The attempt id was seen before with different content. Nothing is
  // written: a re-read that returned new facts must not be swallowed as a
  // replay (restatement, reorg replacement, poisoned re-read).
  REFUSED: "refused",
});

export const DEAD_LETTER_REASON = Object.freeze({
  MALFORMED: "malformed_record",
  INVALID_ENVELOPE: "invalid_envelope",
  MISSING_IDENTITY: "missing_identity",
  AMBIGUOUS_RESTATEMENT: "ambiguous_restatement",
});

function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sortDeep(v[k]);
    return o;
  }
  return v;
}
export function canonical(v) {
  return JSON.stringify(sortDeep(v));
}

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return "sha256:" + [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The time component of the key. */
function keyTime(env) {
  if (env.evidence_type === "chain_state") return `eip155:${env.chain_id}@${env.block_number}:${env.block_hash}`;
  return env.effective_at || env.observed_at;
}

/** Observation key; throws if the envelope lacks identity fields. */
export function observationKey(env) {
  const parts = [env.source_id, env.subject_id, env.evidence_type, env.sub_kind, env.dataset, keyTime(env)];
  if (parts.some((p) => p === undefined || p === null || p === "")) throw new TypeError("observationKey: missing identity field");
  return "obs:" + parts.join("|");
}

/** Series key: the key without its time, for latest-value selection. */
export function seriesKey(env) {
  return [env.source_id, env.subject_id, env.evidence_type, env.sub_kind, env.dataset].join("|");
}

// Provenance, not fact: how and when the value was fetched. Two deliveries of
// one fact through different requests (two pages, a retry whose raw bytes
// differ) are the same observation.
export const NON_FACT_FIELDS = Object.freeze(["ingested_at", "locator", "raw_ref", "note"]);

/**
 * Digest of a batch's facts, independent of item order and of non-fact
 * fields (locator, raw_ref, note, ingested_at), so a lost-ack retry of the
 * same page digests the same, and any change of content does not.
 */
export async function batchDigest(items) {
  const parts = (items || []).map((it) => {
    if (it && it.malformed) return "malformed:" + canonical({ reason: it.malformed.reason ?? null, detail: it.malformed.detail ?? null });
    const rest = {};
    for (const [k, v] of Object.entries((it && it.envelope) || {})) if (!NON_FACT_FIELDS.includes(k)) rest[k] = v;
    return "envelope:" + canonical(rest);
  }).sort();
  return sha256("batch/1:" + parts.join("\n"));
}

/**
 * Recommended attempt id for a page: page identity plus the batch digest,
 * so a re-read that returns different facts is a new attempt.
 * page: { source_id, partition, cursor, as_of }.
 */
export async function attemptIdFor(page, items) {
  const d = await batchDigest(items);
  return [page.source_id, page.partition ?? "", page.cursor ?? "", page.as_of ?? "", d.slice("sha256:".length, "sha256:".length + 16)].join("|");
}

/** Content hash: canonical envelope without the non-fact fields. */
export async function contentHash(env) {
  const rest = {};
  for (const [k, v] of Object.entries(env)) if (!NON_FACT_FIELDS.includes(k)) rest[k] = v;
  return sha256("observation/1:" + canonical(rest));
}

function provenanceOf(env) {
  return { locator: env.locator ?? null, raw_ref: env.raw_ref ?? null };
}

/** Sort key for "latest": effective time (or block number), then ingestion time. */
function orderKey(row) {
  const e = row.envelope;
  const t = e.evidence_type === "chain_state" ? String(e.block_number).padStart(20, "0") : (e.effective_at || e.observed_at);
  return [t, row.ingested_at];
}

/**
 * Apply one batch atomically. items: [{ envelope } | { malformed: { reason?, raw_ref?, locator?, detail? } }].
 * ctx: { run_id, attempt_id, ingested_at, publishedAsOf?: (envelope) => iso|null }.
 * Returns { status, counts: { new, revision, duplicate, late, dead_letter }, attempt_id, replayed_attempt }.
 */
export async function applyBatch(store, items, ctx) {
  const { run_id, attempt_id, ingested_at } = ctx;
  if (!run_id || !attempt_id || !ingested_at) throw new TypeError("applyBatch: run_id, attempt_id and ingested_at required");
  const digest = await batchDigest(items);
  return store.batch(async (tx) => {
    const prior = await tx.getAttempt(attempt_id);
    if (prior && prior.batch_digest && prior.batch_digest !== digest) {
      return { status: BATCH_STATUS.REFUSED, reason: "attempt_id_reused", attempt_id, replayed_attempt: false, counts: { new: 0, revision: 0, duplicate: 0, late: 0, dead_letter: 0 } };
    }
    if (prior) return { ...prior, status: BATCH_STATUS.DUPLICATE, replayed_attempt: true, original_status: prior.status };

    const counts = { new: 0, revision: 0, duplicate: 0, late: 0, dead_letter: 0 };
    const dead = async (reason, detail = {}) => {
      counts.dead_letter++;
      await tx.deadLetter({ run_id, attempt_id, ingested_at, reason, ...detail });
    };

    for (const item of items) {
      if (item.malformed) { await dead(item.malformed.reason || DEAD_LETTER_REASON.MALFORMED, { raw_ref: item.malformed.raw_ref ?? null, detail: item.malformed.detail ?? null }); continue; }
      const env = { ...item.envelope, ingested_at };
      const v = validateEnvelope(env);
      if (v.result === "rejected") { await dead(DEAD_LETTER_REASON.INVALID_ENVELOPE, { detail: v.reasons.join(",") }); continue; }
      if (!env.subject_id || !env.dataset) { await dead(DEAD_LETTER_REASON.MISSING_IDENTITY); continue; }

      const key = observationKey(env);
      const hash = await contentHash(env);
      const revs = await tx.revisions(key);
      const last = revs[revs.length - 1];
      if (last && last.content_hash === hash) {
        counts.duplicate++;
        // Order-independence inside one run: when the same fact arrives twice
        // in one ingestion (two pages), keep the canonically smaller
        // provenance, so arrival order cannot change the stored row. Across
        // runs the earliest delivery wins (pit-archive/1).
        if (last.ingested_at === ingested_at && canonical(provenanceOf(env)) < canonical(provenanceOf(last.envelope))) {
          await tx.setProvenance(key, last.revision, provenanceOf(env));
        }
        continue;
      }
      if (last && last.ingested_at === ingested_at) {
        await dead(DEAD_LETTER_REASON.AMBIGUOUS_RESTATEMENT, { detail: key });
        continue;
      }
      const cutoff = ctx.publishedAsOf ? ctx.publishedAsOf(env) : null;
      const late = !!(cutoff && (env.effective_at || env.observed_at) <= cutoff);
      if (late) counts.late++;
      if (last) {
        if (last.state === OBS_STATE.CURRENT) await tx.setState(key, last.revision, OBS_STATE.SUPERSEDED);
        counts.revision++;
      } else counts.new++;
      const { ingested_at: _i, ...stored } = env;
      await tx.append({
        key, series: seriesKey(env), revision: last ? last.revision + 1 : 1,
        content_hash: hash, supersedes: last ? last.content_hash : null,
        state: last && last.state === OBS_STATE.ORPHANED ? OBS_STATE.ORPHANED : OBS_STATE.CURRENT,
        late, ingested_at, run_id, reason: last ? "restatement" : null, envelope: stored,
      });
    }
    const wrote = counts.new + counts.revision + counts.duplicate;
    const status = counts.dead_letter === 0 ? BATCH_STATUS.SUCCESS : wrote > 0 ? BATCH_STATUS.PARTIAL : BATCH_STATUS.FAILED;
    const result = { status, counts, attempt_id, replayed_attempt: false, batch_digest: digest };
    await tx.putAttempt(attempt_id, result);
    return result;
  });
}

/** Does the store's latest revision of every fact in the batch still say what the batch says? */
export async function holdsBatch(store, items) {
  return store.batch(async (tx) => {
    for (const { envelope: e } of items) {
      if (!e) continue;
      let key;
      try { key = observationKey(e); } catch { continue; } // a dead letter, already recorded
      const last = (await tx.revisions(key)).at(-1);
      if (last && last.content_hash !== await contentHash(e)) return false;
    }
    return true;
  });
}

/**
 * Reorg reconciliation. canonical: { [block_number]: block_hash } for the
 * re-read range on `chain_id`. Every current or superseded chain_state row in
 * [from_block, to_block] whose hash differs is marked orphaned (kept, with
 * the run and the canonical hash as reason). When a chain returns to a block
 * it had left, that block's last revision is appended again as current: row
 * states only move forward, so the orphaned row stays as it was. That needs
 * `ingested_at`. Returns { orphaned, restored }.
 * Idempotent: a row already in its right state is not counted again.
 */
export async function reconcileReorg(store, { chain_id, canonical: canon, from_block, to_block, run_id, ingested_at = null }) {
  return store.batch(async (tx) => {
    let orphaned = 0, restored = 0;
    const rows = await tx.scan((r) => r.envelope.evidence_type === "chain_state" && r.envelope.chain_id === chain_id &&
      r.envelope.block_number >= from_block && r.envelope.block_number <= to_block, { chain_id, from_block, to_block });
    const latest = new Map();
    for (const r of rows) if (!(latest.get(r.key)?.revision > r.revision)) latest.set(r.key, r);
    for (const r of rows) {
      const want = canon[r.envelope.block_number];
      if (want && want !== r.envelope.block_hash && r.state !== OBS_STATE.ORPHANED) {
        await tx.setState(r.key, r.revision, OBS_STATE.ORPHANED, `reorg:${run_id}:${want}`);
        orphaned++;
      } else if (want && want === r.envelope.block_hash && r.state === OBS_STATE.ORPHANED && latest.get(r.key) === r) {
        if (!ingested_at) throw new TypeError("reconcileReorg: ingested_at required to restore a block");
        await tx.append({
          key: r.key, series: r.series, revision: r.revision + 1, content_hash: r.content_hash, supersedes: r.content_hash,
          state: OBS_STATE.CURRENT, late: r.late, ingested_at, run_id, reason: "canonical_again", envelope: r.envelope,
        });
        restored++;
      }
    }
    return { orphaned, restored };
  });
}

/**
 * Latest usable value of a series: current (not superseded, not orphaned)
 * rows, ordered by effective time / block number then ingestion time,
 * never by arrival order. Late rows count for history but `excludeLate`
 * keeps them out of a view tied to a published cohort.
 */
export async function latestOf(store, series, { excludeLate = false } = {}) {
  const rows = await store.scanAll((r) => r.series === series && r.state === OBS_STATE.CURRENT && !(excludeLate && r.late));
  rows.sort((a, b) => {
    const [ta, ia] = orderKey(a), [tb, ib] = orderKey(b);
    return ta < tb ? -1 : ta > tb ? 1 : ia < ib ? -1 : ia > ib ? 1 : 0;
  });
  return rows[rows.length - 1] || null;
}
