// Evidence ablation (#187 to #192): blank one input at a time and compare.
//
// Rule: an input that is missing or cannot be read must never make a subject
// look safer. After blanking, each dimension that is still assessed must have
// a finite severity that is no lower than before, and a dimension that was not
// assessed must stay so. The one exception is a lower confidence level: a model
// may keep its reading if it says that it now knows less.
//
// Numbers are also replaced by values that are not finite, and by the smallest
// and largest ones a number can hold. Whatever comes in, no figure that goes
// out may be NaN or infinite: JSON writes both as null, so a reader could not
// tell a failed calculation from a figure that was never there.
//
// Pure functions. Synthetic fixtures only.
const LEVELS = ["Low confidence", "Medium confidence", "High confidence"];
const DELETE = Symbol("delete");

/** Paths of a dossier. A list is sampled at its first two entries and its last. */
export function inputPaths(o, at = []) {
  if (o === null || typeof o !== "object") return at.length ? [at] : [];
  const keys = Array.isArray(o) ? [...new Set([0, 1, o.length - 1])].filter((i) => i >= 0 && i < o.length) : Object.keys(o);
  return [...(at.length ? [at] : []), ...keys.flatMap((k) => inputPaths(o[k], [...at, k]))];
}
const pathName = (p) => p.map((k) => (typeof k === "number" ? "[]" : k)).join(".");

/** Paths of every number in a result that is not finite. */
export function nonFinite(o, at = []) {
  if (typeof o === "number") return Number.isFinite(o) ? [] : [at.join(".")];
  return o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => nonFinite(v, [...at, k])) : [];
}
const EXTREMES = { largest: 1e308, smallest: 5e-324, zero: 0 };

function withValue(o, path, value) {
  const copy = structuredClone(o);
  const parent = path.slice(0, -1).reduce((x, k) => x[k], copy);
  const key = path.at(-1);
  if (value !== DELETE) parent[key] = value;
  else if (Array.isArray(parent)) return null; // removing an entry changes the evidence, it does not blank it
  else delete parent[key];
  return copy;
}

/**
 * items: [{ id, dossier, ...context }]; evaluate(dossier, item) → { subject_state, dimensions, confidence_level }.
 * Returns { cases, findings: [{ kind, id, path, how, dimension, before, after }] }.
 */
export function ablate(items, evaluate) {
  const findings = [];
  let cases = 0;
  for (const item of items) {
    const base = evaluate(item.dossier, item);
    if (base.subject_state !== "assessable") continue;
    for (const path of inputPaths(item.dossier)) {
      const old = path.reduce((x, k) => x[k], item.dossier);
      const blanks = { deleted: DELETE, null: null, text: "unknown", ...(typeof old === "number" ? { negative: -1, nan: NaN, infinite: Infinity, minus_infinite: -Infinity, ...EXTREMES } : {}) };
      for (const [how, value] of Object.entries(blanks)) {
        const dossier = withValue(item.dossier, path, value);
        if (!dossier) continue;
        cases++;
        const found = (kind, extra) => findings.push({ kind, id: item.id, path: pathName(path), how, ...extra });
        let after;
        try { after = evaluate(dossier, item); } catch (e) { found("threw", { after: String(e.message).slice(0, 120) }); continue; }
        const bad = nonFinite(after);
        if (bad.length) found("not_finite", { after: bad[0] });
        if (how in EXTREMES) continue; // a real, if odd, observation: it may lower a severity
        if (after.subject_state !== "assessable") continue;
        const saysLess = LEVELS.indexOf(after.confidence_level) < LEVELS.indexOf(base.confidence_level)
          || after.confidence_level === LEVELS[0]; // already at the floor
        for (const was of base.dimensions) {
          const now = after.dimensions.find((d) => d.key === was.key);
          const cell = { dimension: was.key, before: was.severity ?? was.state, after: now?.severity ?? now?.state ?? "omitted" };
          if (!now) found("omitted", cell);
          else if (now.state !== "assessed") continue;
          else if (!Number.isFinite(now.severity)) found("not_a_number", cell);
          else if (saysLess) continue;
          else if (was.state !== "assessed") found("rescued", cell);
          else if (now.severity < was.severity) found("lower", cell);
        }
      }
    }
  }
  return { cases, findings };
}
