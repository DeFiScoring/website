// JSON.parse keeps the last of two equal keys, so a reviewer who reads the
// first value and the parser would disagree. A text with a repeated key is
// refused, however the key is spelled (an escaped letter is the same letter).

const TOKEN = /"(?:[^"\\]|\\.)*"|[{}[\]:,]/g;

/** Parsed value of `text`; throws when it is not JSON or repeats a key in one object. */
export function parseUnambiguous(text) {
  const value = JSON.parse(text); // valid JSON from here on, so tokens alone give the structure
  const open = [];
  let previous = null;
  for (const [token] of text.matchAll(TOKEN)) {
    if (token === '{') open.push(new Set());
    else if (token === '[') open.push(null);
    else if (token === '}' || token === ']') open.pop();
    else if (token === ':') {
      const key = JSON.parse(previous);
      const keys = open.at(-1);
      if (keys.has(key)) throw new SyntaxError('repeated_key');
      keys.add(key);
    }
    previous = token;
  }
  return value;
}
