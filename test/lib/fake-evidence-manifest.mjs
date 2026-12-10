// In-memory stand-in for the D1 `evidence_objects` manifest (#196).
// insertIfAbsent models INSERT ... ON CONFLICT(ref) DO NOTHING; tombstone
// models the single permitted state change (stored -> expired).
export function createFakeEvidenceManifest() {
  const rows = new Map();
  let failing = 0;
  let failingTombstones = 0;
  return {
    async get(ref) { const r = rows.get(ref); return r ? structuredClone(r) : null; },
    async insertIfAbsent(row) {
      if (failing > 0) { failing--; throw new Error("injected D1 failure"); }
      if (rows.has(row.ref)) return false;
      rows.set(row.ref, structuredClone(row));
      return true;
    },
    async tombstone(ref, { rule, reason, at }) {
      if (failingTombstones > 0) { failingTombstones--; throw new Error("injected D1 tombstone failure"); }
      const r = rows.get(ref);
      if (!r) throw new Error("no row");
      r.state = "expired"; r.tombstone_rule = rule; r.tombstone_reason = reason; r.expired_at = at;
    },
    failInserts(n = 1) { failing = n; },
    failTombstones(n = 1) { failingTombstones = n; },
    all() { return [...rows.values()].map((r) => structuredClone(r)); },
  };
}
