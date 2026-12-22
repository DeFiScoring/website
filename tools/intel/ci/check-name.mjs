// checkName, copied unchanged from test/lib/run-summary.mjs.
//
// tools/intel may not import outside tools/intel (INT-003 isolation,
// test/intel-isolation.mjs), so emit.mjs uses this copy. The two must stay
// identical: emit.mjs names assertions the same way the runner's scanner
// does, and test/ci-intel-emit.mjs checks the copy against the original.
export function checkName(text, { failed = false } = {}) {
  const t = String(text);
  if (!failed) return t.trim();
  let i = t.indexOf("  →  ");
  if (i < 0) i = t.indexOf("  → ");
  if (i < 0) i = t.indexOf("  — ");
  if (i < 0 && /^\[[^\]\s]+\] /.test(t)) i = t.lastIndexOf(" → ");
  if (i < 0) { const m = / {2,}(?:[{["]|-?\d|true\b|false\b|null\b|undefined\b)/.exec(t); i = m ? m.index : -1; }
  return (i > 0 ? t.slice(0, i) : t).trim();
}
