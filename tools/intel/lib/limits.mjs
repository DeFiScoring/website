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
const RANK = { enabled: 0, drain: 1, stopped: 2 };
const isPairs = (x) => Array.isArray(x) && x.every((p) => Array.isArray(p) && p.length === 2 && STATES.includes(p[0]) && STATES.includes(p[1]));
const REQUIRED_OPS = ["ingest.submit", "queue.consume", "admission.decide", "release.publish", "release.read", "revocation.publish", "revocation.read"];
const ALWAYS_ON = ["release.read", "revocation.publish", "revocation.read"];

export function validateLimits(c, identities) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!isObj(c)) return { ok: false, errors: ["limits contract is not an object"] };
  if (c.schema !== "intel.limits") err("schema must be intel.limits");
  if (c.version !== LIMITS_CONTRACT_VERSION) err(`version must be ${LIMITS_CONTRACT_VERSION}`);
  if (c.spending?.authorized !== false) err("spending.authorized must be false: this contract never authorizes spending");
  if (c.spending?.budget !== null) err("spending.budget must be null: budgets are owner decisions held outside the repository");
  if (isObj(c.spending) && Object.keys(c.spending).some((k) => !["authorized", "budget", "note"].includes(k))) err("spending may hold only authorized, budget and note");

  const q = c.quotas;
  if (!isObj(q?.per_identity) || !Object.keys(q.per_identity).length) err("quotas.per_identity must list identities");
  for (const [id, x] of Object.entries(q?.per_identity || {})) {
    for (const k of ["window_s", "max_requests", "max_bytes", "max_object_bytes"]) if (!posInt(x?.[k])) err(`quota ${id}.${k} must be a positive integer`);
    if (posInt(x?.max_object_bytes) && posInt(x?.max_bytes) && x.max_object_bytes > x.max_bytes) err(`quota ${id}: max_object_bytes exceeds max_bytes`);
    if (identities && !own(identities.identities, id)) err(`quota names identity ${id}, which identities.v1.json does not define`);
    if (posInt(x?.max_requests) && posInt(q?.global?.max_requests) && posInt(x?.window_s) && posInt(q?.global?.window_s) && x.window_s <= q.global.window_s
      && x.max_requests > q.global.max_requests) err(`quota ${id}: one window allows more requests than the global cap`);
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
    if (x?.days === null && k !== "release") err(`retention ${k}.days may be null (kept while referenced) only for release`);
    if (x?.keep_if !== undefined && !Object.keys(KEEP_REASON).includes(x.keep_if)) err(`retention ${k}.keep_if must be one of ${Object.keys(KEEP_REASON).join(", ")}`);
    if (typeof x?.rule !== "string" || !x.rule) err(`retention ${k} needs a rule`);
  }
  for (const req of ["quarantine", "rejected", "dead-letter", "operational-log", "admitted-artifact", "audit-log", "release"]) if (!own(classes, req)) err(`retention class ${req} is missing`);
  if (own(classes, "admitted-artifact") && classes["admitted-artifact"]?.keep_if !== "cited") err("retention admitted-artifact.keep_if must be cited (a cited artifact is never deleted)");
  if (own(classes, "quarantine") && classes.quarantine?.keep_if !== "admitted") err("retention quarantine.keep_if must be admitted");
  if (classes && posInt(classes["audit-log"]?.days) && posInt(classes["operational-log"]?.days) && classes["audit-log"].days < classes["operational-log"].days) err("audit-log must be kept at least as long as operational-log");

  const bp = c.backpressure;
  for (const m of ["depth", "oldest_age_s"]) {
    if (!posInt(bp?.[m]?.defer_at) || !posInt(bp?.[m]?.reject_at)) err(`backpressure.${m} needs positive defer_at and reject_at`);
    else if (bp[m].defer_at >= bp[m].reject_at) err(`backpressure.${m}: defer_at must be below reject_at`);
  }
  if (!posInt(bp?.retry_after_s?.defer) || !posInt(bp?.retry_after_s?.reject)) err("backpressure.retry_after_s needs defer and reject");
  else if (bp.retry_after_s.reject < bp.retry_after_s.defer) err("backpressure.retry_after_s.reject must be at least defer");

  const ks = c.kill_switch;
  if (JSON.stringify(ks?.states) !== JSON.stringify(STATES)) err(`kill_switch.states must be ${STATES.join(", ")}`);
  if (ks?.fail_closed_to !== "stopped") err("kill_switch.fail_closed_to must be stopped");
  if (!/^INTEL_[A-Z0-9_]+$/.test(ks?.name || "")) err("kill_switch.name must be an INTEL_* name");
  for (const [op, m] of Object.entries(ks?.operations || {})) {
    for (const s of STATES) if (typeof m?.[s] !== "boolean") err(`kill_switch.operations.${op}.${s} must be a boolean`);
    if (m?.stopped && !/^(release\.read|revocation\.(publish|read))$/.test(op)) err(`kill_switch: ${op} must not run when stopped`);
    if (m?.drain && !m?.enabled) err(`kill_switch: ${op} runs in drain but not when enabled`);
    if (m?.stopped && !m?.drain) err(`kill_switch: ${op} runs when stopped but not in drain`);
  }
  for (const op of REQUIRED_OPS) if (!own(ks?.operations, op)) err(`kill_switch.operations.${op} is missing`);
  for (const op of ALWAYS_ON) for (const s of STATES) if (ks?.operations?.[op]?.[s] !== true) err(`kill_switch: ${op} must work in every state (${s})`);
  if (ks?.operations?.["release.publish"]?.drain !== false) err("kill_switch: release.publish must stop in drain");
  if (ks?.operations?.["ingest.submit"]?.drain !== false) err("kill_switch: ingest.submit must stop in drain");
  for (const op of ["revocation.publish", "revocation.read"]) if (ks?.operations?.[op]?.stopped !== true) err(`kill_switch: ${op} must keep working when stopped, so a revocation can still reach clients`);
  const tr = ks?.transitions;
  if (!isPairs(tr?.allowed)) err("kill_switch.transitions.allowed must be a list of [from, to] state pairs");
  if (!isPairs(tr?.require_approver)) err("kill_switch.transitions.require_approver must be a list of [from, to] state pairs");
  if (isPairs(tr?.allowed) && isPairs(tr?.require_approver)) {
    const has = (list, a, b) => list.some(([x, y]) => x === a && y === b);
    if (has(tr.allowed, "stopped", "enabled")) err("kill_switch: stopped must not go straight to enabled");
    for (const s of ["enabled", "drain"]) if (!has(tr.allowed, s, "stopped")) err(`kill_switch: ${s} must be able to stop`);
    for (const [a, b] of [["stopped", "drain"], ["drain", "enabled"]]) if (!has(tr.allowed, a, b)) err(`kill_switch: recovery needs ${a} -> ${b}`);
    for (const [a, b] of tr.allowed) {
      if (a === b) err(`kill_switch: ${a} -> ${b} is not a transition`);
      if (RANK[b] < RANK[a] && !has(tr.require_approver, a, b)) err(`kill_switch: ${a} -> ${b} reopens and must name an approver`);
    }
    for (const [a, b] of tr.require_approver) if (!has(tr.allowed, a, b)) err(`kill_switch: require_approver lists ${a} -> ${b}, which is not allowed`);
  }

  const ba = c.budget_alerts;
  const t = ba?.thresholds_pct;
  if (!Array.isArray(t) || !t.length || !t.every((x, i) => posInt(x) && x <= 100 && (i === 0 || x > t[i - 1])) || t[t.length - 1] !== 100) err("budget_alerts.thresholds_pct must rise strictly and end at 100");
  if (!Array.isArray(ba?.metrics) || !ba.metrics.length || !ba.metrics.every((m) => typeof m === "string" && /^[a-z][a-z0-9_]*$/.test(m)) || new Set(ba.metrics).size !== ba.metrics.length)
    err("budget_alerts.metrics must be distinct snake_case names");
  if (ba?.at_100_pct !== "recommend-stop") err("budget_alerts.at_100_pct must be recommend-stop (an alert never spends)");
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------- quotas

// A counter store: add(key, deltas) atomically adds and returns the new
// totals { requests, bytes }; sub(key, deltas) takes them back. A Durable
// Object or D1 row implements it in INT-002 (with expiry of past windows);
// this one is for tests and local emulation, and its keys never expire.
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

// A real UTC instant only: Date.parse rolls 2026-02-30 forward and accepts
// T24:00:00, so the parsed value must print back as the same second.
const nowMs = (now) => {
  if (typeof now !== "string" || !ISO.test(now)) return NaN;
  const t = Date.parse(now);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 19) === now.slice(0, 19) ? t : NaN;
};
// A counter-store reply is trusted only when both totals are safe
// non-negative integers; anything else is a store failure (fail closed).
const isCount = (x) => isObj(x) && Number.isSafeInteger(x.requests) && x.requests >= 0 && Number.isSafeInteger(x.bytes) && x.bytes >= 0;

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
  // Keys this call has counted and not yet taken back. On a store failure each
  // is taken back best-effort; if that fails too, the count stays (the store
  // over-refuses, it never over-admits).
  const counted = [];
  const undo = async () => { for (const k of counted.splice(0).reverse()) { try { await store.sub(k, d); } catch { /* left counted: fails safe */ } } };
  let a, b;
  try {
    a = await store.add(ki, d);
    counted.push(ki);
    if (!isCount(a)) throw new Error("malformed store reply");
    if (a.requests > q.max_requests || a.bytes > q.max_bytes) {
      await undo();
      return { allow: false, reason: a.requests > q.max_requests ? "quota-requests" : "quota-bytes", retry_after_s: retryI };
    }
    b = await store.add(kg, d);
    counted.push(kg);
    if (!isCount(b)) throw new Error("malformed store reply");
    if (b.requests > g.max_requests || b.bytes > g.max_bytes) {
      await undo();
      return { allow: false, reason: b.requests > g.max_requests ? "global-requests" : "global-bytes", retry_after_s: retryG };
    }
  } catch {
    await undo();
    return { allow: false, reason: "store-unavailable", retry_after_s: limits.backpressure.retry_after_s.defer };
  }
  return { allow: true, reason: "ok", remaining: { requests: q.max_requests - a.requests, bytes: q.max_bytes - a.bytes } };
}

// ---------------------------------------------------------------- retention

// record: { id, class, created_at, admitted?, cited? }. A class with keep_if
// (quarantine: admitted, admitted-artifact: cited) is kept while that field is
// true, and is reported, never deleted, when the field is not a boolean: an
// unknown citation is not "not cited".
export function retentionDecision(limits, record, now, holds = []) {
  const t = nowMs(now);
  if (!isObj(record) || typeof record.id !== "string") return { action: "report", reason: "malformed-record" };
  if (!Array.isArray(holds) || !holds.every((h) => typeof h === "string")) return { action: "report", reason: "malformed-holds" };
  if (holds.includes(record.id)) return { action: "hold", reason: "legal-hold" };
  const cls = limits.retention.classes;
  if (!own(cls, record.class)) return { action: "report", reason: "unknown-class" };
  const c = cls[record.class];
  const created = nowMs(record.created_at);
  if (!Number.isFinite(created) || !Number.isFinite(t) || created > t) return { action: "report", reason: "unknown-age" };
  if (c.keep_if) {
    const v = record[c.keep_if];
    if (typeof v !== "boolean") return { action: "report", reason: `unknown-${c.keep_if}` };
    if (v) return { action: "keep", reason: KEEP_REASON[c.keep_if] };
  }
  if (c.days === null) return { action: "keep", reason: "kept-while-referenced" };
  const expires = created + c.days * DAY_MS;
  const expires_at = new Date(expires).toISOString().replace(".000Z", "Z");
  return t >= expires ? { action: "delete", reason: "expired", expires_at } : { action: "keep", reason: "within-retention", expires_at };
}

const KEEP_REASON = { cited: "cited-by-live-release", admitted: "admitted" };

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
  // depth is a count: any integer, so 1e20 is read (and rejected), but 1.5 is malformed.
  if (!Number.isInteger(depth) || depth < 0 || !Number.isFinite(age) || age < 0) return { decision: "defer", reason: "queue-state-unknown", retry_after_s: bp.retry_after_s.defer };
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
  const t = limits?.kill_switch?.transitions;
  if (!isPairs(t?.allowed) || !isPairs(t?.require_approver)) return { ok: false, reason: "contract-invalid" };
  if (!STATES.includes(from) || !STATES.includes(to)) return { ok: false, reason: "unknown-state" };
  if (from === to) return { ok: false, reason: "no-change" };
  if (!t.allowed.some(([a, b]) => a === from && b === to)) return { ok: false, reason: from === "stopped" && to === "enabled" ? "recover-through-drain" : "transition-not-allowed" };
  if (typeof reason !== "string" || !reason.trim()) return { ok: false, reason: "reason-required" };
  const needs = t.require_approver.some(([a, b]) => a === from && b === to);
  if (needs && (typeof approver !== "string" || !approver.trim())) return { ok: false, reason: "approver-required" };
  if (at !== undefined && !Number.isFinite(nowMs(at))) return { ok: false, reason: "malformed-time" };
  const who = typeof approver === "string" && approver.trim() ? approver.trim() : null;
  return { ok: true, reason: "ok", audit: { class: "audit-log", event: "kill-switch", from, to, reason: reason.trim(), approver: who, at: at ?? null } };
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
    // critical at 100%, high at the threshold just below it, info below that.
    const level = top >= 100 ? "critical" : top === ba.thresholds_pct[ba.thresholds_pct.length - 2] ? "high" : "info";
    out.push({ metric: m, level, threshold_pct: top, used_pct: Math.floor(pct * 10) / 10, action: top >= 100 ? ba.at_100_pct : "notify" });
  }
  return out;
}
