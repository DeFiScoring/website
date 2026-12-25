// worker/lib/stated-value.js
// ----------------------------------------------------------------------------
// Whether an observation states a value at all (#505, #514). Pure, no I/O.
//
// Null, an empty text, NaN, an infinity, an empty object or list, and the words
// a source uses for "I do not know" are not values. One such part inside an
// object makes the whole value unusable: half a fact is not a fact. An empty
// list inside an object is a value ("no bypass holders"); an empty object is not.
// ----------------------------------------------------------------------------

/** Texts that say there is no value. `none` is not here: it can be an answer. */
export const NO_VALUE_WORDS = Object.freeze(['unknown', 'null', 'undefined', 'nan', 'infinity', '-infinity',
  'n/a', 'na', 'not available', 'not known', 'not stated', 'not disclosed', 'undisclosed', 'unavailable', 'tbd', 'pending', '-', '--', '\u2013', '\u2014', '?']);

function part(v, negative, depth) {
  if (typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v) && (negative || v >= 0);
  if (typeof v === 'string') { const s = v.trim().toLowerCase(); return s !== '' && !NO_VALUE_WORDS.includes(s); }
  if (!v || typeof v !== 'object' || depth > 8) return false;
  if (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return false;
  if (depth && !Array.isArray(v) && !Object.keys(v).length) return false;
  return Object.values(v).every((x) => part(x, negative, depth + 1));
}

/** True when `v` is a usable value. `negative: false` also refuses a number below zero. */
export function isStatedValue(v, { negative = true } = {}) {
  if (v && typeof v === 'object' && Object.keys(v).length === 0) return false;
  return part(v, negative, 0);
}
