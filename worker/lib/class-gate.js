/* Class readiness gate (#186).
 *
 * A class model version may enter `canary` or `active` only when the registry
 * holds five artifacts for it, each passing a structural check a reviewer can
 * run without the author, and each signed off by a reviewer role:
 *
 *   model_card        the card markdown, with every template heading and no
 *                     guarantee language
 *   exclusions        what the model does not cover, each with a reason code
 *   source_hierarchy  per feature: ordered source classes, corroboration,
 *                     tie-break, maximum age, disagreement rule
 *   fixtures          positive and negative case counts and their results
 *   confidence_rules  how model_confidence is derived and the minimum for an
 *                     overall rating
 *
 * `gateFor(db)` is the hook `transition()` in model-registry.js calls; it
 * returns the list of missing or failing artifacts, which refuses promotion
 * with their names. `classReadiness(db, class)` tells publication whether a
 * class has an active, gate-passed, unsuspended version; anything else is
 * `class_model_not_ready` (#178).
 */

import { QUANTITIES } from './quantity.js';
import { REASON_CODES } from './asset-bands.js';
import { canonicalJson, paramsHash } from './model-registry.js';

export const ARTIFACTS = Object.freeze(['model_card', 'exclusions', 'source_hierarchy', 'fixtures', 'confidence_rules']);

export const GATE_STATES = Object.freeze(['not_started', 'in_research', 'artifacts_incomplete', 'in_review', 'passed', 'suspended']);

/** The six class tracks and their research issues. Labels provisional until #110. */
export const CLASS_TRACKS = Object.freeze([
  { class_label: 'native_crypto',       name: 'Native crypto assets',                     issue: '#187' },
  { class_label: 'protocol_token',      name: 'Protocol tokens',                          issue: '#188' },
  { class_label: 'stablecoin',          name: 'Stablecoins',                              issue: '#189' },
  { class_label: 'rwa',                 name: 'Real-world assets',                        issue: '#190' },
  { class_label: 'derivative_position', name: 'Derivative, LST, LP and bridged positions', issue: '#191' },
  { class_label: 'nft_collection',      name: 'NFT collections',                          issue: '#192' },
]);

/** Headings every card must carry, in order (docs/models/cards/_template.md). */
export const CARD_HEADINGS = Object.freeze([
  'Coverage',
  'Question and quantity',
  'Direction, horizon and bands',
  'Dimensions and features',
  'Required and optional inputs',
  'Intended use',
  'Uses it must not be put to',
  'Exclusions',
  'Known limitations and failure modes',
  'Fixture summary',
  'Validation status',
  'Change history',
]);

/** Words a card must not use: no accuracy, eligibility, compliance or suitability claims. */
export const BANNED_CARD_WORDS = Object.freeze(['guaranteed', 'guarantee', 'certified', 'certify', 'compliant', 'risk-free', 'safe to hold', 'suitable for']);

export const SOURCE_CLASSES = Object.freeze(['node_rpc', 'indexer', 'market_feed', 'issuer_filing', 'attestation', 'marketplace', 'curated_research']);
export const DISAGREEMENT_RULES = Object.freeze(['withhold', 'flag_and_use_higher_rank', 'flag_and_use_median']);
export const NEGATIVE_FIXTURE_KINDS = Object.freeze([
  'missing_required_input', 'stale_input', 'conflicting_sources', 'excluded_structure', 'mislabelled_class', 'adversarial_lookalike',
]);
export const CONFIDENCE_FACTORS = Object.freeze(['source_count', 'source_agreement', 'input_age', 'coverage', 'history_length', 'counterevidence']);

// ── artifact checks (definition of done) ────────────────────────────────────

function sectionBody(md, heading) {
  const re = new RegExp('^##\\s+' + heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'm');
  const m = re.exec(md);
  if (!m) return null;
  const rest = md.slice(m.index + m[0].length);
  const next = rest.search(/^##\s+/m);
  return (next === -1 ? rest : rest.slice(0, next)).trim();
}

export function cardProblems(c) {
  const p = [];
  const md = c?.markdown;
  if (typeof md !== 'string' || !md.trim()) return ['card_markdown_missing'];
  for (const h of CARD_HEADINGS) {
    const body = sectionBody(md, h);
    if (body === null) p.push(`card_heading_missing:${h}`);
    else if (!body || /^(TODO|TBD|_?to be written_?)\.?$/i.test(body)) p.push(`card_section_empty:${h}`);
  }
  const lower = md.toLowerCase();
  for (const w of BANNED_CARD_WORDS) if (lower.includes(w)) p.push(`card_banned_word:${w}`);
  const vs = sectionBody(md, 'Validation status') || '';
  if (vs && !/not yet validated against outcomes|validated against outcomes in/i.test(vs)) p.push('card_validation_status_unstated');
  return p;
}

/** The reason codes a matched exclusion may carry (#186). */
export const EXCLUSION_REASON_CODES = Object.freeze(['subject_tombstoned', 'subject_excluded', 'subject_model_mismatch']);

export function exclusionsProblems(x) {
  const p = [];
  if (!Array.isArray(x?.items) || !x.items.length) return ['exclusions_empty'];
  const ids = new Set();
  for (const e of x.items) {
    if (!e.id || ids.has(e.id)) p.push(`exclusion_id_invalid:${e.id}`);
    ids.add(e.id);
    if (!e.description || e.description.length < 10) p.push(`exclusion_description_missing:${e.id}`);
    if (!REASON_CODES.includes(e.reason_code)) p.push(`exclusion_reason_code_unknown:${e.id}`);
    if (e.match !== undefined && matchProblems(e.match).length) p.push(`exclusion_match_invalid:${e.id}`);
    // decide() publishes an exclusion under one of these codes. An item that names another would be published
    // as subject_excluded, so its card would state a reason nobody is ever shown.
    if (e.match !== undefined && !EXCLUSION_REASON_CODES.includes(e.reason_code)) p.push(`exclusion_reason_code_not_publishable:${e.id}`);
  }
  return p;
}

// ── exclusion matching (#186) ───────────────────────────────────────────────
//
// An exclusion item may carry a declarative `match` over subject facts:
//   { field, equals }        fact equals a value
//   { field, in: [...] }     fact is one of the values
//   { all: [match, ...] }    every match holds
//   { any: [match, ...] }    at least one holds
// Facts are a flat object supplied by the class module / registry metadata
// (S09, S07). An item without `match` is descriptive only: it cannot be
// matched automatically and still needs the caller's `excluded_by`.

//
// The class artifacts match on one fact, `exclusion`: the id of the exclusion
// the class module found, or 'none'. The module holds the rule and the
// artifact holds the published reason, so neither repeats the other.

// The class modules' names for a finding whose card id is worded differently.
const FINDING_ID = Object.freeze({ hybrid_without_published_rule: 'hybrid_without_rule' });
const EXCLUDING_STATES = Object.freeze(['excluded', 'unassigned', 'group_unassigned']);

/**
 * The `exclusion` fact from a class module's evaluation, for the publication
 * context: contextFor returns { facts: exclusionFacts(evaluateX(dossier, …)) }.
 * No evaluation gives no fact, which excludes (fails closed).
 */
export function exclusionFacts(evaluation) {
  if (!evaluation || typeof evaluation.subject_state !== 'string') return {};
  if (!EXCLUDING_STATES.includes(evaluation.subject_state)) return { exclusion: 'none' };
  return { exclusion: FINDING_ID[evaluation.reason] ?? evaluation.reason ?? null };
}

export function matchProblems(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return ['match_not_object'];
  // Only one of the three is evaluated; stating two would drop the other in silence.
  if (['all', 'any', 'field'].filter((k) => k in m).length > 1) return ['match_states_two_rules'];
  if (Array.isArray(m.all) || Array.isArray(m.any)) {
    const list = m.all || m.any;
    if (!list.length) return ['match_empty_list'];
    return list.flatMap(matchProblems);
  }
  if (typeof m.field !== 'string' || !m.field) return ['match_field_missing'];
  if ('equals' in m === 'in' in m) return ['match_needs_equals_or_in'];
  if ('in' in m && (!Array.isArray(m.in) || !m.in.length)) return ['match_in_empty'];
  return [];
}

/** 'match' | 'no_match' | 'undetermined' (a fact the match needs is absent). */
function evalMatch(m, facts) {
  if (Array.isArray(m.all) || Array.isArray(m.any)) {
    const r = (m.all || m.any).map((x) => evalMatch(x, facts));
    if (m.all) return r.includes('no_match') ? 'no_match' : r.includes('undetermined') ? 'undetermined' : 'match';
    return r.includes('match') ? 'match' : r.includes('undetermined') ? 'undetermined' : 'no_match';
  }
  if (!facts || !(m.field in facts) || facts[m.field] === null || facts[m.field] === undefined) return 'undetermined';
  const v = facts[m.field];
  return ('equals' in m ? v === m.equals : m.in.includes(v)) ? 'match' : 'no_match';
}

/**
 * Match subject facts against an exclusions artifact. Fails closed: when a
 * fact an exclusion needs is absent, the subject is treated as excluded by it
 * with `undetermined: true`, so a missing fact never lets a subject be rated.
 * Returns null when no exclusion applies, else
 * { excluded_by, exclusion_reason, undetermined, missing_facts }.
 */
export function matchExclusion(facts, exclusions) {
  let pending = null;
  for (const e of exclusions?.items || []) {
    if (e.match === undefined || matchProblems(e.match).length) continue;
    const r = evalMatch(e.match, facts);
    if (r === 'match') return { excluded_by: e.id, exclusion_reason: e.reason_code, undetermined: false, missing_facts: [] };
    if (r === 'undetermined' && !pending) pending = { excluded_by: e.id, exclusion_reason: e.reason_code, undetermined: true, missing_facts: neededFacts(e.match).filter((f) => facts?.[f] == null) };
  }
  // The class module excluded the subject for a reason the artifact does not list: still excluded, never rated.
  if (!pending && facts?.exclusion != null && facts.exclusion !== 'none' && (exclusions?.items || []).some((e) => e.match && neededFacts(e.match).includes('exclusion'))) {
    return { excluded_by: String(facts.exclusion), exclusion_reason: 'subject_excluded', undetermined: true, missing_facts: [] };
  }
  return pending;
}

function neededFacts(m) {
  return Array.isArray(m.all) || Array.isArray(m.any) ? [...new Set((m.all || m.any).flatMap(neededFacts))] : [m.field];
}

/**
 * Exclusion for one subject under a version, from the latest stored
 * exclusions artifact. The result's `excluded_by` and `exclusion_reason` are
 * what decide() takes on `subject`. Null when nothing applies or no artifact
 * is stored.
 */
export async function exclusionFor(db, version_id, facts) {
  const r = (await latestArtifacts(db, version_id)).exclusions;
  if (!r) return null;
  return matchExclusion(facts, JSON.parse(r.content_json));
}

/** The publication context for one version: its own stored exclusions applied, unless the caller already named one. */
export async function contextWithExclusion(db, version_id, ctx) {
  if (ctx.excluded_by) return ctx;
  const e = await exclusionFor(db, version_id, ctx.facts || {});
  return e ? { ...ctx, excluded_by: e.excluded_by, exclusion_reason: e.exclusion_reason } : ctx;
}

export function hierarchyProblems(h) {
  const p = [];
  if (!Array.isArray(h?.features) || !h.features.length) return ['hierarchy_empty'];
  for (const f of h.features) {
    const k = f.feature || '?';
    if (!Array.isArray(f.sources) || !f.sources.length) p.push(`hierarchy_no_sources:${k}`);
    else if (f.sources.some((s) => !SOURCE_CLASSES.includes(s)) || new Set(f.sources).size !== f.sources.length) p.push(`hierarchy_bad_sources:${k}`);
    if (!Number.isInteger(f.corroboration_min) || f.corroboration_min < 1) p.push(`hierarchy_corroboration_missing:${k}`);
    if (!f.tie_break) p.push(`hierarchy_tie_break_missing:${k}`);
    if (!('max_age_days' in f)) p.push(`hierarchy_max_age_missing:${k}`);
    else if (f.max_age_days !== null && !(Number.isFinite(f.max_age_days) && f.max_age_days > 0)) p.push(`hierarchy_max_age_invalid:${k}`); // null = not set yet
    if (!DISAGREEMENT_RULES.includes(f.on_disagreement)) p.push(`hierarchy_disagreement_rule_missing:${k}`);
  }
  return p;
}

export function fixturesProblems(f, minimums = { positive: 1, each_negative: 1 }) {
  const p = [];
  if (!f || typeof f !== 'object') return ['fixtures_missing'];
  if (!(f.positive?.count >= minimums.positive)) p.push('fixtures_positive_below_minimum');
  for (const k of NEGATIVE_FIXTURE_KINDS) if (!(f.negative?.[k]?.count >= minimums.each_negative)) p.push(`fixtures_negative_missing:${k}`);
  const all = [f.positive, ...NEGATIVE_FIXTURE_KINDS.map((k) => f.negative?.[k])].filter(Boolean);
  if (all.some((x) => x.failed !== 0 || x.passed !== x.count)) p.push('fixtures_not_all_passing');
  return p;
}

export function confidenceProblems(c) {
  const p = [];
  const labels = QUANTITIES.model_confidence.labels;
  if (!c || typeof c !== 'object') return ['confidence_rules_missing'];
  if (JSON.stringify(c.labels) !== JSON.stringify([...labels])) p.push('confidence_labels_not_contract_vocabulary');
  if (!Array.isArray(c.factors) || !c.factors.length || c.factors.some((x) => !CONFIDENCE_FACTORS.includes(x))) p.push('confidence_factors_invalid');
  if (!labels.includes(c.min_for_overall)) p.push('confidence_minimum_missing');
  if (!c.derivation || typeof c.derivation !== 'string' || c.derivation.length < 20) p.push('confidence_derivation_missing');
  return p;
}

const CHECKS = {
  model_card: cardProblems,
  exclusions: exclusionsProblems,
  source_hierarchy: hierarchyProblems,
  fixtures: fixturesProblems,
  confidence_rules: confidenceProblems,
};

// ── storage ─────────────────────────────────────────────────────────────────

const nowIso = () => new Date().toISOString();

/** Record (append) an artifact for a version. A sign-off needs a reviewer role different from the author role. */
export async function recordArtifact(db, version_id, artifact, content, { author_role, reviewer_role = null, signed_off_at = null, at = nowIso() }) {
  if (!ARTIFACTS.includes(artifact)) throw new Error(`unknown artifact ${artifact}`);
  if (reviewer_role && reviewer_role === author_role) throw new Error('reviewer must differ from author');
  await db.prepare(
    `INSERT INTO model_gate_artifacts (version_id, artifact, content_json, content_hash, author_role, reviewer_role, signed_off_at, recorded_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).bind(version_id, artifact, canonicalJson(content), paramsHash(content), author_role, reviewer_role, reviewer_role ? (signed_off_at || at) : null, at).run();
}

async function latestArtifacts(db, version_id) {
  const { results } = await db.prepare(
    'SELECT * FROM model_gate_artifacts WHERE version_id = ? ORDER BY artifact_row_id',
  ).bind(version_id).all();
  const latest = {};
  for (const r of results) latest[r.artifact] = r;
  return latest;
}

/**
 * Names of artifacts that are missing, fail their check, or lack a sign-off.
 * Empty list = the version passes the gate. Messages name the artifact first.
 */
export async function gateMissing(db, version_id) {
  const v = await db.prepare('SELECT card_ref, author_role FROM model_versions WHERE version_id = ?').bind(version_id).first();
  const latest = await latestArtifacts(db, version_id);
  const out = [];
  if (!v?.card_ref) out.push('model_card (no card reference on the version)');
  for (const a of ARTIFACTS) {
    const r = latest[a];
    if (!r) { out.push(`${a} (missing)`); continue; }
    if (paramsHash(JSON.parse(r.content_json)) !== r.content_hash) { out.push(`${a} (content hash mismatch)`); continue; }
    const problems = CHECKS[a](JSON.parse(r.content_json));
    if (problems.length) out.push(`${a} (${problems.join(', ')})`);
    else if (!r.reviewer_role) out.push(`${a} (no reviewer sign-off)`);
    else if (r.reviewer_role === v?.author_role) out.push(`${a} (signed off by the version's own author role)`);
    else if (!(Date.parse(r.signed_off_at) <= Date.parse(r.recorded_at))) out.push(`${a} (sign-off dated after it was recorded)`);
  }
  return out;
}

/** Hook for model-registry transition(): `transition(db, id, 'canary', { gate: gateFor(db), … })`. */
export function gateFor(db) {
  return async (versionRow) => gateMissing(db, versionRow.version_id);
}

/** Append a class gate event (passed, suspended, in_review, …). */
export async function recordGateEvent(db, class_label, state, { version_id = null, actor_role, reason, at = nowIso() }) {
  if (!GATE_STATES.includes(state)) throw new Error(`unknown gate state ${state}`);
  if (state === 'passed') {
    const missing = await gateMissing(db, version_id);
    if (missing.length) throw Object.assign(new Error(`gate not passed: ${missing.join('; ')}`), { code: 'gate_not_passed', missing });
  }
  await db.prepare('INSERT INTO class_gate_events (class_label, state, version_id, actor_role, reason, at) VALUES (?,?,?,?,?,?)')
    .bind(class_label, state, version_id, actor_role, reason, at).run();
}

/**
 * Publication-time readiness for a class. Ready only when the class has an
 * active version whose latest gate event is `passed` for that same version
 * and whose artifacts still pass. Otherwise `class_model_not_ready`.
 */
export async function classReadiness(db, class_label) {
  const active = await db.prepare(
    "SELECT v.version_id FROM model_versions v JOIN model_families f ON f.family_id = v.family_id WHERE v.class_label = ? AND v.state = 'active' AND f.outside_gate = 0",
  ).bind(class_label).first();
  const ev = await db.prepare('SELECT * FROM class_gate_events WHERE class_label = ? ORDER BY event_id DESC LIMIT 1').bind(class_label).first();
  const gate_state = ev?.state || 'not_started';
  if (!active) return { ready: false, reason: 'class_model_not_ready', gate_state, version_id: null };
  if (gate_state !== 'passed' || ev.version_id !== active.version_id) {
    return { ready: false, reason: 'class_model_not_ready', gate_state, version_id: active.version_id };
  }
  const missing = await gateMissing(db, active.version_id);
  if (missing.length) return { ready: false, reason: 'class_model_not_ready', gate_state: 'artifacts_incomplete', version_id: active.version_id, missing };
  return { ready: true, reason: null, gate_state, version_id: active.version_id };
}

/** Rows for the public gate-status table, one per class track. */
export async function gateStatusTable(db) {
  const rows = [];
  for (const t of CLASS_TRACKS) {
    const ev = await db.prepare('SELECT * FROM class_gate_events WHERE class_label = ? ORDER BY event_id DESC LIMIT 1').bind(t.class_label).first();
    const r = await classReadiness(db, t.class_label);
    rows.push({
      class_label: t.class_label, name: t.name, issue: t.issue,
      gate_state: ev?.state || 'not_started',
      version_id: ev?.version_id || null,
      since: ev?.at || null,
      overall_ratings: r.ready ? 'published' : 'withheld (class_model_not_ready)',
    });
  }
  return rows;
}

/** The markdown table docs/models/gate-status.md carries; the test compares them. */
export function renderGateStatusTable(rows) {
  const head = '| Class | Track | Gate state | Version | Since | Overall ratings |\n| :--- | :--- | :--- | :--- | :--- | :--- |';
  return head + '\n' + rows.map((r) =>
    `| \`${r.class_label}\` | ${r.name} (${r.issue}) | ${r.gate_state} | ${r.version_id || '—'} | ${r.since || '—'} | ${r.overall_ratings} |`,
  ).join('\n');
}
