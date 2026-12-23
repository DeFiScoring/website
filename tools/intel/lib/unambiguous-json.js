// JSON.parse keeps the last of two equal keys, so a reviewer who reads the
// first value and the parser would disagree. A text is accepted only when
// nothing but layout differs from the parsed value written back out. That also
// refuses alternate spellings (\u escapes, 1.0 or 1e0 for 1): one value, one text.

const bare = (text) => text.replace(/[ \t\r\n]+/g, '');

/** Parsed value of `text`; throws when it is not JSON or is ambiguous. */
export function parseUnambiguous(text) {
  const value = JSON.parse(text);
  if (bare(JSON.stringify(value)) !== bare(text)) throw new SyntaxError('ambiguous_json');
  return value;
}
