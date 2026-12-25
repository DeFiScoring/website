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
 *                         window; touching end points count (critical).
 *   window_after_eval     the source window starts after the evaluation
 *                         window ends: fitted on the future (critical).
 *   window_embargo        the source window ends less than embargo_seconds
 *                         before the evaluation window starts (high). Same
 *                         rule as scripts/validation/walk-forward.mjs:
 *                         source.end + embargo <= eval.start.
 *   record_look_ahead     a source record with observed_at + embargo >
 *                         eval.start (high), whatever its dataset window says.
 *   record_outside_window an evaluation record was observed outside its own
 *                         dataset's as_of window (high): the window, embargo
 *                         and look-ahead checks above rest on that window, so
 *                         a wrong one would hide an overlap.
 *   answer_key_in_corpus  an evaluation answer key, normalised, is found in a
 *                         normalised train/calibration/retrieval corpus
 *                         (critical); see matching below.
 *   input_invalid         the input could not be checked (critical). Every
 *                         timestamp is checked by round trip (isIsoTime), so
 *                         an impossible time is input_invalid, never NaN.
 *
 * Normalisation (normaliseText): remove format and default-ignorable
 * characters (zero-width spaces and joiners, soft hyphens, bidi marks,
 * variation selectors, combining grapheme joiner, Hangul fillers), Unicode
 * NFKC, lower case, fold CONFUSABLES (Cyrillic and Greek letters that look like
 * Latin ones), remove combining marks and accents, then every run of
 * characters that is not a letter or digit becomes one space.
 * Matching:
 *   - an answer of at least min_answer_chars (default 24) normalised
 *     characters matches when it is a substring of the whole normalised
 *     document (so it is found across passage breaks);
 *   - a shorter answer matches when it occurs at word boundaries anywhere in
 *     the normalised document, sentence and passage breaks included (an answer
 *     such as "No. It failed." has a sentence end inside it). Short answers can
 *     match unrelated text; that is a false positive that blocks, never a
 *     silent pass.
 * Not detectable here: paraphrase, translation, numbers written differently
 * (82.5 vs 82,5 vs eighty-two point five), confusables outside CONFUSABLES,
 * answers split by inserted words, and any leakage through data the scan is
 * not given.
 *
 * Binding: the scan records what it checked (inputs: datasets with content
 * hash, role and record count; answer_keys_hash; corpora_hash; embargo;
 * min_answer_chars). The gate compares these with the methodology's declared
 * validation_inputs, so a narrower or empty scan cannot stand in.
 *
 * Deterministic: findings are sorted; the result carries leakage_hash over
 * its canonical JSON. Pure; node:crypto via methodology.js only.
 */
import { MethodologyError, digest, plainSnapshot, trySnapshot, isIsoTime, SOURCE_ROLES, EVAL_ROLES, HASH } from "./methodology.js";

export const LEAKAGE_SCHEMA = "intel.leakage-scan/3";
export const SEVERITIES = Object.freeze(["critical", "high", "medium"]);
export const LEAKAGE_CODES = Object.freeze({
  dataset_duplicate: "critical",
  record_hash_overlap: "critical",
  record_key_overlap: "high",
  window_overlap: "critical",
  window_after_eval: "critical",
  window_embargo: "high",
  record_look_ahead: "high",
  record_outside_window: "high",
  answer_key_in_corpus: "critical",
  input_invalid: "critical",
});
export const DEFAULT_MIN_ANSWER_CHARS = 24;
export const MAX_RECORDS = 1000000;
const RECORD_KEYS = ["key", "content_hash", "observed_at"];

/* Small, documented confusables set: Cyrillic and Greek lower-case letters
 * (after lower-casing) that render like Latin letters, plus dotless i. */
export const CONFUSABLES = Object.freeze({
  "а": "a", "е": "e", "ё": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x",
  "ѕ": "s", "і": "i", "ї": "i", "ј": "j", "ԁ": "d", "ԛ": "q", "ԝ": "w", "һ": "h", "ӏ": "l",
  "α": "a", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "υ": "u", "χ": "x",
  "ı": "i",
});
const CONF_RE = new RegExp(`[${Object.keys(CONFUSABLES).join("")}]`, "gu");

const INVISIBLE_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** Removes invisible characters, then NFKC, lower case, confusable folding, and removal of combining marks that did not compose (no punctuation change; é stays é). */
export function foldText(s) {
  return String(s ?? "").replace(INVISIBLE_RE, "").normalize("NFKC").toLowerCase().replace(CONF_RE, (c) => CONFUSABLES[c]).replace(/\p{M}/gu, "");
}
/** Removes accents from folded text: é → e. */
export const stripAccents = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");
export function normaliseText(s) {
  return stripAccents(foldText(s)).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Declaration hash of a set of answer keys: order-free, over normalised text. */
export function answerKeysHash(answer_keys) {
  return digest([...answer_keys].map((a) => digest(normaliseText(a.text))).sort());
}
/** Declaration hash of a set of corpora: order-free, over role and exact text. */
export function corporaHash(corpora) {
  return digest([...corpora].map((c) => `${c.role}:${digest(c.text)}`).sort());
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
 * Returns { schema, clean, findings, checked, inputs, embargo_seconds, leakage_hash }.
 * Never throws: invalid input is one input_invalid finding (clean: false).
 */
export function detectLeakage(input) {
  try { return scan(input); } catch (e) {
    if (!(e instanceof MethodologyError)) throw e;
    return seal({ schema: LEAKAGE_SCHEMA, clean: false, findings: [finding("input_invalid", null, null, `result_${e.code}`)], checked: null, inputs: null, embargo_seconds: null });
  }
}

function scan(input) {
  const s = trySnapshot(input, { maxNodes: MAX_RECORDS * 4 + 1000 });
  const fail = (reason) => seal({ schema: LEAKAGE_SCHEMA, clean: false, findings: [finding("input_invalid", null, null, reason.slice(0, 200))], checked: null, inputs: null, embargo_seconds: null });
  if (!s.ok) return fail(s.problem);
  if (!s.value || typeof s.value !== "object" || Array.isArray(s.value)) return fail("not_an_object");
  const { datasets = [], embargo_seconds, answer_keys = [], corpora = [], min_answer_chars = DEFAULT_MIN_ANSWER_CHARS } = s.value;
  if (!Number.isSafeInteger(embargo_seconds) || embargo_seconds < 0) return fail("embargo_seconds_invalid");
  if (!Array.isArray(datasets) || !Array.isArray(answer_keys) || !Array.isArray(corpora)) return fail("not_an_array");
  if (!Number.isSafeInteger(min_answer_chars) || min_answer_chars < 1) return fail("min_answer_chars_invalid");
  for (const d of datasets) {
    if (!d || typeof d !== "object" || ![...SOURCE_ROLES, ...EVAL_ROLES].includes(d.role) || !HASH.test(d.content_hash ?? "") || typeof d.name !== "string") return fail(`dataset_invalid:${d?.name ?? "?"}`);
    if (!isIsoTime(d.as_of?.start) || !isIsoTime(d.as_of?.end) || ms(d.as_of.start) > ms(d.as_of.end)) return fail(`dataset_window_invalid:${d.name}`);
    if (d.records != null && !Array.isArray(d.records)) return fail(`records_invalid:${d.name}`);
    // A field that is ignored (a publication time, say) must not read as checked.
    for (const r of d.records || []) if (r && Object.keys(r).some((k) => !RECORD_KEYS.includes(k))) return fail(`record_field_unknown:${d.name}`);
    for (const r of d.records || []) if (!r || typeof r.key !== "string" || !HASH.test(r.content_hash ?? "") || (r.observed_at != null && !isIsoTime(r.observed_at))) return fail(`record_invalid:${d.name}`);
  }
  if (new Set(datasets.map((d) => d.name)).size !== datasets.length) return fail("dataset_name_duplicated");
  for (const c of corpora) if (!c || !SOURCE_ROLES.includes(c.role) || typeof c.text !== "string") return fail(`corpus_invalid:${c?.id ?? "?"}`);
  for (const a of answer_keys) if (!a || typeof a.text !== "string" || !normaliseText(a.text)) return fail(`answer_key_invalid:${a?.id ?? "?"}`);

  const evals = datasets.filter((d) => EVAL_ROLES.includes(d.role));
  const sources = datasets.filter((d) => SOURCE_ROLES.includes(d.role));
  const emb = embargo_seconds * 1000;
  const out = [];
  let pairs = 0;
  for (const e of evals) {
    const eKeys = new Map(), eHashes = new Set();
    const outside = new Set();
    for (const r of e.records || []) {
      eKeys.set(r.key, r.content_hash); eHashes.add(r.content_hash);
      if (r.observed_at != null && (ms(r.observed_at) < ms(e.as_of.start) || ms(r.observed_at) > ms(e.as_of.end))) outside.add(r.key);
    }
    for (const k of [...outside].sort()) out.push(finding("record_outside_window", e.name, null, k));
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
        if (r.observed_at != null && (ms(r.observed_at) >= es || ms(r.observed_at) + emb > es)) aheadHits.add(r.key);
      }
      for (const h of [...hashHits].sort()) out.push(finding("record_hash_overlap", e.name, src.name, h));
      for (const k of [...keyHits].sort()) out.push(finding("record_key_overlap", e.name, src.name, k));
      for (const k of [...aheadHits].sort()) out.push(finding("record_look_ahead", e.name, src.name, k));
    }
  }

  // Answer keys against train/calibration/retrieval corpora.
  const corpusIndex = corpora.map((c) => ({ id: c.id ?? null, whole: normaliseText(c.text) }));
  for (const a of answer_keys) {
    const n = normaliseText(a.text);
    const h = digest(n);
    for (const c of corpusIndex) {
      const hit = n.length >= min_answer_chars ? c.whole.includes(n) : ` ${c.whole} `.includes(` ${n} `);
      if (hit) out.push(finding("answer_key_in_corpus", a.id ?? null, c.id, h));
    }
  }

  out.sort((x, y) => sevRank(x.severity) - sevRank(y.severity) || cmp(x.code, y.code) || cmp(String(x.eval), String(y.eval)) || cmp(String(x.source), String(y.source)) || cmp(String(x.detail), String(y.detail)));
  const records = datasets.reduce((n, d) => n + (d.records || []).length, 0);
  return seal({
    schema: LEAKAGE_SCHEMA,
    clean: out.length === 0,
    findings: out,
    checked: { dataset_pairs: pairs, records, answer_keys: answer_keys.length, corpora: corpora.length, min_answer_chars },
    inputs: {
      datasets: datasets.map((d) => ({ name: d.name, role: d.role, content_hash: d.content_hash, as_of: { start: d.as_of.start, end: d.as_of.end }, records: (d.records || []).length, records_untimed: (d.records || []).filter((r) => r.observed_at == null).length, records_hash: digest([...(d.records || [])].map((r) => `${r.key}:${r.content_hash}:${r.observed_at ?? ""}`).sort()) }))
        .sort((x, y) => cmp(x.name, y.name)),
      answer_keys: answer_keys.length,
      answer_keys_hash: answerKeysHash(answer_keys),
      corpora: corpora.length,
      corpora_hash: corporaHash(corpora),
      min_answer_chars,
    },
    embargo_seconds,
  });
}

function seal(r) {
  const body = plainSnapshot(r, { maxNodes: MAX_RECORDS * 4 + 1000 });
  return Object.freeze({ ...body, leakage_hash: digest(body) });
}

/** Recompute leakage_hash. */
export function verifyLeakage(r) {
  const s = trySnapshot(r, { maxNodes: MAX_RECORDS * 4 + 1000 });
  if (!s.ok || !s.value || typeof s.value !== "object" || !s.value.leakage_hash) return false;
  const body = { ...s.value };
  delete body.leakage_hash;
  return digest(body) === s.value.leakage_hash;
}
