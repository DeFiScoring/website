// The recovery generation as D1 tests it (#755, migration 0090).
//
// recovery-fence.js asks the control record before a publication. That record
// lives outside D1, so a writer could pause after the answer and still write
// after a whole recovery. D1 therefore keeps a copy of the generation, and the
// publishing batch carries a permit that D1 refuses unless its generation is
// current: check and write are one transaction.
//
// The copy is not an authority. A restore rewinds it, so nothing here may
// answer "may I publish?" from D1 alone.
import { FENCE_STATE } from './recovery-fence.js';

/** The first statement of a batch that makes `snapshotId` public. */
export const permitStatement = (db, snapshotId, { generation, now }) => db.prepare(
  'INSERT INTO publication_permits (snapshot_id, generation, granted_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
).bind(snapshotId, generation, now);

/** D1 refused the batch because its generation is not current. The batch wrote nothing. */
export const refusedByWriteFence = (e) => /publication_fence: /.test(String(e?.message ?? e));

const missing = (e) => /no such table: (main\.)?publication_fence/.test(String(e?.message ?? e));

/**
 * D1's copy: { generation, state, control_version, synced_at }, or null when
 * none was made or migration 0090 is not applied. Any other failure throws.
 */
export async function readWriteFence(db) {
  try {
    return await db.prepare('SELECT generation, state, control_version, synced_at FROM publication_fence WHERE id = 1').first() ?? null;
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
}

/**
 * Copy the control record into D1. Run it after every step that changes the
 * record: initialise, rotate, reopen, close. After a restore it must run
 * before publishedSnapshots(). While draining (quiesced) admitted writers may
 * still finish, so the copy stays open.
 *
 * { ok: false, error } leaves D1 as it was. 'copy_is_newer' means that D1 has
 * seen a later record than this one: another sync won, or the control record
 * was lost and created again, which is for the operator to resolve.
 */
export async function syncWriteFence(db, control, { now }) {
  let r;
  try { r = await control.get(); } catch { return { ok: false, error: 'authority_unavailable' }; }
  const state = r.state === FENCE_STATE.OPEN || r.state === FENCE_STATE.QUIESCED ? 'open' : 'closed';
  try {
    await db.prepare(`INSERT INTO publication_fence (id, generation, state, control_version, synced_at) VALUES (1, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET generation = excluded.generation, state = excluded.state,
        control_version = excluded.control_version, synced_at = excluded.synced_at`).bind(r.generation, state, r.version, now).run();
  } catch (e) {
    if (refusedByWriteFence(e)) return { ok: false, error: 'copy_is_newer' };
    throw e;
  }
  return { ok: true, generation: r.generation, state, control_version: r.version };
}

/**
 * May the public read paths serve what D1 calls published? Not while its copy
 * is closed: a restore is being checked, and a corrected snapshot may be back
 * in its old version. Without a copy nothing was fenced, and reads go on.
 */
export const publicationsReadable = async (db) => ((await readWriteFence(db))?.state ?? 'open') === 'open';
