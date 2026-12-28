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
  notificationContent, alertRulesService, MemoryRuleRepo,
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
  check("no verified channel: the rule is valid and warns that nothing will be delivered", ch.ok && JSON.stringify(ch.warnings) === '["no_verified_channel"]', ch);
  const none = validateRule({ ...base, channels: [] }, { catalogue: READY, channels: CH });
  check("no channel at all: same warning", none.ok && none.warnings[0] === "no_verified_channel");
  const foreign = validateRule({ ...base, channels: ["ch_someone_else"] }, { catalogue: READY, channels: CH });
  check("a channel the user does not own is refused", foreign.fields?.channels === "unknown_channel");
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

/* ---------- notification content ---------- */
{
  const rule = { id: "r1", ...validateRule(base, { catalogue: READY, channels: CH }).rule };
  const n = notificationContent(rule, { type: "breached", at: 5, value: 64 }, PUB);
  check("asset notification carries as-of, model version, permalink, unit and value",
    n.as_of === PUB.as_of && n.model_version === PUB.model_version && n.permalink === PUB.url && n.unit === "/100" && n.value === 64 && n.coincides_with_model_change === false, n);
  const promoted = clone(PUB); promoted.attribution = { kind: "model_change", cause: "promotion", previous_label: "x", previous_version_id: "protocol-token-risk@0.0.9" };
  const m = notificationContent(rule, { type: "breached", at: 5, value: 64 }, promoted);
  check("model-change fixture: flagged as coinciding with a model version change, with cause and previous version",
    m.coincides_with_model_change && m.model_change.cause === "promotion" && m.model_change.previous_version === "protocol-token-risk@0.0.9", m);
  const prev = clone(PUB); prev.model_version = "protocol-token-risk@0.0.9";
  check("a different model_version from the previous item also flags it", notificationContent(rule, { type: "cleared", at: 6 }, PUB, prev).coincides_with_model_change);
}

/* ---------- service: CRUD, quota, ownership, versions ---------- */
{
  let n = 0, t = 1000;
  const legacy = [{ id: "rul_legacy", user_id: "u1", wallet_address: "0xbeef", kind: "health_factor", params_json: '{"threshold":1.5}', channels_json: "[]", is_active: 1 }];
  const svc = alertRulesService({
    repo: new MemoryRuleRepo(), legacyRules: async (uid) => legacy.filter((r) => r.user_id === uid), channels: async () => CH,
    availability: async () => availabilityFrom({ gateRows: [{ ready: false }], publishedSnapshots: 2 }),
    history: async () => [], newId: () => "arl_" + (++n), now: () => ++t,
  });
  const U1 = { id: "u1" }, U2 = { id: "u2" };
  const cov = { subject_type: "asset", subject_id: "ast_test_1", metric: "coverage", comparator: "below", trigger: 80, clear: 85, channels: ["ch_email"] };
  const m = await svc.metrics(U1, "asset");
  check("service: metrics today offer coverage only", m.status === 200 && m.body.metrics.map((x) => x.key).join() === "coverage");
  const refused = await svc.create(U1, 10, { ...base });
  check("service: a severity rule is refused today with 400 unsupported_metric", refused.status === 400 && refused.body.error === "unsupported_metric");
  const a = await svc.create(U1, 10, cov);
  check("service: an asset coverage rule is created without any wallet, armed, version 1", a.status === 201 && a.body.rule.state === "armed" && a.body.rule.version === 1 && !("wallet_address" in a.body.rule), a);
  const w = await svc.create(U1, 10, { ...cov, subject_type: "asset_watchlist", subject_id: "awl_test_core" });
  check("service: a watchlist rule is created", w.status === 201 && w.body.rule.subject_type === "asset_watchlist");
  const pf = await svc.create(U1, 10, { ...cov, subject_type: "portfolio", subject_id: "pf_test_1", metric: "portfolio.unpriced_share", comparator: "above", trigger: 20, clear: 15 });
  check("service: a portfolio rule is refused until a portfolio series is recorded", pf.status === 400 && pf.body.reason === "portfolio_series_not_recorded", pf);
  const l = await svc.list(U1, 10);
  check("service: list shows v1 rules and the legacy wallet rule read-only, with a quota counting both",
    l.body.rules.length === 3 && l.body.rules[2].legacy === true && l.body.quota.used === 3 && l.body.quota.limit === 10, l.body.quota);
  const q = await svc.create(U1, 3, cov);
  check("service: quota reached → 402 with the quota", q.status === 402 && q.body.error === "quota_reached" && q.body.quota.used === 3);
  const other = await svc.update(U2, a.body.rule.id, { trigger: 70 }, 1);
  const otherDel = await svc.remove(U2, a.body.rule.id);
  check("service: another user's rule reads as not found for update and delete", other.status === 404 && otherDel.status === 404);
  const up = await svc.update(U1, a.body.rule.id, { trigger: 70, clear: 75 }, 1);
  check("service: update with the current version re-arms on a changed level and bumps the version", up.status === 200 && up.body.rule.version === 2 && up.body.rearmed === true && up.body.rule.trigger === 70, up);
  const stale = await svc.update(U1, a.body.rule.id, { status: "paused" }, 1);
  check("service: a stale If-Match is 409 with the current version", stale.status === 409 && stale.body.current_version === 2, stale);
  const pause = await svc.update(U1, a.body.rule.id, { status: "paused" }, 2);
  check("service: pausing does not re-arm", pause.status === 200 && pause.body.rearmed === false && pause.body.rule.status === "paused");
  const moved = await svc.update(U1, a.body.rule.id, { subject_id: "ast_other" }, 3);
  check("service: the subject cannot be changed by update", moved.body.rule.subject_id === "ast_test_1");
  const bad = await svc.update(U1, a.body.rule.id, { clear: 65 }, 4);
  check("service: an invalid update is refused and changes nothing", bad.status === 422 && bad.body.fields.clear === "unsafe_side");
  {
    const kept = CH.splice(CH.findIndex((c) => c.id === "ch_email"), 1);
    const paused = await svc.update(U1, a.body.rule.id, { status: "paused" }, 4);
    const other = await svc.update(U1, a.body.rule.id, { channels: ["ch_nobody"] }, 5);
    const shape = await svc.update(U1, a.body.rule.id, { channels: { a: 1 } }, 5);
    CH.push(...kept);
    check("service: a rule naming a channel removed since can still be paused, and drops it", paused.status === 200 && paused.body.rule.channels.length === 0, paused.body);
    check("service: a channel the user never had, or channels that are not a list, are refused", other.status === 422 && shape.status === 422 && shape.body.fields.channels === "invalid", [other.body, shape.body]);
  }
  const dr = await svc.dryRun(U1, cov);
  check("service: dry run without history is labelled and unavailable", dr.status === 200 && dr.body.replay === true && dr.body.available === false);
  // A channel removed since the rule was made does not lock the rule.
  const less = alertRulesService({ repo: { get: async () => ({ ...a.body.rule, user_id: "u1", channels: ["ch_gone", "ch_email"] }), update: async (_u, _i, _v, p) => ({ ...a.body.rule, ...p }) }, legacyRules: async () => [], channels: async () => CH,
    availability: async () => availabilityFrom({ gateRows: [{ ready: false }], publishedSnapshots: 2 }), history: async () => [], newId: () => "x", now: () => ++t });
  const freed = await less.update(U1, a.body.rule.id, { status: "paused" });
  check("service: a rule with a removed channel can still be paused; the channel is dropped, the others stay", freed.status === 200 && freed.body.rule.status === "paused" && freed.body.rule.channels.join() === "ch_email", freed);
  const named = await less.update(U1, a.body.rule.id, { channels: ["ch_gone"] });
  check("service: naming a channel that is gone is still refused", named.status === 422 && named.body.fields.channels === "unknown_channel", named);
  const del = await svc.remove(U1, a.body.rule.id);
  check("service: delete removes the rule", del.status === 204 && (await svc.list(U1, 10)).body.rules.length === 2);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
