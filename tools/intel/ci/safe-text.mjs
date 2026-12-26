// Text a CI record may carry (#1083, #1076): withhold what looks sensitive.
//
// Check names and failure messages are free text written by a suite. Ingestion
// (INT-015, ../lib/redaction.js) holds a whole batch when one of them looks
// like a credential, and refuses it when one looks like customer data. No rule
// here decides that such a text is harmless: a text that INT-015 would hold or
// refuse never leaves the test runner. The record keeps its outcome, its
// ordinal and its source line, and says which detector withheld the text.
//
//   * The same detectors decide, called with no waiver, so the two cannot
//     disagree. Ingestion still scans every record; this replaces nothing.
//   * The WHOLE text is withheld, not only the match: a detector may match
//     part of a secret (`password: "two words"` stops at the space).
//   * Nothing derived from the text is kept: no hash, no length, no excerpt.
//     A digest of a short secret can be confirmed by guessing.
//   * A detector that throws stops the artifact (emitFromRunner's
//     build_failed), so a text that was not scanned is never written.
import { classifyText } from "../lib/redaction.js";

/** The detector that forbids this text, or null when a record may carry it. */
export function withheldBy(text) {
  const c = classifyText(String(text));
  if (c.disposition === "accept" || c.disposition === "accept_redacted") return null;
  const f = c.findings.find((x) => x.class === "customer-data") || c.findings.find((x) => x.class === "restricted") || c.findings[0];
  return f ? f.detector : "unknown";
}

/** A message or reason, or what replaces it. */
export const safeText = (text) => { const by = withheldBy(text); return by ? `(text withheld: ${by})` : text; };

/**
 * The names of one suite's checks, in order, with the sensitive ones replaced.
 * "2 of 5" is the place among the suite's withheld checks. The total is part of
 * the name on purpose: an assertion's cross-run key comes from its name, so
 * when a withheld check is added or removed every withheld key of that suite
 * changes. A history is then cut, never joined to another check's.
 */
export function safeNames(names) {
  const by = names.map(withheldBy);
  const total = by.filter(Boolean).length;
  let n = 0;
  return names.map((name, i) => by[i] ? `(name withheld: ${by[i]}, ${++n} of ${total})` : name);
}

/**
 * The runner cuts a check name at 1000 characters and a reason at 200, before
 * anything is scanned. A credential cut in half may no longer be recognised, so
 * the last word of a text that may have been cut is dropped, unless it is plain
 * lowercase letters that do not follow ":" or "=".
 */
export function dropCutTail(text, cap) {
  const t = String(text);
  if (t.length < cap || (/(?:^|\s)[a-z]*$/.test(t) && !/[:=]\s*[a-z]*$/.test(t))) return t;
  return cutToFit(t, t.length, " (cut)");
}

/** The text without its last words, so that it fits in cap with the suffix. Never half a word. */
export function cutToFit(text, cap, suffix) {
  let t = text;
  do t = t.replace(/(?:[:=]\s*)?\S*$/, "").trimEnd(); while (t.length + suffix.length > cap);
  return t + suffix;
}
