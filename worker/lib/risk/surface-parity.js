// worker/lib/risk/surface-parity.js
// ----------------------------------------------------------------------------
// Distribution I6 (#807): rehearse one result version across the Pro file,
// the ratings API v2 and the MCP tool after a recovery.
//
// One store holds dated result versions. Each surface renders from the store
// in its own shape (file rows, API JSON, MCP text blocks); `readBack` parses
// each surface independently and `compare` checks every value and every
// missing reason field by field. A report-only status tool returns state and
// counts but never contents.
//
// Recovery rules:
// - A source stall suppresses live values on every surface; historical files
//   stay readable, labelled historical with their as-of.
// - A branch replacement (reorg) retires answers computed on the dropped
//   branch and records a dated correction chain.
// - A revoked client stays denied after a restore from backup: revocations
//   are replayed after the restore, never taken from the snapshot alone.
// Metrics are kept separate; any unexplained mismatch is a no-go unless a
// reviewer signs off.
// Contract: docs/data-contracts/risk-surface-parity.md.
// ----------------------------------------------------------------------------
export const SURFACE_PARITY_VERSION = "surface-parity/1";
export const SURFACES = Object.freeze(["pro_file", "api_v2", "mcp"]);

export function createStore() { return { versions: [], corrections: [], stalled: new Set(), revoked: new Map(), retired: new Set() }; }

export function publish(store, { subject, scenario, as_of, branch, values }) {
  const id = `${subject}:${scenario}:${store.versions.length + 1}`;
  store.versions.push({ id, subject, scenario, as_of, branch, values });
  return id;
}
export function stall(store, subject, at) { store.stalled.add(subject); store.stall_at = at; }
export function revoke(store, client, at) { store.revoked.set(client, at); }

/** Branch replacement: retire every version computed on the dropped branch and link its successor. */
export function replaceBranch(store, { dropped, at, recompute }) {
  for (const v of store.versions.filter((x) => x.branch === dropped && !store.retired.has(x.id))) {
    store.retired.add(v.id);
    const next = publish(store, { ...v, ...recompute(v), as_of: at });
    store.corrections.push({ retired: v.id, successor: next, at, reason: "branch_replaced" });
  }
}

/** Backup snapshot and restore; the revocation log is replayed over the snapshot. */
export function snapshot(store) { return JSON.parse(JSON.stringify({ versions: store.versions, corrections: store.corrections, revoked: [...store.revoked], retired: [...store.retired], stalled: [...store.stalled] })); }
export function restore(snap, revocationLog) {
  const s = createStore();
  s.versions = snap.versions; s.corrections = snap.corrections; s.retired = new Set(snap.retired); s.stalled = new Set(snap.stalled);
  s.revoked = new Map(snap.revoked);
  for (const [client, at] of revocationLog) s.revoked.set(client, at);
  return s;
}

function current(store, subject, scenario) {
  const vs = store.versions.filter((v) => v.subject === subject && v.scenario === scenario && !store.retired.has(v.id));
  return vs.at(-1) ?? null;
}

/** Render a surface for one client. */
export function render(store, surface, { client, subject, scenario, historical = false }) {
  if (store.revoked.has(client)) return { surface, denied: true, reason: "client_revoked" };
  const v = current(store, subject, scenario);
  if (!v) return { surface, unavailable: true };
  const live = store.stalled.has(subject) && !historical;
  const fields = Object.entries(v.values).map(([k, x]) => ({ k, value: live ? null : x.value ?? null, missing: live ? "source_stalled" : x.missing ?? null }));
  const label = historical && store.stalled.has(subject) ? `historical as of ${v.as_of}` : null;
  if (surface === "pro_file") return { surface, rows: fields.map((f) => [f.k, f.value ?? "", f.missing ?? ""]), header: { version: v.id, as_of: v.as_of, label } };
  if (surface === "api_v2") return { surface, body: { version: v.id, as_of: v.as_of, label, data: Object.fromEntries(fields.map((f) => [f.k, { value: f.value, missing_reason: f.missing }])) } };
  // Values are JSON-encoded so numbers keep their type and a value cannot forge the delimiter (#807 residual).
  if (surface === "mcp") return { surface, content: [{ type: "text", text: `version=${v.id} as_of=${v.as_of}${label ? " label=" + label : ""}` }, ...fields.map((f) => ({ type: "text", text: `${f.k}=${JSON.stringify(f.value)};missing=${JSON.stringify(f.missing)}` }))] };
  throw new Error("unknown surface");
}

/** Report-only status: state and counts, never contents. */
export function statusTool(store, { client, subject }) {
  if (store.revoked.has(client)) return { denied: true };
  return { subject, stalled: store.stalled.has(subject), versions: store.versions.filter((v) => v.subject === subject).length, corrections: store.corrections.length };
}

/** Independent read-back of each surface into { version, as_of, label, fields }. */
export function readBack(out) {
  if (out.denied) return { denied: true };
  if (out.unavailable) return { unavailable: true };
  if (out.surface === "pro_file") return { version: out.header.version, as_of: out.header.as_of, label: out.header.label, fields: Object.fromEntries(out.rows.map(([k, v, m]) => [k, { value: v === "" ? null : v, missing: m === "" ? null : m }])) };
  if (out.surface === "api_v2") return { version: out.body.version, as_of: out.body.as_of, label: out.body.label, fields: Object.fromEntries(Object.entries(out.body.data).map(([k, x]) => [k, { value: x.value, missing: x.missing_reason }])) };
  const [head, ...rest] = out.content.map((c) => c.text);
  const h = Object.fromEntries(head.split(" ").map((p) => p.split("=")));
  const label = /label=(.*)$/.exec(head)?.[1] ?? null;
  return { version: h.version, as_of: h.as_of, label, fields: Object.fromEntries(rest.map((t) => { const m = /^([^=]+)=(.*);missing=(null|"(?:[^"\\]|\\.)*")$/s.exec(t); return [m[1], { value: JSON.parse(m[2]), missing: JSON.parse(m[3]) }]; })) };
}

/** The version every surface must serve: capture it from the durable log before the outage. */
export function expectedVersion(store, subject, scenario) { return current(store, subject, scenario)?.id ?? null; }

/**
 * Field-by-field comparison. After a recovery pass `expected_version` (#807
 * residual): surfaces that agree with each other on an older version (a
 * restore that lost a later correction) are still a mismatch.
 */
export function compare(outs, { expected_version = null } = {}) {
  const rb = outs.map((o) => ({ surface: o.surface, ...readBack(o) }));
  const mismatches = [];
  const ref = rb[0];
  if (expected_version) for (const r of rb) if (!r.denied && r.version !== expected_version) mismatches.push({ surface: r.surface, field: "expected_version", a: expected_version, b: r.version ?? null });
  for (const r of rb.slice(1)) {
    if (!!r.denied !== !!ref.denied) { mismatches.push({ surface: r.surface, field: "denied" }); continue; }
    if (r.denied) continue;
    if (!!r.unavailable !== !!ref.unavailable) { mismatches.push({ surface: r.surface, field: "unavailable" }); continue; }
    if (r.unavailable) continue;
    for (const k of ["version", "as_of", "label"]) if (r[k] !== ref[k]) mismatches.push({ surface: r.surface, field: k, a: ref[k], b: r[k] });
    const keys = new Set([...Object.keys(ref.fields), ...Object.keys(r.fields)]);
    for (const k of keys) for (const p of ["value", "missing"]) if (ref.fields[k]?.[p] !== r.fields[k]?.[p]) mismatches.push({ surface: r.surface, field: `${k}.${p}`, a: ref.fields[k]?.[p], b: r.fields[k]?.[p] });
  }
  return { mismatches, discrepancy_count: mismatches.length };
}

/** Separate rehearsal metrics; no composite. */
export function metrics({ probes, fresh_checks, outage_start, recovered_at, last_durable_write }) {
  const up = probes.filter((p) => p.ok).length;
  return {
    api_uptime: probes.length ? up / probes.length : null,
    fresh_result_availability: fresh_checks.length ? fresh_checks.filter((c) => c.fresh).length / fresh_checks.length : null,
    recovery_time_s: recovered_at && outage_start ? (Date.parse(recovered_at) - Date.parse(outage_start)) / 1000 : null,
    data_loss_window_s: last_durable_write && outage_start ? Math.max(0, (Date.parse(outage_start) - Date.parse(last_durable_write)) / 1000) : null,
  };
}

export function goNoGo({ discrepancy_count, explained = [], signoff = null }) {
  const unexplained = discrepancy_count - explained.length;
  if (unexplained > 0) return { decision: "no_go", reason: "unexplained_mismatch", unexplained };
  if (!signoff?.reviewer) return { decision: "pending_signoff" };
  return { decision: "go", reviewer: signoff.reviewer };
}
