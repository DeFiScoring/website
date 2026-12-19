/* Evaluation leakage detection (INT-048, DeFiScoring/website#1116).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 * Evaluation data (roles validation, holdout) and evaluation answer keys must
 * stay isolated from everything used to fit, tune or answer (roles train,
 * calibration, retrieval). This module looks for overlap and reports it; it
 * never repairs data. Any finding blocks qualification
 * (validation-report.js qualificationGate).
 *
 * Checks (each finding: { code, severity, eval, source, detail }):
 *   dataset_duplicate     an evaluation dataset and a source dataset have the
 *                         same content_hash (critical).
 *   record_hash_overlap   a record content hash appears in both (critical).
 *   record_key_overlap    a record key appears in both with different
 *                         content (high): the same entity, re-labelled.
 *   window_overlap        the source as_of window intersects the evaluation
 *                         window (critical).
 *   window_after_eval     the source window starts after the evaluation
 *                         window ends: fitted on the future (critical).
 *   window_embargo        the source window ends less than embargo_seconds
 *                         before the evaluation window starts (high). Same
 *                         rule as scripts/validation/walk-forward.mjs:
 *                         source.end + embargo <= eval.start.
 *   record_look_ahead     a source record with observed_at + embargo >
 *                         eval.start (high), whatever its dataset window says.
 *   answer_key_in_corpus  an evaluation answer key's normalised text equals,
 *                         or is contained in, a normalised train/retrieval
 *                         corpus document or passage (critical).
 *
 * Normalisation: Unicode NFKC, lower case, every run of characters that is
 * not a letter or digit becomes one space, trimmed. Passages are the
 * document split on blank lines and on sentence ends (. ! ?). Matching is by
 * SHA-256 of the normalised text (exact) and by substring containment when
 * the normalised answer is at least min_answer_chars long (default 24).
 *
 * Deterministic: findings are sorted; the result carries leakage_hash over
 * its canonical JSON. Pure; node:crypto via methodology.js only.
 */
import { digest, plainSnapshot, trySnapshot, SOURCE_ROLES, EVAL_ROLES, HASH, ISO } from "./methodology.js";

export const LEAKAGE_SCHEMA = "intel.leakage-scan/1";
export const SEVERITIES = Object.freeze(["critical", "high", "medium"]);
export const LEAKAGE_CODES = Object.freeze({
  dataset_duplicate: "critical",
  record_hash_overlap: "critical",
  record_key_overlap: "high",
  window_overlap: "critical",
  window_after_eval: "critical",
  window_embargo: "high",
  record_look_ahead: "high",
  answer_key_in_corpus: "critical",
  input_invalid: "critical",
});
export const DEFAULT_MIN_ANSWER_CHARS = 24;
export const MAX_RECORDS = 1000000;

export function normaliseText(s) {
  return String(s ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
export function passages(s) {
  return String(s ?? "").split(/\n\s*\n|(?<=[.!?])\s+/).map(normaliseText).filter(Boolean);
}

const ms = (t) => Date.parse(t);
const sevRank = (s) => SEVERITIES.indexOf(s);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function finding(code, evalName, sourceName, detail) {
  return { code, severity: LEAKAGE_CODES[code], eval: evalName, source: sourceName, detail };
}

/**
 * detectLeakage({ datasets, embargo_seconds, answer_keys, corpora, min_answer_chars })
 *   datasets: [{ name, role, content_hash, as_of: { start, end }, records?: [{ key, content_hash, observed_at? }] }]
 *     (a MethodologyVersion's datasets, each optionally with its records)
 *   embargo_seconds: integer >= 0 (required; no default is claimed)
 *   answer_keys: [{ id, text }]   evaluation answers
 *   corpora: [{ id, role ∈ train|calibration|retrieval, text }]
 * Returns { schema, clean, findings, checked, embargo_seconds, leakage_hash }.
 * Never throws: invalid input is one input_invalid finding (clean: false).
 */
export function detectLeakage(input) {
  const s = trySnapshot(input, { maxNodes: MAX_RECORDS * 4 + 1000 });
  const fail = (detail) => seal({ schema: LEAKAGE_SCHEMA, clean: false, findings: [finding("input_invalid", null, null, detail)], checked: null, embargo_seconds: null });
  if (!s.ok) return fail(s.problem);
  const { datasets = [], embargo_seconds, answer_keys = [], corpora = [], min_answer_chars = DEFAULT_MIN_ANSWER_CHARS } = s.value;
  if (!Number.isSafeInteger(embargo_seconds) || embargo_seconds < 0) return fail("embargo_seconds_invalid");
  if (!Array.isArray(datasets) || !Array.isArray(answer_keys) || !Array.isArray(corpora)) return fail("not_an_array");
  if (!Number.isSafeInteger(min_answer_chars) || min_answer_chars < 1) return fail("min_answer_chars_invalid");
  for (const d of datasets) {
    if (!d || ![...SOURCE_ROLES, ...EVAL_ROLES].includes(d.role) || !HASH.test(d.content_hash ?? "") || !ISO.test(d.as_of?.start ?? "") || !ISO.test(d.as_of?.end ?? "")) return fail(`dataset_invalid:${d?.name ?? "?"}`);
    for (const r of d.records || []) if (!r || typeof r.key !== "string" || !HASH.test(r.content_hash ?? "") || (r.observed_at != null && !ISO.test(r.observed_at))) return fail(`record_invalid:${d.name}`);
  }
  for (const c of corpora) if (!c || !SOURCE_ROLES.includes(c.role) || typeof c.text !== "string") return fail(`corpus_invalid:${c?.id ?? "?"}`);
  for (const a of answer_keys) if (!a || typeof a.text !== "string") return fail(`answer_key_invalid:${a?.id ?? "?"}`);

  const evals = datasets.filter((d) => EVAL_ROLES.includes(d.role));
  const sources = datasets.filter((d) => SOURCE_ROLES.includes(d.role));
  const emb = embargo_seconds * 1000;
  const out = [];
  let pairs = 0, records = 0;
  for (const e of evals) {
    const eKeys = new Map(), eHashes = new Set();
    for (const r of e.records || []) { eKeys.set(r.key, r.content_hash); eHashes.add(r.content_hash); records++; }
    for (const src of sources) {
      pairs++;
      if (e.content_hash === src.content_hash) out.push(finding("dataset_duplicate", e.name, src.name, e.content_hash));
      const es = ms(e.as_of.start), ee = ms(e.as_of.end), ss = ms(src.as_of.start), se = ms(src.as_of.end);
      if (ss <= ee && se >= es) out.push(finding("window_overlap", e.name, src.name, `${src.as_of.start}..${src.as_of.end} ∩ ${e.as_of.start}..${e.as_of.end}`));
      else if (ss > ee) out.push(finding("window_after_eval", e.name, src.name, `source starts ${src.as_of.start}, after evaluation ends ${e.as_of.end}`));
      else if (se + emb > es) out.push(finding("window_embargo", e.name, src.name, `source ends ${src.as_of.end}; evaluation starts ${e.as_of.start}; embargo ${embargo_seconds}s`));
      const hashHits = new Set(), keyHits = new Set(), aheadHits = new Set();
      for (const r of src.records || []) {
        if (eHashes.has(r.content_hash)) hashHits.add(r.content_hash);
        if (eKeys.has(r.key) && eKeys.get(r.key) !== r.content_hash) keyHits.add(r.key);
        if (r.observed_at != null && ms(r.observed_at) + emb > es) aheadHits.add(r.key);
      }
      for (const h of [...hashHits].sort()) out.push(finding("record_hash_overlap", e.name, src.name, h));
      for (const k of [...keyHits].sort()) out.push(finding("record_key_overlap", e.name, src.name, k));
      for (const k of [...aheadHits].sort()) out.push(finding("record_look_ahead", e.name, src.name, k));
    }
  }
  for (const src of sources) records += (src.records || []).length;

  // Answer keys against train/calibration/retrieval corpora.
  const corpusIndex = corpora.map((c) => {
    const whole = normaliseText(c.text);
    const ps = passages(c.text);
    return { id: c.id ?? null, whole, hashes: new Set([digest(whole), ...ps.map((p) => digest(p))]) };
  });
  for (const a of answer_keys) {
    const n = normaliseText(a.text);
    if (!n) continue;
    const h = digest(n);
    for (const c of corpusIndex) {
      const hit = c.hashes.has(h) || (n.length >= min_answer_chars && c.whole.includes(n));
      if (hit) out.push(finding("answer_key_in_corpus", a.id ?? null, c.id, h));
    }
  }

  out.sort((x, y) => sevRank(x.severity) - sevRank(y.severity) || cmp(x.code, y.code) || cmp(String(x.eval), String(y.eval)) || cmp(String(x.source), String(y.source)) || cmp(String(x.detail), String(y.detail)));
  return seal({
    schema: LEAKAGE_SCHEMA,
    clean: out.length === 0,
    findings: out,
    checked: { dataset_pairs: pairs, records, answer_keys: answer_keys.length, corpora: corpora.length, min_answer_chars },
    embargo_seconds,
  });
}

function seal(r) {
  const body = plainSnapshot(r);
  return Object.freeze({ ...body, leakage_hash: digest(body) });
}

/** Recompute leakage_hash. */
export function verifyLeakage(r) {
  const s = trySnapshot(r);
  if (!s.ok || !s.value?.leakage_hash) return false;
  const body = { ...s.value };
  delete body.leakage_hash;
  return digest(body) === r.leakage_hash;
}
