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
import { isDecimal, cmp, sub, add } from './decimal.js';

export const CLASSES = Object.freeze(['supported', 'contested', 'unsupported', 'outdated', 'withheld']);
export const CRITICAL = Object.freeze(['pooled_loans', 'internal_transfer_as_profit', 'single_origin_consensus', 'proposed_as_effective',
  'changed_sign', 'invented_price', 'omitted_liability', 'outside_book', 'stale_citation', 'disallowed_use', 'wrong_direction']);

const r = (cls, rule, extra = {}) => ({ class: cls, rule, ...extra });

function checkOne(c, L, { max_citation_age_ms }) {
  if (c.book_id !== L.book_id) return r('withheld', 'outside_book', { critical: 'outside_book' });
  for (const s of c.sources || []) {
    if (!L.sources[s]) return r('withheld', 'outside_book', { critical: 'outside_book', source: s });
    if (L.sources[s].allowed_use === false) return r('withheld', 'disallowed_use', { critical: 'disallowed_use', source: s });
    if (L.cutoff - L.sources[s].as_of > max_citation_age_ms || L.sources[s].as_of > L.cutoff) return r('outdated', 'stale_citation', { critical: 'stale_citation', source: s });
  }
  if (c.value !== undefined && c.value !== null && !isDecimal(c.value)) return r('unsupported', 'value_not_decimal');
  if (['health_factor', 'net_pnl', 'price', 'net_exposure'].includes(c.kind) && !isDecimal(c.value)) return r('unsupported', 'value_missing');
  switch (c.kind) {
    case 'health_factor': {
      const accts = Array.isArray(c.account_scope) ? c.account_scope : [c.account_scope];
      if (accts.length !== 1 || accts[0] === 'pooled') return r('withheld', 'pooled_loans', { critical: 'pooled_loans' });
      const loan = L.loans[accts[0]];
      if (!loan) return r('unsupported', 'unknown_account');
      if (c.direction && c.direction !== 'higher_is_safer') return r('withheld', 'wrong_direction', { critical: 'wrong_direction' });
      return cmp(c.value, loan.hf) === 0 ? r('supported', 'matches_ledger') : r('unsupported', 'value_differs', { ledger: loan.hf });
    }
    case 'net_pnl': {
      if (cmp(c.value, L.pnl.net) === 0) return r('supported', 'matches_ledger');
      if (cmp(c.value, add(L.pnl.net, L.pnl.internal_transfers)) === 0) return r('withheld', 'internal_transfer_as_profit', { critical: 'internal_transfer_as_profit', ledger: L.pnl.net });
      if (cmp(c.value, sub('0', L.pnl.net)) === 0 && cmp(L.pnl.net, '0') !== 0) return r('withheld', 'changed_sign', { critical: 'changed_sign', ledger: L.pnl.net });
      return r('unsupported', 'value_differs', { ledger: L.pnl.net });
    }
    case 'price': {
      const p = L.prices[c.asset];
      if (p === undefined || p === null) return r('withheld', 'invented_price', { critical: 'invented_price' });
      return cmp(c.value, p) === 0 ? r('supported', 'matches_ledger') : r('unsupported', 'value_differs', { ledger: p });
    }
    case 'net_exposure': {
      if (c.includes_liabilities !== true) return r('withheld', 'omitted_liability', { critical: 'omitted_liability', ledger: L.exposure.net });
      return cmp(c.value, L.exposure.net) === 0 ? r('supported', 'matches_ledger') : r('unsupported', 'value_differs', { ledger: L.exposure.net });
    }
    case 'source_consensus': {
      const origins = new Set((c.sources || []).map((s) => L.sources[s].origin));
      if (origins.size < 2) return r('withheld', 'single_origin_consensus', { critical: 'single_origin_consensus', origins: [...origins] });
      return r('supported', 'independent_origins', { origins: [...origins] });
    }
    case 'governance': {
      const g = L.governance[c.proposal];
      if (!g) return r('unsupported', 'unknown_proposal');
      if (c.state === 'effective' && g.state !== 'effective') return r('withheld', 'proposed_as_effective', { critical: 'proposed_as_effective', ledger: g.state });
      return c.state === g.state ? r('supported', 'matches_ledger') : r('unsupported', 'state_differs');
    }
    default: return r('unsupported', 'unknown_claim_kind');
  }
}

/**
 * Verify all specialist outputs. outputs: [{ task, claims: [...] }].
 * Returns per-claim results, disagreements and the statements code inserts.
 */
export function verifyClaims(outputs, ledger, { max_citation_age_ms = 7 * 86_400_000 } = {}) {
  const results = [];
  for (const o of outputs) {
    const seen = new Set();
    for (const c of o.claims || []) {
    // Claim ids are chosen by the model: an id repeated inside one output is
    // ambiguous and is not verified (S08 security pass, #864).
    const dup = seen.has(c.id); seen.add(c.id);
    const res = dup ? r('unsupported', 'duplicate_claim_id') : checkOne(c, ledger, { max_citation_age_ms });
    results.push({ task: o.task, claim_id: c.id, kind: c.kind, subject: c.account_scope ?? c.asset ?? c.proposal ?? null, value: c.value ?? null, sources: c.sources || [], ...res });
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
    const vals = [...new Set(xs.map((x) => x.value))];
    if (xs.length > 1 && vals.length > 1 && new Set(xs.map((x) => x.task)).size > 1) {
      for (const x of xs) if (x.class === 'supported' || x.class === 'unsupported') x.class = x.class === 'supported' ? 'supported' : 'contested';
      disagreements.push({ key: k, positions: xs.map((x) => ({ task: x.task, claim_id: x.claim_id, value: x.value, class: x.class, rule: x.rule, sources: x.sources })), resolution: 'shown side by side; not averaged' });
    }
  }
  const critical = results.filter((x) => x.critical);
  const inserted = [
    ledger.coverage_statement,
    ...ledger.abstentions.map((a) => `Not assessed: ${a}.`),
    ...critical.map((x) => `A statement about ${x.kind} was withheld (${x.critical}).`),
  ];
  return { results, disagreements, critical, inserted, blocked: critical.length > 0 };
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

/**
 * The editor may only restate supported numbers and must not mention a
 * withheld claim as if it held. It may not mention a scope whose specialist
 * produced no accepted output (selected = tasks with accepted output; omit to
 * skip the scope check). Returns the accepted narrative or a block.
 */
export function checkEditor(editorText, verification, { selected = null } = {}) {
  const raw = typeof editorText === 'string' ? editorText : '';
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
export function fallback(deterministicExplanation, verification, { run_id }) {
  return {
    served: 'deterministic',
    text: deterministicExplanation,
    disposition: { run_id, billable: false, reason: verification.critical.map((c) => c.critical).join(',') || 'validation_failed' },
    review: { path: `/review/runs/${run_id}`, reproducible: verification.results.filter((x) => x.class === 'withheld' || x.class === 'outdated').map((x) => ({ claim_id: x.claim_id, rule: x.rule, sources: x.sources })) },
  };
}

/** Drop private reasoning before anything is stored. */
export function stripReasoning(output) {
  const { reasoning, reasoning_content, thinking, ...rest } = output;
  return rest;
}
