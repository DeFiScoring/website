// Rank snapshots (#165): build, freeze, restate and replay capitalization ranks.
//
// The builder is pure: given a declared snapshot time, a cohort and its
// members' already-selected inputs, it returns a header and one row per
// catalogued member, ranked or not, plus a content hash. Input selection
// (#161), supply netting (#164), ingestion (#160/#162) and the inclusion
// decision (#153) are upstream; this module takes their outputs as declared
// inputs and records their policy versions in the header.
//
// Storage (migrations/0023_rank_snapshots.sql) freezes a snapshot once it
// leaves 'building'. Corrections are new revisions (restate), never edits.
//
// Two rules keep a dated snapshot reproducible (#589):
//   - A member ranks only when every input it uses (supply, price, and FX
//     when given) carries an observation time inside the age budget. An input
//     with no time cannot be shown to meet the budget, so the row is withheld.
//   - Nothing is written unless the header and rows still hash to the
//     header's content_hash, and replay checks archived rows the same way.

import {
  CAP_MATH_VERSION, CAP_STATUS, MEASURES, OUTPUT_SCALE, ROUNDING,
  circulatingCapUsd, parseDecimal,
} from './cap-math.js';
import { reconcileSnapshot } from './cohort-selection.js';

export const SNAPSHOT_BUILDER_VERSION = '1.0.0';

/** The published tie policy (#165). One total order; ranks dense and unique. */
export const TIE_POLICY = Object.freeze({
  version: '1.0.0',
  compare: `published value at ${OUTPUT_SCALE} decimal places (${ROUNDING})`,
  equal_values: 'distinct-ranks',
  tiebreak: 'subject_id ascending (byte order)',
});

export const ROW_STATUS = Object.freeze({
  ranked: 'ranked', withheld: 'withheld', excluded: 'excluded',
  tombstoned: 'tombstoned', pending: 'pending',
});

export const WITHHELD_REASONS = Object.freeze({
  staleInput: 'stale-input',
  conflictingSources: 'conflicting-sources',
  noAttributableSupply: 'no-attributable-supply',
  unreconciledRepresentation: 'unreconciled-representation',
  underCorrection: 'under-correction',
  licenceRestricted: 'licence-restricted',
  noPrice: 'no-price',
  observedZero: 'observed-zero',
  capNotComputed: 'cap-not-computed',
});

// Flag name on a member -> withheld reason, in precedence order.
const FLAG_REASONS = [
  ['underCorrection', WITHHELD_REASONS.underCorrection],
  ['licenceRestricted', WITHHELD_REASONS.licenceRestricted],
  ['conflictingSources', WITHHELD_REASONS.conflictingSources],
  ['unreconciled', WITHHELD_REASONS.unreconciledRepresentation],
];

const DECISIONS = new Set(['eligible', 'excluded', 'pending', 'tombstoned']);
const REQUIRED_POLICIES = ['inclusion', 'source', 'netting'];

// ---- canonical JSON + hash ---------------------------------------------------

/** JSON with object keys sorted at every level: the hashed byte form. */
export function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort()
    .map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
}

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The fields that define a snapshot's content (not its id, status or links).
 * An optional field enters the hash only when it is set, so a snapshot built
 * before the field existed keeps its hash.
 */
export function hashedContent(header, rows) {
  const h = {};
  for (const k of HASHED_HEADER_FIELDS) h[k] = header[k];
  for (const k of OPTIONAL_HEADER_FIELDS) if (header[k] != null) h[k] = header[k];
  return { header: h, rows: rows.map((r) => {
    const o = {};
    for (const k of ROW_FIELDS) o[k] = r[k];
    return o;
  }) };
}

export async function contentHash(header, rows) {
  return sha256Hex(canonicalJson(hashedContent(header, rows)));
}

const HASHED_HEADER_FIELDS = [
  'cohort_id', 'snapshot_at', 'measure', 'max_observation_age_s', 'tie_policy',
  'inclusion_policy_version', 'source_policy_version', 'netting_policy_version',
  'arithmetic_version', 'builder_version',
  'n_catalogued', 'n_eligible', 'n_ranked', 'n_withheld', 'n_excluded', 'n_pending',
  'coverage', 'complete', 'incomplete_reason',
];
// Migration 0077: the selection procedure's version (#169), when one was used.
const OPTIONAL_HEADER_FIELDS = ['selection_version'];
const ROW_FIELDS = [
  'subject_type', 'subject_id', 'row_status', 'rank', 'reason',
  'cap_status', 'cap_value', 'cap_exact', 'inputs',
];

// ---- builder -----------------------------------------------------------------

function isoMs(s, what) {
  const t = typeof s === 'string' ? Date.parse(s) : NaN;
  if (!Number.isFinite(t)) throw new TypeError(`${what} must be an ISO-8601 time`);
  return t;
}

function compareBytes(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function rowBase(m) {
  return {
    subject_type: m.subject_type, subject_id: m.subject_id,
    rank: null, reason: null, cap_status: null, cap_value: null, cap_exact: null,
    inputs: m.inputs ?? null,
  };
}

function evaluate(m, snapshotMs, maxAgeMs) {
  const row = rowBase(m);
  if (m.decision === 'excluded') return { ...row, row_status: ROW_STATUS.excluded, reason: m.reason || 'inclusion-policy' };
  if (m.decision === 'pending') return { ...row, row_status: ROW_STATUS.pending, reason: m.reason || 'inclusion-pending' };
  if (m.decision === 'tombstoned') return { ...row, row_status: ROW_STATUS.tombstoned, reason: m.reason || 'tombstoned' };
  const withheld = (reason, extra) => ({ ...row, ...extra, row_status: ROW_STATUS.withheld, reason });
  for (const [flag, reason] of FLAG_REASONS) if (m.flags?.[flag]) return withheld(reason);
  if (!m.supply) return withheld(WITHHELD_REASONS.noAttributableSupply);
  if (!m.price) return withheld(WITHHELD_REASONS.noPrice);
  // Every input given must be dated: one undated input is enough to withhold
  // the row, whatever the others say. Null reads as missing.
  const observed = [m.supply.observed_at, m.price.observed_at, ...(m.fx ? [m.fx.observed_at] : [])];
  if (observed.some((t) => t === undefined || t === null)) return withheld(WITHHELD_REASONS.staleInput);
  for (const t of observed) {
    const ms = isoMs(t, `observed_at of ${m.subject_id}`);
    if (ms > snapshotMs || snapshotMs - ms > maxAgeMs) return withheld(WITHHELD_REASONS.staleInput);
  }
  const cap = circulatingCapUsd(m.supply, m.price, m.fx);
  if (cap.status === CAP_STATUS.computed) {
    return { ...row, row_status: ROW_STATUS.ranked, cap_status: cap.status, cap_value: cap.value, cap_exact: cap.exact };
  }
  const reason = cap.status === CAP_STATUS.observedZero ? WITHHELD_REASONS.observedZero : WITHHELD_REASONS.capNotComputed;
  return withheld(reason, { cap_status: cap.status, cap_value: cap.value ?? null, cap_exact: cap.exact ?? null });
}

/**
 * Build a snapshot. Pure and deterministic: the same input yields the same
 * header, rows and content hash, whatever the member order.
 *
 * input = {
 *   cohort_id, snapshot_at (ISO), max_observation_age_s,
 *   policies: { inclusion, source, netting, selection? }, // versions; selection when a procedure chose the members
 *   crawl: { complete: boolean, reason? },             // publication guard
 *   members: [{ subject_type, subject_id, decision: eligible|excluded|pending|tombstoned,
 *               reason?, supply?, price?, fx?, flags?, inputs? }],
 * }
 */
export async function buildSnapshot(input) {
  const { cohort_id, snapshot_at, max_observation_age_s, policies, crawl, members } = input || {};
  if (typeof cohort_id !== 'string' || !cohort_id) throw new TypeError('cohort_id is required');
  const snapshotMs = isoMs(snapshot_at, 'snapshot_at');
  if (!Number.isInteger(max_observation_age_s) || max_observation_age_s <= 0) {
    throw new TypeError('max_observation_age_s must be a positive integer');
  }
  for (const p of REQUIRED_POLICIES) {
    if (typeof policies?.[p] !== 'string' || !policies[p]) throw new TypeError(`policies.${p} version is required`);
  }
  if (policies.selection != null && (typeof policies.selection !== 'string' || !policies.selection)) {
    throw new TypeError('policies.selection version must be a non-empty string when given');
  }
  if (!crawl || typeof crawl.complete !== 'boolean') throw new TypeError('crawl.complete is required');
  if (!Array.isArray(members)) throw new TypeError('members must be an array');

  const seen = new Set();
  for (const m of members) {
    if (!m || typeof m.subject_type !== 'string' || typeof m.subject_id !== 'string') {
      throw new TypeError('each member needs subject_type and subject_id');
    }
    if (!DECISIONS.has(m.decision)) throw new TypeError(`unknown decision ${m.decision} for ${m.subject_id}`);
    const k = m.subject_type + '\u0000' + m.subject_id;
    if (seen.has(k)) throw new TypeError(`duplicate member ${m.subject_id}`);
    seen.add(k);
  }

  const evaluated = members.map((m) => evaluate(m, snapshotMs, max_observation_age_s * 1000));
  const ranked = evaluated.filter((r) => r.row_status === ROW_STATUS.ranked)
    .map((r) => ({ r, key: parseDecimal(r.cap_value).int }))
    .sort((a, b) => (a.key > b.key ? -1 : a.key < b.key ? 1 : compareBytes(a.r.subject_id, b.r.subject_id)));
  ranked.forEach(({ r }, i) => { r.rank = i + 1; });

  // Rows in a stable order: ranked by rank, then the rest by subject.
  const rest = evaluated.filter((r) => r.row_status !== ROW_STATUS.ranked)
    .sort((a, b) => compareBytes(a.subject_type, b.subject_type) || compareBytes(a.subject_id, b.subject_id));
  const rows = [...ranked.map((x) => x.r), ...rest];

  const count = (s) => rows.filter((r) => r.row_status === s).length;
  const n_ranked = count(ROW_STATUS.ranked);
  const n_withheld = count(ROW_STATUS.withheld);
  const header = {
    cohort_id,
    snapshot_at: new Date(snapshotMs).toISOString(),
    measure: MEASURES.circulatingMarketCap,
    max_observation_age_s,
    tie_policy: TIE_POLICY,
    inclusion_policy_version: policies.inclusion,
    source_policy_version: policies.source,
    netting_policy_version: policies.netting,
    selection_version: policies.selection ?? null,
    arithmetic_version: CAP_MATH_VERSION,
    builder_version: SNAPSHOT_BUILDER_VERSION,
    n_catalogued: rows.length,
    n_eligible: n_ranked + n_withheld,
    n_ranked,
    n_withheld,
    // Tombstoned rows are kept and counted with the excluded.
    n_excluded: count(ROW_STATUS.excluded) + count(ROW_STATUS.tombstoned),
    n_pending: count(ROW_STATUS.pending),
    coverage: null,
    complete: crawl.complete,
    incomplete_reason: crawl.complete ? null : (crawl.reason || 'crawl-incomplete'),
  };
  assertInvariants(header, rows);
  header.content_hash = await contentHash(header, rows);
  return { header, rows };
}

/** Throws when a header/rows pair breaks a #165 invariant. */
export function assertInvariants(header, rows) {
  const h = header;
  if (h.n_catalogued !== h.n_ranked + h.n_withheld + h.n_excluded + h.n_pending) {
    throw new Error('denominator invariant broken: catalogued ≠ ranked + withheld + excluded + pending');
  }
  if (h.n_catalogued !== rows.length) throw new Error('catalogued count does not match rows');
  const ranks = rows.filter((r) => r.rank !== null).map((r) => r.rank).sort((a, b) => a - b);
  ranks.forEach((r, i) => { if (r !== i + 1) throw new Error('ranks are not dense and unique'); });
  for (const r of rows) {
    if ((r.rank !== null) !== (r.row_status === ROW_STATUS.ranked)) throw new Error(`rank/status mismatch on ${r.subject_id}`);
    if (r.rank !== null && r.cap_status !== CAP_STATUS.computed) throw new Error(`ranked row without a computed cap: ${r.subject_id}`);
  }
}

/** Rows that differ between two snapshots, keyed by subject. */
export function diffSnapshots(a, b) {
  const key = (r) => r.subject_type + ':' + r.subject_id;
  const am = new Map(a.rows.map((r) => [key(r), r]));
  const bm = new Map(b.rows.map((r) => [key(r), r]));
  const out = [];
  for (const k of [...new Set([...am.keys(), ...bm.keys()])].sort()) {
    const x = am.get(k), y = bm.get(k);
    if (!x || !y) { out.push({ subject: k, change: x ? 'removed' : 'added' }); continue; }
    const fields = ROW_FIELDS.filter((f) => canonicalJson(x[f] ?? null) !== canonicalJson(y[f] ?? null));
    if (fields.length) out.push({ subject: k, change: 'changed', fields });
  }
  const header = [...HASHED_HEADER_FIELDS, ...OPTIONAL_HEADER_FIELDS].filter((f) => canonicalJson(a.header[f] ?? null) !== canonicalJson(b.header[f] ?? null));
  return { same: a.header.content_hash === b.header.content_hash, header, rows: out };
}

/**
 * Why each subject's rank differs between two snapshots of one cohort (#165
 * traceability). Every rank change is attributed to the subject's own inputs:
 *   eligibility  row status or reason changed (entered or left the ranking)
 *   price        a different cited price observation (inputs.price_obs_id)
 *   supply       a different cited supply observation (inputs.supply_obs_id)
 *   fx           a different cited FX observation (inputs.fx_obs_id)
 *   policy       a hashed policy or version field of the header changed
 *   displaced    none of its own inputs changed: other subjects moved past it;
 *                `by` lists the subjects with an own cause that crossed it
 * A rank or cap change that none of these explains is listed in
 * `unattributed`, so a silent change cannot pass as traced.
 */
const POLICY_FIELDS = ['inclusion_policy_version', 'source_policy_version', 'netting_policy_version', 'selection_version', 'arithmetic_version', 'builder_version', 'tie_policy', 'max_observation_age_s'];
const CITED_INPUTS = [['price', 'price_obs_id'], ['supply', 'supply_obs_id'], ['fx', 'fx_obs_id']];
export function explainRankChanges(a, b) {
  const key = (r) => r.subject_type + ':' + r.subject_id;
  const inputsOf = (r) => { const i = r?.inputs; if (typeof i !== 'string') return i || {}; try { return JSON.parse(i) || {}; } catch { return {}; } };
  // Cited ids as #589 names them (price_obs_id …), or the short form (price …) older archives use.
  const cited = (r, cause, col) => { const i = inputsOf(r); return i[col] ?? i[cause] ?? null; };
  const am = new Map(a.rows.map((r) => [key(r), r]));
  const bm = new Map(b.rows.map((r) => [key(r), r]));
  const policy = POLICY_FIELDS.filter((f) => canonicalJson(a.header[f] ?? null) !== canonicalJson(b.header[f] ?? null));
  const changes = [];
  for (const k of [...new Set([...am.keys(), ...bm.keys()])].sort()) {
    const x = am.get(k), y = bm.get(k);
    const rank_before = x?.rank ?? null, rank_after = y?.rank ?? null;
    const capMoved = (x?.cap_value ?? null) !== (y?.cap_value ?? null);
    const causes = [];
    if (!x || !y || x.row_status !== y.row_status || (x.reason ?? null) !== (y.reason ?? null)) causes.push('eligibility');
    if (x && y) for (const [cause, col] of CITED_INPUTS) if (cited(x, cause, col) !== cited(y, cause, col)) causes.push(cause);
    if (policy.length && (rank_before !== rank_after || capMoved)) causes.push('policy');
    if (rank_before === rank_after && !capMoved && !causes.length) continue;
    changes.push({ subject: k, rank_before, rank_after, cap_before: x?.cap_value ?? null, cap_after: y?.cap_value ?? null, causes });
  }
  const own = changes.filter((c) => c.causes.length);
  const unattributed = [];
  for (const c of changes) {
    if (c.causes.length) continue;
    // Displaced: someone with an own cause crossed this subject's position.
    const by = own.filter((o) => {
      const was = o.rank_before ?? Infinity, now = o.rank_after ?? Infinity;
      return (was < c.rank_before) !== (now < c.rank_after);
    }).map((o) => o.subject);
    if (by.length && c.cap_before === c.cap_after) { c.causes.push('displaced'); c.by = by; } else unattributed.push(c.subject);
  }
  return { policy, changes, unattributed };
}

// ---- storage -----------------------------------------------------------------

export function snapshotId(cohort_id, snapshot_at, revision) {
  return `rsn:${cohort_id}:${snapshot_at}:r${revision}`;
}

const HEADER_COLS = [
  'snapshot_id', 'cohort_id', 'revision', 'snapshot_at', 'measure', 'max_observation_age_s', 'tie_policy',
  'inclusion_policy_version', 'source_policy_version', 'netting_policy_version', 'arithmetic_version',
  'builder_version', 'n_catalogued', 'n_eligible', 'n_ranked', 'n_withheld', 'n_excluded', 'n_pending',
  'coverage', 'content_hash', 'status', 'incomplete_reason', 'supersedes', 'restatement_note', 'created_at',
];

function insertStatements(db, built, { revision, supersedes, note, now }) {
  const id = snapshotId(built.header.cohort_id, built.header.snapshot_at, revision);
  const h = {
    ...built.header, snapshot_id: id, revision, status: 'building',
    tie_policy: canonicalJson(built.header.tie_policy),
    coverage: built.header.coverage === null ? null : canonicalJson(built.header.coverage),
    incomplete_reason: null, // set together with the final status
    supersedes: supersedes ?? null, restatement_note: note ?? null, created_at: now,
  };
  // Named only when set, so a build without one still stores before 0077.
  const cols = h.selection_version == null ? HEADER_COLS : [...HEADER_COLS, 'selection_version'];
  const stmts = [db.prepare(
    `INSERT INTO rank_snapshots (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
  ).bind(...cols.map((c) => h[c]))];
  for (const r of built.rows) {
    stmts.push(db.prepare(
      `INSERT INTO rank_snapshot_rows (snapshot_id, subject_type, subject_id, row_status, rank, reason,
         cap_status, cap_value, cap_exact, inputs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, r.subject_type, r.subject_id, r.row_status, r.rank, r.reason,
      r.cap_status, r.cap_value, r.cap_exact, canonicalJson(r.inputs ?? null)));
  }
  stmts.push(built.header.complete
    ? db.prepare(`UPDATE rank_snapshots SET status = 'published', published_at = ? WHERE snapshot_id = ?`).bind(now, id)
    : db.prepare(`UPDATE rank_snapshots SET status = 'incomplete', incomplete_reason = ? WHERE snapshot_id = ?`)
      .bind(built.header.incomplete_reason, id));
  return { id, stmts };
}

/**
 * Why a built snapshot must not be written, or null when it may: the header
 * and rows have to satisfy the invariants and hash to header.content_hash,
 * as they did when buildSnapshot returned them. Anything changed since then
 * (a value, a rank, a count) is refused before a statement is built.
 */
async function sealBreach(built) {
  try { assertInvariants(built.header, built.rows); } catch (e) {
    return { result: 'rejected-integrity', check: 'invariants', reason: e.message };
  }
  const actual = await contentHash(built.header, built.rows);
  if (actual === built.header.content_hash) return null;
  return {
    result: 'rejected-integrity', check: 'content-hash', expected: built.header.content_hash, actual,
    reason: 'header and rows do not hash to the content_hash they carry',
  };
}

// ---- publication precondition: rows reconcile with what they cite (#589) ------

const CITED = [['price', 'price_obs_id', 'price_observations'], ['supply', 'supply_obs_id', 'supply_observations'], ['fx', 'fx_obs_id', 'fx_observations']];
const IN_CHUNK = 90; // D1 binds at most 100 parameters per statement

/**
 * The stored observations that a build's ranked rows cite in `inputs`, in the
 * shape reconcileSnapshot takes: { price, supply, fx } Maps keyed by obs_id.
 * Ids that are not stored are simply absent (the row then reconciles as
 * observation-not-found).
 */
export async function loadCitedObservations(db, rows) {
  const out = { price: new Map(), supply: new Map(), fx: new Map() };
  for (const [kind, col, table] of CITED) {
    const ids = [...new Set(rows.filter((r) => r.row_status === 'ranked')
      .map((r) => ((typeof r.inputs === 'string' ? JSON.parse(r.inputs) : r.inputs) || {})[col])
      .filter((x) => typeof x === 'string'))].sort();
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const part = ids.slice(i, i + IN_CHUNK);
      const { results } = await db.prepare(`SELECT * FROM ${table} WHERE obs_id IN (${part.map(() => '?').join(', ')})`).bind(...part).all();
      for (const o of results || []) out[kind].set(o.obs_id, o);
    }
  }
  // #164: the supply observations that amounted netting legs cite.
  const legIds = [...new Set(rows.filter((r) => r.row_status === 'ranked')
    .flatMap((r) => (((typeof r.inputs === 'string' ? JSON.parse(r.inputs) : r.inputs) || {}).netted || []))
    .map((e) => e?.supply_obs_id).filter((x) => typeof x === 'string' && !out.supply.has(x)))].sort();
  for (let i = 0; i < legIds.length; i += IN_CHUNK) {
    const part = legIds.slice(i, i + IN_CHUNK);
    const { results } = await db.prepare(`SELECT * FROM supply_observations WHERE obs_id IN (${part.map(() => '?').join(', ')})`).bind(...part).all();
    for (const o of results || []) out.supply.set(o.obs_id, o);
  }
  return out;
}

/**
 * Why a complete build must not be published, or null: every ranked row must
 * reconcile with the stored observations its inputs cite (same subject, cap
 * recomputed equal to cap_value; see reconcileSnapshot). An incomplete build
 * is never public and is not checked. Amounted netting legs (#164) are
 * subtracted from the cited gross supply; see applyNetting in cohort-selection.js.
 */
async function reconcileBreach(db, built) {
  if (!built.header.complete) return null;
  const report = reconcileSnapshot({ header: built.header, rows: built.rows, observations: await loadCitedObservations(db, built.rows) });
  if (report.ok) return null;
  return {
    result: 'rejected-unreconciled', ranked: report.ranked, reconciled: report.reconciled, unreconciled: report.unreconciled,
    reason: `${report.unreconciled.length} ranked row(s) do not reconcile with the observations they cite`,
  };
}

/**
 * A build that cites its selection version needs somewhere to keep it: stored
 * without it, the snapshot would never verify against its own hash.
 */
async function storageBreach(db, built) {
  if (built.header.selection_version == null) return null;
  const { results } = await db.prepare("SELECT name FROM pragma_table_info('rank_snapshots')").all();
  if (results.some((r) => r.name === 'selection_version')) return null;
  return { result: 'rejected-storage', reason: 'rank_snapshots has no selection_version column yet (migration 0077 not applied)' };
}

async function latestRevision(db, cohort_id, snapshot_at) {
  return db.prepare(
    `SELECT snapshot_id, revision, status, content_hash FROM rank_snapshots
      WHERE cohort_id = ? AND snapshot_at = ? ORDER BY revision DESC LIMIT 1`,
  ).bind(cohort_id, snapshot_at).first();
}

/**
 * Write a built snapshot. Publishes when the crawl was complete, else stores
 * it as 'incomplete' (never public). Idempotent: an identical rebuild is a
 * no-op; a different rebuild of a published snapshot is refused (use restate).
 * An incomplete earlier attempt for the same time is followed by a revision.
 * A build whose rows or header no longer match its content_hash is refused
 * as 'rejected-integrity' and writes nothing. A complete build with a ranked
 * row that does not reconcile with the stored observations it cites is
 * refused as 'rejected-unreconciled' and writes nothing (#589).
 * `reconcile: false` skips that check; it is for builds from declared inputs
 * that were never stored (fixtures, replays of archives), not for the
 * publishing job.
 */
export async function persistSnapshot(db, built, { now = new Date().toISOString(), reconcile = true } = {}) {
  const breach = await sealBreach(built) || await storageBreach(db, built) || (reconcile !== false ? await reconcileBreach(db, built) : null);
  if (breach) return breach;
  const { cohort_id, snapshot_at } = built.header;
  const prev = await latestRevision(db, cohort_id, snapshot_at);
  if (prev && prev.content_hash === built.header.content_hash) {
    return { result: 'no-op', snapshot_id: prev.snapshot_id, status: prev.status };
  }
  if (prev && prev.status !== 'incomplete' && prev.status !== 'failed') {
    return { result: 'rejected-conflict', snapshot_id: prev.snapshot_id,
      reason: 'a frozen snapshot exists for this cohort and time; corrections go through restate' };
  }
  const revision = prev ? prev.revision + 1 : 1;
  const note = prev ? `rebuild after ${prev.status} attempt ${prev.snapshot_id}` : null;
  const { id, stmts } = insertStatements(db, built, { revision, supersedes: prev?.snapshot_id, note, now });
  if (prev) {
    stmts.push(db.prepare('UPDATE rank_snapshots SET superseded_by = ? WHERE snapshot_id = ?').bind(id, prev.snapshot_id));
  }
  await db.batch(stmts);
  return { result: 'applied', snapshot_id: id, status: built.header.complete ? 'published' : 'incomplete' };
}

/**
 * Restate a published snapshot: a new revision linked to the original, with a
 * note (#158). The original keeps its rows and hash and is marked 'restated'.
 * The restating build is checked against its content_hash like any other.
 * `now` may not lie before the original's publication: a correction dated
 * earlier would change what a read of the past says was public then.
 */
export async function restateSnapshot(db, originalId, built, { note, now = new Date().toISOString(), reconcile = true } = {}) {
  if (typeof note !== 'string' || !note.trim()) return { result: 'rejected-missing-evidence', reason: 'restatement note required' };
  const breach = await sealBreach(built) || await storageBreach(db, built) || (reconcile !== false ? await reconcileBreach(db, built) : null);
  if (breach) return breach;
  const orig = await db.prepare('SELECT * FROM rank_snapshots WHERE snapshot_id = ?').bind(originalId).first();
  if (!orig) return { result: 'rejected-missing-evidence', reason: 'no such snapshot' };
  if (orig.superseded_by) {
    const cur = await db.prepare('SELECT content_hash FROM rank_snapshots WHERE snapshot_id = ?').bind(orig.superseded_by).first();
    if (cur?.content_hash === built.header.content_hash) return { result: 'no-op', snapshot_id: orig.superseded_by };
    return { result: 'rejected-conflict', reason: `already restated by ${orig.superseded_by}; restate that revision` };
  }
  if (orig.status !== 'published' && orig.status !== 'superseded') {
    return { result: 'rejected-conflict', reason: `cannot restate a ${orig.status} snapshot` };
  }
  if (!(Date.parse(now) >= Date.parse(orig.published_at))) {
    return { result: 'rejected-conflict', reason: 'a restatement cannot be published before the revision it corrects' };
  }
  if (built.header.cohort_id !== orig.cohort_id || built.header.snapshot_at !== orig.snapshot_at) {
    return { result: 'rejected-conflict', reason: 'a restatement keeps the cohort and snapshot time' };
  }
  if (!built.header.complete) return { result: 'rejected-conflict', reason: 'restatement build is incomplete' };
  if (built.header.content_hash === orig.content_hash) return { result: 'no-op', snapshot_id: originalId };
  const top = await latestRevision(db, orig.cohort_id, orig.snapshot_at);
  const { id, stmts } = insertStatements(db, built, { revision: top.revision + 1, supersedes: originalId, note, now });
  stmts.push(db.prepare(
    `UPDATE rank_snapshots SET status = 'restated', superseded_by = ? WHERE snapshot_id = ?`,
  ).bind(id, originalId));
  await db.batch(stmts);
  return { result: 'applied', snapshot_id: id, supersedes: originalId };
}

/** Read a stored snapshot back in builder shape, and verify its hash. */
export async function loadSnapshot(db, snapshotIdValue) {
  const h = await db.prepare('SELECT * FROM rank_snapshots WHERE snapshot_id = ?').bind(snapshotIdValue).first();
  if (!h) return null;
  const { results } = await db.prepare(
    'SELECT * FROM rank_snapshot_rows WHERE snapshot_id = ?',
  ).bind(snapshotIdValue).all();
  const rows = results.map((r) => ({
    subject_type: r.subject_type, subject_id: r.subject_id, row_status: r.row_status, rank: r.rank,
    reason: r.reason, cap_status: r.cap_status, cap_value: r.cap_value, cap_exact: r.cap_exact,
    inputs: JSON.parse(r.inputs),
  }));
  rows.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity)
    || compareBytes(a.subject_type, b.subject_type) || compareBytes(a.subject_id, b.subject_id));
  const header = {
    ...h,
    tie_policy: JSON.parse(h.tie_policy),
    coverage: h.coverage === null ? null : JSON.parse(h.coverage),
    complete: h.status !== 'incomplete',
  };
  const recomputed = await contentHash(header, rows);
  return { header, rows, hash_verified: recomputed === h.content_hash };
}

/**
 * The cohort's current snapshot: the latest published (not incomplete,
 * failed or restated) snapshot time, labelled with its age.
 *   fresh | stale (older than budgetSeconds) | none-yet
 */
export async function currentSnapshot(db, cohort_id, { now = new Date().toISOString(), budgetSeconds } = {}) {
  const row = await db.prepare(
    `SELECT snapshot_id, snapshot_at, revision FROM rank_snapshots
      WHERE cohort_id = ? AND status = 'published'
      ORDER BY snapshot_at DESC, revision DESC LIMIT 1`,
  ).bind(cohort_id).first();
  if (!row) return { state: 'none-yet', snapshot_id: null, age_seconds: null };
  const age = Math.floor((Date.parse(now) - Date.parse(row.snapshot_at)) / 1000);
  const stale = Number.isFinite(budgetSeconds) && age > budgetSeconds;
  return { state: stale ? 'stale' : 'fresh', snapshot_id: row.snapshot_id, snapshot_at: row.snapshot_at, age_seconds: age };
}

/**
 * Replay: rebuild from archived inputs and compare with the archived hash.
 * archive = { input, header: { content_hash, ... }, rows? }
 *
 * When the archive carries rows, they are checked too: the archived header
 * and rows must themselves hash to the archived content_hash. Unchanged
 * inputs do not vouch for a changed stored row. Without rows only the
 * rebuild is compared.
 *   - Rows may be in builder shape or as stored (`inputs` as JSON text).
 *   - A header field the archive leaves out is taken from the rebuild, so a
 *     header holding only the hash can still be checked. That is sound only
 *     when the rebuild matched. When it did not, the borrowed fields are not
 *     the archived ones and the stored rows cannot be judged: rows_consistent
 *     is null and header_missing lists the fields the archive lacks.
 *
 * Returns match (both checks), rebuild_match, rows_consistent (null when the
 * archive has no rows or they could not be checked), header_missing,
 * expected, actual, stored_hash, diff and rebuilt.
 */
export async function replaySnapshot(archive) {
  const rebuilt = await buildSnapshot(archive.input);
  const expected = archive.header?.content_hash;
  const rebuild_match = rebuilt.header.content_hash === expected;
  const archived = archive.rows ? { header: { ...rebuilt.header, ...archive.header }, rows: archive.rows.map(builderRow) } : null;
  const header_missing = archived ? [...HASHED_HEADER_FIELDS, ...OPTIONAL_HEADER_FIELDS.filter((f) => rebuilt.header[f] !== null)]
    .filter((f) => archive.header?.[f] === undefined) : [];
  const checkable = archived && (rebuild_match || !header_missing.length);
  const stored_hash = checkable ? await contentHash(archived.header, archived.rows) : null;
  const rows_consistent = checkable ? stored_hash === expected : null;
  const match = rebuild_match && rows_consistent !== false;
  const diff = match || !archived ? null : diffSnapshots(archived, rebuilt);
  return { match, rebuild_match, rows_consistent, header_missing, expected, actual: rebuilt.header.content_hash, stored_hash, diff, rebuilt };
}

// A row as rank_snapshot_rows holds it carries `inputs` as JSON text. Text
// that does not parse is left as it is, so the row is reported as changed.
function builderRow(r) {
  if (typeof r.inputs !== 'string') return r;
  try { return { ...r, inputs: JSON.parse(r.inputs) }; } catch { return r; }
}
