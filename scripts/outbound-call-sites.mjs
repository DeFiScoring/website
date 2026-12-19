// Outbound call-site scanner for worker/ (#194, #541).
//
// One scanner for the two checks that need the Worker's outbound inventory:
// test/evidence-types.mjs (every site has a CALL_SITES classification in
// worker/lib/evidence.js) and scripts/trust-register.mjs (every site maps to a
// processor row). A call site is `file#function`, named after the nearest
// enclosing function declaration above the call.
//
// What counts as an outbound call:
//   - fetch(…), the Worker's global fetch;
//   - fetchImpl(…), a fetch injected as a parameter (`{ fetch: fetchImpl =
//     globalThis.fetch }` or a transport factory's argument). In production
//     the injected value is the global fetch, so the call leaves the Worker;
//   - scoringFetch(…) and tierFetch(…), transport wrappers: each caller is a
//     call site of its own, classified by the evidence it reads.
// Member calls (`env.X.fetch(…)`, `obj.fetchImpl(…)`) are bindings or
// methods, not the global fetch, and are not counted. Comment lines are
// skipped, and so is the Worker's own `async fetch(` handler.
//
// Pure: callSitesInSource takes text, so tests can feed a synthetic file.

import fs from "node:fs";
import path from "node:path";

export const OUTBOUND_CALLEES = Object.freeze(["fetch", "fetchImpl", "scoringFetch", "tierFetch"]);
// The scoring transport itself: its callers are the call sites.
export const SKIP_FILES = Object.freeze(["worker/lib/scoring-fetch.js"]);

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "function"]);
const FN_RE = /^\s*(?:export\s+)?(?:async\s+)?function\s+([\w$]+)|^\s*(?:export\s+)?(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>|^\s{2}(?:async\s+)?([\w$]+)\s*\([^)]*\)\s*\{/;
const CALL_RE = new RegExp(`(?<![.\\w$])(?:${OUTBOUND_CALLEES.join("|")})\\(`);

/** Outbound call sites in one file's text: a Set of `rel#function`. */
export function callSitesInSource(rel, text) {
  const sites = new Set();
  let cur = "<module>";
  for (const line of String(text).split("\n")) {
    const m = line.match(FN_RE);
    const name = m && (m[1] || m[2] || m[3]);
    if (name && !KEYWORDS.has(name)) cur = name;
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    if (/^\s*async fetch\(/.test(line)) continue;          // the Worker's own handler
    if (CALL_RE.test(line)) sites.add(`${rel}#${cur}`);
  }
  return sites;
}

function walk(root, dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(root, path.join(dir, d.name)) : d.name.endsWith(".js") ? [path.join(dir, d.name)] : []);
}

/** Every outbound call site under root/worker: a Set of `file#function`. */
export function scanCallSites(root) {
  const sites = new Set();
  for (const f of walk(root, "worker")) {
    const rel = f.split(path.sep).join("/");
    if (SKIP_FILES.includes(rel)) continue;
    for (const s of callSitesInSource(rel, fs.readFileSync(path.join(root, f), "utf8"))) sites.add(s);
  }
  return sites;
}
