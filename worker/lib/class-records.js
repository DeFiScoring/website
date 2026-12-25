/* Record checks shared by the asset-class models (#187 to #192). Pure functions, no I/O.
 *
 * A list of adverse records (halts, incidents, suspensions, freezes, gates) is
 * evidence in both directions: its entries raise severity, and an empty list
 * means "none recorded". So a list that is missing, or an entry that cannot be
 * placed in time, must never read as "none". The caller reports the dimension
 * as `insufficient` instead of dropping the entry.
 */
const ms = (t) => (typeof t === 'string' ? Date.parse(t) : NaN);

export const finite = (x) => typeof x === 'number' && Number.isFinite(x);
export const nonNegative = (x) => finite(x) && x >= 0;
export const share = (x) => finite(x) && x >= 0 && x <= 1;
export const hasDate = (t) => !Number.isNaN(ms(t));

/** The value when it is a list, else an empty one. Only for lists whose absence is handled elsewhere or carries no risk. */
export const listOf = (x) => (Array.isArray(x) ? x : []);

/** Entries of a list that fail `ok`; null when there is no list at all. */
export function incompleteRecords(list, ok) {
  if (!Array.isArray(list)) return null;
  return list.filter((r) => !(r && typeof r === 'object' && ok(r))).length;
}

/** An interval with a start, and an end that is either absent (still open) or not before the start. */
export const openInterval = (r) => hasDate(r.start) && (r.end == null || (hasDate(r.end) && ms(r.end) >= ms(r.start)));
/** An interval with both ends. */
export const closedInterval = (r) => hasDate(r.start) && hasDate(r.end) && ms(r.end) >= ms(r.start);

/** One step of an exit-cost ladder that can be read: a cost, or an explicit lack of depth. */
export const usableStep = (s) => s?.state === 'insufficient_depth' || (s?.state === 'assessed' && nonNegative(s.best_cost_bps));
