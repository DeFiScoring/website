// Common exclusion for material reserved for evaluation (INT-062).
export const HELDOUT_PATHS = Object.freeze([
  /(^|\/)(heldout|held-out|heldout-eval|eval-answers)\//i,
  /^tools\/intel\/bench\//i,
  // INT-042 replay: held-out tasks, their fixing commits and the answer key.
  /^tools\/intel\/replay\/data\//i,
  // Running this one writes the explanation answer key, held-out cases included.
  /^scripts\/validation\/build-explanation-corpus\.mjs$/i,
  // Scorer files by name, wherever they are kept.
  /(^|\/)answer-keys?\.[^\/]+$/i,
]);

export function isHeldoutPath(path) {
  if (typeof path !== 'string') return false;
  const normalized = path.split('/').filter((part) => part && part !== '.').join('/');
  return HELDOUT_PATHS.some((pattern) => pattern.test(normalized));
}

export function isHeldoutRecord(record, restricted) {
  if (!record) return false;
  // Anything but an absent or false flag counts as held out: "true" or 1 must not open it.
  return (record.eval_holdout ?? false) !== false || (record.metadata?.eval_holdout ?? false) !== false
    || record.may_retrieve === false || record.metadata?.may_retrieve === false
    || [record.split, record.metadata?.split].some((split) => typeof split === 'string' && split.trim().toLowerCase() === 'heldout')
    || isHeldoutPath(record.path) || isHeldoutPath(record.provenance?.path)
    || [record.record_id, record.id, record.ref, record.digest, record.blob]
      .some((id) => typeof id === 'string' && (id.startsWith('heldout:') || restricted?.has(id)));
}

/** Compose the evaluation exclusion with an INT-023 rights decision. */
export function gateHeldoutUse(record, use, { restricted, rights } = {}) {
  if (isHeldoutRecord(record, restricted)) return { permitted: false, reason: 'heldout_evaluation' };
  try {
    const result = rights?.(record, use);
    if (result && typeof result.permitted === 'boolean') return result;
  } catch {
    // The intake gate denies when the rights service cannot make a decision.
  }
  return { permitted: false, reason: 'rights_unavailable' };
}
