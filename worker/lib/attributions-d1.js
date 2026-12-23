/* D1 store for operator and entity attributions (#513,
 * docs/data-contracts/attribution.md). Tables:
 * migrations/0068_registry_attributions.sql.
 *
 *   - an attribution is stored as its source stated it and never changes.
 *     Ending, disputing, superseding or withdrawing it appends an event.
 *   - `as_of` (when it was true) is applied by measureConcentration.
 *     `known_at` (what was recorded by then) is applied here.
 *   - a read returns every record of the network and level, disputed and
 *     withdrawn ones included, each with its method. The consumer's stated
 *     confidence floor and methods decide what applies; nothing is dropped here.
 *
 * Participants are public network identifiers, never customer wallets.
 * Nothing calls this store yet: no attribution source is approved.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { attributionProblems, PARTICIPANT_KINDS, NETWORK_ENTITY_ROLES } from './concentration.js';
import { holderKey } from './common-dimensions.js';
import { isCanonicalId, toChecksumAddress } from './ids.js';
import { validateProvenance, _internals } from './registry.js';

export const ATTRIBUTION_TABLES = Object.freeze(['registry_entity_roles', 'registry_attributions', 'registry_attribution_events']);

const fail = (reason, problems = [reason]) => ({ ok: false, reason, problems });
const isMs = (v) => Number.isSafeInteger(v);
const iso = (t) => (t == null ? null : new Date(Number(t)).toISOString());
const toMs = (t) => (t == null ? null : Date.parse(t));
const { PROV_SQL, PROV_QS, provValues } = _internals;
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const errorText = (e) => String(e?.message || e);
const guard = (e) => /registry_attribution|registry_entity_roles|UNIQUE constraint|FOREIGN KEY/i.test(errorText(e));
// Which rule of the table refused a write, as a fixed code. The database's own text is not returned.
const isCheck = (e) => /CHECK constraint/i.test(errorText(e));
const isOpen = (e) => /already open|UNIQUE constraint/i.test(errorText(e));
const isForeignKey = (e) => /FOREIGN KEY/i.test(errorText(e));
const EVENT_REFUSALS = [[/out of order/, 'out_of_order_or_ends_before_it_starts'], [/are final/, 'state_is_final'], [/the replacement must be/, 'replacement_not_live_or_not_alike'],
  [/CHECK constraint/i, 'state_not_allowed'], [/FOREIGN KEY/i, 'unknown_replacement']];
const eventRefusal = (e) => EVENT_REFUSALS.find(([re]) => re.test(errorText(e)))?.[1] ?? 'refused_by_a_table_rule';

/**
 * The stored form of a participant, or null when it is not one. An address
 * follows holderKey for its chain. A hex validator key has no checksum, so its
 * case carries nothing and it is lower-cased. A pool tag is compared exactly.
 */
export function participantKey(participant, kind, network) {
  const p = String(participant ?? '').trim();
  if (!p) return null;
  if (kind === 'operator_address' || kind === 'sequencer_address') return holderKey(p, String(network).split(':')[0], toChecksumAddress);
  if (kind === 'validator_key') return /^0x[0-9a-fA-F]+$/.test(p) ? p.toLowerCase() : p;
  return p;
}

const IDENTITY = ['network_id', 'participant_kind', 'participant', 'entity_id', 'level', 'method', 'confidence', 'source_id', 'reviewed_by', 'valid_from', 'valid_to'];

/** Same content, same id: a source read twice gives one record. */
export function attributionId(row, source_ref) {
  return 'atr_' + hex(sha256(new TextEncoder().encode(JSON.stringify([...IDENTITY.map((k) => row[k] ?? null), source_ref]))));
}

function provenance(prov) {
  try { validateProvenance(prov); } catch (e) { return [e.message]; }
  return prov.recordedAt < prov.observedAt ? ['recorded_before_observed'] : [];
}

export function d1AttributionStore(db) {
  const latest = (id) => db.prepare('SELECT * FROM registry_attribution_events WHERE attribution_id = ? ORDER BY id DESC LIMIT 1').bind(id).first();
  const byId = (id) => db.prepare('SELECT * FROM registry_attributions WHERE attribution_id = ?').bind(id).first();

  /**
   * Record one attribution: { participant, participant_kind, network,
   * entity_id, level, method, confidence, source, reviewed_by?, valid_from,
   * valid_to? }. The id is derived from the content. The same record sent
   * twice is 'unchanged'; one that was since withdrawn or superseded is
   * refused, never revived.
   */
  async function record(a, prov) {
    const row = {
      network_id: a?.network, participant_kind: a?.participant_kind, participant: participantKey(a?.participant, a?.participant_kind, a?.network), entity_id: a?.entity_id,
      level: a?.level, method: a?.method, confidence: a?.confidence, source_id: a?.source, reviewed_by: a?.reviewed_by ?? null,
      valid_from: toMs(a?.valid_from), valid_to: toMs(a?.valid_to),
    };
    const problems = [...provenance(prov), ...attributionProblems({ ...a, attribution_id: 'derived', status: 'current', superseded_by: null })];
    if (a?.status != null && a.status !== 'current') problems.push('status_is_set_by_an_event');
    if (!PARTICIPANT_KINDS.includes(row.participant_kind)) problems.push('participant_kind_invalid');
    else if (a?.participant && row.participant === null) problems.push('participant_not_valid_for_network');
    if (a?.network && !/^[^:]+:[^:]+$/.test(a.network)) problems.push('network_not_caip2');
    if (a?.entity_id && !isCanonicalId(a.entity_id, 'entity')) problems.push('entity_id_not_ent');
    if (row.method === 'steward_reviewed' && !row.reviewed_by) problems.push('reviewed_by_missing');
    if (problems.length) return fail('invalid', problems);
    const id = attributionId(row, prov.sourceRef);
    if (!(await db.prepare('SELECT 1 AS n FROM registry_entities WHERE id = ?').bind(row.entity_id).first())) return fail('unknown_entity');
    const known = async () => {
      if (!(await byId(id))) return null;
      const e = await latest(id);
      return e && ['superseded', 'withdrawn'].includes(e.status) ? { ...fail(`already_${e.status}`), attribution_id: id } : { ok: true, action: 'unchanged', attribution_id: id };
    };
    const before = await known();
    if (before) return before;
    try {
      await db.prepare(`INSERT INTO registry_attributions (attribution_id, ${IDENTITY.join(', ')}, ${PROV_SQL}) VALUES (?, ${IDENTITY.map(() => '?').join(', ')}, ${PROV_QS})`)
        .bind(id, ...IDENTITY.map((k) => row[k] ?? null), ...provValues(prov)).run();
    } catch (e) {
      const now = guard(e) ? await known() : null; // another writer stored the same record first
      if (now) return now;
      throw e;
    }
    return { ok: true, action: 'recorded', attribution_id: id };
  }

  /**
   * Append what happened to an attribution. `valid_to` is kept from the last
   * state unless given. status 'current' with a valid_to ends it on a date;
   * 'superseded' means the record itself was replaced and applies at no date.
   */
  async function setState(attribution_id, { status, superseded_by = null, valid_to, reason }, prov) {
    const bad = provenance(prov);
    if (!reason) bad.push('reason_missing');
    if (valid_to != null && !Number.isFinite(toMs(valid_to))) bad.push('valid_to_invalid');
    if (bad.length) return fail('invalid', bad);
    const row = await byId(attribution_id);
    if (!row) return fail('not_found');
    const last = await latest(attribution_id);
    const now = { status: last?.status ?? 'current', superseded_by: last?.superseded_by ?? null, valid_to: last ? last.valid_to : row.valid_to };
    const next = { status, superseded_by, valid_to: valid_to === undefined ? now.valid_to : toMs(valid_to) };
    if (['status', 'superseded_by', 'valid_to'].every((k) => (now[k] ?? null) === (next[k] ?? null))) return { ok: true, action: 'unchanged' };
    try {
      await db.prepare(`INSERT INTO registry_attribution_events (attribution_id, status, superseded_by, valid_to, reason, ${PROV_SQL}) VALUES (?, ?, ?, ?, ?, ${PROV_QS})`)
        .bind(attribution_id, next.status, next.superseded_by, next.valid_to, reason, ...provValues(prov)).run();
    } catch (e) {
      if (guard(e) || isCheck(e)) return fail('refused', [eventRefusal(e)]);
      throw e;
    }
    return { ok: true, action: 'recorded' };
  }

  /**
   * Contract records for measureConcentration, as recorded by `known_at` (ms).
   * `participants` limits the read; each is normalized for its kind first.
   */
  async function attributions({ network, level, known_at, participants = null }) {
    if (!network || !['operator', 'entity'].includes(level) || !isMs(known_at)) throw new TypeError('attributions: network, level and known_at (ms) are required');
    const keys = participants && [...new Set(participants.flatMap((p) => PARTICIPANT_KINDS.map((k) => participantKey(p, k, network))).filter((k) => k !== null))];
    const { results } = await db.prepare(`SELECT a.*, e.status AS e_status, e.superseded_by AS e_superseded_by, e.valid_to AS e_valid_to, e.id AS e_id
        FROM registry_attributions a
        LEFT JOIN registry_attribution_events e ON e.id = (SELECT MAX(x.id) FROM registry_attribution_events x WHERE x.attribution_id = a.attribution_id AND x.recorded_at <= ?)
       WHERE a.network_id = ? AND a.level = ? AND a.recorded_at <= ?${keys ? ' AND a.participant IN (SELECT value FROM json_each(?))' : ''}
       ORDER BY a.attribution_id`).bind(known_at, network, level, known_at, ...(keys ? [JSON.stringify(keys)] : [])).all();
    return results.map((r) => ({
      attribution_id: r.attribution_id, participant: r.participant, participant_kind: r.participant_kind, network: r.network_id, entity_id: r.entity_id, level: r.level,
      method: r.method, confidence: r.confidence, source: r.source_id, source_ref: r.source_ref, reviewed_by: r.reviewed_by,
      valid_from: iso(r.valid_from), valid_to: iso(r.e_id == null ? r.valid_to : r.e_valid_to), status: r.e_status ?? 'current', superseded_by: r.e_superseded_by ?? null,
    }));
  }

  /** An entity takes a network role from a date. An open role is not opened twice, and an ended one is not reopened by evidence from before its end. */
  async function addRole({ entity_id, role, valid_from }, prov) {
    const bad = provenance(prov);
    if (!isCanonicalId(entity_id, 'entity')) bad.push('entity_id_not_ent');
    if (!NETWORK_ENTITY_ROLES.includes(role)) bad.push('role_invalid');
    if (!Number.isFinite(toMs(valid_from))) bad.push('valid_from_invalid');
    if (bad.length) return fail('invalid', bad);
    try {
      await db.prepare(`INSERT INTO registry_entity_roles (entity_id, role, valid_from, ${PROV_SQL}) VALUES (?, ?, ?, ${PROV_QS})`).bind(entity_id, role, toMs(valid_from), ...provValues(prov)).run();
    } catch (e) {
      if (isOpen(e)) return { ok: true, action: 'unchanged' };
      if (/overlaps an ended period/.test(errorText(e))) return fail('role_ended_after_this_date');
      if (isForeignKey(e)) return fail('unknown_entity');
      throw e;
    }
    return { ok: true, action: 'recorded' };
  }

  async function endRole({ entity_id, role, valid_to, closed_at }) {
    const t = toMs(valid_to);
    if (!Number.isFinite(t) || !isMs(closed_at)) return fail('invalid', ['valid_to_and_closed_at_required']);
    try {
      const r = await db.prepare('UPDATE registry_entity_roles SET valid_to = ?, closed_at = ? WHERE entity_id = ? AND role = ? AND valid_to IS NULL').bind(t, closed_at, entity_id, role).run();
      return r.meta.changes ? { ok: true, action: 'ended' } : fail('no_open_role');
    } catch (e) { if (isCheck(e)) return fail('invalid', ['ends_before_it_starts']); throw e; }
  }

  /** Roles of an entity valid at as_of (ms), as recorded by known_at (ms). */
  async function rolesAsOf(entity_id, { as_of, known_at }) {
    if (!isMs(as_of) || !isMs(known_at)) throw new TypeError('rolesAsOf: as_of and known_at (ms) are required');
    return (await db.prepare(`SELECT role FROM registry_entity_roles WHERE entity_id = ? AND ${_internals.AS_OF_SQL} ORDER BY role`)
      .bind(entity_id, ..._internals.asOfBinds(as_of, known_at)).all()).results.map((r) => r.role);
  }

  return { record, setState, attributions, addRole, endRole, rolesAsOf };
}
