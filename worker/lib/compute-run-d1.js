/* D1 store for offline computation runs (#529), with outputs in the evidence
 * store (#196). Same interface as memoryStore in scripts/compute/local-runner.mjs;
 * test/compute-run.mjs runs the same cases against both.
 * Contract: docs/data-contracts/compute-run.md. Tables: migrations/0044_compute_runs.sql.
 *
 * - A state change is one batch: a guard that the run is still in the state the
 *   caller read, the numbered transition row, and the new state. A writer that
 *   lost the race gets `state_conflict` and has written nothing.
 * - An output is stored by content hash under the evidence store's `artifacts/`
 *   class, then its path is recorded in compute_run_outputs. If the bucket or
 *   the manifest fails, the run stays `succeeded` and the same result can be
 *   delivered again; the bytes already stored are reused.
 *
 * `evidence` is { bucket, manifest } from evidenceStoreFromEnv(). Without it a
 * run can be requested and tracked, but no output can be stored.
 */
import { ComputeRunError } from './compute-run.js';
import { putObject, OBJECT_STATE } from './evidence-store.js';
import { containsCredential } from './evidence.js';

const KEY = /^artifacts\/compute\/([^/]+)\/(.+)$/;
const parse = (s) => (s == null ? null : JSON.parse(s));
const text = (v) => (v == null ? null : JSON.stringify(v));
const asText = (b) => (typeof b === 'string' ? b : new TextDecoder('utf-8', { fatal: false }).decode(b));

/**
 * containsCredential() over the text and over each token of it. One of its URL
 * patterns must end at a slash or the end of the string, so a key inside a JSON
 * string or a sentence is only seen once the text is split.
 */
export const holdsCredential = (s) => containsCredential(s) || s.split(/["'`<>()\s,\\]+/).some(containsCredential);

function splitKey(key) {
  const m = KEY.exec(key);
  if (!m) throw new ComputeRunError('bad_output_key', key);
  return { run_id: m[1], path: m[2] };
}

export function d1ComputeRunStore(db, { evidence = null, now = () => new Date().toISOString() } = {}) {
  const toRun = (r) => (r ? {
    run_id: r.run_id, idempotency_key: r.idempotency_key, manifest: parse(r.manifest_json), manifest_hash: r.manifest_hash,
    input_manifest_hash: r.input_manifest_hash, state: r.state, requested_at: r.requested_at, updated_at: r.updated_at,
    ...(r.imported_envelope_hash ? { imported_envelope_hash: r.imported_envelope_hash, imported_envelope: parse(r.imported_envelope_json) } : {}),
  } : null);
  const insertTransition = (t) => db.prepare(
    'INSERT INTO compute_run_transitions (run_id, seq, from_state, to_state, at, detail_json) VALUES (?,?,?,?,?,?)',
  ).bind(t.run_id, t.seq, t.from, t.to, t.at, text(t.detail));

  return {
    async createRun(r, first) {
      await db.batch([
        db.prepare(
          `INSERT INTO compute_runs (run_id, idempotency_key, manifest_json, manifest_hash, input_manifest_hash, state, requested_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?)`,
        ).bind(r.run_id, r.idempotency_key, JSON.stringify(r.manifest), r.manifest_hash, r.input_manifest_hash, r.state, r.requested_at, r.updated_at),
        insertTransition(first),
      ]);
    },
    async getRun(id) { return toRun(await db.prepare('SELECT * FROM compute_runs WHERE run_id = ?').bind(id).first()); },
    async runByIdempotencyKey(k) { return toRun(await db.prepare('SELECT * FROM compute_runs WHERE idempotency_key = ?').bind(k).first()); },
    async importedRuns() {
      return ((await db.prepare("SELECT * FROM compute_runs WHERE state = 'imported' ORDER BY requested_at, run_id").all()).results || []).map(toRun);
    },
    async appendTransition(t, imported = null) {
      try {
        await db.batch([
          db.prepare('INSERT INTO batch_guards (ok) SELECT (SELECT state FROM compute_runs WHERE run_id = ?) IS ?').bind(t.run_id, t.from),
          insertTransition(t),
          db.prepare('UPDATE compute_runs SET state = ?, updated_at = ?, imported_envelope_hash = ?, imported_envelope_json = ? WHERE run_id = ?')
            .bind(t.to, t.at, imported?.envelope_hash ?? null, text(imported?.envelope), t.run_id),
        ]);
      } catch (e) {
        if (/cas_conflict|UNIQUE constraint failed: compute_run_transitions/.test(String(e?.message))) throw new ComputeRunError('state_conflict', t.run_id);
        throw e;
      }
    },
    async transitions(id) {
      const { results } = await db.prepare('SELECT * FROM compute_run_transitions WHERE run_id = ? ORDER BY seq').bind(id).all();
      return (results || []).map((x) => ({ run_id: x.run_id, seq: x.seq, from: x.from_state, to: x.to_state, at: x.at, detail: parse(x.detail_json) }));
    },
    async putCredential(c) {
      await db.prepare('INSERT INTO compute_run_credentials (token_hash, run_id, expires_at, used_at) VALUES (?,?,?,?)')
        .bind(c.token_hash, c.run_id, c.expires_at, c.used_at).run();
    },
    async getCredential(h) { return (await db.prepare('SELECT * FROM compute_run_credentials WHERE token_hash = ?').bind(h).first()) || null; },
    /** True for the one caller that used it. */
    async useCredential(h, at) {
      const r = await db.prepare('UPDATE compute_run_credentials SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').bind(at, h).run();
      return Number(r?.meta?.changes || 0) === 1;
    },
    async getObject(key) {
      const { run_id, path } = splitKey(key);
      const r = await db.prepare('SELECT ref FROM compute_run_outputs WHERE run_id = ? AND path = ?').bind(run_id, path).first();
      return r ? { sha256: r.ref } : null;
    },
    /** Why the evidence store would refuse these bytes, or null. Asked for every output before the first write. */
    async refuseObject(ref, bytes) {
      if (!evidence) throw new ComputeRunError('artifact_store_unavailable');
      if (holdsCredential(asText(bytes))) return 'credential_in_body';
      return (await evidence.manifest.get(ref))?.state === OBJECT_STATE.EXPIRED ? 'expired_hash_not_rewritten' : null;
    },
    async putObjectCreateOnly(key, { sha256, bytes }) {
      if (!evidence) throw new ComputeRunError('artifact_store_unavailable');
      const { run_id, path } = splitKey(key);
      const r = await putObject(evidence, { cls: 'artifacts', body: bytes }, { now: now() });
      if (![OBJECT_STATE.STORED, OBJECT_STATE.DUPLICATE].includes(r.state) || r.ref !== sha256) {
        throw new ComputeRunError('artifact_write_failed', `${path}: ${r.reason || r.state}`);
      }
      await db.prepare('INSERT INTO compute_run_outputs (run_id, path, ref) VALUES (?,?,?)').bind(run_id, path, r.ref).run();
    },
    async recordRejection(x) {
      await db.prepare('INSERT INTO compute_run_rejections (run_id, at, reason, detail_json, envelope_hash) VALUES (?,?,?,?,?)')
        .bind(x.run_id, x.at, x.reason, text(x.detail), x.envelope_hash).run();
    },
  };
}
