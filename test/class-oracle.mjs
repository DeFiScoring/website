// Independent calculation oracle for the asset-class risk library (DFS-20261218-S13).
//
// Every case is computed twice: by the library (worker/lib/…) and by
// scripts/oracle/class_oracle.py, a separate Python implementation written
// from the definitions in docs/models/oracles.md. Cases are fixed (positive,
// negative, boundary) plus seeded random ones. A difference fails the test
// unless it is listed in test/fixtures/class-oracle/known-divergences.json;
// a listed divergence that no longer differs also fails, so the register
// cannot go stale.
//
// Tolerance policy (docs/models/oracles.md): exact rationals compare exactly;
// floats compare to 1e-9 relative plus the library's own published rounding.
//
// Implementation evidence only: this is not validation against outcomes and
// it supports no rating, band or threshold.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as CD from "../worker/lib/common-dimensions.js";
import * as SC from "../worker/lib/class-stablecoin.js";
import * as PT from "../worker/lib/class-protocol-token.js";
import * as NA from "../worker/lib/class-native.js";
import * as DV from "../worker/lib/class-derivative.js";
import * as NF from "../worker/lib/class-nft.js";
import * as SL from "../worker/lib/risk/synthetic-leverage.js";
import * as RW from "../worker/lib/class-rwa.js";
import { FIXTURE_PARAMS as RWA_P, AS_OF as RWA_AS_OF, complete as rwaComplete } from "./fixtures/class-rwa/dossiers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED = Number(process.env.ORACLE_SEED || 20261218);
const RANDOM_PER_FN = Number(process.env.ORACLE_RANDOM_PER_FN || 40);
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log("  PASS  " + name); }
  else { failed++; console.log("  FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail).slice(0, 900) : "")); }
}

// ── seeded generator ─────────────────────────────────────────────────────────
function mulberry32(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rnd = mulberry32(SEED);
const ri = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const pick = (xs) => xs[ri(0, xs.length - 1)];
const r2 = (x) => Math.round(x * 100) / 100;
const T0 = Date.parse("2026-06-01T00:00:00Z"), H = 3600e3, D = 86400e3;
const iso = (t) => new Date(t).toISOString();

// ── cases ────────────────────────────────────────────────────────────────────
const cases = [];
const add = (fn, id, args) => cases.push({ id: `${fn}/${id}`, fn, args });

// Liquidity at stated trade sizes (#177): order book and constant-product pool.
const book = [{ price: 99.5, size: 10 }, { price: 99, size: 20 }, { price: 98, size: 50 }];
add("exit_cost_order_book", "three-sizes", { mid: 100, bids: book, ladder: [500, 2000, 5000] });
add("exit_cost_order_book", "boundary-exactly-all-depth", { mid: 100, bids: book, ladder: [995, 2975, 7875] });
add("exit_cost_order_book", "beyond-depth", { mid: 100, bids: book, ladder: [1000, 5000, 100000] });
add("exit_cost_order_book", "neg-two-step-ladder", { mid: 100, bids: book, ladder: [1000, 5000] });
add("exit_cost_order_book", "neg-ladder-not-increasing", { mid: 100, bids: book, ladder: [1000, 1000, 5000] });
add("exit_cost_order_book", "neg-no-bids", { mid: 100, bids: [], ladder: [1, 2, 3] });
add("exit_cost_order_book", "unsorted-and-junk-levels", { mid: 100, bids: [{ price: 98, size: 50 }, { price: -1, size: 5 }, { price: 99.5, size: 10 }, { price: 99, size: 0 }], ladder: [100, 1000, 4000] });
add("exit_cost_order_book", "neg-bid-above-mid", { mid: 100, bids: [{ price: 101, size: 10 }, ...book], ladder: [500, 2000, 5000] });
add("exit_cost_order_book", "boundary-bid-at-mid", { mid: 100, bids: [{ price: 100, size: 10 }], ladder: [500, 999, 1000] });
// Tokens priced far below and far above one quote unit: the size in base units must not decide what counts as filled.
add("exit_cost_order_book", "boundary-tiny-price-all-depth", { mid: 3e-9, bids: [{ price: 2.9e-9, size: 1e13 }, { price: 2.8e-9, size: 7e12 }], ladder: [100, 30000, 51000] });
add("exit_cost_order_book", "boundary-huge-price-no-depth", { mid: 1e15, bids: [{ price: 1e15, size: 1e-15 }], ladder: [1, 10, 900] });
add("exit_cost_constant_product", "fee-0.3pct", { reserve_base: 1000, reserve_quote: 100000, fee: 0.003, ladder: [1000, 10000, 50000] });
add("exit_cost_constant_product", "no-fee", { reserve_base: 1000, reserve_quote: 100000, ladder: [100, 1000, 10000] });
add("exit_cost_constant_product", "neg-fee-one", { reserve_base: 1000, reserve_quote: 100000, fee: 1, ladder: [100, 1000, 10000] });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const mid = r2(50 + rnd() * 100), levels = ri(1, 8), bids = [];
  for (let k = 0; k < levels; k++) bids.push({ price: r2(mid * (1 - rnd() * 0.05)), size: ri(1, 40) });
  const l0 = ri(10, 500); add("exit_cost_order_book", `random-${i}`, { mid, bids, ladder: [l0, l0 * ri(2, 4), l0 * ri(5, 40)] });
  const rb = ri(100, 5000); add("exit_cost_constant_product", `random-${i}`, { reserve_base: rb, reserve_quote: rb * ri(1, 3000), fee: pick([0, 0.0005, 0.003, 0.01]), ladder: [ri(10, 99), ri(100, 999), ri(1000, 99999)] });
}

// Volatility, drawdown and peg deviation (#177, #187, #189).
add("realized_volatility", "daily", { prices: [100, 102, 99, 101, 105, 103], periods_per_year: 365 });
add("realized_volatility", "neg-two-prices", { prices: [100, 101], periods_per_year: 365 });
add("realized_volatility", "neg-zero-price", { prices: [100, 0, 101], periods_per_year: 365 });
for (const ppy of [0, -365]) add("realized_volatility", `neg-periods-${ppy}`, { prices: [100, 102, 99], periods_per_year: ppy });
add("realized_volatility", "extreme-range", { prices: [1e-200, 1e200, 1, 1e-200], periods_per_year: 365 });
add("max_drawdown", "known", { prices: [100, 120, 90, 130, 65, 140] });
add("max_drawdown", "boundary-flat", { prices: [100, 100, 100] });
add("max_drawdown", "boundary-tied-peaks-and-troughs", { prices: [100, 80, 100, 80, 120, 96] });
add("max_drawdown", "monotone-up", { prices: [1, 2, 3, 4] });
add("max_drawdown", "neg-one-price", { prices: [100] });
add("max_peg_deviation", "both-sides", { prices: [1.001, 0.995, 1.004, 0.97], reference_value: 1 });
for (const [id, bad] of [["missing", null], ["negative", -1], ["text", "1.0"]]) add("max_peg_deviation", `neg-price-${id}`, { prices: [1, bad, 0.99], reference_value: 1 });
add("max_peg_deviation", "boundary-price-zero", { prices: [1, 0], reference_value: 1 });
add("max_peg_deviation", "neg-no-reference", { prices: [1], reference_value: 0 });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const n = ri(3, 30), ps = []; let p = ri(50, 150);
  for (let k = 0; k < n; k++) { ps.push(p); p = Math.max(1, p + ri(-15, 15)); }
  add("realized_volatility", `random-${i}`, { prices: ps, periods_per_year: pick([52, 252, 365, 8760]) });
  add("max_drawdown", `random-${i}`, { prices: ps });
  add("max_peg_deviation", `random-${i}`, { prices: ps.map((x) => r2(x / 100 + 0.0) / 1), reference_value: pick([1, 0.5, 2]) });
}

// Concentration (#177): top-N with exclusions.
const holders = [{ address: "a", amount: 500 }, { address: "b", amount: 300 }, { address: "c", amount: 150 }, { address: "d", amount: 50 }, { address: "cex", amount: 9000 }];
add("top_n_share", "custodial-excluded", { balances: holders, n: 2, excluded: [{ address: "cex", reason: "custodial" }] });
add("top_n_share", "redelivery-collapses", { balances: [...holders, { address: "a", amount: 500 }], n: 1, excluded: [{ address: "cex", reason: "custodial" }] });
// The holder whose balance cannot be read may be the largest: no share is given.
for (const [id, bad] of [["missing", null], ["negative", -1], ["text", "900"]]) add("top_n_share", `neg-balance-${id}`, { balances: [{ address: "whale", amount: bad }, ...holders], n: 1, excluded: [] });
add("top_n_share", "unreadable-but-excluded", { balances: [{ address: "cex", amount: null }, ...holders.filter((h) => h.address !== "cex")], n: 1, excluded: [{ address: "cex", reason: "custodial" }] });
add("top_n_share", "zero-balance-is-no-holder", { balances: [{ address: "z", amount: 0 }, ...holders], n: 1, excluded: [] });
add("top_n_share", "neg-conflicting-rows", { balances: [...holders, { address: "a", amount: 400 }], n: 1, excluded: [] });
add("top_n_share", "neg-exclusion-without-reason", { balances: holders, n: 1, excluded: [{ address: "cex" }] });
add("top_n_share", "boundary-n-equals-holders", { balances: holders.slice(0, 4), n: 4, excluded: [] });
add("top_n_share", "neg-too-few", { balances: holders.slice(0, 2), n: 3, excluded: [] });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const pool = ["h1", "h2", "h3", "h4", "h5", "h6", "h7", "h8"], amt = Object.fromEntries(pool.map((h) => [h, ri(1, 1000)]));
  const bal = []; for (let k = 0; k < ri(1, 12); k++) { const h = pick(pool); bal.push({ address: h, amount: amt[h] }); }
  const excluded = rnd() < 0.5 ? [{ address: pick(pool), reason: pick(["custodial", "bridge", "contract", "burn", "issuer_treasury"]) }] : [];
  add("top_n_share", `random-${i}`, { balances: bal, n: ri(1, 4), excluded });
}

// Stablecoin reserve age and collateral ratio (#189).
const asOf = iso(T0);
add("reserve_evidence", "fresh", { as_of: asOf, confidence_age_days: 30, abstain_age_days: 90, attestations: [{ date: iso(T0 - 10 * D), source: "test-attestation-a" }, { date: iso(T0 - 40 * D), source: "test-attestation-b" }] });
add("reserve_evidence", "boundary-exactly-abstain-age", { as_of: asOf, confidence_age_days: 30, abstain_age_days: 90, attestations: [{ date: iso(T0 - 90 * D), source: "test-attestation-a" }] });
add("reserve_evidence", "future-dated-ignored", { as_of: asOf, confidence_age_days: 30, abstain_age_days: 90, attestations: [{ date: iso(T0 + D), source: "test-attestation-a" }, { date: iso(T0 - 100 * D), source: "test-attestation-b" }] });
{
  const lim = { as_of: asOf, confidence_age_days: 30, abstain_age_days: 90 };
  const rep = (source, over = {}, days = 10) => ({ date: iso(T0 - days * D), source, type: "audit", period_end: iso(T0 - 20 * D), scope: "holdings", ...over });
  add("reserve_evidence", "same-date-agree", { ...lim, attestations: [rep("test-b"), rep("test-a")] });
  add("reserve_evidence", "same-date-type-differs", { ...lim, attestations: [rep("test-a"), rep("test-b", { type: "self_reported" })] });
  add("reserve_evidence", "same-date-type-differs-reversed", { ...lim, attestations: [rep("test-b", { type: "self_reported" }), rep("test-a")] });
  add("reserve_evidence", "same-date-scope-differs", { ...lim, attestations: [rep("test-a"), rep("test-b", { scope: undefined })] });
  add("reserve_evidence", "older-difference-is-no-conflict", { ...lim, attestations: [rep("test-a"), rep("test-b", { type: "self_reported" }, 11)] });
  add("reserve_evidence", "conflict-at-exact-abstain-age", { ...lim, attestations: [rep("test-a", {}, 90), rep("test-b", { type: "self_reported" }, 90)] });
  add("reserve_evidence", "conflict-past-abstain-age-is-stale", { ...lim, attestations: [rep("test-a", {}, 91), rep("test-b", { type: "self_reported" }, 91)] });
}
add("reserve_evidence", "neg-unset", { as_of: asOf, confidence_age_days: null, abstain_age_days: 90, attestations: [] });
add("reserve_evidence", "neg-none-dated", { as_of: asOf, confidence_age_days: 30, abstain_age_days: 90, attestations: [{ date: null, source: "test-attestation-a" }] });
add("reserve_evidence", "neg-unsourced", { as_of: asOf, confidence_age_days: 30, abstain_age_days: 90, attestations: [{ date: iso(T0 - D) }] });
add("reserve_evidence", "unsourced-fresh-does-not-hide-stale-sourced", { as_of: asOf, confidence_age_days: 30, abstain_age_days: 90, attestations: [{ date: iso(T0 - D) }, { date: iso(T0 - 100 * D), source: "test-attestation-a" }] });
const win = { start: iso(T0 - 30 * D), end: iso(T0) };
add("collateral_feature", "breach", { window: win, threshold: 1.5, series: [{ t: iso(T0 - 20 * D), ratio: 1.8, source: "s" }, { t: iso(T0 - 10 * D), ratio: 1.4, source: "s" }, { t: iso(T0 - 5 * D), ratio: 1.3, source: "s" }] });
add("collateral_feature", "boundary-at-threshold-is-not-breach", { window: win, threshold: 1.5, series: [{ t: iso(T0 - 1 * D), ratio: 1.5, source: "s" }] });
for (const [name, row] of [["no-ratio", { t: iso(T0 - 2 * D), source: "s" }], ["zero-ratio", { t: iso(T0 - 2 * D), ratio: 0, source: "s" }], ["no-time", { ratio: 1.2, source: "s" }]])
  add("collateral_feature", `neg-unreadable-row-${name}`, { window: win, threshold: 1.5, series: [{ t: iso(T0 - 3 * D), ratio: 1.9, source: "s" }, row] });
add("collateral_feature", "neg-outside-window", { window: win, threshold: 1.5, series: [{ t: iso(T0 + D), ratio: 1.0, source: "s" }] });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const att = []; for (let k = 0; k < ri(0, 4); k++) att.push({ date: iso(T0 - ri(-10, 200) * D), ...(k % 3 !== 2 ? { source: `test-attestation-${k}` } : {}) });
  add("reserve_evidence", `random-${i}`, { as_of: asOf, confidence_age_days: ri(10, 60), abstain_age_days: ri(61, 180), attestations: att });
  const s = []; for (let k = 0; k < ri(0, 8); k++) s.push({ t: iso(T0 - ri(-5, 40) * D - ri(0, 23) * H), ratio: r2(1 + rnd() * 1.5), source: pick(["a", "b"]) });
  add("collateral_feature", `random-${i}`, { window: win, threshold: pick([1.1, 1.3, 1.5]), series: s });
}

// Protocol-token unlocks (#188).
add("unlocked_between", "tranche-and-stream", { from: iso(T0), to: iso(T0 + 30 * D), schedule: [{ t: iso(T0 + 10 * D), amount: 1000 }, { start: iso(T0 - 30 * D), end: iso(T0 + 30 * D), amount: 600 }] });
add("unlocked_between", "boundary-tranche-at-from-excluded-at-to-included", { from: iso(T0), to: iso(T0 + D), schedule: [{ t: iso(T0), amount: 1 }, { t: iso(T0 + D), amount: 2 }] });
add("unlocked_between", "malformed-ignored", { from: iso(T0), to: iso(T0 + D), schedule: [{ amount: 5 }, { t: iso(T0 + H), amount: -1 }, { start: iso(T0 + D), end: iso(T0), amount: 9 }] });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const sch = []; for (let k = 0; k < ri(1, 6); k++) { const a = ri(0, 10000); if (rnd() < 0.5) sch.push({ t: iso(T0 + ri(-20, 60) * D), amount: a }); else { const st = T0 + ri(-60, 60) * D; sch.push({ start: iso(st), end: iso(st + ri(1, 120) * D), amount: a }); } }
  add("unlocked_between", `random-${i}`, { from: iso(T0), to: iso(T0 + ri(1, 90) * D), schedule: sch });
}

// Native assets (#187): operator top share, outage and unobserved hours.
add("native_top_share", "top3", { shares: [0.3, 0.25, 0.2, 0.15, 0.1], n: 3 });
add("native_top_share", "neg-empty", { shares: [], n: 3 });
const W = { from: T0, to: T0 + 30 * D };
const halt = { kind: "halt", start: iso(T0 + D), end: iso(T0 + D + 4 * H) };
add("outage_hours", "one-report", { ...W, incidents: [halt] });
add("outage_hours", "duplicate-report", { ...W, incidents: [halt, { ...halt }] });
add("outage_hours", "overlapping-reports", { ...W, incidents: [halt, { kind: "halt", start: iso(T0 + D + 2 * H), end: iso(T0 + D + 6 * H) }] });
add("outage_hours", "boundary-clipped-to-window", { ...W, incidents: [{ kind: "degraded", start: iso(T0 - 2 * H), end: iso(T0 + 3 * H) }] });
const deg = (a, b) => ({ kind: "degraded", start: iso(T0 + D + a * H), end: iso(T0 + D + b * H) });
add("outage_hours", "halt-inside-degraded-counts-as-halt-only", { ...W, incidents: [halt, deg(-2, 6)] });
add("outage_hours", "degraded-inside-halt-adds-nothing", { ...W, incidents: [halt, deg(1, 3)] });
add("outage_hours", "degraded-partly-overlaps-halt", { ...W, incidents: [deg(2, 9), halt] });
add("outage_hours", "boundary-degraded-starts-as-halt-ends", { ...W, incidents: [halt, deg(4, 7)] });
add("outage_hours", "neg-unknown-kind-ignored", { ...W, incidents: [halt, { ...deg(5, 6), kind: "maintenance" }] });
add("unobserved_hours", "boundary-gap-touching-window-edges", { ...W, gaps: [{ start: iso(T0 - 5 * H), end: iso(T0) }, { start: iso(T0 + 30 * D), end: iso(T0 + 31 * D) }] });
add("unobserved_hours", "overlap-counted-once", { ...W, gaps: [{ start: iso(T0), end: iso(T0 + 5 * H) }, { start: iso(T0 + 3 * H), end: iso(T0 + 8 * H) }] });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const sh = []; for (let k = 0; k < ri(1, 10); k++) sh.push(r2(rnd()));
  add("native_top_share", `random-${i}`, { shares: sh, n: ri(1, 5) });
  // Disjoint within a kind; the two kinds overlap at random.
  const inc = []; for (const kind of ["halt", "degraded"]) { let t = T0 - 2 * D; for (let k = 0; k < ri(0, 4); k++) { t += ri(1, 200) * H; const e = t + ri(1, 48) * H; inc.push({ kind, start: iso(t), end: iso(e) }); t = e; } }
  add("outage_hours", `random-${i}`, { ...W, incidents: inc });
  const gaps = []; for (let k = 0; k < ri(0, 6); k++) { const s = T0 + ri(-48, 700) * H; gaps.push({ start: iso(s), end: iso(s + ri(1, 72) * H) }); }
  add("unobserved_hours", `random-${i}`, { ...W, gaps });
}

// Derivative, LST, LP and bridged positions (#191): exact look-through without double counting.
const E = (kind, from_id, to_id, ratio, extra = {}) => ({ kind, from_id, to_id, ratio, valid_from: iso(T0 - 365 * D), source_ref: "fixture", observed_at: iso(T0 - D), ...extra });
const lst = [E("wraps", "wsteth", "steth", "1.17"), E("receipt_of", "steth", "eth", "1"), E("bridged_from", "wsteth_arb", "wsteth", "1")];
const lim = { max_depth: 6, max_steps: 100000 };
add("attribute_exposure", "wrapped-bridged-chain", { as_of: asOf, limits: lim, edges: lst, holdings: [{ observation_key: "k1", subject_id: "wsteth_arb", amount: "10" }, { observation_key: "k2", subject_id: "eth", amount: "2.5" }] });
add("attribute_exposure", "same-observation-twice-counts-once", { as_of: asOf, limits: lim, edges: lst, holdings: [{ observation_key: "k1", subject_id: "wsteth", amount: "10" }, { observation_key: "k1", subject_id: "wsteth", amount: "10" }] });
add("attribute_exposure", "lp-legs", { as_of: asOf, limits: lim, edges: lst, holdings: [{ observation_key: "lp1", type: "lp", legs: [{ subject_id: "wsteth", amount: "3" }, { subject_id: "usdc", amount: "5000" }] }] });
add("attribute_exposure", "reverse-edge", { as_of: asOf, limits: lim, edges: [E("underlying_of", "dai", "sdai", "0.8")], holdings: [{ observation_key: "k", subject_id: "sdai", amount: "100" }] });
add("attribute_exposure", "neg-loop", { as_of: asOf, limits: lim, edges: [E("wraps", "x", "y", "1"), E("wraps", "y", "x", "1")], holdings: [{ observation_key: "k", subject_id: "x", amount: "1" }] });
add("attribute_exposure", "neg-depth", { as_of: asOf, limits: { max_depth: 2, max_steps: 1000 }, edges: [E("wraps", "a", "b", "1"), E("wraps", "b", "c", "1"), E("wraps", "c", "d", "1")], holdings: [{ observation_key: "k", subject_id: "a", amount: "1" }] });
add("attribute_exposure", "boundary-depth-equal-limit", { as_of: asOf, limits: { max_depth: 3, max_steps: 1000 }, edges: [E("wraps", "a", "b", "1"), E("wraps", "b", "c", "1"), E("wraps", "c", "d", "1")], holdings: [{ observation_key: "k", subject_id: "a", amount: "1" }] });
add("attribute_exposure", "neg-disputed-edge", { as_of: asOf, limits: lim, edges: [E("wraps", "a", "b", "1", { state: "disputed" })], holdings: [{ observation_key: "k", subject_id: "a", amount: "1" }] });
add("attribute_exposure", "neg-unsourced-edge", { as_of: asOf, limits: lim, edges: [E("wraps", "a", "b", "1", { source_ref: null })], holdings: [{ observation_key: "k", subject_id: "a", amount: "1" }] });
add("attribute_exposure", "expired-edge-not-read", { as_of: asOf, limits: lim, edges: [E("wraps", "a", "b", "2", { valid_to: iso(T0 - D) })], holdings: [{ observation_key: "k", subject_id: "a", amount: "1" }] });
add("attribute_exposure", "neg-inexact-amount", { as_of: asOf, limits: lim, edges: [], holdings: [{ observation_key: "k", subject_id: "a", amount: "1." }, { observation_key: "k2", subject_id: "a", amount: 1 }] });
add("cohort_supply", "claims-one-hop", { as_of: asOf, limits: lim, edges: lst, supplies: [{ subject_id: "eth", supply: "120000000" }, { subject_id: "steth", supply: "9000000" }, { subject_id: "wsteth", supply: "3500000" }, { subject_id: "wsteth_arb", supply: "100000" }] });
add("cohort_supply", "neg-claims-exceed-supply", { as_of: asOf, limits: lim, edges: lst, supplies: [{ subject_id: "steth", supply: "1000" }, { subject_id: "wsteth", supply: "1000" }] });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const nodes = ["n0", "n1", "n2", "n3", "n4", "n5", "n6"], edges = [];
  for (let a = 0; a < nodes.length; a++) for (let b = a + 1; b < nodes.length; b++) if (rnd() < 0.25) {
    const ratio = `${ri(1, 3)}.${ri(0, 99)}`;
    edges.push(rnd() < 0.8 ? E(pick(["wraps", "bridged_from", "receipt_of"]), nodes[a], nodes[b], ratio) : E("underlying_of", nodes[b], nodes[a], ratio));
  }
  const hs = []; for (let k = 0; k < ri(1, 6); k++) hs.push(rnd() < 0.2 ? { observation_key: `lp${k}`, type: "lp", legs: [{ subject_id: pick(nodes), amount: `${ri(0, 50)}.${ri(0, 9)}` }, { subject_id: pick(nodes), amount: `${ri(0, 50)}` }] } : { observation_key: `k${ri(0, 4)}`, subject_id: pick(nodes), amount: `${ri(0, 1000)}.${ri(0, 99)}` });
  add("attribute_exposure", `random-${i}`, { as_of: asOf, limits: { max_depth: 6, max_steps: 100000 }, edges, holdings: hs });
  add("cohort_supply", `random-${i}`, { as_of: asOf, limits: { max_depth: 6, max_steps: 100000 }, edges, supplies: nodes.filter(() => rnd() < 0.7).map((s) => ({ subject_id: s, supply: `${ri(1, 100000)}` })) });
}
add("loop_leverage", "ltv-0.75-3-loops", { ltv: 0.75, loops: 3 });
add("loop_leverage", "boundary-zero-loops", { ltv: 0.75, loops: 0 });
add("loop_leverage", "neg-ltv-one", { ltv: 1, loops: 3 });
add("loop_leverage", "neg-fractional-loops", { ltv: 0.5, loops: 1.5 });
add("operator_concentration", "known", { operators: [{ stake: 32 }, { stake: 64 }, { stake: 4 }] });
add("operator_concentration", "neg-zero-stake", { operators: [{ stake: 0 }] });
add("depeg_feature", "run", { threshold: 0.01, series: [{ t: iso(T0), discount: 0 }, { t: iso(T0 + D), discount: 0.02 }, { t: iso(T0 + 3 * D), discount: 0.03 }, { t: iso(T0 + 4 * D), discount: 0.005 }, { t: iso(T0 + 6 * D), discount: 0.02 }] });
add("depeg_feature", "boundary-at-threshold-not-below", { threshold: 0.01, series: [{ t: iso(T0), discount: 0.01 }, { t: iso(T0 + D), discount: 0.01 }] });
add("depeg_feature", "neg-one-point", { threshold: 0.01, series: [{ t: iso(T0), discount: 0.5 }] });
add("depeg_feature", "redelivery-one-distinct-point", { threshold: 0.01, series: [{ t: iso(T0), discount: 0.5 }, { t: iso(T0), discount: 0.5 }] });
add("depeg_feature", "redelivery-with-distinct-points", { threshold: 0.01, series: [{ t: iso(T0), discount: 0.03 }, { t: iso(T0), discount: 0.03 }, { t: iso(T0 + D), discount: 0.02 }] });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  add("loop_leverage", `random-${i}`, { ltv: r2(rnd() * 0.95), loops: ri(0, 12) });
  const ops = []; for (let k = 0; k < ri(1, 8); k++) ops.push({ stake: ri(0, 1000) });
  add("operator_concentration", `random-${i}`, { operators: ops });
  const ser = []; for (let k = 0; k < ri(0, 12); k++) ser.push({ t: iso(T0 + ri(0, 60) * H * 6), discount: Math.round(rnd() * 600) / 10000 });
  add("depeg_feature", `random-${i}`, { threshold: pick([0.005, 0.01, 0.02]), series: ser });
}

// NFT collections (#192): bid depth at item counts, holder share, wash filter.
const lv = [{ price: 2, quantity: 3, order_id: "o1" }, { price: 1.8, quantity: 5 }, { price: 1.5, quantity: 10 }, { price: 9, quantity: 1, token_id: "7" }, { price: 2, quantity: 3, order_id: "o1" }];
add("bid_depth", "collection-bids-only", { levels: lv, quantities: [1, 5, 18, 19] });
add("bid_depth", "neg-no-bids", { levels: [], quantities: [1, 2, 3] });
add("nft_holder_concentration", "escrow-excluded", { balances: [{ holder: "test-holder-a", count: 40, kind: "eoa" }, { holder: "test-holder-b", count: 30 }, { holder: "test-escrow", count: 500, kind: "escrow" }, { holder: "test-staking", count: 30, kind: "staking" }] });
add("nft_holder_concentration", "neg-only-excluded", { balances: [{ holder: "test-bridge", count: 10, kind: "bridge" }] });
add("nft_holder_concentration", "neg-one-holder-two-counts", { balances: [{ holder: "test-holder-a", count: 10 }, { holder: "test-holder-a", count: 12 }, { holder: "test-holder-b", count: 10 }] });
add("nft_holder_concentration", "neg-one-holder-zero-and-nonzero", { balances: [{ holder: "test-holder-a", count: 0 }, { holder: "test-holder-a", count: 12 }, { holder: "test-holder-b", count: 10 }] });
add("nft_holder_concentration", "neg-excluded-holder-two-counts", { balances: [{ holder: "test-escrow", count: 10, kind: "escrow" }, { holder: "test-escrow", count: 12, kind: "escrow" }, { holder: "test-holder-b", count: 10 }] });
add("nft_holder_concentration", "neg-holder-both-excluded-and-countable", { balances: [{ holder: "test-holder-a", count: 10, kind: "escrow" }, { holder: "test-holder-a", count: 10, kind: "eoa" }, { holder: "test-holder-b", count: 10 }] });
add("nft_holder_concentration", "second-source-same-count-once", { balances: [{ holder: "test-holder-a", count: 10, source: "s1" }, { holder: "test-holder-a", count: 10, source: "s2" }, { holder: "test-holder-b", count: 10 }] });
add("nft_holder_concentration", "equal-count-distinct-holders", { balances: [{ holder: "test-holder-a", count: 10 }, { holder: "test-holder-b", count: 10 }] });
add("nft_holder_concentration", "identical-redelivery-collapses", { balances: [{ holder: "test-holder-a", count: 10 }, { count: 10, holder: "test-holder-a" }, { holder: "test-holder-b", count: 10 }, { holder: "test-escrow", count: 50, kind: "escrow" }, { kind: "escrow", count: 50, holder: "test-escrow" }] });
const trades = [
  { t: iso(T0), token_id: "1", price: 10, buyer: "a", seller: "b", venue: "v1", fee: 0.2 },
  { t: iso(T0 + H), token_id: "1", price: 11, buyer: "b", seller: "a", venue: "v1", fee: 0.2 },
  { t: iso(T0 + 2 * H), token_id: "2", price: 5, buyer: "c", seller: "c", venue: "v1", fee: 0.1 },
  { t: iso(T0 + 3 * H), token_id: "3", price: 100, buyer: "d", seller: "e", venue: "v1", fee: 0 },
  { t: iso(T0 + 4 * H), token_id: "4", price: 7, buyer: "f", seller: "g", venue: "rewards", fee: 0.1 },
  { t: iso(T0 + 5 * H), token_id: "5", price: 8, buyer: "h", seller: "i", venue: "v1", fee: 0.1 },
];
add("wash_filter", "each-filter-once", { trades, reward_venues: ["rewards"], zero_fee_min_price: 50, circle_max_sales: 5 });
add("wash_filter", "boundary-zero-fee-at-min-price", { trades: [{ ...trades[3], price: 50 }], reward_venues: [], zero_fee_min_price: 50, circle_max_sales: 5 });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const l = []; for (let k = 0; k < ri(0, 8); k++) l.push({ price: r2(0.1 + rnd() * 5), quantity: ri(1, 6), ...(rnd() < 0.2 ? { token_id: String(ri(1, 9)) } : {}), ...(rnd() < 0.3 ? { order_id: `o${ri(1, 4)}` } : {}) });
  add("bid_depth", `random-${i}`, { levels: l, quantities: [1, ri(2, 10), ri(11, 30)] });
  const b = []; for (let k = 0; k < ri(1, 10); k++) b.push({ holder: `test-holder-${rnd() < 0.08 ? 0 : k}`, count: ri(0, 50), ...(rnd() < 0.3 ? { kind: pick(["escrow", "staking", "bridge", "eoa"]) } : {}) });
  add("nft_holder_concentration", `random-${i}`, { balances: b });
  const tr = []; const ppl = ["a", "b", "c", "d"];
  for (let k = 0; k < ri(1, 10); k++) { const buyer = pick(ppl); tr.push({ t: iso(T0 + ri(0, 20) * H), token_id: String(ri(1, 4)), price: ri(1, 120), buyer, seller: rnd() < 0.1 ? buyer : pick(ppl), venue: pick(["v1", "v2", "rewards"]), fee: pick([0, 0.1, 0.5]) }); }
  add("wash_filter", `random-${i}`, { trades: tr, reward_venues: ["rewards"], zero_fee_min_price: 60, circle_max_sales: ri(2, 6) });
  // One token passed around a few addresses, some records out of order, so that long circles are common.
  const ring = [], who = ["a", "b", "c", "d", "e"].slice(0, ri(3, 5)); let at = pick(who);
  for (let k = 0; k < ri(3, 12); k++) { const to = pick(who.filter((x) => x !== at)); ring.push({ t: iso(T0 + Math.floor(k / 2) * H), token_id: "1", price: ri(1, 120), buyer: to, seller: rnd() < 0.1 ? pick(who) : at, venue: "v1", fee: 0.1 }); at = to; }
  add("wash_filter", `ring-${i}`, { trades: ring.sort(() => rnd() - 0.5), reward_venues: [], zero_fee_min_price: 200, circle_max_sales: ri(2, 6) });
}

// Synthetic margin (#771).
const rules = { venue: "v", margin_mode: "cross", rules_version: "r1", initial_margin: "5000", notional: "100000", retention_rate: "0.10" };
add("transfer_ceiling", "acceptance", { ...rules, balances: [{ id: "b1", amount: "12000" }, { id: "b1", amount: "12000" }] });
add("transfer_ceiling", "boundary-at-requirement", { ...rules, balances: [{ id: "b1", amount: "10000" }] });
add("transfer_ceiling", "neg-conflicting-balance", { ...rules, balances: [{ id: "b1", amount: "12000" }, { id: "b1", amount: "9000" }] });
add("retention_buffer", "acceptance-0.5pct", { notional: "100000", retention_rate: "0.005", remaining_margin: "700" });
add("retention_buffer", "acceptance-0.8pct-unreconciled-rebate", { notional: "100000", retention_rate: "0.008", remaining_margin: "700", rebates: [{ amount: "150", reconciled_receipt: false }] });
const cust = { custodian_claim: "3000", release_delay_days: 1, settlement_due_days: 2 };
add("retention_buffer", "boundary-margin-equals-requirement", { notional: "100000", retention_rate: "0.007", remaining_margin: "700", rebates: [{ amount: "50", reconciled_receipt: "rcpt" }] });
const sm = { underlying_qty: "10", price: "2000", days: 5, margin: "500", ...cust };
add("stress_matched", "acceptance", { ...sm, funding_rate_per_day: "0.001" });
add("stress_matched", "funding-beyond-margin", { ...sm, funding_rate_per_day: "0.01" });
add("stress_matched", "neg-favourable-funding", { ...sm, funding_rate_per_day: "-0.001" });
add("stress_matched", "unmatched-legs", { ...sm, long_qty: "10", short_qty: "9", funding_rate_per_day: "0.001" });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const bal = []; for (let k = 0; k < ri(1, 5); k++) bal.push({ id: `b${k}`, amount: `${ri(0, 20000)}` });
  if (rnd() < 0.3) bal.push({ ...bal[0] });
  add("transfer_ceiling", `random-${i}`, { ...rules, initial_margin: `${ri(0, 9000)}`, retention_rate: `0.0${ri(1, 9)}`, balances: bal });
  add("retention_buffer", `random-${i}`, { notional: `${ri(1000, 200000)}`, retention_rate: `0.00${ri(1, 9)}`, remaining_margin: `${ri(0, 2000)}`, rebates: rnd() < 0.5 ? [{ amount: `${ri(1, 300)}`, reconciled_receipt: rnd() < 0.5 ? "rcpt" : false }] : [] });
  add("stress_matched", `random-${i}`, { ...cust, underlying_qty: `${ri(1, 50)}`, price: `${ri(100, 5000)}`, days: ri(0, 30), margin: `${ri(0, 5000)}`, funding_rate_per_day: `0.000${ri(0, 9)}` });
}

// (pegFeatures and NAV age cases follow)

// Stablecoin peg depth and time beyond tolerance (#189): pegFeatures.
const PM = (m) => iso(T0 + m * 60e3);
const pp = (m, venue, price, quote = "USD") => ({ t: PM(m), venue, quote, price });
const PEG = { reference_currency: "USD", reference_value: 1, tolerance: 0.005, min_venues: 2, max_venue_spread: 0.01, max_age_seconds: 600, window: { start: PM(0), end: PM(120) }, as_of: PM(120) };
const dense = (fn) => { const out = []; for (let m = 0; m <= 120; m += 5) { const v = fn(m); out.push(pp(m, "v1", v), pp(m, "v2", v)); } return out; };
add("peg_features", "within-tolerance", { ...PEG, points: dense(() => 1.001) });
add("peg_features", "recovered-episode", { ...PEG, points: dense((m) => (m >= 30 && m < 50 ? 0.98 : 1)) });
add("peg_features", "unrecovered-at-end", { ...PEG, points: dense((m) => (m >= 100 ? 0.97 : 1)) });
add("peg_features", "boundary-deviation-exactly-at-tolerance", { ...PEG, points: dense(() => 0.995) });
const one = (pts) => pts.flatMap(([m, price]) => [pp(m, "v1", price), pp(m, "v2", price)]);
add("peg_features", "gap-inside-episode", { ...PEG, points: one([[0, 0.98], [60, 1], [70, 1], [80, 1], [90, 1], [100, 1], [110, 1], [120, 1]]) });
add("peg_features", "gap-after-recovery", { ...PEG, points: one([[0, 0.98], [10, 0.98], [20, 1], [80, 1], [90, 1], [100, 1], [110, 1], [120, 1]]) });
add("peg_features", "boundary-spread-exactly-at-limit", { ...PEG, max_venue_spread: 0.1, tolerance: 0.1, points: [pp(0, "v1", 1.1), pp(0, "v2", 1.0)], window: { start: PM(0), end: PM(5) }, as_of: PM(5) });
add("peg_features", "mixed-timestamp-spellings", { ...PEG, points: [{ t: "2026-06-01T00:00:00Z", venue: "v1", quote: "USD", price: 1 }, { t: "2026-06-01T00:00:00.000Z", venue: "v2", quote: "USD", price: 1 }], window: { start: PM(0), end: PM(5) }, as_of: PM(5) });
add("peg_features", "redelivery-same-price-collapses", { ...PEG, points: [pp(0, "v1", 1), pp(0, "v1", 1), pp(0, "v2", 1)], window: { start: PM(0), end: PM(5) }, as_of: PM(5) });
add("peg_features", "neg-same-venue-two-prices", { ...PEG, points: [pp(0, "v1", 1), pp(0, "v1", 0.99), pp(0, "v2", 1)], window: { start: PM(0), end: PM(5) }, as_of: PM(5) });
add("peg_features", "neg-too-few-venues", { ...PEG, min_venues: 3, points: dense(() => 1) });
add("peg_features", "neg-stale", { ...PEG, points: dense(() => 1).filter((p) => p.t <= PM(60)), as_of: PM(120) });
add("peg_features", "neg-parameters-unset", { ...PEG, tolerance: null, points: dense(() => 1) });
add("peg_features", "neg-no-reference", { ...PEG, reference_currency: null, points: dense(() => 1) });
add("peg_features", "neg-quoted-in-other-currency", { ...PEG, points: [pp(0, "v1", 1), pp(0, "v2", 0.92, "EUR")] });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const end = ri(30, 240), pts = [], tol = pick([0.005, 0.01]), venues = ["v1", "v2", "v3"];
  let m = rnd() < 0.3 ? ri(1, 20) : 0, regime = 1;
  while (m <= end) {
    if (rnd() < 0.15) regime = regime === 1 ? pick([0.97, 0.985, 1.02]) : 1;
    for (const v of venues) if (rnd() < 0.8) pts.push(pp(m, v, Math.round((regime + (rnd() - 0.5) * 0.004) * 1e4) / 1e4));
    if (rnd() < 0.05) pts.push(pp(m, "v1", Math.round((regime + 0.003) * 1e4) / 1e4));
    m += rnd() < 0.15 ? ri(10, 60) : ri(1, 8);
  }
  add("peg_features", `random-${i}`, { ...PEG, tolerance: tol, min_venues: ri(1, 2), max_venue_spread: pick([0.003, 0.005, 0.01, 0.02]), max_age_seconds: pick([300, 600, 1800]),
    window: { start: PM(0), end: PM(end) }, as_of: PM(end + (rnd() < 0.15 ? ri(10, 90) : 0)), points: pts });
}

// RWA NAV age against the class limits and the issuer's disclosed frequency (#190).
const RD = (days) => new Date(Date.parse(RWA_AS_OF) - Math.round(days * D)).toISOString();
const navItem = (id, docAge, finding) => ({ id, document_date: RD(docAge), finding: { nav_source: "published_report", ...finding } });
const NAV = { as_of: RWA_AS_OF, limits: RWA_P.nav, nav_total: 1150000 };
add("nav_age", "fresh-daily", { ...NAV, items: [navItem("e_nav", 1, { frequency_days: 1, valuation_at: RD(1) })] });
add("nav_age", "past-confidence-limit", { ...NAV, items: [navItem("e_nav", 5, { frequency_days: 7, valuation_at: RD(5) })] });
add("nav_age", "overdue-vs-disclosed-frequency", { ...NAV, items: [navItem("e_nav", 2.5, { frequency_days: 1, publication_lag_days: 1, valuation_at: RD(2.5) })] });
add("nav_age", "boundary-age-equals-disclosed-bound", { ...NAV, items: [navItem("e_nav", 2, { frequency_days: 1, publication_lag_days: 1, valuation_at: RD(2) })] });
add("nav_age", "past-abstention-limit", { ...NAV, items: [navItem("e_nav", 15, { frequency_days: 30, valuation_at: RD(15) })] });
add("nav_age", "boundary-age-equals-abstention-limit", { ...NAV, items: [navItem("e_nav", 10, { frequency_days: 30, valuation_at: RD(10) })] });
add("nav_age", "boundary-just-past-confidence-limit-by-minutes", { ...NAV, items: [navItem("e_nav", 3 + 5 / 1440, { frequency_days: 7, valuation_at: RD(3 + 5 / 1440) })] });
add("nav_age", "frequency-unstated", { ...NAV, items: [navItem("e_nav", 1, { valuation_at: RD(1) })] });
add("nav_age", "neg-frequency-zero-is-unstated", { ...NAV, items: [navItem("e_nav", 1, { frequency_days: 0, valuation_at: RD(1) })] });
add("nav_age", "valuation-time-defaults-to-document-date", { ...NAV, items: [navItem("e_nav", 4, { frequency_days: 7 })] });
add("nav_age", "latest-document-wins", { ...NAV, items: [navItem("e_a", 12, { frequency_days: 30, valuation_at: RD(12) }), navItem("e_b", 2, { frequency_days: 30, valuation_at: RD(2) })] });
add("nav_age", "neg-same-day-different-findings", { ...NAV, items: [navItem("e_a", 2, { frequency_days: 30, valuation_at: RD(2) }), navItem("e_b", 2, { frequency_days: 30, valuation_at: RD(3) })] });
add("nav_age", "neg-future-document-ignored", { ...NAV, items: [navItem("e_a", -1, { frequency_days: 30, valuation_at: RD(1) }), navItem("e_b", 6, { frequency_days: 30, valuation_at: RD(6) })] });
add("nav_age", "neg-valued-after-evaluation-time", { ...NAV, items: [navItem("e_nav", 1, { frequency_days: 7, valuation_at: RD(-1) })] });
add("nav_age", "boundary-valued-at-evaluation-time", { ...NAV, items: [navItem("e_nav", 0, { frequency_days: 7, valuation_at: RD(0) })] });
add("nav_age", "boundary-valued-one-ms-after", { ...NAV, items: [navItem("e_nav", 0, { frequency_days: 7, valuation_at: RD(-1 / D) })] });
add("nav_age", "neg-conflicting-and-later-dated", { ...NAV, items: [navItem("e_a", 1, { frequency_days: 7, valuation_at: RD(-1) }), navItem("e_b", 1, { frequency_days: 7, valuation_at: RD(1) })] });
add("nav_age", "neg-undocumented", { ...NAV, items: [] });
add("nav_age", "neg-negative-lag-ignored", { ...NAV, items: [navItem("e_nav", 1.5, { frequency_days: 1, publication_lag_days: -1, valuation_at: RD(1.5) })] });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const items = [], n = ri(0, 3), ages = [];
  for (let k = 0; k < n; k++) {
    const docAge = rnd() < 0.25 && ages.length ? ages[0] : ri(0, 20 * 24) / 24;
    ages.push(docAge);
    const f = {};
    if (rnd() < 0.8) f.valuation_at = RD(docAge + ri(-24, 72) / 24);
    const fr = pick([undefined, 1, 7, 30, 0, -1]); if (fr !== undefined) f.frequency_days = fr;
    const lg = pick([undefined, 0, 1, 2.5, -1]); if (lg !== undefined) f.publication_lag_days = lg;
    items.push(navItem(`e_${k}`, docAge, f));
  }
  add("nav_age", `random-${i}`, { ...NAV, items });
}

// The other RWA figures (#190): attestation age, settlement, gates, roles, review cadence and confidence.
const FIG = { as_of: RWA_AS_OF, limits: RWA_P, issuer: "ent_i", custodians: ["ent_c"], attestation: { document_date: RD(20), finding: { type: "attestation", scope: "holdings" } }, settlement: { settlement_days: 2, restricted: false },
  gates: { gate_right: false, recourse: "claim_on_fund_assets" }, gate_events: [], review: { reviewed_at: RD(10), next_review_at: RD(-80), reviewers: ["reviewer_a"] } };
const att = (docAge, f = {}) => ({ attestation: { document_date: RD(docAge), finding: { type: "attestation", scope: "holdings", ...f } } });
const fig = (label, over) => add("rwa_figures", label, { ...FIG, ...over });
fig("complete", {});
fig("boundary-attestation-at-lapse-limit", att(120));
fig("attestation-one-minute-past-lapse", att(120 + 1 / 1440));
fig("attestation-age-runs-from-the-period-end", att(5, { period_end: RD(50) }));
fig("neg-attestation-period-ends-later", att(1, { period_end: RD(-3) }));
fig("neg-attestation-type-unknown-is-most-severe", att(5, { type: "letter" }));
fig("neg-settlement-days-unstated", { settlement: { restricted: true } });
fig("settlement-severity-is-capped", { settlement: { settlement_days: 45, restricted: true } });
fig("boundary-gate-used-at-window-start", { gate_events: [{ t: RD(30) }] });
fig("gate-used-before-the-window", { gate_events: [{ t: RD(30 + 1 / 1440) }] });
fig("neg-gate-event-without-a-time", { gate_events: [{ kind: "redemption_gate" }] });
fig("neg-no-gate-list", { gate_events: null });
fig("same-entity", { custodians: ["ent_c", "ent_i"] });
fig("neg-no-custodian", { custodians: [] });
fig("boundary-review-at-grace-limit", { review: { reviewed_at: RD(100), next_review_at: RD(30), reviewers: ["reviewer_a"] } });
fig("neg-review-recorded-later", { review: { reviewed_at: RD(-1), next_review_at: RD(-80), reviewers: ["reviewer_a"] } });
fig("three-confidence-steps-stop-at-low", { ...att(60, { scope: "partial" }), review: { reviewed_at: RD(100), next_review_at: RD(10), reviewers: ["reviewer_a"] } });
for (let i = 0; i < RANDOM_PER_FN; i++) {
  const maybe = (p, x) => (rnd() < p ? x : {});
  fig(`random-${i}`, {
    ...att(ri(0, 200 * 24) / 24, { type: pick(["audit", "attestation", "self_reported", "letter"]), scope: pick(["holdings", "holdings", "partial", undefined]), ...maybe(0.5, { period_end: RD(ri(-48, 200 * 24) / 24) }) }),
    settlement: { ...maybe(0.9, { settlement_days: ri(-1, 250) / 10 }), ...maybe(0.9, { restricted: rnd() < 0.5 }) },
    gates: { ...maybe(0.9, { gate_right: rnd() < 0.5 }), recourse: pick(["claim_on_fund_assets", "claim_on_issuer", "none", "unclear"]) },
    gate_events: rnd() < 0.1 ? null : Array.from({ length: ri(0, 3) }, () => maybe(0.9, { t: RD(ri(-48, 60 * 24) / 24) })),
    custodians: pick([[], ["ent_c"], ["ent_i"], ["ent_c", "ent_i"]]),
    review: { reviewed_at: RD(ri(-2, 200)), next_review_at: RD(ri(-90, 60)), reviewers: rnd() < 0.1 ? [] : ["reviewer_a"] },
  });
}

// ── library side ─────────────────────────────────────────────────────────────
const MAP_UNRES = { unresolved_loop: "loop", unresolved_depth: "depth", edge_unusable: "edge_unusable" };
const LIB = {
  exit_cost_order_book: (a) => steps(CD.exitCostOrderBook({ bids: a.bids, mid: a.mid }, a.ladder)),
  exit_cost_constant_product: (a) => steps(CD.exitCostConstantProduct(a, a.ladder)),
  realized_volatility: (a) => { const r = CD.realizedVolatility(a.prices, a); return r.state === "assessed" ? { state: r.state, realized_volatility: r.realized_volatility, returns: r.returns } : { state: r.state }; },
  max_drawdown: (a) => { const r = CD.maxDrawdown(a.prices); return r.state === "assessed" ? r : { state: r.state }; },
  max_peg_deviation: (a) => { const r = CD.maxPegDeviation(a.prices, a.reference_value); return r.state === "assessed" ? r : { state: r.state }; },
  top_n_share: (a) => { const r = CD.topNShare(a.balances, { n: a.n, excluded: a.excluded }); return r.state === "assessed" ? { state: r.state, share: r.share, holders: r.holders } : { state: r.state, reason: r.reason }; },
  reserve_evidence: (a) => { const r = SC.reserveEvidence(a.attestations, a); return ["assessed", "stale"].includes(r.state) ? { state: r.state, age_days: r.age_days, confidence_lowered: r.confidence_lowered } : { state: r.state }; },
  collateral_feature: (a) => { const r = SC.collateralFeature(a.series, a); return r.state === "assessed" ? { state: r.state, min_ratio: r.min_ratio, below_threshold: r.below_threshold, first_breach: r.first_breach } : { state: r.state }; },
  unlocked_between: (a) => ({ unlocked: PT.unlockedBetween(PT.unlockTranches(a.schedule).items, Date.parse(a.from), Date.parse(a.to)) }),
  native_top_share: (a) => ({ top_share: NA.topShare(a.shares, a.n) }),
  outage_hours: (a) => NA.outageHours(a.incidents, a),
  unobserved_hours: (a) => ({ hours: NA.unobservedHours(a.gaps, a) }),
  attribute_exposure: (a) => { const r = DV.attributeExposure(a.holdings, DV.lookthroughIndex(a.edges, a.as_of), a.limits); return { state: r.state, exposure: r.exposure, deduplicated: r.deduplicated, unresolved: r.unresolved.map((u) => MAP_UNRES[u.state] || u.state).sort() }; },
  cohort_supply: (a) => { const r = DV.cohortSupply(a.supplies, DV.lookthroughIndex(a.edges, a.as_of), a.limits); return { canonical: r.canonical, claims: r.claims, divergent: r.divergent.map((d) => d.subject_id).sort(), missing: r.unresolved.filter((u) => u.state === "underlying_supply_missing").map((u) => u.subject_id).sort() }; },
  loop_leverage: (a) => ({ leverage: DV.loopLeverage(a.ltv, a.loops) }),
  operator_concentration: (a) => DV.operatorConcentration(a.operators) || { top_share: null },
  depeg_feature: (a) => DV.depegFeature(a.series, a.threshold) || { max_discount: null },
  bid_depth: (a) => ({ steps: NF.bidDepth(a.levels, a.quantities).map((s) => (s.state === "assessed" ? { quantity: s.quantity, state: s.state, value: s.value, avg_price: s.avg_price } : { quantity: s.quantity, state: s.state, fillable: s.fillable })) }),
  nft_holder_concentration: (a) => NF.holderConcentration(a.balances) || { top_share: null },
  wash_filter: (a) => { const r = NF.washFilter(a.trades, a); return { kept: r.kept.length, kept_volume: r.kept.reduce((s, t) => s + t.price, 0), flagged: r.flagged }; },
  transfer_ceiling: (a) => { const r = SL.transferCeiling(a); return r.transfer_ceiling == null ? { state: r.state ?? "assessed", transfer_ceiling: null } : { state: r.state ?? "assessed", equity: r.equity, transfer_ceiling: r.transfer_ceiling }; },
  retention_buffer: (a) => ({ buffer: SL.retentionBuffer(a).buffer }),
  peg_features: (a) => normTimes(SC.pegFeatures(a.points, a)),
  nav_age: (a) => {
    const dossier = rwaComplete("rwa_oracle", { size: { distributed: 1000000, represented: 1200000, nav_total: a.nav_total } },
      (list) => [...list.filter((e) => e.factor !== "nav_valuation"), ...a.items.map((e) => ({ ...e, subject_id: "rwa_oracle", factor: "nav_valuation", document_ref: `synthetic-doc/${e.id}`, source_class: "issuer_filing", reviewers: ["reviewer_a"] }))]);
    const ev = RW.evaluateRwa(dossier, { ...RWA_P, nav: a.limits }, { as_of: a.as_of });
    const dim = ev.dimensions.find((x) => x.key === "nav_valuation");
    return { state: dim.state, nav_age_days: ev.display.nav_age_days, stale_reason: dim.nav_stale_reason, bound_days: dim.nav_disclosure?.bound_days ?? null,
      frequency_unstated: ev.notes.includes("nav_disclosed_frequency_unstated"), confidence_lowered_by_age: ev.notes.includes("nav_age_past_confidence_limit"),
      nav_total: ev.display.size.nav_total, nav_total_withheld: ev.display.nav_total_withheld };
  },
  rwa_figures: (a) => {
    const over = { reserve_attestation: { document_date: a.attestation.document_date, finding: a.attestation.finding }, settlement: { finding: a.settlement }, gates_recourse: { finding: a.gates } };
    const dossier = rwaComplete("rwa_oracle", { entities: { issuer: a.issuer, custodians: a.custodians }, gate_events: a.gate_events, review: a.review }, (list) => list.map((e) => ({ ...e, ...over[e.factor] })));
    const ev = RW.evaluateRwa(dossier, a.limits, { as_of: a.as_of });
    const d = Object.fromEntries(ev.dimensions.map((x) => [x.key, x])), of = (k) => ({ state: d[k].state, severity: d[k].severity ?? null });
    return { attestation: { ...of("reserve_attestation"), age_days: d.reserve_attestation.attestation.age_days }, settlement: of("settlement"), gates: { ...of("gates_recourse"), used_in_window: d.gates_recourse.gate_events_in_window },
      roles: of("issuer_custodian"), subject_state: ev.subject_state, confidence: ev.confidence_level };
  },
  stress_matched: (a) => { const r = SL.stressMatched(a); return { net_directional: r.net_directional, underlying_counted_once: r.underlying_counted_once, funding_cost: r.funding_cost, unavailable_margin: r.unavailable_margin, margin_after_funding: r.margin_after_funding }; },
};
// Times as instants: the library echoes the input spelling, the oracle writes canonical ISO.
function normTimes(r) {
  const t = (x) => (typeof x === "string" ? new Date(x).toISOString() : x);
  const out = { ...r };
  if ("as_of" in out) out.as_of = t(out.as_of);
  if (out.gaps) out.gaps = out.gaps.map((g) => ({ ...g, start: t(g.start), end: t(g.end) }));
  if (out.episodes) out.episodes = out.episodes.map((e) => ({ ...e, start: t(e.start), end: t(e.end) }));
  return out;
}
function steps(r) {
  if (r.state !== "assessed") return { state: r.state, reason: r.reason };
  return { state: r.state, steps: r.steps.map((s) => (s.state === "assessed" ? { notional: s.notional, state: s.state, cost_bps: s.cost_bps } : { notional: s.notional, state: s.state, filled_fraction: s.filled_fraction })) };
}

// ── comparison ───────────────────────────────────────────────────────────────
// Absolute allowance for the library's own published rounding, per function.
const ABS = { exit_cost_order_book: 1e-6, exit_cost_constant_product: 1e-6, top_n_share: 1e-12, max_peg_deviation: 1e-12 };
const babs = (x) => (x < 0n ? -x : x);
const bgcd = (a, b) => { a = babs(a); b = babs(b); while (b) [a, b] = [b, a % b]; return a || 1n; };
function rational(s) {
  if (typeof s !== "string") return null;
  let m = /^(-?\d+)\/(\d+)$/.exec(s);
  if (m) { const n = BigInt(m[1]), d = BigInt(m[2]); const g = bgcd(n, d); return [n / g, d / g]; }
  m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (m) { const f = m[3] || ""; let n = BigInt(m[2] + f) * (m[1] ? -1n : 1n), d = 10n ** BigInt(f.length); const g = bgcd(n, d); return [n / g, d / g]; }
  return null;
}
const ratFloat = ([n, d]) => Number(n) / Number(d);
function same(js, py, abs, where = "") {
  if (js === py) return null;
  if (typeof js === "number" && typeof py === "number") return Math.abs(js - py) <= abs + 1e-9 * Math.max(Math.abs(js), Math.abs(py)) ? null : `${where}: ${js} ≠ ${py}`;
  const rj = rational(js), rp = rational(py);
  if (rj && rp) return rj[0] === rp[0] && rj[1] === rp[1] ? null : `${where}: ${js} ≠ ${py}`;
  if (typeof js === "number" && rp) return same(js, ratFloat(rp), abs, where);
  if (Array.isArray(js) && Array.isArray(py)) {
    if (js.length !== py.length) return `${where}: length ${js.length} ≠ ${py.length}`;
    for (let i = 0; i < js.length; i++) { const d = same(js[i], py[i], abs, `${where}[${i}]`); if (d) return d; }
    return null;
  }
  if (js && py && typeof js === "object" && typeof py === "object") {
    const kj = Object.keys(js).filter((k) => js[k] !== undefined).sort(), kp = Object.keys(py).sort();
    if (kj.join() !== kp.join()) return `${where}: keys [${kj}] ≠ [${kp}]`;
    for (const k of kj) { const d = same(js[k], py[k], abs, `${where}.${k}`); if (d) return d; }
    return null;
  }
  return `${where}: ${JSON.stringify(js)} ≠ ${JSON.stringify(py)}`;
}

// ── run ──────────────────────────────────────────────────────────────────────
const py = spawnSync("python3", [path.join(ROOT, "scripts/oracle/class_oracle.py")], { input: JSON.stringify(cases), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
ok("oracle: python3 ran and answered every case", py.status === 0 && !!py.stdout, py.stderr || py.error?.message);
if (py.status !== 0) { console.log(`\n${passed}/${passed + failed} passed`); process.exit(1); }
const answers = new Map(JSON.parse(py.stdout).map((r) => [r.id, r]));
const known = JSON.parse(readFileSync(path.join(ROOT, "test/fixtures/class-oracle/known-divergences.json"), "utf8")).divergences;
// A register entry names a function and a condition, not a case id, so it
// covers seeded random cases too and does not depend on the seed.
const Qn = (s) => Number(s);
const WHEN = {
  one_balance_id_two_amounts: (a) => a.balances.some((x) => a.balances.some((y) => x.id === y.id && Qn(x.amount) !== Qn(y.amount))),
  funding_exceeds_margin: (a) => Qn(a.short_qty ?? a.underlying_qty) * Qn(a.price) * Qn(a.funding_rate_per_day) * a.days > Qn(a.margin),
  favourable_funding: (a) => Qn(a.funding_rate_per_day) < 0,
  unmatched_legs: (a) => (a.long_qty ?? a.underlying_qty) !== (a.short_qty ?? a.underlying_qty),
  // Decimal spread exactly at the limit at some instant (prices carry at most 4 dp).
  venue_spread_at_limit: (a) => {
    const by = new Map();
    for (const p of a.points) { const k = Date.parse(p.t); if (!by.has(k)) by.set(k, new Map()); const m = by.get(k); if (!m.has(p.venue)) m.set(p.venue, new Set()); m.get(p.venue).add(Math.round(p.price * 1e4)); }
    return [...by.values()].some((m) => { if ([...m.values()].some((x) => x.size > 1) || m.size < a.min_venues) return false; const xs = [...m.values()].map((x) => [...x][0]); return Math.max(...xs) - Math.min(...xs) === Math.round(a.max_venue_spread * (a.reference_value ?? 1) * 1e4); });
  },
  mixed_timestamp_spellings: (a) => a.points.some((p) => a.points.some((q) => p.t !== q.t && Date.parse(p.t) === Date.parse(q.t))),
  // Exact NAV age just above a limit, inside the 2-dp display rounding (0.005 days, about 7 minutes).
  nav_age_within_display_rounding_of_limit: (a) => a.items.some((e) => {
    if (Date.parse(e.document_date) > Date.parse(a.as_of)) return false;
    const age = (Date.parse(a.as_of) - Date.parse(e.finding.valuation_at || e.document_date)) / 86400e3;
    const f = e.finding, lag = Number.isFinite(f.publication_lag_days) && f.publication_lag_days >= 0 ? f.publication_lag_days : 0;
    const limits = [a.limits.confidence_age_days, a.limits.abstain_age_days, ...(Number.isFinite(f.frequency_days) && f.frequency_days > 0 ? [f.frequency_days + lag] : [])];
    return limits.some((L) => age > L && age - L < 0.005);
  }),
};
// A register entry may also scope the divergence to named output fields: the case
// counts as that known divergence only if it agrees once those fields are removed.
function mask(o, fields) {
  const c = JSON.parse(JSON.stringify(o ?? null));
  for (const f of fields || []) {
    const [arr, key] = f.split("[*].");
    if (key && Array.isArray(c?.[arr])) for (const x of c[arr]) if (x) delete x[key];
    else if (!key && c) delete c[f];
  }
  return c;
}
const entryFor = (c, j, p) => known.find((k) => k.fn === c.fn && (!k.when || (WHEN[k.when] && WHEN[k.when](c.args)))
  && (!k.fields || same(mask(j, k.fields), mask(p, k.fields), ABS[c.fn] || 1e-12) === null));
const keyOf = (k) => k.when || `fields:${k.fields.join(",")}`;
const matched = new Map();

const perFn = new Map(), unexpected = [], oracleErrors = [];
for (const c of cases) {
  const p = answers.get(c.id);
  if (!p || p.error) { oracleErrors.push({ id: c.id, error: p?.error || "no answer" }); continue; }
  let j, diff;
  try { j = LIB[c.fn](c.args); diff = same(j, p.out, ABS[c.fn] || 1e-12); }
  catch (e) { diff = `library threw: ${e.message}`; }
  const s = perFn.get(c.fn) || { n: 0, agree: 0, known: 0 };
  s.n++;
  if (!diff) s.agree++;
  else if (entryFor(c, j, p.out)) { s.known++; const k = entryFor(c, j, p.out); matched.set(keyOf(k), (matched.get(keyOf(k)) || 0) + 1); }
  else unexpected.push({ id: c.id, diff, library: j, oracle: p.out });
  perFn.set(c.fn, s);
}
ok("oracle: no oracle errors", oracleErrors.length === 0, oracleErrors.slice(0, 5));
ok(`cases: ${cases.length} (fixed and ${RANDOM_PER_FN} seeded random per function, seed ${SEED}) across ${perFn.size} functions`, cases.length > 25 * RANDOM_PER_FN && perFn.size === Object.keys(LIB).length);
for (const [fn, s] of [...perFn.entries()].sort()) {
  const bad = unexpected.filter((u) => u.id.startsWith(fn + "/"));
  if (process.env.ORACLE_DUMP) for (const u of unexpected.filter((u) => u.id.startsWith(fn + "/"))) console.log("DUMP", u.id, u.diff, JSON.stringify(cases.find((c) => c.id === u.id).args));
  ok(`${fn}: library agrees with the oracle on ${s.agree}/${s.n}` + (s.known ? ` (${s.known} registered divergence${s.known > 1 ? "s" : ""})` : ""), bad.length === 0, bad.slice(0, 3));
}
const stale = known.filter((k) => !matched.has(keyOf(k)));
ok("register: every registered divergence still diverges on at least one case (remove an entry once its fix merges)", stale.length === 0, stale.map(keyOf));
ok("register: every entry names a known condition, a reason, its issue and what resolves it",
  known.every((k) => (k.when ? WHEN[k.when] : Array.isArray(k.fields) && k.fields.length) && k.reason && /^#\d+$/.test(k.issue || "") && /#\d+|claude\//.test(k.resolved_by || "")), known.filter((k) => !WHEN[k.when]).map((k) => k.when));
for (const k of known) console.log(`  NOTE  registered divergence ${k.fn} / ${keyOf(k)}: ${matched.get(keyOf(k)) || 0} case(s); ${k.issue}; resolved by ${k.resolved_by}`);
ok("cases: every function has a negative or boundary case", Object.keys(LIB).every((fn) => cases.some((c) => c.fn === fn && /\/(neg-|boundary-)/.test(c.id))),
  Object.keys(LIB).filter((fn) => !cases.some((c) => c.fn === fn && /\/(neg-|boundary-)/.test(c.id))));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
