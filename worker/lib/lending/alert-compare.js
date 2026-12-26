// Shared repricing versus periodic alerts on one fixture (C8 #792, pilot #712).
//
// Two rules see the same positions, the same oracle updates and the same
// transport delay:
//
//   shared     a dependency index maps each oracle to the positions that use
//              it; every delivered update re-evaluates only those positions
//   periodic   every 300 s, every position is evaluated at the latest price
//              that has arrived
//
// Both evaluate the actual health factor (HF < 1: liquidation-eligible) and a
// stressed rule (HF < 1.10: warn). HF = Σ collateral × price × lt / Σ debt ×
// price, in BigInt; no float decides a crossing.
//
// The truth for scoring is the undelayed oracle sequence: the first update at
// which a position's HF is below 1. A miss is "unavoidable" when the update
// that made it eligible was also the first to take it below 1.10, so no rule
// could have warned first. Denominators (positions, wallets, debt, horizon)
// are frozen and digested before either rule runs; the comparison refuses two
// runs that do not carry the same denominator digest.
//
// Each alert records observation, evaluation, enqueue, receipt and
// acknowledgment times separately. A feed older than its heartbeat opens an
// interruption and never clears an open risk event. A duplicate message is
// dropped by (oracle, round); a retracted round withdraws what it opened.
// Nothing here claims that a monitoring cadence prevents liquidation.
import { digest } from "./fixed.js";

export const PERIOD_S = 300;
export const WARN_PERMILLE = 1100n;            // 1.10
export const DELAYS_S = Object.freeze([12, 60, 300]);
export const CASE_CLASSES = Object.freeze(["synthetic", "reconciled_historical", "unavailable"]);
export const PIPELINE = Object.freeze({ enqueue_s: 1, receipt_s: 2, ack_s: 1 });
const MONTH_S = 30 * 24 * 3600;

/** oracle → [position ids], built once and shared by every update. */
export function dependencyIndex(positions) {
  const idx = {};
  for (const p of positions) for (const o of oraclesOf(p)) (idx[o] ??= []).push(p.id);
  for (const k of Object.keys(idx)) idx[k].sort();
  return idx;
}
const oraclesOf = (p) => [...new Set([...p.collateral.map((c) => c.oracle), ...p.debt.map((d) => d.oracle)])];

/** HF × 1000 as a BigInt, or null when a price is missing. */
export function hfPermille(p, prices) {
  let w = 0n, d = 0n;
  for (const c of p.collateral) { const px = prices[c.oracle]; if (px == null) return null; w += BigInt(c.amount) * px * BigInt(c.lt_bps); }
  for (const x of p.debt) { const px = prices[x.oracle]; if (px == null) return null; d += BigInt(x.amount) * px * 10_000n; }
  if (d === 0n) return null;
  return (w * 1000n) / d;
}
const classify = (hf) => (hf == null ? "unknown" : hf < 1000n ? "eligible" : hf < WARN_PERMILLE ? "warn" : "ok");

/** The frozen denominators for a scenario. */
export function denominators(scenario) {
  const debt = scenario.positions.reduce((a, p) => a + p.debt.reduce((x, d) => x + BigInt(d.amount) * BigInt(scenario.initial_prices[d.oracle]), 0n), 0n);
  const body = {
    scenario: scenario.id, class: scenario.class, positions: scenario.positions.map((p) => p.id).sort(),
    wallets: [...new Set(scenario.positions.map((p) => p.wallet))].sort(), initial_debt_value: debt.toString(), horizon_s: scenario.horizon_s,
    updates: digest(scenario.updates),
  };
  return Object.freeze({ ...body, digest: digest(body) });
}

/** Undelayed truth: first eligible update per position, and whether it was avoidable. */
export function truth(scenario) {
  const prices = Object.fromEntries(Object.entries(scenario.initial_prices).map(([k, v]) => [k, BigInt(v)]));
  const state = Object.fromEntries(scenario.positions.map((p) => [p.id, classify(hfPermille(p, prices))]));
  const out = {};
  for (const u of canonicalUpdates(scenario)) {
    prices[u.oracle] = BigInt(u.price);
    for (const p of scenario.positions) {
      if (out[p.id]) continue;
      const c = classify(hfPermille(p, prices));
      if (c === "eligible") out[p.id] = { eligible_at: u.t, round: `${u.oracle}#${u.round}`, unavoidable: state[p.id] === "ok" };
      state[p.id] = c;
    }
  }
  return out;
}
const canonicalUpdates = (s) => s.updates.filter((u) => !(s.retracted ?? []).includes(`${u.oracle}#${u.round}`)).sort((a, b) => a.t - b.t);

/**
 * Run one rule over a scenario.
 * opts: { rule: "shared"|"periodic", delay_s, drop: ["oracle#round"], duplicate: [...] }
 */
export function run(scenario, { rule, delay_s, drop = [], duplicate = [] }) {
  if (!["shared", "periodic"].includes(rule)) throw new TypeError("rule");
  const den = denominators(scenario);
  const idx = dependencyIndex(scenario.positions);
  const byId = Object.fromEntries(scenario.positions.map((p) => [p.id, p]));
  const heartbeat = scenario.heartbeat_s;
  const prices = Object.fromEntries(Object.entries(scenario.initial_prices).map(([k, v]) => [k, BigInt(v)]));
  const seenAt = Object.fromEntries(Object.keys(prices).map((k) => [k, 0]));
  const fromRound = {};
  const retracted = new Set(scenario.retracted ?? []);

  // Delivered messages: delayed, minus drops, plus duplicates; retractions arrive later.
  const msgs = [];
  for (const u of scenario.updates) {
    const key = `${u.oracle}#${u.round}`;
    if (drop.includes(key)) continue;
    msgs.push({ ...u, key, arrive: u.t + delay_s });
    if (duplicate.includes(key)) msgs.push({ ...u, key, arrive: u.t + delay_s + 1, duplicate: true });
    if (retracted.has(key)) msgs.push({ kind: "retraction", key, oracle: u.oracle, arrive: u.t + delay_s + (scenario.retraction_after_s ?? 30) });
  }
  msgs.sort((a, b) => a.arrive - b.arrive || (a.kind === "retraction") - (b.kind === "retraction"));

  const open = {};            // position → open risk event
  const incidents = [], interruptions = [], alerts = [];
  const seenRounds = new Set();
  let evaluations = 0, calls = 0, jobs = 0, duplicatesDropped = 0;
  // Every delivered round per oracle, so a retraction removes that round and
  // leaves a later one in force.
  const rounds = Object.fromEntries(Object.entries(prices).map(([k, v]) => [k, [{ key: null, price: v }]]));

  const evaluate = (pid, at, cause) => {
    evaluations += 1;
    const p = byId[pid];
    const stale = oraclesOf(p).filter((o) => at - seenAt[o] > heartbeat);
    if (stale.length) {
      if (!interruptions.some((i) => i.position === pid && i.closed_at == null)) interruptions.push({ position: pid, oracles: stale, opened_at: at, closed_at: null });
      return;                                    // a stale feed never clears an open event
    }
    for (const i of interruptions) if (i.position === pid && i.closed_at == null) i.closed_at = at;
    const c = classify(hfPermille(p, prices));
    const cur = open[pid];
    if ((c === "warn" || c === "eligible") && !cur) {
      const obs = Math.max(...oraclesOf(p).map((o) => seenAt[o]));
      const ev = {
        position: pid, wallet: p.wallet, level: c, cause,
        observation_at: obs, evaluation_at: at, enqueue_at: at + PIPELINE.enqueue_s,
        receipt_at: at + PIPELINE.enqueue_s + PIPELINE.receipt_s, ack_at: at + PIPELINE.enqueue_s + PIPELINE.receipt_s + PIPELINE.ack_s,
        status: "open",
      };
      open[pid] = ev; incidents.push(ev); alerts.push(ev); jobs += 1;
    } else if (cur && c === "eligible" && cur.level === "warn") {
      cur.escalated_at = at; cur.level = "eligible";
    } else if (cur && c === "ok") {
      cur.status = "cleared"; cur.cleared_at = at; delete open[pid];
    }
  };

  const ticks = [];
  if (rule === "periodic") for (let t = PERIOD_S; t <= scenario.horizon_s; t += PERIOD_S) ticks.push(t);
  let ti = 0;
  const runTicksUntil = (limit) => {
    while (ti < ticks.length && ticks[ti] <= limit) {
      const t = ticks[ti++];
      calls += Object.keys(prices).length;       // one read per oracle per tick
      for (const p of scenario.positions) evaluate(p.id, t, "periodic");
    }
  };

  for (const m of msgs) {
    if (rule === "periodic") runTicksUntil(m.arrive - 1);
    if (m.kind === "retraction") {
      if (!rounds[m.oracle].some((r) => r.key === m.key)) continue;
      rounds[m.oracle] = rounds[m.oracle].filter((r) => r.key !== m.key);
      prices[m.oracle] = rounds[m.oracle].at(-1).price;
      for (const ev of incidents) if (ev.status === "open" && fromRound[ev.position] === m.key) { ev.status = "retracted"; ev.retracted_at = m.arrive; delete open[ev.position]; }
      if (rule === "shared") { calls += 1; for (const pid of idx[m.oracle] ?? []) evaluate(pid, m.arrive, `retraction:${m.key}`); }
      continue;
    }
    if (seenRounds.has(m.key)) { duplicatesDropped += 1; continue; }
    seenRounds.add(m.key);
    prices[m.oracle] = BigInt(m.price);
    rounds[m.oracle].push({ key: m.key, price: prices[m.oracle] });
    seenAt[m.oracle] = m.t;
    if (rule === "shared") {
      calls += 1;
      for (const pid of idx[m.oracle] ?? []) {
        const before = incidents.length;
        evaluate(pid, m.arrive, `update:${m.key}`);
        if (incidents.length > before) fromRound[pid] = m.key;
      }
    }
  }
  if (rule === "periodic") runTicksUntil(scenario.horizon_s);
  for (const pid of Object.keys(byId)) evaluate(pid, scenario.horizon_s, "final");

  const final = Object.fromEntries(scenario.positions.map((p) => [p.id, classify(hfPermille(p, prices))]));
  return { rule, delay_s, denominators: den, incidents, interruptions, alerts, final, cost: { calls, evaluations, jobs, duplicates_dropped: duplicatesDropped } };
}

/** Score one run against the undelayed truth. */
export function score(scenario, result) {
  const t = truth(scenario);
  const den = result.denominators;
  const positions = scenario.positions;
  const debtOf = (p) => p.debt.reduce((x, d) => x + BigInt(d.amount) * BigInt(scenario.initial_prices[d.oracle]), 0n);
  // The warning for an eligibility is the one still standing when it came. An
  // incident that had already cleared told the wallet the risk was over.
  const firstWarning = (pid, at) => result.incidents.filter((i) => i.position === pid && i.status !== "retracted" && !(i.cleared_at < at)).sort((a, b) => a.receipt_at - b.receipt_at)[0];
  const leads = [], missed = [], unavoidable = [];
  let missedDebt = 0n;
  for (const p of positions) {
    const tr = t[p.id];
    if (!tr) continue;
    const w = firstWarning(p.id, tr.eligible_at);
    const lead = w ? tr.eligible_at - w.receipt_at : null;
    if (tr.unavoidable) { unavoidable.push(p.id); continue; }
    if (lead == null || lead <= 0) { missed.push(p.id); missedDebt += debtOf(p); continue; }
    leads.push(lead);
  }
  leads.sort((a, b) => a - b);
  const eligible = Object.keys(t).length;
  const avoidable = eligible - unavoidable.length;
  const falseAlerts = result.incidents.filter((i) => i.status !== "retracted" && !t[i.position]).length;
  const evaluable = positions.filter((p) => !result.interruptions.some((i) => i.position === p.id && i.closed_at == null)).length;
  const walletMonths = (den.wallets.length * scenario.horizon_s) / MONTH_S;
  return {
    rule: result.rule, delay_s: result.delay_s, denominators_digest: den.digest, case_class: scenario.class,
    usable_coverage: { evaluable, of: positions.length },
    eligible, avoidable, unavoidable_misses: unavoidable, missed, missed_stressed_debt: missedDebt.toString(),
    false_alerts: falseAlerts, false_alerts_per_wallet_month: walletMonths ? +(falseAlerts / walletMonths).toFixed(3) : null,
    lead_time_s: { n: leads.length, min: leads[0] ?? null, p50: leads.length ? leads[Math.floor((leads.length - 1) / 2)] : null, max: leads.at(-1) ?? null, all: leads },
    share_warned_5min_ahead: { n: leads.filter((l) => l >= 300).length, of: avoidable },
    cost: result.cost,
    cost_per_affected_position: perAffected(result),
  };
}
function perAffected(result) {
  const affected = new Set(result.incidents.map((i) => i.position)).size;
  if (!affected) return null;
  return { affected, calls: +(result.cost.calls / affected).toFixed(2), evaluations: +(result.cost.evaluations / affected).toFixed(2), jobs: +(result.cost.jobs / affected).toFixed(2) };
}

/** Compare two scored runs; refuses when the frozen denominators differ. */
export function compare(a, b) {
  if (a.denominators_digest !== b.denominators_digest) throw new Error("denominators_differ");
  if (a.delay_s !== b.delay_s) throw new Error("scope_differs");
  return {
    delay_s: a.delay_s, denominators_digest: a.denominators_digest, case_class: a.case_class,
    [a.rule]: pick(a), [b.rule]: pick(b),
    statement: "Lead time measured on a fixture. A monitoring cadence does not prevent liquidation.",
  };
}
const pick = (s) => ({ lead_p50_s: s.lead_time_s.p50, warned_5min: s.share_warned_5min_ahead, missed: s.missed.length, unavoidable: s.unavoidable_misses.length, false_alerts: s.false_alerts, cost: s.cost });
