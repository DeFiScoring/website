// Market-quality flags and the return-series builder (#512). Offline,
// synthetic series only. Each fixture from the issue is built and its points,
// flags, gaps and applied ratios are checked exactly. The feature record is
// stored and read back through the #175 lineage tables on the real migrations.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { syntheticEvidence } from "./fixtures/lineage/evidence.mjs";
import { recordObservation, observationsAsOf, recordFeature } from "../worker/lib/lineage.js";
import {
  buildReturnSeries, seriesVolatility, seriesDrawdown, seriesLineage, seriesFeature, configProblems, KNOWN_EDGE_KINDS,
  RETURN_SERIES_CONFIG, RETURN_SERIES_VERSION, FLAGS, POINT_STATES, FLAG_STATES, SERIES_STATES,
} from "../worker/lib/return-series.js";
import { realizedVolatility } from "../worker/lib/common-dimensions.js";
import { RELATIONSHIP_KINDS } from "../worker/lib/registry.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const H = 3600_000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const at = (i, m = 0) => new Date(T0 + i * H + m * 60_000).toISOString();
let seq = 0;
const ob = (i, value, extra = {}) => ({ observation_id: `o${++seq}`, subject_id: "asset:a", source_id: "src:primary", observed_at: at(i, 5), value_text: String(value), ...extra });
const deepFreeze = (o) => { Object.values(o).forEach((v) => v && typeof v === "object" && deepFreeze(v)); return Object.freeze(o); };

// Limits for the fixtures only. Shipped limits stay null (see the last checks).
const FIXTURE_CONFIG = {
  version: "market-quality-config/fixture", change_ref: "test/return-series.mjs fixture (not a production limit)",
  limits: { repeated_stale_max_repeats: 2, thin_liquidity_min_volume: 1000, inflated_volume_max_turnover: 50, cross_source_max_deviation: 0.05, cross_source_min_agreeing: 2, min_points: 3 },
};
const spec = (n, extra = {}) => ({ subject_id: "asset:a", primary_source: "src:primary", window_start: at(0), window_end: at(n - 1), interval_seconds: 3600, lifecycle_edges: [], config: FIXTURE_CONFIG, ...extra });
const states = (s) => s.points.map((p) => p.state[0]).join("");

/* ---------- clean series ---------- */
{
  const obs = deepFreeze([100, 101, 102, 101, 103, 104].map((v, i) => ob(i, v, { volume_text: "5000" })));
  const s = buildReturnSeries(spec(6), obs);
  check("clean: every point used, no flag, no gap, 5 returns, sufficient",
    states(s) === "uuuuuu" && s.points.every((p) => !p.flags.length) && s.gaps.length === 0 && s.returns.length === 5 && s.state === "sufficient" && s.version === RETURN_SERIES_VERSION, s.points);
  check("clean: volume-only flags are evaluated when volume is held; inflated volume stays not_evaluated without depth",
    s.flags.thin_liquidity.state === "evaluated" && s.flags.inflated_volume.state === "not_evaluated" && s.flags.inflated_volume.reason === "input_unavailable:depth", s.flags);
  const vol = seriesVolatility(s, { periods_per_year: 8760 });
  const ref = realizedVolatility([100, 101, 102, 101, 103, 104], { periods_per_year: 8760 });
  check("clean: volatility equals the bare-array function on the same prices", vol.state === "assessed" && Math.abs(vol.realized_volatility - ref.realized_volatility) < 1e-12, { vol, ref });
}

/* ---------- repeated stale value ---------- */
{
  const s = buildReturnSeries(spec(7), [100, 101, 101, 101, 101, 101, 102].map((v, i) => ob(i, v)));
  check("stale: a value repeated beyond the rule (2 repeats allowed) excludes the 4th and 5th identical prints",
    states(s) === "uuuueeu" && s.points[4].flags.join() === FLAGS.REPEATED_STALE && s.points[5].flags.join() === FLAGS.REPEATED_STALE && s.excluded_reasons.repeated_stale === 2, s.points.map((p) => [p.state, p.flags]));
  check("stale: no return is computed across the excluded points (only adjacent usable pairs)",
    s.returns.map((r) => r.to).join() === [at(1), at(2), at(3)].join(), s.returns);
}

/* ---------- cross-source outlier ---------- */
{
  const obs = [100, 101, 150, 102, 103].map((v, i) => ob(i, v));
  for (let i = 0; i < 5; i++) for (const [src, d] of [["src:b", 0], ["src:c", 0.5]]) obs.push(ob(i, [100, 101, 101.5, 102, 103][i] + d, { source_id: src }));
  const s = buildReturnSeries(spec(5), obs);
  check("outlier: one primary print far from two agreeing sources is excluded; the others are used",
    states(s) === "uueuu" && s.points[2].flags.join() === FLAGS.CROSS_SOURCE_OUTLIER && s.flags.cross_source_outlier.state === "evaluated" && s.flags.cross_source_outlier.points_checked === 5, s.points.map((p) => [p.state, p.flags]));
  const one = buildReturnSeries(spec(5), [...[100, 101, 150, 102, 103].map((v, i) => ob(i, v)), ob(2, 101, { source_id: "src:b" })]);
  check("outlier: with fewer agreeing sources than the rule needs, the print is used and the flag is not_evaluated (never 'clean')",
    states(one) === "uuuuu" && one.flags.cross_source_outlier.state === "not_evaluated" && one.flags.cross_source_outlier.reason === "no_point_checkable", one.flags.cross_source_outlier);
}

/* ---------- multi-interval outage ---------- */
{
  const vals = [100, 102, null, null, null, 95, 97, 96];
  const s = buildReturnSeries(spec(8), vals.map((v, i) => (v === null ? null : ob(i, v))).filter(Boolean));
  check("outage: three missing intervals are one gap run, each a gap point flagged venue_outage_gap, value null",
    states(s) === "uugggduu".replace("d", "u") && s.gaps.length === 1 && s.gaps[0].intervals === 3 && s.gaps[0].from === at(2) && s.gaps[0].to === at(4) &&
    s.points.filter((p) => p.state === "gap").every((p) => p.value === null && p.flags.join() === FLAGS.VENUE_OUTAGE_GAP), s.gaps);
  check("outage: no return bridges the gap (102→95 is not a return)", s.returns.length === 3 && !s.returns.some((r) => r.from === at(1)), s.returns);
  const vol = seriesVolatility(s, { periods_per_year: 8760 });
  const dd = seriesDrawdown(s);
  check("outage: volatility reports the gap in its lineage and uses only the 3 adjacent returns",
    vol.state === "assessed" && vol.returns === 3 && vol.lineage.gaps.intervals === 3 && vol.lineage.gaps.runs === 1 && vol.lineage.coverage === 5 / 8, vol);
  check("outage: drawdown uses observed prices only (no carried value), reports that it spans the gap",
    dd.state === "assessed" && Math.abs(dd.max_drawdown - (102 - 95) / 102) < 1e-12 && dd.peak_at === at(1) && dd.trough_at === at(5) && dd.spans_gap === true && dd.lineage.gaps.intervals === 3, dd);
}

/* ---------- fixed-ratio redenomination at T ---------- */
{
  // 1 old unit = 1000 new units from interval 3. Prices per unit: old ~1000, new ~1.
  const edge = { id: "edge:redenom", kind: "redenominated_to", from: "asset:a", to: "asset:a2", ratio: "1000", effective_at: at(3) };
  const obs = deepFreeze([
    ob(0, "1000"), ob(1, "1010"), ob(2, "1020"),
    ob(3, "1.03", { subject_id: "asset:a2" }), ob(4, "1.04", { subject_id: "asset:a2" }),
  ]);
  const before = JSON.stringify(obs);
  const s = buildReturnSeries(spec(5, { lifecycle_edges: [edge] }), obs);
  check("redenomination: points before T are adjusted by the edge ratio, from T used, expressed in the successor",
    states(s) === "aaauu" && s.expressed_in === "asset:a2" && s.points[0].applied_ratio === "1000" && s.points[0].edge_ids.join() === "edge:redenom" &&
    Math.abs(s.points[2].value - 1.02) < 1e-12 && s.points[2].stored_value_text === "1020", s.points);
  const r = s.returns.find((x) => x.to === at(3));
  check("redenomination: no artificial return at T (1.02 → 1.03 is ~0.98%, not −99.9%)", r && Math.abs(r.log_return - Math.log(1.03 / 1.02)) < 1e-12, s.returns);
  check("redenomination: stored rows are unchanged (input frozen and byte-identical after the build)", JSON.stringify(obs) === before);
  check("redenomination: the lifecycle flag is evaluated and names the applied edge", s.flags.lifecycle_break.state === "evaluated" && s.flags.lifecycle_break.edges_applied.join() === "edge:redenom", s.flags.lifecycle_break);
}

/* ---------- contract migration with an overlap period ---------- */
{
  // New deployment priced from interval 2; ownership moves at interval 3.
  // Old one keeps printing until interval 4. Ratio 1.
  const edge = { id: "edge:migrate", kind: "migrated_to", from: "asset:a", to: "asset:a-v2", ratio: "1", effective_at: at(3) };
  const obs = [
    ob(0, 100), ob(1, 101), ob(2, 102), ob(3, 99), ob(4, 98),
    ob(2, 102.5, { subject_id: "asset:a-v2" }), ob(3, 103, { subject_id: "asset:a-v2" }), ob(4, 104, { subject_id: "asset:a-v2" }), ob(5, 105, { subject_id: "asset:a-v2" }),
  ];
  const s = buildReturnSeries(spec(6, { lifecycle_edges: [edge] }), obs);
  check("migration: each interval priced by its owner only (old before T, new from T), never averaged",
    states(s) === "uuuuuu" && s.points.map((p) => p.subject_id).join() === "asset:a,asset:a,asset:a,asset:a-v2,asset:a-v2,asset:a-v2" &&
    s.points.map((p) => p.value).join() === "100,101,102,103,104,105", s.points.map((p) => [p.subject_id, p.value]));
  check("migration: the overlap's other-owner prints are excluded as lifecycle_break (3 of them) and listed",
    s.excluded_reasons.lifecycle_break === 3 && s.points[2].excluded_observations[0].subject_id === "asset:a-v2" && s.points[3].excluded_observations[0].subject_id === "asset:a", s.excluded_reasons);
  const lin = seriesLineage(s);
  check("migration: lineage lists the excluded observations with their reasons",
    lin.excluded_observation_ids.length === 3 && lin.excluded_observation_ids.every((x) => x.reasons.join() === FLAGS.LIFECYCLE_BREAK) && lin.excluded.reasons.lifecycle_break === 3, lin);
}

{
  // Two prints with one time: which is listed last must not decide the series.
  const two = (a, b) => [ob(0, 100), ob(1, a, { observation_id: "obs:b" }), ob(1, b, { observation_id: "obs:a" }), ob(2, 102)];
  const both = (obs) => [buildReturnSeries(spec(3), obs), buildReturnSeries(spec(3), [...obs].reverse())];
  const [s, t] = both(two(101, 151)), [same, rev] = both(two(101, "101.0"));
  check("same time, two values: the point is excluded as conflicting_value in either order, and no return crosses it",
    states(s) === "ueu" && s.points[1].flags.join() === "conflicting_value" && s.returns.length === 0 && s.excluded_reasons.conflicting_value === 1 && JSON.stringify(s) === JSON.stringify(t), s.points[1]);
  check("same time, one value: the point is used once and the same observation is linked in either order",
    states(same) === "uuu" && same.points[1].observation_id === "obs:a" && JSON.stringify(same) === JSON.stringify(rev), same.points[1]);
}
{
  const edge = (o = {}) => ({ id: "edge:r", kind: "redenominated_to", from: "asset:a", to: "asset:a2", ratio: "1000", effective_at: at(2), ...o });
  const obs = [ob(0, 1000), ob(1, 1010), ob(2, 1.02, { subject_id: "asset:a2" }), ob(3, 1.03, { subject_id: "asset:a2" })];
  const run = (edges) => buildReturnSeries(spec(4, { lifecycle_edges: edges }), obs);
  const bad = [[edge({ effective_at: "soon" })], [edge(), edge({ id: "edge:x", ratio: "100" })], [edge(), edge({ id: "edge:y", to: "asset:other" })]].map(run);
  check("an edge with no readable date, or two edges that disagree, excludes the points they would have scaled",
    bad.every((s) => s.points.filter((p) => p.subject_id === "asset:a").every((p) => p.state === "excluded" && p.flags.includes(FLAGS.LIFECYCLE_BREAK))), bad.map((s) => states(s)));
  check("the same edge listed twice still applies once", states(run([edge(), edge({ id: "edge:copy" })])) === "aauu" && run([edge(), edge()]).points[0].value === 1);
}

/* ---------- no volume data ---------- */
{
  const s = buildReturnSeries(spec(4), [100, 1, 101, 102].map((v, i) => ob(i, v)));
  check("no volume: thin-liquidity and inflated-volume are not_evaluated (input_unavailable:volume), never passed",
    s.flags.thin_liquidity.state === "not_evaluated" && s.flags.thin_liquidity.reason === "input_unavailable:volume" &&
    s.flags.inflated_volume.state === "not_evaluated" && s.flags.inflated_volume.reason === "input_unavailable:volume" && s.points.every((p) => !p.flags.includes(FLAGS.THIN_LIQUIDITY)), s.flags);
  const thin = buildReturnSeries(spec(4), [100, 101, 102, 103].map((v, i) => ob(i, v, { volume_text: i === 2 ? "10" : "5000" })));
  check("thin liquidity: a print with volume under the rule is excluded", states(thin) === "uueu" && thin.points[2].flags.join() === FLAGS.THIN_LIQUIDITY, thin.points.map((p) => p.flags));
  const inflated = buildReturnSeries(spec(3), [100, 101, 102].map((v, i) => ob(i, v, { volume_text: "5000", depth_text: i === 1 ? "10" : "1000" })));
  check("inflated volume: flagged on the volume, the price stays used", states(inflated) === "uuu" && inflated.points[1].volume_flags.join() === FLAGS.INFLATED_VOLUME && inflated.flags.inflated_volume.state === "evaluated", inflated.points.map((p) => p.volume_flags));
}

/* ---------- registry not read ---------- */
{
  const s = buildReturnSeries(spec(3, { lifecycle_edges: undefined }), [100, 101, 102].map((v, i) => ob(i, v)));
  check("lifecycle: edges not supplied → lifecycle_break not_evaluated (registry_edges), not 'no break'", s.flags.lifecycle_break.state === "not_evaluated" && s.flags.lifecycle_break.reason === "input_unavailable:registry_edges", s.flags.lifecycle_break);
}

/* ---------- shipped configuration and change control ---------- */
{
  check("config: every shipped limit is null (to be set after baseline measurement) and has no change_ref",
    Object.values(RETURN_SERIES_CONFIG.limits).every((v) => v === null) && RETURN_SERIES_CONFIG.change_ref === null && configProblems(RETURN_SERIES_CONFIG).length === 0);
  const s = buildReturnSeries(spec(4, { config: undefined }), [100, 101, 101, 102].map((v, i) => ob(i, v, { volume_text: "5", source_id: "src:primary" })));
  check("config: with shipped limits every limit-driven flag is not_evaluated (limit_unset) and the series is insufficient (min_points_unset)",
    ["repeated_stale", "thin_liquidity", "inflated_volume", "cross_source_outlier"].every((f) => s.flags[f].state === "not_evaluated" && s.flags[f].reason === "limit_unset") &&
    s.state === "insufficient" && s.insufficient_reason === "min_points_unset" && states(s) === "uuuu", s.flags);
  check("config: an insufficient series yields no feature value, with the reason and the lineage",
    seriesVolatility(s, { periods_per_year: 8760 }).state === "insufficient" && seriesDrawdown(s).reason === "min_points_unset" && seriesDrawdown(s).lineage.used === 4);
  check("config: limits without a change reference are refused", configProblems({ version: "x", limits: { min_points: 3 } }).includes("limits_set_without_change_ref"));
  check("config: unknown and malformed limits are refused",
    configProblems({ version: "x", change_ref: "pr", limits: { max_spread: 1 } }).includes("unknown_limit:max_spread") &&
    configProblems({ version: "x", change_ref: "pr", limits: { min_points: -1 } }).includes("bad_limit:min_points"));
  const refused = buildReturnSeries(spec(3, { config: { version: "x", limits: { min_points: 2 } } }), []);
  check("config: the builder refuses an unreviewed configuration instead of applying it", refused.state === "refused" && refused.reasons.includes("limits_set_without_change_ref"), refused);
  const src = readFileSync(new URL("../worker/lib/return-series.js", import.meta.url), "utf8");
  const limitsBlock = src.slice(src.indexOf("limits: Object.freeze({"), src.indexOf("}),", src.indexOf("limits: Object.freeze({")));
  check("config: no limit is hard-coded in the module (the shipped block holds only null)", /null/.test(limitsBlock) && !/:\s*-?\d/.test(limitsBlock), limitsBlock);
}

/* ---------- feature functions take only the builder's output ---------- */
{
  let threw = 0;
  for (const bad of [[100, 101, 102], { version: RETURN_SERIES_VERSION, points: [], returns: [] }]) {
    try { seriesVolatility(bad, { periods_per_year: 1 }); } catch { threw++; }
    try { seriesDrawdown(bad); } catch { threw++; }
  }
  check("features: a bare price array or a hand-made object is refused", threw === 4);
  check("vocabulary: point, flag and series states as in the contract",
    POINT_STATES.join() === "used,excluded,gap,adjusted" && FLAG_STATES.join() === "evaluated,partial,not_evaluated" && SERIES_STATES.join() === "sufficient,insufficient" &&
    Object.values(FLAGS).sort().join() === "cross_source_outlier,inflated_volume,lifecycle_break,repeated_stale,thin_liquidity,venue_outage_gap");
  const doc = readFileSync(new URL("../docs/data-contracts/market-quality.md", import.meta.url), "utf8");
  check("contract: every flag is defined in docs/data-contracts/market-quality.md with inputs, failure mode and owner",
    Object.values(FLAGS).every((f) => new RegExp("\\|\\s*`" + f + "`\\s*\\|[^\\n]*\\|[^\\n]*\\|[^\\n]*\\|[^\\n]*#\\d+").test(doc)), Object.values(FLAGS));
}

/* ---------- the feature record in the lineage tables (#175) ---------- */
{
  const db = new D1(fileURLToPath(new URL("../migrations", import.meta.url)));
  const store = async (subject_id, i, value, source_id = "src:primary") => {
    const o = { subject_type: "asset", subject_id, metric_key: "price_usd", source_id, source_class: "market_feed", evidence: syntheticEvidence("market_feed"), value_text: String(value), unit: "usd", status: "observed", observed_at: at(i, 5), ingested_at: at(i, 6) };
    await recordObservation(db, o);
  };
  const load = async (...ids) => (await Promise.all(ids.map((subject_id) => observationsAsOf(db, { subject_type: "asset", subject_id, metric_key: "price_usd" }, at(999))))).flat();
  const code = (p) => p.then(() => null, (e) => e.code || e.message);
  const ctx = { metric_key: "price_usd", computed_at: at(400), periods_per_year: 8760 };
  const save = (r, o = { predecessors: r.predecessors }) => recordFeature(db, r.feature, r.input_observation_ids, o);
  const row = async (id) => { const f = await db.prepare("SELECT * FROM features WHERE feature_id = ?").bind(id).first(); return { ...f, sampling: JSON.parse(f.sampling_json), missingness: JSON.parse(f.missingness_json) }; };
  const links = async (id) => (await db.prepare("SELECT * FROM feature_inputs WHERE feature_id = ? ORDER BY observation_id").bind(id).all()).results;

  // One outlier (two agreeing sources against it) and a two-interval outage.
  const vals = [100, 101, 150, 102, null, null, 95, 97];
  for (const [i, v] of vals.entries()) if (v !== null) await store("q", i, v);
  for (const src of ["src:b", "src:c"]) await store("q", 2, 101.5, src);
  const s = buildReturnSeries(spec(8, { subject_id: "asset:q" }), await load("q"));
  const dd = seriesFeature("max_drawdown", s, ctx), id = await save(dd), f = await row(id);
  check("lineage: the stored feature gives used, excluded and gap counts with their reasons",
    f.status === "partial" && f.sampling.present === 5 && f.sampling.expected === 8 && f.sampling.series.excluded.count === 1 && f.sampling.series.excluded.reasons.cross_source_outlier === 1
      && f.sampling.series.gaps.intervals === 2 && f.sampling.gaps.length === 1 && f.sampling.series.spans_gap === true
      && f.missingness.some((m) => m.reason === "cross_source_outlier" && m.count === 1) && f.missingness.some((m) => m.reason === "venue_outage_gap" && m.count === 2), f);
  check("lineage: a check that was not made is recorded as not_evaluated, never left out",
    ["thin_liquidity", "inflated_volume"].every((x) => f.missingness.some((m) => m.flag === x && m.status === "not_evaluated" && m.reason === "input_unavailable:volume") && f.sampling.series.flags[x] === "not_evaluated"), f.missingness);
  const linked = await links(id), bad = s.points[2].observation_id;
  check("lineage: the used observations are linked, the excluded one is only named with its reason",
    linked.length === 5 && !linked.some((l) => l.observation_id === bad) && f.sampling.series.excluded_observation_ids.some((x) => x.observation_id === bad && x.reasons.join() === "cross_source_outlier"), linked);
  check("lineage: the value is the feature's own, as a decimal string", Math.abs(Number(f.value_text) - (102 - 95) / 102) < 1e-12 && /^\d+\.\d+$/.test(f.value_text) && f.definition_version === "market-quality/1+market-quality-config/fixture", f.value_text);
  check("lineage: recording it again adds nothing", (await save(dd)) === id && (await links(id)).length === 5);
  const vol = await row(await save(seriesFeature("realized_volatility", s, ctx)));
  check("lineage: volatility is recorded with the same counts", vol.status === "partial" && vol.sampling.series.excluded.count === 1 && Math.abs(Number(vol.value_text) - seriesVolatility(s, ctx).realized_volatility) < 1e-11, vol);

  const none = await row(await save(seriesFeature("max_drawdown", buildReturnSeries(spec(8, { subject_id: "asset:q", config: undefined }), await load("q")), ctx)));
  check("lineage: with the shipped limits the feature is insufficient, has no value and says why", none.status === "insufficient" && none.value_text === null && none.missingness.some((m) => m.reason === "min_points_unset"), none);

  // A redenomination: inputs of the old and the new subject.
  for (const [i, v] of [1000, 1010, 1020].entries()) await store("old", i, v);
  for (const [i, v] of [[3, 1.03], [4, 1.01]]) await store("new", i, v);
  const edge = { id: "edge:r", kind: "redenominated_to", from: "asset:old", to: "asset:new", ratio: "1000", effective_at: at(3) };
  const rs = seriesFeature("max_drawdown", buildReturnSeries(spec(5, { subject_id: "asset:old", lifecycle_edges: [edge] }), await load("old", "new")), ctx);
  const rid = await save(rs), rf = await row(rid);
  check("lineage: across a redenomination the feature belongs to the successor, and each link keeps its own subject",
    rf.subject_id === "new" && rf.status === "observed" && Number(rf.value_text) < 0.05 && rf.sampling.series.applied_edges.join() === "edge:r" && rs.predecessors.join() === "asset:old"
      && (await links(rid)).map((l) => l.subject_id).sort().join() === "new,new,old,old,old", [rf, await links(rid)]);
  check("lineage: without the applied edge, another subject's observation is still refused", (await code(save(rs, {}))) === "input_subject_mismatch");
  check("lineage: an observation ingested after the computation is still refused", (await code(save(seriesFeature("max_drawdown", s, { ...ctx, computed_at: at(3) })))) === "input_after_computation");

  // More inputs than D1's 100 bound parameters.
  for (let i = 0; i < 150; i++) await store("long", i, 100 + (i % 7));
  const lid = await save(seriesFeature("realized_volatility", buildReturnSeries(spec(150, { subject_id: "asset:long" }), await load("long")), ctx));
  check("lineage: a 150-point series records every input", (await links(lid)).length === 150);
  const src = readFileSync(new URL("../worker/lib/lineage.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export async function recordFeature"), src.indexOf("// ── evaluations"));
  check("lineage: recordFeature binds its inputs as one parameter (D1 allows 100)", !/ids\.map\(\(\) => '\?'\)/.test(body) && (body.match(/json_each\(\?\)/g) || []).length === 2);
  const bare = [ob(0, 1), ob(1, 2), ob(2, 3)].map(({ observation_id, ...o }) => o);
  let threw = 0;
  for (const fn of [() => seriesFeature("sharpe", s, ctx), () => seriesFeature("max_drawdown", { ...s }, ctx), () => seriesFeature("max_drawdown", buildReturnSeries(spec(3), bare), ctx)]) try { fn(); } catch { threw++; }
  check("lineage: an unknown feature, a hand-made series and inputs with no stored id are refused", threw === 3);
}

/* ---------- a print no other source was compared with ---------- */
{
  const second = (i, v, src) => ob(i, v, { source_id: src });
  const obs = [100, 101, 900, 102, 103].map((v, i) => ob(i, v)).concat(["src:b", "src:c"].map((s) => second(0, 100, s)), [second(1, 101, "src:b")]);
  const s = buildReturnSeries(spec(5), obs), f = s.flags.cross_source_outlier;
  check("cross-source: one of five prints compared → partial, with both counts", f.state === "partial" && f.points_checked === 1 && f.points_unchecked === 4, f);
  check("cross-source: each print that was not compared says so", s.points.map((p) => !!p.unchecked?.includes("cross_source_outlier")).join() === "false,true,true,true,true", s.points);
  const split = buildReturnSeries(spec(3), [ob(0, 100), ob(1, 100), ob(2, 100), ...[0, 1, 2].flatMap((i) => [second(i, 100, "src:b"), second(i, i === 1 ? 300 : 100, "src:c")])]);
  check("cross-source: other sources that disagree with each other are no comparison", split.flags.cross_source_outlier.points_unchecked === 1 && split.points[1].unchecked.join() === "cross_source_outlier", split.flags);
  const all = buildReturnSeries(spec(3), [0, 1, 2].flatMap((i) => [ob(i, 100), second(i, 100, "src:b"), second(i, 100, "src:c")]));
  const lone = buildReturnSeries(spec(3), [0, 1, 2].map((i) => ob(i, 100)));
  check("cross-source: a series with no other source is not_evaluated, and its prints list nothing", lone.flags.cross_source_outlier.state === "not_evaluated" && lone.points.every((p) => !p.unchecked));
  check("cross-source: every print compared → evaluated", all.flags.cross_source_outlier.state === "evaluated" && all.points.every((p) => !p.unchecked));
}

/* ---------- a check that was not made is never read as passed (#512, criterion 5) ---------- */
{
  const lim = (limits) => ({ config: { version: "t", change_ref: "test/return-series.mjs", limits: { min_points: 2, ...limits } } });
  const five = [100, 101, 102, 103, 104].map((v, i) => ob(i, v));
  const edge = (o = {}) => ({ id: "edge:1", kind: "redenominated_to", from: "asset:a", to: "asset:b", ratio: "100", effective_at: at(2), ...o });
  const run = (o, obs = five) => buildReturnSeries(spec(5, { lifecycle_edges: [edge(o)] }), obs);
  const raw = { id: 1, kind: "redenominated_to", from_id: "asset:a", to_id: "asset:b", ratio: "100", valid_from: Date.parse(at(2)) };
  const refusals = [[raw], [null], [edge({ kind: "redenominated" })], [edge({ state: "maybe" })], [edge({ to: "asset:a" })], [edge({ kind: "split_into" })], [edge({ kind: "merged_into" })],
    [edge(), edge({ id: "edge:2", from: "asset:b", to: "asset:a", effective_at: at(3) })], "all"].map((e) => buildReturnSeries(spec(5, { lifecycle_edges: e }), five));
  check("edges: a raw registry row, no edge, an unknown kind or state, an edge to itself, a split, a merger, a cycle, no list → refused, each with its reason",
    refusals.every((x) => x.state === "refused" && x.reasons.length === 1) && refusals.map((x) => x.reasons[0].split(":")[0]).join()
      === "lifecycle_edge_unreadable,lifecycle_edge_unreadable,lifecycle_edge_unreadable,lifecycle_edge_unreadable,lifecycle_edge_to_itself,lifecycle_edge_unsupported,lifecycle_edge_unsupported,lifecycle_edges_cycle,lifecycle_edges_unreadable", refusals);
  check("…and a refused series gives no figure", realizedVolatility(refusals[0], { periods_per_year: 365 }).state === "insufficient");
  check("edges that do not touch the price scale, a split after the window or of another asset, and a closed edge change nothing",
    [{ kind: "wraps" }, { kind: "split_into", effective_at: at(9) }, { kind: "split_into", from: "asset:z" }, { state: "closed" }].every((o) => states(run(o)) === "uuuuu"));
  check("a disputed edge is not applied: the points it would have scaled are excluded", states(run({ state: "disputed" })) === "eeeee" && run({ state: "disputed" }).excluded_reasons.lifecycle_break === 5, run({ state: "disputed" }).counts);
  check("this list of kinds is the registry's", [...KNOWN_EDGE_KINDS].sort().join() === [...RELATIONSHIP_KINDS].sort().join());

  const apart = buildReturnSeries(spec(5, lim({ repeated_stale_max_repeats: 0 })), [ob(0, 100), ob(2, 100), ob(4, 100)]);
  check("repeats: prints that stand alone between gaps were compared with nothing → not_evaluated, never 'evaluated'",
    apart.flags.repeated_stale.state === "not_evaluated" && apart.flags.repeated_stale.reason === "no_point_checkable" && apart.points[2].unchecked.join() === FLAGS.REPEATED_STALE, apart.flags.repeated_stale);
  const partly = buildReturnSeries(spec(5, lim({ repeated_stale_max_repeats: 0 })), [ob(0, 100), ob(1, 101), ob(3, 101)]).flags.repeated_stale;
  check("…with one pair and one alone → partial, 2 checked and 1 not", partly.state === "partial" && partly.points_checked === 2 && partly.points_unchecked === 1, partly);
  const neg = (volume_text, depth_text) => buildReturnSeries(spec(5, lim({ inflated_volume_max_turnover: 2 })), [...five.slice(0, 4).map((o) => ({ ...o, volume_text: "1", depth_text: "1" })), ob(4, 104, { volume_text, depth_text })]).flags.inflated_volume;
  check("volume: a negative volume or depth is not a measurement, so that print is unchecked", [neg("-5", "1"), neg("5", "-1")].every((f) => f.state === "partial" && f.points_checked === 4 && f.points_unchecked === 1), neg("-5", "1"));
  check("cross-source: a rule that needs no agreeing source is refused", configProblems(lim({ cross_source_min_agreeing: 0 }).config).join() === "bad_limit:cross_source_min_agreeing");

  const late = [...five.slice(0, 4), ob(4, 104), ob(4, 50, { observed_at: "soon", observation_id: "obs:lost" })];
  const l = buildReturnSeries(spec(5), late), lin = seriesLineage(l);
  check("a primary print with no readable time is counted and listed, not dropped without a word",
    lin.excluded.reasons.unreadable_time === 1 && lin.excluded_observation_ids.some((x) => x.observation_id === "obs:lost" && x.reasons.join() === "unreadable_time"), lin);
  const f = seriesFeature("max_drawdown", l, { metric_key: "m", computed_at: at(9) }).feature;
  check("…and the feature is partial, naming it", f.status === "partial" && f.missingness.some((m) => m.reason === "unreadable_time" && m.count === 1), f);
  let threw = 0; for (const g of [() => { l.state = "sufficient"; }, () => { l.returns.push({ log_return: 0 }); }, () => { l.points[0].value = 1; }, () => { l.flags.thin_liquidity.state = "evaluated"; }]) try { g(); } catch { threw++; }
  check("a built series cannot be changed before a feature reads it", threw === 4, threw);
}

const failed = results.filter((r) => !r.ok);
console.log(`\nreturn-series: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
