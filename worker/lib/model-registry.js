/* Model registry (#176).
 *
 * Library over migrations/0019_model_registry.sql. The schema enforces the
 * invariants (one active version per family and class, immutable parameters,
 * append-only transitions, allowed lifecycle edges); this module computes the
 * canonical parameter hash, registers versions, writes transitions, resolves a
 * version for evaluation, and renders the public read model.
 *
 * It exposes no path that updates or deletes a transition, and none that
 * edits a registered parameter document.
 *
 * Today's models are registered as historical entries (LEGACY_MODELS) so
 * existing outputs are attributable. The in-code constants in score.js stay
 * authoritative for the wallet score until parity is proven. The registered
 * wallet document is a literal here, not built from score.js, so the parity
 * test compares two independent copies (registry literal vs score.js exports
 * vs a frozen literal in the test): a change on any side fails it.
 *
 * Actors are role names (ROLE_PATTERN), never people. Reasons are public and
 * must not carry contact details or links.
 */

import { authorOf, authorStatement } from './model-people.js';
import { onboardingProblems } from './asset-bands.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { containsCredential } from './evidence.js';
import { QUANTITIES, SUBJECT_TYPES, isHorizon } from './quantity.js';
import { bandTableProblems, aggregationProblems, ABSTENTION_CONTRACT } from './asset-bands.js';
import { governanceCutover, cutoverRecord } from './model-monitoring.js';

export const LIFECYCLE = Object.freeze(['draft', 'shadow', 'canary', 'active', 'retired', 'rolled_back']);
export const ALLOWED_EDGES = Object.freeze([
  'draft>shadow', 'draft>retired',
  'shadow>canary', 'shadow>draft', 'shadow>retired',
  'canary>active', 'canary>rolled_back', 'canary>retired',
  'active>retired', 'active>rolled_back',
]);

export class RegistryError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

// ── identifiers, roles and reasons ─────────────────────────────────────────

/** Gated families: semantic versions (pre-release suffix allowed). */
export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** Legacy (outside_gate) families keep their existing labels: CalVer `2026.11`, `legacy`, `legacy-2026`, `browser-2026`. */
export const LEGACY_VERSION = /^[a-z0-9][a-z0-9.-]{0,31}$/;
/** A role name: lowercase slug. Personal names, emails and spaces are refused. Vocabulary: #117 (S12). */
export const ROLE_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;
const CONTACT_IN_TEXT = [/[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/, /\bhttps?:\/\//i];

const INTERNAL_HOST = /\blocalhost\b|\b(?:[a-z0-9-]+\.)+(?:internal|local|corp|lan|intranet)\b|\b(?:\d{1,3}\.){3}\d{1,3}\b/i;

export function assertRole(role, field = 'actor_role') {
  if (typeof role !== 'string' || !ROLE_PATTERN.test(role)) throw new RegistryError('bad_role', `${field} must be a role name (${ROLE_PATTERN}), never a person`);
  return role;
}
export function assertPublicReason(reason) {
  if (typeof reason !== 'string' || !reason.trim()) throw new RegistryError('actor_and_reason_required');
  if (CONTACT_IN_TEXT.some((re) => re.test(reason))) throw new RegistryError('reason_contains_contact', 'transition reasons are public: no emails or links');
  // These texts are served unauthenticated. A person's name cannot be recognised here; the reviewer checks for that.
  if (containsCredential(reason)) throw new RegistryError('reason_contains_credential');
  if (INTERNAL_HOST.test(reason)) throw new RegistryError('reason_contains_internal_host');
  return reason;
}

// ── canonical JSON and hash ────────────────────────────────────────────────

/** Deterministic JSON: sorted keys, no whitespace; rejects values JSON cannot round-trip. */
export function canonicalJson(value) {
  const enc = (v) => {
    if (v === null) return 'null';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new RegistryError('non_finite_number');
      return JSON.stringify(v);
    }
    if (typeof v === 'string') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(enc).join(',') + ']';
    if (typeof v === 'object') {
      return '{' + Object.keys(v).sort().map((k) => {
        if (v[k] === undefined) throw new RegistryError('undefined_value', k);
        return JSON.stringify(k) + ':' + enc(v[k]);
      }).join(',') + '}';
    }
    throw new RegistryError('unsupported_type', typeof v);
  };
  return enc(value);
}

export function paramsHash(doc) {
  return bytesToHex(sha256(utf8ToBytes(canonicalJson(doc))));
}

// ── parameter document checks ──────────────────────────────────────────────

/**
 * Problems with a parameter document for a given quantity (empty = ok).
 * Gated class models producing risk_severity must carry everything #178 needs;
 * legacy documents only need to state what they are.
 */
export function parameterProblems(doc, { quantity, outside_gate }) {
  const p = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return ['params_not_object'];
  if (doc.quantity !== quantity) p.push('params_quantity_mismatch');
  if (!QUANTITIES[quantity]) p.push('unknown_quantity');
  if (outside_gate) return p;
  if (quantity === 'risk_severity') {
    if (!isHorizon(doc.horizon)) p.push('horizon_missing');
    if (doc.direction !== 'higher_is_more_risk') p.push('direction_missing');
    const t = { scale: doc.severity_scale, bands: doc.bands };
    for (const x of bandTableProblems(t)) p.push('bands:' + x);
    if (!Array.isArray(doc.dimensions?.required) || !doc.dimensions.required.length) p.push('required_dimensions_missing');
    if (!doc.aggregation || !['worst_of', 'weighted_mean'].includes(doc.aggregation.method)) p.push('aggregation_missing');
    const onb = doc.onboarding;
    for (const k of ['min_required_assessed', 'min_coverage', 'min_sources', 'max_input_age_days', 'min_history_days', 'effective_from']) {
      if (!onb || !(k in onb)) p.push('onboarding_key_missing:' + k); // null is allowed (= not set); absent is not
    }
    p.push(...onboardingProblems(onb));
    if (typeof doc.hysteresis !== 'number' || doc.hysteresis < 0) p.push('hysteresis_missing');
    // #525/#186: weighted_mean must declare its non-compensating dimensions; standalone ⊆ declared.
    // Registration only: stored documents are never re-validated.
    p.push(...aggregationProblems(doc));
  }
  return p;
}

// ── today's models ──────────────────────────────────────────────────────────

export const LEGACY_MODELS = Object.freeze([
  {
    family: { family_id: 'wallet-credit', quantity: 'wallet_creditworthiness', outside_gate: 1,
      description: 'Five-pillar 300–850 wallet index served by GET /api/wallet-score.' },
    card_ref: 'docs/models/cards/legacy/wallet-credit.md',
    version: '2026.11',
    class_label: '_wallet',
    subject_types: ['wallet'],
    target_state: 'active',
    params: {
      quantity: 'wallet_creditworthiness',
      scale: { min: 300, max: 850 },
      direction: 'higher_is_more_creditworthy',
      horizon: 'point_in_time',
      // Literal copy of score.js PILLAR_WEIGHTS and BANDS floors at 2026.11 (parity: test/model-registry.mjs).
      pillar_weights: { loan_reliability: 0.35, portfolio_health: 0.25, liquidity_provision: 0.15, governance: 0.10, account_age: 0.15 },
      bands: [{ key: 'excellent', floor: 720 }, { key: 'good', floor: 660 }, { key: 'fair', floor: 580 }, { key: 'poor', floor: 300 }],
      abstention_reasons: ['no_onchain_history', 'data_unavailable'],
      source: 'worker/lib/score.js',
    },
  },
  {
    family: { family_id: 'wallet-health-legacy', quantity: 'wallet_creditworthiness', outside_gate: 1,
      description: 'Legacy four-pillar Ethereum-only arithmetic behind POST /api/health-score; unversioned in its payload (#173).' },
    card_ref: 'docs/models/cards/legacy/wallet-health-legacy.md',
    version: 'legacy',
    class_label: '_wallet',
    subject_types: ['wallet'],
    target_state: 'active',
    params: {
      quantity: 'wallet_creditworthiness',
      scale: { min: 300, max: 850 },
      direction: 'higher_is_more_creditworthy',
      horizon: 'point_in_time',
      pillar_weights: { loan_reliability: 0.4, liquidity_provision: 0.3, governance: 0.2, account_age: 0.1 },
      adjustments: { votes_bonus: 50, healthy_aave_bonus: 100, active_liquidation_penalty: -150 },
      abstention_reasons: [],
      source: 'worker/index.js handleHealthScore',
      known_defects: ['#173'],
    },
  },
  {
    family: { family_id: 'protocol-safety', quantity: 'risk_severity', outside_gate: 1,
      description: 'Legacy 0–100 Protocol Safety Score served by GET /api/score/{slug}; higher = safer.' },
    card_ref: 'docs/models/cards/legacy/protocol-safety.md',
    version: 'legacy-2026',
    class_label: '_protocol',
    subject_types: ['protocol'],
    target_state: 'active',
    params: {
      quantity: 'risk_severity',
      scale: { min: 0, max: 100 },
      direction: 'higher_is_safer',
      horizon: 'point_in_time',
      pillar_weights: { trust: 0.4, liveness: 0.3, security: 0.3 },
      bands: [{ key: 'green', floor: 80 }, { key: 'yellow', floor: 50 }, { key: 'red', floor: 0 }],
      cache_ttl_seconds: 21600,
      source: 'worker/index.js',
      note: 'Legacy scale, frozen by #180. #119 changes abstention; that is registered as a new version when it merges.',
    },
  },
  {
    family: { family_id: 'rwa-asset-heuristic', quantity: 'risk_severity', outside_gate: 1,
      description: 'Browser-side RWA heuristic (assets/js/rwa-asset-score.js). Registered as retired and unpublished pending #121.' },
    version: 'browser-2026',
    class_label: 'rwa',
    subject_types: ['asset'],
    target_state: 'retired',
    params: {
      quantity: 'risk_severity',
      scale: { min: 300, max: 850 },
      direction: 'higher_is_safer',
      horizon: null,
      tier_floors: [750, 650, 550],
      market_size_points_max: 130,
      source: 'assets/js/rwa-asset-score.js',
      known_defects: ['market size fused into risk (#174)', 'shares the wallet scale with different cut-offs'],
    },
  },
]);

/**
 * Frozen boundary tables (#592, owner decision 2026-12-16). The sha256 of each
 * published version's table in test/fixtures/score-boundaries.json, hashed as
 * canonical JSON with `$`-prefixed comment keys removed. A published version's
 * thresholds never change: a different table is a new version, with its own
 * entry here. test/score-boundaries.mjs fails when a listed table no longer
 * matches, and when any version older than the one the code declares has no
 * entry. Kept apart from the parameter documents so that recording a hash does
 * not change a registered version's params_hash.
 */
export const BOUNDARY_TABLE_SHA256 = Object.freeze({
  score_model: Object.freeze({ '2026.11': 'c969a9307415eb1131553b35aae255e2fd42e3ad1600e4e748e033e9cfc075ef' }),
  freshness_registry: Object.freeze({ '1': 'ccc11993e9384fb9d8cf006f6a033c8eaece5f239cbd3c2699bb0ccb577b349a' }),
  alert_state: Object.freeze({ '1': 'c756cb5cc18845955508bf9984699287807a6ceb9008d98e7eeb4f354ca04584' }),
});

/** The hash BOUNDARY_TABLE_SHA256 records for one table: comments do not count. */
export function boundaryTableHash(table) {
  const strip = (v) => (Array.isArray(v) ? v.map(strip)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('$')).map(([k, x]) => [k, strip(x)]))
      : v);
  return paramsHash(strip(table));
}

/** Families serving production outputs today: a later version of these is a change and needs change control (#185). */
export const LIVE_LEGACY_FAMILIES = Object.freeze(LEGACY_MODELS.filter((m) => m.target_state === 'active').map((m) => m.family.family_id));

// ── D1 operations ───────────────────────────────────────────────────────────

const nowIso = () => new Date().toISOString();

export async function registerFamily(db, f, at = nowIso()) {
  if (!QUANTITIES[f.quantity]) throw new RegistryError('unknown_quantity', f.quantity);
  await db.prepare(
    'INSERT INTO model_families (family_id, quantity, description, outside_gate, created_at) VALUES (?,?,?,?,?)',
  ).bind(f.family_id, f.quantity, f.description, f.outside_gate ? 1 : 0, at).run();
}

/** Register a version as draft. Returns its version_id and hash. */
export async function registerVersion(db, v, at = nowIso()) {
  const fam = await db.prepare('SELECT * FROM model_families WHERE family_id = ?').bind(v.family_id).first();
  if (!fam) throw new RegistryError('unknown_family', v.family_id);
  if (!Array.isArray(v.subject_types) || !v.subject_types.length || v.subject_types.some((s) => !SUBJECT_TYPES.includes(s))) {
    throw new RegistryError('bad_subject_types');
  }
  const quantity = fam.quantity;
  if (v.subject_types.some((s) => !QUANTITIES[quantity].subject_types.includes(s))) {
    throw new RegistryError('quantity_not_defined_for_subject', `${quantity} on ${v.subject_types.join(',')}`);
  }
  const problems = parameterProblems(v.params, { quantity, outside_gate: fam.outside_gate === 1 });
  if (problems.length) throw new RegistryError('invalid_parameters', problems.join('; '));
  const legacy = fam.outside_gate === 1;
  if (typeof v.version !== 'string' || !(legacy ? LEGACY_VERSION : SEMVER).test(v.version)) {
    throw new RegistryError('bad_version', `${v.version}: ${legacy ? 'legacy label' : 'semantic version'} expected`);
  }
  // Versions older than the governance cutover are exempt from its rules (#526), so a version registered
  // after the cutover was recorded cannot carry an earlier date.
  const cutover = await cutoverRecord(db);
  if (cutover && !(Date.parse(at) >= Math.min(Date.parse(cutover.cutover_at), Date.parse(cutover.recorded_at)))) {
    throw new RegistryError('registration_backdated', `${v.family_id}@${v.version}: dated ${at}, before the recorded governance cutover`);
  }
  // Since the cutover every version but a legacy one names the person who wrote it, or nobody could check that another one reviews it (0088).
  if (cutover && !LEGACY_MODELS.some((m) => m.family.family_id === v.family_id) && v.author_ref == null && !(Date.parse(at) < Date.parse(cutover.cutover_at))) {
    throw new RegistryError('author_ref_required', `${v.family_id}@${v.version}: after the governance cutover the author is recorded with the version`);
  }
  assertRole(v.author_role, 'author_role');
  if (v.reviewer_role != null) assertRole(v.reviewer_role, 'reviewer_role');
  const params_json = canonicalJson(v.params);
  const params_hash = paramsHash(v.params);
  const version_id = `${v.family_id}@${v.version}`;
  if (await db.prepare('SELECT 1 FROM model_versions WHERE family_id = ? AND version = ?').bind(v.family_id, v.version).first()) {
    throw new RegistryError('version_exists', version_id);
  }
  // A gated version with byte-identical parameters is no change. Legacy documents describe code, so a
  // version of a live legacy family may repeat them only with a different code_revision. Other
  // outside-gate families (historical backfill) are not checked.
  const checkDup = !legacy || LIVE_LEGACY_FAMILIES.includes(v.family_id);
  const same = checkDup ? await db.prepare('SELECT version_id, code_revision FROM model_versions WHERE family_id = ? AND class_label = ? AND params_hash = ?')
    .bind(v.family_id, v.class_label, params_hash).all() : { results: [] };
  const dup = (same.results || []).find((r) => !legacy || !v.code_revision || r.code_revision === v.code_revision);
  if (dup) throw new RegistryError('duplicate_parameters', `${version_id} has the same parameter hash as ${dup.version_id}`);
  const person = authorStatement(db, version_id, v.author_ref, at);
  const row = db.prepare(
    `INSERT INTO model_versions (version_id, family_id, version, class_label, subject_types, quantity,
       params_json, params_hash, code_revision, card_ref, author_role, reviewer_role, state, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'draft', ?)`,
  ).bind(version_id, v.family_id, v.version, v.class_label, JSON.stringify(v.subject_types), quantity,
    params_json, params_hash, v.code_revision || null, v.card_ref || null, v.author_role, v.reviewer_role || null, at);
  if (person.length) await db.batch([row, ...person]); else await row.run();
  return { version_id, params_hash };
}

/**
 * Move a version along one lifecycle edge. `gate(versionRow)` may be passed
 * by the caller (#186) and must return [] for canary/active promotion of a
 * gated family, or a list of missing artifacts, which refuses the promotion.
 */
export async function transition(db, version_id, to, { actor_role, reason, at = nowIso(), gate } = {}) {
  if (!LIFECYCLE.includes(to)) throw new RegistryError('unknown_state', to);
  if (!actor_role || !reason) throw new RegistryError('actor_and_reason_required');
  assertRole(actor_role);
  assertPublicReason(reason);
  const row = await db.prepare(
    'SELECT v.*, f.outside_gate FROM model_versions v JOIN model_families f ON f.family_id = v.family_id WHERE v.version_id = ?',
  ).bind(version_id).first();
  if (!row) throw new RegistryError('unknown_version', version_id);
  const edge = `${row.state}>${to}`;
  const legacyEdge = row.outside_gate === 1 && edge === 'draft>active';
  if (!ALLOWED_EDGES.includes(edge) && !legacyEdge) throw new RegistryError('transition_not_allowed', edge);
  const missingControl = await legacyChangeMissing(db, row, edge);
  if (missingControl) throw new RegistryError('change_control_required', `${version_id} ${edge}: ${missingControl}`);
  if ((to === 'canary' || to === 'active') && row.outside_gate !== 1) {
    const missing = gate ? await gate(row) : ['readiness_gate_not_evaluated'];
    if (missing.length) throw new RegistryError('gate_not_passed', missing.join(', '));
  }
  if (to === 'active') {
    const other = await db.prepare(
      "SELECT version_id FROM model_versions WHERE family_id = ? AND class_label = ? AND state = 'active' AND version_id <> ?",
    ).bind(row.family_id, row.class_label, version_id).first();
    if (other) throw new RegistryError('active_exists', `${other.version_id} is active for ${row.family_id}/${row.class_label}; retire or roll it back first`);
    // transition() names no person, so it cannot tell whether the author activates their own version (0088).
    if (await authorOf(db, version_id)) throw new RegistryError('change_control_required', `${version_id} ${edge}: a version with a recorded author becomes active only through promote()`);
    // Once the governance cutover (#526) is recorded, promote() is the only way a rated model becomes active: it holds
    // every activation rule and writes the changelog entry. A second path would have to repeat them, and would fall behind.
    // The registered legacy models are the only exception: a new family cannot leave the rules by calling itself outside the gate.
    const legacyModel = LEGACY_MODELS.some((m) => m.family.family_id === row.family_id);
    if (!legacyModel && await governanceCutover(db)) {
      throw new RegistryError('change_control_required', `${version_id} ${edge}: after the governance cutover a version becomes active only through promote()`);
    }
  }
  await db.batch([
    db.prepare('INSERT INTO model_transitions (version_id, from_state, to_state, actor_role, reason, at) VALUES (?,?,?,?,?,?)')
      .bind(version_id, row.state, to, actor_role, reason, at),
    db.prepare('UPDATE model_versions SET state = ? WHERE version_id = ?').bind(to, version_id),
  ]);
  return { version_id, from: row.state, to };
}

/**
 * The database enforces change control only for gated families (0025). A later
 * version of a live legacy family is a change too (#185): draft → active is
 * allowed only for the first registration, and each step needs the same
 * records the 0025 trigger requires of a gated family. Returns null or what is missing.
 */
async function legacyChangeMissing(db, row, edge) {
  if (row.outside_gate !== 1 || !LIVE_LEGACY_FAMILIES.includes(row.family_id)) return null;
  const hadActive = await db.prepare(
    `SELECT 1 FROM model_transitions t JOIN model_versions o ON o.version_id = t.version_id
     WHERE t.to_state = 'active' AND o.family_id = ? AND o.class_label = ? AND o.version_id <> ? LIMIT 1`,
  ).bind(row.family_id, row.class_label, row.version_id).first();
  if (!hadActive) return null;
  const has = async (sql) => !!(await db.prepare(sql).bind(row.version_id).first());
  if (edge === 'draft>active') return 'a change to a live legacy family goes through review, shadow, canary and promotion';
  if (edge === 'draft>shadow') {
    const r = await db.prepare('SELECT decision FROM model_change_reviews WHERE version_id = ? ORDER BY review_id DESC LIMIT 1').bind(row.version_id).first();
    return r?.decision === 'approved' ? null : 'approved review';
  }
  if (edge === 'shadow>canary') {
    const run = await has('SELECT 1 FROM model_shadow_runs WHERE version_id = ?');
    const plan = await has('SELECT 1 FROM model_canary_plans WHERE version_id = ?');
    return run && plan ? null : 'completed shadow run and canary plan';
  }
  if (edge === 'canary>active') {
    const promo = await has('SELECT 1 FROM model_promotions WHERE version_id = ?');
    const halt = await has('SELECT 1 FROM model_guardrail_events WHERE version_id = ?');
    return promo && !halt ? null : 'promotion record and no guardrail halt';
  }
  return null;
}

/** Register LEGACY_MODELS (idempotent per version). */
export async function registerLegacyModels(db, at = nowIso()) {
  const out = [];
  for (const m of LEGACY_MODELS) {
    const has = await db.prepare('SELECT 1 FROM model_families WHERE family_id = ?').bind(m.family.family_id).first();
    if (!has) await registerFamily(db, m.family, at);
    const vid = `${m.family.family_id}@${m.version}`;
    if (await db.prepare('SELECT 1 FROM model_versions WHERE version_id = ?').bind(vid).first()) { out.push(vid); continue; }
    await registerVersion(db, {
      family_id: m.family.family_id, version: m.version, class_label: m.class_label,
      subject_types: m.subject_types, params: m.params, author_role: 'maintainer', reviewer_role: null,
      code_revision: null, card_ref: m.card_ref || null,
    }, at);
    const reason = 'legacy registration for attribution (#176)';
    if (m.target_state === 'active') await transition(db, vid, 'active', { actor_role: 'migration', reason, at });
    if (m.target_state === 'retired') await transition(db, vid, 'retired', { actor_role: 'migration', reason, at });
    out.push(vid);
  }
  return out;
}

/**
 * Resolve the version to evaluate for a subject. Never throws for the
 * expected failure states; the caller abstains on anything but `found`.
 *   found · unknown_version · no_active_version · subject_mismatch · parameter_hash_mismatch
 */
export async function resolveForEvaluation(db, { family_id, class_label, subject_type, version_id }) {
  let row;
  if (version_id) {
    row = await db.prepare('SELECT * FROM model_versions WHERE version_id = ?').bind(version_id).first();
    if (!row) return { status: 'unknown_version' };
  } else {
    row = await db.prepare("SELECT * FROM model_versions WHERE family_id = ? AND class_label = ? AND state = 'active'")
      .bind(family_id, class_label).first();
    if (!row) return { status: 'no_active_version' };
  }
  const types = JSON.parse(row.subject_types);
  // #176: the class binding is checked whenever either side names a class. A
  // subject with no class label does not match a class-bound version (a
  // missing fact never widens what a version may rate).
  const classMismatch = (class_label ?? null) !== (row.class_label ?? null);
  if (!types.includes(subject_type) || classMismatch) {
    return { status: 'subject_mismatch', version_id: row.version_id };
  }
  let params;
  try { params = JSON.parse(row.params_json); } catch { return { status: 'parameter_hash_mismatch', version_id: row.version_id }; }
  if (paramsHash(params) !== row.params_hash || canonicalJson(params) !== row.params_json) {
    return { status: 'parameter_hash_mismatch', version_id: row.version_id };
  }
  return { status: 'found', version_id: row.version_id, state: row.state, params, params_hash: row.params_hash };
}

/**
 * Lookup statuses that mean the stored version itself is not what was
 * registered. The item is withheld under its reason code like any other
 * failed lookup, and the publication job also returns an integrity alert
 * (#176 "refuse and alert"); the abstention vocabulary is unchanged.
 */
export const INTEGRITY_LOOKUP_STATUSES = Object.freeze(['parameter_hash_mismatch']);

/** Lookup status → #178 abstention reason code. */
export const LOOKUP_TO_REASON = Object.freeze({
  unknown_version: 'class_model_not_ready',
  no_active_version: 'class_model_not_ready',
  subject_mismatch: 'subject_model_mismatch',
  parameter_hash_mismatch: 'class_model_not_ready',
});

// ── public read model (GET /api/v1/models) ─────────────────────────────────

const PUBLIC_FIELDS = ['version_id', 'family_id', 'version', 'class_label', 'subject_types', 'quantity', 'state', 'params_hash', 'card_ref', 'created_at'];

export async function listModelsPublic(db) {
  const { results } = await db.prepare(
    `SELECT v.*, f.outside_gate,
       (SELECT MIN(at) FROM model_transitions t WHERE t.version_id = v.version_id AND t.to_state = 'active') AS active_from,
       (SELECT MAX(at) FROM model_transitions t WHERE t.version_id = v.version_id AND t.from_state = 'active') AS active_until
     FROM model_versions v JOIN model_families f ON f.family_id = v.family_id
     ORDER BY v.family_id, v.created_at, v.version_id`,
  ).all();
  return results.map((r) => {
    const o = {};
    for (const k of PUBLIC_FIELDS) o[k] = k === 'subject_types' ? JSON.parse(r[k]) : r[k];
    o.legacy = r.outside_gate === 1;
    o.effective = { from: r.active_from || null, until: r.state === 'active' ? null : r.active_until || null };
    return o;
  });
}

// The parameter document is public once a version has been active, and for the
// legacy models. A draft, shadow or canary version shows its state and hash
// with params null: publishing an unreviewed document cannot be undone, and
// whether to do it is an open owner decision (docs/models/registry.md).
export async function getModelPublic(db, version_id) {
  const all = await listModelsPublic(db);
  const m = all.find((x) => x.version_id === version_id);
  if (!m) return null;
  const row = await db.prepare('SELECT params_json FROM model_versions WHERE version_id = ?').bind(version_id).first();
  const { results } = await db.prepare(
    'SELECT from_state, to_state, actor_role, reason, at FROM model_transitions WHERE version_id = ? ORDER BY transition_id',
  ).bind(version_id).all();
  const published = m.legacy || m.effective.from !== null;
  return { ...m, params: published ? JSON.parse(row.params_json) : null,
    ...(published ? {} : { params_withheld: 'never_active' }),
    // The reasons a rating can be withheld for, and the label shown then (#178). Asset severity models only:
    // the legacy wallet and protocol models withhold under their own rules.
    ...(m.quantity === 'risk_severity' && !m.legacy ? { abstention_contract: ABSTENTION_CONTRACT } : {}),
    transitions: results };
}
