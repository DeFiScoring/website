/* DeFiScoring – alert rule state machine (#221)
 *
 * Pure, deterministic per-rule state: no D1, KV, fetch or clock reads. The
 * caller passes one observation per tick and the rule's persisted memory; it
 * gets back the next memory and the events (transitions) to record. The same
 * inputs always give the same outputs, so a stored observation log can be
 * replayed to rebuild a rule's state.
 *
 * Contract: docs/data-contracts/alert-state.md.
 *
 * Two independent dimensions:
 *   condition  state:    armed → breached → cleared → breached …
 *   coverage   coverage: ok → gap → lost → ok
 * A gap never changes the condition: a tick without usable data leaves
 * `state`, `last_observed_value` and `last_observed_at` exactly as they were.
 * A coverage event never asserts a breach or a clear.
 *
 * Kinds handled here: health_factor, liquidation_risk and price (threshold
 * kinds with hysteresis and dwell) and score_change (delta kind, measured from
 * the last observed value). approval_change and protocol_event are set/event
 * kinds and stay on worker/lib/alerts.js.
 */

export const ALERT_STATE_VERSION = 1;

export const STATE = Object.freeze({
  ARMED: "armed",
  BREACHED: "breached",
  CLEARED: "cleared",
});

export const COVERAGE = Object.freeze({
  OK: "ok",          // last tick had usable data
  GAP: "gap",        // no usable data, still inside the grace period
  LOST: "lost",      // no usable data for longer than the grace period
});

export const EVENT = Object.freeze({
  BREACHED: "breached",
  CLEARED: "cleared",
  CHANGED: "changed",                 // score_change: delta reached
  COVERAGE_LOST: "coverage_lost",
  COVERAGE_RESTORED: "coverage_restored",
});

// Data-status words from #119 (worker/lib/data-status.js, PR #265), kept as
// plain strings here until that module is on main.
//
// For alerting, `stale` is a gap: a stale value must not raise or clear a
// breach. `demo` never drives a real rule.
export const USABLE_FOR_ALERTS = Object.freeze(["observed", "observed_zero", "partial"]);
export const GAP_STATUSES = Object.freeze([
  "stale", "unavailable", "insufficient", "unpriced", "demo", "conflicting",
]);

// `metric` is the generic threshold kind for #227 subject rules (asset,
// asset watchlist, portfolio): direction and trigger always come from the rule.
export const THRESHOLD_KINDS = Object.freeze(["health_factor", "liquidation_risk", "price", "metric"]);
export const DELTA_KINDS = Object.freeze(["score_change"]);

const DEFAULTS = Object.freeze({
  health_factor:    { trigger: 1.5, direction: "below" },
  liquidation_risk: { trigger: 1.1, direction: "below" },
  price:            { trigger: null, direction: "below" },
  metric:           { trigger: null, direction: null },
  score_change:     { delta: 50, direction: "either" },
});

// 15 minutes: three 5-minute scan ticks of silence before coverage is "lost".
// Provisional until #109 freshness budgets feed it.
export const DEFAULT_COVERAGE_GRACE_SECS = 900;

/* ---------- configuration ---------- */

/**
 * Normalise a rule into the evaluator's config. Accepts the legacy params
 * (`threshold`) and the new ones (`trigger`, `clear`, `dwell`,
 * `coverage_grace_secs`). Throws TypeError on an unusable config.
 *
 * clear: a number (absolute level) or { pct } (band as a percentage of the
 * trigger, on the safe side). Defaults to the trigger level, which is the
 * pre-#221 behaviour.
 * dwell: { trigger_ticks, trigger_secs, clear_ticks, clear_secs }; all default
 * to 0 (act on the first qualifying tick).
 */
export function ruleConfig(rule) {
  const kind = rule?.kind;
  if (!THRESHOLD_KINDS.includes(kind) && !DELTA_KINDS.includes(kind)) {
    throw new TypeError("alert-state does not handle kind " + JSON.stringify(kind));
  }
  const p = { ...DEFAULTS[kind], ...(rule.params || {}) };
  const cfg = {
    normalized: ALERT_STATE_VERSION,
    id: rule.id ?? null,
    kind,
    direction: p.direction,
    coverage_grace_secs: nonNegative(p.coverage_grace_secs ?? DEFAULT_COVERAGE_GRACE_SECS, "coverage_grace_secs"),
  };

  if (DELTA_KINDS.includes(kind)) {
    if (!["up", "down", "either"].includes(cfg.direction)) throw new TypeError("bad direction");
    cfg.delta = positive(p.delta, "delta");
    return cfg;
  }

  if (!["below", "above"].includes(cfg.direction)) throw new TypeError("bad direction");
  // The rule's own level wins over the kind default. Stored rules carry the
  // legacy `threshold` (worker/handlers/alerts.js); a default `trigger` must
  // not shadow it.
  const own = rule.params || {};
  const trigger = own.trigger ?? own.threshold ?? p.trigger;
  if (!Number.isFinite(trigger)) throw new TypeError("trigger must be a finite number");
  cfg.trigger = trigger;

  let clear = p.clear;
  if (clear == null) clear = trigger;
  else if (typeof clear === "object" && clear !== null && "pct" in clear) {
    const pct = nonNegative(clear.pct, "clear.pct");
    const band = Math.abs(trigger) * pct / 100;
    clear = cfg.direction === "below" ? trigger + band : trigger - band;
  }
  if (!Number.isFinite(clear)) throw new TypeError("clear must be a finite number or { pct }");
  if (cfg.direction === "below" ? clear < trigger : clear > trigger) {
    throw new TypeError("clear level must be on the safe side of the trigger");
  }
  cfg.clear = clear;

  const d = p.dwell || {};
  cfg.dwell = {
    trigger_ticks: nonNegative(d.trigger_ticks ?? 0, "dwell.trigger_ticks"),
    trigger_secs:  nonNegative(d.trigger_secs ?? 0, "dwell.trigger_secs"),
    clear_ticks:   nonNegative(d.clear_ticks ?? 0, "dwell.clear_ticks"),
    clear_secs:    nonNegative(d.clear_secs ?? 0, "dwell.clear_secs"),
  };
  return cfg;
}

/* ---------- memory ---------- */

/** Memory for a rule that has never been evaluated. */
export function initialMemory() {
  return {
    v: ALERT_STATE_VERSION,
    state: STATE.ARMED,
    state_since: null,
    last_observed_value: null,
    last_observed_at: null,
    last_status: null,
    last_reason: null,
    last_tick_at: null,
    pending: null,          // { toward, since, ticks } while a dwell is running
    coverage: COVERAGE.OK,
    gap_since: null,
  };
}

/**
 * Seed memory for a rule row that predates #221 (no state columns). The legacy
 * `last_value` snapshot ({ hf } / { price } / { score }) is taken as the last
 * observation, and a value already on the wrong side starts the rule in
 * `breached` without emitting an event, which is what the old edge trigger
 * would have done (no re-fire while still on the wrong side).
 */
export function memoryFromLegacy(rule, legacyAt = null) {
  const cfg = ruleConfig(rule);
  const mem = initialMemory();
  const snap = typeof rule.last_value === "string" ? safeJson(rule.last_value) : rule.last_value;
  const value = snap == null ? null
    : cfg.kind === "price" ? snap.price
    : cfg.kind === "score_change" ? snap.score
    : snap.hf;
  if (!Number.isFinite(value)) return mem;
  mem.last_observed_value = value;
  mem.last_observed_at = legacyAt;
  mem.last_tick_at = legacyAt;
  mem.last_status = "observed";
  if (cfg.trigger != null && isBreach(cfg, value)) {
    mem.state = STATE.BREACHED;
    mem.state_since = legacyAt;
  }
  return mem;
}

/* ---------- one tick ---------- */

/**
 * Advance a rule by one observation. `rule` is a rule row or a ruleConfig().
 *
 * obs: { at, status, value, reason? }
 *   at     — epoch milliseconds or ISO-8601 string (the time the tick ran)
 *   status — #119 data-status word; a missing or unknown status is a gap
 *   value  — number, or null for "observed none" (e.g. no leveraged position)
 *   beyond, missing — lists only: ids of the members not on the clear side, and
 *            of the members without a usable value
 *
 * Returns { memory, events, outcome } where outcome is one of
 *   "evaluated" | "gap" | "duplicate" | "out_of_order".
 * Duplicate and out-of-order ticks return the memory unchanged and no events.
 */
export function step(rule, memory, obs) {
  const cfg = rule?.normalized === ALERT_STATE_VERSION ? rule : ruleConfig(rule);
  const prev = memory ? { ...memory } : initialMemory();
  const at = toMs(obs?.at);
  if (at == null) throw new TypeError("observation needs a valid `at`");

  if (prev.last_tick_at != null) {
    if (at === prev.last_tick_at) return { memory: prev, events: [], outcome: "duplicate" };
    if (at < prev.last_tick_at) return { memory: prev, events: [], outcome: "out_of_order" };
  }

  const mem = { ...prev, last_tick_at: at };
  const events = [];
  const status = obs.status;
  const readable = USABLE_FOR_ALERTS.includes(status) &&
    (obs.value === null || obs.value === undefined || Number.isFinite(obs.value));
  // A list whose member past the limit has lost its data has not recovered,
  // whatever the other members say: that tick is a gap (#811).
  const lostMember = readable && prev.state === STATE.BREACHED && THRESHOLD_KINDS.includes(cfg.kind) &&
    isClear(cfg, obs.value ?? null) && (prev.beyond || []).some((id) => obs.missing?.includes(id));
  const usable = readable && !lostMember;

  if (!usable) {
    // Gap: memory of the last observation and the condition are untouched.
    mem.last_status = lostMember ? "insufficient" : typeof status === "string" ? status : "unknown";
    mem.last_reason = lostMember ? "past_limit_member_missing" : obs.reason ?? (GAP_STATUSES.includes(status) ? status : "missing_status");
    if (mem.gap_since == null) mem.gap_since = at;
    if (mem.coverage !== COVERAGE.LOST) {
      if ((at - mem.gap_since) >= cfg.coverage_grace_secs * 1000) {
        mem.coverage = COVERAGE.LOST;
        events.push(event(cfg, EVENT.COVERAGE_LOST, at, {
          since: mem.gap_since, status: mem.last_status, reason: mem.last_reason,
          state: mem.state,
        }));
      } else {
        mem.coverage = COVERAGE.GAP;
      }
    }
    return { memory: mem, events, outcome: "gap" };
  }

  // Usable observation.
  if (mem.coverage === COVERAGE.LOST) {
    events.push(event(cfg, EVENT.COVERAGE_RESTORED, at, { since: mem.gap_since, status }));
  }
  mem.coverage = COVERAGE.OK;
  mem.gap_since = null;
  mem.last_status = status;
  mem.last_reason = obs.reason ?? null;
  if (Array.isArray(obs.beyond)) {
    mem.beyond = [...new Set([...obs.beyond, ...(prev.beyond || []).filter((id) => obs.missing?.includes(id))])].sort();
  }

  const value = obs.value ?? null;
  if (DELTA_KINDS.includes(cfg.kind)) {
    stepDelta(cfg, mem, value, at, events);
  } else {
    stepThreshold(cfg, mem, value, at, events);
  }
  mem.last_observed_value = value;
  mem.last_observed_at = at;
  if (mem.state_since == null) mem.state_since = at;
  return { memory: mem, events, outcome: "evaluated" };
}

/**
 * Fold a series of observations from a starting memory. Ticks are taken in the
 * order given (not sorted), so an out-of-order tick shows up as such.
 * Returns { memory, events, outcomes }.
 */
export function replay(rule, observations, memory = initialMemory()) {
  const cfg = ruleConfig(rule);
  let mem = memory;
  const events = [];
  const outcomes = [];
  for (const obs of observations) {
    const r = step(cfg, mem, obs);
    mem = r.memory;
    events.push(...r.events);
    outcomes.push(r.outcome);
  }
  return { memory: mem, events, outcomes };
}

/* ---------- kinds ---------- */

// "Observed none" (value null with a usable status — no leveraged position,
// no price because no holding) is a real answer and is never a breach.
function isBreach(cfg, v) {
  if (v == null) return false;
  return cfg.direction === "below" ? v < cfg.trigger : v > cfg.trigger;
}
function isClear(cfg, v) {
  if (v == null) return true;
  return cfg.direction === "below" ? v >= cfg.clear : v <= cfg.clear;
}

function stepThreshold(cfg, mem, v, at, events) {
  const inBreach = mem.state === STATE.BREACHED;
  const toward = inBreach
    ? (isClear(cfg, v) ? STATE.CLEARED : null)
    : (isBreach(cfg, v) ? STATE.BREACHED : null);

  if (toward == null) {            // inside the band or holding the current state
    mem.pending = null;
    return;
  }
  const pending = mem.pending && mem.pending.toward === toward
    ? { ...mem.pending, ticks: mem.pending.ticks + 1 }
    : { toward, since: at, ticks: 1 };

  const needTicks = toward === STATE.BREACHED ? cfg.dwell.trigger_ticks : cfg.dwell.clear_ticks;
  const needSecs  = toward === STATE.BREACHED ? cfg.dwell.trigger_secs  : cfg.dwell.clear_secs;
  if (pending.ticks < needTicks || (at - pending.since) < needSecs * 1000) {
    mem.pending = pending;
    return;
  }

  const from = mem.state;
  mem.state = toward;
  mem.state_since = at;
  mem.pending = null;
  events.push(event(cfg, toward === STATE.BREACHED ? EVENT.BREACHED : EVENT.CLEARED, at, {
    from, to: toward, value: v,
    trigger: cfg.trigger, clear: cfg.clear, direction: cfg.direction,
    dwell_ticks: pending.ticks, dwell_since: pending.since,
  }));
}

function stepDelta(cfg, mem, v, at, events) {
  const base = mem.last_observed_value;
  if (v == null || base == null) return;   // bootstrap / observed none: record only
  const delta = v - base;
  if (Math.abs(delta) < cfg.delta) return;
  if (cfg.direction === "down" && delta >= 0) return;
  if (cfg.direction === "up" && delta <= 0) return;
  events.push(event(cfg, EVENT.CHANGED, at, {
    value: v, previous: base, previous_at: mem.last_observed_at, delta,
  }));
}

/* ---------- helpers ---------- */

// Deterministic event id: the same rule, type and tick always give the same
// id, so a replayed tick can be deduplicated downstream (#228).
export function eventId(ruleId, type, at) {
  return `ast:${ruleId ?? "anon"}:${type}:${at}`;
}

function event(cfg, type, at, detail) {
  return { id: eventId(cfg.id, type, at), rule_id: cfg.id, kind: cfg.kind, type, at, ...detail };
}

function toMs(at) {
  if (typeof at === "number") return Number.isFinite(at) ? at : null;
  if (typeof at === "string") {
    const t = Date.parse(at);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}
function nonNegative(n, name) {
  if (!Number.isFinite(n) || n < 0) throw new TypeError(name + " must be a non-negative number");
  return n;
}
function positive(n, name) {
  if (!Number.isFinite(n) || n <= 0) throw new TypeError(name + " must be a positive number");
  return n;
}
function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }
