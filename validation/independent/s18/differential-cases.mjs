// Differential cases for #803, session DFS-20261218-S18.
// Each case states the expected result and its basis:
//   contract         the text of validation/reconstruction/contract.md decides it;
//   contract_silent  the contract does not decide it; the expectation is this
//                    session's proposed reading and is an owner decision, not a defect.

const base = {
  record: "x1", asset: "ast_test", chain: "ethereum", deployment: "dep_test", scope: "scope_book_T",
  snapshot: "snap_1", block: 100, units: "TKN", amount: "1.5", observed_at: "2026-12-10T12:00:00Z",
  method: "m-2026.11", coverage: "full", state: "available", reason: null, rights: "internal", revision: 1,
};
const HEADER = ["record", "asset", "chain", "deployment", "scope", "snapshot", "block", "units", "amount",
  "observed_at", "method", "coverage", "state", "reason", "rights", "revision"];
const csvCell = (v) => (v === null ? "" : /[",\n\r]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
export const toCsv = (recs, { bom = false } = {}) =>
  (bom ? "\ufeff" : "") + [HEADER.join(","), ...recs.map((r) => HEADER.map((h) => csvCell(r[h])).join(","))].join("\n") + "\n";

// Record cases: the same record is given to A as JSON and to B and C as CSV (C also reads the JSON).
export const RECORD_CASES = [
  { id: "R01", title: "negative amount keeps its sign", basis: "contract",
    rec: { ...base, amount: "-0.750000000000000001" }, expect: { amount: "-0.750000000000000001" } },
  { id: "R02", title: "withheld blank amount is null, never zero", basis: "contract",
    rec: { ...base, amount: null, state: "withheld", coverage: "none", rights: "restricted", reason: "restricted_source" },
    expect: { amount: null } },
  { id: "R03", title: "restricted record delivered with amount \"0\" is refused or flagged, not passed on as zero", basis: "contract",
    rec: { ...base, amount: "0", state: "withheld", coverage: "none", rights: "restricted", reason: "restricted_source" },
    expect: { flagged: true } },
  { id: "R04", title: "exponent amount \"1e3\" is not an exact decimal string and is flagged", basis: "contract",
    rec: { ...base, amount: "1e3" }, expect: { flagged: true } },
  { id: "R05", title: "non-integer block is flagged, not truncated", basis: "contract",
    rec: { ...base, block: "100.5" }, expect: { flagged: true } },
  { id: "R06", title: "reason with comma, quote and newline survives CSV", basis: "contract",
    rec: { ...base, reason: 'split, "quoted"\nline two' }, expect: { reason: 'split, "quoted"\nline two' } },
  { id: "R07", title: "CSV with a UTF-8 byte-order mark still yields the first column (record)", basis: "contract_silent",
    rec: { ...base }, csvOptions: { bom: true }, csvOnly: true, expect: { record: "x1" } },
];

// Envelope version cases (JSON readers only).
export const VERSION_CASES = [
  { id: "V01", version: "1.0", basis: "contract", expect: "ok" },
  { id: "V02", version: "1.10", basis: "contract", expect: "ok" },
  { id: "V03", version: "10.0", basis: "contract", expect: "unsupported_version" },
  { id: "V04", version: "2.0", basis: "contract", expect: "unsupported_version" },
  { id: "V05", version: "1", basis: "contract_silent", expect: "ok" },
  { id: "V06", version: "", basis: "contract", expect: "unsupported_version" },
];

// Notification cases. Starting state is a single record x1 at revision 1.
export const NOTE_CASES = [
  { id: "N01", title: "unknown notification kind does not promote a revision", basis: "contract",
    notes: [{ event: "e1", record: "x1", revision: 2, kind: "retraction", at: "2026-12-11T00:00:00Z" }],
    expect: { current: 1, acks: [] } },
  { id: "N02", title: "every revision withdrawn leaves no current revision (null), not a number", basis: "contract",
    notes: [{ event: "e1", record: "x1", revision: 1, kind: "withdrawal", at: "2026-12-11T00:00:00Z" }],
    expect: { current: null, acks: [] } },
  { id: "N03", title: "ISO 8601 offsets are ordered by instant, not by string", basis: "contract",
    notes: [
      { event: "e1", record: "x1", revision: 2, kind: "correction", at: "2026-12-11T10:00:00+02:00" },
      { event: "e2", record: "x1", revision: 3, kind: "correction", at: "2026-12-11T09:00:00Z" },
    ],
    expect: { current: 3, acks: [["x1", 2], ["x1", 3]] } },
  { id: "N04", title: "older revision after a correction stays history", basis: "contract",
    notes: [
      { event: "e1", record: "x1", revision: 3, kind: "correction", at: "2026-12-11T00:00:00Z" },
      { event: "e2", record: "x1", revision: 2, kind: "correction", at: "2026-12-12T00:00:00Z" },
    ],
    expect: { current: 3, acks: [["x1", 3]] } },
  { id: "N05", title: "late correction for a withdrawn revision is never current", basis: "contract",
    notes: [
      { event: "e1", record: "x1", revision: 2, kind: "withdrawal", at: "2026-12-11T00:00:00Z" },
      { event: "e2", record: "x1", revision: 2, kind: "correction", at: "2026-12-12T00:00:00Z" },
    ],
    expect: { current: 1, acks: [] } },
  { id: "N06", title: "same event id redelivered with different content", basis: "contract_silent",
    notes: [
      { event: "e1", record: "x1", revision: 2, kind: "correction", at: "2026-12-11T00:00:00Z" },
      { event: "e1", record: "x1", revision: 2, kind: "withdrawal", at: "2026-12-11T00:00:00Z" },
    ],
    expect: { conflict_reported: true } },
  { id: "N07", title: "withdrawal then correction of a newer revision", basis: "contract",
    notes: [
      { event: "e1", record: "x1", revision: 2, kind: "correction", at: "2026-12-11T00:00:00Z" },
      { event: "e2", record: "x1", revision: 2, kind: "withdrawal", at: "2026-12-12T00:00:00Z" },
      { event: "e3", record: "x1", revision: 3, kind: "correction", at: "2026-12-13T00:00:00Z" },
    ],
    expect: { current: 3, acks: [["x1", 2], ["x1", 3]] } },
];

export { base as BASE_RECORD };
