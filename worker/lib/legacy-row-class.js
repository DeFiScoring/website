// #590: classify persisted rows without changing history. Current-score readers
// withhold only unversioned rows with all four legacy real flags explicitly false.

// Two writers have stored rows:
//   - persistWalletScore (worker/handlers/wallet-score.js) stores
//     { source, scoring_currency, model, coverage, score_band, pillars, … }.
//     `model` is "YYYY.MM".
//   - the legacy persistScore (worker/index.js before #173/#551) stored the
//     raw signals object { aave, univ3, snapshot, account }, each with a
//     `real` flag, and no model.
// Older and damaged blobs are free-form, so every field is checked on its own.

export const ROW_CLASS_VERSION = '1';

export const ROW_CLASSES = Object.freeze([
  'versioned',                 // written by the current engine: model id present
  'legacy_observed',           // legacy signals, every source answered, something was found
  'legacy_nothing_found',      // legacy signals, every source answered, all of them empty (#173: 520 · Poor)
  'legacy_partly_unobserved',  // legacy signals, at least one source did not answer, at least one did
  'legacy_unobserved',         // legacy signals, no source answered (#551/#590: 575 · Poor)
  'no_provenance',             // blob missing, unparseable, or of neither shape
]);

const LEGACY_SOURCES = ['aave', 'univ3', 'snapshot', 'account'];
const MODEL_RE = /^\d{4}\.\d{2}$/;

/** True when the stored score is an integer on the legacy 300–850 scale. */
export function scoreInScale(score) {
  return Number.isInteger(score) && score >= 300 && score <= 850;
}

function parseBlob(source_json) {
  if (source_json == null || source_json === '') return { blob: null, blob_state: 'missing' };
  try {
    const b = JSON.parse(source_json);
    if (b && typeof b === 'object' && !Array.isArray(b)) return { blob: b, blob_state: 'object' };
    return { blob: null, blob_state: 'not_an_object' };
  } catch {
    return { blob: null, blob_state: 'unparseable' };
  }
}

/** A legacy signal that answered and found nothing for its source. */
function emptyFinding(name, s) {
  switch (name) {
    case 'aave': return s.hasPosition === false;
    case 'univ3': return s.count === 0;
    case 'snapshot': return s.voteCount === 0;
    case 'account': return s.firstTxAt === null;
    default: return false;
  }
}

/**
 * Classify one stored row: { score, source_json, computed_at? }.
 * Returns { class, model, coverage, score_in_scale, blob_state, signals? }.
 * `signals` (legacy rows only) lists each source as observed, empty or
 * unobserved. A legacy source that is missing or has no boolean `real` counts
 * as unobserved: the row does not say it was read.
 */
export function classifyRow(row) {
  const { blob, blob_state } = parseBlob(row?.source_json);
  const base = { score_in_scale: scoreInScale(row?.score), blob_state, model: null, coverage: null };
  if (!blob) return { ...base, class: 'no_provenance' };

  if (typeof blob.model === 'string' && MODEL_RE.test(blob.model)) {
    const coverage = typeof blob.coverage === 'number' && blob.coverage >= 0 && blob.coverage <= 1 ? blob.coverage : null;
    return { ...base, class: 'versioned', model: blob.model, coverage };
  }

  const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  const present = LEGACY_SOURCES.filter((k) => isObj(blob[k]));
  if (present.length === 0) return { ...base, class: 'no_provenance' };

  const signals = {};
  for (const k of LEGACY_SOURCES) {
    const s = blob[k];
    if (!isObj(s) || s.real !== true) signals[k] = 'unobserved';
    else signals[k] = emptyFinding(k, s) ? 'empty' : 'observed';
  }
  const v = Object.values(signals);
  const unobserved = v.filter((x) => x === 'unobserved').length;
  let cls;
  if (unobserved === LEGACY_SOURCES.length) cls = 'legacy_unobserved';
  else if (unobserved > 0) cls = 'legacy_partly_unobserved';
  else if (v.every((x) => x === 'empty')) cls = 'legacy_nothing_found';
  else cls = 'legacy_observed';
  return { ...base, class: cls, signals };
}

// ── options under decision 7 ──────────────────────────────────────────────────
// Which classes each candidate rule would hold back from the public readers.
// Diagnostic alternatives; holdBackCurrentScore below is the chosen narrower rule.
export const HOLD_BACK_OPTIONS = Object.freeze({
  A_unobserved_only: Object.freeze(['legacy_unobserved']),
  B_unobserved_or_nothing_found: Object.freeze(['legacy_unobserved', 'legacy_nothing_found']),
  C_every_row_without_model: Object.freeze(['legacy_observed', 'legacy_nothing_found', 'legacy_partly_unobserved', 'legacy_unobserved', 'no_provenance']),
});

/** Count rows per class, and per option how many would be held back. */
export function summarise(rows) {
  const by_class = Object.fromEntries(ROW_CLASSES.map((c) => [c, 0]));
  let out_of_scale = 0;
  for (const r of rows) {
    const c = classifyRow(r);
    by_class[c.class]++;
    if (!c.score_in_scale) out_of_scale++;
  }
  const held_back = Object.fromEntries(Object.entries(HOLD_BACK_OPTIONS).map(([k, cls]) => [k, cls.reduce((n, c) => n + by_class[c], 0)]));
  return { row_class_version: ROW_CLASS_VERSION, rows: rows.length, by_class, out_of_scale, held_back };
}

/** Owner decision (#590): only explicit total-outage legacy rows are held back.
 * Missing flags and corrupt/older blobs are not proof of an outage. Never
 * fall back to an older row: a newer successful scan must restore the score.
 */
export function holdBackCurrentScore(row) {
  if (classifyRow(row).class !== 'legacy_unobserved') return false;
  const { blob } = parseBlob(row?.source_json);
  return LEGACY_SOURCES.every((k) => blob[k]?.real === false);
}
