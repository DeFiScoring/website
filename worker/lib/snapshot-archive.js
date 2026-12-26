// worker/lib/snapshot-archive.js
// ----------------------------------------------------------------------------
// The immutable copy of a rank snapshot (#165, storage rules of #114 / #196).
//
// One object per snapshot content: the builder's declared input, the header
// and every row, as canonical JSON under replay/ in the evidence store. The
// key is the sha256 of the bytes, writes are create-only, and a read whose
// bytes do not hash to their name returns nothing.
//
// The body holds no publication time, revision or snapshot id, so writing the
// same content again is a no-op. It is written before the snapshot becomes
// public (publishSnapshot's `archive` option): a snapshot is never public
// without its copy, and a copy whose publication then failed is unreferenced.
//
// The manifest row names the snapshot (cohort, declared time, content hash),
// which is how a copy is found; no other table points to it. Its licence class
// is left empty on purpose: the store then reports it as restricted.
// Contract: docs/data-contracts/snapshot-builder.md.
// ----------------------------------------------------------------------------

import { putObject, readObject, OBJECT_STATE, READ_STATE } from './evidence-store.js';
import { canonicalJson, replaySnapshot } from './rank-snapshot.js';

export const SNAPSHOT_ARCHIVE_FORMAT = 'rank-snapshot-archive/1';
export const SNAPSHOT_EVIDENCE_TYPE = 'rank_snapshot';
const sourceId = (cohort_id) => `rank-cohort:${cohort_id}`;

/** The exact text stored for a build. `input` is what buildSnapshot was given. */
export function archiveText(input, built) {
  return canonicalJson({ format: SNAPSHOT_ARCHIVE_FORMAT, input, header: built.header, rows: built.rows });
}

async function check(text) {
  let archive;
  try { archive = JSON.parse(text); } catch { return { ok: false, reason: 'unparseable' }; }
  if (archive?.format !== SNAPSHOT_ARCHIVE_FORMAT || !archive.input || !archive.header || !Array.isArray(archive.rows)) return { ok: false, reason: 'bad-format' };
  let r;
  try { r = await replaySnapshot(archive); } catch { return { ok: false, reason: 'does-not-replay' }; }
  return r.match ? { ok: true, content_hash: r.expected, archive } : { ok: false, reason: 'does-not-replay' };
}

/**
 * Store the copy, then read it back. Text that does not rebuild the snapshot
 * is never stored. Returns { ok: true, ref, state: 'stored' | 'duplicate' } or
 * { ok: false, reason }.
 */
export async function archiveSnapshot(store, input, built, { now }) {
  if (!store) return { ok: false, reason: 'no-immutable-store' };
  const body = archiveText(input, built);
  const sound = await check(body);
  if (!sound.ok) return { ok: false, reason: sound.reason };
  const { cohort_id, snapshot_at, content_hash } = built.header;
  if (sound.content_hash !== content_hash) return { ok: false, reason: 'other-snapshot' };
  let put;
  try {
    put = await putObject(store, { cls: 'replay', body, envelope: { evidence_type: SNAPSHOT_EVIDENCE_TYPE, sub_kind: content_hash, source_id: sourceId(cohort_id), observed_at: snapshot_at } }, { now });
  } catch (e) {
    console.error('[snapshot-archive] write failed:', e?.message || e);
    return { ok: false, reason: 'store-unavailable' };
  }
  if (put.state !== OBJECT_STATE.STORED && put.state !== OBJECT_STATE.DUPLICATE) return { ok: false, reason: put.reason ?? put.state };
  const back = await verifySnapshotArchive(store, put.ref);
  return back.ok ? { ok: true, ref: put.ref, state: put.state } : { ok: false, ref: put.ref, reason: back.reason };
}

/** Read a copy, verify its bytes, and rebuild the snapshot from it. */
export async function verifySnapshotArchive(store, ref) {
  let r;
  try { r = await readObject(store, ref); } catch (e) {
    console.error('[snapshot-archive] read failed:', e?.message || e);
    return { ok: false, reason: 'store-unavailable' };
  }
  if (r.state !== READ_STATE.OK) return { ok: false, reason: r.state };
  return check(new TextDecoder().decode(r.bytes));
}

/** The stored copy of a snapshot, by what it holds: { ref, state } or null. */
export async function findSnapshotArchive(db, { cohort_id, snapshot_at, content_hash }) {
  return (await db.prepare(
    `SELECT ref, state FROM evidence_objects
      WHERE source_id = ? AND observed_at = ? AND sub_kind = ? AND cls = 'replay' AND evidence_type = ?
      ORDER BY state DESC, ingested_at, ref LIMIT 1`, // 'stored' before 'expired'
  ).bind(sourceId(cohort_id), snapshot_at, content_hash, SNAPSHOT_EVIDENCE_TYPE).first()) || null;
}
