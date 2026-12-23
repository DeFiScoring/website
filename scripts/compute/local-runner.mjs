#!/usr/bin/env node
/* Local runner and in-memory store for offline computation runs (#529).
 *
 * The dispatch adapter interface is { submit, status, cancel, logRef,
 * artifacts }. This is its one implementation: it runs a registered job
 * in-process on a contributor machine or in CI, offline, measures run time
 * and peak memory, and returns a compute-result-envelope/1 with its output
 * objects. Results are pulled (polling), never pushed with a credential.
 *
 * memoryStore implements the store compute-run.js needs, with create-only
 * object writes and an append-only transition log. worker/lib/compute-run-d1.js
 * is the D1-backed store with the same interface (test/compute-run.mjs runs
 * the same cases against both).
 *
 *   node scripts/compute/rehearsal.mjs   runs the synthetic rehearsal and prints the run record
 */
import { ComputeRunError, RESULT_ENVELOPE_SCHEMA, hashBytes, hashOf, canonical, inputManifestHash } from '../../worker/lib/compute-run.js';

export function memoryStore() {
  const runs = new Map(), byKey = new Map(), log = [], creds = new Map(), objects = new Map(), rejections = [];
  const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  return {
    // inspection (tests)
    _runs: runs, _log: log, _objects: objects, _rejections: rejections,
    async createRun(r, first) {
      if (runs.has(r.run_id) || byKey.has(r.idempotency_key)) throw new Error(`run exists: ${r.run_id}`);
      runs.set(r.run_id, clone(r)); byKey.set(r.idempotency_key, r.run_id); log.push(Object.freeze(clone(first)));
    },
    async getRun(id) { return clone(runs.get(id)); },
    async runByIdempotencyKey(k) { return byKey.has(k) ? clone(runs.get(byKey.get(k))) : null; },
    async importedRuns() { return [...runs.values()].filter((r) => r.state === 'imported').map(clone); },
    // The transition row, the state and the import record change together, or not at all.
    async appendTransition(t, imported = null) {
      const r = runs.get(t.run_id);
      if (r?.state !== t.from || log.some((x) => x.run_id === t.run_id && x.seq === t.seq)) throw new ComputeRunError('state_conflict', t.run_id);
      log.push(Object.freeze(clone(t)));
      r.state = t.to; r.updated_at = t.at;
      if (imported) { r.imported_envelope_hash = imported.envelope_hash; r.imported = clone(imported); }
    },
    async transitions(id) { return log.filter((x) => x.run_id === id); },
    async putCredential(c) { creds.set(c.token_hash, clone(c)); },
    async getCredential(h) { return clone(creds.get(h)); },
    async useCredential(h, at) { const c = creds.get(h); if (!c || c.used_at) return false; c.used_at = at; return true; },
    async refuseObject() { return null; },
    async getObject(k) { return objects.get(k) || null; },
    async putObjectCreateOnly(k, v) { if (objects.has(k)) throw new Error(`object exists: ${k}`); objects.set(k, Object.freeze({ ...v })); },
    async recordRejection(x) { rejections.push(clone(x)); },
  };
}

/** Registered jobs: name → (inputs, params, seed) → { files: { path: string }, checks, warnings }. */
export function localRunner(jobs, { clock = () => new Date().toISOString() } = {}) {
  const runs = new Map();
  return {
    kind: 'local',
    async submit(manifest, inputData) {
      if (runs.has(manifest.run_id)) return { accepted: true, duplicate: true };
      const job = jobs[manifest.job];
      const rec = { manifest, state: 'running', attempt: 1, log: [] };
      runs.set(manifest.run_id, rec);
      const started_at = clock();
      const t0 = performance.now();
      try {
        if (!job) throw new Error(`unknown job ${manifest.job}`);
        const out = await job(inputData, manifest.params, manifest.seed);
        const files = Object.entries(out.files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, body]) => ({ path, sha256: hashBytes(body), bytes: body.length }));
        rec.content = out.files;
        rec.envelope = {
          schema: RESULT_ENVELOPE_SCHEMA, run_id: manifest.run_id, status: 'succeeded', started_at, finished_at: clock(),
          environment_digest: manifest.environment_digest, input_manifest_hash: inputManifestHash(manifest.inputs),
          model: manifest.model, params_hash: manifest.params_hash,
          outputs: { declared_count: files.length, files },
          measured: { run_ms: +(performance.now() - t0).toFixed(2), peak_memory_mb: +(process.resourceUsage().maxRSS / 1024).toFixed(1) },
          quality_checks: out.checks || [], warnings: out.warnings || [], failure_reason: null, attempt: rec.attempt,
        };
        rec.state = 'succeeded';
      } catch (e) {
        rec.envelope = {
          schema: RESULT_ENVELOPE_SCHEMA, run_id: manifest.run_id, status: 'failed', started_at, finished_at: clock(),
          environment_digest: manifest.environment_digest, input_manifest_hash: inputManifestHash(manifest.inputs),
          model: manifest.model, params_hash: manifest.params_hash, outputs: { declared_count: 0, files: [] },
          measured: { run_ms: +(performance.now() - t0).toFixed(2), peak_memory_mb: +(process.resourceUsage().maxRSS / 1024).toFixed(1) },
          quality_checks: [], warnings: [], failure_reason: String(e.message || e), attempt: rec.attempt,
        };
        rec.content = {};
        rec.state = 'failed';
      }
      rec.log.push(`finished ${rec.state}`);
      return { accepted: true, duplicate: false };
    },
    async status(run_id) { return runs.get(run_id)?.state || 'unknown'; },
    async cancel(run_id) { const r = runs.get(run_id); if (r && r.state === 'running') r.state = 'cancelled'; return r?.state || 'unknown'; },
    async logRef(run_id) { return runs.has(run_id) ? `local://runs/${run_id}/log` : null; },
    async artifacts(run_id) { const r = runs.get(run_id); return r ? { envelope: r.envelope, content: r.content } : null; },
  };
}

/** Environment digest for this runner: the lockfile hash plus the Node major version. */
export async function environmentDigest(root) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const lock = fs.readFileSync(path.join(root, 'package-lock.json'));
  return hashOf({ lockfile: hashBytes(lock), node_major: process.versions.node.split('.')[0], runner: 'local' });
}

export { canonical };
