// Subject alert rules (#227): the metric catalogue offers only metrics whose
// source can produce events now; validation; a replay-labelled dry run through
// the #221 evaluator; the legacy wallet-rule view.
//
// Items are the publisher's own shape (test/fixtures/evidence-view/*.json,
// regenerated from the publisher on every run of risk-cohort-reconstruction);
// the dated series below varies only the severity and dimension states of a
// copy of the published item. Synthetic subjects, no customer data.
import { readFileSync } from "node:fs";
import {
  metricCatalogue, availabilityFrom, validateRule, toEvaluatorRule, observe, dryRun, legacyRuleView, SUBJECT_TYPES,
} from "../worker/lib/alert-rules-v1.js";
import { COMMON_DIMENSIONS } from "../worker/lib/common-dimensions.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const load = (f) => JSON.parse(readFileSync(new URL("./fixtures/evidence-view/" + f, import.meta.url), "utf8"));
const PUB = load("published.json").item, WITHHELD = load("withheld.json").item;
const clone = (x) => JSON.parse(JSON.stringify(x));
const CH = [{ id: "ch_email", verified: true }, { id: "ch_tg", verified: false }];

/* ---------- catalogue from real availability ---------- */
const today = availabilityFrom({ gateRows: [{ class: "protocol_token", ready: false }, { class: "stablecoin", ready: false }], publishedSnapshots: 3 });
{
  const c = metricCatalogue("asset", today);
  check("today (no class gate passed): severity metrics are not offered", !c.metrics.some((m) => m.key.startsWith("rating") || m.key.startsWith("dimension.")), c.metrics.map((m) => m.key));
  check("today: they are listed as unavailable with reason class_model_not_ready",
    c.unavailable.filter((u) => u.reason === "class_model_not_ready").length === 1 + COMMON_DIMENSIONS.length, c.unavailable);
  check("today: evidence coverage is offered (published items carry coverage.value)", c.metrics.length === 1 && c.metrics[0].key === "coverage" && c.metrics[0].unit === "%");
  check("offered metrics carry unit, comparators, range and defaults, and no internals",
    c.metrics.every((m) => m.unit && m.comparators.length && m.min === 0 && m.max === 100 && m.live === true && !("observe" in m) && !("requires" in m)));
  const p = metricCatalogue("portfolio", today);
  check("portfolio: nothing offered while no series is recorded, each with a reason",
    p.metrics.length === 0 && p.unavailable.length === 2 && p.unavailable.every((u) => u.reason === "portfolio_series_not_recorded" && u.text));
  const none = metricCatalogue("asset", availabilityFrom({ gateRows: [{ ready: true }], publishedSnapshots: 0 }));
  check("no published snapshot: nothing is offered, even with a ready class", none.metrics.length === 0 && none.unavailable.every((u) => u.reason === "no_published_snapshot"), none.unavailable);
  const ready = metricCatalogue("asset", availabilityFrom({ gateRows: [{ ready: true }], publishedSnapshots: 1 }));
  check("a gate-passed class: severity and every common dimension are offered",
    ready.metrics.length === 2 + COMMON_DIMENSIONS.length && ready.unavailable.length === 0, ready.metrics.map((m) => m.key));
  const wl = metricCatalogue("asset_watchlist", availabilityFrom({ gateRows: [{ ready: true }], publishedSnapshots: 1 }));
  check("watchlist metrics say they take the worst asset", wl.metrics.every((m) => m.aggregate === "worst_member" && /worst asset/.test(m.label)));
  check("unknown subject type is refused", metricCatalogue("wallet", today).error === "invalid_subject_type" && SUBJECT_TYPES.length === 3);
}

/* ---------- validation ---------- */
const READY = metricCatalogue("asset", availabilityFrom({ gateRows: [{ ready: true }], publishedSnapshots: 1 }));
const base = { subject_type: "asset", subject_id: "ast_test_1", metric: "rating.value", comparator: "above", trigger: 60, clear: 55, channels: ["ch_email"] };
{
  const ok = validateRule(base, { catalogue: READY, channels: CH });
  check("a valid rule normalises with unit and label from the catalogue", ok.ok && ok.rule.unit === "/100" && ok.rule.metric_label === "Overall risk severity" && ok.rule.status === "active" && ok.rule.notify_coverage_loss === true, ok);
  const today1 = validateRule(base, { catalogue: metricCatalogue("asset", today), channels: CH });
  check("a metric that cannot produce events is refused with its reason", !today1.ok && today1.status === 400 && today1.error === "unsupported_metric" && today1.reason === "class_model_not_ready", today1);
  const unk = validateRule({ ...base, metric: "price.usd" }, { catalogue: READY, channels: CH });
  check("an unknown metric is refused", unk.error === "unsupported_metric" && unk.reason === "unknown_metric");
  const unsafe = validateRule({ ...base, clear: 65 }, { catalogue: READY, channels: CH });
  check("clear on the unsafe side is a field error", unsafe.status === 422 && unsafe.fields.clear === "unsafe_side", unsafe);
  const range = validateRule({ ...base, trigger: 101 }, { catalogue: READY, channels: CH });
  check("trigger outside 0–100 is a field error", range.fields?.trigger === "out_of_range");
  const comp = validateRule({ ...base, comparator: "below" }, { catalogue: READY, channels: CH });
  check("a comparator the metric does not support is refused", comp.fields?.comparator === "unsupported");
  const ch = validateRule({ ...base, channels: ["ch_tg"] }, { catalogue: READY, channels: CH });
  check("an unverified channel is refused", ch.fields?.channels === "unverified_or_unknown");
  const dw = validateRule({ ...base, dwell: { trigger_ticks: -1 } }, { catalogue: READY, channels: CH });
  check("negative dwell is refused", dw.fields?.dwell === "invalid");
  const eq = validateRule({ ...base, clear: undefined }, { catalogue: READY, channels: CH });
  check("omitted clear defaults to the trigger (pre-#221 behaviour)", eq.ok && eq.rule.clear === 60);
  const cov = validateRule({ ...base, metric: "coverage", comparator: "below", trigger: 80, clear: 85 }, { catalogue: READY, channels: CH });
  check("coverage below 80 clearing at 85 is valid", cov.ok && toEvaluatorRule(cov.rule).params.direction === "below");
}

/* ---------- observations ---------- */
{
  const rule = validateRule(base, { catalogue: READY, channels: CH }).rule;
  check("rated item → observed severity", JSON.stringify(observe(rule, PUB, 1)) === JSON.stringify({ at: 1, status: "observed", value: PUB.overall.severity }));
  const w = observe(rule, WITHHELD, 1);
  check("withheld item → a gap (insufficient) with its reason code, never a value or 'no position'", w.status === "insufficient" && w.value === null && w.reason === WITHHELD.reasons[0], w);
  const dimRule = { ...rule, metric: "dimension.liquidity" };
  const it = clone(PUB); it.dimensions = [{ key: "liquidity", state: "stale", as_of: "x" }];
  check("a stale dimension is a stale gap", observe(dimRule, it, 1).status === "stale");
  it.dimensions = [{ key: "liquidity", state: "not_applicable" }];
  const na = observe(dimRule, it, 1);
  check("a not-applicable dimension is an observation of none, not a gap", na.status === "observed" && na.value === null);
  check("a missing item is unavailable", observe(rule, null, 1).status === "unavailable");
  const wlRule = { ...rule, subject_type: "asset_watchlist" };
  const hi = clone(PUB); hi.overall.severity = 72;
  const wo = observe(wlRule, [PUB, hi, WITHHELD], 1);
  check("watchlist: worst usable member, partial when a member is a gap", wo.status === "partial" && wo.value === 72, wo);
  check("watchlist: no usable member is a gap", observe(wlRule, [WITHHELD], 1).status === "insufficient");
  check("watchlist: empty list is unavailable", observe(wlRule, [], 1).status === "unavailable");
}

/* ---------- dry run ---------- */
{
  const rule = validateRule({ ...base, trigger: 60, clear: 55 }, { catalogue: READY, channels: CH }).rule;
  const at = (d) => `2026-11-${String(d).padStart(2, "0")}T00:00:00.000Z`;
  const sev = (v) => { const x = clone(PUB); x.overall.severity = v; return x; };
  // 20 → 64 (breach) → 62 (hold) → withheld ×3 (gap; must not clear) → 58 (inside band, hold) → 50 (clear)
  const hist = [
    { at: at(1), state: sev(20) }, { at: at(2), state: sev(64) }, { at: at(3), state: sev(62) },
    { at: at(4), state: WITHHELD }, { at: at(5), state: WITHHELD }, { at: at(6), state: WITHHELD },
    { at: at(7), state: sev(58) }, { at: at(8), state: sev(50) },
  ];
  const r = dryRun(rule, hist);
  check("dry run is labelled a replay and sends nothing", r.replay === true && r.available && /Replay of past published data/.test(r.label) && /No alert/.test(r.label));
  check("dry run: one breach, one clear, in time order, with values",
    JSON.stringify(r.events.filter((e) => e.type === "breached" || e.type === "cleared").map((e) => [e.type, e.at])) ===
    JSON.stringify([["breached", at(2)], ["cleared", at(8)]]), r.events);
  check("dry run: the withheld gap does not clear the breach and is listed as gaps", r.gaps.length === 3 && r.gaps.every((g) => g.status === "insufficient"), r.gaps);
  check("dry run: coverage loss after the grace period is shown with its restoration", r.events.some((e) => e.type === "coverage_lost") && r.events.some((e) => e.type === "coverage_restored"), r.events);
  const quiet = dryRun({ ...rule, notify_coverage_loss: false }, hist);
  check("dry run: coverage events omitted when the rule does not notify on coverage loss", !quiet.events.some((e) => e.type.startsWith("coverage")) && quiet.coverage_events_included === false);
  check("dry run: period, snapshot count and value changes", r.from === at(1) && r.to === at(8) && r.snapshots === 8 && r.changes === 4, r);
  const shuffled = dryRun(rule, [hist[3], hist[0], hist[7], hist[1], hist[2], hist[6], hist[4], hist[5]]);
  check("dry run: history order does not matter (sorted by time)", JSON.stringify(shuffled.events) === JSON.stringify(r.events));
  const empty = dryRun(rule, []);
  check("dry run without history says so, with no events", empty.available === false && empty.reason === "no_history" && empty.events.length === 0);
  const dwell = dryRun({ ...rule, dwell: { trigger_ticks: 3 } }, hist);
  check("dry run honours dwell: two breached ticks then a gap never fire with trigger_ticks 3", !dwell.events.some((e) => e.type === "breached"), dwell.events);
}

/* ---------- legacy wallet rules ---------- */
{
  const row = { id: "rul_legacy", user_id: "usr_test_1", wallet_address: "0x000000000000000000000000000000000000beef", kind: "health_factor",
    params_json: JSON.stringify({ threshold: 1.5, direction: "below" }), channels_json: '["email"]', is_active: 1 };
  const v = legacyRuleView(row);
  check("legacy wallet rule reads into v1 shape, read-only, threshold kept as trigger",
    v.legacy && v.subject_type === "wallet" && v.trigger === 1.5 && v.comparator === "below" && v.status === "active" && v.read_only_reason, v);
  check("legacy rule with unparseable params still reads", legacyRuleView({ ...row, params_json: "{bad", is_active: 0 }).status === "paused");
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
