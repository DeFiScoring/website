/* D1 store of the point-in-time input archive (#245).
 *
 * Library over migrations/0079_pit_archive.sql. The format and the as-of rules
 * are validation/lib/pit-archive.js (docs/data-contracts/pit-archive.md). That
 * module is offline tooling, so the caller passes its admitObservation /
 * admitMembership in as `admit`; every row written here has been through it.
 *
 * Publication: publishCohort() (snapshot.js) writes the entries and the input
 * links in the same batch as the snapshot. If any of them fails, nothing is
 * published and the last complete cohort stays current.
 */
import { canonicalJson, assertRole, assertPublicReason } from './model-registry.js';

export class ArchiveStoreError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

// Lineage statuses the archive format has no word for. They hold no value, so
// they are stored as a gap that names the collector's status.
const AS_GAP = new Set(['insufficient', 'unpriced']);

/** The one opening row, or null while the archive is not open (or 0079 is not applied yet). */
export async function archiveOpening(db) {
  try {
    return await db.prepare('SELECT opened_at, actor_role, reason FROM pit_archive_opening WHERE opening_id = 1').first();
  } catch (e) {
    if (/no such table: pit_archive_opening/.test(String(e?.message))) return null;
    throw e;
  }
}

/** Open the archive: from now on a snapshot is published only with its inputs archived. Recorded once; there is no close. */
export async function openArchive(db, { actor_role, reason, at }) {
  assertRole(actor_role);
  assertPublicReason(reason);
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) throw new ArchiveStoreError('bad_time', String(at));
  if (await archiveOpening(db)) throw new ArchiveStoreError('already_open');
  await db.prepare('INSERT INTO pit_archive_opening (opening_id, opened_at, actor_role, reason) VALUES (1,?,?,?)').bind(at, actor_role, reason).run();
}

/**
 * Archive deliveries for the input observations of some evaluations:
 * [{ observation_id, delivery }]. Observations that were not counted are
 * delivered too, with their status and reason, so the archive shows what the
 * run saw. `storageClassFor(licence_id)` names the storage class.
 */
export async function evaluationDeliveries(db, evaluation_ids, { storageClassFor }) {
  if (!evaluation_ids.length) return [];
  const { results } = await db.prepare(
    `SELECT DISTINCT o.observation_id, o.subject_id, o.unit, o.envelope_json, o.status, o.value_text, o.source_id, o.metric_key, o.observed_at, o.ingested_at
     FROM evaluation_inputs ei JOIN feature_inputs fi ON fi.feature_id = ei.feature_id JOIN observations o ON o.observation_id = fi.observation_id
     WHERE ei.evaluation_id IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(evaluation_ids)).all();
  return results.map((o) => {
    const status = o.status === 'stale' ? 'observed' : AS_GAP.has(o.status) ? 'unavailable' : o.status;
    return {
      observation_id: o.observation_id,
      delivery: { kind: 'observation', subject_id: o.subject_id.replace(/^[a-z_]+:/, ''), source: o.source_id, dataset: o.metric_key, observed_at: o.observed_at,
        effective_date: o.observed_at.slice(0, 10), unit: o.unit, value: o.value_text, status,
        ...(status === 'observed' || status === 'observed_zero' ? {} : { reason: `collector_${o.status}` }),
        storage_class: storageClassFor(JSON.parse(o.envelope_json).licence_id), ingested_at: o.ingested_at },
    };
  });
}

const versionKey = (e) => (e.kind === 'membership'
  ? ['m', e.universe, e.subject_id, e.valid_from] : ['o', e.subject_id, e.source, e.dataset, e.observed_at]).join('|');

/** One statement that writes admitted entries. A redelivery is a no-op. */
export function entriesStatement(db, entries, recorded_at) {
  const rows = entries.map((e) => ({ h: e.content_hash, t: e.ingested_at, k: e.kind, s: e.subject_id, v: versionKey(e), c: e.storage_class ?? null, j: canonicalJson(e) }));
  return db.prepare(
    `INSERT INTO pit_archive_entries (content_hash, ingested_at, kind, subject_id, version_key, storage_class, entry_json, recorded_at)
     SELECT json_extract(value,'$.h'), json_extract(value,'$.t'), json_extract(value,'$.k'), json_extract(value,'$.s'), json_extract(value,'$.v'),
            json_extract(value,'$.c'), json_extract(value,'$.j'), ? FROM json_each(?)`,
  ).bind(recorded_at, JSON.stringify(rows));
}

/** Write admitted entries that belong to no snapshot: cohort membership, outages, collector output. */
export async function writeEntries(db, entries, recorded_at) {
  if (entries.length) await entriesStatement(db, entries, recorded_at).run();
}

/**
 * The statements that archive one snapshot's inputs, for the publication
 * batch. The links go in after the snapshot row. Throws when an input cannot
 * be admitted: publishing without it would leave a gap nobody sees.
 */
export async function snapshotArchiveStatements(db, { snapshot_id, evaluation_ids, recorded_at, admit, storageClassFor, options = {} }) {
  const inputs = (await evaluationDeliveries(db, evaluation_ids, { storageClassFor }))
    .map(({ observation_id, delivery }) => ({ observation_id, entry: admit(delivery, options) }));
  if (!inputs.length) return { entries: [], links: [] };
  const links = inputs.map(({ observation_id, entry }) => ({ o: observation_id, h: entry.content_hash, t: entry.ingested_at }));
  return {
    entries: [entriesStatement(db, inputs.map((i) => i.entry), recorded_at)],
    links: [db.prepare(
      `INSERT INTO pit_snapshot_inputs (snapshot_id, observation_id, content_hash, ingested_at)
       SELECT ?, json_extract(value,'$.o'), json_extract(value,'$.h'), json_extract(value,'$.t') FROM json_each(?)`,
    ).bind(snapshot_id, JSON.stringify(links))],
  };
}

/** Stored entries known at `known_at` (all of them without it), for archiveFromStored() in validation/lib/pit-archive.js. */
export async function storedEntries(db, { known_at = null } = {}) {
  const { results } = await db.prepare(
    `SELECT entry_json FROM pit_archive_entries ${known_at ? 'WHERE ingested_at <= ?' : ''} ORDER BY ingested_at, content_hash`,
  ).bind(...(known_at ? [new Date(known_at).toISOString()] : [])).all();
  return results.map((r) => JSON.parse(r.entry_json));
}

/** What may be stated about the archive. The first date is null until something is stored, never a guess. */
export async function archiveStatus(db) {
  const opening = await archiveOpening(db);
  let row = null;
  try { row = await db.prepare('SELECT COUNT(*) AS n, MIN(ingested_at) AS first FROM pit_archive_entries').first(); } catch (e) {
    if (!/no such table: pit_archive_entries/.test(String(e?.message))) throw e;
  }
  return { open: !!opening, opened_at: opening?.opened_at ?? null, entries: row?.n ?? 0, first_archive_date: row?.first ? row.first.slice(0, 10) : null };
}
