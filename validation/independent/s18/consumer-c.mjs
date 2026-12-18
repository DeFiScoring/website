// Independent review-interchange consumer "C" (#803), session DFS-20261218-S18.
//
// Written from validation/reconstruction/contract.md and the fixture files
// only. It imports nothing from worker/, validation/lib/ or test/, and it was
// written before this session opened the existing consumers or answer-key.json.
// It shares no parsing or valuation code with consumers A and B.
//
// Interpretation choices where the contract is silent are listed in
// INTERPRETATIONS and reported as findings in the verification record; they
// are not silently assumed to match the answer key.

export const INTERPRETATIONS = Object.freeze([
  "I1: method_retained=false is treated as a missing input (so S3 is reference_only, not full_replay).",
  "I2: a correction notification for the revision a consumer already holds counts as that revision's successor acknowledgement.",
  "I3: an older-revision notification is recorded in history and is not acknowledged as a successor.",
  "I4: a correction notification carries no record body; the successor's content is unknown to the consumer and is represented as {content:'not_delivered'}.",
  "I5: CSV has no version field, so the CSV path is read as the envelope's major version only when the caller supplies it.",
  "I6: a leading UTF-8 byte-order mark is stripped before the CSV header is read.",
  "I7: two deliveries with the same event id but different content are a conflict; neither is applied and the conflict is reported.",
  "I8: notifications are ordered by the instant their ISO 8601 `at` denotes (offsets honoured), then by event id; an unparseable `at` is reported and not applied.",
]);
// Revision history of this file: v1 (first blind run) ordered `at` as strings, kept
// a byte-order mark in the first header and applied both halves of a conflicting
// redelivery. The differential cases N03, R07 and N06 found these; v2 fixes them.

const FIELDS = ["record", "asset", "chain", "deployment", "scope", "snapshot", "block", "units", "amount",
  "observed_at", "method", "coverage", "state", "reason", "rights", "revision"];
const ENUMS = {
  coverage: ["full", "partial", "none"],
  state: ["available", "stale", "partial", "withheld", "corrected"],
  rights: ["internal", "redistributable", "restricted"],
};
const DECIMAL = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

// ---- CSV (RFC 4180), hand-written ------------------------------------------
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", quoted = false, i = 0, wasQuoted = false;
  const endCell = () => { row.push({ v: cell, q: wasQuoted }); cell = ""; wasQuoted = false; };
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      cell += ch; i++; continue;
    }
    if (ch === '"') { quoted = true; wasQuoted = true; i++; continue; }
    if (ch === ",") { endCell(); i++; continue; }
    if (ch === "\r" && text[i + 1] === "\n") i++;
    if (ch === "\n" || ch === "\r") { endCell(); rows.push(row); row = []; i++; continue; }
    cell += ch; i++;
  }
  if (quoted) throw new Error("csv: unterminated quote");
  if (cell !== "" || row.length) { endCell(); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0].v === "" && !r[0].q));
}

// ---- record normalisation ---------------------------------------------------
function normalise(raw, issues) {
  const out = {};
  const extra = {};
  for (const [k, v] of Object.entries(raw)) if (!FIELDS.includes(k)) extra[k] = v;
  for (const f of FIELDS) {
    if (!(f in raw)) { issues.push(`${raw.record ?? "?"}: missing field ${f}`); out[f] = undefined; continue; }
    out[f] = raw[f];
  }
  // amount: exact decimal string or null; never a number, never zero-filled.
  if (out.amount === "" || out.amount === undefined) out.amount = null;
  if (out.amount !== null) {
    if (typeof out.amount !== "string") issues.push(`${out.record}: amount is not a string`);
    else if (!DECIMAL.test(out.amount)) issues.push(`${out.record}: amount not an exact decimal`);
  }
  if (out.rights === "restricted" && out.amount !== null) {
    issues.push(`${out.record}: restricted record carries an amount`);
  }
  if (typeof out.block === "string") out.block = /^\d+$/.test(out.block) ? Number(out.block) : out.block;
  if (!Number.isSafeInteger(out.block)) issues.push(`${out.record}: block not an integer`);
  if (typeof out.revision === "string") out.revision = /^\d+$/.test(out.revision) ? Number(out.revision) : out.revision;
  if (!Number.isSafeInteger(out.revision)) issues.push(`${out.record}: revision not an integer`);
  if (out.reason === "") out.reason = null;
  for (const [f, allowed] of Object.entries(ENUMS)) if (!allowed.includes(out[f])) issues.push(`${out.record}: ${f}=${out[f]} not allowed`);
  if (typeof out.observed_at !== "string" || !ISO.test(out.observed_at)) issues.push(`${out.record}: observed_at not ISO 8601 UTC`);
  if (Object.keys(extra).length) out.extra = extra;
  return out;
}

export function readEnvelope(text) {
  const doc = JSON.parse(text);
  if (doc.schema !== "review-interchange") return { result: "unsupported_schema", records: [] };
  const major = String(doc.version ?? "").split(".")[0];
  if (major !== "1") return { result: "unsupported_version", version: doc.version, records: [] };
  const issues = [];
  const records = doc.records.map((r) => normalise(r, issues));
  return { result: issues.length ? "invalid" : "ok", version: doc.version, records, issues };
}

export function readCsv(text, { major = "1" } = {}) {
  if (major !== "1") return { result: "unsupported_version", records: [] };
  const rows = parseCsv(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  const header = rows.shift().map((c) => c.v);
  const issues = [];
  const records = rows.map((r) => {
    const o = {};
    header.forEach((h, idx) => {
      const c = r[idx];
      // An empty unquoted cell is null. An empty quoted cell ("") is also null for amount.
      o[h] = c === undefined || c.v === "" ? null : c.v;
    });
    return normalise(o, issues);
  });
  return { result: issues.length ? "invalid" : "ok", records, issues };
}

// ---- notifications ----------------------------------------------------------
export function parseNotifications(text) {
  return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
}

// State per record: { current, held: Set<revision>, withdrawn: Set, history: [] }
export function applyNotifications(records, notes) {
  const state = new Map();
  for (const r of records) {
    state.set(r.record, { current: r.revision, known: new Set([r.revision]), withdrawn: new Set(), history: [] });
  }
  const acks = [];
  const conflicts = [];
  const rejected = [];
  // Group deliveries by event id: identical repeats collapse, differing content is a conflict.
  const byEvent = new Map();
  for (const n of notes) {
    const body = JSON.stringify([n.record, n.revision, n.kind, n.at]);
    const prev = byEvent.get(n.event);
    if (!prev) byEvent.set(n.event, { n, body, conflict: false });
    else if (prev.body !== body) prev.conflict = true;
  }
  const unique = [];
  for (const [event, v] of byEvent) {
    if (v.conflict) { conflicts.push(event); continue; }
    const t = Date.parse(v.n.at);
    if (typeof v.n.at !== "string" || !Number.isFinite(t) || !/(Z|[+-]\d{2}:\d{2})$/.test(v.n.at)) { rejected.push(event); continue; }
    unique.push({ ...v.n, t });
  }
  const ordered = unique.sort((a, b) => a.t - b.t || (a.event < b.event ? -1 : a.event > b.event ? 1 : 0));
  for (const n of ordered) {
    let s = state.get(n.record);
    if (!s) { s = { current: null, known: new Set(), withdrawn: new Set(), history: [] }; state.set(n.record, s); }
    s.history.push({ event: n.event, revision: n.revision, kind: n.kind, at: n.at });
    if (n.kind === "withdrawal") {
      s.withdrawn.add(n.revision);
      s.known.add(n.revision);
      if (s.current === n.revision) {
        const remaining = [...s.known].filter((v) => !s.withdrawn.has(v)).sort((a, b) => b - a);
        s.current = remaining.length ? remaining[0] : null;
      }
      continue;
    }
    if (n.kind !== "correction") { s.history[s.history.length - 1].ignored = "unknown_kind"; continue; }
    s.known.add(n.revision);
    if (s.withdrawn.has(n.revision)) continue; // withdrawal is final
    if (s.current !== null && n.revision < s.current) continue; // older: history only (I3)
    const ackKey = `${n.record}|${n.revision}`;
    if (!acks.includes(ackKey)) acks.push(ackKey); // (I2)
    s.current = n.revision;
  }
  const out = {};
  for (const [rec, s] of [...state.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    out[rec] = {
      current_revision: s.current,
      withdrawn: [...s.withdrawn].sort((a, b) => a - b),
      history: s.history.map((h) => `${h.event}:${h.kind}:r${h.revision}`),
    };
  }
  return { records: out, acknowledged: acks.sort(), conflicts: conflicts.sort(), rejected: rejected.sort() };
}

// ---- snapshots ---------------------------------------------------------------
export function classifySnapshot(c) {
  if (!c.snapshot_retained) return "unavailable";
  if (c.sources_retained && c.method_retained) return "full_replay";
  return "reference_only"; // (I1)
}
