// worker/lib/history/tariff.js — price of one Chain History answer (#1882)
// ----------------------------------------------------------------------------
// A tariff is a versioned document in whole credits. No tariff is committed:
// without one nothing is priced and nothing is sold. It shares nothing with the
// AI price book (#857).
//
//   { schema, version, state: 'test' | 'approved', approval, cache_hits, repeats,
//     methods: { [method]: { units, credits_per_unit } } }
//
// `repeats` is { free, within_s }: how often, and for how long after the charge, a
// paid key gets its answer again. null: not decided, so no repeat
// is served. Only a test tariff may leave it so.
// `cache_hits` is the disclosed cache rule: 'same_price' or 'free'. How many
// sources were asked never changes a price.
// ----------------------------------------------------------------------------

export const TARIFF_SCHEMA = 'chain-history-tariff/1';
/** Largest amount in one movement or balance. Sums stay exact in a JavaScript number and in SQLite. */
export const MAX_CREDITS = 1e12;
export const whole = (v, min = 0) => Number.isSafeInteger(v) && v >= min && v <= MAX_CREDITS;

/** Problems in a tariff for a ledger of this mode ([] when usable). */
export function tariffProblems(t, mode) {
  if (!t || typeof t !== 'object' || t.schema !== TARIFF_SCHEMA) return ['schema'];
  const p = [];
  if (!whole(t.version, 1)) p.push('version');
  if (t.cache_hits !== 'same_price' && t.cache_hits !== 'free') p.push('cache_hits');
  // A customer whose charge was unconfirmed gets the answer only by a repeat, so a real tariff needs one.
  if ((t.repeats !== null || t.state !== 'test') && !(whole(t.repeats?.free, 1) && whole(t.repeats?.within_s, 1))) p.push('repeats');
  if (mode === 'test' ? t.state !== 'test' : t.state !== 'approved') p.push('state');
  const a = t.approval;
  if (t.state === 'approved' && !(a && /^role:[a-z][a-z-]*$/.test(a.by || '') && /^\d{4}-\d{2}-\d{2}$/.test(a.on || '') && a.reference)) p.push('approval');
  const ms = t.methods && typeof t.methods === 'object' && !Array.isArray(t.methods) ? Object.entries(t.methods) : [];
  if (!ms.length) p.push('methods');
  for (const [name, m] of ms) if (!/^[a-zA-Z][\w.]{0,63}$/.test(name) || !whole(m?.units, 1) || !whole(m?.credits_per_unit, 1) || !whole(m.units * m.credits_per_unit, 1)) p.push(`method ${name}`);
  return p;
}

/** Most one answer of `method` can cost, or null when it has no price. */
export function quote(tariff, method) {
  const m = tariff && Object.hasOwn(tariff.methods, method) ? tariff.methods[method] : null;
  return m ? { tariff_version: tariff.version, units: m.units, max_credits: m.units * m.credits_per_unit, cache_hits: tariff.cache_hits, repeats: tariff.repeats } : null;
}
