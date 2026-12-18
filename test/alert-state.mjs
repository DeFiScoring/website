// Alert rule state machine (#221): hysteresis, dwell, gap-safe memory,
// coverage loss, replay and out-of-order ticks.
//
// Pure module, no worker or D1: every series below is synthetic (5-minute
// ticks from a fixed epoch) and describes no customer wallet.
import {
  STATE, COVERAGE, EVENT, ruleConfig, initialMemory, memoryFromLegacy, step, replay, eventId,
} from "../worker/lib/alert-state.js";
import { evaluateRule } from "../worker/lib/alerts.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
function throws(fn) { try { fn(); return false; } catch (e) { return e instanceof TypeError; } }

const T0 = Date.parse("2026-01-01T00:00:00Z");
const TICK = 5 * 60 * 1000;
// Values → observations; null entries are gaps (status unavailable).
function series(values, { start = 0, gapStatus = "unavailable" } = {}) {
  return values.map((v, i) => v === null
    ? { at: T0 + (start + i) * TICK, status: gapStatus, value: null, reason: "rpc_timeout" }
    : v === "none"
      ? { at: T0 + (start + i) * TICK, status: "observed_zero", value: null }
      : { at: T0 + (start + i) * TICK, status: "observed", value: v });
}
const types = (events) => events.map((e) => e.type);
const count = (events, type) => events.filter((e) => e.type === type).length;

const hf = (params = {}) => ({ id: "r_hf", kind: "health_factor", params: { threshold: 1.5, ...params } });

/* ---------- baseline: the reproduced defect, on the legacy evaluator ---------- */
{
  // Same persistence rule as cron.js:117-136: last_value = snapshot || null.
  let last = null, fires = 0;
  for (const v of [1.49, 1.51, 1.49, 1.51, 1.49, 1.51, 1.49, 1.51]) {
    const r = evaluateRule({ kind: "health_factor", params: { threshold: 1.5 }, last_value: last },
      { health: { healthFactor: v } });
    if (r.fire) fires++;
    last = r.snapshot ? JSON.stringify(r.snapshot) : null;
  }
  check("baseline: legacy evaluateRule fires 4× on oscillating series A", fires === 4, fires);
}

/* ---------- A: hysteresis ---------- */
const A = series([1.49, 1.51, 1.49, 1.51, 1.49, 1.51, 1.49, 1.51]);
{
  const r = replay(hf({ clear: 1.6 }), A);
  check("A: clear level 1.6 → one breach for the oscillating series",
    count(r.events, EVENT.BREACHED) === 1 && count(r.events, EVENT.CLEARED) === 0, types(r.events));
  check("A: the rule is still breached at the end", r.memory.state === STATE.BREACHED, r.memory.state);
}
{
  const r = replay(hf(), A);
  check("A: clear = trigger (pre-#221 default) still flaps: 4 breaches, 4 clears",
    count(r.events, EVENT.BREACHED) === 4 && count(r.events, EVENT.CLEARED) === 4, types(r.events));
}
{
  const r = replay(hf({ clear: { pct: 10 } }), A);
  check("A: clear band { pct: 10 } resolves to 1.65 and fires once",
    ruleConfig(hf({ clear: { pct: 10 } })).clear === 1.65 && count(r.events, EVENT.BREACHED) === 1, r.events);
}
{
  const r = replay(hf({ clear: 1.6, dwell: { trigger_ticks: 2 } }), A);
  check("A: dwell 2 never fires while no two consecutive ticks breach", r.events.length === 0, types(r.events));
  const s = series([1.51, 1.49, 1.49, 1.49]);
  const r2 = replay(hf({ clear: 1.6, dwell: { trigger_ticks: 2 } }), s);
  check("dwell 2: fires on the second consecutive breached tick, not the first",
    r2.events.length === 1 && r2.events[0].at === s[2].at && r2.events[0].dwell_since === s[1].at, r2.events);
}
{
  // Duration dwell: 10 minutes = breach must hold across 3 five-minute ticks.
  const s = series([1.4, 1.4, 1.4]);
  const r = replay(hf({ dwell: { trigger_secs: 600 } }), s);
  check("dwell 600 s: fires once the breach has lasted 10 minutes",
    r.events.length === 1 && r.events[0].at === s[2].at, r.events);
}
{
  // Clear dwell: a single good tick does not clear.
  const r = replay(hf({ clear: 1.6, dwell: { clear_ticks: 2 } }), series([1.4, 1.7, 1.4, 1.7, 1.7]));
  check("clear dwell 2: one good tick does not clear; two do",
    JSON.stringify(types(r.events)) === JSON.stringify([EVENT.BREACHED, EVENT.CLEARED]), types(r.events));
}
{
  // Values sitting exactly on the levels.
  const onTrigger = replay(hf({ clear: 1.6 }), series([1.5, 1.5]));
  check("exactly on trigger (below 1.5): not a breach", onTrigger.events.length === 0, onTrigger.events);
  const onClear = replay(hf({ clear: 1.6 }), series([1.4, 1.6]));
  check("exactly on clear (1.6): clears",
    JSON.stringify(types(onClear.events)) === JSON.stringify([EVENT.BREACHED, EVENT.CLEARED]), onClear.events);
  const inBand = replay(hf({ clear: 1.6 }), series([1.4, 1.59, 1.55, 1.45]));
  check("inside the band: holds breached, no re-fire, no clear",
    inBand.events.length === 1 && inBand.memory.state === STATE.BREACHED, inBand.events);
}
{
  const up = replay({ id: "r_p", kind: "price", params: { threshold: 100, direction: "above", clear: 95 } },
    series([99, 101, 98, 102, 94]));
  check("price above 100 with clear 95: breach, hold through 98, clear at 94",
    JSON.stringify(types(up.events)) === JSON.stringify([EVENT.BREACHED, EVENT.CLEARED]) &&
    up.events[1].value === 94, up.events);
}

/* ---------- B: a gap does not erase memory ---------- */
{
  const s = series([1.4, 1.4, null, 1.4, 1.4]);
  const r = replay(hf(), s);
  check("B: continuing breach across a one-tick gap fires once", count(r.events, EVENT.BREACHED) === 1, types(r.events));
  check("B: the gap tick is reported as a gap", r.outcomes[2] === "gap", r.outcomes);
}
{
  // Persistence step, directly.
  const before = replay(hf(), series([1.4])).memory;
  const { memory: after, events } = step(hf(), before, { at: T0 + TICK, status: "unavailable", value: null });
  check("a no-data tick leaves state, last_observed_value and last_observed_at unchanged",
    after.state === before.state && after.state_since === before.state_since &&
    after.last_observed_value === before.last_observed_value &&
    after.last_observed_at === before.last_observed_at && events.length === 0, { before, after });
  check("a no-data tick records last_status and the gap start",
    after.last_status === "unavailable" && after.gap_since === T0 + TICK && after.coverage === COVERAGE.GAP, after);
}
{
  const r = replay(hf(), series([1.4, null, 1.6], { gapStatus: "stale" }));
  check("stale is a gap for alerting: no clear from a stale tick, clear on fresh data",
    r.outcomes[1] === "gap" && JSON.stringify(types(r.events)) === JSON.stringify([EVENT.BREACHED, EVENT.CLEARED]), r);
}

/* ---------- liquidation_risk: one transition per breach ---------- */
{
  const r = replay({ id: "r_lr", kind: "liquidation_risk", params: {} }, series([1.05, 1.05, 1.05]));
  check("liquidation_risk: continuous breach is one breached transition",
    count(r.events, EVENT.BREACHED) === 1 && r.events[0].trigger === 1.1, r.events);
}

/* ---------- C: delta from the last observed value ---------- */
{
  const r = replay({ id: "r_sc", kind: "score_change", params: { delta: 50 } }, series([700, null, 600]));
  check("C: score 700 → gap → 600 fires once with delta -100 from the last observation",
    r.events.length === 1 && r.events[0].type === EVENT.CHANGED &&
    r.events[0].delta === -100 && r.events[0].previous === 700 && r.events[0].previous_at === T0, r.events);
  const up = replay({ id: "r_sc", kind: "score_change", params: { delta: 50, direction: "up" } }, series([700, 600]));
  check("score_change direction up: a drop does not fire", up.events.length === 0, up.events);
  const boot = replay({ id: "r_sc", kind: "score_change", params: {} }, series([700]));
  check("score_change: the first observation only records", boot.events.length === 0 && boot.memory.last_observed_value === 700, boot);
}

/* ---------- D: coverage loss ---------- */
{
  const s = [...series([null, null, null, null, null, null]), ...series([1.8], { start: 6 })];
  const r = replay(hf(), s);
  check("D: six empty ticks → exactly one coverage_lost after the 15-minute grace",
    count(r.events, EVENT.COVERAGE_LOST) === 1 && r.events[0].at === s[3].at && r.events[0].since === s[0].at, r.events);
  check("D: recovery emits one coverage_restored", count(r.events, EVENT.COVERAGE_RESTORED) === 1 &&
    r.events.at(-1).type === EVENT.COVERAGE_RESTORED && r.memory.coverage === COVERAGE.OK, r.events);
  check("D: no breach or clear is asserted by a coverage event",
    count(r.events, EVENT.BREACHED) === 0 && count(r.events, EVENT.CLEARED) === 0, types(r.events));
}
{
  const r = replay(hf(), series([1.4, null, null, null, null, 1.4]));
  check("coverage loss during a breach keeps the rule breached, and does not re-fire on recovery",
    JSON.stringify(types(r.events)) === JSON.stringify([EVENT.BREACHED, EVENT.COVERAGE_LOST, EVENT.COVERAGE_RESTORED]) &&
    r.events[1].state === STATE.BREACHED, types(r.events));
}
{
  const r = replay(hf({ coverage_grace_secs: 3600 }), series([null, null, null, 1.8]));
  check("a gap shorter than the grace period emits nothing", r.events.length === 0, r.events);
}
{
  const r = replay(hf(), series(["none", "none", "none", "none", "none"]));
  check("observed none (no leveraged position) is an observation, not coverage loss",
    r.events.length === 0 && r.memory.coverage === COVERAGE.OK && r.memory.last_status === "observed_zero" &&
    r.memory.last_observed_value === null && r.memory.last_observed_at === T0 + 4 * TICK, r.memory);
  const cleared = replay(hf(), series([1.4, "none"]));
  check("a position closed while breached (observed none) clears the breach",
    JSON.stringify(types(cleared.events)) === JSON.stringify([EVENT.BREACHED, EVENT.CLEARED]), cleared.events);
}
{
  const r = replay(hf({ coverage_grace_secs: 0 }), [{ at: T0, value: 1.2 }]);
  check("an observation without a status is a gap, never a breach",
    r.outcomes[0] === "gap" && r.events.length === 1 && r.events[0].type === EVENT.COVERAGE_LOST &&
    r.memory.last_reason === "missing_status", r);
}

/* ---------- replay, duplicates and out-of-order ticks ---------- */
{
  const s = series([1.6, 1.4, 1.45, 1.7, 1.3]);
  const once = replay(hf(), s);
  const again = replay(hf(), s, once.memory);
  check("replaying an already-applied log changes nothing and emits nothing",
    again.events.length === 0 && again.outcomes.every((o) => o === "duplicate" || o === "out_of_order") &&
    JSON.stringify(again.memory) === JSON.stringify(once.memory), again.outcomes);
  const split = replay(hf(), s.slice(3), replay(hf(), s.slice(0, 3)).memory);
  check("folding in two batches gives the same memory as one batch",
    JSON.stringify(split.memory) === JSON.stringify(once.memory), { split: split.memory, once: once.memory });
  const ids = once.events.map((e) => e.id);
  check("event ids are deterministic and unique per rule/type/tick",
    new Set(ids).size === ids.length && ids[0] === eventId("r_hf", EVENT.BREACHED, s[1].at), ids);
}
{
  const s = series([1.6, 1.4, 1.7]);
  const r = replay(hf(), [s[0], s[2], s[1]]);
  check("out-of-order: a late tick is rejected and does not resurrect a breach",
    r.outcomes[2] === "out_of_order" && r.events.length === 0 && r.memory.last_observed_value === 1.7, r);
  const late = step(hf(), r.memory, { at: s[1].at, status: "unavailable", value: null });
  check("out-of-order gap tick is also rejected (no coverage change)",
    late.outcome === "out_of_order" && late.events.length === 0 &&
    JSON.stringify(late.memory) === JSON.stringify(r.memory), late);
  const frozen = JSON.stringify(r.memory);
  step(hf(), r.memory, { at: s[2].at + TICK, status: "observed", value: 1.2 });
  check("step never mutates the memory it is given", JSON.stringify(r.memory) === frozen);
  const iso = step(hf(), initialMemory(), { at: "2026-01-01T00:00:00Z", status: "observed", value: 1.4 });
  check("ISO-8601 tick times are accepted", iso.memory.last_tick_at === T0 && iso.events.length === 1, iso);
  check("a tick without a valid time is refused", throws(() => step(hf(), initialMemory(), { status: "observed", value: 1 })));
}

/* ---------- legacy rows (pre-migration, null state) ---------- */
{
  const legacyBreached = memoryFromLegacy({ id: "r_hf", kind: "health_factor", params: { threshold: 1.5 }, last_value: '{"hf":1.4}' });
  const r = replay(hf(), series([1.4, 1.45]), legacyBreached);
  check("legacy row on the wrong side starts breached and does not re-fire",
    legacyBreached.state === STATE.BREACHED && r.events.length === 0, { legacyBreached, events: r.events });
  const legacyNull = memoryFromLegacy({ id: "r_hf", kind: "health_factor", params: { threshold: 1.5 }, last_value: null });
  check("legacy row with null last_value starts armed with no observation",
    legacyNull.state === STATE.ARMED && legacyNull.last_observed_value === null && legacyNull.last_tick_at === null, legacyNull);
  const legacyScore = memoryFromLegacy({ id: "r_sc", kind: "score_change", params: {}, last_value: '{"score":700}' });
  const rs = replay({ id: "r_sc", kind: "score_change", params: {} }, series([640]), legacyScore);
  check("legacy score_change row keeps its last score as the delta base",
    rs.events.length === 1 && rs.events[0].delta === -60, rs.events);
  const garbage = memoryFromLegacy({ id: "r_hf", kind: "health_factor", params: {}, last_value: "{not json" });
  check("unparseable legacy last_value starts armed", garbage.state === STATE.ARMED, garbage);
}

/* ---------- config validation ---------- */
check("clear on the unsafe side of the trigger is refused", throws(() => ruleConfig(hf({ clear: 1.4 }))));
check("a non-finite trigger is refused", throws(() => ruleConfig({ kind: "price", params: {} })));
check("negative dwell is refused", throws(() => ruleConfig(hf({ dwell: { trigger_ticks: -1 } }))));
check("set/event kinds stay on alerts.js", throws(() => ruleConfig({ kind: "approval_change" })) &&
  throws(() => ruleConfig({ kind: "protocol_event" })));
check("legacy `threshold` and new `trigger` are the same level",
  ruleConfig(hf()).trigger === 1.5 && ruleConfig({ kind: "health_factor", params: { trigger: 1.3 } }).trigger === 1.3);
check("the default clear level equals the trigger (pre-#221 behaviour)", ruleConfig(hf()).clear === 1.5);
check("a stored rule's own `threshold` is not shadowed by the kind's default trigger",
  ruleConfig(hf({ threshold: 1.2 })).trigger === 1.2 &&
  ruleConfig({ kind: "liquidation_risk", params: { threshold: 1.05 } }).trigger === 1.05 &&
  ruleConfig({ kind: "liquidation_risk", params: {} }).trigger === 1.1 &&
  ruleConfig({ kind: "health_factor", params: { threshold: 1.2, trigger: 1.3 } }).trigger === 1.3);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
