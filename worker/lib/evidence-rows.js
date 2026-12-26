/* Shared by the #506 and #507 evidence stores: comparing a record with what
 * its row gives back, so a field with no column is refused, never dropped. */

/** Key-order-free JSON. null, undefined and absent are the same thing here. */
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).filter((k) => v[k] != null).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Top-level fields that differ between the record given and the record its row gives back. */
export function lostFields(given, stored) {
  return [...new Set([...Object.keys(given), ...Object.keys(stored)])].filter((k) => canonical(given[k]) !== canonical(stored[k])).sort();
}

export const toMs = (iso) => Date.parse(iso);
export const toIso = (t) => (t == null ? null : new Date(Number(t)).toISOString());

/** The only tables insertRow may write. Market and chain observations go through applyBatch. */
const INSERTABLE = new Set(['protocol_deployments', 'protocol_audit_records',
  'external_loss_events', 'external_loss_event_subjects', 'external_loss_event_sources']);

/** INSERT for one row object. */
export function insertRow(db, table, row) {
  if (!INSERTABLE.has(table)) throw new TypeError(`insertRow does not write ${table}`);
  const k = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${k.join(', ')}) VALUES (${k.map(() => '?').join(', ')})`).bind(...k.map((c) => row[c] ?? null));
}

/** True when a write was refused by one of the tables' own guards (a race, or a broken rule). */
export const refusedByGuard = (e) => /one_open|close the open row|UNIQUE constraint|consecutive|sealed|overlaps a closed row|append-only|immutable/i.test(String(e?.message || e));
