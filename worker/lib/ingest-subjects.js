// worker/lib/ingest-subjects.js — which subjects market ingestion asks for (#162).
//
// Read from the registry, never a hand-kept list:
//   - the inclusion decision in force (#153). `included` and `unranked` are
//     asked for: an unranked subject may only lack data. `excluded` and
//     `pending` subjects are not.
//   - the provider's own id for the subject (#154). A disputed mapping, or two
//     current ids for one subject, is left out and reported. Never guessed.
//
// Nothing calls this until a source is registered (INGEST_ENABLED is off).
import { _internals as R } from './registry.js';
import { decisionsAt } from './inclusion.js';

export const INGESTED_DECISIONS = Object.freeze(['included', 'unranked']);

/**
 * providers: { [source_id]: provider } — the registry's provider name for each
 * market source. Returns
 *   { subjects: [{ subject_type, subject_id, provider_ids }],   // sorted by id
 *     skipped: [{ subject_id, source_id, reason: 'disputed'|'ambiguous'|'unmapped' }] }
 * A subject no source can be asked about is only in `skipped`. A failed read
 * throws: an empty list would look like a finished cycle.
 */
export async function registrySubjects(db, providers, { at = Date.now() } = {}) {
  const decided = [...(await decisionsAt(db, at)).values()].filter((d) => INGESTED_DECISIONS.includes(d.decision));
  const ids = {}; // source_id → subject_id → { ids: Set, disputed }
  for (const [source, provider] of Object.entries(providers)) {
    const { results } = await db.prepare(
      `SELECT provider_id, subject_id, state FROM registry_identifier_mappings
        WHERE provider = ? AND provider_id_kind IN ('asset', 'collection') AND ${R.AS_OF_SQL}`,
    ).bind(provider, ...R.asOfBinds(at, at)).all();
    // A provider id claimed by two subjects is ambiguous for both.
    const owners = new Map();
    for (const r of results) owners.set(r.provider_id, (owners.get(r.provider_id) || new Set()).add(r.subject_id));
    ids[source] = new Map();
    for (const r of results) {
      const e = ids[source].get(r.subject_id) || { ids: new Set(), disputed: false, shared: false };
      e.ids.add(r.provider_id);
      if (r.state === 'disputed') e.disputed = true;
      if (owners.get(r.provider_id).size > 1) e.shared = true;
      ids[source].set(r.subject_id, e);
    }
  }
  const subjects = [], skipped = [];
  for (const d of decided.sort((a, b) => (a.subject_id < b.subject_id ? -1 : 1))) {
    const provider_ids = {};
    for (const source of Object.keys(providers)) {
      const m = ids[source].get(d.subject_id);
      const reason = !m ? 'unmapped' : m.disputed ? 'disputed' : m.ids.size > 1 || m.shared ? 'ambiguous' : null;
      if (reason) skipped.push({ subject_id: d.subject_id, source_id: source, reason });
      else provider_ids[source] = [...m.ids][0];
    }
    if (Object.keys(provider_ids).length) subjects.push({ subject_type: d.subject_type, subject_id: d.subject_id, provider_ids });
  }
  return { subjects, skipped };
}
