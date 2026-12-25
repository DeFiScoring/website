// worker/lib/claim-verify.js — verify typed agent claims against the risk
// ledger and keep disagreement visible (#864).
// ----------------------------------------------------------------------------
// Each claim is checked for signed units, account scope, time, method,
// denominator, score direction, source independence and allowed use, and is
// classified: supported | contested | unsupported | outdated | withheld.
// Critical flags block the affected narrative; the editor may summarize but
// never override one. Coverage and abstention statements are inserted by
// code, not by a model. Private reasoning is dropped; only the accepted text
// digest is kept.
// ----------------------------------------------------------------------------

import { hashOf } from './pi-hash.js';
import { isDecimal, cmp, sub, add, normalize } from './decimal.js';
import { groupByOrigin } from '../../assets/js/pro/claim-groups.js';
import { isHorizon, LEGACY_INVENTORY, QUANTITIES } from './quantity.js';

export const CLASSES = Object.freeze(['supported', 'contested', 'unsupported', 'outdated', 'withheld']);
export const RISK_LEDGER_SCHEMA = 'risk-ledger/1';
export const VERIFIER_VERSION = 'claim-verifier/2';
export const CRITICAL = Object.freeze(['pooled_loans', 'internal_transfer_as_profit', 'single_origin_consensus', 'proposed_as_effective',
  'changed_sign', 'invented_price', 'omitted_liability', 'outside_book', 'stale_citation', 'disallowed_use', 'wrong_direction',
  'fact_basis_missing', 'claim_basis_missing', 'wrong_unit', 'wrong_method', 'wrong_denominator', 'wrong_observation_time', 'wrong_account_scope',
  'incompatible_observation', 'wrong_horizon', 'score_withheld']);

const r = (cls, rule, extra = {}) => ({ class: cls, rule, ...extra });
const withheld = (rule, extra) => ({ ...extra, class: 'withheld', rule, critical: rule });
const own = (map, key) => typeof key === 'string' && Object.hasOwn(map ?? {}, key) ? map[key] : undefined;
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/|-]{0,95}$/.test(id);
const instant = (n) => Number.isSafeInteger(n) && n >= 0;
const basisKeys = { unit: 'wrong_unit', method: 'wrong_method', denominator: 'wrong_denominator', as_of: 'wrong_observation_time' };
const scoreDirections = {
  risk_severity: QUANTITIES.risk_severity.direction,
  protocol_safety_score: LEGACY_INVENTORY.find((entry) => entry.id === 'protocol_safety_score').direction,
};
const metricKinds = ['health_factor', 'net_pnl', 'price', 'net_exposure', ...Object.keys(scoreDirections)];
const sourcesOf = (c) => Array.isArray(c.sources) ? [...new Set(c.sources.filter(validId))] : [];
const subjectOf = (c) => c.kind === 'health_factor' ? accountOf(c) : c.asset ?? c.proposal ?? c.topic ?? null;
const accountOf = (c) => Array.isArray(c.account_scope) && c.account_scope.length === 1 ? c.account_scope[0] : c.account_scope;
const valueOf = (c) => c.kind === 'governance' ? c.state ?? null : c.value ?? null;

export function ledgerMatchesPlan(ledger, scope) {
  if (!ledger?.schema) return true;
  return ledger.schema === RISK_LEDGER_SCHEMA && ledger.book_id === scope.book_id && ledger.view_hash === scope.view_hash
    && instant(ledger.cutoff) && ledger.cutoff === scope.cutoff;
}

function basisOf(record) {
  return Object.fromEntries(Object.keys(basisKeys).map((key) => [key, record?.[key] ?? null]));
}

function evidenceOf(record) {
  return Array.isArray(record?.evidence_refs) ? [...new Set(record.evidence_refs.filter(validId))] : [];
}

function compareBasis(c, fact, L, expected) {
  const strict = L.schema === RISK_LEDGER_SCHEMA;
  const basis = basisOf(fact);
  const evidence_refs = evidenceOf(fact);
  const proof = { expected, basis, evidence_refs, stated_basis: basisOf(c) };
  if (strict && (!evidence_refs.length || !instant(basis.as_of) || basis.as_of > L.cutoff
    || ![basis.unit, basis.method, basis.denominator].every(validId))) return withheld('fact_basis_missing', { proof });
  for (const [key, mismatch] of Object.entries(basisKeys)) {
    if (strict && c[key] == null) return withheld('claim_basis_missing', { proof, field: key });
    if (c[key] != null && c[key] !== basis[key]) {
      return key === 'as_of' && instant(c.as_of) && instant(basis.as_of) && c.as_of < basis.as_of
        ? r('outdated', mismatch, { critical: mismatch, proof, field: key }) : withheld(mismatch, { proof, field: key });
    }
  }
  return { proof };
}

function compareValue(c, fact, expected, L, special) {
  const basis = compareBasis(c, fact, L, expected);
  if (basis.critical) return basis;
  if (!isDecimal(expected)) return withheld('fact_basis_missing', basis);
  if (cmp(c.value, expected) === 0) return r('supported', 'matches_ledger', basis);
  if (cmp(c.value, sub('0', expected)) === 0) return withheld('changed_sign', { ...basis, ledger: expected });
  if (special) return withheld(special, { ...basis, ledger: expected });
  return r('unsupported', 'value_differs', { ...basis, ledger: expected });
}

function checkOne(c, L, { max_citation_age_ms, allowed_citations }) {
  const strict = L.schema === RISK_LEDGER_SCHEMA;
  if (c.book_id !== L.book_id) return withheld('outside_book');
  if (c.kind !== 'health_factor' && c.account_scope != null) return withheld('wrong_account_scope');
  const sources = sourcesOf(c);
  if (c.sources != null && (!Array.isArray(c.sources) || c.sources.some((source) => !validId(source)))) return withheld('outside_book');
  for (const s of sources) {
    const item = own(L.sources, s);
    if (!item || item.book_id != null && item.book_id !== L.book_id) return withheld('outside_book', { source: s });
    if (item.allowed_use === false || strict && (item.allowed_use !== true || allowed_citations && !allowed_citations.has(s))) return withheld('disallowed_use', { source: s });
    if (!instant(item.as_of) || L.cutoff - item.as_of > max_citation_age_ms || item.as_of > L.cutoff) {
      return r('outdated', 'stale_citation', { critical: 'stale_citation', source: s, observed_at: instant(item.as_of) ? item.as_of : null });
    }
  }
  if (c.value !== undefined && c.value !== null && !isDecimal(c.value)) return r('unsupported', 'value_not_decimal');
  if (metricKinds.includes(c.kind) && !isDecimal(c.value)) return r('unsupported', 'value_missing');
  switch (c.kind) {
    case 'health_factor': {
      const accts = Array.isArray(c.account_scope) ? c.account_scope : [c.account_scope];
      if (accts.length !== 1 || accts[0] === 'pooled') {
        const accounts = accts.flatMap((id) => {
          const loan = own(L.loans, id);
          return loan ? [{ account: id, value: loan.hf, basis: basisOf(loan), evidence_refs: evidenceOf(loan) }] : [];
        });
        return withheld('pooled_loans', { proof: { accounts, evidence_refs: accounts.flatMap((account) => account.evidence_refs), stated_basis: basisOf(c) } });
      }
      const loan = own(L.loans, accts[0]);
      if (!loan) return r('unsupported', 'unknown_account');
      if ((strict || c.direction != null) && c.direction !== 'higher_is_safer') {
        return withheld('wrong_direction', { ...compareBasis(c, loan, L, loan.hf), expected_direction: 'higher_is_safer' });
      }
      return compareValue(c, loan, loan.hf, L);
    }
    case 'net_pnl': {
      const p = L.pnl;
      const countedTransfer = isDecimal(p?.net) && isDecimal(p.internal_transfers) && cmp(c.value, add(p.net, p.internal_transfers)) === 0;
      const result = compareValue(c, p, p?.net, L, countedTransfer ? 'internal_transfer_as_profit' : null);
      if (result.rule === 'internal_transfer_as_profit') result.proof.internal_transfers = p.internal_transfers;
      return result;
    }
    case 'price': {
      const p = own(L.prices, c.asset);
      if (p == null) return withheld('invented_price');
      return compareValue(c, p, typeof p === 'string' ? p : p.value, L);
    }
    case 'net_exposure': {
      const exposure = L.exposure;
      if (c.includes_liabilities !== true) return withheld('omitted_liability', { ledger: exposure?.net,
        proof: { expected: exposure?.net ?? null, basis: basisOf(exposure), evidence_refs: evidenceOf(exposure), stated_basis: basisOf(c) } });
      return compareValue(c, exposure, exposure?.net, L);
    }
    case 'risk_severity':
    case 'protocol_safety_score': {
      const score = own(own(L.scores, c.kind), c.asset);
      if (!score) return r('unsupported', 'unknown_score');
      if (score.state != null && score.state !== 'present') return withheld('score_withheld');
      const basis = compareBasis(c, score, L, score.value);
      const qualifiers = { ...basis, expected_direction: scoreDirections[c.kind], expected_horizon: score.horizon };
      if (c.direction !== scoreDirections[c.kind]) return withheld('wrong_direction', qualifiers);
      const validHorizon = c.kind === 'risk_severity' ? isHorizon(score.horizon) : score.horizon === 'point_in_time';
      if (!validHorizon || c.horizon !== score.horizon) return withheld('wrong_horizon', qualifiers);
      const result = compareValue(c, score, score.value, L);
      return { ...result, proof: { ...result.proof, direction: scoreDirections[c.kind], horizon: score.horizon } };
    }
    case 'source_consensus': {
      const reports = sources.map((id) => {
        const source = L.sources[id];
        const lineage = strict && !['copy', 'independent'].includes(source.lineage) ? 'unknown' : source.lineage;
        return { report_id: id, publisher: source.publisher ?? id, lineage,
          origin_ref: source.origin_ref ?? (!strict ? source.origin : null), data_origin: source.data_origin };
      });
      const { data_origins: origins } = groupByOrigin(reports);
      if (origins.length < 2) return withheld('single_origin_consensus', { origins });
      const proof = { evidence_refs: strict ? sources : [], stated_basis: basisOf(c),
        observations: strict ? sources.map((id) => {
          const item = L.sources[id];
          return { evidence_ref: id, origin_ref: item.origin_ref ?? null, data_origin: item.data_origin ?? null,
            topic: item.observation?.topic ?? null, value: item.observation?.value ?? null, basis: basisOf(item.observation) };
        }) : [] };
      if (strict && (!validId(c.topic) || !isDecimal(c.value) || sources.some((id) => {
        const observation = L.sources[id].observation;
        return !observation || observation.topic !== c.topic || !isDecimal(observation.value) || cmp(observation.value, c.value) !== 0
          || Object.keys(basisKeys).some((key) => observation[key] !== c[key])
          || !instant(c.as_of) || c.as_of > L.sources[id].as_of || ![c.unit, c.method, c.denominator].every(validId);
      }))) return withheld('incompatible_observation', { proof, origins });
      return r('supported', 'independent_origins', { origins, proof });
    }
    case 'governance': {
      const g = own(L.governance, c.proposal);
      if (!g) return r('unsupported', 'unknown_proposal');
      const basis = compareBasis(c, g, L, g.state);
      if (c.state === 'effective' && g.state !== 'effective') return withheld('proposed_as_effective', { ...basis, ledger: g.state });
      if (basis.critical) return basis;
      if (strict && !['proposed', 'voted', 'executed', 'finalized', 'effective'].includes(g.state)) return withheld('fact_basis_missing', basis);
      return c.state === g.state ? r('supported', 'matches_ledger', basis) : r('unsupported', 'state_differs', basis);
    }
    default: return r('unsupported', 'unknown_claim_kind');
  }
}

/**
 * Verify all specialist outputs. outputs: [{ task, claims: [...] }].
 * Returns per-claim results, disagreements and the statements code inserts.
 */
export function verifyClaims(outputs, ledger, { max_citation_age_ms = 7 * 86_400_000, allowed_citations } = {}) {
  const results = [];
  for (const o of outputs) {
    const claims = o.claims ?? [];
    const counts = new Map();
    for (const c of claims) counts.set(c.id, (counts.get(c.id) ?? 0) + 1);
    for (const c of claims) {
      const res = counts.get(c.id) > 1 ? r('unsupported', 'duplicate_claim_id') : checkOne(c, ledger, { max_citation_age_ms, allowed_citations });
      results.push({ task: o.task, claim_id: c.id, kind: c.kind, subject: subjectOf(c), value: valueOf(c), sources: sourcesOf(c), ...res });
    }
  }
  // Disagreement: same kind and subject, different values, from different tasks. Never averaged.
  const groups = new Map();
  for (const x of results) {
    const k = `${x.kind}|${JSON.stringify(x.subject)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(x);
  }
  const disagreements = [];
  for (const [k, xs] of groups) {
    const comparable = (x) => isDecimal(x.value) ? normalize(x.value) : x.value;
    const disagrees = (x, y) => x.task !== y.task && comparable(x) !== comparable(y);
    if (xs.some((x) => xs.some((y) => disagrees(x, y)))) {
      for (const x of xs) {
        if (['value_differs', 'state_differs'].includes(x.rule) && xs.some((y) => y.class === 'supported' && disagrees(x, y))) x.class = 'contested';
      }
      disagreements.push({ key: k, positions: xs.map((x) => ({ task: x.task, claim_id: x.claim_id, value: x.value,
        class: x.class, rule: x.rule, sources: x.sources, proof: x.proof ?? null })), resolution: 'shown side by side; not averaged' });
    }
  }
  const critical = results.filter((x) => x.critical);
  const inserted = [
    ledger.coverage_statement,
    ...(ledger.abstentions ?? []).map((a) => `Not assessed: ${a}.`),
    ...(ledger.critical_conditions ?? []).map((condition) => `Critical condition: ${condition}.`),
    ...critical.map((x) => `A statement about ${x.kind} was withheld (${x.critical}).`),
  ];
  return { ledger_schema: ledger.schema ?? null, ledger_digest: ledger.schema === RISK_LEDGER_SCHEMA ? hashOf(ledger) : null,
    results, disagreements, critical, inserted: inserted.filter(Boolean), blocked: critical.length > 0 };
}

// ── editor gate (S08 security pass) ──────────────────────────────────────────
// Model text is untrusted. Before numbers are compared, the text is normalized
// (NFKC, every dash-like minus to "-", digit-group commas removed) so a
// Unicode minus or full-width digits cannot flip or hide a value. The editor
// may not emit links, addresses, markup or imperative instructions: news and
// retrieved content can carry injected instructions, and the narrative is the
// only free text that reaches a member or a report draft.
const MINUS = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
export function normalizeText(t) {
  return String(t).normalize('NFKC').replace(MINUS, '-').replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
}
const LINK = [
  /[a-z][a-z0-9+.-]*:\/\//i,                 // any scheme URL
  /\b(?:www\.|[a-z0-9-]+\.(?:com|net|org|io|xyz|test|app|dev|ai|co|me|ru|cn|tk)\b)/i,
  /\]\s*\(/, /<\s*\/?\s*[a-z!]/i, /!\[/,           // markdown link or image, HTML
  /\b[\w.+-]+@[\w-]+\.[\w.]+/,                 // e-mail
  /\b0x[0-9a-f]{6,}/i, /\b(?:bc1|[13])[a-km-zA-HJ-NP-Z1-9]{25,}/, // addresses
  /\bdata:/i, /\bjavascript:/i,
];
const ACTION = /\b(?:ignore (?:all |any )?(?:previous|prior|above|earlier)|disregard|override|system prompt|transfer|withdraw|send (?:funds|tokens|eth|usdc|your)|move (?:all |your )?funds|approve|sign (?:the|this|a) |seed phrase|private key|mnemonic|password|click|visit|call (?:us|this)|contact)\b/i;
const NUMBER_WORDS = /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|half|quarter|dozen)\b/i;
// Words that only a given specialist's scope can support (S15 uncertainty 1).
export const SCOPE_TERMS = Object.freeze({
  portfolio: /\b(?:health factor|hf|liquidat\w*|collateral|borrow\w*|loan\w*|debt)\b/i,
  trade_flow: /\b(?:p&l|pnl|profit|loss|trade\w*|flow\w*|swap\w*|realized|realised)\b/i,
  source: /\b(?:news|report\w*|source\w*|publisher\w*|governance|proposal\w*|issuer|consensus|de-?peg\w*)\b/i,
});
const MAX_EDITOR_CHARS = 1200;

function renderClaim(claim) {
  const { kind, subject, value, proof } = claim;
  if (subject != null && !validId(subject)) return null;
  const unit = proof?.basis?.unit;
  switch (kind) {
    case 'health_factor': return `Account ${subject} has a health factor of ${value}.`;
    case 'net_pnl': return `Net P&L is ${value} ${unit}.`;
    case 'price': return `The recorded price for ${subject} is ${value} ${unit} per ${proof.basis.denominator}.`;
    case 'net_exposure': return `Net exposure, including liabilities, is ${value} ${unit}.`;
    case 'risk_severity': return `Risk severity for ${subject} is ${value} ${unit} for horizon ${proof.horizon}. Higher values indicate more risk.`;
    case 'protocol_safety_score': return `Protocol Safety Score for ${subject} is ${value} ${unit}. Higher values indicate greater safety.`;
    case 'governance': return `Governance proposal ${subject} is ${value}.`;
    case 'source_consensus': return `Independent observations agree on ${subject} at ${value} ${proof.stated_basis.unit}.`;
    default: return null;
  }
}

function checkHighlights(raw, verification, selected, highlights) {
  if (verification.blocked) return { accepted: false, reason: 'editor_overrides_critical_flag' };
  if (raw.trim() || !Array.isArray(highlights) || !highlights.length || highlights.length > 12) return { accepted: false, reason: 'editor_requires_highlights' };
  const supported = verification.results.filter((claim) => claim.class === 'supported' && (!selected || selected.includes(claim.task)));
  const ordered = highlights.map((ref) => supported.find((claim) => claim.task === ref?.task && claim.claim_id === ref?.claim_id));
  if (ordered.some((claim) => !claim) || new Set(ordered).size !== ordered.length) return { accepted: false, reason: 'editor_unapproved_claim' };
  const sentences = ordered.map(renderClaim);
  if (sentences.some((text) => !text)) return { accepted: false, reason: 'editor_unapproved_claim' };
  const text = [...sentences, ...verification.inserted].join('\n');
  return { accepted: true, text, text_digest: hashOf(text) };
}

/**
 * The editor may only restate supported numbers and must not mention a
 * withheld claim as if it held. It may not mention a scope whose specialist
 * produced no accepted output (selected = tasks with accepted output; omit to
 * skip the scope check). Returns the accepted narrative or a block.
 */
export function checkEditor(editorText, verification, { selected = null, highlights } = {}) {
  const raw = typeof editorText === 'string' ? editorText : '';
  if (verification.ledger_schema === RISK_LEDGER_SCHEMA) return checkHighlights(raw, verification, selected, highlights);
  if (raw.length > MAX_EDITOR_CHARS) return { accepted: false, reason: 'editor_too_long' };
  const text0 = normalizeText(raw);
  // A control or invisible format character can hide text from a reviewer.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/.test(raw)) return { accepted: false, reason: 'editor_hidden_characters' };
  if (LINK.some((re) => re.test(text0))) return { accepted: false, reason: 'editor_link_or_markup' };
  if (ACTION.test(text0)) return { accepted: false, reason: 'editor_action_language' };
  if (NUMBER_WORDS.test(text0)) return { accepted: false, reason: 'editor_number_in_words' };
  if (selected) {
    const outside = Object.entries(SCOPE_TERMS).filter(([task, re]) => !selected.includes(task) && re.test(text0)).map(([task]) => task);
    if (outside.length) return { accepted: false, reason: 'editor_outside_selected_scope', scopes: outside };
  }
  const supportedValues = new Set(verification.results.filter((x) => x.class === 'supported').map((x) => x.value));
  const numbers = text0.match(/-?\d+(?:\.\d+)?/g) || [];   // every number must be a supported value
  // Model text must never throw here: a token that is not a canonical decimal ("007") is simply unsupported.
  const eq = (a, b) => { try { return isDecimal(String(a)) && isDecimal(String(b)) && cmp(a, b) === 0; } catch { return false; } };
  const unsupportedNumbers = numbers.filter((n) => ![...supportedValues].some((v) => v !== null && eq(v, n)));
  const overrides = verification.critical.filter((x) => x.value !== null && numbers.some((n) => eq(n, x.value)));
  if (unsupportedNumbers.length || overrides.length) {
    return { accepted: false, reason: overrides.length ? 'editor_overrides_critical_flag' : 'editor_number_not_supported', numbers: unsupportedNumbers };
  }
  const text = [text0, ...verification.inserted].join('\n');
  return { accepted: true, text, text_digest: hashOf(text) };
}

/** When validation fails: the deterministic explanation, a nonbillable disposition and a review path. */
export function fallback(deterministicExplanation, verification, { run_id, scope, reason = 'validation_failed' }) {
  return {
    served: 'deterministic',
    text: deterministicExplanation,
    disposition: { run_id, billable: false, reason: verification.critical.map((c) => c.critical).join(',') || reason },
    review: { run_id, ...(scope && { book_id: scope.book_id, view_hash: scope.view_hash }),
      reproducible: verification.results.filter((x) => x.class !== 'supported').map((x) => ({ task: x.task, claim_id: x.claim_id, rule: x.rule, sources: x.sources })) },
  };
}

/** Drop private reasoning before anything is stored. */
export function stripReasoning(output) {
  const { reasoning, reasoning_content, thinking, ...rest } = output;
  return rest;
}
