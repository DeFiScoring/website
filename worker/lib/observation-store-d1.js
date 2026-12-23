/* D1 implementation of the #197 observation store interface
 * (docs/data-contracts/ingestion-idempotency.md, "Store interface"), over the
 * observations, observation_dead_letters and observation_attempts tables of
 * migrations/0020_risk_lineage.sql.
 *
 * Nothing calls this store's tx methods but worker/lib/ingest-contract.js
 * (applyBatch, reconcileReorg): every observation write goes through the
 * contract. lineage.js reaches it only through applyBatch.
 *
 * batch(fn) is all-or-nothing. Reads inside fn go to D1 and see this batch's
 * own pending writes (an overlay); the writes are collected and sent as one
 * db.batch() at the end, which D1 runs as one transaction. If fn throws,
 * nothing is sent. Two batches racing on one key both try to insert the same
 * (obs_key, revision); the UNIQUE constraint fails the second db.batch whole,
 * and its caller retries: no partial write, no lost restatement.
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

/** Row id: sha256 of (obs_key, revision). Stable under replay. */
export function observationIdFor(key, revision) {
  // The canonical JSON of the pair; written here so ingestion does not load the rating modules.
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify({ obs_key: key, revision }))));
}

function toStoreRow(r) {
  return {
    key: r.obs_key, series: r.series_key, revision: r.revision, content_hash: r.content_hash,
    supersedes: r.supersedes_hash, state: r.state, ...(r.state_reason ? { state_reason: r.state_reason } : {}),
    late: !!r.late, ingested_at: r.ingested_at, run_id: r.job_run_id, reason: r.revision_reason,
    envelope: JSON.parse(r.envelope_json), observation_id: r.observation_id,
  };
}

const VALUE_STATUSES = ['observed', 'observed_zero', 'stale', 'partial'];

function insertStatement(db, row) {
  const e = row.envelope;
  const observation_id = observationIdFor(row.key, row.revision);
  const supersedes_id = row.revision > 1 ? observationIdFor(row.key, row.revision - 1) : null;
  const value_text = VALUE_STATUSES.includes(e.status) && e.value != null ? String(e.value) : null;
  return db.prepare(
    `INSERT INTO observations (observation_id, obs_key, series_key, revision, content_hash, supersedes_hash, state, state_reason, late,
       revision_reason, envelope_json, subject_type, subject_id, metric_key, evidence_type, sub_kind, value_text, unit, status,
       source_id, source_class, observed_at, effective_at, ingested_at, raw_pointer, raw_hash, job_run_id, supersedes_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(observation_id, row.key, row.series, row.revision, row.content_hash, row.supersedes ?? null, row.state, row.state_reason ?? null,
    row.late ? 1 : 0, row.reason ?? null, JSON.stringify(e), e.subject_type ?? null, e.subject_id, e.dataset, e.evidence_type,
    e.sub_kind ?? null, value_text, e.unit ?? null, e.status, e.source_id, e.source_class ?? null, e.observed_at, e.effective_at ?? null,
    row.ingested_at, typeof e.locator === 'string' ? e.locator : null, e.raw_ref ?? null, row.run_id, supersedes_id);
}

export function d1ObservationStore(db) {
  async function loadKey(key) {
    const { results } = await db.prepare('SELECT * FROM observations WHERE obs_key = ? ORDER BY revision').bind(key).all();
    return results.map(toStoreRow);
  }
  async function loadAll() {
    const { results } = await db.prepare('SELECT * FROM observations ORDER BY obs_key, revision').all();
    return results.map(toStoreRow);
  }

  // Chain rows of one height range. The table is still read once, but only these rows leave D1.
  async function loadChain({ chain_id, from_block, to_block }) {
    const { results } = await db.prepare(
      `SELECT * FROM observations WHERE evidence_type = 'chain_state' AND json_extract(envelope_json, '$.chain_id') = ?
         AND json_extract(envelope_json, '$.block_number') BETWEEN ? AND ? ORDER BY obs_key, revision`,
    ).bind(chain_id, from_block, to_block).all();
    return results.map(toStoreRow);
  }

  return {
    async batch(fn) {
      const byKey = new Map();          // key → rows (D1 state plus this batch's writes)
      const attempts = new Map();       // attempt_id → result written in this batch
      const stmts = [];
      const rowsOf = async (key) => {
        if (!byKey.has(key)) byKey.set(key, await loadKey(key));
        return byKey.get(key);
      };
      const find = async (key, revision) => {
        const r = (await rowsOf(key)).find((x) => x.revision === revision);
        if (!r) throw new Error(`no row ${key}#${revision}`);
        return r;
      };
      const tx = {
        async getAttempt(id) {
          if (attempts.has(id)) return structuredClone(attempts.get(id));
          const r = await db.prepare('SELECT result_json FROM observation_attempts WHERE attempt_id = ?').bind(id).first();
          return r ? JSON.parse(r.result_json) : null;
        },
        async putAttempt(id, result) {
          attempts.set(id, structuredClone(result));
          stmts.push(db.prepare('INSERT INTO observation_attempts (attempt_id, batch_digest, result_json) VALUES (?,?,?)')
            .bind(id, result.batch_digest ?? null, JSON.stringify(result)));
        },
        async revisions(key) { return structuredClone(await rowsOf(key)); },
        async append(row) {
          const rows = await rowsOf(row.key);
          if (rows.some((r) => r.revision === row.revision)) throw new Error(`unique violation ${row.key}#${row.revision}`);
          rows.push({ ...structuredClone(row), observation_id: observationIdFor(row.key, row.revision) });
          stmts.push(insertStatement(db, row));
        },
        async setState(key, revision, s, reason = null) {
          const r = await find(key, revision);
          r.state = s;
          if (reason) r.state_reason = reason;
          stmts.push(db.prepare('UPDATE observations SET state = ?, state_reason = COALESCE(?, state_reason) WHERE obs_key = ? AND revision = ?')
            .bind(s, reason, key, revision));
        },
        async setProvenance(key, revision, prov) {
          const r = await find(key, revision);
          r.envelope.locator = structuredClone(prov.locator);
          r.envelope.raw_ref = prov.raw_ref;
          stmts.push(db.prepare('UPDATE observations SET envelope_json = ?, raw_pointer = ?, raw_hash = ? WHERE obs_key = ? AND revision = ?')
            .bind(JSON.stringify(r.envelope), typeof prov.locator === 'string' ? prov.locator : null, prov.raw_ref ?? null, key, revision));
        },
        async deadLetter(rec) {
          stmts.push(db.prepare(
            'INSERT INTO observation_dead_letters (run_id, attempt_id, ingested_at, reason, raw_ref, detail, record_json) VALUES (?,?,?,?,?,?,?)',
          ).bind(rec.run_id, rec.attempt_id, rec.ingested_at, rec.reason, rec.raw_ref ?? null, rec.detail ?? null, JSON.stringify(rec)));
        },
        async scan(pred, chain = null) {
          for (const r of chain ? await loadChain(chain) : await loadAll()) {
            if (!byKey.has(r.key)) byKey.set(r.key, []);
            const rows = byKey.get(r.key);
            if (!rows.some((x) => x.revision === r.revision)) rows.push(r);
          }
          return [...byKey.values()].flat().filter(pred).map((r) => structuredClone(r));
        },
      };
      const result = await fn(tx);
      if (stmts.length) await db.batch(stmts);
      return result;
    },
    async scanAll(pred) { return (await loadAll()).filter(pred); },
    /** Dead letters, oldest first (read-only). */
    async deadLetters() {
      const { results } = await db.prepare('SELECT record_json FROM observation_dead_letters ORDER BY dead_letter_id').all();
      return results.map((r) => JSON.parse(r.record_json));
    },
  };
}
