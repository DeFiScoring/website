/* Guarded as-of view over archive entries in the pit-archive/1 shape (#245).
 *
 * Offline validation tooling (#248). A view at decision time D exposes every
 * entry key, but reading an entry that was ingested after D (knowledge it
 * could not have had) or observed after D (a window ending after the
 * decision) throws LookAheadError naming the record and both times. The view
 * also records every entry it served, so a run can report what a fold read.
 *
 * Entry fields (pit-archive/1): kind 'observation' | 'membership';
 * observations: subject_id, source, dataset, observed_at, ingested_at, value,
 * status; membership: universe, subject_id, valid_from, valid_to, end_reason,
 * ingested_at. Restatements are later entries for the same version key.
 */

export class LookAheadError extends Error {
  constructor(entry, decision_time, why) {
    super(`look-ahead: ${why} — record ${entry.subject_id}/${entry.dataset || entry.universe}/${entry.source || ''}@${entry.observed_at || entry.valid_from} ` +
      `ingested_at=${entry.ingested_at} observed_at=${entry.observed_at || '-'} decision_time=${decision_time}`);
    this.code = 'look_ahead';
    this.entry = entry;
    this.decision_time = decision_time;
  }
}

// A run reads the same few hundred times millions of times over, so each text
// is parsed once. The key is the text and never the entry: an entry whose time
// changes is parsed again, and a text that is no time stays NaN (refused).
const MAX_TIMES = 10000;
const times = new Map();
const ms = (t) => {
  if (typeof t !== 'string') return Date.parse(t);
  let v = times.get(t);
  if (v === undefined) {
    v = Date.parse(t);
    if (times.size >= MAX_TIMES) times.clear();
    times.set(t, v);
  }
  return v;
};

export function createView(entries, decision_time, { touched = [] } = {}) {
  const D = ms(decision_time);
  const guard = (e) => {
    // Written so that a time that cannot be read is refused as well.
    if (!(ms(e.ingested_at) <= D)) throw new LookAheadError(e, decision_time, 'entry ingested after decision time');
    if (e.kind === 'observation' && !(ms(e.observed_at) <= D)) throw new LookAheadError(e, decision_time, 'observation after decision time');
    touched.push(e);
    return e;
  };
  const known = (e) => ms(e.ingested_at) <= D && (e.kind !== 'observation' || ms(e.observed_at) <= D);
  const versionKey = (e) => e.kind === 'observation'
    ? `${e.subject_id}|${e.source}|${e.dataset}|${e.observed_at}`
    : `${e.universe}|${e.subject_id}|${e.valid_from}`;
  const content = (e) => JSON.stringify([e.value ?? null, e.status ?? null, e.valid_to ?? null, e.end_reason ?? null]);
  const latestKnown = (list) => {
    const byKey = new Map();
    for (const e of list) {
      if (!known(e)) continue;
      const key = versionKey(e);
      const prev = byKey.get(key);
      if (!prev || ms(e.ingested_at) > ms(prev.ingested_at)) byKey.set(key, e);
      // As in the archive (pit-archive.js): knowledge time has to order every restatement.
      else if (prev !== e && ms(e.ingested_at) === ms(prev.ingested_at) && content(e) !== content(prev)) {
        throw Object.assign(new Error(`ambiguous_restatement: two contents for ${key} at ${e.ingested_at}`), { code: 'ambiguous_restatement' });
      }
    }
    return [...byKey.values()];
  };

  return {
    decision_time,
    touched,
    /** Raw read of any entry by index: guarded. A model that reaches past the view fails here. */
    entry(i) { return guard(entries[i]); },
    size() { return entries.length; },
    /** Observation series for one subject/dataset (optionally one source), latest version of each point, sorted by observed_at. */
    series(subject_id, dataset, { source = null, since = null } = {}) {
      const pts = latestKnown(entries.filter((e) => e.kind === 'observation' && e.subject_id === subject_id && e.dataset === dataset &&
        (!source || e.source === source) && (!since || ms(e.observed_at) >= ms(since))));
      return pts.map(guard).sort((a, b) => ms(a.observed_at) - ms(b.observed_at));
    },
    /** Universe membership at D as known at D: active members, and members already ended (with reason). */
    cohort(universe) {
      const m = latestKnown(entries.filter((e) => e.kind === 'membership' && e.universe === universe)).map(guard);
      const active = [], ended = [];
      for (const e of m) {
        if (ms(e.valid_from) > D) continue;
        if (e.valid_to && ms(e.valid_to) <= D) ended.push(e); else active.push(e);
      }
      return { active: active.map((e) => e.subject_id).sort(), ended };
    },
  };
}
