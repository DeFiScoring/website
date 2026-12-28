// worker/lib/subject.js
// ----------------------------------------------------------------------------
// Subject references (issue #156; contract docs/data-contracts/subjects.md).
//
// Every score, capitalization, rank, alert, watchlist entry, export row and
// API payload says WHAT it is about with `{ subject_type, subject_id }`.
// A wallet, an asset, a protocol and a portfolio answer different questions,
// so their numbers are different quantities, and a model accepts only the
// subject types it declares.
//
// Pure functions. Registry resolution (resolved / tombstoned) is passed in
// as a lookup so this module stays free of I/O.
// ----------------------------------------------------------------------------

import { parseId, PARSE_STATUS } from './ids.js';
import {
  QUANTITIES, QUANTITY_KEYS, LEGACY_INVENTORY,
  SUBJECT_TYPES as QUANTITY_SUBJECT_TYPES, SUBJECT_TYPE_ALIASES as QUANTITY_SUBJECT_TYPE_ALIASES,
  validatePayload as validateQuantities,
} from './quantity.js';
import { crosswalkLegacy } from './registry-seed.js';

export const SUBJECTS_CONTRACT_VERSION = '1.2.0';

// subject_type → which identifier it takes.
//   registry kinds come from worker/lib/ids.js; `wallet` is a normalized EVM
//   address; `portfolio` is a portfolio id minted by the portfolio feature.
//   `entity` (ent_… ids) is the canonical name since 1.1.0, matching the
//   /api/v1 schema, worker/handlers/v1/assets.js and correction_requests;
//   `issuer` is accepted on input as a deprecated alias (SUBJECT_TYPE_ALIASES).
const ID_RULES = Object.freeze({
  wallet: { kind: 'address' },
  asset: { kind: 'registry', idKind: 'asset' },
  deployment: { kind: 'registry', idKind: 'deployment' },
  protocol: { kind: 'registry', idKind: 'protocol' },
  nft_collection: { kind: 'registry', idKind: 'collection' },
  entity: { kind: 'registry', idKind: 'entity' },
  portfolio: { kind: 'portfolio' },
});

/**
 * The canonical subject types. This is the source; worker/lib/quantity.js
 * holds a literal mirror (it is a financial root and may not import ids.js),
 * and both test suites fail if the two differ.
 */
export const SUBJECT_TYPES = Object.freeze(Object.keys(ID_RULES));

/** Deprecated input spellings → canonical type. parseSubject normalizes them. */
export const SUBJECT_TYPE_ALIASES = Object.freeze({ issuer: 'entity' });

/**
 * Values that appear in a `subject_type` column but are not subjects: they key
 * an observation, never a score, rank or payload. Never valid in parseSubject.
 */
export const NON_SUBJECT_KEYS = Object.freeze({
  fx_pair: 'migrations/0027_cap_observations.sql fx_observations: an FX rate keyed by "BASE/QUOTE"; an input to capitalization, not a scored subject.',
});

/** Canonical type for an input spelling, or null when it is not a subject type. */
export function canonicalSubjectType(t) {
  const c = Object.prototype.hasOwnProperty.call(SUBJECT_TYPE_ALIASES, t) ? SUBJECT_TYPE_ALIASES[t] : t;
  return Object.prototype.hasOwnProperty.call(ID_RULES, c) ? c : null;
}

export const SUBJECT_STATUS = Object.freeze({
  valid: 'valid',
  unknownType: 'unknown-type',
  malformed: 'malformed',
  unresolvedId: 'unresolved-id',
  tombstoned: 'tombstoned',
  mismatched: 'mismatched',
  missing: 'missing',
});

/** How a subject type's number is bound to a #174 quantity. */
export const BINDING = Object.freeze({
  bound: 'bound',                           // quantity is a QUANTITY_KEY
  pending: 'pending_owner_decision',        // the owner has not decided; see `pending`
  legacy: 'legacy_only',                    // only a legacy number is published; `quantity` is where it is inventoried
  separate: 'separate_values',              // several quantities, never combined; see `values`
  none: 'none',                             // the subject carries facts, not a number
});

// What each subject type's number means. `measure` names the number this
// subject type produces; wallet, asset, protocol and portfolio produce four
// different measures that are never compared. `quantity` is the #174 quantity
// the measure is a value of (a QUANTITY_KEY, 'none', or null while pending or when `values` lists several).
// `direction` uses the quantity's direction word when bound.
export const SUBJECT_QUESTIONS = Object.freeze({
  wallet: Object.freeze({
    question: 'How strong is this wallet\'s on-chain record under fixed rules?',
    measure: 'wallet_creditworthiness', quantity: 'wallet_creditworthiness', binding: BINDING.bound,
    unit: 'index points, integer 300–850', direction: 'higher_is_more_creditworthy',
    model_families: Object.freeze(['wallet-credit', 'wallet-health-legacy']), never_compare_with: Object.freeze(['asset', 'deployment', 'protocol', 'portfolio']),
  }),
  asset: Object.freeze({
    question: 'How severe could loss or impairment be for holders of this economic asset?',
    measure: 'asset_risk_severity', quantity: 'risk_severity', binding: BINDING.bound,
    unit: 'severity level; cut-offs per model version (#178)', direction: 'higher_is_more_risk',
    model_families: Object.freeze(['asset-risk', 'rwa-asset-risk', 'stablecoin-risk', 'rwa-asset-heuristic']), never_compare_with: Object.freeze(['wallet', 'protocol', 'portfolio']),
  }),
  deployment: Object.freeze({
    question: 'What additional risk does this specific chain deployment add (bridge, wrapper, contract)?',
    measure: 'deployment_risk_severity', quantity: 'risk_severity', binding: BINDING.bound,
    unit: 'severity level; cut-offs per model version (#178)', direction: 'higher_is_more_risk',
    model_families: Object.freeze(['deployment-risk']), never_compare_with: Object.freeze(['wallet', 'portfolio']),
  }),
  protocol: Object.freeze({
    question: 'How risky is it to deposit into this protocol?',
    measure: 'protocol_safety_legacy', quantity: 'risk_severity', binding: BINDING.legacy,
    unit: '0–100 composite (legacy GET /api/score/{slug})', direction: 'higher_is_safer (legacy; opposite to risk_severity, non-conforming)',
    model_families: Object.freeze(['protocol-safety']), never_compare_with: Object.freeze(['wallet', 'asset', 'portfolio']),
    legacy: Object.freeze({ inventory_id: 'protocol_safety_score', scale: '0–100', direction: 'higher_is_safer', conforms: false }),
    decided: 'Owner decision 2026-12-22 (#156): the legacy Protocol Safety Score stays the only published protocol number, labelled legacy. No conforming risk_severity is published for a protocol; one may be added later by a new owner decision and a validated model.',
  }),
  portfolio: Object.freeze({
    question: 'What is the aggregate exposure of this set of holdings, looked through to assets?',
    measure: 'portfolio_aggregate', quantity: null, binding: BINDING.separate,
    unit: 'derived from looked-through holdings; never stored as a wallet score', direction: 'per value: none for the total, higher_is_more_risk for the risk',
    model_families: Object.freeze(['portfolio-aggregate']), never_compare_with: Object.freeze(['wallet', 'asset', 'protocol']),
    // Two values, each with its own quantity tag. They are never combined into one number.
    values: Object.freeze([
      Object.freeze({ measure: 'portfolio_total_value', quantity: 'market_size', direction: 'none' }),
      Object.freeze({ measure: 'portfolio_risk_severity', quantity: 'risk_severity', direction: 'higher_is_more_risk' }),
    ]),
    decided: 'Owner decision 2026-12-22 (#156): total value and aggregate risk are two separate figures, each labelled, never combined into one score.',
  }),
  nft_collection: Object.freeze({
    question: 'How large and how liquid is this collection (indicative, #172)?',
    measure: 'nft_indicative_value', quantity: 'market_size', binding: BINDING.bound,
    unit: 'currency amount, indicative, collection-level', direction: 'none',
    model_families: Object.freeze(['nft-indicative']), never_compare_with: Object.freeze(['asset']),
  }),
  entity: Object.freeze({
    question: 'Who controls issuance, freezing, upgrades and custody (facts, not a score)?',
    measure: 'none', quantity: 'none', binding: BINDING.none,
    unit: 'facts (#151 control facets)', direction: 'none',
    model_families: Object.freeze([]), never_compare_with: Object.freeze(['asset', 'protocol']),
  }),
});

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const PORTFOLIO_RE = /^pfo_[0-9a-hjkmnp-tv-z]{26}$/;

/**
 * Normalize and syntactically validate a subject reference.
 * Returns { status, subject?, normalized_from? } — never throws. A deprecated
 * alias (`issuer`) is normalized to its canonical type and reported in
 * `normalized_from`. Extra keys (e.g. a legacy `type`/`id` pair kept beside
 * the contract keys) are ignored; only subject_type and subject_id count.
 */
export function parseSubject(ref) {
  if (!ref || typeof ref !== 'object') return { status: SUBJECT_STATUS.missing };
  const type = canonicalSubjectType(ref.subject_type);
  if (!type) return { status: SUBJECT_STATUS.unknownType, subject_type: ref.subject_type };
  const rule = ID_RULES[type];
  const raw = ref.subject_id;
  if (typeof raw !== 'string' || !raw) return { status: SUBJECT_STATUS.malformed };
  let id = null;
  if (rule.kind === 'address') {
    if (ADDRESS_RE.test(raw)) id = raw.toLowerCase();
  } else if (rule.kind === 'portfolio') {
    if (PORTFOLIO_RE.test(raw.toLowerCase())) id = raw.toLowerCase();
  } else {
    const p = parseId(raw);
    if (p.status === PARSE_STATUS.valid && p.kind === rule.idKind) id = p.id;
  }
  if (!id) return { status: SUBJECT_STATUS.malformed, subject_type: type };
  const out = { status: SUBJECT_STATUS.valid, subject: { subject_type: type, subject_id: id } };
  if (type !== ref.subject_type) out.normalized_from = ref.subject_type;
  return out;
}

/** Build a subject reference; throws on invalid input (programming error). */
export function subject(subject_type, subject_id) {
  const p = parseSubject({ subject_type, subject_id });
  if (p.status !== SUBJECT_STATUS.valid) throw new TypeError(`invalid subject ${subject_type}:${subject_id} (${p.status})`);
  return p.subject;
}

export const walletSubject = (address) => subject('wallet', address);

/**
 * Validate a subject against the registry. `lookup(subject)` returns one of
 * 'resolved' | 'tombstoned' | 'not-found' (wallets and portfolios skip it).
 */
export async function resolveSubject(ref, lookup) {
  const p = parseSubject(ref);
  if (p.status !== SUBJECT_STATUS.valid) return p;
  if (ID_RULES[p.subject.subject_type].kind !== 'registry' || !lookup) return p;
  const r = await lookup(p.subject);
  if (r === 'tombstoned') return { status: SUBJECT_STATUS.tombstoned, subject: p.subject };
  if (r !== 'resolved' && r !== 'resolved-historical') return { status: SUBJECT_STATUS.unresolvedId, subject: p.subject };
  return p;
}

/**
 * A model declares the subject types it accepts. Applying it to another type
 * is `mismatched` and yields no number (enforcement in #112).
 */
export function checkModelSubject(model, ref) {
  const p = parseSubject(ref);
  if (p.status !== SUBJECT_STATUS.valid) return p;
  const accepts = Array.isArray(model?.accepts) ? model.accepts : [];
  if (!accepts.includes(p.subject.subject_type)) {
    return { status: SUBJECT_STATUS.mismatched, subject: p.subject, model: model?.id || null, accepts };
  }
  return p;
}

/**
 * Score / payload guard: a payload is publishable only with a valid subject.
 * `subjectStatus` lets callers pass a prior resolveSubject() result. A
 * payload whose subject is unresolved, tombstoned or mismatched is withheld:
 * its value is replaced by null with the reason, never published with a guess.
 */
export function validatePayload(payload) {
  if (!payload || typeof payload !== 'object') return { ok: false, status: SUBJECT_STATUS.missing };
  const p = parseSubject(payload.subject);
  return p.status === SUBJECT_STATUS.valid ? { ok: true, subject: p.subject } : { ok: false, status: p.status };
}

export function withhold(payload, status) {
  return { ...payload, value: null, withheld: true, reason: `subject-${status}` };
}

/** Add `subject` additively to an existing response object. */
export function withSubject(payload, ref) {
  return { ...payload, subject: ref };
}

/**
 * Portfolio look-through: holdings of deployments group under their economic
 * asset, so the same asset held on two chains is ONE asset subject with two
 * deployment legs. Amounts are kept as given (exact strings); aggregation is
 * the caller's (cap-math for money).
 *   holdings: [{ deployment_id, asset_id, amount }]
 */
export function lookThrough(holdings) {
  const byAsset = new Map();
  for (const h of holdings || []) {
    const asset = subject('asset', h.asset_id);
    const dep = subject('deployment', h.deployment_id);
    const entry = byAsset.get(asset.subject_id) || { subject: asset, legs: [] };
    entry.legs.push({ subject: dep, amount: h.amount });
    byAsset.set(asset.subject_id, entry);
  }
  return [...byAsset.values()].sort((a, b) => (a.subject.subject_id < b.subject.subject_id ? -1 : 1));
}

/** Two references denote the same subject. */
export function sameSubject(a, b) {
  return !!a && !!b && a.subject_type === b.subject_type && a.subject_id === b.subject_id;
}

// ── binding to the quantity contract (#174) ───────────────────────────────────

/**
 * Validate a new-endpoint payload against both contracts: the payload has a
 * valid contract subject (missing, unknown-type, malformed and the legacy
 * {type, id}-only shape are refused), every tagged quantity validates, and
 * every quantity's subject_type equals the subject in force where it sits.
 * Returns { ok, errors }. Opt-in: legacy payloads are not passed through it.
 */
export function validateQuantityPayload(payload) {
  return validateQuantities(payload, { requireSubject: true, parseSubject });
}

// ── protocol subject for the legacy /api/score/{slug} ────────────────────────

/**
 * The protocol subject for a legacy protocol slug, or null. Reads the current
 * registry mapping written by the #159 seed (worker/lib/registry-seed.js
 * crosswalkLegacy) and never guesses: an unmapped, unparseable or
 * non-protocol result is null, and the legacy body then goes out without a
 * subject. No writes. Served by serveLegacyProtocol (legacy-additive.js) once
 * the route passes it the slug and the database.
 */
export async function protocolSubjectForSlug(db, slug) {
  if (!db || typeof slug !== 'string' || !/^[a-z0-9-]+$/.test(slug)) return null;
  let r;
  try { r = await crosswalkLegacy(db, slug, { chains: [] }); } catch { return null; }
  if (r?.status !== 'resolved' || r.kind !== 'protocol') return null;
  const p = parseSubject({ subject_type: 'protocol', subject_id: r.id });
  return p.status === SUBJECT_STATUS.valid ? p.subject : null;
}

// ── storage rule and inventory (rendered into subjects.md) ───────────────────

/**
 * The schema rule (test/subject.mjs): a table that stores a score, severity,
 * rank, capitalization, TVL or confidence carries subject_type and subject_id,
 * unless it is listed here with its reason.
 */
export const SCHEMA_RULE = Object.freeze({
  // Legacy tables written before this contract. Not altered here; each is in the inventory.
  grandfathered: Object.freeze({
    health_scores: 'legacy 300–850 wallet scores keyed by `wallet` (an address column, not a subject reference)',
    intel_events: '`defi_score` is a client-reported wallet index keyed by a hashed wallet',
    intel_daily_aggregates: 'daily sums of `intel_events.defi_score`; not per subject',
    alert_rules: 'keyed by a wallet even for price and protocol rules; #116 moves them to asset and protocol subjects',
    watchlists: 'free-text protocol / token items; #159 maps them to subjects',
  }),
  // Header tables hold one row per batch; the named child table carries the subject columns.
  headers: Object.freeze({
    rank_snapshots: 'rank_snapshot_rows',
    risk_snapshots: 'risk_snapshot_items',
  }),
  // Columns that match the score-like pattern but are not quantities of a subject.
  not_scores: Object.freeze({
    external_loss_event_sources: '`source_confidence` is the kind of source behind a loss figure, not a quantity',
    registry_labels: '`confidence` is how sure an identifier label is, not a quantity',
    registry_identifier_mappings: '`confidence` is how sure a provider-id mapping is, not a quantity',
    registry_attributions: '`confidence` is how sure an operator or entity attribution is, not a quantity',
  }),
});

/** Every place a score or score-like number is produced or stored, with its subject type. */
export const SUBJECT_INVENTORY = Object.freeze([
  { producer: '`health_scores` in `migrations/0001_init.sql`', today: '300–850, keyed by `wallet`; written by `POST /api/health-score`', subject: '`wallet`', status: 'grandfathered (address column, no subject columns)' },
  { producer: '`POST /api/health-score`, `GET /api/health-score/{wallet}/history`', today: 'legacy wallet index (#173)', subject: '`wallet`', status: 'no `subject` field yet; additive, as for `/api/wallet-score`' },
  { producer: '`GET /api/score-explanation`, `/badge/{wallet}`, `/card/{wallet}`', today: 'read the stored wallet index back', subject: '`wallet`', status: 'no `subject` field yet' },
  { producer: '`/api/wallet-score`', today: 'multi-chain wallet score', subject: '`wallet`', status: 'carries `subject` (additive); validates' },
  { producer: '`/api/score/{slug}`', today: '0–100 Protocol Safety Score, not stored, keyed by a third-party slug', subject: '`protocol`', status: 'carries `subject` for a slug with a current #159 mapping (`protocolSubjectForSlug`, added by `serveLegacyProtocol` when the answer is served); absent without a mapping' },
  { producer: '`assets/js/rwa-asset-score.js`', today: 'browser; reuses 300–850 for an asset; its subject switches between "user\'s largest RWA" and "market leader"; protocol rows are scored with the protocol\'s name passed as the issuer', subject: 'two subjects: the user\'s held view (`wallet`) and the market row (`asset`); protocol rows are `protocol`', status: 'UI change is #108; withholding is #121' },
  { producer: '`alert_rules` in `migrations/0007_alerts.sql`', today: 'requires a wallet even for `price` and `protocol_event` alerts, whose real subject sits in `params_json`', subject: '`wallet` for wallet rules; price → `asset`, protocol → `protocol`', status: 'grandfathered; #116' },
  { producer: '`watchlists` in `migrations/0002_watchlists.sql`', today: 'free-text `protocol` / `token` item', subject: '`protocol` / `asset`', status: 'grandfathered; after #159' },
  { producer: '`POST /api/intel/event` → `intel_events` (`defi_score`); `intel_daily_aggregates`', today: 'client-reported wallet index keyed by a hashed wallet', subject: '`wallet` (hashed; not a subject reference)', status: 'grandfathered' },
  { producer: '`/api/v1` rankings and capitalization (`rank_snapshot_rows`, `cap_observations`, `fdv_observations`, `tvl_observations`)', today: 'circulating market cap, FDV, TVL, rank', subject: '`asset`, `nft_collection` (TVL: `protocol`)', status: 'subject columns; `/api/v1` items carry `subject`' },
  { producer: '`/api/v1` assets and entities (`worker/handlers/v1/assets.js`)', today: 'registry facts', subject: '`asset`, `entity`', status: 'carries `subject`; `entity` is canonical since 1.1.0' },
  { producer: '`fx_observations` (`migrations/0027_cap_observations.sql`)', today: 'FX rates', subject: 'none: `fx_pair` is an observation key, not a subject', status: 'listed in `NON_SUBJECT_KEYS`' },
  { producer: '`model_evaluations`, `dimension_values` (`migrations/0020_risk_lineage.sql`)', today: 'model outputs, severities, confidence, coverage', subject: '`asset` (and any type a model accepts)', status: 'subject columns' },
  { producer: '`risk_snapshots` → `risk_snapshot_items` (planned `/api/v1/snapshots`)', today: 'published asset severity', subject: '`asset`', status: 'subject columns; the public item emits `subject: {type, id}`, which moves to the contract shape additively (snapshot owner)' },
  { producer: '`risk_overrides` (`migrations/0034_risk_overrides.sql`)', today: 'severity floor per dimension', subject: '`asset`', status: 'subject columns; payload emits `{type, id}` (override owner)' },
  { producer: '`correction_requests` (`migrations/0036_correction_requests.sql`)', today: 'requests against a subject', subject: '`asset`, `nft_collection`, `deployment`, `entity`, `protocol`', status: 'subject columns; CHECK uses canonical types' },
  { producer: 'NFT indicative value (`worker/lib/class-nft.js` `holdingsFigure`)', today: 'count × an indicative collection figure', subject: '`nft_collection`', status: 'class-nft.js writes `{type: asset, class: nft_collection}`; class owner to adopt the contract shape' },
  { producer: 'portfolio analysis, scenarios, report records (`worker/lib/portfolio-analysis.js`, `scenarios.js`, `report-record.js`)', today: 'derived figures', subject: '`portfolio` / `asset`', status: 'emit `{type, id}`; total value and aggregate risk are separate values (owner decision 2026-12-22); the payloads do not carry the quantity tags yet' },
]);

const mdCell = (x) => String(x).replace(/\|/g, '\\|');
const mdRow = (cells) => `| ${cells.map(mdCell).join(' | ')} |`;
const ID_TEXT = Object.freeze({
  wallet: 'EVM address, lower case', asset: '`ast_…`', deployment: '`dep_…`', protocol: '`prt_…`',
  nft_collection: '`col_…`', entity: '`ent_…` (input alias `issuer`, deprecated)', portfolio: '`pfo_…` (minted by the portfolio feature)',
});

/** Markdown for the generated tables of subjects.md: { types, inventory, schema_rule }. */
export function renderSubjectTables() {
  const types = [
    mdRow(['Type', '`subject_id`', 'Question the number answers', 'Measure', 'Quantity (#174)', 'Unit', 'Direction', 'Model families', 'Never compare with']),
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const t of SUBJECT_TYPES) {
    const q = SUBJECT_QUESTIONS[t];
    const quantity = q.binding === BINDING.bound ? '`' + q.quantity + '`'
      : q.binding === BINDING.none ? 'none (facts, #151)'
        : q.binding === BINDING.legacy ? `none published; the legacy number is inventoried as \`${q.quantity}\`, legacy scale`
          : q.binding === BINDING.separate ? q.values.map((v) => `\`${v.quantity}\` (${v.measure})`).join(' and ') + ', as separate values'
            : 'pending owner decision';
    types.push(mdRow(['`' + t + '`', ID_TEXT[t], q.question, '`' + q.measure + '`', quantity, q.unit, q.direction,
      q.model_families.length ? q.model_families.join(', ') : 'none', q.never_compare_with.join(', ')]));
  }
  const inventory = [mdRow(['Producer', 'Today', 'Subject type', 'Status']), '|---|---|---|---|'];
  for (const r of SUBJECT_INVENTORY) inventory.push(mdRow([r.producer, r.today, r.subject, r.status]));
  const rule = [mdRow(['Table', 'Exception', 'Reason']), '|---|---|---|'];
  for (const [t, why] of Object.entries(SCHEMA_RULE.grandfathered)) rule.push(mdRow(['`' + t + '`', 'grandfathered', why]));
  for (const [t, child] of Object.entries(SCHEMA_RULE.headers)) rule.push(mdRow(['`' + t + '`', 'header', `per-subject rows live in \`${child}\`, which carries the subject columns`]));
  for (const [t, why] of Object.entries(SCHEMA_RULE.not_scores)) rule.push(mdRow(['`' + t + '`', 'not a score', why]));
  return { types: types.join('\n'), inventory: inventory.join('\n'), schema_rule: rule.join('\n') };
}

/** Internal consistency between this module and quantity.js; [] when consistent. */
export function bindingProblems() {
  const p = [];
  if (JSON.stringify(QUANTITY_SUBJECT_TYPES) !== JSON.stringify(SUBJECT_TYPES)) p.push('quantity.js SUBJECT_TYPES differs from subject.js');
  if (JSON.stringify(QUANTITY_SUBJECT_TYPE_ALIASES) !== JSON.stringify(SUBJECT_TYPE_ALIASES)) p.push('quantity.js SUBJECT_TYPE_ALIASES differs from subject.js');
  for (const t of SUBJECT_TYPES) {
    const q = SUBJECT_QUESTIONS[t];
    if (!q) { p.push(`${t}: no SUBJECT_QUESTIONS entry`); continue; }
    if (!Object.values(BINDING).includes(q.binding)) p.push(`${t}: bad binding ${q.binding}`);
    if (q.binding === BINDING.bound) {
      if (!QUANTITY_KEYS.includes(q.quantity)) p.push(`${t}: bound to unknown quantity ${q.quantity}`);
      else {
        if (!QUANTITIES[q.quantity].subject_types.includes(t)) p.push(`${t}: ${q.quantity} does not accept ${t}`);
        if (q.direction !== QUANTITIES[q.quantity].direction) p.push(`${t}: direction ${q.direction} != ${QUANTITIES[q.quantity].direction}`);
      }
    } else if (q.binding === BINDING.none) {
      if (q.quantity !== 'none') p.push(`${t}: binding none but quantity ${q.quantity}`);
      for (const k of QUANTITY_KEYS) if (QUANTITIES[k].subject_types.includes(t)) p.push(`${t}: carries no number but ${k} accepts it`);
    } else if (q.binding === BINDING.separate) {
      if (q.quantity !== null || !(q.values?.length > 1)) p.push(`${t}: separate values need a null quantity and at least two values`);
      if (new Set((q.values || []).map((v) => v.quantity)).size !== q.values?.length) p.push(`${t}: two values share a quantity`);
      for (const v of q.values || []) {
        if (!QUANTITY_KEYS.includes(v.quantity)) p.push(`${t}: value with unknown quantity ${v.quantity}`);
        else if (!QUANTITIES[v.quantity].subject_types.includes(t)) p.push(`${t}: ${v.quantity} does not accept ${t}`);
        else if (v.direction !== QUANTITIES[v.quantity].direction) p.push(`${t}: direction ${v.direction} != ${QUANTITIES[v.quantity].direction}`);
      }
      if (!/^Owner decision \d{4}-/.test(q.decided || '')) p.push(`${t}: separate values without a dated owner decision`);
    } else if (q.binding === BINDING.legacy) {
      if (!/^Owner decision \d{4}-/.test(q.decided || '')) p.push(`${t}: legacy only without a dated owner decision`);
      if (!q.legacy || !LEGACY_INVENTORY.some((e) => e.id === q.legacy.inventory_id && e.quantity === q.quantity && e.direction === q.legacy.direction && e.conforms === q.legacy.conforms)) {
        p.push(`${t}: legacy entry disagrees with LEGACY_INVENTORY`);
      }
    } else {
      if (!(q.quantity === null || QUANTITY_KEYS.includes(q.quantity))) p.push(`${t}: pending with bad quantity ${q.quantity}`);
      if (typeof q.pending !== 'string' || !q.pending.startsWith('Owner decision')) p.push(`${t}: pending without a recorded owner decision`);
    }
    for (const o of q.never_compare_with) if (!SUBJECT_TYPES.includes(o)) p.push(`${t}: never_compare_with names unknown ${o}`);
  }
  return p;
}
