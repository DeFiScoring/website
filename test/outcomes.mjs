/* Outcome definitions, labelling and warning metrics (#249). Synthetic,
 * labelled series only; the thresholds used here are fixture parameters, not
 * proposed values. Standalone: `node test/outcomes.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OUTCOME_DEFINITIONS, pendingThresholds, labelPegLoss, labelDrawdown, labelRedemptionSuspension,
  labelLiquidityShock, warningMetrics, calibrationCell, labellerAgreement, dedupeWarnings, definitionsHash, OUTCOMES_VERSION,
} from "../scripts/validation/outcomes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 500)));
}
const H = 3600, D = 86400;
const t = (h) => new Date(Date.UTC(2026, 0, 1) + h * H * 1000).toISOString();
const hourly = (prices, from = 0) => prices.map((price, i) => ({ t: t(from + i), price }));

// ── definitions ─────────────────────────────────────────────────────────────
check("four outcomes are defined", Object.keys(OUTCOME_DEFINITIONS).join() === "peg_loss,severe_drawdown,redemption_suspension,liquidity_shock");
for (const [k, d] of Object.entries(OUTCOME_DEFINITIONS)) {
  check(`${k}: has source, threshold, horizon, classes and exclusions`,
    d.source && d.threshold && /^P\d+D$/.test(d.horizon) && d.classes.length && Array.isArray(d.exclusions) && d.exclusions.length);
}
const pending = pendingThresholds();
check("every unreviewed price/depth threshold is pending (null)",
  pending.peg_loss?.length === 2 && pending.severe_drawdown?.length === 2 && pending.liquidity_shock?.length === 3, pending);
check("redemption suspension is evidence-based, not price-derived", /never derived from price/.test(OUTCOME_DEFINITIONS.redemption_suspension.source));
const doc = fs.readFileSync(path.join(root, "docs/models/outcomes.md"), "utf8");
check("the spec doc names every outcome and marks thresholds pending baseline",
  Object.keys(OUTCOME_DEFINITIONS).every((k) => doc.includes("`" + k + "`")) && /pending baseline measurement/i.test(doc));
check("the spec doc makes no forecast or accuracy claim", !/\b(will predict|predicts|guarantee|accurate to|forecasts? (?:that|the))\b/i.test(doc));

// ── labelling fixtures ──────────────────────────────────────────────────────
const peg = { deviation: 0.01, min_duration_seconds: 6 * H };
const brief = hourly([1, 1, 0.985, 0.986, 0.99, 1, 1]); // 0.985 at h2, recovers by h4 → 2h breach
check("peg: a brief deviation shorter than the duration is not an event", labelPegLoss(brief, peg).length === 0, labelPegLoss(brief, peg));
const sustained = hourly([1, 0.98, 0.97, 0.97, 0.975, 0.98, 0.98, 0.985, 0.995, 1]); // breach h1..h8 → 7h
const ev = labelPegLoss(sustained, peg);
check("peg: a sustained deviation is one event with its start and end", ev.length === 1 && ev[0].start === t(1) && ev[0].end === t(8), ev);
check("peg: an upward deviation counts the same as a downward one", labelPegLoss(hourly([1, 1.03, 1.03, 1.03, 1.03, 1.03, 1.03, 1.03, 1]), peg).length === 1);
check("peg: a gap in the series ends the breach", labelPegLoss([{ t: t(0), price: 0.97 }, { t: t(3), price: 0.97 }, { t: t(20), price: 0.97 }, { t: t(22), price: 1 }],
  { ...peg, max_gap_seconds: 4 * H }).length === 0);

const dd = { decline: 0.3, window_seconds: 7 * D };
const recovering = hourly([100, 95, 80, 65, 68, 90, 100]); // 35% at h3, recovers
const de = labelDrawdown(recovering, dd);
check("drawdown: a decline beyond the threshold that recovers within the window is still one event", de.length === 1 && de[0].start === t(3) && de[0].max_decline === 0.35, de);
check("drawdown: a 20% dip is not an event", labelDrawdown(hourly([100, 90, 80, 95]), dd).length === 0);
check("drawdown: a slow decline outside the window is not an event",
  labelDrawdown([{ t: t(0), price: 100 }, { t: t(10 * 24), price: 80 }, { t: t(20 * 24), price: 65 }], dd).length === 0);

// ── exact thresholds, unset thresholds, order ───────────────────────────────
const code = (f) => { try { f(); return null; } catch (e) { return e.code || e.message; } };
{
  const wrong = [];
  for (let k = 1; k <= 200; k++) for (const sign of [-1, 1]) {
    const price = Number((1 + (sign * k) / 1000).toFixed(3)), beyond = Number((1 + (sign * (k + 0.001)) / 1000).toFixed(6));
    const n = (p) => labelPegLoss([{ t: t(0), price: p }, { t: t(1), price: p }], { deviation: k / 1000, min_duration_seconds: 1 }).length;
    if (n(price) !== 0 || n(beyond) !== 1) wrong.push([price, k / 1000]);
  }
  check("peg: 400 prices exactly at the deviation are not above it, and one step further is", wrong.length === 0, [wrong.length, wrong.slice(0, 4)]);
  const missed = [];
  for (let k = 1; k < 100; k++) for (const top of [0.1, 0.3, 0.7, 1, 1.1, 3, 7, 100]) {
    const low = Number(((top * (100 - k)) / 100).toPrecision(12)), above = low * 1.000001, limit = k / 100;
    const n = (v) => [labelDrawdown([{ t: t(0), price: top }, { t: t(1), price: v }], { decline: limit, window_seconds: D }).length, labelLiquidityShock([{ t: t(0), depth: top }, { t: t(1), depth: v }], { drop: limit, window_seconds: D }).length].join();
    if (n(low) !== "1,1" || n(above) !== "0,0") missed.push([top, low, limit]);
  }
  check("drawdown and depth: 792 falls exactly at the threshold count, and one just short does not", missed.length === 0, [missed.length, missed.slice(0, 4)]);
  const flat = [0, 1, 2].map((h) => ({ t: t(h), price: 1.0001, depth: 100 }));
  check("a threshold still pending in the definitions is refused, never read as zero",
    [labelPegLoss, labelDrawdown, labelLiquidityShock].every((f, i) => code(() => f(flat, OUTCOME_DEFINITIONS[["peg_loss", "severe_drawdown", "liquidity_shock"][i]].threshold)) === "threshold_not_set"));
  check("a reference of zero, or one that is not a number, is refused", [0, NaN, null].every((reference) => code(() => labelPegLoss(flat, { ...peg, reference })) === "threshold_not_set"));
  const mixed = [...sustained].reverse();
  check("the order of the samples does not change the events", JSON.stringify([labelPegLoss(mixed, peg), labelDrawdown([...recovering].reverse(), dd)]) === JSON.stringify([ev, de]));
  check("two different readings for one time are refused; the same reading twice counts once",
    code(() => labelDrawdown([...recovering, { t: t(3), price: 99 }], dd)) === "conflicting_readings" && JSON.stringify(labelDrawdown([...recovering, recovering[3]], dd)) === JSON.stringify(de));
  check("a sample with an unreadable time is refused", code(() => labelPegLoss([{ t: "soon", price: 1 }], peg)) === "unreadable_time");
  check("a negative price is not a reading", labelDrawdown([{ t: t(0), price: 100 }, { t: t(1), price: -1 }], dd).length === 0);
}

const rs = labelRedemptionSuspension([
  { kind: "redemption_suspension", start: t(30), end: t(80), source: "issuer notice (fixture)", review_status: "confirmed" },
  { kind: "redemption_suspension", start: t(40), source: "forum post (fixture)", review_status: "candidate" },
  { kind: "redemption_suspension", start: null, source: "undated screenshot (fixture)", review_status: "confirmed" },
  { kind: "redemption_suspension", start: t(50), source: "x", review_status: "disputed" },
]);
check("redemption: a dated, sourced, confirmed suspension is an event with no price move needed", rs.events.length === 1 && rs.events[0].start === t(30));
check("redemption: candidates, undated and disputed items are listed but not counted", rs.candidates.length === 3 && rs.candidates.some((c) => c.state === "disputed"));

const ls = { drop: 0.6, window_seconds: 2 * D };
const depth = [5e6, 5.1e6, 4.9e6, 1.5e6, 1.4e6, 4.8e6].map((d, i) => ({ t: t(i * 6), depth: d }));
const le = labelLiquidityShock(depth, ls);
check("liquidity: a depth collapse with a stable price is one event", le.length === 1 && le[0].start === t(18) && le[0].end === t(24), le);
check("liquidity: an unavailable depth reading is skipped, not read as zero",
  labelLiquidityShock([{ t: t(0), depth: 5e6 }, { t: t(1), depth: null, status: "unavailable" }, { t: t(2), depth: 4.9e6 }], ls).length === 0);
check("drawdown on the stable-price depth fixture finds nothing (outcomes are independent)",
  labelDrawdown(depth.map((p) => ({ t: p.t, price: 1 })), dd).length === 0);

// ── warning metrics ─────────────────────────────────────────────────────────
const events = [
  { subject: "A", type: "peg_loss", start: t(100) },
  { subject: "B", type: "peg_loss", start: t(200) },
  { subject: "C", type: "peg_loss", start: t(300) },
];
const warnings = [
  { subject: "A", t: t(100 - 72) },  // 3 days before → warned, lead 72h
  { subject: "A", t: t(100 - 70) },  // repeat inside dedupe window → collapsed
  { subject: "B", t: t(205) },       // after the event starts → late, the event is missed
  { subject: "D", t: t(400) },       // no event for D → false alarm
  { subject: "E", t: t(700) },       // horizon runs past data end → censored, not a false alarm
];
const abstentions = [{ subject: "C", t: t(290) }];
const base = { warnings, events, abstentions, horizon_seconds: 7 * D, dedupe_seconds: 12 * H, data_range: { start: t(0), end: t(720) } };
const m = warningMetrics({ ...base, min_events: 3 });
check("a warning 3 days before an event gives a 72-hour lead", m.lead_time_seconds.min === 72 * H && m.lead_time_seconds.n === 1, m.lead_time_seconds);
check("a warning after the event starts counts as missed, not as a zero-lead success",
  m.counts.missed === 2 && m.missed.find((x) => x.subject === "B").late_warning === true && m.lead_time_seconds.n === 1, m.missed);
check("a warning with no event inside the horizon is a false alarm", m.counts.false_alarms === 1, m.counts);
check("a warning whose horizon runs past the archive end is censored, not a false alarm", m.counts.censored_warnings === 1);
check("repeated warnings inside the dedupe window are collapsed", m.counts.warnings === 4 && dedupeWarnings(warnings, 12 * H).length === 4);
check("abstentions are reported separately and never counted as correct silence",
  m.counts.abstentions === 1 && m.missed.some((x) => x.subject === "C"), m.counts);
check("lead time is a distribution, not only a mean", ["min", "p25", "median", "p75", "max"].every((k) => k in m.lead_time_seconds));
check("every metric carries its horizon and data range", m.horizon_seconds === 7 * D && m.data_range.start === t(0) && m.data_range.end === t(720));
check("each rate names its denominator: missed over events, false alarms over all warnings issued",
  m.denominators.missed_share.denominator === "events" && m.denominators.missed_share.denominator_count === m.counts.events &&
  m.denominators.false_alarm_share.denominator === "warnings" && m.denominators.false_alarm_share.denominator_count === m.counts.warnings &&
  m.rates.missed_share === m.counts.missed / m.denominators.missed_share.denominator_count &&
  m.rates.false_alarm_share === m.counts.false_alarms / m.denominators.false_alarm_share.denominator_count, m.denominators);
const thin = warningMetrics({ ...base, min_events: 10 });
check("a counts-only result still names the denominators it would use", thin.denominators?.missed_share.denominator === "events");
check("below the minimum event count: counts only, no rates, no lead-time statistics",
  thin.status === "insufficient_events" && thin.rates === null && thin.lead_time_seconds === null && thin.counts.events === 3);
const unset = warningMetrics({ ...base, min_events: null });
check("an unset minimum (pending baseline) also yields counts only", unset.status === "insufficient_events");

// S28-F01–F04: a missing reading is not a zero, and pre-coverage events are censored.
const missingPrices = hourly([1, null, NaN, Infinity, undefined, 1]);
check("peg: missing and non-finite prices cannot start a breach", labelPegLoss(missingPrices, { ...peg, min_duration_seconds: 0 }).length === 0);
check("peg: missing value splits a breach and never fills the gap",
  labelPegLoss(hourly([0.9, 0.9, null, 0.9, 0.9]), { ...peg, min_duration_seconds: 2 * H }).length === 0);
check("drawdown: a missing reading is neither peak nor trough",
  labelDrawdown(hourly([100, null, NaN, Infinity, 101]), dd).length === 0);
check("drawdown: a real decline across a missing reading remains observable",
  labelDrawdown(hourly([100, null, 60]), dd)[0]?.max_decline === 0.4);
check("liquidity: non-finite/unavailable depth does not hide a real shock",
  labelLiquidityShock([{ t: t(0), depth: 100 }, { t: t(1), depth: NaN }, { t: t(2), depth: 1, status: "unavailable" }, { t: t(3), depth: 20 }], ls).length === 1);
const pre = warningMetrics({ warnings: [], events: [{ subject: "A", start: t(1) }, { subject: "B", start: t(12) }], horizon_seconds: 10 * H,
  data_range: { start: t(10), end: t(50) }, min_events: 2 });
check("pre-coverage event is censored and does not satisfy the minimum", pre.counts.events === 1 && pre.counts.censored_events === 1 && pre.counts.missed === 1 && pre.rates === null);
const noEvents = warningMetrics({ warnings: [], events: [], horizon_seconds: H, data_range: { start: t(0), end: t(50) }, min_events: 0 });
check("no covered events cannot yield a rate even at a fixture minimum of zero", noEvents.status === "insufficient_events" && noEvents.rates === null);

const RANGE = { start: "2026-01-01T00:00:00Z", end: "2026-06-30T00:00:00Z" };
// ── calibration rule ────────────────────────────────────────────────────────
check("calibration: below the minimum, no probability is shown", calibrationCell({ events: 4, subjects_at_risk: 200, horizon: "P30D", data_range: RANGE, min_events: 30 }).probability === null);
const cal = calibrationCell({ events: 40, subjects_at_risk: 400, horizon: "P30D", data_range: RANGE, min_events: 30 });
check("calibration: above the minimum, a frequency with its horizon and counts", cal.probability === 0.1 && cal.horizon === "P30D" && /not a forecast/.test(cal.note));
let threw = false;
try { calibrationCell({ events: 40, subjects_at_risk: 400, data_range: RANGE, min_events: 30 }); } catch { threw = true; }
check("calibration: a cell without a horizon is refused", threw);
{
  const cell = (o) => { try { return calibrationCell({ events: 1, subjects_at_risk: 2, horizon: "P30D", data_range: RANGE, min_events: 1, ...o }); } catch (e) { return e.message; } };
  check("calibration: the data range is carried whether or not a probability is shown", [cell({}), cell({ min_events: 5 })].every((c) => c.data_range.start === "2026-01-01T00:00:00.000Z" && c.data_range.end === "2026-06-30T00:00:00.000Z"));
  check("calibration: a cell with no data range, or one that ends before it starts, is refused", cell({ data_range: undefined }) === "data_range_required" && cell({ data_range: { start: RANGE.end, end: RANGE.start } }) === "data_range_required");
  check("calibration: the exact minimum is enough and one fewer is not", cell({ events: 2, min_events: 2 }).probability === 1 && cell({ events: 1, min_events: 2 }).probability === null);
  check("calibration: more events than subjects is refused, never a probability above one", cell({ events: 3 }) === "invalid_counts" && cell({ events: 1.5 }) === "invalid_counts");
  check("calibration: no subjects or no events gives counts only, never NaN or a zero probability", cell({ events: 0, subjects_at_risk: 0, min_events: 0 }).probability === null && cell({ events: 0, min_events: 0 }).probability === null);
}
// The version is typed by hand. When this fails, raise OUTCOMES_VERSION and pin the new pair.
check("definitions are pinned to their version by hash", OUTCOMES_VERSION === "0.1.3-draft" && definitionsHash() === "sha256:904c0298d13225883a424fad7ced81637289b335493fa021e88cbf96cf4f79ca", definitionsHash());
check("changing one threshold, or one word, changes the hash", (() => { const d = structuredClone(OUTCOME_DEFINITIONS); d.peg_loss.threshold.deviation = 0.01; const e = structuredClone(OUTCOME_DEFINITIONS); e.peg_loss.horizon = "P31D"; return new Set([definitionsHash(), definitionsHash(d), definitionsHash(e)]).size === 3; })());
check("every outcome states source, threshold, duration, horizon, classes and exclusions", Object.values(OUTCOME_DEFINITIONS).every((d) => d.source && d.threshold && d.duration && d.horizon && d.classes.length && d.exclusions.length));

// ── labeller agreement ──────────────────────────────────────────────────────
const agr = labellerAgreement({ e1: "confirmed", e2: "candidate", e3: "confirmed" }, { e1: "confirmed", e2: "confirmed", e3: "confirmed" });
check("two labellers' agreement rate is recorded and disagreements kept", agr.agreement_rate === 2 / 3 && agr.disagreements[0].item === "e2");

// ── offline only ────────────────────────────────────────────────────────────
const src = fs.readFileSync(path.join(root, "scripts/validation/outcomes.mjs"), "utf8");
check("the tooling makes no network calls", !/\bfetch\(|https?:\/\//.test(src));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
