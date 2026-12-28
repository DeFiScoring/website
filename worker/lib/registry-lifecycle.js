// worker/lib/registry-lifecycle.js
// ----------------------------------------------------------------------------
// Registry lifecycle (issue #152): atomic, append-only operations on the
// tables from #150, plus tombstone-aware, bitemporal resolution.
//
// Each operation:
//   - needs a reason and an evidence reference, or it returns
//     `rejected-missing-evidence` and writes nothing;
//   - needs an `eventKey`. Replaying an applied key is a `no-op`, so an
//     event log can be re-ingested safely;
//   - writes every row change plus one registry_events row per change in a
//     single batch (one transaction in D1);
//   - checks in that batch that every row it decided from is still as it was
//     read. Of two changes prepared from the same state, one is stored and
//     the other is a `rejected-conflict` (batch_guards, migration 0035);
//   - never deletes a row and never edits an identity column. The triggers in
//     migrations/0018_registry.sql refuse that, so a bug here fails loudly.
//
// Results: applied | rejected-conflict | rejected-missing-evidence | no-op.
// Resolution: resolved | resolved-historical | tombstoned | ambiguous |
//             provisional | not-found | unavailable.
// ----------------------------------------------------------------------------

import { mintId, normalizeDeployment, PARSE_STATUS } from './ids.js';
import {
  RegistryError, validateProvenance, isDecimalString, registryAvailable, addMapping, _internals as R,
} from './registry.js';
import { classify, validateLabel } from './classification.js';
import { prepareSupply } from './observations.js';

export const OP_RESULT = Object.freeze({
  applied: 'applied', conflict: 'rejected-conflict', missingEvidence: 'rejected-missing-evidence', noop: 'no-op',
});

class Conflict extends Error {}
const conflict = (msg) => { throw new Conflict(msg); };

// ---------------------------------------------------------------------------
// Operation runner
// ---------------------------------------------------------------------------

async function runOp(db, ev, prov, build) {
  if (!ev || typeof ev.reason !== 'string' || !ev.reason.trim()) {
    return { status: OP_RESULT.missingEvidence, missing: 'reason' };
  }
  try { validateProvenance(prov); } catch (e) {
    return { status: OP_RESULT.missingEvidence, missing: 'evidence', error: e.message };
  }
  if (!ev.eventKey) throw new RegistryError('MISSING_EVENT_KEY', 'lifecycle operations need an eventKey');
  if (await R.eventExists(db, ev.eventKey)) return { status: OP_RESULT.noop };
  let steps;
  const checks = []; // still(condition, ...binds): refuse the batch when it no longer holds
  const still = (condition, ...binds) => checks.push(db.prepare(`INSERT INTO batch_guards (ok) SELECT ${condition}`).bind(...binds));
  try { steps = await build(still); } catch (e) {
    if (e instanceof Conflict) return { status: OP_RESULT.conflict, error: e.message };
    throw e;
  }
  const stmts = checks;
  steps.forEach((st, i) => {
    stmts.push(st.stmt);
    stmts.push(R.eventStmt(db, {
      ...st.event, reason: ev.reason, eventKey: i === 0 ? ev.eventKey : `${ev.eventKey}#${i}`,
    }, prov));
  });
  if (ev.plan) return { status: 'ready', statements: stmts, touches: touchedIds(steps) };
  try { await db.batch(stmts); } catch (e) { return R.classify(e); }
  return { status: OP_RESULT.applied };
}

// Every registry id an operation's events name: subjects, rows, both ends of an edge, successors.
function touchedIds(steps) {
  const ids = new Set();
  for (const { event: e } of steps) {
    for (const v of [e.subjectId, e.rowRef, ...Object.values(e.before || {}), ...Object.values(e.after || {})]) {
      if (typeof v === 'string' && /^[a-z]{3}_[0-9a-z]{26}$/.test(v)) ids.add(v);
    }
  }
  return ids;
}

const REPOINTABLE = Object.freeze(['issued_by', 'custodied_by']);
const CORRECTABLE_EDGES = Object.freeze([...REPOINTABLE, 'underlying_of', 'wraps', 'bridged_from', 'receipt_of']);
const one = async (db, sql, ...b) => db.prepare(sql).bind(...b).first();
const all = async (db, sql, ...b) => (await db.prepare(sql).bind(...b).all()).results;
const isMs = (v) => Number.isSafeInteger(v) && v >= 0;
const needTime = (t) => { if (!isMs(t)) throw new RegistryError('BAD_VALUE', 'effectiveAt must be unix ms'); return t; };

// Row builders -----------------------------------------------------------------

function insertAsset(db, id, status, validFrom, prov) {
  const kind = id.startsWith('ast_') ? 'fungible' : 'nft_collection';
  return {
    stmt: db.prepare(`INSERT INTO registry_assets (id, asset_kind, status, valid_from, ${R.PROV_SQL})
      VALUES (?, ?, ?, ?, ${R.PROV_QS})`).bind(id, kind, status, validFrom, ...R.provValues(prov)),
    event: { op: 'create-asset', subjectId: id, table: 'registry_assets', rowRef: id,
      after: { status, effective_at: validFrom } },
  };
}

function insertEdge(db, kind, fromId, toId, ratio, validFrom, prov) {
  return {
    stmt: db.prepare(`INSERT INTO registry_relationships (kind, from_id, to_id, ratio, valid_from, ${R.PROV_SQL})
      VALUES (?, ?, ?, ?, ?, ${R.PROV_QS})`).bind(kind, fromId, toId, ratio, validFrom, ...R.provValues(prov)),
    event: { op: 'add-relationship', subjectId: fromId, table: 'registry_relationships', rowRef: null,
      after: { kind, fromId, toId, ratio, effective_at: validFrom } },
  };
}

// Close an asset (status + successor + valid_to) in one UPDATE.
function endAsset(db, row, status, successorId, at, prov, op) {
  return {
    stmt: db.prepare(`UPDATE registry_assets SET status = ?, successor_id = ?, valid_to = ?, closed_at = ?
      WHERE id = ? AND valid_to IS NULL`).bind(status, successorId, at, prov.recordedAt, row.id),
    event: { op, subjectId: row.id, table: 'registry_assets', rowRef: row.id,
      before: { status: row.status, successor_id: row.successor_id },
      after: { status, successor_id: successorId, effective_at: at } },
  };
}

// A chain has one native asset (identifiers.md), and still has at the write.
async function oneNative(db, still, d, closing) {
  const other = await R.otherNative(db, normalizeDeployment(d), closing);
  if (other?.key) conflict(`this chain's native asset is already recorded as ${other.key}`);
  if (other) still(`NOT EXISTS (${other.sql})`, ...other.binds);
}

function insertDeployment(db, d, assetId, validFrom, prov) {
  const n = normalizeDeployment(d);
  if (n.status !== PARSE_STATUS.valid) throw new RegistryError('BAD_NATURAL_KEY', `natural key ${n.status}`);
  const id = R.requireId(d.id, 'deployment');
  // Phase-one reorganization rule: only a finalized source reference makes a
  // deployment publishable; anything else is provisional.
  const provisional = d.finalized === true && d.firstSeenRef ? 0 : 1;
  const status = provisional ? 'provisional' : 'active';
  return {
    naturalKey: n.key,
    stmt: db.prepare(`INSERT INTO registry_deployments (id, asset_id, natural_key, chain_namespace, chain_reference,
        asset_namespace, asset_reference, token_standard, decimals, first_seen_ref, provisional, status, valid_from, ${R.PROV_SQL})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${R.PROV_QS})`)
      .bind(id, assetId, n.key, n.parts.chainNamespace, n.parts.chainReference, n.parts.assetNamespace,
        n.parts.assetReference, R.TOKEN_STANDARD_BY_NAMESPACE[n.parts.assetNamespace],
        d.decimals ?? null, d.firstSeenRef ?? null, provisional, status, validFrom, ...R.provValues(prov)),
    event: { op: 'add-deployment', subjectId: assetId, table: 'registry_deployments', rowRef: id,
      after: { id, natural_key: n.key, status, effective_at: validFrom } },
  };
}

// What a change was decided from, as conditions the batch checks again.
const sameAsset = (still, row) => still('EXISTS (SELECT 1 FROM registry_assets WHERE id = ? AND status = ? AND valid_to IS NULL)', row.id, row.status);
const sameDeployment = (still, row) => still('EXISTS (SELECT 1 FROM registry_deployments WHERE id = ? AND status = ? AND valid_to IS ?)', row.id, row.status, row.valid_to);
const sameOpenName = (still, subjectId, nameKind, row) => still(
  // The same choice of row as the reads below: an older name recorded later has the higher id.
  '(SELECT id FROM registry_names WHERE subject_id = ? AND name_kind = ? AND valid_to IS NULL ORDER BY valid_from DESC, id DESC LIMIT 1) IS ?', subjectId, nameKind, row?.id ?? null);

async function openAsset(db, id, still) {
  const row = await one(db, 'SELECT * FROM registry_assets WHERE id = ?', R.requireId(id, 'asset', 'collection'));
  if (!row) conflict(`asset ${id} is not registered`);
  if (row.valid_to != null) conflict(`asset ${id} is already closed (${row.status})`);
  sameAsset(still, row);
  return row;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/** Create an asset (lifecycle entry point; same as #150's createAsset, keyed). */
export function createAssetOp(db, { id, status = 'active', effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async () => [insertAsset(db, R.requireId(id, 'asset', 'collection'), status, needTime(effectiveAt), prov)]);
}

/** Ticker or name change. IDs are unchanged; the old name row is closed. */
export function rename(db, { subjectId, nameKind = 'ticker', value, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const id = R.requireId(subjectId);
    const at = needTime(effectiveAt);
    const cur = await one(db, `SELECT * FROM registry_names WHERE subject_id = ? AND name_kind = ? AND valid_to IS NULL
      ORDER BY valid_from DESC, id DESC LIMIT 1`, id, nameKind);
    sameOpenName(still, id, nameKind, cur);
    const steps = [];
    if (cur) {
      if (cur.valid_from > at) conflict('a later name is already recorded; out-of-order renames need a steward correction');
      if (cur.value === value) conflict('name unchanged');
      steps.push({
        stmt: db.prepare(`UPDATE registry_names SET valid_to = ?, closed_at = ?, state = 'closed' WHERE id = ? AND valid_to IS NULL`)
          .bind(at, prov.recordedAt, cur.id),
        event: { op: 'rename', subjectId: id, table: 'registry_names', rowRef: cur.id,
          before: { value: cur.value }, after: { valid_to: at } },
      });
    }
    steps.push({
      stmt: db.prepare(`INSERT INTO registry_names (subject_id, name_kind, value, valid_from, ${R.PROV_SQL})
        VALUES (?, ?, ?, ?, ${R.PROV_QS})`).bind(id, nameKind, String(value), at, ...R.provValues(prov)),
      event: { op: 'rename', subjectId: id, table: 'registry_names', rowRef: null, after: { name_kind: nameKind, value, effective_at: at } },
    });
    return steps;
  });
}

/**
 * Correct a recorded name without rewriting it: the wrong row is closed with
 * a zero-length interval (valid_to = valid_from), and the corrected value is
 * inserted over the same interval. "As known at" a date before the correction
 * still returns the old value.
 */
export function correctName(db, { subjectId, nameKind = 'ticker', value }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const row = await one(db, `SELECT * FROM registry_names WHERE subject_id = ? AND name_kind = ? AND valid_to IS NULL
      ORDER BY valid_from DESC, id DESC LIMIT 1`, R.requireId(subjectId), nameKind);
    if (!row) conflict(`no open ${nameKind} for ${subjectId}`);
    if (row.valid_to != null && row.valid_to === row.valid_from) conflict('row already corrected');
    sameOpenName(still, row.subject_id, row.name_kind, row);
    const steps = [];
    if (row.valid_to == null) {
      steps.push({
        stmt: db.prepare(`UPDATE registry_names SET valid_to = valid_from, closed_at = ?, state = 'closed' WHERE id = ? AND valid_to IS NULL`)
          .bind(prov.recordedAt, row.id),
        event: { op: 'correct', subjectId: row.subject_id, table: 'registry_names', rowRef: row.id, before: { value: row.value }, after: { superseded: true } },
      });
    } else {
      conflict('closed rows are corrected by a steward migration, not in place');
    }
    steps.push({
      stmt: db.prepare(`INSERT INTO registry_names (subject_id, name_kind, value, valid_from, ${R.PROV_SQL})
        VALUES (?, ?, ?, ?, ${R.PROV_QS})`).bind(row.subject_id, row.name_kind, String(value), row.valid_from, ...R.provValues(prov)),
      event: { op: 'correct', subjectId: row.subject_id, table: 'registry_names', rowRef: null, after: { value, corrects: row.id } },
    });
    return steps;
  });
}

/** Multichain issuance: a new deployment of an existing asset. */
export function addDeploymentOp(db, { deployment, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const asset = await openAsset(db, deployment.assetId, still);
    await oneNative(db, still, deployment);
    return [insertDeployment(db, deployment, asset.id, needTime(effectiveAt), prov)];
  });
}

/** Contract migration: new deployment, old one deprecated, migrated_to edge. */
export function migrateContract(db, { fromDeploymentId, to, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const at = needTime(effectiveAt);
    const old = await one(db, 'SELECT * FROM registry_deployments WHERE id = ?', R.requireId(fromDeploymentId, 'deployment'));
    if (!old) conflict(`deployment ${fromDeploymentId} not registered`);
    if (old.valid_to != null) conflict(`deployment ${fromDeploymentId} already ended (${old.status})`);
    if (old.valid_from > at) conflict('migration predates the deployment');
    sameDeployment(still, old);
    await oneNative(db, still, to, old.id);
    const ins = insertDeployment(db, { ...to, finalized: to.finalized ?? true }, to.assetId || old.asset_id, at, prov);
    const newId = R.requireId(to.id, 'deployment');
    return [
      ins,
      {
        stmt: db.prepare(`UPDATE registry_deployments SET status = 'deprecated', valid_to = ?, closed_at = ? WHERE id = ? AND valid_to IS NULL`)
          .bind(at, prov.recordedAt, old.id),
        event: { op: 'migrate-contract', subjectId: old.asset_id, table: 'registry_deployments', rowRef: old.id,
          before: { status: old.status }, after: { status: 'deprecated', effective_at: at, successor: newId } },
      },
      insertEdge(db, 'migrated_to', old.id, newId, null, at, prov),
    ];
  });
}

/**
 * Redenomination at a fixed exact ratio: a successor asset, the old asset
 * closed as `redenominated`, and a ratio edge. Earlier observations are never
 * rescaled in place; readers apply the ratio across the boundary.
 */
export function redenominate(db, { assetId, successorId, ratio, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    if (!isDecimalString(ratio) || /^0(\.0+)?$/.test(ratio)) {
      throw new RegistryError('BAD_VALUE', 'ratio must be a positive exact decimal string');
    }
    const at = needTime(effectiveAt);
    const old = await openAsset(db, assetId, still);
    const succ = R.requireId(successorId, 'asset');
    return [
      insertAsset(db, succ, 'active', at, prov),
      endAsset(db, old, 'redenominated', succ, at, prov, 'redenominate'),
      insertEdge(db, 'redenominated_to', old.id, succ, ratio, at, prov),
    ];
  });
}

/**
 * Delisting: status change only. The asset stays resolvable and is not
 * closed; its current provider mappings are closed at the effective time.
 */
export function delist(db, { assetId, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const at = needTime(effectiveAt);
    const row = await openAsset(db, assetId, still);
    if (row.status === 'delisted') conflict('already delisted');
    const maps = await all(db, `SELECT * FROM registry_identifier_mappings WHERE subject_id = ? AND state = 'current' ORDER BY id`, row.id);
    still(`(SELECT json_group_array(id) FROM (SELECT id FROM registry_identifier_mappings WHERE subject_id = ? AND state = 'current' ORDER BY id)) = ?`,
      row.id, JSON.stringify(maps.map((m) => m.id)));
    return [
      {
        stmt: db.prepare(`UPDATE registry_assets SET status = 'delisted' WHERE id = ?`).bind(row.id),
        event: { op: 'delist', subjectId: row.id, table: 'registry_assets', rowRef: row.id,
          before: { status: row.status }, after: { status: 'delisted', effective_at: at } },
      },
      ...maps.map((m) => ({
        stmt: db.prepare(`UPDATE registry_identifier_mappings SET valid_to = ?, closed_at = ?, state = 'closed' WHERE id = ? AND valid_to IS NULL`)
          .bind(Math.max(at, m.valid_from), prov.recordedAt, m.id),
        event: { op: 'delist', subjectId: row.id, table: 'registry_identifier_mappings', rowRef: m.id,
          before: { state: 'current' }, after: { state: 'closed', effective_at: at } },
      })),
    ];
  });
}

/**
 * Listed again after a delisting. Status only: the provider mappings that the
 * delisting closed stay closed, and come back when a steward accepts them from a
 * newer listing (crosswalk-apply.js).
 */
export function relist(db, { assetId, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const at = needTime(effectiveAt);
    const row = await openAsset(db, assetId, still);
    if (row.status !== 'delisted') conflict(`asset ${row.id} is ${row.status}, not delisted`);
    const last = (await assetStatusAt(db, row, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)).at;
    if (at < last) conflict('relisting predates the delisting');
    return [{
      stmt: db.prepare(`UPDATE registry_assets SET status = 'active' WHERE id = ? AND status = 'delisted'`).bind(row.id),
      event: { op: 'relist', subjectId: row.id, table: 'registry_assets', rowRef: row.id,
        before: { status: 'delisted' }, after: { status: 'active', effective_at: at } },
    }];
  });
}

/**
 * End a row at `effectiveAt`; without it the row was wrong from the start and is
 * closed with a zero-length interval, so it never held once that is known. Returns
 * the valid time from which a replacement holds.
 */
const endOf = (row, effectiveAt) => {
  if (effectiveAt == null) return row.valid_from;
  if (needTime(effectiveAt) < row.valid_from) conflict('effectiveAt is before the row began');
  return effectiveAt;
};

/**
 * A provider id mapped to the wrong subject: the current mapping is closed and,
 * when `subjectId` is given, one to the right subject opened by the steward.
 */
export function correctMapping(db, { provider, providerIdKind = 'asset', providerId, subjectId = null, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const row = await one(db, `SELECT * FROM registry_identifier_mappings WHERE provider = ? AND provider_id_kind = ? AND provider_id = ?
      AND valid_to IS NULL ORDER BY (state = 'current') DESC, id DESC LIMIT 1`, provider, providerIdKind, String(providerId));
    if (!row) conflict(`no open mapping for ${provider} ${providerIdKind} ${providerId}`);
    const next = subjectId == null ? null : R.requireId(subjectId);
    if (next === row.subject_id) conflict('the mapping already names this subject');
    const table = { ast: 'registry_assets', col: 'registry_assets', dep: 'registry_deployments', ent: 'registry_entities' }[next?.slice(0, 3)];
    if (table && !(await one(db, `SELECT id FROM ${table} WHERE id = ?`, next))) conflict(`${next} is not registered`);
    const at = endOf(row, effectiveAt);
    still('EXISTS (SELECT 1 FROM registry_identifier_mappings WHERE id = ? AND valid_to IS NULL)', row.id);
    const about = { provider, provider_id_kind: providerIdKind }; // the corrections log is public, a provider's own id is not: the row it names has it
    return [{
      stmt: db.prepare(`UPDATE registry_identifier_mappings SET valid_to = ?, closed_at = ?, state = 'closed' WHERE id = ? AND valid_to IS NULL`)
        .bind(at, prov.recordedAt, row.id),
      event: { op: 'correct-mapping', subjectId: row.subject_id, table: 'registry_identifier_mappings', rowRef: row.id,
        before: { ...about, subject_id: row.subject_id }, after: { ...about, subject_id: next, effective_at: at } },
    }, ...(next ? [{
      stmt: db.prepare(`INSERT INTO registry_identifier_mappings (provider, provider_id_kind, provider_id, subject_id, method, confidence, valid_from, ${R.PROV_SQL})
        VALUES (?, ?, ?, ?, 'steward', 'high', ?, ${R.PROV_QS})`).bind(provider, providerIdKind, String(providerId), next, at, ...R.provValues(prov)),
      event: { op: 'correct-mapping', subjectId: next, table: 'registry_identifier_mappings', rowRef: null,
        before: { ...about, subject_id: row.subject_id }, after: { ...about, subject_id: next, effective_at: at, corrects: row.id } },
    }] : [])];
  });
}

/**
 * A wrong class: every open label `from` is closed and `to` asserted in its place.
 * `to: null` only removes. The result must be what was asked for: when another
 * label would still decide the class, the change is refused and names it.
 */
export function correctClass(db, { subjectId, from, to = null, toSubLabel = null, confidence = 'high', effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const id = R.requireId(subjectId);
    if (to != null) validateLabel(to, toSubLabel);
    if (from === to) conflict('the new class equals the old one');
    const open = await all(db, 'SELECT * FROM registry_labels WHERE subject_id = ? AND valid_to IS NULL ORDER BY id', id);
    const wrong = open.filter((l) => l.label === from), keep = open.filter((l) => l.label !== from);
    if (!wrong.length) conflict(`${id} carries no open label ${from}`);
    still('(SELECT json_group_array(id) FROM (SELECT id FROM registry_labels WHERE subject_id = ? AND valid_to IS NULL ORDER BY id)) = ?', id, JSON.stringify(open.map((l) => l.id)));
    const has = to != null && keep.some((l) => l.label === to && (l.sub_label ?? null) === toSubLabel);
    const primary = to != null && !has && !keep.some((l) => l.is_primary === 1);
    const result = classify([...keep, ...(to != null && !has ? [{ label: to, is_primary: primary ? 1 : 0 }] : [])]).primary;
    if (to != null && result !== to) conflict(`${id} would still be classed ${result}: correct that label too`);
    const at = wrong.map((l) => endOf(l, effectiveAt));
    const after = { from, to: result, effective_at: Math.min(...at) };
    return [
      ...wrong.map((l, i) => ({
        stmt: db.prepare(`UPDATE registry_labels SET state = 'expired', valid_to = ?, closed_at = ? WHERE id = ? AND valid_to IS NULL`).bind(at[i], prov.recordedAt, l.id),
        event: { op: 'correct-class', subjectId: id, table: 'registry_labels', rowRef: l.id, before: { label: from }, after },
      })),
      ...(to != null && !has ? [{
        stmt: db.prepare(`INSERT INTO registry_labels (subject_id, label, sub_label, is_primary, confidence, valid_from, ${R.PROV_SQL})
          VALUES (?, ?, ?, ?, ?, ?, ${R.PROV_QS})`).bind(id, to, toSubLabel, primary ? 1 : 0, confidence, after.effective_at, ...R.provValues(prov)),
        event: { op: 'correct-class', subjectId: id, table: 'registry_labels', rowRef: null, before: { label: from }, after },
      }] : []),
    ];
  });
}

/**
 * A wrong supply figure: a restatement is appended that names the observation it
 * replaces (`supersedes`); the old row is never touched, so a snapshot built from
 * it still rebuilds. The event names both observations and not the amounts: a
 * figure is read where its licence is checked, never from the corrections log.
 */
export function correctSupply(db, { observation }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const old = observation?.supersedes ? await one(db, 'SELECT * FROM supply_observations WHERE obs_id = ?', observation.supersedes) : null;
    if (!old) conflict('supersedes must name a recorded supply observation');
    const table = { asset: 'registry_assets', nft_collection: 'registry_assets', deployment: 'registry_deployments' }[old.subject_type];
    const subject = table && await one(db, `SELECT id FROM ${table} WHERE id = ?`, old.subject_id);
    if (!subject) conflict(`${old.subject_id} is not a registered asset or deployment`);
    const { row, stmt } = await prepareSupply(db, { evidence_locator: prov.evidenceLocator, evidence_hash: prov.evidenceHash ?? null, ...observation, subject: { subject_type: old.subject_type, subject_id: old.subject_id }, definition: old.definition, ingested_at: prov.recordedAt });
    if (row.amount_base === old.amount_base && row.decimals === old.decimals && row.status === old.status) conflict('the restatement repeats the recorded figure');
    still('NOT EXISTS (SELECT 1 FROM supply_observations WHERE supersedes = ?)', old.obs_id);
    return [{
      stmt,
      event: { op: 'correct-supply', subjectId: subject.id, table, rowRef: subject.id,
        before: { supply_obs_id: old.obs_id, definition: old.definition }, after: { supply_obs_id: row.obs_id, definition: row.definition, effective_at: row.observed_at } },
    }];
  });
}

/**
 * A relationship recorded wrongly: the open edge is closed and, when `newToId` is
 * given, one to the right target opened. Lineage edges (merged, migrated, split,
 * redenominated) are part of the operation that wrote them and are refused.
 */
export function correctRelationship(db, { kind, fromId, toId, newToId = null, ratio = null, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    if (!CORRECTABLE_EDGES.includes(kind)) throw new RegistryError('BAD_VALUE', `only ${CORRECTABLE_EDGES.join(', ')} can be corrected`);
    const from = R.requireId(fromId), oldTo = R.requireId(toId), next = newToId == null ? null : R.requireId(newToId);
    const edge = await one(db, 'SELECT * FROM registry_relationships WHERE kind = ? AND from_id = ? AND to_id = ? AND valid_to IS NULL', kind, from, oldTo);
    if (!edge) conflict(`no open ${kind} edge ${from} -> ${oldTo}`);
    if (next === oldTo) conflict('new target equals the old one');
    if (next && (next === from || next.slice(0, 3) !== oldTo.slice(0, 3))) conflict(`${next} cannot replace ${oldTo}`);
    if (next && !(await isIssued(db, next))) conflict(`${next} is not registered`);
    const at = endOf(edge, effectiveAt);
    still('EXISTS (SELECT 1 FROM registry_relationships WHERE id = ? AND valid_to IS NULL)', edge.id);
    return [{
      stmt: db.prepare(`UPDATE registry_relationships SET valid_to = ?, closed_at = ?, state = 'closed' WHERE id = ? AND valid_to IS NULL`).bind(at, prov.recordedAt, edge.id),
      event: { op: 'correct-relationship', subjectId: from, table: 'registry_relationships', rowRef: edge.id,
        before: { kind, to_id: oldTo }, after: { kind, to_id: next, effective_at: at } },
    }, ...(next ? [insertEdge(db, kind, from, next, ratio, at, prov)] : [])];
  });
}

/** Merge: `mergedId` closes into `survivorId`; both keep resolving. */
export function merge(db, { survivorId, mergedId, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const at = needTime(effectiveAt);
    const survivor = await openAsset(db, survivorId, still);
    const merged = await openAsset(db, mergedId, still);
    if (survivor.id === merged.id) conflict('cannot merge an asset into itself');
    return [
      endAsset(db, merged, 'merged', survivor.id, at, prov, 'merge'),
      insertEdge(db, 'merged_into', merged.id, survivor.id, null, at, prov),
    ];
  });
}

/** Split: new assets, the source retired with split_into edges (no single successor). */
export function split(db, { sourceId, intoIds, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const at = needTime(effectiveAt);
    const src = await openAsset(db, sourceId, still);
    if (!Array.isArray(intoIds) || intoIds.length < 2) throw new RegistryError('BAD_VALUE', 'split needs two or more successors');
    const ids = intoIds.map((x) => R.requireId(x, 'asset', 'collection'));
    return [
      ...ids.map((id) => insertAsset(db, id, 'active', at, prov)),
      endAsset(db, src, 'retired', null, at, prov, 'split'),
      ...ids.map((id) => insertEdge(db, 'split_into', src.id, id, null, at, prov)),
    ];
  });
}

/** The creating event is final now: a provisional deployment may be published from here on. */
export function finalizeDeployment(db, { deploymentId, finalizedRef, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const at = needTime(effectiveAt);
    const row = await one(db, 'SELECT * FROM registry_deployments WHERE id = ?', R.requireId(deploymentId, 'deployment'));
    if (!row) conflict(`deployment ${deploymentId} not registered`);
    if (row.status !== 'provisional') conflict(`deployment ${deploymentId} is ${row.status}`);
    // The row's own reference cannot be edited, so the final block is named in the event.
    if (typeof finalizedRef !== 'string' || !finalizedRef.trim()) throw new RegistryError('BAD_VALUE', 'finalizedRef (the finalized block or slot) is required');
    sameDeployment(still, row);
    return [{
      stmt: db.prepare(`UPDATE registry_deployments SET provisional = 0, status = 'active' WHERE id = ? AND status = 'provisional'`).bind(row.id),
      event: { op: 'finalize-deployment', subjectId: row.asset_id, table: 'registry_deployments', rowRef: row.id,
        before: { status: 'provisional' }, after: { status: 'active', finalized_ref: finalizedRef, effective_at: at } },
    }];
  });
}

/** Reorganization removed the creating event: the deployment is withdrawn. */
export function withdrawDeployment(db, { deploymentId, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    const at = needTime(effectiveAt);
    const row = await one(db, 'SELECT * FROM registry_deployments WHERE id = ?', R.requireId(deploymentId, 'deployment'));
    if (!row) conflict(`deployment ${deploymentId} not registered`);
    if (row.status === 'withdrawn') conflict('already withdrawn');
    sameDeployment(still, row);
    return [{
      stmt: db.prepare(`UPDATE registry_deployments SET status = 'withdrawn', valid_to = COALESCE(valid_to, ?),
          closed_at = COALESCE(closed_at, ?) WHERE id = ?`).bind(Math.max(at, row.valid_from), prov.recordedAt, row.id),
      event: { op: 'withdraw-deployment', subjectId: row.asset_id, table: 'registry_deployments', rowRef: row.id,
        before: { status: row.status }, after: { status: 'withdrawn', effective_at: at } },
    }];
  });
}

/**
 * Re-point an issuer or custodian relationship: the old edge closes and the
 * new one opens at effectiveAt, as one auditable event whose before/after
 * are the old and new targets (so a #158 correction of the issuer field can
 * be accepted through a single apply event). Refused unless the old edge is
 * the one current at effectiveAt.
 */
export function repointRelationship(db, { kind, fromId, oldToId, newToId, effectiveAt }, prov, ev) {
  return runOp(db, ev, prov, async (still) => {
    if (!REPOINTABLE.includes(kind)) throw new RegistryError('BAD_VALUE', `only ${REPOINTABLE.join(', ')} can be re-pointed`);
    const at = needTime(effectiveAt);
    const from = R.requireId(fromId), oldTo = R.requireId(oldToId, 'entity'), newTo = R.requireId(newToId, 'entity');
    if (oldTo === newTo) conflict('new target equals the old one');
    const edge = await one(db, `SELECT * FROM registry_relationships WHERE kind = ? AND from_id = ? AND to_id = ?
        AND state = 'current' AND valid_to IS NULL`, kind, from, oldTo);
    if (!edge) conflict(`no current ${kind} edge ${from} -> ${oldTo}`);
    if (at < edge.valid_from) conflict('effectiveAt is before the old edge began');
    still(`EXISTS (SELECT 1 FROM registry_relationships WHERE id = ? AND state = 'current' AND valid_to IS NULL)`, edge.id);
    const target = await one(db, 'SELECT id FROM registry_entities WHERE id = ?', newTo);
    if (!target) conflict(`entity ${newTo} is not registered`);
    const ins = insertEdge(db, kind, from, newTo, null, at, prov);
    return [
      {
        stmt: db.prepare(`UPDATE registry_relationships SET valid_to = ?, closed_at = ?, state = 'closed'
            WHERE id = ? AND valid_to IS NULL`).bind(at, prov.recordedAt, edge.id),
        event: { op: 'repoint-relationship', subjectId: from, table: 'registry_relationships', rowRef: String(edge.id),
          before: { kind, to_id: oldTo }, after: { kind, to_id: newTo, effective_at: at } },
      },
      ins,
    ];
  });
}

export const OPERATIONS = Object.freeze({
  'create-asset': createAssetOp,
  rename, correct: correctName, 'add-deployment': addDeploymentOp, 'migrate-contract': migrateContract,
  redenominate, delist, merge, split, 'withdraw-deployment': withdrawDeployment,
  'repoint-relationship': repointRelationship, relist, 'finalize-deployment': finalizeDeployment,
  'correct-mapping': correctMapping, 'correct-class': correctClass, 'correct-supply': correctSupply, 'correct-relationship': correctRelationship,
  // Mapping writes come from #150/#154; listed so fixtures can replay them.
  'add-mapping': (db, args, prov, ev) => addMapping(db, args, prov, ev),
});

/** Apply one recorded event `{ op, args, prov, reason, eventKey }`. */
export function applyEvent(db, e) {
  const fn = OPERATIONS[e.op];
  if (!fn) throw new RegistryError('BAD_OP', `unknown lifecycle op ${e.op}`);
  return fn(db, e.args, e.prov, { reason: e.reason, eventKey: e.eventKey });
}

/** The operations planEvent() can prepare: all of them except the #150/#154 mapping write. */
export const PLANNABLE = Object.freeze(Object.keys(OPERATIONS).filter((op) => op !== 'add-mapping'));

/**
 * The same checks as applyEvent(), without writing: the caller commits
 * `statements` in a batch of its own, so the change can land together with the
 * decision and the audit row that caused it (#158). Returns
 *   { status: 'ready', statements, touches }   touches: every registry id named
 *   { status: 'no-op' | 'rejected-conflict' | 'rejected-missing-evidence', … }
 */
export async function planEvent(db, e) {
  if (!PLANNABLE.includes(e?.op)) throw new RegistryError('BAD_OP', `cannot prepare lifecycle op ${e?.op}`);
  return OPERATIONS[e.op](db, e.args, e.prov, { reason: e.reason, eventKey: e.eventKey, plan: true });
}

// ---------------------------------------------------------------------------
// IDs are never reused
// ---------------------------------------------------------------------------

/** True if `id` was ever issued, tombstoned or not. */
export async function isIssued(db, id) {
  for (const t of ['registry_assets', 'registry_entities', 'registry_deployments']) {
    if (await one(db, `SELECT 1 AS x FROM ${t} WHERE id = ?`, id)) return true;
  }
  return !!(await one(db, 'SELECT 1 AS x FROM registry_events WHERE subject_id = ? LIMIT 1', id));
}

/** mintId() that also refuses any id this registry has ever issued. */
export async function mintRegistryId(db, kind, opts = {}) {
  const id = mintId(kind, opts);
  if (await isIssued(db, id)) {
    throw Object.assign(new Error(`id ${id} was already issued and cannot be reused`), { code: 'ID_REUSE' });
  }
  return id;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

// Status of an asset at valid time `asOf`, as recorded by `knownAt`, rebuilt
// from its events (each status change records `effective_at`).
async function assetStatusAt(db, row, asOf, knownAt) {
  // subject_id = row_ref for every registry_assets event (each writer sets
  // both to the asset id); the subject_id term lets SQLite search
  // idx_registry_events_subject instead of scanning the whole log (#149).
  const evs = await all(db, `SELECT after_json, recorded_at, evidence_locator FROM registry_events
    WHERE subject_id = ? AND table_name = 'registry_assets' AND row_ref = ? AND recorded_at <= ? ORDER BY id`, row.id, row.id, knownAt);
  return assetStatusFrom(evs, row, asOf);
}

/**
 * The same rule over rows already read: `evs` are one asset's registry_assets
 * events in id order, as known at the reader's `knownAt`. For set reads
 * (cohort assembly) that must not run one statement per asset.
 */
export function assetStatusFrom(evs, row, asOf) {
  let status = null, at = -1, evidence = null;
  for (const e of evs) {
    const a = e.after_json ? JSON.parse(e.after_json) : {};
    if (!a.status) continue;
    const eff = a.effective_at ?? row.valid_from;
    if (eff <= asOf && eff >= at) { status = a.status; at = eff; evidence = e.evidence_locator; }
  }
  return { status, at, evidence };
}

/** Resolve a canonical asset / collection id at `asOf`, as known at `knownAt`. */
export async function resolveAsset(db, id, opts = {}) {
  if (!(await registryAvailable(db))) return { status: 'unavailable' };
  const { asOf, knownAt } = R.times(opts);
  const row = await one(db, 'SELECT * FROM registry_assets WHERE id = ? AND recorded_at <= ?', id, knownAt);
  if (!row || asOf < row.valid_from) return { status: 'not-found', id };
  const endKnown = row.valid_to != null && row.closed_at <= knownAt;
  const st = await assetStatusAt(db, row, asOf, knownAt);
  if (endKnown && asOf >= row.valid_to) {
    const edges = await all(db, `SELECT to_id FROM registry_relationships WHERE from_id = ? AND kind IN ('merged_into','redenominated_to','split_into')
      AND recorded_at <= ? ORDER BY id`, row.id, knownAt);
    return {
      status: 'tombstoned', id: row.id,
      tombstone: {
        reason: st.status, effective_at: row.valid_to,
        successor: row.successor_id || null,
        successors: edges.map((e) => e.to_id),
        evidence: st.evidence,
      },
    };
  }
  return {
    status: endKnown ? 'resolved-historical' : 'resolved',
    id: row.id, lifecycle: st.status, asset: R.asKnown(row, knownAt),
  };
}

/** Resolve a deployment by chain + contract at `asOf`. */
export async function resolveContract(db, parts, opts = {}) {
  if (!(await registryAvailable(db))) return { status: 'unavailable' };
  const { asOf, knownAt } = R.times(opts);
  const n = normalizeDeployment(parts);
  if (n.status !== PARSE_STATUS.valid) return { status: n.status };
  const row = await one(db, `SELECT *, ${R.LATER_SQL} AS later FROM registry_deployments WHERE natural_key = ? AND recorded_at <= ?`, knownAt, n.key, knownAt);
  if (!row || asOf < row.valid_from) return { status: 'not-found', naturalKey: n.key };
  const endKnown = row.valid_to != null && row.closed_at <= knownAt;
  // The status it had at `knownAt`: withdrawn only once that was recorded.
  const later = row.later;
  delete row.later;
  if (later === 2) return { status: 'provisional', deployment: { ...R.asKnown(row, knownAt), provisional: 1, status: 'provisional' }, assetId: row.asset_id };
  const withdrawalKnown = row.status === 'withdrawn' && later === 0;
  const then = withdrawalKnown ? R.asKnown(row, knownAt) : R.deploymentAsKnown(row, knownAt);
  if (then.status === 'provisional') return { status: 'provisional', deployment: then, assetId: row.asset_id };
  if (withdrawalKnown || (endKnown && asOf >= row.valid_to)) {
    const next = await one(db, `SELECT to_id FROM registry_relationships WHERE from_id = ? AND kind = 'migrated_to' AND recorded_at <= ?`, row.id, knownAt);
    return {
      status: 'tombstoned', deployment: then, assetId: row.asset_id,
      tombstone: { reason: then.status, effective_at: row.valid_to, successor: next ? next.to_id : null },
    };
  }
  return { status: endKnown ? 'resolved-historical' : 'resolved', deployment: then, assetId: row.asset_id };
}

/**
 * Ticker lookup. Tickers are not keys: several current holders make the
 * answer `ambiguous`, with every candidate listed and none chosen.
 */
export async function resolveTicker(db, ticker, opts = {}) {
  if (!(await registryAvailable(db))) return { status: 'unavailable' };
  const { asOf, knownAt } = R.times(opts);
  const rows = await all(db, `SELECT DISTINCT subject_id FROM registry_names
    WHERE name_kind = 'ticker' AND value = ? COLLATE NOCASE AND state <> 'disputed' AND ${R.AS_OF_SQL}
    ORDER BY subject_id`, String(ticker), ...R.asOfBinds(asOf, knownAt));
  const ids = rows.map((r) => r.subject_id);
  if (!ids.length) return { status: 'not-found', candidates: [] };
  if (ids.length > 1) return { status: 'ambiguous', candidates: ids };
  return { status: 'resolved', id: ids[0], candidates: ids };
}

/** Name of `kind` for a subject at `asOf`, as known at `knownAt`. */
export async function nameAt(db, subjectId, nameKind, opts = {}) {
  const { asOf, knownAt } = R.times(opts);
  const row = await one(db, `SELECT value FROM registry_names WHERE subject_id = ? AND name_kind = ? AND state <> 'disputed'
    AND ${R.AS_OF_SQL} ORDER BY recorded_at DESC, id DESC LIMIT 1`, subjectId, nameKind, ...R.asOfBinds(asOf, knownAt));
  return row ? row.value : null;
}

/** Deployments fit to publish at `asOf`, as known at `knownAt`: never provisional or known to be withdrawn. */
export async function publishedDeployments(db, assetId, opts = {}) {
  const { asOf, knownAt } = R.times(opts);
  return (await all(db, `SELECT * FROM registry_deployments WHERE asset_id = ? AND ${R.PUBLISHED_SQL}
    AND ${R.AS_OF_SQL} ORDER BY valid_from, id`, assetId, knownAt, ...R.asOfBinds(asOf, knownAt))).map((d) => R.deploymentAsKnown(d, knownAt));
}

// Re-exported so callers mint through the registry-aware path.
export { mintId };
