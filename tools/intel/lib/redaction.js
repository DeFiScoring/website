// tools/intel/lib/redaction.js — secret detection, redaction and data
// classification (INT-015, #1083; intel.redaction.v1)
// ----------------------------------------------------------------------------
// Internal engineering-intelligence pipeline only; not customer-facing and
// not imported by the production Worker (worker/). Self-contained: the
// patterns follow worker/lib/request-identity.js, worker/lib/chain/egress.js
// and scripts/node-manifest-check.mjs, re-stated here so this module has no
// import. Contract: tools/intel/contracts/redaction.v1.json.
//
// classifyRecord(record) / classifyText(text) → {
//   class:        data class of the architecture (#1069), highest found:
//                 "ci-public" < "ci-internal" < "restricted" < "customer-data"
//   disposition:  "accept" | "accept_redacted" | "quarantine" | "refuse"
//   value:        the redacted copy (never the input object itself)
//   findings:     [{ detector, class, action, path }]   (never a value)
// }
//
//   * a credential (definite or uncertain) makes the record "restricted":
//     redacted, and quarantined; a restricted record is never released;
//   * a credential marker already in the input keeps the record "restricted"
//     (action "none"): ingestion stores the redacted copy, and removing the
//     credential must not make the record releasable (since /2);
//   * customer data (an e-mail address, a public IP) is "refused": the
//     architecture stores it nowhere, so the batch must not be stored;
//   * an on-chain address is redacted and stays "ci-internal";
//   * a finding in an object KEY quarantines (or refuses) the record: a key
//     cannot be redacted without changing the record's meaning.
// Nothing here logs, and no result carries a matched value. createLogger()
// is the only logging path for the ingestion Worker and refuses anything that
// could be payload.
// ----------------------------------------------------------------------------

export const CONTRACT_VERSION = "intel-redaction/2";
export const CLASSES = Object.freeze(["ci-public", "ci-internal", "restricted", "customer-data"]);
export const DISPOSITIONS = Object.freeze(["accept", "accept_redacted", "quarantine", "refuse"]);
const RANK = Object.fromEntries(CLASSES.map((c, i) => [c, i]));
const maxClass = (a, b) => (RANK[a] >= RANK[b] ? a : b);

// Definite detectors: known formats. Order matters only for overlapping
// matches; each replacement is a fixed marker, so a later detector never
// re-matches an earlier marker.
//
// Two rules for every pattern here:
//   * no \b next to a token. "_" is a word character, so \b misses a token
//     joined to a name (KEY_<token>, <token>_old). A format with its own prefix
//     is found anywhere; the others are bounded by letters and digits only.
//   * linear time. The text comes from outside, so no pattern may scan the same
//     run again from each of its characters (test/intel-redaction.mjs times it).
const SECRET_WORD = "secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential";
// The name (up to its LAST secret word, then no further one: this keeps it
// linear), the separator, an opening quote. "=>" and ":=" count before a quote.
const ASSIGNED = `(?:${SECRET_WORD})(?:(?!${SECRET_WORD})[A-Za-z0-9_.-])*\\\\?["']?\\s*(?:[:=]\\s*\\\\?["']?|(?:=>|:=)\\s*\\\\?["'])`;
const MARKER = "\\[REDACTED:[a-z_]+\\]";
// A quoted value runs to its closing quote or the end of the line, spaces
// included; an unquoted one to the first space, quote, comma or semicolon.
const VALUE = [
  `(?<=\\\\")(?!${MARKER}(?:\\\\?"|[\\r\\n]|$))[^\\s"',;][^"\\r\\n]{5,}`,
  `(?<=\\\\')(?!${MARKER}(?:\\\\?'|[\\r\\n]|$))[^\\s"',;][^'\\r\\n]{5,}`,
  `(?<=")(?!${MARKER}(?:"|[\\r\\n]|$))[^\\s"',;](?:\\\\[^\\r\\n]|[^"\\\\\\r\\n]){5,}`,
  `(?<=')(?!${MARKER}(?:'|[\\r\\n]|$))[^\\s"',;](?:\\\\[^\\r\\n]|[^'\\\\\\r\\n]){5,}`,
  `(?!${MARKER}(?:[\\s"',;]|$))[^\\s"',;]{6,}`,
].join("|");
export const DETECTORS = Object.freeze([
  { id: "private_key", class: "restricted", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  { id: "github_token", class: "restricted", re: /gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}/g },
  { id: "gitlab_token", class: "restricted", re: /gl(?:pat|dt|rt|cbt|ptt|ft|soat|oas|agent|imt)-[A-Za-z0-9_.-]{20,}/g },
  { id: "aws_access_key_id", class: "restricted", re: /(?:AKIA|ASIA)[A-Z0-9]{16,}/g },
  { id: "slack_token", class: "restricted", re: /xox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { id: "stripe_key", class: "restricted", re: /(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { id: "google_api_key", class: "restricted", re: /AIza[0-9A-Za-z_-]{35,}/g },
  { id: "npm_token", class: "restricted", re: /npm_[A-Za-z0-9]{36,}/g },
  // Tried once per run of base64url characters, from the run's start.
  { id: "jwt", class: "restricted", re: /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{11,}\.)[A-Za-z0-9_-]*?eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,}){2,}/g },
  { id: "url_credentials", class: "restricted", re: /([a-z][a-z0-9+.-]{1,15}:\/\/)[^\s/@:"']*:[^\s/@"']+@/gi, keep: 1 },
  { id: "authorization_header", class: "restricted", re: /(authorization\\?["']?\s*[:=]\s*\\?["']?(?:(?:bearer|basic|token)\s*)?|bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, keep: 1 },
  { id: "secret_assignment", class: "restricted", re: new RegExp(`(${ASSIGNED})(?:${VALUE})`, "gi"), keep: 1 },
  // The local part from the start of its run, or 64 characters (the longest valid one).
  { id: "email", class: "customer-data", re: /(?:(?<![\p{L}\p{M}\p{N}._%+-])[\p{L}\p{M}\p{N}._%+-]+|[\p{L}\p{M}\p{N}._%+-]{1,64})(?:@|%40)(?:[\p{L}\p{M}\p{N}-]+\.)+\p{L}{2,}(?![A-Za-z0-9])/gu, allow: (m) => /(?:@|%40)(?:[a-z0-9-]+\.)*(?:example\.(?:com|org|net)|invalid|test|localhost)$/i.test(m) },
  { id: "ipv4_public", class: "customer-data", re: /(?<![A-Za-z0-9])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![A-Za-z0-9])/g, allow: (m) => !isPublicIPv4(m) },
  { id: "wallet_address", class: "ci-internal", re: /(?<![A-Za-z0-9])0x[0-9a-fA-F]{40}(?![A-Za-z0-9])/g },
]);

// Field names whose string value is a credential whatever it looks like.
const SECRET_KEY = /(?:^|[_.-])(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential|authorization|cookie|session)(?:$|[_.-])/i;
export function isSecretKey(k) { return SECRET_KEY.test(String(k).replace(/([a-z])([A-Z])/g, "$1_$2")); }

function isPublicIPv4(ip) {
  const [a, b, c] = ip.split(".").map(Number);
  if (a === 10 || a === 127 || a === 0 || a >= 224) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return false; // documentation ranges
  return true;
}

// Uncertain: a long token with high entropy and mixed character classes that
// no definite detector claimed. Hex digests (40/64 hex: commit ids, sha256)
// and UUIDs are ordinary CI data and are not uncertain.
const CANDIDATE = /[A-Za-z0-9+/_=-]{32,}/g;
function entropy(s) {
  const f = new Map();
  for (const ch of s) f.set(ch, (f.get(ch) || 0) + 1);
  let h = 0;
  for (const n of f.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
}
function uncertain(tok) {
  if (/^[0-9a-f]+$/i.test(tok) && (tok.length === 40 || tok.length === 64)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tok)) return false;
  if (/^[A-Za-z]+$/.test(tok) || /^[0-9]+$/.test(tok)) return false;
  // A path made only of words and digests (an object key such as
  // quarantine/<sha256>) is not a token.
  // Segments must be short lowercase words or digests (with an extension):
  // base64 secrets mix cases, so splitting one on "/" does not pass.
  if (tok.includes("/") && tok.split("/").every((seg) => /^[a-z0-9_.-]{0,16}$/.test(seg) || /^(?:[0-9a-f]{40}|[0-9a-f]{64})(?:\.[a-z]{1,8})?$/.test(seg))) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[+/_=-]/].filter((r) => r.test(tok)).length;
  return classes >= 3 && entropy(tok) >= 4.0;
}

const marker = (id) => `[REDACTED:${id}]`;

// Markers of restricted detectors, found in input that was redacted before.
const RESTRICTED_IDS = new Set([...DETECTORS.filter((d) => d.class === "restricted").map((d) => d.id), "secret_field", "high_entropy", "too_deep"]);
function priorMarkers(s, path, out) {
  const ids = new Set([...s.matchAll(/\[REDACTED:([a-z0-9_]+)\]/g)].map((m) => m[1]).filter((id) => RESTRICTED_IDS.has(id)));
  for (const id of ids) out.push({ detector: id, class: "restricted", action: "none", path });
}

// Redact one string. Returns the redacted string and the findings (detector
// ids only). allowRules can waive personal and uncertain findings at a path;
// a secret detector can never be waived (redacting a false positive costs
// nothing, leaking a true one does).
function scanString(s, path, out, allow) {
  let t = s;
  for (const d of DETECTORS) {
    d.re.lastIndex = 0;
    t = t.replace(d.re, (m, ...g) => {
      if (d.allow && d.allow(m)) return m;
      if (d.class !== "restricted" && waived(allow, d.id, path)) return m;
      out.push({ detector: d.id, class: d.class, action: "redact", path });
      return (d.keep ? g[0] : "") + marker(d.id);
    });
  }
  CANDIDATE.lastIndex = 0;
  t = t.replace(CANDIDATE, (m) => {
    if (!uncertain(m) || waived(allow, "high_entropy", path)) return m;
    out.push({ detector: "high_entropy", class: "restricted", action: "quarantine", path });
    return marker("high_entropy");
  });
  return t;
}

function waived(allow, detector, path) {
  return (allow || []).some((r) => r.detector === detector && (r.path === path || (r.path instanceof RegExp && r.path.test(path))));
}

const COUNTER_KEY = /(?:count|total|size|length|len|ms|seconds|bytes|limit|ttl|age)$/i;
const MAX_WALK_DEPTH = 32;
function walk(v, path, out, allow, depth) {
  if (depth > MAX_WALK_DEPTH) { out.push({ detector: "too_deep", class: "restricted", action: "quarantine", path }); return "[REDACTED:too_deep]"; }
  if (typeof v === "string") { priorMarkers(v, path, out); return scanString(v, path, out, allow); }
  if (Array.isArray(v)) return v.map((x, i) => walk(x, `${path}[${i}]`, out, allow, depth + 1));
  if (v && typeof v === "object") {
    const o = Object.create(null);
    for (const k of Object.keys(v)) {
      const keyFindings = [];
      priorMarkers(k, path || "(root)", keyFindings);
      const shown = scanString(k, path || "(root)", keyFindings, allow);
      // Child paths use the key as shown, so a key that is itself a finding
      // never appears in any path.
      const p = path ? `${path}.${shown}` : shown;
      if (keyFindings.length) {
        // The key itself carries something: the record cannot be cleaned
        // without changing its meaning, so it is held.
        out.push({ detector: "key_" + keyFindings[0].detector, class: keyFindings[0].class, action: "quarantine", path: path || "(root)" });
      }
      const x = v[k];
      // A secret-named field loses any scalar value (a number PIN as much as a
      // string); only an exact redaction marker or an empty string is kept.
      // Counters named after a secret (token_count, session_ms) are metrics.
      const scalar = typeof x === "string" || (typeof x === "number" && !COUNTER_KEY.test(k));
      if (isSecretKey(k) && scalar && x !== "" && !/^\[REDACTED:[a-z_]+\]$/.test(x)) {
        out.push({ detector: "secret_field", class: "restricted", action: "redact", path: p });
        o[shown] = marker("secret_field");
      } else {
        o[shown] = walk(x, p, out, allow, depth + 1);
      }
    }
    return o;
  }
  return v;
}

function finish(value, findings, base) {
  let cls = base;
  for (const f of findings) cls = maxClass(cls, f.class);
  const disposition =
    findings.some((f) => f.class === "customer-data") ? "refuse"
    : findings.some((f) => f.class === "restricted" || f.action === "quarantine") ? "quarantine"
    : findings.length ? "accept_redacted" : "accept";
  return { class: cls, disposition, value, findings, contract: CONTRACT_VERSION };
}

/**
 * Classify and redact one validated record (a JSON object). opts.base is the
 * class the data has when nothing is found ("ci-internal" for CI artifacts).
 * opts.allow: reviewed waivers, see docs/intelligence/ingest-classification.md.
 */
export function classifyRecord(record, { base = "ci-internal", allow = [] } = {}) {
  if (!CLASSES.includes(base)) throw new RangeError(`unknown class ${base}`);
  const findings = [];
  const value = walk(record, "", findings, allow, 0);
  return finish(value, findings, base);
}

/** Classify and redact free text (a log excerpt, an error message). */
export function classifyText(text, { base = "ci-internal", allow = [] } = {}) {
  if (typeof text !== "string") throw new TypeError("classifyText needs a string");
  const findings = [];
  priorMarkers(text, "text", findings);
  const value = scanString(text, "text", findings, allow);
  return finish(value, findings, base);
}

/**
 * Only records that may leave quarantine towards admission and, later, a
 * release: accepted ones, in their redacted form. Quarantined records are
 * never in this list; they wait for review.
 */
export function releasable(results) {
  return results.filter((r) => r.disposition === "accept" || r.disposition === "accept_redacted").map((r) => r.value);
}

// ---------------------------------------------------------------- logging
// The ingestion Worker logs through this and nothing else. A log entry is an
// event name plus fields from a fixed allowlist, each a short identifier, a
// finite number or a boolean. Anything else (an object, a long or free-form
// string, an unknown field) is dropped and counted, never printed. Every
// string that is kept is still run through the definite detectors.
export const LOG_FIELDS = Object.freeze(["request_id", "identity", "batch_id", "status", "code", "line", "path", "records", "bytes", "class", "disposition", "detector", "findings", "quarantined", "duration_ms", "contract", "object_key"]);
const LOG_ID = /^[A-Za-z0-9<>[\]._:/-]{0,128}$/;

export function createLogger(sink) {
  if (typeof sink !== "function") throw new TypeError("createLogger needs a sink function");
  return function log(event, fields = {}) {
    if (!/^[a-z][a-z0-9_.]{0,63}$/.test(String(event))) event = "invalid_event";
    const entry = { event };
    let dropped = 0;
    for (const [k, v] of Object.entries(fields || {})) {
      if (!LOG_FIELDS.includes(k)) { dropped++; continue; }
      if (typeof v === "number" && Number.isFinite(v)) entry[k] = v;
      else if (typeof v === "boolean") entry[k] = v;
      else if (typeof v === "string" && LOG_ID.test(v)) {
        const f = [];
        const s = scanString(v, k, f, []);
        if (f.length) { dropped++; continue; }
        entry[k] = s;
      } else dropped++;
    }
    if (dropped) entry.dropped_fields = dropped;
    sink(JSON.stringify(entry));
  };
}
