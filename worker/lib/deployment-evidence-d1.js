/* D1 store for deployment-level control and audit evidence (#506,
 * docs/data-contracts/deployment-evidence.md section 8). Tables:
 * migrations/0051_deployment_evidence.sql.
 *
 *   - a deployment or audit row is closed and a new one opened, in one
 *     transaction; it is never edited. A row says what closed it (closed_by).
 *   - valid_from/valid_to are when the fact held; recorded_at/closed_at are
 *     when this ledger knew it. An as-of read uses both, so it returns what
 *     was known then.
 *   - every write is validated by the contract first, and a field the tables
 *     cannot hold is refused ('not_storable'), never dropped.
 *
 * No score, band or factor is computed here. Nothing calls this store yet: a
 * reviewed source has to be wired first.
 */
import {
  CONTROL_FACETS, deploymentState, validateDeployment, validateControlObservation, validateAuditRecord,
  controlState, controlFactChangesFromEvent,
} from './deployment-evidence.js';
import { canonical, lostFields, toMs, toIso, insertRow, refusedByGuard } from './evidence-rows.js';

export const DEPLOYMENT_EVIDENCE_TABLES = Object.freeze(['protocol_deployments', 'protocol_control_observations', 'protocol_audit_records']);

const KEY = ['protocol_id', 'chain_id', 'address'];
const keyOf = (o) => KEY.map((k) => o[k]);
const fail = (reason, problems = [reason]) => ({ ok: false, reason, problems });
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));

const provenance = (observed_at, p) => ({ observed_at, recorded_at: toMs(p.recorded_at), recorded_by: p.recorded_by, evidence_locator: p.evidence_locator, evidence_hash: p.evidence_hash ?? null });
function provenanceProblems(p) {
  const bad = [];
  if (!Number.isFinite(toMs(p?.recorded_at))) bad.push('recorded_at_missing');
  if (!p?.recorded_by) bad.push('recorded_by_missing');
  if (!p?.evidence_locator) bad.push('evidence_locator_missing');
  if (p?.evidence_hash != null && !/^[0-9a-f]{64}$/.test(p.evidence_hash)) bad.push('evidence_hash_invalid');
  return bad;
}

const DEP = ['protocol_id', 'chain_id', 'address', 'deployment_id', 'role_label', 'proxy_pattern', 'implementation_address', 'implementation_code_hash', 'implementation_commit', 'implementation_changed_at', 'source_ref'];
function deploymentRow(d, p) {
  const at = toMs(d.as_of);
  return { ...Object.fromEntries(DEP.map((k) => [k, d[k] ?? null])), source_verification_state: d.source_verification.state,
    source_verification_named_source: d.source_verification.named_source ?? null, valid_from: at, ...provenance(at, p) };
}
function deploymentRecord(r) {
  const d = compact({ ...Object.fromEntries(DEP.map((k) => [k, r[k]])),
    source_verification: compact({ state: r.source_verification_state, named_source: r.source_verification_named_source }),
    as_of: toIso(r.observed_at), tombstoned_at: toIso(r.tombstoned_at) });
  return { ...d, state: deploymentState(d) };
}

const OBS = ['protocol_id', 'chain_id', 'address', 'facet', 'value_state', 'holder_type', 'source_class', 'source_ref'];
const observationRow = (o, p) => ({ ...Object.fromEntries(OBS.map((k) => [k, o[k] ?? null])), value: o.value == null ? null : String(o.value),
  closes_prior: o.closes_prior ? 1 : 0, ...provenance(toMs(o.observed_at), { ...p, recorded_at: o.recorded_at }) });
const observationRecord = (r) => compact({ ...Object.fromEntries(OBS.map((k) => [k, r[k]])),
  value: r.value == null ? null : CONTROL_FACETS[r.facet].type === 'integer' ? Number(r.value) : r.value,
  observed_at: toIso(r.observed_at), recorded_at: toIso(r.recorded_at), closes_prior: Number(r.closes_prior) === 1 ? true : null });

const AUD = ['protocol_id', 'auditor', 'report_ref', 'report_sha256', 'report_date', 'scope_as_stated', 'not_reviewed_as_stated', 'audited_commit', 'remediation_status', 'correspondence', 'verified_at', 'source_ref'];
function auditRow(a, p) {
  const b = a.correspondence_basis || {}, at = toMs(p.observed_at);
  return { ...Object.fromEntries(AUD.map((k) => [k, a[k] ?? null])), unresolved_findings: String(a.unresolved_findings),
    basis_chain_id: b.chain_id ?? null, basis_address: b.address ?? null, basis_commit: b.implementation_commit ?? null, basis_code_hash: b.implementation_code_hash ?? null,
    basis_changed_at: b.implementation_changed_at ?? null, basis_as_of: b.as_of ?? null, basis_source_ref: b.source_ref ?? null, valid_from: at, ...provenance(at, p) };
}
function auditRecord(r) {
  const basis = compact({ chain_id: r.basis_chain_id, address: r.basis_address, implementation_commit: r.basis_commit, implementation_code_hash: r.basis_code_hash,
    implementation_changed_at: r.basis_changed_at, as_of: r.basis_as_of, source_ref: r.basis_source_ref });
  return compact({ ...Object.fromEntries(AUD.map((k) => [k, r[k]])), unresolved_findings: r.unresolved_findings === 'unknown' ? 'unknown' : Number(r.unresolved_findings),
    correspondence_basis: Object.keys(basis).length ? basis : null });
}

export function d1DeploymentEvidenceStore(db) {
  const all = async (sql, ...binds) => (await db.prepare(sql).bind(...binds).all()).results;
  const when = (as_of) => { const t = toMs(as_of); if (!Number.isFinite(t)) throw new TypeError('deployment-evidence reads need an as_of date'); return t; };
  const WHERE_KEY = KEY.map((k) => `${k} = ?`).join(' AND ');
  const openDeployment = (key) => db.prepare(`SELECT * FROM protocol_deployments WHERE ${WHERE_KEY} AND valid_to IS NULL`).bind(...keyOf(key)).first();

  /** Close `open` (if any) and insert `row`, or change nothing. */
  async function replace(table, open, row, closed_at) {
    const stmts = [];
    if (open) {
      stmts.push(db.prepare(`UPDATE ${table} SET valid_to = ?, closed_at = ?, closed_by = ? WHERE id = ? AND valid_to IS NULL`)
        .bind(row.valid_from, closed_at, row.source_ref, open.id));
    }
    // If another writer replaced the open row first, its row is open now and
    // the insert is refused, which undoes the whole batch.
    stmts.push(insertRow(db, table, row));
    try { await db.batch(stmts); } catch (e) { if (refusedByGuard(e)) return fail('raced', ['another writer changed this record first']); throw e; }
    return { ok: true, action: open ? 'replaced' : 'opened' };
  }

  function order(open, row) {
    if (!open) return null;
    if (row.valid_from < Number(open.valid_from)) return fail('older_than_open_record');
    if (row.recorded_at < Number(open.recorded_at)) return fail('recorded_out_of_order');
    return null;
  }

  /** Record what a deployment is now. An open row with other content is closed and replaced. */
  async function recordDeployment(d, p) {
    const bad = provenanceProblems(p);
    if (bad.length) return fail('invalid', bad);
    if (d?.tombstoned_at) return fail('use_tombstone');
    const v = validateDeployment(d);
    if (!v.ok) return fail('invalid', v.problems);
    const rec = { ...d, as_of: toIso(toMs(d.as_of)), state: deploymentState(d) };
    const row = deploymentRow(rec, p);
    if (row.recorded_at < row.observed_at) return fail('invalid', ['recorded_before_observed']);
    const lost = lostFields(rec, deploymentRecord(row));
    if (lost.length) return fail('not_storable', lost.map((f) => `not_storable:${f}`));
    const open = await openDeployment(rec);
    if (open && canonical(deploymentRecord(open)) === canonical(rec)) return { ok: true, action: 'unchanged' };
    if (!open) {
      // Evidence dated before the retirement says nothing about now.
      const last = await db.prepare(`SELECT valid_to, closed_at FROM protocol_deployments WHERE ${WHERE_KEY} AND tombstoned_at IS NOT NULL ORDER BY tombstoned_at DESC LIMIT 1`).bind(...keyOf(rec)).first();
      if (last && row.valid_from <= Number(last.valid_to)) return fail('older_than_tombstone');
      if (last && row.recorded_at < Number(last.closed_at)) return fail('recorded_out_of_order');
    }
    return order(open, row) || replace('protocol_deployments', open, row, row.recorded_at);
  }

  /** The deployment is retired. The row is closed and keeps the date and the source that says so. */
  async function tombstoneDeployment(key, { at, source_ref, recorded_at }) {
    const t = toMs(at), r = toMs(recorded_at);
    if (!Number.isFinite(t) || !Number.isFinite(r) || r < t || !source_ref) return fail('invalid', ['tombstone_needs_at_source_and_recorded_at']);
    const open = await openDeployment(key);
    if (!open) return fail('no_open_record');
    if (t < Number(open.valid_from) || r < Number(open.recorded_at)) return fail('older_than_open_record');
    const out = await db.prepare('UPDATE protocol_deployments SET valid_to = ?, tombstoned_at = ?, closed_at = ?, closed_by = ? WHERE id = ? AND valid_to IS NULL')
      .bind(t, t, r, source_ref, open.id).run();
    return out.meta.changes ? { ok: true, action: 'tombstoned' } : fail('raced');
  }

  /** The deployment as known at as_of, or null when nothing was recorded by then. */
  async function deploymentAsOf(key, { as_of }) {
    const t = when(as_of);
    const r = await db.prepare(`SELECT * FROM protocol_deployments WHERE ${WHERE_KEY} AND recorded_at <= ? AND valid_from <= ?
      ORDER BY valid_from DESC, id DESC LIMIT 1`).bind(...keyOf(key), t, t).first();
    if (!r) return null;
    // A tombstone recorded after as_of was not known at it.
    return deploymentRecord(r.closed_at != null && Number(r.closed_at) > t ? { ...r, tombstoned_at: null } : r);
  }

  /** Append one control observation. The same view from the same source, sent again, is not stored twice. */
  async function recordControlObservation(o, p) {
    const prov = { ...p, recorded_at: o?.recorded_at };
    const bad = provenanceProblems(prov);
    if (bad.length) return fail('invalid', bad);
    const v = validateControlObservation(o);
    if (!v.ok) return fail('invalid', v.problems);
    const rec = { ...o, observed_at: toIso(toMs(o.observed_at)), recorded_at: toIso(toMs(o.recorded_at)), closes_prior: o.closes_prior || null };
    const row = observationRow(rec, prov);
    const lost = lostFields(rec, observationRecord(row));
    if (lost.length) return fail('not_storable', lost.map((f) => `not_storable:${f}`));
    const k = Object.keys(row);
    const id = ['protocol_id', 'chain_id', 'address', 'facet', 'source_ref', 'observed_at'];
    const content = ['value_state', 'value', 'holder_type', 'source_class', 'closes_prior'];
    // Compared with the latest row for this source and time only, so A, then a
    // correction to B, then back to A, keeps all three.
    const out = await db.prepare(`INSERT INTO protocol_control_observations (${k.join(', ')}) SELECT ${k.map(() => '?').join(', ')}
      WHERE NOT EXISTS (SELECT 1 FROM (SELECT * FROM protocol_control_observations WHERE ${id.map((c) => `${c} = ?`).join(' AND ')} ORDER BY recorded_at DESC, id DESC LIMIT 1)
        WHERE ${content.map((c) => `${c} IS ?`).join(' AND ')})`)
      .bind(...k.map((c) => row[c]), ...id.map((c) => row[c]), ...content.map((c) => row[c])).run();
    return { ok: true, action: out.meta.changes ? 'recorded' : 'unchanged' };
  }

  /** controlState (deployment-evidence.js) from stored rows: value, none, unknown, stale or conflicting. */
  async function controlStateAsOf(key, facet, { as_of, max_age_ms = null }) {
    const t = when(as_of);
    if (!Object.hasOwn(CONTROL_FACETS, facet)) throw new TypeError(`unknown control facet ${facet}`);
    const rows = await all(`SELECT * FROM protocol_control_observations WHERE ${WHERE_KEY} AND facet = ? AND recorded_at <= ? ORDER BY recorded_at, id`, ...keyOf(key), facet, t);
    return controlState(rows.map(observationRecord), { as_of, max_age_ms });
  }

  /**
   * Apply one stored #508 control event. Replaying it, or replaying an event
   * older than the open deployment, changes nothing.
   */
  async function applyControlEvent(event, { protocol_id, recorded_at, recorded_by }) {
    const env = event?.envelope || {};
    const chain_id = /^\d+$/.test(String(env.chain_id ?? '')) ? `eip155:${env.chain_id}` : env.chain_id;
    const address = String(env.value?.address ?? '').toLowerCase();
    const open = event?.family === 'implementation_change' ? await openDeployment({ protocol_id, chain_id, address }) : null;
    const ch = controlFactChangesFromEvent(event, { protocol_id, recorded_at, deployment: open ? deploymentRecord(open) : null });
    const p = { recorded_at, recorded_by, evidence_locator: `control-event:${event?.key}` };
    if (ch.deployment) {
      const seen = await db.prepare(`SELECT 1 AS n FROM protocol_deployments WHERE ${WHERE_KEY} AND source_ref = ?`).bind(protocol_id, chain_id, address, p.evidence_locator).first();
      if (seen) return { ok: true, action: 'unchanged', reason: ch.reason };
      return { ...(await recordDeployment(ch.deployment.opens, p)), effect: ch.reason };
    }
    if (!ch.observations.length) return { ok: true, action: 'none', reason: ch.reason };
    for (const o of ch.observations) { const r = await recordControlObservation(o, p); if (!r.ok) return r; if (r.action === 'unchanged') return { ...r, effect: ch.reason }; }
    return { ok: true, action: 'recorded', effect: ch.reason };
  }

  /** Record one audit report. The open row for the same report is closed and replaced when the content differs. */
  async function recordAudit(a, p) {
    const bad = provenanceProblems(p);
    if (!Number.isFinite(toMs(p?.observed_at))) bad.push('observed_at_missing');
    if (bad.length) return fail('invalid', bad);
    const v = validateAuditRecord(a);
    if (!v.ok) return fail('invalid', v.problems);
    const b = a.correspondence_basis || {};
    if (['matches', 'changed-since'].includes(a.correspondence) && !(b.chain_id && b.address && b.as_of && b.source_ref && (b.implementation_commit || b.implementation_code_hash))) {
      return fail('invalid', ['correspondence_basis_incomplete']);
    }
    const row = auditRow(a, p);
    if (row.recorded_at < row.observed_at) return fail('invalid', ['recorded_before_observed']);
    const lost = lostFields(a, auditRecord(row));
    if (lost.length) return fail('not_storable', lost.map((f) => `not_storable:${f}`));
    const open = await db.prepare('SELECT * FROM protocol_audit_records WHERE protocol_id = ? AND report_ref = ? AND valid_to IS NULL').bind(a.protocol_id, a.report_ref).first();
    if (open && canonical(auditRecord(open)) === canonical(a)) return { ok: true, action: 'unchanged' };
    return order(open, row) || replace('protocol_audit_records', open, row, row.recorded_at);
  }

  /** Audit records of a protocol as known at as_of. A list, never a count to score. */
  async function auditsAsOf(protocol_id, { as_of }) {
    const t = when(as_of);
    return (await all(`SELECT * FROM protocol_audit_records WHERE protocol_id = ? AND recorded_at <= ? AND valid_from <= ? AND (closed_at IS NULL OR closed_at > ?)
      ORDER BY report_date DESC, report_ref`, protocol_id, t, t, t)).map(auditRecord);
  }

  return { recordDeployment, tombstoneDeployment, deploymentAsOf, recordControlObservation, controlStateAsOf, applyControlEvent, recordAudit, auditsAsOf };
}
