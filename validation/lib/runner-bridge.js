// Bridge from the #251 baselines (validation/lib/baselines.js) to the #248
// walk-forward runner and #251 comparison rule owned by session 05
// (scripts/validation/walk-forward.mjs, baseline-comparison.mjs).
//
// The runner hands models a guarded as-of view; the baselines read a built
// pit-archive/1 archive. The bridge routes every archive entry a baseline
// touches through `view.entry(i)`, so the runner's look-ahead guard sees,
// records and (on a violation) rejects each read exactly as it does for a
// class model. Nothing in either side is reimplemented.
//
// Baseline identity persists into reports: id = "<descriptor id>@<version>",
// version = the descriptor hash pinned in validation/baselines/descriptors.json.
import { BASELINES, DESCRIPTORS, descriptorHash } from "./baselines.js";

/** Index of each archive entry object in archive.entries, for view.entry(i). */
function indexer(archive) {
  const idx = new Map();
  archive.entries.forEach((e, i) => idx.set(e, i));
  return (e) => {
    const i = idx.get(e);
    if (i === undefined) throw new Error("bridge: baseline read an entry that is not in the runner's entry list");
    return i;
  };
}

/**
 * A ranking baseline in the shape `fromRanking` expects:
 *   { id, version, kind, rank(view) -> { severity: Map, abstained: Map } }
 * Severity is derived from rank only (rank 1 = riskiest -> highest severity),
 * never from the raw value, because directions differ per baseline and cap
 * values are exact decimal strings.
 */
export function rankingBaseline(archive, name, { universe, descriptor = DESCRIPTORS[name] } = {}) {
  const fn = BASELINES[name];
  if (!fn) throw new Error(`unknown baseline ${name}`);
  const indexOf = indexer(archive);
  return {
    id: `${descriptor.id}@${descriptor.version}`,
    version: descriptorHash(descriptor),
    kind: name,
    rank(view) {
      // A baseline reads the same entries again for every subject. Within one
      // ranking the decision time is fixed, so each entry is guarded on its
      // first read; the next ranking starts with an empty set.
      const guarded = new Set();
      const onRead = (e) => {
        if (guarded.has(e)) return;
        view.entry(indexOf(e));
        guarded.add(e);
      };
      const out = fn(archive, { universe, decision_time: view.decision_time, descriptor, onRead });
      const n = out.counts.ranked;
      return {
        severity: new Map(out.ranked.map((r) => [r.subject_id, n - r.rank + 1])),
        abstained: new Map(out.abstained.map((a) => [a.subject_id, a.reason])),
      };
    },
  };
}

/** All three baselines, wrapped by the runner's own `fromRanking`. */
export function runnerBaselines(archive, fromRanking, opts) {
  return Object.keys(BASELINES).map((name) => fromRanking(rankingBaseline(archive, name, opts)));
}
