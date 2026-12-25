// Independent check of the two live scores (#177, #180): the wallet score
// (300 to 850) and the protocol safety score (0 to 100).
//
// Every case is computed by the served code and by
// scripts/oracle/live_scores_oracle.py, written in Python from methodology.md.
// Both scales are frozen (#180), so a difference that is only a rounding or a
// known limitation is listed below by name and count; anything else fails.
// Synthetic inputs, no network. It does not say the thresholds are right.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeWalletScore } from "../worker/lib/score.js";
import { composeProtocolScore, contractInputs, readLlamaInputs } from "../worker/lib/protocol-score.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 1200)));
}
const NOW = Date.UTC(2026, 0, 15), DAY = 86400_000, WALLET = "0x" + "0".repeat(37) + "177";
const realFetch = globalThis.fetch, realNow = Date.now;

const wallets = [], protocols = [];
const BASE = { lending: [{ collateral: 250, debt: 100, health: 1.6 }], portfolio: { holdings: [600, 500, 400], chains: 1 }, liquidity: [{ count: 1, value: 5000 }], votes: 5, age_days: 400 };
const W = (id, over = {}) => wallets.push({ id, ...BASE, ...over });
const P0 = { age_days: 800, audits: 2, tvl: 1000, market_cap: 1000, change_pct: 0, source: { verified: true, proxy: false } };
const P = (id, over = {}) => protocols.push({ id, ...P0, ...over });

// every threshold, just below, at and just above
const around = (x, d) => [x - d, x, x + d];
for (const h of [1, 1.25, 1.5, 2, 3].flatMap((x) => around(x, 0.0001))) W(`health ${h}`, { lending: [{ collateral: 250, debt: 100, health: h }] });
W("riskiest position counts", { lending: [{ collateral: 9e6, debt: 1, health: 50 }, { collateral: 250, debt: 240, health: 0.99 }] });
W("no debt", { lending: [{ collateral: 250, debt: 0, health: null }] });
W("no lending position", { lending: [] });
W("collateral could not be read", { lending: [{ collateral: 0, debt: 100, health: null }] });
W("borrowed token has no price", { lending: [{ collateral: 0, debt: 100, health: null, unpriced: true }] });
W("borrowed token has no price, liquidatable", { lending: [{ collateral: 0, debt: 100, health: 0.9, unpriced: true }] });
const NOTHING = { lending: [], portfolio: { holdings: [], chains: 0 }, liquidity: [], votes: 0, age_days: "no transaction" };
W("empty portfolio", { portfolio: NOTHING.portfolio });
W("no transaction", { age_days: "no transaction" });
W("every age lookup failed", { age_days: null });
W("nothing found", NOTHING);
W("nothing found, votes unavailable", { ...NOTHING, votes: null });
W("every source down", { ...NOTHING, votes: null, age_days: null });
W("only a vote", { ...NOTHING, votes: 1 });
W("only an old transaction", { ...NOTHING, age_days: 2000 });
W("only a deposit", { ...NOTHING, lending: [{ collateral: 5, debt: 0, health: null }] });
for (const t of [50, 250, 1000, 10000].flatMap((x) => around(x, 0.01))) W(`portfolio ${t}`, { portfolio: { holdings: [t], chains: 1 } });
for (const s of [400, 600, 800, 950].flatMap((x) => around(x, 1))) W(`largest holding ${s} of 1000`, { portfolio: { holdings: [s, (1000 - s) / 2, (1000 - s) / 2], chains: 1 } });
const JUST_OVER = "largest holding 80.04 percent"; // the model card's "Sub-threshold boundary": the penalty compares a rounded share
W(JUST_OVER, { portfolio: { holdings: [1600.8, 199.6, 199.6], chains: 1 } });
for (const n of [1, 2, 3, 4]) W(`${n} chains`, { portfolio: { holdings: [600, 500], chains: n } });
for (const v of [100, 1000, 10000, 50000, 250000].flatMap((x) => around(x, 0.01))) W(`liquidity ${v}`, { liquidity: [{ count: 1, value: v }] });
for (const n of [0, 1, 2, 4, 5, 19, 20]) W(`${n} positions without a value`, { liquidity: [{ count: n, value: null }] });
W("liquidity on two chains", { liquidity: [{ count: 1, value: 200000 }, { count: 1, value: 50000 }] });
for (const n of [null, 0, 1, 4, 5, 24, 25, 99, 100]) W(`votes ${n}`, { votes: n });
for (const d of [30, 180, 365, 1095].flatMap((x) => around(x, 1))) W(`age ${d}`, { age_days: d });
W("lowest possible", { lending: [{ collateral: 1, debt: 1, health: 0 }], portfolio: { holdings: [10], chains: 1 }, votes: 0, age_days: 1, liquidity: [] });
W("highest possible", { lending: [{ collateral: 9, debt: 1, health: 9 }], portfolio: { holdings: [30000, 30000, 30000], chains: 5 }, votes: 500, age_days: 4000, liquidity: [{ count: 1, value: 3e5 }, { count: 1, value: 3e5 }] });
// every combination of pillar values with a rung of its own
for (const h of [0.5, 1.1, 1.3, 1.6, 2.5, 4]) for (const top of [350, 500, 700, 900, 990]) for (const total of [30, 100, 500, 5000, 50000]) for (const v of [50, 500, 5000, 20000, 60000, 300000]) for (const n of [0, 1, 5, 25, 100]) for (const d of [10, 60, 200, 500, 2000]) {
  if ((h * 10 + top + total + v + n + d) % 7 >= 1) continue;
  W(`mix ${h}/${top}/${total}/${v}/${n}/${d}`, { lending: [{ collateral: 250, debt: 100, health: h }], portfolio: { holdings: [top, (1000 - top) / 2, (1000 - top) / 2].map((x) => (x * total) / 1000), chains: 1 + (n % 3) }, liquidity: [{ count: 1, value: v }], votes: n, age_days: d });
}
for (const d of [0, 1, 7, 8, 365, 729, 730, 731]) P(`age ${d}`, { age_days: d });
for (const a of [0, 1, 2, 3]) P(`audits ${a}`, { audits: a });
for (const t of [0, 1, 19, 20, 21, 1000, 1999, 2000, 2001]) P(`tvl ${t} of 1000`, { tvl: t });
P("no market cap", { market_cap: null }); P("no tvl, no market cap", { tvl: 0, market_cap: null });
for (const c of [-50, -20.01, -20, -19.99, -10, -0.2, -0.19, 0, 5]) P(`change ${c}`, { change_pct: c });
for (let m = 0; m < 32; m++) P(`missing ${m.toString(2).padStart(5, "0")}`, { ...(m & 1 && { age_days: null }), ...(m & 2 && { audits: null }), ...(m & 4 && { tvl: null }), ...(m & 8 && { change_pct: null }), ...(m & 16 && { source: null }) });
// 0.4, 0.3 and 0.3 have no exact binary form, so these sums land just under a half and round down. #180 freezes the served values.
const HALVES = new Set();
for (const [tvl, proxy] of [[280, true], [280, false], [680, true], [1080, true], [1480, true], [1880, true]]) {
  const id = `half 1/${50 + tvl / 40}/${proxy ? 0 : 40}`;
  HALVES.add(id); P(id, { age_days: 15, audits: 0, tvl, source: { verified: false, proxy } });
}
for (let d = 0; d <= 730; d += 9) for (const a of [0, 1, 2]) for (const t of [100, 500, 900, 1300, 2500]) for (const c of [-15, -7, -3, 1]) for (const s of [[true, false], [true, true], [false, true]]) P(`mix ${d}/${a}/${t}/${c}/${s}`, { age_days: d, audits: a, tvl: t, change_pct: c, source: { verified: s[0], proxy: s[1] } });

async function servedWallet(w) {
  const defiByChain = [
    ...w.lending.map((p) => (p.debt > 0 && (p.health === null || p.unpriced)
      ? { protocols: [{ protocol: "compound-v3", hasPosition: true, healthFactor: p.health, ...(p.unpriced ? { priced: false, borrowAmount: p.debt } : { borrowUsd: p.debt }) }] } : { protocols: [{ protocol: "aave-v3", hasPosition: true, collateralUsd: p.collateral, debtUsd: p.debt, healthFactor: p.health }] })),
    ...w.liquidity.map((l) => ({ protocols: [{ protocol: "uniswap-v3-lp", activeLpCount: l.count, lpCount: l.count, ...(l.value !== null && { lpValuedCount: l.count, lpValueUsd: l.value }) }] })),
  ];
  const h = w.portfolio.holdings;
  const portfolio = { success: true, portfolioFiat: h.reduce((a, b) => a + b, 0), activeChains: w.portfolio.chains, totalTokens: h.length, chains: [{ tokens: h.map((valueFiat) => ({ valueFiat })) }] };
  const down = () => new Response("down", { status: 503 });
  globalThis.fetch = async (url) => (!/snapshot/.test(String(url?.url ?? url)) ? (w.age_days === null ? down() : Response.json({ status: "0", message: "No transactions found", result: [] }))
    : w.votes === null ? down() : Response.json({ data: { votes: Array.from({ length: w.votes }, (_, i) => ({ id: "v" + i, space: { id: "dao" } })) } }));
  const env = { ETHERSCAN_API_KEY: "stub", DEFI_CACHE: { get: async () => (typeof w.age_days === "number" ? { firstTxAt: NOW - w.age_days * DAY, chain: "ethereum" } : null), put: async () => {} } };
  const r = await computeWalletScore(env, WALLET, { portfolio, defiByChain });
  return { id: w.id, score: r.score, band: r.score_band, reason: r.reason, coverage: r.coverage, raw: r.raw_h_s, adjustments: Object.fromEntries(r.adjustments.map((a) => [a.name, a.delta])), pillars: Object.fromEntries(Object.entries(r.pillars).map(([k, p]) => [k, { value: p.value, real: p.real }])) };
}
function servedProtocol(p) {
  const now = new Date(NOW), date = NOW / 1000;
  // A round starting value, so that the change comes back as the percentage given.
  const body = { name: "x", ...(p.tvl !== null && { currentChainTvls: { Ethereum: p.tvl } }), ...(p.audits !== null && { audits: String(p.audits) }), ...(p.market_cap !== null && { mcap: p.market_cap }),
    ...(p.change_pct !== null && { tvl: [{ date: date - 7 * 86400, totalLiquidityUSD: 10000 }, { date, totalLiquidityUSD: 10000 + p.change_pct * 100 }] }) };
  const read = readLlamaInputs(body, { now });
  const r = composeProtocolScore({ ...read.inputs, ...contractInputs({ primary: "0x1", ageDays: p.age_days, source: p.source, now }) });
  const components = Object.assign({}, ...Object.values(r.pillars).map((x) => Object.fromEntries(Object.entries(x.components).map(([k, c]) => [k, c.points]))));
  return { id: p.id, score: r.score, band: r.band, status: r.status, coverage: r.coverage, components };
}

const run = spawnSync("python3", [path.join(ROOT, "scripts/oracle/live_scores_oracle.py")], { input: JSON.stringify({ wallets, protocols }), encoding: "utf8", maxBuffer: 1 << 28 });
check("the reference ran on every case", run.status === 0, run.stderr);
const reference = run.status === 0 ? JSON.parse(run.stdout) : { wallets: [], protocols: [] };
const same = (a, b, tol = {}) => Object.keys(b).filter((k) => (typeof a[k] === "number" && typeof b[k] === "number" ? Math.abs(a[k] - b[k]) > (tol[k] ?? 1e-9)
  : a[k] && typeof a[k] === "object" ? same(a[k], b[k]).length > 0 || Object.keys(a[k]).length !== Object.keys(b[k]).length : a[k] !== b[k]));
Date.now = () => NOW;
let served;
try { served = { wallets: [], protocols: protocols.map(servedProtocol) }; for (const w of wallets) served.wallets.push(await servedWallet(w)); } finally { globalThis.fetch = realFetch; Date.now = realNow; }
const differences = (kind, rows = served[kind]) => reference[kind].flatMap((r, i) => {
  const keys = same(rows[i], r, { raw: 0.00501 });
  return keys.length ? [{ id: r.id, served: Object.fromEntries(keys.map((k) => [k, rows[i][k]])), reference: Object.fromEntries(keys.map((k) => [k, r[k]])) }] : [];
});
const allWallets = differences("wallets"), w = allWallets.filter((d) => d.id !== JUST_OVER), p = differences("protocols");
check(`wallet score: ${wallets.length} cases agree on score, band, coverage, adjustments and all five pillars`, wallets.length > 3000 && w.length === 0, [w.length, w.slice(0, 5)]);
const over = allWallets.find((d) => d.id === JUST_OVER);
check("known: at 80.04% in one holding the served wallet score leaves out the concentration penalty the methodology gives (model card, known limitations)",
  over && over.reference.score - over.served.score === -50 && !("over_concentrated" in over.served.adjustments), over ?? null);
const other = p.filter((d) => !HALVES.has(d.id));
check(`protocol score: ${protocols.length} cases agree on score, band, status, coverage and all six components`, protocols.length > 14000 && other.length === 0, [other.length, other.slice(0, 5)]);
const halves = p.filter((d) => HALVES.has(d.id));
check(`known: at ${HALVES.size} exact halves the served protocol score is one point under the published formula, in the same band`,
  halves.length === HALVES.size && halves.every((d) => Object.keys(d.served).join() === "score" && d.reference.score - d.served.score === 1), halves);
{
  // Those are all of them: every pillar value the two models can produce, in exact integer arithmetic.
  const low = [];
  for (let t = 0; t <= 100; t++) for (let l = 0; l <= 100; l++) for (const s of [0, 40, 60, 100]) {
    if (Math.round([[0.4, t], [0.3, l], [0.3, s]].reduce((sum, [weight, v]) => sum + weight * v, 0)) !== Math.floor((4 * t + 3 * l + 3 * s + 5) / 10)) low.push(`${t}/${l}/${s}`);
  }
  check("no other combination of pillar values rounds differently", low.join() === [...HALVES].map((id) => id.replace("half ", "")).join(), low);
}
for (const reason of ["no_onchain_history", "data_unavailable"]) check(`the wallet cases reach ${reason}`, reference.wallets.some((r) => r.reason === reason));
for (const band of ["poor", "fair", "good", "excellent"]) check(`the wallet cases reach ${band}`, reference.wallets.some((r) => r.band === band));
for (const band of ["red", "yellow", "green", null]) check(`the protocol cases reach ${band ?? "a withheld score"}`, reference.protocols.some((r) => r.band === band));
check("the comparison notices a one-point difference", differences("wallets", served.wallets.map((r) => ({ ...r, score: r.score + 1 }))).length === wallets.length);
console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
