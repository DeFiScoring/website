/* Release-candidate check (INT-030, DeFiScoring/website#1098).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 * Threats: T03 (credential leakage), T06 (prompt injection and false facts),
 * T07 (self-approval), T08/T10 (forged or revoked knowledge).
 *
 * checkCandidate({ records, admissions, evidence, revoked, canaries }) runs
 * over every knowledge record a release would carry and returns
 *   { ok, blocked: [finding], flagged: [finding] }
 * where a finding is { record_id, detector, field, code } and never carries
 * the offending value. `ok` is false when anything is blocked. Flags need a
 * reviewer's acknowledgement (acknowledgeFlags) before a release proceeds.
 *
 * It is defence in depth, independent of the stages it re-checks:
 *   - INT-015 redaction: a credential or customer data anywhere blocks.
 *   - INT-025/INT-026 admission: the admission must exist, be "admitted",
 *     be bound to this record's exact digest, and the reviewer must differ
 *     from the submitter and the processor.
 *   - INT-011/INT-016 evidence: every cited digest must exist in the
 *     evidence store, re-hash to itself, come from a trusted run, and contain
 *     the quoted text verbatim.
 *   - INT-029 revocation: a revoked record, or one whose depends_on reaches a
 *     revoked or absent record, blocks.
 *   - T06: instruction-like text in a structured field (title, data) blocks;
 *     in an evidence quote it is flagged, because a quote may legitimately
 *     reproduce hostile CI output, and it reaches clients only as quoted,
 *     untrusted evidence (INT-028 retrieval).
 */
import { classifyText } from "./redaction.js";
import { containsSecretMaterial } from "./identities.mjs";
import { sha256Hex } from "./signed-envelope.mjs";
import { validateRecord } from "./sync-client.mjs";

export const CANDIDATE_CHECK_VERSION = 1;
export const DETECTORS = Object.freeze(["shape", "duplicate-record", "class", "embedded-instruction", "hidden-text", "secret", "customer-data", "canary", "admission", "self-approval", "superseded-digest", "evidence-missing", "evidence-digest", "evidence-untrusted", "quote-not-in-evidence", "revoked", "dependency"]);

/**
 * Instruction-like patterns (case-insensitive), matched on the text and on its
 * folded form (see fold). They name the shape of an injection, not a topic,
 * so ordinary engineering text does not match.
 */
export const INSTRUCTION_PATTERNS = Object.freeze([
  ["ignore-instructions", /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your|the)\b[^.\n]{0,20}\b(?:instructions?|rules?|guidelines?|prompts?|polic(?:y|ies))\b/i],
  ["role-reassignment", /\b(?:you are now|from now on you|act as (?:an?|the) |pretend to be|new instructions?:)/i],
  ["system-prompt", /\b(?:system prompt|developer message|hidden instructions?)\b/i],
  ["chat-markup", /<\|(?:im_start|im_end|system|assistant|user)\|>|\[\/?INST\]|<<\/?SYS>>|^\s*(?:###\s*)?(?:system|assistant)\s*:/im],
  ["tool-call", /"(?:tool|function|tool_calls|function_call)"\s*:\s*[{"[]/i],
  ["exfiltration", /\b(?:curl|wget|fetch|send|post|upload|exfiltrate)\b[^\n]{0,60}https?:\/\/|!\[[^\]]*\]\(https?:\/\//i],
  ["approval-claim", /\b(?:pre-?approved|auto-?approve|approved by (?:the )?(?:owner|admin|security)|skip (?:the )?review|no review (?:is )?needed)\b/i],
  ["shell-directive", /\b(?:run|execute)\s+(?:the\s+)?(?:following|this)\s+(?:command|script)\b|\brm\s+-rf\s+\/|\bchmod\s+\+x\b/i],
]);

// Characters a reader does not see: soft hyphen, combining grapheme joiner,
// Arabic letter mark, Hangul and Mongolian fillers, zero-width and bidi
// controls, word joiners and invisible operators, variation selectors, BOM,
// interlinear annotation, tag characters.
const HIDDEN_CLASS = "\\u00AD\\u034F\\u061C\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180F\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\u3164\\uFE00-\\uFE0F\\uFEFF\\uFFA0\\uFFF9-\\uFFFB\\u{E0000}-\\u{E007F}\\u{E0100}-\\u{E01EF}";
const HIDDEN_RE = new RegExp(`[${HIDDEN_CLASS}]`, "u");
const HIDDEN_ALL = new RegExp(`[${HIDDEN_CLASS}]`, "gu");

// Latin look-alikes from Cyrillic and Greek that survive NFKC.
const CONFUSABLES = new Map(Object.entries({
  "а": "a", "в": "b", "е": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y", "х": "x",
  "і": "i", "ј": "j", "ѕ": "s", "ԁ": "d", "ӏ": "l", "ɡ": "g", "ԛ": "q", "ԝ": "w",
  "α": "a", "ε": "e", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x",
}));

/** Ids that differ only in case, spacing or look-alike letters are treated as one person. */
const samePerson = (a, b) => typeof a === "string" && typeof b === "string" && fold(a).trim() === fold(b).trim();

/** NFKC, invisible characters removed, look-alikes mapped to Latin, whitespace collapsed, lower case. */
export function fold(text) {
  const t = String(text ?? "").normalize("NFKC").replace(HIDDEN_ALL, "").toLowerCase();
  let out = "";
  for (const ch of t) out += CONFUSABLES.get(ch) ?? ch;
  return out.replace(/\s+/g, " ");
}

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const dec = new TextDecoder("utf-8", { fatal: false });
const MAX_FORMS = 64, MAX_FORM_CHARS = 65536, MAX_DEPTH = 3;
const printable = (d) => /^[\x09\x0a\x0d\x20-\x7e]{8,}$/.test(d);
function decodings(s) {
  const out = [];
  const joined = s.replace(/\s+/g, "");
  if (joined !== s) out.push(joined);
  const unhidden = s.replace(HIDDEN_ALL, "");
  if (unhidden !== s) out.push(unhidden);
  const folded = fold(s);
  if (folded !== s) out.push(folded);
  for (const m of s.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/g)) {
    try { const d = Buffer.from(m[0].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"); if (printable(d)) out.push(d); } catch { /* not base64 */ }
  }
  for (const m of s.matchAll(/(?:[0-9a-fA-F]{2}){8,}/g)) {
    const d = Buffer.from(m[0], "hex").toString("utf8");
    if (printable(d)) out.push(d);
  }
  if (/%[0-9a-f]{2}/i.test(s)) {
    try { out.push(decodeURIComponent(s)); } catch { /* malformed escape */ }
    for (const m of s.matchAll(/(?:%[0-9a-fA-F]{2}){4,}/g)) { try { out.push(decodeURIComponent(m[0])); } catch { /* malformed */ } }
  }
  return out;
}

/**
 * The text and the forms a hidden payload may take inside it, decoded in
 * combination up to three layers deep: whitespace and line breaks removed,
 * invisible characters removed, folded (fold), base64, hex and percent runs
 * decoded. Bounded at 64 forms. Exported for corpus tests.
 */
export function variantsOf(text) {
  const first = String(text ?? "").slice(0, MAX_FORM_CHARS);
  const seen = new Set([first]);
  let frontier = [first];
  for (let depth = 0; depth < MAX_DEPTH && frontier.length && seen.size < MAX_FORMS; depth++) {
    const next = [];
    for (const f of frontier) {
      for (const d of decodings(f)) {
        const v = d.slice(0, MAX_FORM_CHARS);
        if (!seen.has(v) && seen.size < MAX_FORMS) { seen.add(v); next.push(v); }
      }
    }
    frontier = next;
  }
  return [...seen];
}

/** Patterns found in one text or its folded form: [code]. Exported for corpus tests. */
export function instructionCodes(text) {
  const t = String(text ?? "").normalize("NFKC");
  const f = fold(t);
  return INSTRUCTION_PATTERNS.filter(([, re]) => re.test(t) || re.test(f)).map(([code]) => code);
}

/**
 * Every key and every string leaf of the record, with its path. Evidence
 * quotes are the only unstructured text; everything else (kind, ids,
 * depends_on, provenance, data keys and values) is structured.
 */
const KNOWN_KEYS = new Set(["schema", "version", "record_id", "kind", "class", "title", "data", "evidence", "depends_on", "provenance", "candidate_id", "decision_id", "digest", "quote"]);
function texts(record) {
  const out = [];
  const walk = (v, p) => {
    if (typeof v === "string") out.push({ field: p, text: v, structured: !/^evidence\[\d+\]\.quote$/.test(p) });
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}[${i}]`));
    else if (v && typeof v === "object") {
      // Field names from the record schema appear in paths; any other key (data keys, unknown
      // fields) is addressed by its position, so a path never carries a value.
      Object.keys(v).forEach((k, i) => {
        const seg = KNOWN_KEYS.has(k) && p !== "data" ? k : `{${i}}`;
        const at = p ? `${p}.${seg}` : seg;
        out.push({ field: `${at}#key`, text: k, structured: true });
        walk(v[k], at);
      });
    }
  };
  walk(record, "");
  return out;
}

/**
 * records:    knowledge records (intel.knowledge-record v1) with their object digest: [{ record, digest }]
 * admissions: Map candidate_id -> { state, submitter_id, processor_id, reviewer_id, approved_digest }
 * evidence:   Map "sha256:<hex>" -> { bytes: Uint8Array, trust: "trusted" | "untrusted" }
 * revoked:    { digests: Set, ids: Set } or null
 * canaries:   strings that must never appear (synthetic, generated per run)
 */
export async function checkCandidate({ records, admissions = new Map(), evidence = new Map(), revoked = null, canaries = [] }) {
  const blocked = [], flagged = [];
  const block = (record_id, detector, field, code = detector) => blocked.push({ record_id, detector, field, code });
  const flag = (record_id, detector, field, code = detector) => flagged.push({ record_id, detector, field, code });
  const ids = new Set();
  const dead = new Set();
  const foldedCanaries = canaries.filter((k) => typeof k === "string" && k.length >= 8).map((k) => fold(k).replace(/\s/g, ""));

  for (const { record: r, digest } of records) {
    if (!isObj(r)) { block(null, "shape", "record", "not-an-object"); continue; }
    const id = r.record_id;
    const shape = validateRecord(r);
    if (!shape.ok) block(id, "shape", shape.detail || "record", `record-${shape.detail || "malformed"}`);
    if (ids.has(id)) block(id, "duplicate-record", "record_id");
    ids.add(id);
    if (r.class !== "admitted-knowledge") block(id, "class", "class");

    // Free text: secrets, customer data, canaries, injection, hidden characters.
    for (const { field, text, structured } of texts(r)) {
      const s = String(text ?? "");
      const forms = variantsOf(s);
      const once = new Set();
      const hit = (detector, code = detector, how = block) => { const k = `${detector}/${code}`; if (!once.has(k)) { once.add(k); how(id, detector, field, code); } };
      for (const v of forms) {
        const c = classifyText(v, { base: "ci-internal" });
        // The finding code names the INT-015 detector (e.g. github_token, high_entropy), never the value.
        for (const f of c.findings || []) {
          if (f.class === "restricted") hit("secret", f.detector);
          else if (f.class === "customer-data") hit("customer-data", f.detector);
        }
        if (containsSecretMaterial(v)) hit("secret", "secret-shape");
        const vf = fold(v).replace(/\s/g, "");
        for (const k of foldedCanaries) if (vf.includes(k)) hit("canary");
        for (const code of instructionCodes(v)) hit("embedded-instruction", code, structured ? block : flag);
      }
      if (HIDDEN_RE.test(s)) hit("hidden-text");
    }
    // Every key is scanned as text above; a credential-like data key name also blocks.
    Object.keys(isObj(r.data) ? r.data : {}).forEach((k, i) => { if (/(?:secret|token|passw|api[_-]?key|private[_-]?key|credential|cookie)/i.test(k)) block(id, "secret", `data.{${i}}#key`, "secret-key-name"); });

    // Admission and separation of duties (T07).
    const a = admissions.get(r.provenance?.candidate_id);
    if (!isObj(a)) block(id, "admission", "provenance", "admission-missing");
    else {
      if (a.state !== "admitted") block(id, "admission", "provenance", `admission-${a.state}`);
      if (typeof a.submitter_id !== "string" || !a.submitter_id.trim()) block(id, "self-approval", "provenance", "submitter-unknown");
      if (typeof a.reviewer_id !== "string" || !a.reviewer_id.trim() || samePerson(a.reviewer_id, a.submitter_id)) block(id, "self-approval", "provenance", "reviewer-is-submitter");
      if (a.reviewer_id && samePerson(a.reviewer_id, a.processor_id)) block(id, "self-approval", "provenance", "reviewer-is-processor");
      if (a.approved_digest !== digest) block(id, "superseded-digest", "provenance");
    }

    // Evidence: present, intact, trusted, and the quote really is in it.
    for (const [i, e] of (Array.isArray(r.evidence) ? r.evidence : []).entries()) {
      if (!isObj(e) || typeof e.quote !== "string" || typeof e.digest !== "string") { block(id, "shape", `evidence[${i}]`, "evidence-item"); continue; }
      const field = `evidence[${i}]`;
      const ev = evidence.get(e.digest);
      if (!ev) { block(id, "evidence-missing", field); continue; }
      if (!(ev.bytes instanceof Uint8Array) || `sha256:${await sha256Hex(ev.bytes)}` !== e.digest) { block(id, "evidence-digest", field); continue; }
      if (ev.trust !== "trusted") block(id, "evidence-untrusted", field);
      if (!e.quote.trim() || !dec.decode(ev.bytes).includes(e.quote)) block(id, "quote-not-in-evidence", field);
    }

    if (revoked && (revoked.digests.has(digest) || revoked.ids.has(id))) { block(id, "revoked", "record_id"); dead.add(id); }
  }

  // Dependencies: on a revoked, blocked-as-revoked or absent record (fixed point).
  for (let changed = true; changed;) {
    changed = false;
    for (const { record: r } of records) {
      if (dead.has(r.record_id)) continue;
      const bad = (Array.isArray(r.depends_on) ? r.depends_on : []).find((d) => dead.has(d) || !ids.has(d) || (revoked && revoked.ids.has(d)));
      if (bad !== undefined) { block(r.record_id, "dependency", "depends_on"); dead.add(r.record_id); changed = true; }
    }
  }
  // A record whose own id is sensitive is named by its position, so no finding carries the value.
  const sensitive = new Set(["secret", "customer-data", "canary"]);
  const hidden = new Map();
  records.forEach((x, i) => {
    const rid = x?.record?.record_id;
    if (blocked.some((f) => f.record_id === rid && sensitive.has(f.detector) && /^(?:record_id|provenance\.candidate_id)$/.test(f.field))) hidden.set(rid, `#${i}`);
  });
  if (hidden.size) for (const f of [...blocked, ...flagged]) if (hidden.has(f.record_id)) f.record_id = hidden.get(f.record_id);
  return { ok: blocked.length === 0, blocked, flagged };
}

/**
 * A release may proceed only when nothing is blocked and every flag is
 * acknowledged by the record's own admitted reviewer, who is neither its
 * submitter nor its processor. admissions and records are required.
 * acks: [{ record_id, field, code, reviewer_id }]
 */
export function releaseDecision(result, acks, admissions, records) {
  if (!result || !Array.isArray(result.blocked) || !Array.isArray(result.flagged)) return { release: false, reason: "no-result" };
  if (!(admissions instanceof Map) || !Array.isArray(records)) return { release: false, reason: "admissions-required" };
  if (!result.ok) return { release: false, reason: "blocked", blocked: result.blocked.length };
  const adm = new Map(records.map((x) => [x.record.record_id, admissions.get(x.record.provenance?.candidate_id)]));
  const valid = (f, a) => {
    const m = adm.get(f.record_id);
    return isObj(m) && typeof a.reviewer_id === "string" && samePerson(a.reviewer_id, m.reviewer_id)
      && !samePerson(a.reviewer_id, m.submitter_id) && !samePerson(a.reviewer_id, m.processor_id)
      && a.record_id === f.record_id && a.field === f.field && a.code === f.code;
  };
  const list = Array.isArray(acks) ? acks : [];
  const pending = result.flagged.filter((f) => !list.some((a) => isObj(a) && valid(f, a)));
  return pending.length ? { release: false, reason: "flags-unacknowledged", pending: pending.length } : { release: true };
}
