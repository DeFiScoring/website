// Cost limits, retention and emergency shutdown for the internal intelligence
// system (#1074, INT-006). Pure decisions over an injected counter store and
// an injected clock; no I/O of its own, no price, no spending.
//
//   validateLimits(limits, identities?)          -> { ok, errors[] }
//   admitRequest(limits, store, { identity, bytes, now }) -> Promise<{ allow, reason, retry_after_s, ... }>
//   memoryCounterStore()                         -> store for tests and local emulation
//   retentionDecision(limits, record, now, holds) -> { action: keep|delete|hold|report, reason, expires_at }
//   sweepPlan(limits, records, now, holds)       -> { delete[], keep[], hold[], report[] }
//   backpressure(limits, { depth, oldest_age_s }) -> { decision: accept|defer|reject, reason, retry_after_s }
//   readKillSwitch(limits, raw)                  -> "enabled" | "drain" | "stopped" (fails closed)
//   operationAllowed(limits, state, operation)   -> { allow, reason }
//   transition(limits, from, to, { reason, approver }) -> { ok, reason, audit }
//   budgetAlerts(limits, usage, budget)          -> alerts[]
//
// Imports nothing from worker/: the intel system shares no code path with the
// production Worker.

export const LIMITS_CONTRACT_VERSION = 1;
export const QUOTA_REASONS = Object.freeze(["ok", "malformed-request", "unknown-identity", "object-too-large", "quota-requests", "quota-bytes", "global-requests", "global-bytes", "store-unavailable"]);

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const own = (o, k) => isObj(o) && Object.prototype.hasOwnProperty.call(o, k);
const posInt = (n) => Number.isSafeInteger(n) && n > 0;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DAY_MS = 86_400_000;
const STATES = ["enabled", "drain", "stopped"];

export function validateLimits(c, identities) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!isObj(c)) return { ok: false, errors: ["limits contract is not an object"] };
  if (c.schema !== "intel.limits") err("schema must be intel.limits");
  if (c.version !== LIMITS_CONTRACT_VERSION) err(`version must be ${LIMITS_CONTRACT_VERSION}`);
  if (c.spending?.authorized !== false) err("spending.authorized must be false: this contract never authorizes spending");
  if (c.spending?.budget !== null) err("spending.budget must be null: budgets are owner decisions held outside the repository");

  const q = c.quotas;
  if (!isObj(q?.per_identity) || !Object.keys(q.per_identity).length) err("quotas.per_identity must list identities");
  for (const [id, x] of Object.entries(q?.per_identity || {})) {
    for (const k of ["window_s", "max_requests", "max_bytes", "max_object_bytes"]) if (!posInt(x?.[k])) err(`quota ${id}.${k} must be a positive integer`);
    if (posInt(x?.max_object_bytes) && posInt(x?.max_bytes) && x.max_object_bytes > x.max_bytes) err(`quota ${id}: max_object_bytes exceeds max_bytes`);
    if (identities && !own(identities.identities, id)) err(`quota names identity ${id}, which identities.v1.json does not define`);
  }
  for (const k of ["window_s", "max_requests", "max_bytes"]) if (!posInt(q?.global?.[k])) err(`quotas.global.${k} must be a positive integer`);
  for (const [id, x] of Object.entries(q?.per_identity || {})) {
    if (posInt(x?.max_bytes) && posInt(q?.global?.max_bytes) && posInt(x?.window_s) && posInt(q?.global?.window_s) && x.window_s <= q.global.window_s
      && x.max_bytes > q.global.max_bytes) err(`quota ${id}: one window allows more bytes than the global cap`);
  }

  const classes = c.retention?.classes;
  if (!isObj(classes) || !Object.keys(classes).length) err("retention.classes must be a non-empty object");
  for (const [k, x] of Object.entries(classes || {})) {
    if (!/^[a-z][a-z-]*$/.test(k)) err(`retention class name ${k} is malformed`);
    if (!(x?.days === null || posInt(x?.days))) err(`retention ${k}.days must be a positive integer or null`);
    if (typeof x?.rule !== "string" || !x.rule) err(`retention ${k} needs a rule`);
  }
  for (const req of ["quarantine", "rejected", "dead-letter", "operational-log", "audit-log", "release"]) if (!own(classes, req)) err(`retention class ${req} is missing`);
  if (classes && posInt(classes["audit-log"]?.days) && posInt(classes["operational-log"]?.days) && classes["audit-log"].days < classes["operational-log"].days) err("audit-log must be kept at least as long as operational-log");

  const bp = c.backpressure;
  for (const m of ["depth", "oldest_age_s"]) {
    if (!posInt(bp?.[m]?.defer_at) || !posInt(bp?.[m]?.reject_at)) err(`backpressure.${m} needs positive defer_at and reject_at`);
    else if (bp[m].defer_at >= bp[m].reject_at) err(`backpressure.${m}: defer_at must be below reject_at`);
  }
  if (!posInt(bp?.retry_after_s?.defer) || !posInt(bp?.retry_after_s?.reject)) err("backpressure.retry_after_s needs defer and reject");

  const ks = c.kill_switch;
  if (JSON.stringify(ks?.states) !== JSON.stringify(STATES)) err(`kill_switch.states must be ${STATES.join(", ")}`);
  if (ks?.fail_closed_to !== "stopped") err("kill_switch.fail_closed_to must be stopped");
  if (!/^INTEL_[A-Z0-9_]+$/.test(ks?.name || "")) err("kill_switch.name must be an INTEL_* name");
  for (const [op, m] of Object.entries(ks?.operations || {})) {
    for (const s of STATES) if (typeof m?.[s] !== "boolean") err(`kill_switch.operations.${op}.${s} must be a boolean`);
    if (m?.stopped && !/^(release\.read|revocation\.(publish|read))$/.test(op)) err(`kill_switch: ${op} must not run when stopped`);
    if (m?.drain && !m?.enabled) err(`kill_switch: ${op} runs in drain but not when enabled`);
  }
  if (ks?.operations?.["ingest.submit"]?.drain !== false) err("kill_switch: ingest.submit must stop in drain");
  for (const op of ["revocation.publish", "revocation.read"]) if (ks?.operations?.[op]?.stopped !== true) err(`kill_switch: ${op} must keep working when stopped, so a revocation can still reach clients`);
  const allowed = ks?.transitions?.allowed || [];
  if (allowed.some(([a, b]) => a === "stopped" && b === "enabled")) err("kill_switch: stopped must not go straight to enabled");
  for (const s of ["enabled", "drain"]) if (!allowed.some(([a, b]) => a === s && b === "stopped")) err(`kill_switch: ${s} must be able to stop`);

  const ba = c.budget_alerts;
  const t = ba?.thresholds_pct;
  if (!Array.isArray(t) || !t.length || !t.every((x, i) => posInt(x) && x <= 100 && (i === 0 || x > t[i - 1])) || t[t.length - 1] !== 100) err("budget_alerts.thresholds_pct must rise strictly and end at 100");
  if (!Array.isArray(ba?.metrics) || !ba.metrics.length) err("budget_alerts.metrics must be listed");
  if (ba?.at_100_pct !== "recommend-stop") err("budget_alerts.at_100_pct must be recommend-stop (an alert never spends)");
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------- quotas

// A counter store: add(key, deltas, ttl_s) atomically adds and returns the new
// totals. A Durable Object or D1 row implements it in INT-002; this one is for
// tests and local emulation. check() reads without adding.
export function memoryCounterStore({ failWith } = {}) {
  const m = new Map();
  return {
    async get(key) { if (failWith) throw failWith; return { ...(m.get(key) || { requests: 0, bytes: 0 }) }; },
    async add(key, d) {
      if (failWith) throw failWith;
      const cur = m.get(key) || { requests: 0, bytes: 0 };
      const next = { requests: cur.requests + d.requests, bytes: cur.bytes + d.bytes };
      m.set(key, next);
      return { ...next };
    },
    async sub(key, d) {
      if (failWith) throw failWith;
      const cur = m.get(key) || { requests: 0, bytes: 0 };
      m.set(key, { requests: cur.requests - d.requests, bytes: cur.bytes - d.bytes });
    },
    _map: m,
  };
}

const nowMs = (now) => (typeof now === "string" && ISO.test(now) ? Date.parse(now) : NaN);

// Admits one request of `bytes` for `identity`, counting it against the
// identity's window and the global window. Over a limit, nothing stays
// counted. A store error refuses (fail closed).
export async function admitRequest(limits, store, { identity, bytes, now } = {}) {
  const t = nowMs(now);
  if (typeof identity !== "string" || !Number.isSafeInteger(bytes) || bytes < 0 || !Number.isFinite(t)) return { allow: false, reason: "malformed-request" };
  if (!own(limits.quotas.per_identity, identity)) return { allow: false, reason: "unknown-identity" };
  const q = limits.quotas.per_identity[identity];
  const g = limits.quotas.global;
  if (bytes > q.max_object_bytes) return { allow: false, reason: "object-too-large", limit: q.max_object_bytes };
  const wi = Math.floor(t / 1000 / q.window_s), wg = Math.floor(t / 1000 / g.window_s);
  const ki = `q:${identity}:${q.window_s}:${wi}`, kg = `q:*:${g.window_s}:${wg}`;
  const retryI = (wi + 1) * q.window_s - Math.floor(t / 1000), retryG = (wg + 1) * g.window_s - Math.floor(t / 1000);
  const d = { requests: 1, bytes };
  let a, b;
  try {
    a = await store.add(ki, d);
    if (a.requests > q.max_requests || a.bytes > q.max_bytes) {
      await store.sub(ki, d);
      return { allow: false, reason: a.requests > q.max_requests ? "quota-requests" : "quota-bytes", retry_after_s: retryI };
    }
    b = await store.add(kg, d);
    if (b.requests > g.max_requests || b.bytes > g.max_bytes) {
      await store.sub(kg, d);
      await store.sub(ki, d);
      return { allow: false, reason: b.requests > g.max_requests ? "global-requests" : "global-bytes", retry_after_s: retryG };
    }
  } catch {
    return { allow: false, reason: "store-unavailable", retry_after_s: limits.backpressure.retry_after_s.defer };
  }
  return { allow: true, reason: "ok", remaining: { requests: q.max_requests - a.requests, bytes: q.max_bytes - a.bytes } };
}

// ---------------------------------------------------------------- retention

// record: { id, class, created_at, admitted?, cited? }
export function retentionDecision(limits, record, now, holds = []) {
  const t = nowMs(now);
  if (!isObj(record) || typeof record.id !== "string") return { action: "report", reason: "malformed-record" };
  if (holds.includes(record.id)) return { action: "hold", reason: "legal-hold" };
  const cls = limits.retention.classes;
  if (!own(cls, record.class)) return { action: "report", reason: "unknown-class" };
  const c = cls[record.class];
  const created = nowMs(record.created_at);
  if (!Number.isFinite(created) || !Number.isFinite(t) || created > t) return { action: "report", reason: "unknown-age" };
  if (record.cited === true) return { action: "keep", reason: "cited-by-live-release" };
  if (c.days === null) return { action: "keep", reason: "kept-while-referenced" };
  const expires = created + c.days * DAY_MS;
  const expires_at = new Date(expires).toISOString().replace(".000Z", "Z");
  return t >= expires ? { action: "delete", reason: "expired", expires_at } : { action: "keep", reason: "within-retention", expires_at };
}

export function sweepPlan(limits, records, now, holds = []) {
  const plan = { delete: [], keep: [], hold: [], report: [] };
  for (const r of Array.isArray(records) ? records : []) {
    const d = retentionDecision(limits, r, now, holds);
    plan[d.action].push({ id: r?.id ?? null, class: r?.class ?? null, reason: d.reason });
  }
  return plan;
}

// ---------------------------------------------------------------- backpressure

export function backpressure(limits, metrics) {
  const bp = limits.backpressure;
  const depth = metrics?.depth, age = metrics?.oldest_age_s;
  if (!Number.isSafeInteger(depth) || depth < 0 || !Number.isFinite(age) || age < 0) return { decision: "defer", reason: "queue-state-unknown", retry_after_s: bp.retry_after_s.defer };
  if (depth >= bp.depth.reject_at) return { decision: "reject", reason: "queue-depth", retry_after_s: bp.retry_after_s.reject };
  if (age >= bp.oldest_age_s.reject_at) return { decision: "reject", reason: "queue-age", retry_after_s: bp.retry_after_s.reject };
  if (depth >= bp.depth.defer_at) return { decision: "defer", reason: "queue-depth", retry_after_s: bp.retry_after_s.defer };
  if (age >= bp.oldest_age_s.defer_at) return { decision: "defer", reason: "queue-age", retry_after_s: bp.retry_after_s.defer };
  return { decision: "accept", reason: "ok" };
}

// ---------------------------------------------------------------- kill switch

// Exactly one of the three state strings; anything else is stopped.
export function readKillSwitch(limits, raw) {
  return typeof raw === "string" && limits.kill_switch.states.includes(raw) ? raw : limits.kill_switch.fail_closed_to;
}

export function operationAllowed(limits, state, operation) {
  const s = readKillSwitch(limits, state);
  const ops = limits.kill_switch.operations;
  if (!own(ops, operation)) return { allow: false, reason: "unknown-operation", state: s };
  return ops[operation][s] ? { allow: true, reason: "ok", state: s } : { allow: false, reason: `kill-switch-${s}`, state: s };
}

export function transition(limits, from, to, { reason, approver, at } = {}) {
  const t = limits.kill_switch.transitions;
  if (!STATES.includes(from) || !STATES.includes(to)) return { ok: false, reason: "unknown-state" };
  if (from === to) return { ok: false, reason: "no-change" };
  if (!t.allowed.some(([a, b]) => a === from && b === to)) return { ok: false, reason: from === "stopped" && to === "enabled" ? "recover-through-drain" : "transition-not-allowed" };
  if (typeof reason !== "string" || !reason.trim()) return { ok: false, reason: "reason-required" };
  const needs = t.require_approver.some(([a, b]) => a === from && b === to);
  if (needs && (typeof approver !== "string" || !approver.trim())) return { ok: false, reason: "approver-required" };
  return { ok: true, reason: "ok", audit: { class: "audit-log", event: "kill-switch", from, to, reason: reason.trim(), approver: needs ? approver.trim() : approver ?? null, at: at ?? null } };
}

// ---------------------------------------------------------------- budget alerts

// usage and budget: { metric: number }. Returns one alert per metric that
// crossed a threshold, at its highest threshold, and a warning per metric with
// no budget. Never returns an action that spends or raises a limit.
export function budgetAlerts(limits, usage = {}, budget = {}) {
  const ba = limits.budget_alerts;
  const out = [];
  for (const m of ba.metrics) {
    const used = usage?.[m], cap = budget?.[m];
    if (!(Number.isFinite(cap) && cap > 0)) { out.push({ metric: m, level: "warn", reason: "budget-not-set", action: "none" }); continue; }
    if (!(Number.isFinite(used) && used >= 0)) { out.push({ metric: m, level: "warn", reason: "usage-unknown", action: "none" }); continue; }
    const pct = (used / cap) * 100;
    const hit = ba.thresholds_pct.filter((x) => pct >= x);
    if (!hit.length) continue;
    const top = hit[hit.length - 1];
    out.push({ metric: m, level: top >= 100 ? "critical" : top >= 80 ? "high" : "info", threshold_pct: top, used_pct: Math.round(pct * 10) / 10, action: top >= 100 ? ba.at_100_pct : "notify" });
  }
  return out;
}
