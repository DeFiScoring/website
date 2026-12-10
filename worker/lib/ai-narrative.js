/**
 * Language-model narrative: provenance, failure states and score stripping (#181).
 *
 * Pure helpers, no binding calls of their own: a handler passes a function
 * that calls env.AI.run, and gets back an envelope that can be shown as
 * generated text — never as a score. Rules held here:
 *
 *  - Every generated value carries model id, prompt version, generated_at,
 *    an input hash and whether the input was truncated.
 *  - Unparseable, empty, thrown or timed-out output is `unavailable`, with no
 *    default value and `success: false`.
 *  - Numbers and classifications the model originates are removed before the
 *    envelope is built; they are listed in `stripped` so the removal is visible.
 *  - Cache keys include model id and prompt version, so a prompt change makes
 *    old and new entries disjoint.
 *  - States: available, unavailable, partial (input truncated), stale (cached
 *    beyond the limit), disabled (feature off or no binding).
 *
 *  - The model is given deterministic results as typed objects
 *    (narrativeContext): rated results carry their label, others carry their
 *    state and reasons; nothing is averaged. Text that names a classification
 *    no rated result has is unavailable (checkAgainstClassification).
 *
 * See docs/models/ai-narrative-contract.md for the display contract.
 */
import { QUANTITIES } from './quantity.js';
import { UNKNOWN_BAND } from './bands.js';

export const NARRATIVE_STATES = Object.freeze(['available', 'unavailable', 'partial', 'stale', 'disabled']);
export const UNAVAILABLE_REASONS = Object.freeze(['model_error', 'timeout', 'empty_output', 'unparseable_output', 'schema_mismatch', 'no_binding', 'contradicts_classification']);
export const NARRATIVE_LABEL = 'Generated text';

/** Field names that must never leave a narrative envelope as values. */
export const SCORE_LIKE_KEYS = Object.freeze([
  'score', 'safetyScore', 'overallPortfolioScore', 'rating', 'grade', 'band', 'riskScore', 'riskProfile', 'riskLevel', 'tier',
  // Structured result fields (#178 decide(), #180 quantities): a model never supplies these (S05-072).
  'overall', 'severity', 'dimensions', 'confidence_level', 'model_version', 'credit_score', 'creditworthiness',
]);

/** SHA-256 hex of a canonical string (Web Crypto: Workers and Node ≥ 18). */
export async function inputHash(input) {
  const s = typeof input === 'string' ? input : JSON.stringify(input);
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Cache key with the model and prompt version in it. */
export function narrativeCacheKey(kind, parts, { model, prompt_version }) {
  if (!model || !prompt_version) throw new Error('narrativeCacheKey needs model and prompt_version');
  const clean = (x) => String(x).replace(/[^A-Za-z0-9@._/-]/g, '_');
  return ['narr', kind, clean(model), clean(prompt_version), ...parts.map(clean)].join(':');
}

/** Strip a JSON fence and parse; null when not a JSON object. */
export function parseModelJson(raw) {
  if (typeof raw !== 'string') return null;
  const t = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  if (!t) return null;
  try { const o = JSON.parse(t); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
}

/**
 * Remove model-originated numbers and classifications, recursively.
 * Returns { value, stripped: [paths] }. Strings that are only a number are removed too.
 */
export function stripScores(obj, path = '') {
  const stripped = [];
  const walk = (o, p) => {
    if (Array.isArray(o)) return o.map((x, i) => walk(x, `${p}[${i}]`));
    if (!o || typeof o !== 'object') return o;
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      const kp = p ? `${p}.${k}` : k;
      if (SCORE_LIKE_KEYS.includes(k) || typeof v === 'number' || (typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*(\/\s*\d+)?\s*$/.test(v))) { stripped.push(kp); continue; }
      out[k] = walk(v, kp);
    }
    return out;
  };
  return { value: walk(obj, path), stripped };
}

/** Race a promise against a timeout; rejects with code 'timeout'. */
export function withTimeout(promise, ms) {
  let t;
  const timer = new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'timeout' })), ms); });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}

/**
 * Run one model call and build the envelope.
 *  call: () => Promise<raw>   (the handler's env.AI.run wrapper)
 *  validate: (obj) => string[] problems, for JSON outputs; omit for plain text.
 */
export async function generateNarrative({ call, enabled = true, provider, model, prompt_version, as_of, input, truncated = false, json = false, validate = () => [], timeout_ms, now = () => new Date().toISOString() }) {
  // S05-074: provider, model, prompt version and the as-of of the data it describes travel with every envelope.
  const base = { label: NARRATIVE_LABEL, provider: provider || null, model: model || null, prompt_version: prompt_version || null, as_of: as_of || null,
    input_hash: await inputHash(input ?? ''), input_truncated: !!truncated };
  if (!enabled) return { success: false, state: 'disabled', reason: 'feature_disabled', ...base, generated_at: null, narrative: null };
  if (typeof call !== 'function') return { success: false, state: 'unavailable', reason: 'no_binding', ...base, generated_at: null, narrative: null };
  if (!provider || !model || !prompt_version || !as_of || Number.isNaN(Date.parse(as_of))) throw new Error('generateNarrative needs provider, model, prompt_version and a dated as_of');
  let raw;
  try { raw = await (Number.isFinite(timeout_ms) ? withTimeout(call(), timeout_ms) : call()); }
  catch (e) { return { success: false, state: 'unavailable', reason: e?.code === 'timeout' ? 'timeout' : 'model_error', ...base, generated_at: null, narrative: null }; }
  const text = typeof raw === 'string' ? raw : typeof raw?.response === 'string' ? raw.response : '';
  if (!text.trim()) return { success: false, state: 'unavailable', reason: 'empty_output', ...base, generated_at: null, narrative: null };
  let narrative = text.trim(), stripped = [];
  if (json) {
    const obj = parseModelJson(text);
    if (!obj) return { success: false, state: 'unavailable', reason: 'unparseable_output', ...base, generated_at: null, narrative: null };
    const problems = validate(obj);
    if (problems.length) return { success: false, state: 'unavailable', reason: 'schema_mismatch', problems, ...base, generated_at: null, narrative: null };
    ({ value: narrative, stripped } = stripScores(obj));
  }
  return { success: true, state: truncated ? 'partial' : 'available', ...base, generated_at: now(), narrative, stripped,
    ...(truncated ? { partial_statement: 'Generated from part of the input; the rest was not read.' } : {}) };
}

/** Re-read a cached envelope: stale past max_age_seconds, never silently refreshed into success. */
export function fromCache(envelope, { now, max_age_seconds }) {
  if (!envelope || !envelope.generated_at) return null;
  const age = (Date.parse(now) - Date.parse(envelope.generated_at)) / 1000;
  if (!(age >= 0)) return null;
  return age > max_age_seconds ? { ...envelope, state: 'stale', cached: true, age_seconds: age } : { ...envelope, cached: true, age_seconds: age };
}

/** What the interface shows for an envelope (the contract's copy table). */
export function displayFor(env) {
  switch (env?.state) {
    case 'available': return { show_text: true, badge: NARRATIVE_LABEL, note: null };
    case 'partial': return { show_text: true, badge: NARRATIVE_LABEL, note: env.partial_statement };
    case 'stale': return { show_text: true, badge: NARRATIVE_LABEL, note: 'Generated earlier and not refreshed; may not reflect current data.' };
    case 'disabled': return { show_text: false, badge: null, note: 'Generated text is turned off.' };
    case 'unavailable':
      return { show_text: false, badge: null, note: env.reason === 'timeout' ? 'Generated text timed out. Nothing is shown in its place.' : 'Generated text is unavailable. Nothing is shown in its place.' };
    default: return { show_text: false, badge: null, note: 'Generated text is unavailable. Nothing is shown in its place.' };
  }
}

/**
 * Attach a narrative to a deterministic result (S05-072). The result's own fields are copied
 * unchanged; the narrative lives only under `narrative`, so no model output can overwrite a
 * score, rating, label or dimension. Only what displayFor allows is shown.
 */
export function attachNarrative(result, env) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('attachNarrative needs a result object');
  if ('narrative' in result) throw new Error('result already carries a narrative');
  const d = displayFor(env);
  return {
    ...result,
    narrative: {
      state: env?.state || 'unavailable', reason: env?.reason || null, badge: d.badge, note: d.note,
      text: d.show_text ? env.narrative : null,
      provenance: env ? { provider: env.provider ?? null, model: env.model ?? null, prompt_version: env.prompt_version ?? null, as_of: env.as_of ?? null,
        generated_at: env.generated_at ?? null, input_hash: env.input_hash ?? null } : null,
    },
  };
}

/** Result states a deterministic module result may have (#178 decide() vocabulary). */
export const CONTEXT_STATES = Object.freeze(['rated', 'withheld', 'partially_assessed', 'pending_review', 'not_applicable']);
/** Classification labels generated text may only repeat when a rated result carries them. */
export const CLASSIFICATION_VOCABULARY = Object.freeze([...QUANTITIES.risk_severity.labels, UNKNOWN_BAND.label]);

export class NarrativeInputError extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}

/**
 * Typed model input from deterministic results (#120 shape), never scraped text.
 * results: [{ module, state, label?, reasons?, model_version?, as_of? }]
 * A rated result passes its label; any other result passes as itself with its
 * reasons and no label. No number is passed and nothing is aggregated.
 */
export function narrativeContext(results) {
  if (!Array.isArray(results)) throw new NarrativeInputError('typed_input_required', typeof results);
  const seen = new Set();
  const modules = results.map((r, i) => {
    if (!r || typeof r !== 'object' || typeof r.module !== 'string' || !r.module) throw new NarrativeInputError('typed_input_required', `result ${i}`);
    if (seen.has(r.module)) throw new NarrativeInputError('duplicate_module', r.module);
    seen.add(r.module);
    if (!CONTEXT_STATES.includes(r.state)) throw new NarrativeInputError('unknown_state', `${r.module}: ${r.state}`);
    const common = { module: r.module, state: r.state, model_version: r.model_version ?? null, as_of: r.as_of ?? null };
    if (r.state === 'rated') {
      if (!QUANTITIES.risk_severity.labels.includes(r.label)) throw new NarrativeInputError('label_not_in_vocabulary', `${r.module}: ${r.label}`);
      return { ...common, label: r.label };
    }
    return { ...common, reasons: Array.isArray(r.reasons) ? r.reasons.filter((x) => typeof x === 'string') : [] };
  });
  return { modules, withheld: modules.filter((m) => m.state !== 'rated').map((m) => m.module) };
}

/**
 * Refuse generated text that names a classification no rated result carries
 * (e.g. "High risk" when every rated module is "Low risk", or any band label
 * when nothing is rated). The absent label ("Not scored") is allowed only when
 * some result is not rated. Returns the envelope unchanged, or an unavailable one
 * listing the conflicting labels. It cannot tell which module a label was
 * attached to; it only bounds the labels the text may use.
 */
export function checkAgainstClassification(envelope, context, vocabulary = CLASSIFICATION_VOCABULARY) {
  if (!envelope?.success) return envelope;
  const text = (typeof envelope.narrative === 'string' ? envelope.narrative : JSON.stringify(envelope.narrative)).toLowerCase();
  const allowed = new Set(context.modules.filter((m) => m.state === 'rated').map((m) => m.label.toLowerCase()));
  // The absent label is honest exactly when some result is not rated.
  if (context.modules.some((m) => m.state !== 'rated')) allowed.add(UNKNOWN_BAND.label.toLowerCase());
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const conflicting = vocabulary.filter((l) => new RegExp(`\\b${esc(l.toLowerCase())}\\b`).test(text) && !allowed.has(l.toLowerCase()));
  if (!conflicting.length) return envelope;
  return { ...envelope, success: false, state: 'unavailable', reason: 'contradicts_classification', conflicting, generated_at: null, narrative: null, stripped: undefined };
}
