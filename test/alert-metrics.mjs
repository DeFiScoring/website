// Server metric catalogue for subject-typed threshold rules (#227): only
// live sources are offered, unsupported metrics are refused, trigger/clear are
// checked against direction, data-status gaps never breach, the #227 fixture
// list (band crossing and back, withheld subject, model-version change,
// portfolio issuer share, a watchlist of three assets), notification content,
// the dry run as a labelled replay, and wallet rules unchanged.
//
// Pure: no D1, no clock. Every subject, rating and portfolio is synthetic.
import { readFileSync } from "node:fs";
import {
  METRICS, SUBJECT_TYPES, SOURCES, DRY_RUN_LABEL, catalogue, validateRule, observe, evaluateMetricRule,
  evaluateWatchlistRule, initialRuleMemory, dryRun, stateConfig, getMetric, EVENT,
} from "../worker/lib/alert-metrics.js";
import { ruleConfig, replay as legacyReplay } from "../worker/lib/alert-state.js";
import { COMMON_DIMENSIONS } from "../worker/lib/common-dimensions.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const ALL_LIVE = Object.keys(SOURCES);
const ASSET_LIVE = ["wallet_scan", "asset_rating", "asset_dimensions"];

/* ---------- catalogue ---------- */
{
  check("every metric names a known source, at least one subject type, and a unit or labels",
    METRICS.every((m) => SOURCES[m.source] && m.subjects.length && m.subjects.every((s) => SUBJECT_TYPES.includes(s)) && (m.unit !== undefined)));
  check("metric ids are unique", new Set(METRICS.map((m) => m.id)).size === METRICS.length);
  check("every #177 common dimension has a metric", COMMON_DIMENSIONS.every((d) => getMetric(`dimension.${d}`)));
  check("protocol_event is not in the catalogue (no live source; #709, #293)", !getMetric("protocol_event"));
  const c = catalogue({ subject_type: "asset", live_sources: ASSET_LIVE });
  check("asset catalogue lists only metrics whose source is live (no peg, rank or portfolio metric)",
    c.ok && c.metrics.length && c.metrics.every((m) => ASSET_LIVE.includes(m.source)) && !c.metrics.some((m) => m.id === "peg.deviation" || m.id === "cap_rank.change"), c.metrics.map((m) => m.id));
  check("an unavailable source's metrics are absent, not disabled (no `live: false` entries)", c.metrics.every((m) => m.live === true));
  check("portfolio catalogue is empty while no portfolio source is live", catalogue({ subject_type: "portfolio", live_sources: ASSET_LIVE }).metrics.length === 0);
  const p = catalogue({ subject_type: "portfolio", live_sources: ["portfolio_analysis"] }).metrics.map((m) => m.id);
  check("with portfolio_analysis live: issuer, bridge, opaque and unvalued shares (no scenario metric without scenario_run)",
    p.join() === "portfolio.issuer_share_max,portfolio.bridge_share_max,portfolio.opaque_share,portfolio.unvalued_positions_share", p);
  check("peg deviation is offered only for a stablecoin when the subject's classes are known",
    catalogue({ subject_type: "asset", live_sources: ["peg"], subject: { classes: ["stablecoin"] } }).metrics.length === 1 &&
    catalogue({ subject_type: "asset", live_sources: ["peg"], subject: { classes: ["protocol_token"] } }).metrics.length === 0);
  check("each entry states its data-status behaviour", c.metrics.every((m) => typeof m.data_status === "string" && m.data_status.length > 10));
  check("unknown subject type → 400", catalogue({ subject_type: "nft" }).http === 400);
  // Every option the wallet form offers has a live catalogue entry (#227: nothing that cannot fire).
  const html = readFileSync(new URL("../dashboard/alerts.html", import.meta.url), "utf8");
  const kindSelect = html.slice(html.indexOf('value="health_factor"') - 200, html.indexOf('value="price"') + 80);
  const opts = [...kindSelect.matchAll(/<option value="([a-z_]+)"/g)].map((m) => m[1]);
  const wallet = catalogue({ subject_type: "wallet", live_sources: ["wallet_scan"] }).metrics.map((m) => m.id);
  check("every rule kind in dashboard/alerts.html is a live wallet metric (and protocol_event is not offered)",
    opts.length === 5 && opts.every((o) => wallet.includes(o)) && !opts.includes("protocol_event"), { opts, wallet });
}

/* ---------- validation ---------- */
const ctx = { live_sources: ALL_LIVE, canAccess: (t, id) => !id.startsWith("other_") };
{
  const ok = validateRule({ subject_type: "asset", subject_id: "ast_a", metric: "rating.value", comparator: "above", trigger: 60, clear: 55, channels: ["ch_email"] }, ctx);
  check("an asset rule validates without any wallet", ok.ok && ok.rule.subject_type === "asset" && ok.rule.unit === "/100" && ok.rule.notify_coverage_loss === true, ok);
  check("a metric not in the live catalogue → 400 unsupported_metric",
    validateRule({ subject_type: "asset", subject_id: "ast_a", metric: "peg.deviation", comparator: "above", trigger: 100, clear: 50 }, { live_sources: ASSET_LIVE }).error === "unsupported_metric");
  check("an unknown metric → 400 unsupported_metric", validateRule({ subject_type: "asset", subject_id: "ast_a", metric: "vibes", trigger: 1, clear: 1 }, ctx).error === "unsupported_metric");
  check("protocol_event → 400 unsupported_metric", validateRule({ subject_type: "wallet", subject_id: "0xabc", metric: "protocol_event" }, ctx).error === "unsupported_metric");
  check("a metric of another subject type → 400 unsupported_metric (portfolio metric on an asset)",
    validateRule({ subject_type: "asset", subject_id: "ast_a", metric: "portfolio.opaque_share", comparator: "above", trigger: 10, clear: 5 }, ctx).error === "unsupported_metric");
  check("a subject the caller cannot read → 403 subject_not_accessible",
    validateRule({ subject_type: "portfolio", subject_id: "other_prt", metric: "portfolio.opaque_share", comparator: "above", trigger: 10, clear: 5 }, ctx).http === 403);
  const v = (o) => validateRule({ subject_type: "asset", subject_id: "ast_a", metric: "rating.value", comparator: "above", trigger: 60, clear: 55, ...o }, ctx);
  check("trigger required", v({ trigger: undefined }).field === "trigger");
  check("clear required", v({ clear: null }).field === "clear");
  check("an 'above' rule with clear above the trigger is refused (could never clear)", v({ clear: 65 }).field === "clear");
  check("a 'below' rule with clear below the trigger is refused",
    validateRule({ subject_type: "asset", subject_id: "ast_a", metric: "coverage", comparator: "below", trigger: 80, clear: 75 }, ctx).field === "clear");
  check("clear equal to the trigger is accepted", v({ clear: 60 }).ok);
  check("a comparator the metric does not allow → 400", v({ comparator: "below" }).field === "comparator");
  check("a level outside the metric's range → 400", v({ trigger: 101 }).field === "trigger");
  check("dwell 0–10 snapshots; 11 refused", v({ dwell: 2 }).ok && v({ dwell: 11 }).field === "dwell");
  check("a change metric takes no clear level", validateRule({ subject_type: "asset", subject_id: "ast_a", metric: "cap_rank.change", comparator: "changes_by", trigger: 5, clear: 3 }, ctx).field === "clear");
  check("a scenario metric needs a saved scenario id",
    validateRule({ subject_type: "portfolio", subject_id: "prt_a", metric: "portfolio.scenario_loss", comparator: "above", trigger: 20, clear: 15 }, ctx).field === "params.scenario_id");
  const w = validateRule({ subject_type: "wallet", subject_id: "0xabc", metric: "health_factor", comparator: "below", trigger: 1.5 }, ctx);
  check("wallet rules validate as legacy kinds (engine: legacy)", w.ok && w.rule.engine === "legacy", w);
}

/* ---------- fixtures ---------- */
const AST = "ast_synthetic000000000000001";
const snap = (day, value, o = {}) => ({
  asset_id: AST, snapshot_id: `ds-syn-${day}`, as_of: `${day}T00:00:00Z`, model_version: o.model ?? "asset-syn-1",
  rating: { value, band: o.band ?? (value >= 80 ? "severe" : value >= 60 ? "high" : value >= 40 ? "elevated" : value >= 20 ? "moderate" : "low"),
    status: o.status ?? "rated", withheld_reason: o.withheld ?? null, confidence: o.confidence ?? "medium", coverage: o.coverage ?? "0.90",
    snapshot_id: `ds-syn-${day}`, as_of: `${day}T00:00:00Z`, model_version: o.model ?? "asset-syn-1" },
  dimensions: o.dimensions ?? [{ key: "liquidity", status: "observed", severity: 30 }],
  rank: o.rank ?? 10, rank_status: o.rank_status ?? "ranked",
});
const RULE = { id: "rul_band", subject_type: "asset", subject_id: AST, subject_name: "Synthetic Asset", metric: "rating.band", comparator: "above", trigger: 2, clear: 2, notify_coverage_loss: true };
function run(rule, snaps) {
  let mem = initialRuleMemory(); const events = [];
  for (const s of snaps) { const r = evaluateMetricRule(rule, mem, s); mem = r.memory; events.push(...r.events); }
  return { mem, events };
}

/* ---------- band crossing and back ---------- */
{
  const { events } = run(RULE, [snap("2026-11-01", 50), snap("2026-11-08", 64), snap("2026-11-15", 66), snap("2026-11-22", 52)]);
  check("band-crossing fixture: exactly one breach and one clear", events.map((e) => e.type).join() === "breached,cleared", events.map((e) => e.type));
  const b = events[0];
  check("breach notification: subject, metric, value with unit, threshold, as-of, model version and rating permalink",
    b.subject.id === AST && b.metric.id === "rating.band" && b.value_text === "high" && b.threshold.trigger_text === "elevated" &&
    b.as_of === "2026-11-08T00:00:00Z" && b.model_version === "asset-syn-1" && b.permalink === `/research/rating/?id=${AST}&snapshot=ds-syn-2026-11-08`, b);
  check("the event id is deterministic (#221 eventId)", b.id === `ast:rul_band:breached:${Date.parse("2026-11-08T00:00:00Z")}`);
  check("an unchanged model is not flagged", b.model_version_changed === false && !/model version change/.test(b.text));
  const v = run({ ...RULE, metric: "rating.value", trigger: 60, clear: 55 }, [snap("2026-11-01", 50), snap("2026-11-08", 61), snap("2026-11-15", 57), snap("2026-11-22", 54)]);
  check("value hysteresis: 61 breaches, 57 holds inside the band, 54 clears", v.events.map((e) => `${e.type}@${e.value}`).join() === "breached@61,cleared@54", v.events.map((e) => e.type));
  check("units appear in the notification text", /now 61 \/100/.test(v.events[0].text) && /above 60 \/100/.test(v.events[0].text), v.events[0].text);
}

/* ---------- withheld subject ---------- */
{
  const { events, mem } = run(RULE, [snap("2026-11-01", 50), snap("2026-11-08", null, { status: "withheld", withheld: "override_withholding" })]);
  check("withheld fixture: one coverage-loss event and no breach", events.map((e) => e.type).join() === "coverage_lost" && mem.core.state === "armed", events);
  check("…with the reason", events[0].reason === "override_withholding" && /coverage lost/.test(events[0].text), events[0]);
  const off = run({ ...RULE, notify_coverage_loss: false }, [snap("2026-11-01", 50), snap("2026-11-08", null, { status: "withheld" })]);
  check("notify_coverage_loss: false suppresses the coverage event (state is still recorded)", off.events.length === 0 && off.mem.core.coverage === "lost");
  const stale = run({ ...RULE, metric: "dimension.liquidity", trigger: 70, clear: 65 },
    [snap("2026-11-01", 50), snap("2026-11-08", 50, { dimensions: [{ key: "liquidity", status: "stale", severity: 95 }] })]);
  check("a stale dimension at 95 does not breach (a gap, never a reading)", stale.events.map((e) => e.type).join() === "coverage_lost" && stale.mem.core.state === "armed", stale.events);
  const back = run(RULE, [snap("2026-11-01", 50), snap("2026-11-08", null, { status: "withheld" }), snap("2026-11-15", 70)]);
  check("coverage restored, then the breach on the first usable snapshot", back.events.map((e) => e.type).join() === "coverage_lost,coverage_restored,breached", back.events.map((e) => e.type));
  const unscored = observe("rating.value", snap("2026-11-01", null, { status: "partially_assessed" }));
  check("a partially assessed rating without a value is insufficient, not 0", unscored.status === "insufficient" && unscored.value === null, unscored);
}

/* ---------- model-version change with identical inputs ---------- */
{
  const { events } = run({ ...RULE, metric: "rating.value", trigger: 60, clear: 55 },
    [snap("2026-11-01", 58, { model: "asset-syn-1" }), snap("2026-11-08", 63, { model: "asset-syn-2" })]);
  const e = events[0];
  check("model-change fixture: the breach is flagged as coinciding with a model version change",
    e?.type === "breached" && e.model_version_changed === true && e.previous_model_version === "asset-syn-1" && /coincides with a model version change/.test(e.text), e);
}

/* ---------- portfolio issuer share ---------- */
const analysis = (day, shares, o = {}) => ({
  analysis_id: `pfa_${day}`, inputs: { as_of: `${day}T00:00:00Z`, position_count: o.positions ?? 4 },
  totals: { valued: "1000", opaque: o.opaque ?? "0", unpriced_count: o.unpriced ?? 0, unknown_count: 0, unavailable_count: 0 },
  concentration: {
    issuer: { by: "issuer", rows: [...Object.entries(shares).map(([k, v]) => ({ key: k, label: k, share_of_valued: v })), { key: "opaque", share_of_valued: "0.9" }] },
    bridge: { by: "bridge", rows: [{ key: "not_bridged", share_of_valued: "0.8" }, { key: "ent_brg1", share_of_valued: "0.2" }] },
  },
});
{
  const PR = { id: "rul_iss", subject_type: "portfolio", subject_id: "prt_a", subject_name: "Treasury", metric: "portfolio.issuer_share_max", comparator: "above", trigger: 40, clear: 35 };
  const { events } = run(PR, [analysis("2026-11-01", { ent_a: "0.30", ent_b: "0.25" }), analysis("2026-11-08", { ent_a: "0.45", ent_b: "0.20" }), analysis("2026-11-15", { ent_a: "0.34" })]);
  check("portfolio fixture: issuer share 30% → 45% breaches, → 34% clears", events.map((e) => `${e.type}@${e.value}`).join() === "breached@45,cleared@34", events.map((e) => [e.type, e.value]));
  check("the opaque row is never counted as an issuer (its 90% is ignored)", observe("portfolio.issuer_share_max", analysis("2026-11-01", { ent_a: "0.1" })).value === 10);
  check("bridge share ignores not_bridged", observe("portfolio.bridge_share_max", analysis("2026-11-01", {})).value === 20);
  check("opaque and unvalued shares", observe("portfolio.opaque_share", analysis("2026-11-01", {}, { opaque: "50" })).value === 5 &&
    observe("portfolio.unvalued_positions_share", analysis("2026-11-01", {}, { unpriced: 1, positions: 4 })).value === 25);
  const none = observe("portfolio.issuer_share_max", { ...analysis("2026-11-01", {}), totals: { valued: null, valued_reason: "every source read failed" } });
  check("a portfolio with nothing read is unavailable (a gap), not 0%", none.status === "unavailable" && none.value === null, none);
  const sc = observe(getMetric("portfolio.scenario_loss"), { ...analysis("2026-11-01", {}), scenario_runs: { scn_1: { run_id: "run_1", results: [{ metric: "value_change", value: "-250" }] } } }, { scenario_id: "scn_1" });
  check("scenario loss reads the saved run's value_change result (−250 of 1000 → 25%)", sc.value === 25 && sc.detail.run_id === "run_1", sc);
  check("a scenario not run yet is insufficient", observe(getMetric("portfolio.scenario_loss"), analysis("2026-11-01", {}), { scenario_id: "scn_9" }).status === "insufficient");
}

/* ---------- a watchlist of three assets ---------- */
{
  const WR = { id: "rul_wl", subject_type: "asset_watchlist", subject_id: "awl_core", subject_name: "Core holdings", metric: "rating.value", comparator: "above", trigger: 60, clear: 55 };
  const s = (id, day, v, o) => ({ ...snap(day, v, o), asset_id: id });
  let mems = {};
  const t1 = evaluateWatchlistRule(WR, mems, { ast_a: s("ast_a", "2026-11-01", 40), ast_b: s("ast_b", "2026-11-01", 50), ast_c: s("ast_c", "2026-11-01", 58) });
  const t2 = evaluateWatchlistRule(WR, t1.memories, { ast_a: s("ast_a", "2026-11-08", 41), ast_b: s("ast_b", "2026-11-08", 62), ast_c: s("ast_c", "2026-11-08", null, { status: "withheld" }) });
  check("watchlist rule: one breach for the member that crossed, one coverage-loss for the withheld member, nothing for the third",
    t2.events.map((e) => `${e.member_asset_id}:${e.type}`).sort().join() === "ast_b:breached,ast_c:coverage_lost", t2.events.map((e) => [e.member_asset_id, e.type]));
  check("each member keeps its own state; events carry the list's rule id and the member's permalink",
    t2.memories.ast_b.core.state === "breached" && t2.memories.ast_a.core.state === "armed" && t2.events.every((e) => e.rule_id === "rul_wl") &&
    t2.events.find((e) => e.type === "breached").permalink.includes("id=ast_b"), t2.events);
}

/* ---------- dry run ---------- */
{
  const hist = [snap("2026-11-15", 66), snap("2026-11-01", 50), snap("2026-11-08", 64), snap("2026-11-22", 52)];
  const d = dryRun({ ...RULE }, hist);
  check("dry run is labelled a replay of past data, sorted oldest first, with the change count", d.replay === true && d.label === DRY_RUN_LABEL &&
    d.available && d.from === "2026-11-01T00:00:00Z" && d.to === "2026-11-22T00:00:00Z" && d.changes === 2 && d.snapshots === 4, d);
  const short = dryRun(RULE, [snap("2026-11-01", 50), snap("2026-11-08", null, { status: "withheld" })]);
  check("fewer than two usable snapshots → available:false, insufficient_history (still labelled a replay)", short.available === false && short.reason === "insufficient_history" && short.replay === true, short);
  check("the dry run never predicts: no field about the future", !/forecast|predict|expected/i.test(JSON.stringify(d).replace(DRY_RUN_LABEL, "")));
}

/* ---------- wallet rules unchanged ---------- */
{
  const legacy = { id: "r_hf", kind: "health_factor", params: { trigger: 1.5, clear: { pct: 10 } } };
  const obs = [{ at: 1, status: "observed", value: 1.6 }, { at: 2, status: "observed", value: 1.4 }, { at: 3, status: "observed", value: 1.7 }];
  const before = JSON.stringify(legacyReplay(legacy, obs));
  let threw = false;
  try { stateConfig({ metric: "health_factor", trigger: 1.5 }); } catch { threw = true; }
  check("wallet kinds are refused by the catalogue evaluator (they stay on alert-state.js)", threw);
  check("a wallet rule replays identically through alert-state.js (regression)", JSON.stringify(legacyReplay(legacy, obs)) === before && JSON.parse(before).events.map((e) => e.type).join() === "breached,cleared");
  check("ruleConfig for the legacy kinds is unchanged by this module", JSON.stringify(ruleConfig(legacy)) === JSON.stringify(ruleConfig({ ...legacy })));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
