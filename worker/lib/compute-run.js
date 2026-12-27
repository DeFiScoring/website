/* Offline computation runs: manifest, result envelope, state machine and
 * verified import (#529). Contract: docs/data-contracts/compute-run.md.
 *
 * Store-agnostic. Every write goes through a `store` with create-only
 * semantics: memoryStore in scripts/compute/local-runner.mjs, or the D1 and
 * evidence-store one in worker/lib/compute-run-d1.js. A store changes a run's
 * state only together with its transition row, and refuses (`state_conflict`)
 * when another writer moved the run first. Nothing here reaches
 * the model registry or a published snapshot: an imported result publishes
 * nothing and enters model change control (#185) and lineage (#175).
 *
 * Verification happens before any object is written, so a rejected result
 * writes nothing. A duplicate delivery of the same envelope is a no-op.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

export const RUN_MANIFEST_SCHEMA = 'compute-run-manifest/1';
export const RESULT_ENVELOPE_SCHEMA = 'compute-result-envelope/1';
export const RUN_STATES = Object.freeze(['requested', 'dispatched', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'imported', 'rejected']);
export const TERMINAL = Object.freeze(['imported', 'rejected', 'failed', 'cancelled', 'expired']);
export const TRANSITIONS = Object.freeze({
  requested: ['dispatched', 'cancelled', 'expired'],
  dispatched: ['running', 'succeeded', 'failed', 'cancelled', 'expired'],
  running: ['succeeded', 'failed', 'cancelled', 'expired'],
  succeeded: ['imported', 'rejected', 'expired'],
  failed: [], cancelled: [], expired: [], imported: [], rejected: [],
});
export const RUN_KINDS = Object.freeze(['fit', 'simulation', 'backtest', 'reference']);
export const RESULT_STATUSES = Object.freeze(['succeeded', 'failed', 'cancelled', 'timed_out']);
export const REJECTION_REASONS = Object.freeze([
  'unknown_run', 'run_cancelled', 'run_expired', 'run_not_awaiting_result', 'run_id_mismatch',
  'credential_missing', 'credential_invalid', 'credential_reused', 'credential_expired',
  'environment_digest_mismatch', 'input_manifest_mismatch', 'model_version_mismatch', 'params_hash_mismatch',
  'output_hash_mismatch', 'output_manifest_truncated', 'output_missing', 'output_conflicts_with_stored_object',
  'output_refused_by_store', 'conflicting_duplicate', 'result_not_succeeded', 'envelope_invalid',
]);

export class ComputeRunError extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}

// ── canonical JSON and hashing ────────────────────────────────────────────────

export function canonical(v) {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new ComputeRunError('non_finite_number');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
export const hashBytes = (s) => 'sha256:' + bytesToHex(sha256(typeof s === 'string' ? utf8ToBytes(s) : s));
export const hashOf = (v) => hashBytes(canonical(v));

// ── run manifest ───────────────────────────────────────────────────────────────

const REQUIRED = ['run_id', 'idempotency_key', 'run_kind', 'model', 'code_revision', 'environment_digest', 'inputs', 'params_hash', 'seed', 'resource_class', 'deadline', 'requester_role'];
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/; // it is one segment of every output key
// A manifest never holds a credential, wallet address or account identifier.
const FORBIDDEN_KEY = /(secret|token|password|passphrase|api[_-]?key|private[_-]?key|credential|account[_-]?id|wallet|mnemonic|seed[_-]?phrase|authorization|cookie)/i;
const FORBIDDEN_VALUE = [/\b0x[0-9a-fA-F]{40}\b/, /\b[13][a-km-zA-HJ-NP-Z1-9]{25,34}\b/, /\bbc1[02-9ac-hj-np-z]{11,87}\b/i, /\b(sk|pk|rk)_(live|test)_[0-9A-Za-z]{8,}/, /\bBearer\s+\S+/i, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];

function scanForbidden(v, path, out) {
  if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_KEY.test(k) && k !== 'seed') out.push(`${path}${k}:forbidden_field`);
      scanForbidden(x, `${path}${k}.`, out);
    }
  } else if (typeof v === 'string') {
    for (const re of FORBIDDEN_VALUE) if (re.test(v)) { out.push(`${path.replace(/\.$/, '')}:forbidden_value`); break; }
  }
}

/** Problems with a manifest; an empty list means it may be requested. */
export function manifestProblems(m) {
  const p = [];
  if (m.schema !== RUN_MANIFEST_SCHEMA) p.push('schema');
  for (const k of REQUIRED) if (m[k] == null || m[k] === '') p.push(`missing_${k}`);
  if (m.run_id && !RUN_ID.test(m.run_id)) p.push('run_id_format');
  if (m.run_kind && !RUN_KINDS.includes(m.run_kind)) p.push('unknown_run_kind');
  if (m.model && !(m.model.family_id && m.model.version)) p.push('model_needs_family_and_version');
  if (m.environment_digest && !DIGEST.test(m.environment_digest)) p.push('environment_digest_format');
  if (m.params_hash && !DIGEST.test(m.params_hash)) p.push('params_hash_format');
  if (m.deadline && Number.isNaN(Date.parse(m.deadline))) p.push('deadline_format');
  if (!Array.isArray(m.inputs) || !m.inputs.length) p.push('inputs_empty');
  for (const [i, x] of (m.inputs || []).entries()) {
    if (!x.ref || !DIGEST.test(x.sha256 || '') || !x.as_of) p.push(`inputs[${i}]:needs_ref_sha256_as_of`);
    if (x.visibility && !['public', 'synthetic'].includes(x.visibility)) p.push(`inputs[${i}]:not_public_or_synthetic`);
  }
  scanForbidden(m, '', p);
  return p;
}

/** Hash of the input manifest: the inputs only, order-independent. */
export function inputManifestHash(inputs) {
  return hashOf([...inputs].map((x) => ({ ref: x.ref, sha256: x.sha256, as_of: x.as_of })).sort((a, b) => (a.ref + a.as_of < b.ref + b.as_of ? -1 : 1)));
}

// ── state machine (persisted before dispatch, append-only) ───────────────────────

async function appendTransition(store, run, to, at, detail = null, imported = null) {
  if (!(TRANSITIONS[run.state] || []).includes(to)) throw new ComputeRunError('illegal_transition', `${run.state}>${to}`);
  const seq = (await store.transitions(run.run_id)).length;
  await store.appendTransition({ run_id: run.run_id, seq, from: run.state, to, at, detail }, imported);
  return { ...run, state: to };
}

/**
 * Persist a run before anything is dispatched. Same idempotency key with the
 * same manifest returns the stored run; with a different manifest it fails.
 */
export async function requestRun(store, manifest, at) {
  const p = manifestProblems(manifest);
  if (p.length) throw new ComputeRunError('manifest_invalid', p.join(','));
  const manifest_hash = hashOf(manifest);
  const stored = async () => {
    const prior = await store.runByIdempotencyKey(manifest.idempotency_key);
    if (prior && prior.manifest_hash !== manifest_hash) throw new ComputeRunError('idempotency_conflict', manifest.idempotency_key);
    return prior ? { run: prior, created: false } : null;
  };
  const prior = await stored();
  if (prior) return prior;
  const run = {
    run_id: manifest.run_id, idempotency_key: manifest.idempotency_key, manifest, manifest_hash,
    input_manifest_hash: inputManifestHash(manifest.inputs), state: 'requested', requested_at: at, updated_at: at,
  };
  try {
    await store.createRun(run, { run_id: run.run_id, seq: 0, from: null, to: 'requested', at, detail: null });
  } catch (e) {
    // A concurrent request with this key may have won: answer with its run.
    const winner = await stored();
    if (winner) return winner;
    if (await store.getRun(run.run_id)) throw new ComputeRunError('run_id_exists', run.run_id);
    throw e;
  }
  return { run, created: true };
}

export async function transition(store, run_id, to, at, detail) {
  const run = await store.getRun(run_id);
  if (!run) throw new ComputeRunError('unknown_run', run_id);
  return appendTransition(store, run, to, at, detail);
}

/** Expire a run past its deadline (no-op for a terminal run). */
export async function expireIfPastDeadline(store, run_id, now) {
  const run = await store.getRun(run_id);
  if (!run || TERMINAL.includes(run.state)) return run;
  if (Date.parse(now) > Date.parse(run.manifest.deadline)) return appendTransition(store, run, 'expired', now, { reason: 'deadline_passed' });
  return run;
}

// ── completion credential (single use, expiring; only its hash is stored) ─────────

export async function issueCompletionCredential(store, run_id, { now, ttl_ms }) {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = bytesToHex(bytes);
  await store.putCredential({ run_id, token_hash: hashBytes(token), expires_at: new Date(Date.parse(now) + ttl_ms).toISOString(), used_at: null });
  return token;
}

async function credentialFor(store, run_id, token) {
  if (!token) return { problem: 'credential_missing' };
  const c = await store.getCredential(hashBytes(token));
  if (!c || c.run_id !== run_id) return { problem: 'credential_invalid' };
  return { c };
}

// ── result envelope and verified import ──────────────────────────────────────────

const OUTPUT_PATH = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

export function envelopeProblems(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return ['not_an_object'];
  const p = [];
  if (e.schema !== RESULT_ENVELOPE_SCHEMA) p.push('schema');
  for (const k of ['run_id', 'status', 'started_at', 'finished_at', 'environment_digest', 'input_manifest_hash', 'model', 'params_hash', 'outputs', 'attempt']) if (e[k] == null) p.push(`missing_${k}`);
  if (e.status && !RESULT_STATUSES.includes(e.status)) p.push('unknown_status');
  if (e.outputs && !(Array.isArray(e.outputs.files) && Number.isInteger(e.outputs.declared_count))) p.push('outputs_shape');
  if (e.outputs && Array.isArray(e.outputs.files)) {
    const seen = new Set();
    for (const [i, f] of e.outputs.files.entries()) {
      if (!f || typeof f.path !== 'string' || f.path.length > 200 || !OUTPUT_PATH.test(f.path)) p.push(`outputs.files[${i}]:path`);
      else if (seen.has(f.path)) p.push(`outputs.files[${i}]:duplicate_path`);
      else seen.add(f.path);
      if (!f || !DIGEST.test(f.sha256 || '')) p.push(`outputs.files[${i}]:sha256`);
    }
  }
  // A failed run may have died before it could measure itself; a result may not.
  if (e.status === 'succeeded' && e.measured == null) p.push('missing_measured');
  if (e.measured && !(Number.isFinite(e.measured.run_ms) && Number.isFinite(e.measured.peak_memory_mb))) p.push('measured_shape');
  return p;
}

/** Hash of an envelope as delivered, outputs by content hash (for duplicate detection). */
export function envelopeHash(e) {
  return hashOf({ ...e, outputs: { declared_count: e.outputs.declared_count, files: e.outputs.files.map((f) => ({ path: f.path, sha256: f.sha256 })) } });
}

/**
 * Verify and import a result. Returns { status: 'imported'|'duplicate'|'rejected'|'expired'|'recorded_failure', reason? }.
 * `content` maps output path → bytes or string (the delivered objects).
 * Writes nothing unless every check passes; the registry is never touched.
 */
export async function importResult(store, envelope, { content = {}, credential = null, pull = false, now }) {
  const ep = envelopeProblems(envelope);
  if (ep.length) return { status: 'rejected', reason: 'envelope_invalid', detail: ep };
  let run = await store.getRun(envelope.run_id);
  if (!run) return { status: 'rejected', reason: 'unknown_run' };

  const eh = envelopeHash(envelope);
  let cred = null;
  if (!pull) {
    const r = await credentialFor(store, run.run_id, credential);
    if (r.problem) {
      await store.recordRejection({ run_id: run.run_id, at: now, reason: r.problem, detail: null, envelope_hash: eh });
      return { status: 'rejected', reason: r.problem, run_id: run.run_id };
    }
    cred = r.c;
  }
  if (run.state === 'imported') {
    return run.imported_envelope_hash === eh
      ? { status: 'duplicate', run_id: run.run_id }
      : { status: 'rejected', reason: 'conflicting_duplicate', run_id: run.run_id };
  }
  const reject = async (reason, detail) => {
    if (['succeeded'].includes(run.state)) await appendTransition(store, run, 'rejected', now, { reason });
    await store.recordRejection({ run_id: run.run_id, at: now, reason, detail: detail || null, envelope_hash: eh });
    return { status: 'rejected', reason, run_id: run.run_id, detail };
  };

  if (cred) {
    // Single use: any authenticated delivery consumes the credential, whatever its outcome.
    const why = cred.used_at ? 'credential_reused' : Date.parse(now) > Date.parse(cred.expires_at) ? 'credential_expired' : null;
    if (why) {
      await store.recordRejection({ run_id: run.run_id, at: now, reason: why, detail: null, envelope_hash: eh });
      return { status: 'rejected', reason: why, run_id: run.run_id };
    }
    // Two deliveries can both read it unused; only one of them may use it.
    if (!(await store.useCredential(cred.token_hash, now))) {
      await store.recordRejection({ run_id: run.run_id, at: now, reason: 'credential_reused', detail: null, envelope_hash: eh });
      return { status: 'rejected', reason: 'credential_reused', run_id: run.run_id };
    }
  }
  if (run.state === 'cancelled') return reject('run_cancelled');
  if (run.state === 'expired') return reject('run_expired');
  if (!TERMINAL.includes(run.state) && Date.parse(now) > Date.parse(run.manifest.deadline)) {
    run = await appendTransition(store, run, 'expired', now, { reason: 'deadline_passed' });
    await store.recordRejection({ run_id: run.run_id, at: now, reason: 'run_expired', detail: null, envelope_hash: eh });
    return { status: 'expired', reason: 'run_expired', run_id: run.run_id };
  }
  if (!['dispatched', 'running', 'succeeded'].includes(run.state)) return reject('run_not_awaiting_result', run.state);

  if (envelope.status !== 'succeeded') {
    run = await appendTransition(store, run, 'failed', now, { result_status: envelope.status, failure_reason: envelope.failure_reason || null, measured: envelope.measured || null });
    return { status: 'recorded_failure', run_id: run.run_id, result_status: envelope.status };
  }

  const m = run.manifest;
  const checks = [
    [envelope.environment_digest !== m.environment_digest, 'environment_digest_mismatch'],
    [envelope.input_manifest_hash !== run.input_manifest_hash, 'input_manifest_mismatch'],
    [envelope.model.family_id !== m.model.family_id || envelope.model.version !== m.model.version, 'model_version_mismatch'],
    [envelope.params_hash !== m.params_hash, 'params_hash_mismatch'],
    [envelope.outputs.files.length !== envelope.outputs.declared_count || envelope.outputs.partial === true, 'output_manifest_truncated'],
  ];
  if (run.state === 'running' || run.state === 'dispatched') run = await appendTransition(store, run, 'succeeded', now, { envelope_hash: eh, measured: envelope.measured || null });
  for (const [bad, reason] of checks) if (bad) return reject(reason);

  const verified = [];
  for (const f of envelope.outputs.files) {
    const bytes = Object.hasOwn(content, f.path) ? content[f.path] : null;
    if (bytes == null) return reject('output_missing', f.path);
    const h = hashBytes(bytes);
    if (h !== f.sha256) return reject('output_hash_mismatch', f.path);
    const key = `artifacts/compute/${run.run_id}/${f.path}`;
    const existing = await store.getObject(key);
    if (existing && existing.sha256 !== h) return reject('output_conflicts_with_stored_object', key);
    // The store may refuse the content itself (for example a credential in it): ask before the first write.
    const refused = existing ? null : await store.refuseObject(h, bytes);
    if (refused) return reject('output_refused_by_store', `${f.path}: ${refused}`);
    verified.push({ key, sha256: h, bytes, existing: !!existing });
  }

  // Every check passed: write create-only, then mark imported.
  for (const v of verified) if (!v.existing) await store.putObjectCreateOnly(v.key, { sha256: v.sha256, bytes: v.bytes });
  run = await appendTransition(store, run, 'imported', now, { envelope_hash: eh, objects: verified.length },
    { envelope_hash: eh, envelope, objects: verified.map((v) => ({ key: v.key, sha256: v.sha256 })) });
  return {
    status: 'imported', run_id: run.run_id, objects: verified.map((v) => v.key),
    publishes: false, next: 'model change control (#185) and lineage (#175); an import changes no active model version or snapshot',
  };
}

// ── reuse rule ────────────────────────────────────────────────────────────────

/** A deterministic result is reused only for identical inputs, model version, params and horizon, never across as-of times. */
export function reuseKey(manifest) {
  return hashOf({
    input_manifest_hash: inputManifestHash(manifest.inputs),
    model: { family_id: manifest.model.family_id, version: manifest.model.version },
    params_hash: manifest.params_hash,
    horizon: manifest.horizon ?? null,
    as_of: [...new Set(manifest.inputs.map((x) => x.as_of))].sort(),
  });
}

export async function findReusable(store, manifest) {
  if (!manifest.deterministic) return null;
  const key = reuseKey(manifest);
  for (const r of await store.importedRuns()) {
    if (r.manifest.deterministic && reuseKey(r.manifest) === key) return r;
  }
  return null;
}
