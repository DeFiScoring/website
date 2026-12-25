// tools/intel/ci/rekey.mjs: derived ids and keys after redaction (INT-007, INT-015).
//
// Ids and cross-run keys are hashes of names and paths. When redaction changes
// one of those, the ids below it no longer match, so they are derived again.
// Redaction writes fixed markers, so the new keys are stable across runs.
import { deriveId, testKey, assertionKey } from "./schema.mjs";

const REFS = ["provenance", "run", "attempt", "job", "test", "assertion"];

/** Records of one valid artifact, in order, after redaction -> the same records with consistent ids, keys and references. */
export function rekey(records) {
  const ids = new Map(), repository = new Map(), tests = new Map();
  return records.map((input) => {
    const r = { ...input }, kind = r.schema.split("/")[1];
    if (kind !== "provenance") for (const f of REFS) if (ids.has(r[f])) r[f] = ids.get(r[f]);
    if (kind === "test") r.key = testKey({ repository: repository.get(r.provenance), source_path: r.source_path, suite: r.suite });
    if (kind === "assertion") {
      // Two names can become equal, so occurrences are counted again.
      const t = tests.get(r.test);
      r.occurrence = (t.names.get(r.name) || 0) + 1;
      t.names.set(r.name, r.occurrence);
      r.key = assertionKey({ test_key: t.key, name: r.name, occurrence: r.occurrence });
    }
    r.id = deriveId(kind, r);
    ids.set(input.id, r.id);
    if (kind === "provenance") repository.set(r.id, r.repository);
    if (kind === "test") tests.set(r.id, { key: r.key, names: new Map() });
    return r;
  });
}
