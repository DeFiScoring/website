// worker/lib/registry.js
// ----------------------------------------------------------------------------
// Typed read/write helpers for the asset registry (issue #150; contract
// docs/data-contracts/registry.md; tables in migrations/0018_registry.sql).
//
// Rules this module keeps, on top of the triggers in the migration:
//   - Every write carries provenance and a reason and is paired with a
//     registry_events row in the same batch. A write without them is
//     rejected before SQL runs.
//   - Rows are closed (valid_to, closed_at), never deleted or rewritten.
//   - Natural keys and canonical IDs come from worker/lib/ids.js.
//   - Ratios are exact decimal strings, never floats.
//   - If the tables are absent (a new Worker against an old schema), reads
//     answer { status: 'unavailable' } instead of throwing (rule from #82).
// Lifecycle operations (rename, migrate, redenominate, …) build on these in
// #152; the provider crosswalk in #154.
// ----------------------------------------------------------------------------

import { parseId, normalizeDeployment, PARSE_STATUS } from './ids.js';

export const REGISTRY_CONTRACT_VERSION = '1.0.0';

export const REGISTRY_TABLES = Object.freeze([
  'registry_entities', 'registry_assets', 'registry_deployments',
  'registry_relationships', 'registry_names', 'registry_labels',
  'registry_control_facets', 'registry_identifier_mappings', 'registry_events',
]);

export const PROVENANCE_COLUMNS = Object.freeze([
  'source_ref', 'observed_at', 'recorded_at', 'recorded_by', 'evidence_locator', 'evidence_hash',
]);

export const RELATIONSHIP_KINDS = Object.freeze([
  'issued_by', 'underlying_of', 'wraps', 'bridged_from', 'receipt_of',
  'migrated_to', 'redenominated_to', 'merged_into', 'split_into', 'custodied_by',
]);

export const ENTITY_KINDS = Object.freeze(['issuer', 'custodian', 'bridge_operator', 'marketplace', 'protocol_operator', 'other']);
export const ASSET_STATUSES = Object.freeze(['candidate', 'active', 'delisted', 'migrated', 'redenominated', 'merged', 'retired']);
export const DEPLOYMENT_STATUSES = Object.freeze(['provisional', 'active', 'deprecated', 'withdrawn']);

// Which closable tables carry a `state`, and what closing sets it to.
const CLOSE_STATE = Object.freeze({
  registry_relationships: 'closed',
  registry_names: 'closed',
  registry_identifier_mappings: 'closed',
  registry_labels: 'expired',
  registry_control_facets: null,
  registry_entities: null,
  registry_assets: null,
  registry_deployments: null,
});

const TOKEN_STANDARD_BY_NAMESPACE = Object.freeze({
  erc20: 'erc20', erc721: 'erc721', erc1155: 'erc1155', token: 'spl', slip44: 'native',
});

export class RegistryError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const DECIMAL_RE = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;
/** Exact non-negative decimal string: no exponent, sign, or leading zeros. */
export function isDecimalString(s) {
  return typeof s === 'string' && DECIMAL_RE.test(s);
}

const HASH_RE = /^[0-9a-f]{64}$/;
const isMs = (v) => Number.isSafeInteger(v) && v >= 0;

/** Throws RegistryError('MISSING_PROVENANCE') unless every field is present. */
export function validateProvenance(p) {
  const missing = [];
  if (!p || typeof p !== 'object') throw new RegistryError('MISSING_PROVENANCE', 'provenance required');
  if (!p.sourceRef) missing.push('sourceRef');
  if (!isMs(p.observedAt)) missing.push('observedAt');
  if (!isMs(p.recordedAt)) missing.push('recordedAt');
  if (!p.recordedBy) missing.push('recordedBy');
  if (!p.evidenceLocator) missing.push('evidenceLocator');
  if (p.evidenceHash != null && !HASH_RE.test(p.evidenceHash)) missing.push('evidenceHash (64 lower-case hex)');
  if (missing.length) throw new RegistryError('MISSING_PROVENANCE', `provenance missing or invalid: ${missing.join(', ')}`);
  return p;
}

function validateEvent(ev) {
  if (!ev || typeof ev.reason !== 'string' || !ev.reason.trim()) {
    throw new RegistryError('MISSING_REASON', 'every registry write needs a reason');
  }
  return ev;
}

const provValues = (p) => [p.sourceRef, p.observedAt, p.recordedAt, p.recordedBy, p.evidenceLocator, p.evidenceHash ?? null];
const PROV_SQL = PROVENANCE_COLUMNS.join(', ');
const PROV_QS = PROVENANCE_COLUMNS.map(() => '?').join(', ');

function requireId(id, ...kinds) {
  const p = parseId(id);
  if (p.status !== PARSE_STATUS.valid || (kinds.length && !kinds.includes(p.kind))) {
    throw new RegistryError('BAD_ID', `expected a canonical ${kinds.join('/') || 'id'}, got ${id}`);
  }
  return p.id;
}

/**
 * True when the registry tables exist in this database. The statement names
 * every table, so it fails when one is missing. It looks up a row id no table
 * has, with LIMIT 0, so it scans nothing.
 * Asking sqlite_master instead reads the whole schema (about 435 rows) on
 * every public request (#157).
 */
export async function registryAvailable(db) {
  try {
    await db.prepare(`SELECT 1 FROM ${REGISTRY_TABLES.join(', ')} WHERE ${REGISTRY_TABLES.map((t) => `${t}.rowid = 0`).join(' AND ')} LIMIT 0`).first();
    return true;
  } catch { return false; }
}

async function eventExists(db, key) {
  if (!key) return false;
  const row = await db.prepare('SELECT 1 AS x FROM registry_events WHERE event_key = ?').bind(key).first();
  return !!row;
}

function eventStmt(db, { op, subjectId, table, rowRef, reason, before = null, after = null, eventKey }, prov) {
  const key = eventKey || `${op}:${table}:${rowRef ?? 'new'}:${prov.recordedAt}:${Math.random().toString(36).slice(2)}`;
  // rowRef === null → the row just inserted into an AUTOINCREMENT table.
  const rowRefSql = rowRef == null ? 'CAST(last_insert_rowid() AS TEXT)' : '?';
  const binds = [key, op, subjectId, table];
  if (rowRef != null) binds.push(String(rowRef));
  binds.push(reason, before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after), ...provValues(prov));
  return db.prepare(
    `INSERT INTO registry_events (event_key, op, subject_id, table_name, row_ref, reason, before_json, after_json, ${PROV_SQL})
     VALUES (?, ?, ?, ?, ${rowRefSql}, ?, ?, ?, ${PROV_QS})`).bind(...binds);
}

function classify(err) {
  const m = String(err && err.message || err);
  if (/cas_conflict/.test(m)) return { status: 'rejected-conflict', error: 'the registry changed while this was prepared; nothing was stored; read again and retry' };
  if (/UNIQUE|constraint|CHECK|FOREIGN KEY|immutable|never deleted|append-only/i.test(m)) {
    return { status: 'rejected-conflict', error: m };
  }
  throw err;
}

async function write(db, rowStmt, event, prov) {
  if (await eventExists(db, event.eventKey)) return { status: 'no-op' };
  try {
    await db.batch([rowStmt, eventStmt(db, event, prov)]);
  } catch (e) { return classify(e); }
  return { status: 'applied' };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export async function createEntity(db, { id, kind, validFrom }, prov, ev) {
  validateProvenance(prov); validateEvent(ev);
  id = requireId(id, 'entity');
  if (!ENTITY_KINDS.includes(kind)) throw new RegistryError('BAD_VALUE', `entity kind ${kind}`);
  const stmt = db.prepare(
    `INSERT INTO registry_entities (id, kind, valid_from, ${PROV_SQL}) VALUES (?, ?, ?, ${PROV_QS})`)
    .bind(id, kind, validFrom ?? prov.observedAt, ...provValues(prov));
  const r = await write(db, stmt, { op: 'create-entity', subjectId: id, table: 'registry_entities', rowRef: id, after: { kind }, ...ev }, prov);
  return { ...r, id };
}

export async function createAsset(db, { id, status = 'candidate', validFrom }, prov, ev) {
  validateProvenance(prov); validateEvent(ev);
  id = requireId(id, 'asset', 'collection');
  if (!ASSET_STATUSES.includes(status)) throw new RegistryError('BAD_VALUE', `asset status ${status}`);
  const assetKind = id.startsWith('ast_') ? 'fungible' : 'nft_collection';
  const stmt = db.prepare(
    `INSERT INTO registry_assets (id, asset_kind, status, valid_from, ${PROV_SQL}) VALUES (?, ?, ?, ?, ${PROV_QS})`)
    .bind(id, assetKind, status, validFrom ?? prov.observedAt, ...provValues(prov));
  const r = await write(db, stmt, { op: 'create-asset', subjectId: id, table: 'registry_assets', rowRef: id, after: { assetKind, status }, ...ev }, prov);
  return { ...r, id };
}

/**
 * One native asset per chain (docs/data-contracts/identifiers.md): a second coin type on the same chain
 * would be a second key for the same thing. `n` is a normalizeDeployment() result; `exceptId` is a deployment
 * the caller is closing.
 */
const OTHER_NATIVE_SQL = `SELECT natural_key FROM registry_deployments
    WHERE chain_namespace = ? AND chain_reference = ? AND asset_namespace = 'slip44' AND natural_key <> ? AND id <> ? AND valid_to IS NULL LIMIT 1`;
async function otherNative(db, n, exceptId = '') {
  if (n.parts?.assetNamespace !== 'slip44') return null;
  const binds = [n.parts.chainNamespace, n.parts.chainReference, n.key, exceptId];
  const row = await db.prepare(OTHER_NATIVE_SQL).bind(...binds).first();
  return { key: row?.natural_key ?? null, sql: OTHER_NATIVE_SQL, binds };
}

/**
 * Add a chain deployment. `deployment` holds the natural-key parts (any
 * accepted spelling); the stored key is the normalized one.
 */
export async function addDeployment(db, deployment, prov, ev) {
  validateProvenance(prov); validateEvent(ev);
  const id = requireId(deployment.id, 'deployment');
  const assetId = requireId(deployment.assetId, 'asset', 'collection');
  const n = normalizeDeployment(deployment);
  if (n.status !== PARSE_STATUS.valid) throw new RegistryError('BAD_NATURAL_KEY', `natural key ${n.status}`);
  const standard = TOKEN_STANDARD_BY_NAMESPACE[n.parts.assetNamespace];
  const native = await otherNative(db, n);
  if (native?.key) throw new RegistryError('NATIVE_EXISTS', `this chain's native asset is already recorded as ${native.key}`);
  const decimals = deployment.decimals == null ? null : Number(deployment.decimals);
  if (decimals != null && !(Number.isInteger(decimals) && decimals >= 0 && decimals <= 255)) {
    throw new RegistryError('BAD_VALUE', 'decimals must be an integer 0–255 or null');
  }
  const provisional = deployment.provisional ? 1 : 0;
  const status = deployment.status || (provisional ? 'provisional' : 'active');
  const stmt = db.prepare(
    `INSERT INTO registry_deployments (id, asset_id, natural_key, chain_namespace, chain_reference,
       asset_namespace, asset_reference, token_standard, decimals, first_seen_ref, provisional, status,
       valid_from, ${PROV_SQL})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${PROV_QS})`)
    .bind(id, assetId, n.key, n.parts.chainNamespace, n.parts.chainReference, n.parts.assetNamespace,
      n.parts.assetReference, standard, decimals, deployment.firstSeenRef ?? null, provisional, status,
      deployment.validFrom ?? prov.observedAt, ...provValues(prov));
  const r = await write(db, stmt, { op: 'add-deployment', subjectId: assetId, table: 'registry_deployments', rowRef: id, after: { id, naturalKey: n.key }, ...ev }, prov);
  return { ...r, id, naturalKey: n.key };
}

export async function addRelationship(db, { kind, fromId, toId, ratio = null, validFrom }, prov, ev) {
  validateProvenance(prov); validateEvent(ev);
  if (!RELATIONSHIP_KINDS.includes(kind)) throw new RegistryError('BAD_VALUE', `relationship kind ${kind}`);
  fromId = requireId(fromId); toId = requireId(toId);
  if (ratio != null && !isDecimalString(ratio)) {
    throw new RegistryError('BAD_VALUE', 'ratio must be an exact decimal string (no floats, exponents or signs)');
  }
  const stmt = db.prepare(
    `INSERT INTO registry_relationships (kind, from_id, to_id, ratio, valid_from, ${PROV_SQL})
     VALUES (?, ?, ?, ?, ?, ${PROV_QS})`)
    .bind(kind, fromId, toId, ratio, validFrom ?? prov.observedAt, ...provValues(prov));
  return write(db, stmt, { op: 'add-relationship', subjectId: fromId, table: 'registry_relationships', rowRef: null, after: { kind, fromId, toId, ratio }, ...ev }, prov);
}

export async function addName(db, { subjectId, nameKind, value, validFrom }, prov, ev) {
  validateProvenance(prov); validateEvent(ev);
  subjectId = requireId(subjectId);
  const stmt = db.prepare(
    `INSERT INTO registry_names (subject_id, name_kind, value, valid_from, ${PROV_SQL}) VALUES (?, ?, ?, ?, ${PROV_QS})`)
    .bind(subjectId, nameKind, String(value ?? ''), validFrom ?? prov.observedAt, ...provValues(prov));
  return write(db, stmt, { op: 'add-name', subjectId, table: 'registry_names', rowRef: null, after: { nameKind, value }, ...ev }, prov);
}

export const MAPPING_METHODS = Object.freeze(['contract-exact', 'steward', 'provider-declared']);
export const PROVIDER_ID_KINDS = Object.freeze(['asset', 'chain', 'protocol', 'collection', 'deployment']);

/**
 * Provider id → canonical id (#154). Only an exact contract/native-identifier
 * match, a steward decision or the provider's own declaration of a contract
 * may create one, never a ticker or name match (#155). A second current
 * mapping for the same provider id is rejected by a unique index; several
 * provider ids may map to one subject.
 */
export async function addMapping(db, { provider, providerIdKind = 'asset', providerId, subjectId, method, confidence = 'high', validFrom }, prov, ev) {
  validateProvenance(prov); validateEvent(ev);
  subjectId = requireId(subjectId);
  if (!MAPPING_METHODS.includes(method)) {
    throw new RegistryError('BAD_VALUE', `mapping method ${method}: only ${MAPPING_METHODS.join(', ')}`);
  }
  if (!PROVIDER_ID_KINDS.includes(providerIdKind)) throw new RegistryError('BAD_VALUE', `provider id kind ${providerIdKind}`);
  const stmt = db.prepare(
    `INSERT INTO registry_identifier_mappings (provider, provider_id_kind, provider_id, subject_id, method, confidence, valid_from, ${PROV_SQL})
     VALUES (?, ?, ?, ?, ?, ?, ?, ${PROV_QS})`)
    .bind(provider, providerIdKind, String(providerId), subjectId, method, confidence, validFrom ?? prov.observedAt, ...provValues(prov));
  return write(db, stmt, { op: 'add-mapping', subjectId, table: 'registry_identifier_mappings', rowRef: null, after: { provider, providerId, method }, ...ev }, prov);
}

/**
 * Close a row: set valid_to (valid time) and closed_at (= prov.recordedAt).
 * A row can be closed once; closing a closed row is rejected.
 */
export async function closeRow(db, table, rowId, { validTo }, prov, ev) {
  validateProvenance(prov); validateEvent(ev);
  if (!(table in CLOSE_STATE)) throw new RegistryError('BAD_TABLE', `not a closable registry table: ${table}`);
  if (!isMs(validTo)) throw new RegistryError('BAD_VALUE', 'validTo must be unix ms');
  const row = await db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(rowId).first();
  if (!row) return { status: 'not-found' };
  if (row.valid_to != null) return { status: 'rejected-conflict', error: `${table} row ${rowId} is already closed` };
  const state = CLOSE_STATE[table];
  const subjectId = row.subject_id || row.from_id || row.asset_id || row.id;
  const stmt = db.prepare(
    `UPDATE ${table} SET valid_to = ?, closed_at = ?${state ? ', state = ?' : ''} WHERE id = ? AND valid_to IS NULL`)
    .bind(...[validTo, prov.recordedAt, ...(state ? [state] : []), rowId]);
  return write(db, stmt, {
    op: 'close', subjectId, table, rowRef: rowId,
    before: { valid_to: null }, after: { valid_to: validTo, closed_at: prov.recordedAt }, ...ev,
  }, prov);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

// Bitemporal as-of predicate. `asOf` is valid time (was it true then?);
// `knownAt` is recorded time (what had the registry recorded by then?). A row
// closed after `knownAt` is treated as still open at `knownAt`.
const AS_OF_SQL = `valid_from <= ? AND recorded_at <= ?
  AND (valid_to IS NULL OR valid_to > ? OR closed_at > ?)`;
const asOfBinds = (asOf, knownAt) => [asOf, knownAt, asOf, knownAt];
/**
 * A row as this registry knew it at `knownAt`. Rows are closed in place, so a
 * closure recorded later is already in the stored row; a read of the past must
 * not show it. A closed name, edge or mapping was `current` until then.
 */
export const asKnown = (row, knownAt) => (row.closed_at != null && row.closed_at > knownAt
  ? { ...row, valid_to: null, closed_at: null, ...(row.state === 'closed' ? { state: 'current' } : {}) } : row);

/**
 * What was recorded about a deployment after the one time this binds: 2 = it was
 * still provisional then, 1 = it was withdrawn later, 0 = neither. Both change a
 * column that carries no date of its own (`closed_at` can be the earlier date of
 * a migration), so when it happened is in the event.
 */
const LATER_SQL = `COALESCE((SELECT MAX(CASE e.op WHEN 'finalize-deployment' THEN 2 ELSE 1 END) FROM registry_events e
  WHERE e.subject_id = registry_deployments.asset_id AND e.table_name = 'registry_deployments' AND e.row_ref = registry_deployments.id
    AND e.op IN ('finalize-deployment', 'withdraw-deployment') AND e.recorded_at > ?), 0)`;
/**
 * SQL for a deployment that may be published, as known at the one time it binds:
 * final by then, and not withdrawn by then. A withdrawn deployment never held (a
 * reorganised block), so it goes as soon as that is known, and not before.
 */
const PUBLISHED_SQL = `provisional = 0 AND ${LATER_SQL} = (status = 'withdrawn')`;
/** A row PUBLISHED_SQL let through, with the status it had then: active until closed, deprecated until withdrawn. */
export const deploymentAsKnown = (row, knownAt) => {
  const r = asKnown(row, knownAt);
  return r.closed_at == null && row.closed_at != null ? { ...r, status: r.provisional ? 'provisional' : 'active' }
    : r.status === 'withdrawn' ? { ...r, status: 'deprecated' } : r;
};
const times = (o = {}) => ({
  asOf: o.asOf ?? Date.now(),
  knownAt: o.knownAt ?? Number.MAX_SAFE_INTEGER,
});

/** Resolve a deployment by chain + contract (any accepted spelling). */
export async function resolveDeployment(db, parts) {
  if (!(await registryAvailable(db))) return { status: 'unavailable' };
  const n = normalizeDeployment(parts);
  if (n.status !== PARSE_STATUS.valid) return { status: n.status };
  const row = await db.prepare('SELECT * FROM registry_deployments WHERE natural_key = ?').bind(n.key).first();
  return row ? { status: 'resolved', deployment: row } : { status: 'not-found', naturalKey: n.key };
}

/** Deployments of an asset valid at `asOf` (and recorded by `knownAt`). */
export async function listDeployments(db, assetId, opts) {
  if (!(await registryAvailable(db))) return { status: 'unavailable', deployments: [] };
  const { asOf, knownAt } = times(opts);
  const { results } = await db.prepare(
    `SELECT * FROM registry_deployments WHERE asset_id = ? AND ${AS_OF_SQL} ORDER BY valid_from, id`)
    .bind(assetId, ...asOfBinds(asOf, knownAt)).all();
  return { status: 'ok', deployments: results };
}

/** Relationship edges touching `subjectId` (either end) at `asOf`. */
export async function relationshipsAsOf(db, subjectId, opts) {
  if (!(await registryAvailable(db))) return { status: 'unavailable', relationships: [] };
  const { asOf, knownAt } = times(opts);
  const { results } = await db.prepare(
    `SELECT * FROM registry_relationships WHERE (from_id = ? OR to_id = ?) AND state <> 'disputed' AND ${AS_OF_SQL}
     ORDER BY kind, from_id, to_id, id`)
    .bind(subjectId, subjectId, ...asOfBinds(asOf, knownAt)).all();
  return { status: 'ok', relationships: results.map((r) => asKnown(r, knownAt)) };
}

// Building blocks for multi-row operations (worker/lib/registry-lifecycle.js).
export const _internals = {
  AS_OF_SQL, asOfBinds, LATER_SQL, PUBLISHED_SQL, asKnown, deploymentAsKnown, times, eventStmt, eventExists, provValues, PROV_SQL, PROV_QS, classify,
  requireId, validateEvent, TOKEN_STANDARD_BY_NAMESPACE, otherNative,
};
