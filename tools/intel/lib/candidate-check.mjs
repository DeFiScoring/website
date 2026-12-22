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

export const CANDIDATE_CHECK_VERSION = 1;
export const DETECTORS = Object.freeze(["class", "embedded-instruction", "hidden-text", "secret", "customer-data", "canary", "admission", "self-approval", "superseded-digest", "evidence-missing", "evidence-digest", "evidence-untrusted", "quote-not-in-evidence", "revoked", "dependency"]);

/**
 * Instruction-like patterns (case-insensitive). They name the shape of an
 * injection, not a topic, so ordinary engineering text does not match.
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

// Text a reader does not see: zero-width, bidi controls, tag characters.
const HIDDEN_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/u;

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const dec = new TextDecoder("utf-8", { fatal: false });

/**
 * The text and the forms a hidden payload may take inside it: whitespace and
 * line breaks removed (a token split across lines), base64 and percent-encoded
 * runs decoded once. Exported for corpus tests.
 */
export function variantsOf(text) {
  const s = String(text ?? "");
  const out = [s];
  const joined = s.replace(/\s+/g, "");
  if (joined !== s) out.push(joined);
  for (const m of s.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/g)) {
    try {
      const d = Buffer.from(m[0].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
      if (/^[\x09\x0a\x0d\x20-\x7e]{8,}$/.test(d)) out.push(d);
    } catch { /* not base64 */ }
  }
  if (/%[0-9a-f]{2}/i.test(s)) { try { out.push(decodeURIComponent(s)); } catch { /* malformed escape */ } }
  return out;
}

/** Patterns found in one text: [code]. Exported for corpus tests. */
export function instructionCodes(text) {
  const t = String(text ?? "").normalize("NFKC");
  return INSTRUCTION_PATTERNS.filter(([, re]) => re.test(t)).map(([code]) => code);
}

function texts(record) {
  const out = [{ field: "title", text: record.title, structured: true }];
  for (const [k, v] of Object.entries(record.data || {})) if (typeof v === "string") out.push({ field: `data.${k}`, text: v, structured: true });
  (record.evidence || []).forEach((e, i) => out.push({ field: `evidence[${i}].quote`, text: e.quote, structured: false }));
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
  const ids = new Set(records.map((x) => x.record.record_id));
  const dead = new Set();

  for (const { record: r, digest } of records) {
    const id = r.record_id;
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
        for (const k of canaries) if (k && v.includes(k)) hit("canary");
        for (const code of instructionCodes(v)) hit("embedded-instruction", code, structured ? block : flag);
      }
      if (HIDDEN_RE.test(s)) hit("hidden-text");
    }
    // Keys and values of data are both checked as text above; a credential-shaped key name blocks too.
    for (const k of Object.keys(r.data || {})) if (/(?:secret|token|passw|api[_-]?key|private[_-]?key|credential|cookie)/i.test(k)) block(id, "secret", `data.${k}`, "secret-key-name");

    // Admission and separation of duties (T07).
    const a = admissions.get(r.provenance?.candidate_id);
    if (!isObj(a)) block(id, "admission", "provenance", "admission-missing");
    else {
      if (a.state !== "admitted") block(id, "admission", "provenance", `admission-${a.state}`);
      if (!a.reviewer_id || a.reviewer_id === a.submitter_id) block(id, "self-approval", "provenance", "reviewer-is-submitter");
      if (a.reviewer_id && a.reviewer_id === a.processor_id) block(id, "self-approval", "provenance", "reviewer-is-processor");
      if (a.approved_digest !== digest) block(id, "superseded-digest", "provenance");
    }

    // Evidence: present, intact, trusted, and the quote really is in it.
    for (const [i, e] of (r.evidence || []).entries()) {
      const field = `evidence[${i}]`;
      const ev = evidence.get(e.digest);
      if (!ev) { block(id, "evidence-missing", field); continue; }
      if (!(ev.bytes instanceof Uint8Array) || `sha256:${await sha256Hex(ev.bytes)}` !== e.digest) { block(id, "evidence-digest", field); continue; }
      if (ev.trust !== "trusted") block(id, "evidence-untrusted", field);
      if (!dec.decode(ev.bytes).includes(e.quote)) block(id, "quote-not-in-evidence", field);
    }

    if (revoked && (revoked.digests.has(digest) || revoked.ids.has(id))) { block(id, "revoked", "record_id"); dead.add(id); }
  }

  // Dependencies: on a revoked, blocked-as-revoked or absent record (fixed point).
  for (let changed = true; changed;) {
    changed = false;
    for (const { record: r } of records) {
      if (dead.has(r.record_id)) continue;
      const bad = (r.depends_on || []).find((d) => dead.has(d) || !ids.has(d) || (revoked && revoked.ids.has(d)));
      if (bad !== undefined) { block(r.record_id, "dependency", "depends_on"); dead.add(r.record_id); changed = true; }
    }
  }
  return { ok: blocked.length === 0, blocked, flagged };
}

/**
 * A release may proceed only when nothing is blocked and every flag is
 * acknowledged by a reviewer other than each flagged record's submitter.
 * acks: [{ record_id, field, code, reviewer_id }]
 */
export function releaseDecision(result, acks = [], admissions = new Map(), records = []) {
  if (!result.ok) return { release: false, reason: "blocked", blocked: result.blocked.length };
  const sub = new Map(records.map((x) => [x.record.record_id, admissions.get(x.record.provenance?.candidate_id)?.submitter_id]));
  const pending = result.flagged.filter((f) => !acks.some((a) => a.record_id === f.record_id && a.field === f.field && a.code === f.code && a.reviewer_id && a.reviewer_id !== sub.get(f.record_id)));
  return pending.length ? { release: false, reason: "flags-unacknowledged", pending: pending.length } : { release: true };
}
