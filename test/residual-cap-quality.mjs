// Residual verification of the capitalization and market-quality contracts:
// #160–#168 and #512, items 1–12 of the S15 residual batch (2026-12-16).
//
// Each check uses the exact values and the rules defined in its issue, on
// synthetic fixtures. The suite runs only modules that are on main. A check
// named "[gap]" records a defect found here; the fix is in this commit and
// the check now asserts the fixed behaviour.
// Standalone: `node test/residual-cap-quality.mjs`.

import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import {
  circulatingCapUsd, sumCaps, compareCaps, CAP_STATUS, OUTPUT_SCALE, ROUNDING, CAP_MATH_VERSION,
} from "../worker/lib/cap-math.js";
import { appendSupply, appendPrice, computeCap, latestSupply } from "../worker/lib/observations.js";
import { buildReturnSeries, seriesVolatility, seriesDrawdown, seriesLineage, FLAGS } from "../worker/lib/return-series.js";
import { nettedSupply, nettedUniverse, REASONS } from "../worker/lib/supply-netting.js";
import { buildSnapshot, replaySnapshot, TIE_POLICY } from "../worker/lib/rank-snapshot.js";
import * as UV from "./fixtures/cap/universe.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail, (k, v) => (typeof v === "bigint" ? String(v) : v))).slice(0, 600)));
}
const throwsType = (fn) => { try { fn(); return false; } catch (e) { return e instanceof TypeError; } };
async function rejectsType(p) { try { await p; return false; } catch (e) { return e instanceof TypeError; } }
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

// Independent oracle: exact product of decimal strings as a { int, scale } pair.
function exactProduct(...decs) {
  let int = 1n, scale = 0;
  for (const s of decs) { const [i, f = ""] = s.split("."); int *= BigInt(i + f); scale += f.length; }
  return { int, scale };
}
function fmtExact({ int, scale }) {
  let s = int.toString().padStart(scale + 1, "0");
  if (scale) s = s.slice(0, -scale) + "." + s.slice(-scale);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

// ── 1. token quantities keep full precision before USD conversion (#163) ─────────
{
  console.log("\n── 1. precision before USD conversion (#163)");
  const base = (2n ** 64n + 1n).toString(); // 18446744073709551617 base units, beyond 2^53 and 2^64
  const r = circulatingCapUsd({ base, decimals: 18 }, { amount: "1.000000000000000001", currency: "USD" });
  const want = exactProduct((2n ** 64n + 1n).toString().replace(/^(\d+)(\d{18})$/, "$1.$2"), "1.000000000000000001");
  check("2^64+1 base units × 1.000000000000000001 USD: exact product equals the BigInt oracle digit for digit",
    r.status === CAP_STATUS.computed && r.exact === fmtExact(want), { got: r.exact, want: fmtExact(want) });
  const fx = circulatingCapUsd({ base: "123456789012345678901234567", decimals: 27 }, { amount: "0.87", currency: "EUR" },
    { base: "EUR", quote: "USD", rate: "1.0842", date: "2026-12-01", kind: "fiat" });
  check("non-USD: supply × price × FX multiplied exactly before rounding (oracle 0.123456789012345678901234567 × 0.87 × 1.0842)",
    fx.exact === fmtExact(exactProduct("0.123456789012345678901234567", "0.87", "1.0842")), fx.exact);
  check("a quantity given as a JavaScript number is refused (2^53+1 cannot be represented)",
    throwsType(() => circulatingCapUsd({ base: 9007199254740993, decimals: 0 }, { amount: "1", currency: "USD" })));
  check("a price given as a JavaScript number is refused", throwsType(() => circulatingCapUsd({ base: "1", decimals: 0 }, { amount: 1.5, currency: "USD" })));
  const src = read("worker/lib/cap-math.js").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  check("cap-math has no Number(), parseFloat, parseInt or Math on amounts", !/\b(Number\(|parseFloat|parseInt|Math\.)/.test(src));
}

// ── 2. where rounding occurs (#163, #165) ─────────────────────────────────────────
{
  console.log("\n── 2. rounding is defined once, at the end (#163)");
  check("constants: 6 decimal places, half-even", OUTPUT_SCALE === 6 && ROUNDING === "half-even");
  const one = (p) => circulatingCapUsd({ base: "1", decimals: 0 }, { amount: p, currency: "USD" });
  check("half-even at the 7th place: 0.0000025 → 0.000002, 0.0000035 → 0.000004, 0.00000251 → 0.000003",
    one("0.0000025").value === "0.000002" && one("0.0000035").value === "0.000004" && one("0.00000251").value === "0.000003");
  const parts = ["0.0000004", "0.0000004", "0.0000004"].map(one);
  const s = sumCaps(parts);
  check("each term rounds to 0.000000, but the sum adds exact values: 0.0000012 → 0.000001 (rounded once)",
    parts.every((p) => p.value === "0.000000") && s.exact === "0.0000012" && s.value === "0.000001", s);
  const fxc = circulatingCapUsd({ base: "3", decimals: 0 }, { amount: "0.3333335", currency: "EUR" },
    { base: "EUR", quote: "USD", rate: "1.0000001", date: "2026-12-01", kind: "fiat" });
  check("FX conversion does not round the intermediate EUR value: 1.0000005 × 1.0000001 = 1.00000060000005 → 1.000001",
    fxc.exact === "1.00000060000005" && fxc.value === "1.000001", fxc);
  const doc = read("docs/data-contracts/capitalization.md");
  check("the contract states internal scale, rounding mode, output precision and the comparison precision",
    /rounded \*\*once\*\*, at the end, using \*\*half-even\*\*/.test(doc) && /6 decimal places/.test(doc) && /Caps are compared on the published value/.test(doc));
  check("the snapshot header carries the tie policy with its comparison precision", /6 decimal places \(half-even\)/.test(TIE_POLICY.compare));
}

// ── 3. formatted values never feed back (#163, #165) ──────────────────────────────
{
  console.log("\n── 3. formatted values never feed back into calculations");
  const fmt = ["1,234.50", "$1.00", "1e3", " 1.0", "1.", "+1", "-1", "0x10", "1_000"];
  const refused = fmt.filter((p) => circulatingCapUsd({ base: "1", decimals: 0 }, { amount: p, currency: "USD" }).status === CAP_STATUS.rejectedInput);
  check("display-formatted prices are rejected inputs, never parsed: " + fmt.join(" | "), refused.length === fmt.length, fmt.filter((f) => !refused.includes(f)));
  check("formatted supply ('1,000', '1e18', '1000.0') is rejected",
    ["1,000", "1e18", "1000.0"].every((b) => circulatingCapUsd({ base: b, decimals: 0 }, { amount: "1", currency: "USD" }).status === CAP_STATUS.rejectedInput));
  const a = circulatingCapUsd({ base: "1", decimals: 0 }, { amount: "0.0000014", currency: "USD" });
  const b = circulatingCapUsd({ base: "1", decimals: 0 }, { amount: "0.0000014", currency: "USD" });
  const viaValue = sumCaps([{ ...a, exact: a.value }, { ...b, exact: b.value }]);
  check("sumCaps adds `exact`, not the published `value`: 2 × 0.0000014 = 0.0000028 → 0.000003 (from values it would be 0.000002)",
    sumCaps([a, b]).value === "0.000003" && viaValue.value === "0.000002");
  let crashed = false, out = null;
  try { out = sumCaps([{ status: "computed", measure: "circulating_market_cap", currency: "USD", value: "1.000000" }]); } catch { crashed = true; }
  check("[gap] a term carrying only a formatted value (no exact) is refused with a reason, not summed from `value` and not a crash",
    !crashed && out?.status === CAP_STATUS.rejectedInput && out.reason === "sum-term-not-exact", { crashed, out });
  const x = circulatingCapUsd({ base: "1", decimals: 0 }, { amount: "2.0000001", currency: "USD" });
  const y = circulatingCapUsd({ base: "1", decimals: 0 }, { amount: "2.0000004", currency: "USD" });
  check("sort keys order by the exact value (2.0000001 < 2.0000004), the published values are equal (2.000000)",
    x.value === y.value && compareCaps(x, y) < 0);
}

// ── 4–5. supply changes: timestamps and corrections (#160, #162) ─────────────────
const db = new D1(path.join(root, "migrations"));
const T = Date.UTC(2026, 11, 1, 12), H = 3_600_000;
const A = { subject_type: "asset", subject_id: "ast_" + "4".repeat(26) };
const B = { subject_type: "asset", subject_id: "ast_" + "5".repeat(26) };
const ev = { evidence_locator: "r2://fixtures/residual/supply.json", evidence_hash: "b".repeat(64) };
const sup = (o) => appendSupply(db, { subject: A, definition: "circulating", decimals: 0, units: "token", attribution: "issuer_reported",
  methodology_ref: "https://issuer.example/supply", source_id: "src:issuer-a", observed_at: T - 2 * H, ingested_at: T - 2 * H + 1000, status: "observed", ...ev, ...o });
{
  console.log("\n── 4. supply changes carry observation and effective timestamps (#160, #162)");
  check("a supply observation without observed_at is refused", await rejectsType(sup({ amount_base: "100", observed_at: undefined })));
  check("a supply observation without ingested_at is refused", await rejectsType(sup({ amount_base: "100", ingested_at: undefined })));
  check("a supply amount given as a number is refused", await rejectsType(sup({ amount_base: 100 })));
  const s1 = await sup({ amount_base: "1000000" });
  const s2 = await sup({ amount_base: "1250000", observed_at: T - H, ingested_at: T - H + 1000 }); // a supply change (mint)
  const p = await appendPrice(db, { subject: A, price: "2", quote_currency: "USD", source_kind: "aggregator", source_id: "src:agg",
    observed_at: T - H / 2, ingested_at: T - H / 2 + 1000, status: "observed", ...ev });
  const before = await latestSupply(db, A, "circulating", { asOf: T - H - 1 });
  const after = await latestSupply(db, A, "circulating", { asOf: T });
  check("as of a time before the change the earlier supply is current; after it the new one", before.obs_id === s1.obs_id && after.obs_id === s2.obs_id, { before: before.obs_id, after: after.obs_id });
  const ingestedLate = await sup({ amount_base: "1300000", observed_at: T - H / 4, ingested_at: T + 6 * H });
  check("a change observed before T but ingested after T is not visible as of T", (await latestSupply(db, A, "circulating", { asOf: T })).obs_id === s2.obs_id);
  const cap = await computeCap(db, { subject: A, effective_at: T, price_obs_id: p.obs_id, supply_obs_id: s2.obs_id }, { now: T + 1000 });
  const row = db.db.prepare("SELECT effective_at, supply_staleness_ms, recorded_at, exact FROM cap_observations WHERE cap_id = ?").get(cap.cap_id);
  check("the cap names its effective time, the supply's age at that time (1 h) and its recording time",
    row.effective_at === T && row.supply_staleness_ms === H && row.recorded_at === T + 1000 && row.exact === "2500000", row);
  const early = await computeCap(db, { subject: A, effective_at: T - H - 1, price_obs_id: p.obs_id, supply_obs_id: s2.obs_id }, { now: T + 2000 });
  check("a cap effective before its supply was observed is withheld (stale-input), not computed", early.status === "withheld" && early.exclusion_reason === "stale-input", early);
  void ingestedLate;

  console.log("\n── 5. supply corrections keep the prior value and source (#162)");
  const c = await sup({ amount_base: "1200000", observed_at: T - H, ingested_at: T + H, supersedes: s2.obs_id, source_id: "src:issuer-a-restated" });
  const prior = db.db.prepare("SELECT amount_base, source_id, observed_at, ingested_at FROM supply_observations WHERE obs_id = ?").get(s2.obs_id);
  check("the corrected row is a new row; the prior keeps its value, source and times", prior.amount_base === "1250000" && prior.source_id === "src:issuer-a" && prior.observed_at === T - H);
  const link = db.db.prepare("SELECT supersedes, source_id FROM supply_observations WHERE obs_id = ?").get(c.obs_id);
  check("the correction names the row it replaces and its own source", link.supersedes === s2.obs_id && link.source_id === "src:issuer-a-restated");
  let upd = false, del = false;
  try { db.db.prepare("UPDATE supply_observations SET amount_base = '1' WHERE obs_id = ?").run(s2.obs_id); } catch { upd = true; }
  try { db.db.prepare("DELETE FROM supply_observations WHERE obs_id = ?").run(s2.obs_id); } catch { del = true; }
  check("the prior row cannot be updated or deleted (append-only triggers)", upd && del);
  check("as of a time before the correction was ingested, the prior value is still the one read",
    (await latestSupply(db, A, "circulating", { asOf: T })).obs_id === s2.obs_id);
  check("after the correction is ingested, the correction is read", (await latestSupply(db, A, "circulating", { asOf: T + 2 * H })).obs_id === ingestedLate.obs_id || (await latestSupply(db, A, "circulating", { asOf: T + 2 * H })).obs_id === c.obs_id);
  const pb = await appendSupply(db, { subject: B, definition: "circulating", decimals: 0, units: "token", attribution: "issuer_reported", methodology_ref: "https://issuer.example/b",
    source_id: "src:issuer-b", observed_at: T - H, ingested_at: T - H + 1000, status: "observed", amount_base: "777", ...ev });
  const crossRejected = await rejectsType(sup({ amount_base: "5", observed_at: T - H, ingested_at: T + H, supersedes: pb.obs_id }));
  check("[gap] a correction cannot supersede another subject's row (it would hide B's supply)", crossRejected && (await latestSupply(db, B, "circulating", { asOf: T + 2 * H })).obs_id === pb.obs_id);
  const defRejected = await rejectsType(sup({ amount_base: "5", definition: "total", observed_at: T - H, ingested_at: T + H, supersedes: s1.obs_id }));
  check("[gap] a correction cannot change the supply definition of the row it supersedes", defRejected);
}

// ── 6–9. market-quality flags and the return-series builder (#512) ─────────────────
const HOUR = 3600;
const t0 = Date.parse("2026-12-01T00:00:00Z");
const at = (i) => new Date(t0 + i * HOUR * 1000).toISOString();
const cfg = (limits) => ({ version: "market-quality-config/residual", change_ref: "fixture:residual-512",
  limits: { repeated_stale_max_repeats: null, thin_liquidity_min_volume: null, inflated_volume_max_turnover: null, cross_source_max_deviation: null, cross_source_min_agreeing: null, min_points: 2, ...limits } });
const obs = (i, v, extra = {}) => ({ observation_id: `o${i}`, subject_id: "ast_X", source_id: "src:p", observed_at: at(i), value_text: v, ...extra });
const spec = (n, limits, extra = {}) => ({ subject_id: "ast_X", primary_source: "src:p", window_start: at(0), window_end: at(n - 1), interval_seconds: HOUR, config: cfg(limits), lifecycle_edges: [], ...extra });
{
  console.log("\n── 6. repeated stale prices vs genuine unchanged prices (#512)");
  const vals = ["1", "1", "1", "1", "1.01"];
  const s = buildReturnSeries(spec(5, { repeated_stale_max_repeats: 2 }), vals.map((v, i) => obs(i, v)));
  check("rule: identical consecutive prints within the allowance (2 repeats) stay used; the third repeat is excluded as repeated_stale",
    s.points.map((p) => p.state).join() === "used,used,used,excluded,used" && s.points[3].flags.includes(FLAGS.REPEATED_STALE), s.points.map((p) => [p.state, p.flags]));
  check("an unchanged price within the allowance yields a zero return, not an exclusion", s.returns.some((r) => r.from === at(0) && r.log_return === 0));
  const unset = buildReturnSeries(spec(5, {}), vals.map((v, i) => obs(i, v)));
  check("with the limit unset the flag is not_evaluated and no unchanged price is called stale or clean",
    unset.flags[FLAGS.REPEATED_STALE].state === "not_evaluated" && unset.points.every((p) => !p.flags.includes(FLAGS.REPEATED_STALE)));
  const reset = buildReturnSeries(spec(6, { repeated_stale_max_repeats: 1 }), [obs(0, "1"), obs(1, "1"), obs(3, "1"), obs(4, "1"), obs(5, "1")]);
  check("a gap ends a repeat run: the count restarts after an outage", reset.points.map((p) => p.state).join() === "used,used,gap,used,used,excluded", reset.points.map((p) => p.state));
  check("stale exclusions are counted in the lineage separately from gaps", seriesLineage(s).excluded.reasons[FLAGS.REPEATED_STALE] === 1 && seriesLineage(s).gaps.intervals === 0);

  console.log("\n── 7. thin prints and outage gaps never make a valid series silently (#512)");
  const thin = buildReturnSeries(spec(4, { thin_liquidity_min_volume: 100 }), [obs(0, "10", { volume_text: "500" }), obs(1, "13", { volume_text: "5" }), obs(2, "10.2", { volume_text: "500" }), obs(3, "10.4", { volume_text: "500" })]);
  check("a thin print (volume 5 < 100) is excluded and no return is computed across it", thin.points[1].state === "excluded" && !thin.returns.some((r) => r.to === at(1) || r.from === at(1)));
  const partial = buildReturnSeries(spec(4, { thin_liquidity_min_volume: 100 }), [obs(0, "10", { volume_text: "500" }), obs(1, "13"), obs(2, "10.2", { volume_text: "500" }), obs(3, "10.4", { volume_text: "500" })]);
  check("[gap] a print with no volume, in a series that has volume, is not passed as liquid: it is marked unchecked and the flag is partial",
    partial.points[1].unchecked?.includes(FLAGS.THIN_LIQUIDITY) && partial.flags[FLAGS.THIN_LIQUIDITY].state === "partial" && partial.flags[FLAGS.THIN_LIQUIDITY].points_unchecked === 1,
    { point: partial.points[1], flag: partial.flags[FLAGS.THIN_LIQUIDITY] });
  const gap = buildReturnSeries(spec(6, { min_points: 4 }), [obs(0, "100"), obs(1, "90"), obs(4, "120"), obs(5, "60")]);
  check("an outage of two intervals is two gap points in one run; no value is carried across it", gap.gaps.length === 1 && gap.gaps[0].intervals === 2 && gap.points.filter((p) => p.state === "gap").every((p) => p.value === null));
  check("only adjacent usable pairs give returns (2 of the 5 pairs)", gap.returns.length === 2 && !gap.returns.some((r) => r.from === at(1) && r.to === at(4)));
  const vol = seriesVolatility(gap, { periods_per_year: 8760 });
  check("volatility over the outage uses the 2 adjacent returns and lists the gap in its lineage", vol.state === "assessed" && vol.returns === 2 && vol.lineage.gaps.intervals === 2);
  const dd = seriesDrawdown(gap);
  check("drawdown measured across the outage is labelled as spanning the gap (peak 120 → trough 60 has none; 100 → 60 would)", dd.state === "assessed" && dd.max_drawdown === 0.5 && dd.peak_at === at(4) && dd.spans_gap === false, dd);
  const across = seriesDrawdown(buildReturnSeries(spec(6, { min_points: 3 }), [obs(0, "100"), obs(1, "100"), obs(4, "40"), obs(5, "41")]));
  check("a drawdown whose peak and trough are separated by a gap says so (spans_gap)", across.spans_gap === true, across);
  const short = buildReturnSeries(spec(6, { min_points: 5 }), [obs(0, "100"), obs(1, "90"), obs(4, "120"), obs(5, "60")]);
  check("below min_points the series is insufficient and features refuse to compute", short.state === "insufficient" && seriesVolatility(short, { periods_per_year: 8760 }).state === "insufficient");
  check("a hand-made series object is refused by the features", throwsType(() => seriesVolatility({ ...gap }, { periods_per_year: 8760 })));

  console.log("\n── 8. redenomination and migration breaks are not market losses (#512)");
  const edge = { id: "edge_redenom", kind: "redenominated_to", from: "ast_X", to: "ast_Y", ratio: "1000", effective_at: at(2) };
  const red = buildReturnSeries({ ...spec(4, {}), lifecycle_edges: [edge] },
    [obs(0, "2000"), obs(1, "2002"), { ...obs(2, "2.002"), subject_id: "ast_Y" }, { ...obs(3, "2.004"), subject_id: "ast_Y" }]);
  const r12 = red.returns.find((r) => r.from === at(1));
  check("1000:1 redenomination at T: the return across T is 0 (2002/1000 = 2.002), not −99.9%", r12 && Math.abs(r12.log_return) < 1e-12, red.returns);
  check("earlier points are adjusted with the ratio and edge id; stored value text is unchanged",
    red.points[0].state === "adjusted" && red.points[0].applied_ratio === "1000" && red.points[0].stored_value_text === "2000" && red.points[0].edge_ids[0] === "edge_redenom");
  const noRatio = buildReturnSeries({ ...spec(4, {}), lifecycle_edges: [{ ...edge, ratio: undefined }] },
    [obs(0, "2000"), obs(1, "2002"), { ...obs(2, "2.002"), subject_id: "ast_Y" }, { ...obs(3, "2.004"), subject_id: "ast_Y" }]);
  check("[gap] a redenomination edge without a ratio is not taken as 1:1 (which would book a −99.9% return); the points before it are excluded",
    !noRatio.returns.some((r) => r.from === at(1) && r.to === at(2)) && noRatio.points[1].state === "excluded" && noRatio.points[1].flags.includes(FLAGS.LIFECYCLE_BREAK), noRatio.returns);
  const badRatio = buildReturnSeries({ ...spec(4, {}), lifecycle_edges: [{ ...edge, ratio: "abc" }] },
    [obs(0, "2000"), obs(1, "2002"), { ...obs(2, "2.002"), subject_id: "ast_Y" }, { ...obs(3, "2.004"), subject_id: "ast_Y" }]);
  check("[gap] a non-numeric ratio never yields NaN values or returns", badRatio.points.every((p) => p.value === null || Number.isFinite(p.value)) && badRatio.returns.every((r) => Number.isFinite(r.log_return)), badRatio.points.map((p) => p.value));
  const mig = buildReturnSeries({ ...spec(4, {}), lifecycle_edges: [{ id: "edge_mig", kind: "migrated_to", from: "ast_X", to: "ast_X2", ratio: "1", effective_at: at(2) }] },
    [obs(0, "5"), obs(1, "5.1"), { ...obs(2, "0.01"), subject_id: "ast_X" }, { ...obs(2, "5.2"), observation_id: "n2", subject_id: "ast_X2" }, { ...obs(3, "5.3"), subject_id: "ast_X2" }]);
  check("migration overlap: the old contract's print after T is excluded (lifecycle_break), the successor's is used",
    mig.points[2].value === 5.2 && mig.points[2].excluded_observations.some((x) => x.reason === FLAGS.LIFECYCLE_BREAK) && !mig.returns.some((r) => r.log_return < -1));
  check("without registry edges the lifecycle flag is not_evaluated, never passed",
    buildReturnSeries({ ...spec(2, {}), lifecycle_edges: undefined }, [obs(0, "1"), obs(1, "1")]).flags[FLAGS.LIFECYCLE_BREAK].state === "not_evaluated");

  console.log("\n── 9. inflated volume is flagged independently from price quality (#512)");
  const inf = buildReturnSeries(spec(3, { inflated_volume_max_turnover: 10 }), [obs(0, "1", { volume_text: "50", depth_text: "10" }), obs(1, "1.1", { volume_text: "500", depth_text: "10" }), obs(2, "1.2", { volume_text: "50", depth_text: "10" })]);
  check("turnover 50 > 10 flags the volume (volume_flags); the price stays used and its returns stay in the series",
    inf.points[1].state === "used" && inf.points[1].volume_flags.includes(FLAGS.INFLATED_VOLUME) && inf.points[1].flags.length === 0 && inf.returns.length === 2);
  check("[gap] inflated-volume points are counted in the lineage (separately from price exclusions)",
    seriesLineage(inf).volume_flags?.[FLAGS.INFLATED_VOLUME] === 1 && !seriesLineage(inf).excluded.reasons[FLAGS.INFLATED_VOLUME], seriesLineage(inf));
  const both = buildReturnSeries(spec(3, { inflated_volume_max_turnover: 10, thin_liquidity_min_volume: 100 }), [obs(0, "1", { volume_text: "500", depth_text: "100" }), obs(1, "1.1", { volume_text: "50", depth_text: "1" }), obs(2, "1.2", { volume_text: "500", depth_text: "100" })]);
  check("thin price and inflated volume on one print are two separate findings", both.points[1].flags.includes(FLAGS.THIN_LIQUIDITY) && both.points[1].volume_flags.includes(FLAGS.INFLATED_VOLUME));
  const noDepth = buildReturnSeries(spec(3, { inflated_volume_max_turnover: 10 }), [obs(0, "1", { volume_text: "50" }), obs(1, "1.1", { volume_text: "500" }), obs(2, "1.2", { volume_text: "50" })]);
  check("with no depth data the inflated-volume flag is not_evaluated (input_unavailable:depth)", noDepth.flags[FLAGS.INFLATED_VOLUME].state === "not_evaluated" && /depth/.test(noDepth.flags[FLAGS.INFLATED_VOLUME].reason));
  const someDepth = buildReturnSeries(spec(3, { inflated_volume_max_turnover: 10 }), [obs(0, "1", { volume_text: "50", depth_text: "10" }), obs(1, "1.1", { volume_text: "500" }), obs(2, "1.2", { volume_text: "50", depth_text: "10" })]);
  check("[gap] a print with volume but no depth is marked unchecked for inflated volume, and the flag is partial",
    someDepth.points[1].unchecked?.includes(FLAGS.INFLATED_VOLUME) && someDepth.flags[FLAGS.INFLATED_VOLUME].state === "partial", { p: someDepth.points[1], f: someDepth.flags[FLAGS.INFLATED_VOLUME] });
}

// ── 10. duplicate-supply exclusions identify the canonical subject (#164) ─────────────
{
  console.log("\n── 10. duplicate-supply exclusions name the canonical subject (#164)");
  const asset = { id: "ast_STB", deployments: [{ id: "dep_STB@eip155:1" }, { id: "dep_STB@eip155:56" }] };
  const rel = [{ kind: "bridged_from", from_id: "dep_STB@eip155:56", to_id: "dep_STB@eip155:1", evidence_locator: "r2://fixtures/bridge.json" }];
  const o = (dep, measure, base) => ({ subject_id: dep, measure, base, decimals: 6, status: "observed", observed_at: Date.UTC(2026, 10, 1) });
  const supplyObs = [o("dep_STB@eip155:1", "circulating", "1000000000000"), o("dep_STB@eip155:56", "circulating", "40000000000"), o("dep_STB@eip155:56", "escrow", "40000000000")];
  const r = nettedSupply(asset, rel, supplyObs);
  const x = r.excluded.find((e) => e.deploymentId === "dep_STB@eip155:56");
  check("the bridged leg is excluded with its reason and amount, counted supply is the native leg only (1,000,000 at 6 dp)",
    r.status === "netted" && x?.reason === REASONS.bridgedLeg && x.supply.base === "40000000000" && r.counted.base === "1000000000000");
  check("[gap] the excluded leg names the canonical subject it duplicates (backed_by) and the evidence for it",
    x?.backed_by === "dep_STB@eip155:1" && x?.evidence === "r2://fixtures/bridge.json", x);
  const wrap = { id: "ast_WSTB", deployments: [{ id: "dep_WSTB@eip155:1" }] };
  const wr = nettedSupply(wrap, [{ kind: "wraps", from_id: "ast_WSTB", to_id: "ast_STB", evidence_locator: "r2://fixtures/wrap.json" }], [o("dep_WSTB@eip155:1", "circulating", "5")], { knownAssets: new Set(["ast_STB", "ast_WSTB"]) });
  check("a wrapper names its canonical asset (representation.of) and stays out of the universe total", wr.representation?.of === "ast_STB" && wr.inUniverseTotal === false);
  const uni = nettedUniverse([asset, wrap], [...rel, { kind: "wraps", from_id: "ast_WSTB", to_id: "ast_STB", evidence_locator: "r2://fixtures/wrap.json" }],
    [...supplyObs, o("dep_WSTB@eip155:1", "circulating", "5")], { ast_STB: { price: { amount: "1", currency: "USD" } }, ast_WSTB: { price: { amount: "1", currency: "USD" } } }, { knownAssets: new Set(["ast_STB", "ast_WSTB"]) });
  const n = uni.notInTotal.find((e) => e.assetId === "ast_WSTB");
  check("[gap] notInTotal names the canonical subject a representation is counted through", n?.counted_via === "ast_STB", n);
}

// ── 11. rank snapshots: ordering precision and ties (#165) ───────────────────────────
const policies = { inclusion: "1.0.0", source: "1.0.0", netting: "1.1.0" };
const iso = (ms) => new Date(ms).toISOString();
const member = (id, price, base = "1000", obsAt = T - H) => ({ subject_type: "asset", subject_id: id, decision: "eligible",
  supply: { base, decimals: 0, observed_at: iso(obsAt) }, price: { amount: price, currency: "USD", observed_at: iso(obsAt) } });
{
  console.log("\n── 11. rank ordering precision and the documented tie behaviour (#165)");
  const mk = (members) => buildSnapshot({ cohort_id: "residual", snapshot_at: iso(T), max_observation_age_s: 86400, policies, crawl: { complete: true }, members });
  const s = await mk([member("ast_b", "2.0000001"), member("ast_a", "2.0000004"), member("ast_c", "2.000002")]);
  const order = s.rows.filter((r) => r.rank).map((r) => `${r.rank}:${r.subject_id}`).join(" ");
  check("caps 2000.0001 and 2000.0004 are equal at 6 dp? no: published values differ at the 4th place, so they order by value",
    order === "1:ast_c 2:ast_a 3:ast_b", order);
  const t = await mk([member("ast_b", "2.0000000001", "1"), member("ast_a", "2.0000000004", "1")]);
  const torder = t.rows.filter((r) => r.rank).map((r) => r.subject_id).join(",");
  check("issue rule (#165): caps equal at the published precision (2.000000) take distinct ranks by subject_id ascending, though the exact values differ",
    torder === "ast_a,ast_b" && t.rows.every((r) => r.cap_value === "2.000000") && t.rows[0].cap_exact !== t.rows[1].cap_exact, t.rows);
  const t2 = await mk([member("ast_a", "2.0000000001", "1"), member("ast_b", "2.0000000004", "1")]);
  check("the tie result does not depend on which subject holds the larger exact value or on member order", t2.rows.filter((r) => r.rank).map((r) => r.subject_id).join(",") === "ast_a,ast_b" && t2.header.content_hash !== t.header.content_hash);
  check("each ranked row keeps the unrounded exact cap beside the published one", t.rows.every((r) => typeof r.cap_exact === "string" && r.cap_exact.startsWith("2.0000000")));
  check("the header states comparison precision, equal-value rule and tiebreak", s.header.tie_policy?.equal_values === "distinct-ranks" && /subject_id/.test(s.header.tie_policy.tiebreak) && /6 decimal places/.test(s.header.tie_policy.compare));
  const big = await mk([member("ast_x", "1", "9007199254740993"), member("ast_y", "1", "9007199254740992")]);
  check("caps beyond 2^53 order exactly (9007199254740993 above 9007199254740992)", big.rows.find((r) => r.rank === 1).subject_id === "ast_x");
}

// ── 12. replay covers same-symbol assets with different identities (#168) ───────────
{
  console.log("\n── 12. replay with two assets sharing one ticker (#168)");
  const eight = UV.scenarios["8-rank-replay"]();
  const tickers = eight.filter((e) => e.type === "name").map((e) => e.payload.value);
  check("[gap, recorded] the #168 scenario-8 replay fixture itself has no shared ticker (covered here instead)", new Set(tickers).size === tickers.length, tickers);
  const dupEvents = UV.scenarios["2-duplicate-ticker"]();
  const dupTickers = dupEvents.filter((e) => e.type === "name").map((e) => [e.payload.subject_id, e.payload.value]);
  check("scenario 2 defines two identities with the ticker DUP", dupTickers.length === 2 && dupTickers.every(([, v]) => v === "DUP") && dupTickers[0][0] !== dupTickers[1][0]);
  const idA = dupTickers[0][0], idB = dupTickers[1][0];
  const input = (pa, pb, at = T) => ({ cohort_id: "residual-dup", snapshot_at: iso(at), max_observation_age_s: 86400, policies, crawl: { complete: true },
    members: [{ ...member(idA, pa, "1000"), inputs: { ticker: "DUP" } }, { ...member(idB, pb, "1000"), inputs: { ticker: "DUP" } }] });
  const pub = await buildSnapshot(input("3.5", "0.02"));
  const rep = await replaySnapshot({ input: input("3.5", "0.02"), header: pub.header, rows: pub.rows });
  check("replaying the archived input reproduces the content hash and the stored rows", rep.match && rep.rebuild_match && rep.rows_consistent === true);
  const rows = Object.fromEntries(pub.rows.map((r) => [r.subject_id, r]));
  check("the two DUP assets keep distinct identities, caps and ranks (3500.000000 rank 1; 20.000000 rank 2)",
    rows[idA].cap_value === "3500.000000" && rows[idB].cap_value === "20.000000" && rows[idA].rank === 1 && rows[idB].rank === 2);
  const swapped = await replaySnapshot({ input: input("0.02", "3.5"), header: pub.header, rows: pub.rows });
  check("a replay that swaps the same-symbol assets' prices (ticker keying) is detected and localized to both rows",
    !swapped.match && swapped.actual !== swapped.expected && swapped.diff.rows.length === 2 &&
    swapped.diff.rows.every((r) => r.change === "changed" && r.fields.includes("rank") && r.fields.includes("cap_value")) &&
    swapped.diff.rows.map((r) => r.subject).sort().join() === [`asset:${idA}`, `asset:${idB}`].sort().join(), swapped.diff);
  const shuffled = await buildSnapshot({ ...input("3.5", "0.02"), members: [...input("3.5", "0.02").members].reverse() });
  check("member order does not change the replayed hash", shuffled.header.content_hash === pub.header.content_hash);
  const merged = await buildSnapshot({ ...input("3.5", "0.02"), members: [input("3.5", "0.02").members[0], { ...input("3.5", "0.02").members[1], subject_id: idA }] }).then(() => false, (e) => e instanceof TypeError);
  check("two members with the same canonical id (a ticker-keyed merge) are refused, not ranked twice", merged);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
