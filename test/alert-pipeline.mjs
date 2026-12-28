// Alert persistence (#221, #228): repository contract, CAS ticks, unique event
// and delivery identity, bounded retries, pause on missing data, replay,
// quiet hours across DST, verified zero, coverage loss and recovery.
//
// In-memory store and a fake sender that only counts. Every rule, user,
// wallet and channel is invented; nothing is sent anywhere.
import { MemoryAlertStore, checkRepositoryContract } from "../worker/lib/alert-store.js";
import { runTick, sweep, verifyReplay, pruneObservations, deliveryEvent, normalizeRule, OBSERVATION_RETENTION_DAYS } from "../worker/lib/alert-pipeline.js";
import { STATUS, REASON, deliveryId, DEFAULT_POLICY } from "../worker/lib/alert-delivery.js";
import { eventId, EVENT, STATE, COVERAGE } from "../worker/lib/alert-state.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const Z = (s) => Date.parse(s);
const MIN = 60_000;

class FakeSender {
  constructor() { this.sent = []; this.failNext = 0; }
  async send(m) {
    if (this.failNext > 0) { this.failNext--; throw new Error("fake 503"); }
    this.sent.push(m);
  }
}

const HF_RULE = {
  id: "rul_test_hf", user_id: "usr_test_1", wallet_address: "0x000000000000000000000000000000000000beef",
  kind: "health_factor", is_active: 1,
  params_json: JSON.stringify({ trigger: 1.5, clear: { pct: 10 }, coverage_grace_secs: 600 }),
};
const MAIL = [{ id: "chn_mail", kind: "email", verified: true }];
const T0 = Z("2026-06-01T12:00:00Z");
const obs = (i, status, value) => ({ at: T0 + i * 5 * MIN, status, value });
const tick = (store, i, status, value, extra = {}) =>
  runTick(store, { rule: HF_RULE, observation: obs(i, status, value), now: T0 + i * 5 * MIN, channels: MAIL, sender: extra.sender, ...extra });

/* ---------- repository contract ---------- */
{
  const res = await checkRepositoryContract(() => new MemoryAlertStore());
  for (const r of res) check("contract: " + r.name, r.ok, r.detail);
  check("contract: at least 12 checks ran", res.length >= 12, res.length);
}

/* ---------- normalisation ---------- */
{
  const r = normalizeRule(HF_RULE);
  check("params_json is parsed into params", r.params.trigger === 1.5);
  let threw = false;
  try { normalizeRule({ ...HF_RULE, params_json: "{" }); } catch { threw = true; }
  check("unparseable params_json is refused, not defaulted", threw);
  const ev = deliveryEvent({ ...r, kind: "liquidation_risk" }, { id: "e", rule_id: r.id, at: 1, type: EVENT.BREACHED, kind: "liquidation_risk" });
  check("liquidation_risk breach defaults to critical", ev.severity === "critical");
  const cov = deliveryEvent(r, { id: "e", rule_id: r.id, at: 1, type: EVENT.COVERAGE_LOST, kind: r.kind });
  check("coverage events are info, never paging", cov.severity === "info");
}

/* ---------- breach, single delivery, duplicate tick ---------- */
{
  const store = new MemoryAlertStore();
  const sender = new FakeSender();
  const a = await tick(store, 0, "observed", 2.0, { sender });
  check("first tick commits version 1 with no event", a.committed && a.version === 1 && a.events.length === 0, a);
  const b = await tick(store, 1, "observed", 1.4, { sender });
  const evId = eventId(HF_RULE.id, EVENT.BREACHED, obs(1).at);
  check("breach commits one event with the deterministic id", b.events.length === 1 && b.events[0] === evId, b.events);
  check("breach is delivered once through the fake sender", sender.sent.length === 1 && b.dispatch[0]?.outcome === STATUS.SENT, b.dispatch);
  const row = store.get(deliveryId(evId, "chn_mail"));
  check("delivery row id is dlv_(event, channel) and status sent", row?.status === STATUS.SENT);

  const again = await tick(store, 1, "observed", 1.4, { sender });
  check("same tick again is a duplicate: nothing committed", again.outcome === "duplicate" && !again.committed && store.writes === 2, again);
  check("duplicate tick sends nothing", sender.sent.length === 1);
  const older = await tick(store, 0, "observed", 2.0, { sender });
  check("an older tick is out_of_order and writes nothing", older.outcome === "out_of_order" && store.writes === 2);

  const still = await tick(store, 2, "observed", 1.3, { sender });
  check("still breached: no new event, no send", still.events.length === 0 && sender.sent.length === 1);
}

/* ---------- concurrent ticks: CAS + reload ---------- */
{
  const store = new MemoryAlertStore();
  const sender = new FakeSender();
  await tick(store, 0, "observed", 2.0);
  // Worker A pauses inside commit; worker B runs the same tick to completion.
  let release;
  const gate = new Promise((r) => { release = r; });
  let paused = false;
  store.hooks.beforeCommit = async () => { if (!paused) { paused = true; await gate; } };
  const pA = tick(store, 1, "observed", 1.2, { sender });
  await new Promise((r) => setImmediate(r));
  store.hooks.beforeCommit = null;
  const bRes = await tick(store, 1, "observed", 1.2, { sender });
  release();
  const aRes = await pA;
  check("overlapping workers: exactly one commits the breach",
    [aRes, bRes].filter((r) => r.committed && r.events.length === 1).length === 1, { aRes, bRes });
  check("the loser reloads and sees a duplicate", aRes.outcome === "duplicate" && aRes.attempts === 2, aRes);
  check("overlapping workers: one send in total", sender.sent.length === 1, sender.sent.length);
}

/* ---------- bounded commit retries ---------- */
{
  const store = new MemoryAlertStore();
  await tick(store, 0, "observed", 2.0);
  let n = 0;
  // Every commit loses: another writer bumps the version just before the check.
  store.hooks.beforeCommit = async ({ rule_id }) => { n++; const r = store.rules.get(rule_id); r.version++; };
  const res = await tick(store, 1, "observed", 1.0, { max_commit_attempts: 3 });
  check("CAS retries stop at max_commit_attempts", res.outcome === "conflict_exhausted" && res.attempts === 3 && n === 3, res);
  check("an exhausted tick wrote no event", store.events.size === 0);
}

/* ---------- unique event identity survives a lost memory row ---------- */
{
  const store = new MemoryAlertStore();
  const sender = new FakeSender();
  await tick(store, 0, "observed", 2.0, { sender });
  await tick(store, 1, "observed", 1.0, { sender });
  // Simulate a restored backup: rule memory rolled back to version 1 state.
  const r = store.rules.get(HF_RULE.id);
  store.rules.set(HF_RULE.id, { version: r.version, memory: { ...r.memory, state: STATE.ARMED, last_tick_at: obs(0).at } });
  const res = await tick(store, 1, "observed", 1.0, { sender });
  check("re-run after rollback re-derives the same event id", res.duplicate_event_ids.length === 1 && res.events.length === 0, res);
  check("…and plans no second delivery", sender.sent.length === 1, sender.sent.length);
}

/* ---------- missing data pauses the condition ---------- */
{
  const store = new MemoryAlertStore();
  const sender = new FakeSender();
  await tick(store, 0, "observed", 1.0, { sender });   // breached from first tick
  const sentBefore = sender.sent.length;
  const g1 = await tick(store, 1, "unavailable", null, { sender });
  check("unavailable is a gap: committed, state unchanged", g1.outcome === "gap" && g1.state === STATE.BREACHED && g1.coverage === COVERAGE.GAP, g1);
  const g2 = await tick(store, 2, "stale", 3.0, { sender });
  check("a stale healthy value cannot clear the breach", g2.state === STATE.BREACHED && g2.events.length === 0, g2);
  const lost = await tick(store, 3, "unavailable", null, { sender });
  check("past the grace period coverage is lost and one event recorded",
    lost.coverage === COVERAGE.LOST && lost.events.length === 1 && lost.events[0].includes(EVENT.COVERAGE_LOST), lost);
  const lostMsg = sender.sent.at(-1);
  check("coverage-lost notice goes out as info, not as a breach",
    sender.sent.length === sentBefore + 1 && lostMsg.items[0].payload.type === EVENT.COVERAGE_LOST);
  const g4 = await tick(store, 4, "unavailable", null, { sender });
  check("continued outage adds no further events", g4.events.length === 0 && sender.sent.length === sentBefore + 1);
  const back = await tick(store, 5, "observed", 2.0, { sender });
  check("recovery restores coverage and clears on real data",
    back.coverage === COVERAGE.OK && back.state === STATE.CLEARED && back.events.length === 2, back.events);

  const quiet = new MemoryAlertStore();
  const s2 = new FakeSender();
  await tick(quiet, 0, "observed", 1.0, { sender: s2, prefs: { notify_coverage: false } });
  for (let i = 1; i <= 3; i++) await tick(quiet, i, "unavailable", null, { sender: s2, prefs: { notify_coverage: false } });
  check("notify_coverage:false records the event but sends nothing",
    [...quiet.events.values()].some((e) => e.type === EVENT.COVERAGE_LOST) && s2.sent.length === 1, s2.sent.length);
}

/* ---------- verified zero is data, not a gap ---------- */
{
  const store = new MemoryAlertStore();
  await tick(store, 0, "observed", 1.2);
  const z = await tick(store, 1, "observed_zero", null);
  check("observed_zero (no debt) is evaluated, not a gap", z.outcome === "evaluated" && z.coverage === COVERAGE.OK, z);
  check("verified zero debt clears a health-factor breach", z.state === STATE.CLEARED, z.state);
  const u = await tick(store, 2, "unavailable", null);
  check("unavailable with the same null value is a gap", u.outcome === "gap", u);
}

/* ---------- inactive rule ---------- */
{
  const store = new MemoryAlertStore();
  const res = await runTick(store, { rule: { ...HF_RULE, is_active: 0 }, observation: obs(0, "observed", 1.0), now: T0 });
  check("an inactive rule is not evaluated and nothing is written", res.outcome === "paused" && store.writes === 0, res);
}

/* ---------- send failure, bounded retry through sweep ---------- */
{
  const store = new MemoryAlertStore();
  const sender = new FakeSender();
  await tick(store, 0, "observed", 2.0, { sender });
  sender.failNext = 10;
  const b = await tick(store, 1, "observed", 1.0, { sender });
  check("failed send is retry_scheduled", b.dispatch[0]?.outcome === STATUS.RETRY_SCHEDULED, b.dispatch);
  let now = obs(1).at, outcomes = [];
  for (let k = 0; k < 6; k++) {
    now += 2 * 3600_000;
    const s = await sweep(store, { user_id: HF_RULE.user_id, channels: MAIL, now, sender });
    outcomes.push(...s.retried.map((x) => x.outcome));
  }
  const id = deliveryId(b.events[0], "chn_mail");
  check("retries stop at max_attempts and the row is failed",
    store.get(id).status === STATUS.FAILED && store.get(id).reason === REASON.MAX_ATTEMPTS && store.get(id).attempt === 4, store.get(id));
  check("exactly max_attempts - 1 retries were tried", outcomes.length === 3, outcomes);
  check("nothing reached the sender", sender.sent.length === 0);
}

/* ---------- unknown outcome is never resent ---------- */
{
  const store = new MemoryAlertStore({ hooks: { failFinish: () => true } });
  const sender = new FakeSender();
  await tick(store, 0, "observed", 2.0, { sender });
  const b = await tick(store, 1, "observed", 1.0, { sender });
  check("send ok + bookkeeping failure is reported as sent_unrecorded", b.dispatch[0]?.outcome === "sent_unrecorded", b.dispatch);
  store.hooks.failFinish = null;
  const s = await sweep(store, { user_id: HF_RULE.user_id, channels: MAIL, now: obs(1).at + 11 * MIN, sender });
  const id = deliveryId(b.events[0], "chn_mail");
  check("a stale sending claim becomes failed: outcome_unknown",
    s.reconciled.includes(id) && store.get(id).reason === REASON.OUTCOME_UNKNOWN, store.get(id));
  check("…and is not resent", sender.sent.length === 1);
}

/* ---------- a sweep with little room for storage calls (#757) ---------- */
{
  const store = new MemoryAlertStore();
  const sender = new FakeSender();
  const rules = [0, 1, 2].map((i) => ({ ...HF_RULE, id: `rul_test_room${i}` }));
  const at = (i) => T0 + (i + 1) * MIN;
  sender.failNext = 3;
  const id = [];
  for (const [i, rule] of rules.entries()) {
    await runTick(store, { rule, observation: { at: T0, status: "observed", value: 2 }, now: T0, channels: MAIL, sender });
    const b = await runTick(store, { rule, observation: { at: at(i), status: "observed", value: 1 }, now: at(i), channels: MAIL, sender });
    id.push(deliveryId(b.events[0], "chn_mail"));
  }
  const run = (now, d1_budget) => sweep(store, { user_id: HF_RULE.user_id, channels: MAIL, now, sender, d1_budget });
  const later = T0 + 5 * 3600_000, states = () => id.map((x) => store.get(x).status).join();
  const next = id.map((x) => store.get(x).next_at), first = next.indexOf(Math.min(...next));
  const none = await run(later, 3);
  check("no room for the reads: nothing is written and what waits is unknown, not zero",
    none.waiting === null && sender.sent.length === 0 && states() === Array(3).fill(STATUS.RETRY_SCHEDULED).join(), none);
  const one = await run(later, 8);
  check("room for one retry: the one due first is sent, two wait and keep their state",
    one.retried.length === 1 && store.get(id[first]).status === STATUS.SENT && one.waiting === 2
    && id.filter((x) => store.get(x).status === STATUS.RETRY_SCHEDULED).length === 2, one);
  check("the oldest waiting time is the next one's", one.oldest_waiting_at === [...next].sort((a, b) => a - b)[1], one);
  store.hooks.failFinish = () => true;
  await run(later, 16);                       // both sent, neither recorded
  store.hooks.failFinish = null;
  const lost = await run(later + 11 * MIN, 6);
  check("room for one lost send: one is settled as unknown, the other still waits",
    lost.reconciled.length === 1 && lost.waiting === 1 && lost.oldest_waiting_at === later + DEFAULT_POLICY.sending_lease_ms, lost);
  const rest = await run(later + 12 * MIN, 6);
  check("the next run settles it; three sends in all, none repeated", rest.reconciled.length === 1 && rest.waiting === 0 && sender.sent.length === 3, rest);
  // Retries that fall into quiet hours are held within the same limit.
  const held = new MemoryAlertStore(), mail = new FakeSender();
  mail.failNext = 3;
  for (const [i, rule] of rules.entries()) {
    await runTick(held, { rule, observation: { at: T0, status: "observed", value: 2 }, now: T0, channels: MAIL, sender: mail });
    await runTick(held, { rule, observation: { at: at(i), status: "observed", value: 1 }, now: at(i), channels: MAIL, sender: mail });
  }
  const hhmm = (t) => new Date(t).toISOString().slice(11, 16), prefs = { timezone: "UTC", quiet_start: hhmm(later - 3600_000), quiet_end: hhmm(later + 3600_000) };
  const quiet = await sweep(held, { user_id: HF_RULE.user_id, channels: MAIL, prefs, now: later, sender: mail, d1_budget: 8 });
  check("room for two rows: two retries are held for quiet hours, one waits unchanged, nothing is sent",
    quiet.held.length === 2 && quiet.waiting === 1 && mail.sent.length === 0 && id.filter((x) => held.get(x).status === STATUS.DEFERRED).length === 2, quiet);
  check("a budget that is not a number is refused", await run(later, "60").then(() => false, (e) => e instanceof TypeError));
}

/* ---------- quiet hours across the spring DST change ---------- */
{
  const NY = { timezone: "America/New_York", quiet_start: "22:00", quiet_end: "07:00" };
  const store = new MemoryAlertStore();
  const sender = new FakeSender();
  const at0 = Z("2026-03-08T04:00:00Z");   // 23:00 EST
  const rule = { ...HF_RULE, id: "rul_test_dst" };
  const t = (at, status, value) => runTick(store, { rule, observation: { at, status, value }, now: at, channels: MAIL, prefs: NY, sender });
  await t(at0, "observed", 2.0);
  const b = await t(at0 + 60 * MIN, "observed", 1.0);   // 00:00 EST
  const id = deliveryId(b.events[0], "chn_mail");
  check("breach inside quiet hours is deferred, not sent", store.get(id).status === STATUS.DEFERRED && sender.sent.length === 0, store.get(id));
  check("deferral ends at 07:00 EDT = 11:00Z on the DST day", store.get(id).until === Z("2026-03-08T11:00:00Z"), new Date(store.get(id).until).toISOString());
  const early = await sweep(store, { user_id: rule.user_id, channels: MAIL, prefs: NY, now: Z("2026-03-08T10:59:00Z"), sender });
  check("a sweep before the end sends nothing", sender.sent.length === 0 && early.digest.length === 0);
  await sweep(store, { user_id: rule.user_id, channels: MAIL, prefs: NY, now: Z("2026-03-08T11:00:00Z"), sender });
  check("the sweep at the end sends one digest", sender.sent.length === 1 && sender.sent[0].digest === true, sender.sent);
  await sweep(store, { user_id: rule.user_id, channels: MAIL, prefs: NY, now: Z("2026-03-08T11:05:00Z"), sender });
  check("a later sweep does not send the digest again", sender.sent.length === 1);
}

/* ---------- replay from the stored observation log ---------- */
{
  const store = new MemoryAlertStore();
  const series = [["observed", 2], ["observed", 1.4], ["unavailable", null], ["unavailable", null],
    ["unavailable", null], ["observed", 1.3], ["observed", 1.8], ["observed_zero", null]];
  for (let i = 0; i < series.length; i++) await tick(store, i, ...series[i]);
  const v = await verifyReplay(store, HF_RULE);
  check("replaying the stored log rebuilds the stored memory", v.memory_matches, v);
  check("every replayed event is stored", v.consistent && v.replayed_events >= 3, v);
  const r = store.rules.get(HF_RULE.id);
  store.rules.set(HF_RULE.id, { ...r, memory: { ...r.memory, state: STATE.BREACHED } });
  const bad = await verifyReplay(store, HF_RULE);
  check("tampered memory is detected by replay", !bad.consistent && !bad.memory_matches, bad);
}

/* ---------- 30-day retention keeps replay verifiable ---------- */
{
  const store = new MemoryAlertStore();
  const DAY = 86400_000;
  const rule = { ...HF_RULE, id: "rul_test_ret" };
  const at = (d) => T0 + d * DAY;
  const t = (d, status, value) => runTick(store, { rule, observation: { at: at(d), status, value }, now: at(d), channels: MAIL });
  // Breach on day 1, stays breached, clears on day 40.
  const series = [[0, "observed", 2], [1, "observed", 1.2], [10, "unavailable", null], [20, "observed", 1.3], [35, "observed", 1.4], [40, "observed", 2.0]];
  for (const [d, s, v] of series) await t(d, s, v);
  check("retention is 30 days", OBSERVATION_RETENTION_DAYS === 30);
  const p1 = await pruneObservations(store, rule, { now: at(45) });
  const left = (await store.observations(rule.id)).map((o) => (o.at - T0) / DAY);
  check("pruning at day 45 keeps only observations from day 15 on", p1.compacted && p1.removed === 3 && left.join() === "20,35,40", { p1, left });
  const v = await verifyReplay(store, rule);
  check("replay from the compaction seed still rebuilds the stored memory", v.consistent && v.window_start === at(15), v);
  check("events from pruned days are kept", [...store.events.values()].some((e) => e.type === EVENT.BREACHED && e.at === at(1)));
  const again = await pruneObservations(store, rule, { now: at(45) });
  check("pruning twice at the same time changes nothing", !again.compacted && again.removed === 0);
  await t(70, "observed", 1.1);
  const p2 = await pruneObservations(store, rule, { now: at(71) });
  const v2 = await verifyReplay(store, rule);
  check("a second compaction folds onto the first seed and replay still matches", p2.compacted && v2.consistent, { p2, v2 });
  const r = store.rules.get(rule.id);
  store.rules.set(rule.id, { ...r, memory: { ...r.memory, state: STATE.CLEARED } });
  check("tampering is still detected after compaction", !(await verifyReplay(store, rule)).consistent);
}

/* ---------- no verified channel is recorded, not silent ---------- */
{
  const store = new MemoryAlertStore();
  await tick(store, 0, "observed", 2.0, { channels: [] });
  const b = await tick(store, 1, "observed", 1.0, { channels: [{ id: "chn_x", kind: "email", verified: false }] });
  const row = store.get(deliveryId(b.events[0], null));
  check("no verified channel → suppressed row with a reason", row?.status === STATUS.SUPPRESSED && row.reason === REASON.NO_VERIFIED_CHANNEL, row);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
