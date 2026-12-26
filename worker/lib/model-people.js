/* The person behind a model change (#117, #185; migration 0088).
 *
 * Public model records name roles. One person can hold two roles, so comparing
 * roles does not stop someone approving their own change. A version registered
 * with `author_ref` therefore needs another person for its review and for its
 * promotion. References are opaque sha256 values and stay out of every public
 * record.
 *
 * A route must take the reference from the signed-in account with personRef(),
 * never from the request.
 */
import { governanceCutover } from './model-monitoring.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const REF = /^sha256:[0-9a-f]{64}$/;

export class ModelPersonError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** The opaque reference for a signed-in account. */
export function personRef(accountId) {
  if (typeof accountId !== 'string' || !accountId) throw new ModelPersonError('person_required');
  return `sha256:${bytesToHex(sha256(new TextEncoder().encode(`model-person:${accountId}`)))}`;
}

/** The statement that records the author with a new version; [] when none is given. */
export function authorStatement(db, version_id, author_ref, at) {
  if (author_ref == null) return [];
  if (!REF.test(author_ref)) throw new ModelPersonError('bad_person_ref');
  return [insert(db, version_id, 'author', author_ref, at)];
}

/** The recorded author, { person_ref }, or null; also null before migration 0088. */
export async function authorOf(db, version_id) {
  const known = await db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'model_version_people'").first();
  return known ? db.prepare("SELECT person_ref FROM model_version_people WHERE version_id = ? AND act = 'author'").bind(version_id).first() : null;
}

/**
 * Whether this version had to name its author and does not: created since the recorded governance cutover (#526).
 * promote() lists it with the other findings, so the admin view shows it too.
 */
export async function authorMissing(db, version_id) {
  const cutover_at = await governanceCutover(db);
  if (!cutover_at) return false;
  const v = await db.prepare('SELECT created_at FROM model_versions WHERE version_id = ?').bind(version_id).first();
  return !!v && !(Date.parse(v.created_at) < Date.parse(cutover_at)) && !await authorOf(db, version_id);
}

/**
 * The statement that goes before a review or a promotion, in the same batch.
 * [] for a version that was registered without a person, which then may not be
 * given one here either: nobody could tell whether it is the author. A
 * version created since the governance cutover needs its author.
 */
export async function deciderStatement(db, version_id, act, person_ref, at) {
  if (person_ref != null && !REF.test(person_ref)) throw new ModelPersonError('bad_person_ref');
  const author = await authorOf(db, version_id);
  if (!author) {
    if (person_ref != null || (act === 'review' && await authorMissing(db, version_id))) throw new ModelPersonError('author_unknown');
    return [];
  }
  if (person_ref == null) throw new ModelPersonError('person_required');
  if (person_ref === author.person_ref) throw new ModelPersonError(act === 'review' ? 'self_approval' : 'self_promotion');
  return [insert(db, version_id, act, person_ref, at)];
}

const insert = (db, version_id, act, ref, at) =>
  db.prepare('INSERT INTO model_version_people (version_id, act, person_ref, at) VALUES (?,?,?,?)').bind(version_id, act, ref, at);
