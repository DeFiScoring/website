import { canonical, DATASET_FORMAT, HELDOUT_FLAGS, loadDataset, renderPrompt, sha256 } from './bench.js';
import { parseUnambiguous } from './unambiguous-json.js';

export const HELDOUT_MANIFEST = 'intel-heldout-manifest/1';
export const HELDOUT_TASK = 'intel-heldout-task/1';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TASK_ID = /^[a-z0-9][a-z0-9._:/-]{0,127}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const hashJson = (value) => sha256(canonical(value));

export class HeldoutError extends Error {
  constructor(code) {
    super(code);
    this.name = 'HeldoutError';
    this.code = code;
  }
}

function parseDocument(text) {
  if (typeof text !== 'string') throw new HeldoutError('invalid_document');
  try {
    return parseUnambiguous(text);
  } catch {
    throw new HeldoutError('invalid_document');
  }
}

function identity(doc) {
  const { dataset_id, version } = doc?.metadata ?? {};
  if (!matches(ID, dataset_id) || !matches(ID, version)) throw new HeldoutError('invalid_dataset_identity');
  return { dataset_id, version };
}

/** Prepare a manifest in the trusted evaluator workspace for independent approval. */
export function pinHeldoutDataset(tasksText, answersText) {
  const tasks = parseDocument(tasksText);
  const answers = parseDocument(answersText);
  const ids = identity(tasks);
  loadDataset(tasks, answers);
  const manifest = {
    schema: HELDOUT_MANIFEST, ...ids,
    files: {
      tasks: { raw_sha256: sha256(tasksText), canonical_sha256: hashJson(tasks) },
      answers: { raw_sha256: sha256(answersText), canonical_sha256: hashJson(answers) },
    },
    tasks: tasks.tasks.map((task) => ({ task_id: task.task_id, task_sha256: hashJson(task) })),
  };
  return { manifest, manifest_sha256: hashJson(manifest) };
}

function validPin(pin) {
  return pin && matches(DIGEST, pin.raw_sha256) && matches(DIGEST, pin.canonical_sha256);
}

function verifyManifest(manifest, approvedDigest) {
  if (manifest?.schema !== HELDOUT_MANIFEST || !matches(ID, manifest.dataset_id) || !matches(ID, manifest.version)
    || !validPin(manifest.files?.tasks) || !validPin(manifest.files?.answers)
    || !Array.isArray(manifest.tasks) || manifest.tasks.length === 0
    || ![...manifest.tasks].every((task) => matches(TASK_ID, task?.task_id) && matches(DIGEST, task.task_sha256))
    || new Set(manifest.tasks.map(({ task_id }) => task_id)).size !== manifest.tasks.length) {
    throw new HeldoutError('invalid_manifest');
  }
  if (!matches(DIGEST, approvedDigest) || hashJson(manifest) !== approvedDigest) throw new HeldoutError('manifest_mismatch');
}

/** Build the reference filter from an approved manifest, in the trusted host. */
export function heldoutReferences(manifest, approved_manifest_sha256) {
  verifyManifest(manifest, approved_manifest_sha256);
  const prefix = `heldout:${manifest.dataset_id}:${manifest.version}`;
  const refs = new Set([`${prefix}:tasks`, `${prefix}:answers`, ...manifest.tasks.map(({ task_id }) => `${prefix}:task:${task_id}`)]);
  const hashes = [...Object.values(manifest.files).flatMap(({ raw_sha256, canonical_sha256 }) => [raw_sha256, canonical_sha256]),
    ...manifest.tasks.map(({ task_sha256 }) => task_sha256)];
  for (const hash of hashes) {
    refs.add(hash);
    refs.add(`sha256:${hash}`);
  }
  return refs;
}

function readPinned(reader, pin) {
  let text;
  try {
    text = reader();
  } catch {
    throw new HeldoutError('artifact_unavailable');
  }
  if (typeof text !== 'string' || sha256(text) !== pin.raw_sha256) throw new HeldoutError('artifact_mismatch');
  const doc = parseDocument(text);
  if (hashJson(doc) !== pin.canonical_sha256) throw new HeldoutError('artifact_mismatch');
  return doc;
}

/**
 * Open approved held-out inputs inside the evaluator process.
 * The model or sandbox receives only the projection returned by taskForRunner().
 */
export function openHeldoutDataset({ manifest, approved_manifest_sha256, readTasks, readAnswers, authorize } = {}) {
  // Copy the manifest so subsequent caller mutations cannot change an approved pin.
  const pinned = structuredClone(manifest);
  verifyManifest(pinned, approved_manifest_sha256);
  if (typeof readTasks !== 'function' || typeof readAnswers !== 'function') throw new HeldoutError('invalid_reader');

  const { dataset_id, version } = pinned;
  const accessScope = { dataset_id, version, manifest_sha256: approved_manifest_sha256 };
  const taskPins = new Map(pinned.tasks.map((task) => [task.task_id, task.task_sha256]));

  function requireAccess(principal, action, task_id) {
    const scope = Object.freeze({ ...accessScope, action, ...(task_id === undefined ? {} : { task_id }) });
    let allowed = false;
    try {
      allowed = principal != null && authorize?.(principal, scope) === true;
    } catch {
      // Authentication and grants belong to the evaluator host.
    }
    if (!allowed) throw new HeldoutError('access_denied');
  }

  function verifiedTasks() {
    const doc = readPinned(readTasks, pinned.files.tasks);
    const ids = identity(doc);
    if (doc.format !== DATASET_FORMAT || ids.dataset_id !== dataset_id || ids.version !== version || doc.metadata.synthetic !== true
      || Object.entries(HELDOUT_FLAGS).some(([key, value]) => doc.metadata[key] !== value) || !Array.isArray(doc.tasks)
      || doc.tasks.length !== taskPins.size || doc.tasks.some((task, i) => task?.task_id !== pinned.tasks[i].task_id
        || hashJson(task) !== pinned.tasks[i].task_sha256)) throw new HeldoutError('task_mismatch');
    return doc;
  }

  return Object.freeze({
    taskForRunner(principal, task_id) {
      requireAccess(principal, 'read_task', task_id);
      if (!taskPins.has(task_id)) throw new HeldoutError('unknown_task');
      const task = verifiedTasks().tasks.find((item) => item.task_id === task_id);
      return {
        schema: HELDOUT_TASK, split: 'heldout', dataset_id, version, task_id, task_sha256: taskPins.get(task_id),
        prompt: renderPrompt(task), max_output_tokens: task.limits.max_output_tokens, timeout_ms: task.limits.timeout_ms,
      };
    },
    datasetForScorer(principal) {
      requireAccess(principal, 'score_dataset');
      return loadDataset(verifiedTasks(), readPinned(readAnswers, pinned.files.answers));
    },
  });
}
