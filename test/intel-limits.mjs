/* Intel cost limits, retention and emergency shutdown (#1074, INT-006).
 *   - the contract validates against the identities contract, refuses any
 *     spending authorization and each way of weakening a safeguard;
 *   - quotas: per-identity and global windows, byte caps, window reset,
 *     concurrency without over-admission, store failure refuses;
 *   - retention: boundaries, legal hold, citations, unknown classes and ages
 *     are reported, never deleted;
 *   - backpressure thresholds and unknown queue state;
 *   - kill switch: fails closed on every malformed value, the operation
 *     table, shutdown and the drain-first recovery with approvers;
 *   - budget alerts: thresholds, missing budget or usage, no spending action;
 *   - the doc's tables agree with the contract; the module is isolated.
 * Synthetic data, injected clock and store. No network, no secrets.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LIMITS_CONTRACT_VERSION, QUOTA_REASONS, validateLimits, admitRequest, memoryCounterStore, retentionDecision, sweepPlan,
  backpressure, readKillSwitch, operationAllowed, transition, budgetAlerts,
} from "../tools/intel/lib/limits.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail !== undefined ? `  →  ${JSON.stringify(detail).slice(0, 600)}` : ""}`);
}
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const L = JSON.parse(read("tools/intel/contracts/limits.v1.json"));
const IDS = JSON.parse(read("tools/intel/contracts/identities.v1.json"));
const clone = () => JSON.parse(JSON.stringify(L));

// ---------------------------------------------------------------- contract
check("contract version 1 matches the module", L.version === 1 && LIMITS_CONTRACT_VERSION === 1);
const v = validateLimits(L, IDS);
check("the shipped limits contract validates against the identities contract", v.ok, v.errors);
check("spending is not authorized and no budget is recorded", L.spending.authorized === false && L.spending.budget === null);
const breakers = [
  ["spending authorized", (c) => { c.spending.authorized = true; }, /never authorizes spending/],
  ["a budget figure in the repository", (c) => { c.spending.budget = 100; }, /budget must be null/],
  ["a quota for an identity that does not exist", (c) => { c.quotas.per_identity.admin = { ...c.quotas.per_identity.sync }; }, /does not define/],
  ["a zero request quota", (c) => { c.quotas.per_identity.collector.max_requests = 0; }, /positive integer/],
  ["a fractional byte quota", (c) => { c.quotas.per_identity.collector.max_bytes = 1.5; }, /positive integer/],
  ["one object larger than the window", (c) => { c.quotas.per_identity.sync.max_object_bytes = 1e6; }, /max_object_bytes exceeds/],
  ["one window above the global cap", (c) => { c.quotas.per_identity.collector.max_bytes = 4294967296; c.quotas.per_identity.collector.max_object_bytes = 1; }, /more bytes than the global cap/],
  ["a missing retention class", (c) => { delete c.retention.classes["dead-letter"]; }, /dead-letter is missing/],
  ["zero-day retention", (c) => { c.retention.classes.quarantine.days = 0; }, /days must be/],
  ["audit kept shorter than operational logs", (c) => { c.retention.classes["audit-log"].days = 10; }, /audit-log must be kept/],
  ["defer above reject", (c) => { c.backpressure.depth.defer_at = 30000; }, /defer_at must be below/],
  ["a kill switch that fails open", (c) => { c.kill_switch.fail_closed_to = "enabled"; }, /fail_closed_to must be stopped/],
  ["ingestion during drain", (c) => { c.kill_switch.operations["ingest.submit"].drain = true; }, /must stop in drain/],
  ["processing while stopped", (c) => { c.kill_switch.operations["queue.consume"].stopped = true; }, /must not run when stopped/],
  ["revocations blocked while stopped", (c) => { c.kill_switch.operations["revocation.publish"].stopped = false; }, /revocation can still reach/],
  ["stopped straight to enabled", (c) => { c.kill_switch.transitions.allowed.push(["stopped", "enabled"]); }, /straight to enabled/],
  ["a state that cannot stop", (c) => { c.kill_switch.transitions.allowed = c.kill_switch.transitions.allowed.filter(([a, b]) => !(a === "drain" && b === "stopped")); }, /drain must be able to stop/],
  ["a fourth switch state", (c) => { c.kill_switch.states.push("paused"); }, /states must be/],
  ["thresholds not ending at 100", (c) => { c.budget_alerts.thresholds_pct = [50, 80]; }, /end at 100/],
  ["thresholds out of order", (c) => { c.budget_alerts.thresholds_pct = [80, 50, 100]; }, /rise strictly/],
  ["an alert that does more than recommend", (c) => { c.budget_alerts.at_100_pct = "raise-limit"; }, /recommend-stop/],
  ["recovery approvers removed", (c) => { c.kill_switch.transitions.require_approver = []; }, /reopens and must name an approver/],
  ["require_approver deleted", (c) => { delete c.kill_switch.transitions.require_approver; }, /require_approver must be a list/],
  ["every way out of stopped removed", (c) => { c.kill_switch.transitions.allowed = c.kill_switch.transitions.allowed.filter(([a]) => a !== "stopped"); c.kill_switch.transitions.require_approver = [["drain", "enabled"]]; }, /recovery needs stopped -> drain/],
  ["an approver rule for a transition that is not allowed", (c) => { c.kill_switch.transitions.require_approver.push(["stopped", "enabled"]); }, /not allowed/],
  ["a transition to an unknown state", (c) => { c.kill_switch.transitions.allowed.push(["enabled", "paused"]); }, /state pairs/],
  ["transitions.allowed not a list", (c) => { c.kill_switch.transitions.allowed = "enabled->stopped"; }, /state pairs/],
  ["a transition that is not a pair", (c) => { c.kill_switch.transitions.allowed.push(5); }, /state pairs/],
  ["publishing in drain", (c) => { c.kill_switch.operations["release.publish"].drain = true; }, /release\.publish must stop in drain/],
  ["revocations unread while enabled", (c) => { c.kill_switch.operations["revocation.read"] = { enabled: false, drain: false, stopped: true }; }, /must work in every state/],
  ["an operation that runs stopped but not in drain", (c) => { c.kill_switch.operations["release.read"].drain = false; }, /stopped but not in drain|every state/],
  ["a required operation missing", (c) => { delete c.kill_switch.operations["queue.consume"]; }, /queue\.consume is missing/],
  ["quarantine kept forever", (c) => { c.retention.classes.quarantine.days = null; }, /only for release/],
  ["audit-log kept forever", (c) => { c.retention.classes["audit-log"].days = null; }, /only for release/],
  ["admitted-artifact without its citation rule", (c) => { delete c.retention.classes["admitted-artifact"].keep_if; }, /keep_if must be cited/],
  ["an unknown keep_if field", (c) => { c.retention.classes.rejected.keep_if = "liked"; }, /keep_if must be one of/],
  ["a per-identity request quota above the global cap", (c) => { c.quotas.per_identity.collector.max_requests = 30000; }, /more requests than the global cap/],
  ["reject retry shorter than defer", (c) => { c.backpressure.retry_after_s.reject = 10; }, /at least defer/],
  ["duplicate budget metrics", (c) => { c.budget_alerts.metrics.push("requests"); }, /distinct/],
  ["a non-string budget metric", (c) => { c.budget_alerts.metrics.push(7); }, /distinct/],
  ["extra keys under spending", (c) => { c.spending.monthly_cap_usd = 50; }, /only authorized, budget and note/],
];
for (const [name, mutate, re] of breakers) {
  const c = clone(); mutate(c);
  const r = validateLimits(c, IDS);
  check(`validator refuses ${name}`, !r.ok && r.errors.some((e) => re.test(e)), r.errors);
}

// ---------------------------------------------------------------- quotas
const T0 = "2026-12-19T10:00:00Z";
const at = (s) => new Date(Date.parse(T0) + s * 1000).toISOString().replace(".000Z", "Z");
{
  const st = memoryCounterStore();
  let n = 0, last;
  for (let i = 0; i < 125; i++) { last = await admitRequest(L, st, { identity: "sync", bytes: 10, now: at(i) }); if (last.allow) n++; }
  check("sync: exactly 120 requests admitted in its hour, then quota-requests with retry_after_s to the window end",
    n === 120 && !last.allow && last.reason === "quota-requests" && last.retry_after_s === 3600 - 124, { n, last });
  const next = await admitRequest(L, st, { identity: "sync", bytes: 10, now: at(3600) });
  check("the next window admits again", next.allow, next);
  const other = await admitRequest(L, st, { identity: "reviewer", bytes: 10, now: at(10) });
  check("one identity's exhausted quota does not touch another's", other.allow);
}
{
  const st = memoryCounterStore();
  const big = await admitRequest(L, st, { identity: "sync", bytes: 4097, now: T0 });
  check("an object above max_object_bytes is refused and not counted", !big.allow && big.reason === "object-too-large" && st._map.size === 0, big);
  let r;
  for (let i = 0; i < 16; i++) r = await admitRequest(L, st, { identity: "sync", bytes: 4096, now: T0 });
  const over = await admitRequest(L, st, { identity: "sync", bytes: 1, now: T0 });
  check("bytes: 16 × 4 KiB fills 64 KiB; one more byte is quota-bytes", r.allow && !over.allow && over.reason === "quota-bytes", over);
  const counted = [...st._map.entries()].find(([k]) => k.startsWith("q:sync:"))[1];
  check("a refused request leaves no count behind", counted.requests === 16 && counted.bytes === 65536, counted);
}
{
  const c = clone(); c.quotas.global.max_requests = 5;
  const st = memoryCounterStore();
  const outs = [];
  for (const id of ["collector", "reviewer", "sync", "collector", "reviewer", "sync"]) outs.push(await admitRequest(c, st, { identity: id, bytes: 1, now: T0 }));
  check("the global cap binds across identities and rolls back the identity count", outs.filter((o) => o.allow).length === 5 && outs[5].reason === "global-requests"
    && st._map.get("q:sync:3600:" + Math.floor(Date.parse(T0) / 1000 / 3600)).requests === 1, outs);
}
{
  const st = memoryCounterStore();
  const par = await Promise.all(Array.from({ length: 200 }, (_, i) => admitRequest(L, st, { identity: "sync", bytes: 1, now: at(i % 60) })));
  check("200 concurrent sync requests: exactly 120 admitted, never more", par.filter((p) => p.allow).length === 120, par.filter((p) => p.allow).length);
}
{
  // Global caps: requests and bytes, both rolled back on both keys, with the global window's retry.
  const c = clone(); c.quotas.global.max_bytes = 100;
  const st = memoryCounterStore();
  const a1 = await admitRequest(c, st, { identity: "collector", bytes: 60, now: T0 });
  const a2 = await admitRequest(c, st, { identity: "reviewer", bytes: 60, now: T0 });
  const gk = `q:*:86400:${Math.floor(Date.parse(T0) / 1000 / 86400)}`, rk = `q:reviewer:3600:${Math.floor(Date.parse(T0) / 1000 / 3600)}`;
  const retryG = (Math.floor(Date.parse(T0) / 1000 / 86400) + 1) * 86400 - Math.floor(Date.parse(T0) / 1000);
  check("the global byte cap refuses (global-bytes) with the global window's retry_after_s, and rolls back both keys",
    a1.allow && !a2.allow && a2.reason === "global-bytes" && a2.retry_after_s === retryG
    && st._map.get(gk).bytes === 60 && st._map.get(gk).requests === 1 && st._map.get(rk).requests === 0, { a2, g: st._map.get(gk), r: st._map.get(rk) });
}
{
  // A store whose reply is not a count is a failure, never an admission.
  const replies = [{}, { requests: null, bytes: 0 }, { requests: NaN, bytes: NaN }, { requests: "1", bytes: 0 }, { requests: 1 }, { requests: -1, bytes: 0 }, null, undefined, 5];
  const outs = [];
  for (const r of replies) {
    const subs = [];
    const st = { add: async () => r, sub: async (k) => { subs.push(k); } };
    outs.push([await admitRequest(L, st, { identity: "sync", bytes: 1, now: T0 }), subs.length]);
  }
  check("a malformed counter-store reply ({}, null, NaN, strings, missing bytes, negatives) refuses with store-unavailable and is taken back",
    outs.every(([o, n]) => !o.allow && o.reason === "store-unavailable" && n === 1), outs.map(([o, n]) => [o.reason, n]));
}
{
  // A failure after the identity key was counted takes that count back; a
  // failing take-back still refuses (it can only over-refuse).
  const real = memoryCounterStore();
  const flaky = { add: async (k, d) => { if (k.startsWith("q:*")) throw new Error("global down"); return real.add(k, d); }, sub: (k, d) => real.sub(k, d) };
  for (let i = 0; i < 5; i++) await admitRequest(L, flaky, { identity: "sync", bytes: 10, now: T0 });
  const ik = `q:sync:3600:${Math.floor(Date.parse(T0) / 1000 / 3600)}`;
  check("a store failure after the identity count is taken back (no quota leak)", real._map.get(ik).requests === 0 && real._map.get(ik).bytes === 0, real._map.get(ik));
  const noSub = { add: (k, d) => real.add(k, d), sub: async () => { throw new Error("sub down"); } };
  const c = clone(); c.quotas.global.max_requests = 1;
  await admitRequest(c, real, { identity: "reviewer", bytes: 1, now: T0 });
  const r = await admitRequest(c, noSub, { identity: "reviewer", bytes: 1, now: T0 });
  check("a failing take-back still refuses", !r.allow, r);
}
check("validator never throws on a malformed transitions block", [null, 5, "x", [[1, 2]], [["enabled"]]].every((v) => {
  const c = clone(); c.kill_switch.transitions.allowed = v; c.kill_switch.transitions.require_approver = v;
  try { return validateLimits(c, IDS).ok === false; } catch { return false; }
}));
const failing = memoryCounterStore({ failWith: new Error("store down") });
const fs1 = await admitRequest(L, failing, { identity: "collector", bytes: 1, now: T0 });
check("a failing counter store refuses (store-unavailable), never admits blind", !fs1.allow && fs1.reason === "store-unavailable" && fs1.retry_after_s === 60, fs1);
const malformed = [
  [{ identity: "collector", bytes: -1, now: T0 }, "malformed-request"],
  [{ identity: "collector", bytes: 1.5, now: T0 }, "malformed-request"],
  [{ identity: "collector", bytes: Number.MAX_SAFE_INTEGER + 2, now: T0 }, "malformed-request"],
  [{ identity: "collector", bytes: "10", now: T0 }, "malformed-request"],
  [{ identity: "collector", bytes: 1, now: "now" }, "malformed-request"],
  [{ identity: "collector", bytes: 1 }, "malformed-request"],
  [{ identity: "admin", bytes: 1, now: T0 }, "unknown-identity"],
  [{ identity: "__proto__", bytes: 1, now: T0 }, "unknown-identity"],
  [{ identity: "processor", bytes: 1, now: T0 }, "unknown-identity"],
];
for (const [req, reason] of malformed) {
  const r = await admitRequest(L, memoryCounterStore(), req);
  check(`quota refuses ${JSON.stringify(req)} → ${reason}`, !r.allow && r.reason === reason, r);
}
check("every quota reason is declared", ["ok", "object-too-large", "quota-requests", "quota-bytes", "global-requests", "store-unavailable", "unknown-identity", "malformed-request"].every((r) => QUOTA_REASONS.includes(r)));

// ---------------------------------------------------------------- retention
const NOW = "2026-12-19T12:00:00Z";
const daysAgo = (d, extraS = 0) => new Date(Date.parse(NOW) - d * 86_400_000 - extraS * 1000).toISOString().replace(".000Z", "Z");
const rd = (r, holds) => retentionDecision(L, r, NOW, holds);
check("quarantine: 13 days 23 h kept, exactly 14 days deleted", rd({ id: "a", class: "quarantine", admitted: false, created_at: daysAgo(13, 82800) }).action === "keep" && rd({ id: "b", class: "quarantine", admitted: false, created_at: daysAgo(14) }).action === "delete");
check("rejected deleted after 7 days; operational-log after 30; dead-letter after 14",
  rd({ id: "r", class: "rejected", created_at: daysAgo(7) }).action === "delete" && rd({ id: "o", class: "operational-log", created_at: daysAgo(29) }).action === "keep"
  && rd({ id: "o2", class: "operational-log", created_at: daysAgo(30) }).action === "delete" && rd({ id: "d", class: "dead-letter", created_at: daysAgo(15) }).action === "delete");
check("a legal hold keeps an expired record", rd({ id: "h", class: "quarantine", created_at: daysAgo(400) }, ["h"]).action === "hold");
check("an admitted artifact whose citation is unknown (missing, or not a boolean) is reported, never deleted",
  ["missing", "true", 1, null].every((v) => { const r = { id: "u", class: "admitted-artifact", created_at: daysAgo(500) }; if (v !== "missing") r.cited = v; const d = rd(r); return d.action === "report" && d.reason === "unknown-cited"; }));
check("an uncited admitted artifact is deleted after 365 days", rd({ id: "n", class: "admitted-artifact", created_at: daysAgo(366), cited: false }).action === "delete");
check("a quarantine record that was admitted is kept; one with unknown admission is reported",
  rd({ id: "q1", class: "quarantine", created_at: daysAgo(30), admitted: true }).action === "keep" && rd({ id: "q2", class: "quarantine", created_at: daysAgo(30) }).reason === "unknown-admitted");
check("malformed holds (null, a string, a Set, non-string ids) report instead of matching by substring or throwing",
  [null, "xyz", new Set(["x"]), [1]].every((h) => { try { return rd({ id: "x", class: "rejected", created_at: daysAgo(30) }, h).reason === "malformed-holds"; } catch { return false; } }));
check("an impossible date (Feb 30, 24:00) is not a time", rd({ id: "d", class: "rejected", created_at: "2026-02-30T00:00:00Z" }).reason === "unknown-age"
  && rd({ id: "d", class: "rejected", created_at: "2026-01-01T24:00:00Z" }).reason === "unknown-age");
check("an admitted artifact cited by a live release is kept past 365 days", rd({ id: "c", class: "admitted-artifact", created_at: daysAgo(500), cited: true }).action === "keep");
check("a release manifest is kept while referenced, however old", rd({ id: "m", class: "release", created_at: daysAgo(5000) }).action === "keep");
check("an unknown class is reported, never deleted", rd({ id: "u", class: "scratch", created_at: daysAgo(999) }).action === "report");
check("a future or missing creation time is reported", rd({ id: "f", class: "quarantine", created_at: "2027-01-01T00:00:00Z" }).reason === "unknown-age" && rd({ id: "g", class: "quarantine" }).action === "report");
check("a malformed record is reported", rd(null).action === "report" && rd({ class: "quarantine", created_at: NOW }).action === "report");
check("expires_at is the creation time plus the class days", rd({ id: "e", class: "quarantine", admitted: false, created_at: "2026-12-10T00:00:00Z" }).expires_at === "2026-12-24T00:00:00Z");
const plan = sweepPlan(L, [
  { id: "1", class: "quarantine", admitted: false, created_at: daysAgo(20) }, { id: "2", class: "quarantine", admitted: false, created_at: daysAgo(1) },
  { id: "3", class: "audit-log", created_at: daysAgo(500) }, { id: "4", class: "unknown", created_at: daysAgo(1) }, { id: "5", class: "rejected", created_at: daysAgo(50) },
], NOW, ["5"]);
check("sweepPlan sorts a batch into delete, keep, hold and report", plan.delete.map((x) => x.id).join() === "1,3" && plan.keep.map((x) => x.id).join() === "2" && plan.hold.map((x) => x.id).join() === "5" && plan.report.map((x) => x.id).join() === "4", plan);
check("sweepPlan of garbage is empty", JSON.stringify(sweepPlan(L, "x", NOW)) === JSON.stringify({ delete: [], keep: [], hold: [], report: [] }));

// ---------------------------------------------------------------- backpressure
const bp = (depth, age) => backpressure(L, { depth, oldest_age_s: age });
check("backpressure: below both thresholds accepts", bp(4999, 899).decision === "accept");
check("backpressure: depth 5000 defers with Retry-After 60", bp(5000, 0).decision === "defer" && bp(5000, 0).retry_after_s === 60 && bp(5000, 0).reason === "queue-depth");
check("backpressure: oldest message 15 min defers", bp(0, 900).decision === "defer" && bp(0, 900).reason === "queue-age");
check("backpressure: depth 20000 or age 60 min rejects with Retry-After 300", bp(20000, 0).decision === "reject" && bp(0, 3600).decision === "reject" && bp(0, 3600).retry_after_s === 300);
check("backpressure: reject wins over defer", bp(6000, 3600).decision === "reject");
const unknowns = [undefined, null, {}, { depth: -1, oldest_age_s: 0 }, { depth: 1.5, oldest_age_s: 0 }, { depth: "1", oldest_age_s: 0 }, { depth: 1, oldest_age_s: NaN }, { depth: 1, oldest_age_s: -5 }];
check("backpressure: unknown or malformed queue state defers (queue-state-unknown)", unknowns.every((m) => { const d = backpressure(L, m); return d.decision === "defer" && d.reason === "queue-state-unknown"; }));

// ---------------------------------------------------------------- kill switch
const weird = [undefined, null, "", "Enabled", "ENABLED", " enabled", "enabled\n", "true", "on", "1", 1, true, {}, ["enabled"], "drain ", "stop"];
check("readKillSwitch: the three exact states read as themselves", ["enabled", "drain", "stopped"].every((s) => readKillSwitch(L, s) === s));
check(`readKillSwitch: ${weird.length} malformed or missing values all read as stopped`, weird.every((w) => readKillSwitch(L, w) === "stopped"), weird.filter((w) => readKillSwitch(L, w) !== "stopped"));
let tableOk = true;
for (const [op, row] of Object.entries(L.kill_switch.operations)) for (const s of L.kill_switch.states) if (operationAllowed(L, s, op).allow !== row[s]) tableOk = false;
check("operationAllowed follows the contract's operation table in every state", tableOk);
check("stopped refuses ingestion, processing, admission and publishing", ["ingest.submit", "queue.consume", "admission.decide", "release.publish"].every((op) => operationAllowed(L, "stopped", op).reason === "kill-switch-stopped"));
check("drain refuses only new ingestion and publishing", operationAllowed(L, "drain", "ingest.submit").reason === "kill-switch-drain" && operationAllowed(L, "drain", "queue.consume").allow && !operationAllowed(L, "drain", "release.publish").allow);
check("revocations and release reads still work when stopped", ["release.read", "revocation.publish", "revocation.read"].every((op) => operationAllowed(L, "stopped", op).allow));
check("a mistyped switch value stops ingestion", operationAllowed(L, "Enabled", "ingest.submit").reason === "kill-switch-stopped");
check("an unlisted operation is refused in every state", ["enabled", "drain", "stopped"].every((s) => operationAllowed(L, s, "artifact.delete").reason === "unknown-operation") && !operationAllowed(L, "enabled", "__proto__").allow);

const stop = transition(L, "enabled", "stopped", { reason: "budget alert critical", at: "2026-12-19T12:00:00Z" });
check("shutdown is immediate with a reason and writes an audit-log record", stop.ok && stop.audit.class === "audit-log" && stop.audit.to === "stopped" && stop.audit.approver === null, stop);
check("shutdown without a reason is refused", transition(L, "enabled", "stopped", {}).reason === "reason-required" && transition(L, "enabled", "stopped", { reason: "  " }).reason === "reason-required");
check("recovery: stopped → enabled directly is refused (recover-through-drain)", transition(L, "stopped", "enabled", { reason: "fixed", approver: "owner" }).reason === "recover-through-drain");
check("recovery: stopped → drain needs an approver", transition(L, "stopped", "drain", { reason: "fixed" }).reason === "approver-required" && transition(L, "stopped", "drain", { reason: "fixed", approver: "ops-a" }).ok);
check("a whitespace-only approver is refused", transition(L, "stopped", "drain", { reason: "fixed", approver: "   " }).reason === "approver-required");
check("a transition with a malformed time, or against a contract without approver rules, is refused",
  transition(L, "enabled", "stopped", { reason: "x", at: "yesterday" }).reason === "malformed-time"
  && (() => { const c = clone(); delete c.kill_switch.transitions.require_approver; return transition(c, "stopped", "drain", { reason: "x", approver: "a" }).reason === "contract-invalid"; })());
check("an approver that is not a string is not written into the audit record", transition(L, "enabled", "stopped", { reason: "x", approver: { a: 1 } }).audit.approver === null);
check("recovery: drain → enabled needs an approver and records it", transition(L, "drain", "enabled", { reason: "queue drained", approver: "ops-b" }).audit.approver === "ops-b" && transition(L, "drain", "enabled", { reason: "x" }).reason === "approver-required");
check("transition refuses unknown states and no-ops", transition(L, "on", "stopped", { reason: "x" }).reason === "unknown-state" && transition(L, "drain", "drain", { reason: "x" }).reason === "no-change");

// ---------------------------------------------------------------- budget alerts
const budget = Object.fromEntries(L.budget_alerts.metrics.map((m) => [m, 1000]));
const usage = { requests: 499, ingested_bytes: 500, stored_bytes: 800, queue_operations: 1000, d1_rows_written: 2500, worker_cpu_ms: 0 };
const al = budgetAlerts(L, usage, budget);
const byM = Object.fromEntries(al.map((a) => [a.metric, a]));
check("budget alerts: 49.9% none, 50% info, 80% high, 100% and 250% critical with recommend-stop", !byM.requests && byM.ingested_bytes.level === "info" && byM.stored_bytes.level === "high"
  && byM.queue_operations.level === "critical" && byM.queue_operations.action === "recommend-stop" && byM.d1_rows_written.threshold_pct === 100 && !byM.worker_cpu_ms, al);
const none = budgetAlerts(L, usage, {});
check("no budget set: every metric warns budget-not-set, with no action", none.length === 6 && none.every((a) => a.reason === "budget-not-set" && a.action === "none"));
const unk = budgetAlerts(L, { requests: NaN }, budget);
check("unknown usage warns usage-unknown, never reads as zero", unk.find((a) => a.metric === "requests").reason === "usage-unknown" && unk.filter((a) => a.reason === "usage-unknown").length === 6);
check("no alert action spends, raises a limit or changes a plan", [...al, ...none, ...unk].every((a) => ["notify", "recommend-stop", "none"].includes(a.action)));
check("a zero or negative budget counts as not set", budgetAlerts(L, usage, { ...budget, requests: 0, stored_bytes: -5 }).filter((a) => a.reason === "budget-not-set").length === 2);

// ---------------------------------------------------------------- docs and isolation
const doc = read("docs/intel/limits-and-shutdown.md");
check("doc: every retention class with its days", Object.entries(L.retention.classes).every(([k, c]) => new RegExp(`\\| \`${k}\` \\| [^|]+ \\| ${c.days === null ? "while referenced" : `${c.days} days`} \\|`).test(doc)));
const rows = [...doc.matchAll(/^\| `([a-z.]+)` \| (yes|no) \| (yes|no) \| (yes|no) \|$/gm)];
check("doc: the kill-switch table equals the contract", rows.length === Object.keys(L.kill_switch.operations).length
  && rows.every(([, op, e, d, s]) => { const m = L.kill_switch.operations[op]; return m && m.enabled === (e === "yes") && m.drain === (d === "yes") && m.stopped === (s === "yes"); }), rows.map((r) => r[0]));
check("doc: the recovery steps, the switch name and that no spending is authorized", /### Recovery/.test(doc) && doc.includes(L.kill_switch.name) && /No spending is authorized/.test(doc) && /recover-through-drain/.test(doc));
check("doc: quota table figures equal the contract", /\| `collector` \| 1 h \| 600 \| 256 MiB \| 25 MiB \|/.test(doc) && /\| `reviewer` \| 1 h \| 300 \| 1 MiB \| 64 KiB \|/.test(doc) && /\| `sync` \| 1 h \| 120 \| 64 KiB \| 4 KiB \|/.test(doc)
  && /\| all identities together \| 24 h \| 20,000 \| 2 GiB \|/.test(doc) && L.quotas.per_identity.collector.max_bytes === 256 * 2 ** 20 && L.quotas.global.max_bytes === 2 * 2 ** 30);
const lib = read("tools/intel/lib/limits.mjs");
check("the limits module imports nothing and reads no clock, env or network", ![...lib.matchAll(/^\s*import\s/gm)].length && !/\bfetch\s*\(|process\.env|Date\.now\s*\(|new Date\s*\(\s*\)/.test(lib));
const scan = await import("node:child_process").then(({ spawnSync }) => spawnSync(process.execPath, [path.join(root, "scripts/intel-secret-scan.mjs")], { encoding: "utf8" }));
check("intel-secret-scan stays clean with the limits files", scan.status === 0, scan.stdout);

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
