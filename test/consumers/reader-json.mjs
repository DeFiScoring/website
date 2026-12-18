// Consumer A for #803: written only from validation/reconstruction/contract.md.
// Reads the JSON envelope. It shares no parsing or valuation code with consumer B.
import { readFileSync } from "node:fs";

const FIELDS = ["record", "asset", "chain", "deployment", "scope", "snapshot", "block", "units", "amount", "observed_at", "method", "coverage", "state", "reason", "rights", "revision"];

export function readEnvelope(path) {
  const env = JSON.parse(readFileSync(path, "utf8"));
  const major = Number(String(env.version).split(".")[0]);
  if (env.schema !== "review-interchange" || major !== 1) return { result: "unsupported_version", version: env.version };
  const ignored = new Set();
  const records = env.records.map((r) => {
    const out = {};
    for (const f of FIELDS) out[f] = r[f] === undefined ? null : r[f];
    if (typeof out.amount === "number") throw new TypeError("amount must be a decimal string");
    // A restricted or withheld amount is never passed on, so a delivered "0" cannot read as zero (S18-F02).
    if ((out.rights === "restricted" || out.state === "withheld") && out.amount !== null) {
      out.amount = null;
      out.amount_error = "restricted_amount_withheld";
    }
    const extra = Object.fromEntries(Object.entries(r).filter(([k]) => !FIELDS.includes(k)));
    for (const k of Object.keys(extra)) ignored.add(k);
    out.extra = extra;
    return out;
  });
  return { result: "ok", records, ignored: [...ignored] };
}

export function applyNotifications(records, lines) {
  const state = new Map(records.map((r) => [r.record, { current: r.revision, history: [r.revision], withdrawn: new Set() }]));
  const seen = new Set(), acks = [], ignored = [];
  const ordered = [...lines].sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : x.event < y.event ? -1 : x.event > y.event ? 1 : 0));
  for (const n of ordered) {
    if (seen.has(n.event)) continue;
    seen.add(n.event);
    const s = state.get(n.record);
    if (!s) continue;
    // Only the two kinds the contract defines change state; any other kind is reported, never applied (S18-F01).
    if (n.kind !== "correction" && n.kind !== "withdrawal") { ignored.push({ event: n.event, kind: n.kind }); continue; }
    if (!s.history.includes(n.revision)) s.history.push(n.revision);
    s.history.sort((a, b) => a - b);
    if (n.kind === "withdrawal") {
      s.withdrawn.add(n.revision);
      const live = s.history.filter((v) => !s.withdrawn.has(v));
      s.current = live.length ? live[live.length - 1] : null;
      continue;
    }
    if (s.withdrawn.has(n.revision)) continue;
    if (n.revision > s.current || (n.revision === s.current && !acks.some(([r, v]) => r === n.record && v === n.revision))) {
      if (n.revision >= s.current) { s.current = n.revision; acks.push([n.record, n.revision]); }
    }
  }
  return { acks, ignored, current: Object.fromEntries([...state].map(([k, v]) => [k, v.current])), history: Object.fromEntries([...state].map(([k, v]) => [k, v.history])) };
}

export function classifySnapshot(c) {
  if (!c.snapshot_retained) return "unavailable";
  return c.sources_retained && c.method_retained ? "full_replay" : "reference_only";
}
