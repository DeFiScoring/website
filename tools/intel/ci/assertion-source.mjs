// Where an assertion is written (INT-009, #1077).
//
// An assertion's name is the text of its PASS/FAIL line. Its source line is
// found by looking for that exact text as a string literal ("…", '…' or a
// template literal without substitutions) in the suite file:
//   found         exactly one line has it
//   ambiguous     several lines have it (a suite need not run its checks in
//                 file order, so occurrences are not paired with lines)
//   not_found     no literal has it (a computed or interpolated name)
// The line is never guessed: anything other than `found` has source_line null.
// The commit the line refers to is the provenance commit of the same artifact.

const escapes = (name, q) => name.replace(/\\/g, "\\\\").replace(new RegExp(q, "g"), "\\" + q).replace(/\n/g, "\\n");

/** Lines (1-based) whose text contains the name as a complete string literal. */
export function literalLines(src, name) {
  if (!name) return [];
  const needles = ['"', "'", "`"].map((q) => q + escapes(name, q) + q);
  const lines = src.split("\n");
  const hits = [];
  lines.forEach((l, i) => { if (needles.some((n) => l.includes(n))) hits.push(i + 1); });
  return hits;
}

/**
 * Resolves the source line of each assertion of one suite.
 * assertions: [{ name, occurrence }] in order; returns [{ source_line, source_line_status }].
 */
export function resolveLines(src, assertions) {
  if (typeof src !== "string") return assertions.map(() => ({ source_line: null, source_line_status: "not_resolved" }));
  const cache = new Map();
  return assertions.map((a) => {
    if (!cache.has(a.name)) cache.set(a.name, literalLines(src, a.name));
    const hits = cache.get(a.name);
    if (hits.length === 0) return { source_line: null, source_line_status: "not_found" };
    if (hits.length === 1) return { source_line: hits[0], source_line_status: "found" };
    return { source_line: null, source_line_status: "ambiguous" };
  });
}
