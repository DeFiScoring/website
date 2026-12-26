// Independent oracles and property tests for the portfolio calculations
// (#849, #850, #851): loan-health.js, flow-reconcile.js, model-compare.js; and
// the lending cohort study (#794), against scripts/oracle/cohort_study_oracle.py.
//
// The oracle works in exact fractions (a pair of BigInts) and shares no code
// with the modules, which use 18-place fixed point. Cases come from a seeded
// generator, so a failure prints a seed that reproduces it. All data invented.
//
// Standalone: node --import ./test/lib/net-guard.mjs test/quant-oracles.mjs
import * as L from "../worker/lib/loan-health.js";
import { reconcile, netPnl } from "../worker/lib/flow-reconcile.js";
import * as C from "../worker/lib/model-compare.js";
import * as CS from "../worker/lib/lending/cohort-study.js";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dec, fixedHealth } from "../assets/js/pro/canon.js";
import { healthFactor } from "../worker/lib/correction-cases.js";
import { stressedHealthFactor } from "../worker/lib/ratings-v2.js";
import { classifyHealth } from "../worker/lib/risk/scenario-inputs.js";
import { healthText } from "../worker/lib/health-text.js";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 900)));
}

/* ---------- exact fractions ---------- */
const gcd = (a, b) => { a = a < 0n ? -a : a; while (b) [a, b] = [b, a % b]; return a || 1n; };
const q = (n, d = 1n) => { if (d < 0n) { n = -n; d = -d; } const g = gcd(n, d); return [n / g, d / g]; };
const Q = (s) => { const [, sign, i, f = ""] = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s); return q(BigInt(sign + i + f), 10n ** BigInt(f.length)); };
const add = (a, b) => q(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
const neg = (a) => [-a[0], a[1]];
const sub = (a, b) => add(a, neg(b));
const mul = (a, b) => q(a[0] * b[0], a[1] * b[1]);
const div = (a, b) => q(a[0] * b[1], a[1] * b[0]);
const cmp = (a, b) => { const x = a[0] * b[1] - b[0] * a[1]; return x > 0n ? 1 : x < 0n ? -1 : 0; };
const ZERO = q(0n), ONE = q(1n);
const sum = (xs) => xs.reduce(add, ZERO);
/** |shown − exact| ≤ one unit in the last shown place. */
const near = (shown, exact) => { const p = (shown.split(".")[1] ?? "").length, d = sub(Q(shown), exact); return cmp(d[0] < 0n ? neg(d) : d, q(1n, 10n ** BigInt(p))) <= 0; };

/* ---------- seeded generator ---------- */
function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const int = (r, a, b) => a + Math.floor(r() * (b - a + 1));
const pick = (r, xs) => xs[int(r, 0, xs.length - 1)];
const shuffle = (r, xs) => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = int(r, 0, i); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const amount = (r, places = pick(r, [0, 2, 6, 18]), max = pick(r, [3, 6, 9])) => {
  const i = String(int(r, 0, 10 ** max)), f = Array.from({ length: places }, () => int(r, 0, 9)).join("");
  return places ? `${i}.${f}` : i;
};
function property(name, runs, body) {
  for (let seed = 1; seed <= runs; seed++) {
    let bad;
    try { bad = body(rng(seed)); } catch (e) { bad = { threw: e.message }; }
    if (bad) return check(`${name} (${runs} cases)`, false, { seed, ...bad });
  }
  check(`${name} (${runs} cases)`, true);
}

/* ---------- loans (#850) ---------- */
const TH = ["0.5", "0.75", "0.8", "0.825", "1"];
function loans(r) {
  const out = [], owners = ["a", "b", "c"].slice(0, int(r, 1, 3));
  let id = 0;
  for (const acct of owners) for (const market of r() < 0.5 ? [null] : ["m1", "m2"]) {
    const base = { account_id: acct, protocol: "lend", scope: market ? "market" : "account", ...(market ? { market } : {}) };
    for (let i = int(r, 0, 3); i > 0; i--) out.push({ ...base, claim_id: `c${id++}`, side: "collateral", asset_id: pick(r, ["x", "y"]), value_usd: r() < 0.08 ? null : amount(r, 2, 5), threshold: pick(r, TH) });
    for (let i = int(r, 0, 2); i > 0; i--) out.push({ ...base, claim_id: `c${id++}`, side: "debt", asset_id: pick(r, ["u", "v"]), value_usd: r() < 0.08 ? null : amount(r, 2, 5) });
  }
  return out;
}
const scopeOf = (p) => `lend|${p.account_id}|${p.market ? "market:" + p.market : "account"}`;
function oracleLoans(ps, shock = {}) {
  const by = new Map();
  for (const p of ps) { const k = scopeOf(p); if (!by.has(k)) by.set(k, []); by.get(k).push(p); }
  return new Map([...by].map(([k, rows]) => {
    const priced = rows.filter((p) => p.value_usd !== null), v = (p) => mul(Q(p.value_usd), add(ONE, Q(shock[p.asset_id] ?? "0")));
    const w = sum(priced.filter((p) => p.side === "collateral").map((p) => mul(v(p), Q(p.threshold)))), d = sum(priced.filter((p) => p.side === "debt").map(v));
    const state = priced.length !== rows.length ? "unknown" : d[0] === 0n ? "no_debt" : ["breached", "at_threshold", "healthy"][cmp(w, d) + 1];
    return [k, { w, d, state }];
  }));
}
property("loans: state, health factor, debt, deficit and buffer match the oracle, shocked or not", 1500, (r) => {
  const ps = loans(r), shock = r() < 0.5 ? {} : { x: pick(r, ["-0.15", "-0.5", "-1", "0.2"]), u: pick(r, ["0", "0.1", "-0.05"]) };
  const want = oracleLoans(ps, shock), got = L.portfolioLoans(shuffle(r, ps), { shock });
  if (got.scopes.length !== want.size) return { scopes: got.scopes.length, want: want.size };
  for (const s of got.scopes) {
    const o = want.get(s.scope);
    if (s.state !== o.state || !near(s.known_debt_usd, o.d) || !near(s.weighted_collateral_usd, o.w)) return { s, state: o.state };
    const judged = ["breached", "at_threshold", "healthy"].includes(o.state);
    if ((s.health_factor !== null) !== judged || (judged && !near(s.health_factor, div(o.w, o.d)))) return { s };
    if (o.state === "breached" && !near(s.deficit_usd, sub(o.d, o.w))) return { s };
    if (o.state === "healthy" && !near(s.buffer_usd, sub(o.w, o.d))) return { s };
  }
  const breached = [...want].filter(([, o]) => o.state === "breached").map(([k]) => k).sort();
  if (JSON.stringify([...got.breached].sort()) !== JSON.stringify(breached)) return { breached: got.breached, want: breached };
  if (!near(got.known_debt_usd, sum([...want.values()].map((o) => o.d)))) return { total: got.known_debt_usd };
  if ((got.coverage === "incomplete") !== [...want.values()].some((o) => o.state === "unknown")) return { coverage: got.coverage };
  const lead = got.scopes.slice(0, breached.length);
  if (!lead.every((s) => s.state === "breached")) return { rule: "breaches come first" };
  for (let i = 1; i < lead.length; i++) { const [a, b] = [want.get(lead[i - 1].scope), want.get(lead[i].scope)]; if (cmp(div(a.w, a.d), div(b.w, b.d)) > 0) return { rule: "worst first" }; }
});
property("loans: repeating a claim, or changing the order, changes nothing", 400, (r) => {
  const ps = loans(r); if (!ps.length) return;
  const a = L.portfolioLoans(ps), b = L.portfolioLoans([...shuffle(r, ps), pick(r, ps)]);
  if (JSON.stringify({ ...a, duplicate_claims: 0, exposure: 0 }) !== JSON.stringify({ ...b, duplicate_claims: 0, exposure: 0 })) return { a: a.scopes, b: b.scopes };
});
property("loans: another account's collateral never improves a breached one", 400, (r) => {
  const ps = loans(r), before = L.portfolioLoans(ps), extra = { claim_id: "zz", account_id: "z", protocol: "lend", scope: "account", side: "collateral", asset_id: "x", value_usd: "999999999", threshold: "1" };
  const after = L.portfolioLoans([...ps, extra]);
  if (JSON.stringify(before.breached) !== JSON.stringify(after.breached)) return { before: before.breached, after: after.breached };
});
{
  const p = (o) => ({ claim_id: "c", account_id: "a", protocol: "lend", scope: "account", asset_id: "x", side: "collateral", threshold: "1", ...o });
  const s = L.scopeHealth([p({ value_usd: "99.9999" }), p({ claim_id: "d", side: "debt", value_usd: "100" })]).scopes[0];
  check("loans: a breach by 0.0001 is a breach, and its figures say so: 0.9999 and 0.01, not 1.0000 and 0.00", s.state === "breached" && s.health_factor === "0.9999" && s.deficit_usd === "0.01", s);
}

/* ---------- a health factor below 1 never shows as 1 (#850) ---------- */
// Every place that writes one, on loans close to the boundary. The oracle rounds
// the exact fraction half-even; only a breach that would then read 1 differs.
const even = (x, dp) => { const n = x[0] * 10n ** BigInt(dp), d = x[1]; let k = n / d; const t = 2n * (n % d); if (t > d || (t === d && k % 2n)) k++; const s = k.toString().padStart(dp + 1, "0"); return s.slice(0, -dp) + "." + s.slice(-dp); };
const shows = (x, dp) => { const s = even(x, dp); return cmp(x, ONE) < 0 && Number(s) >= 1 ? "0." + "9".repeat(dp) : s; };
const same = (a, b) => a !== null && cmp(Q(a), Q(b)) === 0;
const inline = (file, name) => { const src = readFileSync(new URL(file, import.meta.url), "utf8"), i = src.indexOf(`function ${name}(`); return new Function(`${src.slice(i, src.indexOf("\n  }", i) + 4)}; return ${name};`)(); };
const alertsPage = inline("../assets/js/dashboard-alerts.js", "healthText");
const edge = (r) => {
  const debt = `${int(r, 1, 9999)}.${String(int(r, 0, 99)).padStart(2, "0")}`, off = 10n ** BigInt(int(r, 0, 9)) * BigInt(int(r, -30, 30));
  const n = BigInt(debt.replace(".", "")) * 10n ** 10n + off, s = (n < 0n ? 0n : n).toString().padStart(13, "0");
  return { debt, collateral: `${s.slice(0, -12)}.${s.slice(-12)}` };
};
const seen = new Set();
property("health factor: the loan page, Pro report, stress route, correction, scenario input and position record all show the exact value's rounding, and never 1 for a breach", 3000, (r) => {
  const { debt, collateral } = edge(r), x = div(Q(collateral), Q(debt)), below = cmp(x, ONE) < 0;
  seen.add(cmp(x, ONE)); if (below && Number(even(x, 4)) >= 1) seen.add("would read 1");
  const row = (o) => ({ claim_id: "c", account_id: "a", protocol: "lend", scope: "account", asset_id: "x", side: "collateral", threshold: "1", value_usd: collateral, ...o });
  const page = L.scopeHealth([row(), row({ claim_id: "d", side: "debt", value_usd: debt })]).scopes[0];
  const stored = dec.divBelowOne(collateral, debt, 6);
  const got = {
    page: [page.health_factor, shows(x, 4)],
    stored: [stored, shows(x, 6)],
    correction: [healthFactor({ collateral, threshold: "1", debt }).value, shows(x, 4)],
    stress: [stressedHealthFactor({ collateral_usd: collateral, debt_usd: debt, liquidation_threshold: "1" }, "0").value, shows(x, 4)],
    scenario: [classifyHealth({ collateral_adjusted: collateral, debt }).hf_display, shows(x, 6)],
  };
  for (const [k, [a, b]] of Object.entries(got)) if (!same(a, b)) return { k, a, b, collateral, debt };
  const shown = { ...got, report: [fixedHealth(stored, 4)], score: [healthText(Number(collateral) / Number(debt))], alerts: [alertsPage(Number(collateral) / Number(debt), 1.5)] };
  // A number of 16 digits cannot tell 1 from the nearest values below it, so the plain-number places are held to what they were given.
  for (const [k, [a]] of Object.entries(shown)) if (below && Number(collateral) / Number(debt) < 1 && Number(a) >= 1) return { k, a, collateral, debt };
  if (page.state === "breached" && Number(page.deficit_usd) === 0) return { deficit: page.deficit_usd };
});
check("the cases lie on both sides of the boundary, on it, and where plain rounding would read 1", [-1, 0, 1, "would read 1"].every((k) => seen.has(k)), [...seen]);
check("alerts: 0.997 reads 0.99, a reading just under the rule's own limit stays under it, and others are rounded as before",
  [[0.997, 1.5, "0.99"], [1.4996, 1.5, "1.49"], [1.4996, undefined, "1.50"], [1, 1.5, "1.00"], [1.004, 1.5, "1.00"], [0.29, 1.5, "0.29"]].every(([a, l, b]) => alertsPage(a, l) === b && healthText(a, 2, l) === b));

/* ---------- movements (#849) ---------- */
const MEM = ["0x" + "a1".repeat(20), "0x" + "a2".repeat(20), "0x" + "a3".repeat(20)], OUT = ["0x" + "e1".repeat(20), "0x" + "e2".repeat(20)];
const part = (r, amt) => { const d = 10n ** 18n, whole = Q(amt), k = q(BigInt(int(r, 900, 1000)), 1000n), v = mul(whole, k); const n = (v[0] * d) / v[1]; const s = n.toString().padStart(19, "0"); return s.slice(0, -18) + "." + s.slice(-18); };
function movements(r) {
  return Array.from({ length: int(r, 1, 14) }, (_, i) => {
    const from = pick(r, [...MEM, ...OUT]), to = pick(r, [...MEM, ...OUT]), amt = amount(r);
    const kind = r() < 0.15 ? "fee" : "transfer";
    return { chain: "eip155:1", tx_hash: "0x" + (1000 + i).toString(16), event_index: i, kind, from, to, asset_id: pick(r, ["ast_a", "ast_b"]), amount: amt,
      ...(kind === "transfer" && r() < 0.3 ? { received_amount: part(r, amt) } : {}), ...(kind === "transfer" && r() < 0.6 ? { purpose: MEM.includes(to) ? "deposit" : "withdrawal" } : {}) };
  });
}
const total = (rows, asset, f = "amount") => sum(rows.filter((x) => x.asset_id === asset).map((x) => Q(x[f])));
property("movements: for each asset, what the book gained equals contributions − withdrawals − costs ± what is unresolved", 1500, (r) => {
  const ms = movements(r), out = reconcile({ members: MEM, movements: shuffle(r, ms) });
  if (out.quarantine.length) return { quarantine: out.quarantine };
  for (const asset of ["ast_a", "ast_b"]) {
    // The oracle: walk the raw records and add up what member balances did.
    let gained = ZERO;
    for (const m of ms.filter((x) => x.asset_id === asset)) {
      if (MEM.includes(m.from)) gained = sub(gained, Q(m.amount));
      if (MEM.includes(m.to) && m.kind !== "fee") gained = add(gained, Q(m.received_amount ?? m.amount));
    }
    // An unresolved arrival is listed at the amount sent; take the arrival from its record.
    const byRef = new Map(ms.map((m) => [`${m.chain}:${m.tx_hash}:${m.event_index}`, m]));
    const un = sum(out.unresolved.filter((u) => u.asset_id === asset).map((u) => { const m = byRef.get(u.ref); return u.direction === "in" && m.kind !== "fee" ? Q(m.received_amount ?? m.amount) : u.direction === "out" ? neg(Q(m.amount)) : ZERO; }));
    const said = add(sub(sub(total(out.contributions, asset), total(out.withdrawals, asset)), total(out.costs, asset)), un);
    if (cmp(said, gained) !== 0) return { asset, said: said.map(String), gained: gained.map(String), out };
  }
});
property("movements: delivering any receipt again, in any order, changes no figure", 400, (r) => {
  const ms = movements(r), a = reconcile({ members: MEM, movements: ms }), again = shuffle(r, [...ms, pick(r, ms), pick(r, ms)]), b = reconcile({ members: MEM.map((x) => x.toUpperCase().replace("0X", "0x")), movements: again });
  for (const k of ["internal", "contributions", "withdrawals", "unresolved", "costs", "quarantine"]) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) return { k, a: a[k], b: b[k] };
  if (b.duplicates.length !== 2) return { duplicates: b.duplicates };
});
property("movements: moving assets between members is never a contribution, withdrawal or gain", 400, (r) => {
  const ms = movements(r).map((m) => ({ ...m, kind: "transfer", from: pick(r, MEM), to: pick(r, MEM) }));
  const o = reconcile({ members: MEM, movements: ms });
  if (o.contributions.length || o.withdrawals.length || o.unresolved.length || o.economic.length) return { o };
});
{
  const mv = (o) => ({ chain: "eip155:1", tx_hash: "0x1", event_index: 0, kind: "transfer", from: MEM[0], to: MEM[1], asset_id: "ast_eth", amount: "1.000", ...o });
  const one = (o) => reconcile({ members: MEM, movements: [mv(o)] });
  check("movements: a 0.004 token fee is a cost of 0.004, not 0.00", one({ received_amount: "0.996" }).costs[0].amount === "0.004", one({ received_amount: "0.996" }).costs);
  const dep = one({ from: OUT[0], purpose: "deposit", amount: "100", received_amount: "98" });
  check("movements: a deposit counts what arrived and says what was sent", dep.contributions[0].amount === "98" && dep.contributions[0].sent === "100" && dep.costs.length === 0, dep.contributions);
  check("movements: a deposit that arrives larger than it was sent is quarantined", one({ from: OUT[0], purpose: "deposit", received_amount: "1.1" }).quarantine.length === 1);
  const leg = (i, o) => mv({ tx_hash: "0x5", event_index: i, kind: "swap_leg", route_id: "r", ...o });
  const swap = (recv) => reconcile({ members: MEM, movements: [leg(1, { to: OUT[0], amount: "200" }), leg(2, { from: OUT[0], to: MEM[0], asset_id: "ast_tax", amount: "50", received_amount: recv })] });
  check("movements: a swap into a token with a transfer fee received what arrived", swap("49").economic[0]?.received.amount === "49" && swap("49").legs.some((l) => l.amount === "50"), swap("49").economic);
  check("movements: a swap that received more than the pool sent is quarantined, not booked", swap("51").economic.length === 0 && swap("51").quarantine.length > 0, swap("51"));
}
property("profit: close − start − contributions + withdrawals", 400, (r) => {
  const a = Array.from({ length: 5 }, () => amount(r, 2, 6)), start = "1" + a[0];
  const got = netPnl({ start, close: a[1], contributions: [a[2], a[3]], withdrawals: [a[4]] });
  const want = add(sub(sub(sub(Q(a[1]), Q(start)), Q(a[2])), Q(a[3])), Q(a[4]));
  if (!got.ok || cmp(Q(got.pnl), want) !== 0) return { got, want: want.map(String) };
});

/* ---------- returns (#851) ---------- */
property("linked return: matches the oracle through flows and two currencies with moving rates", 1000, (r) => {
  const ps = []; let start = "1" + amount(r, 2, 4), g = ONE;
  for (let i = int(r, 1, 6); i > 0; i--) {
    const eur = r() < 0.5, end = "1" + amount(r, 2, 4), flow = r() < 0.5 ? "0" : amount(r, 2, 3);
    // Each period opens where the last one closed, in dollars, at a rate that divides it exactly.
    const r0 = eur ? pick(r, ["2", "1.25", "0.5"]) : "1", r1 = eur ? pick(r, ["1.1", "1.25", "0.9"]) : "1";
    const usd = Q(start), local = div(usd, Q(r0)), scaled = (local[0] * 10n ** 18n) / local[1];
    if (cmp(q(scaled, 10n ** 18n), local) !== 0) return;   // not expressible in 18 places: skip
    const t = scaled.toString().padStart(19, "0"), s = t.slice(0, -18) + "." + t.slice(-18);
    ps.push({ start: s, end, flow_after: flow, ...(eur ? { currency: "EUR", fx_start: r0, fx_end: r1 } : {}) });
    g = mul(g, div(mul(Q(end), Q(r1)), usd));
    const next = mul(add(Q(end), Q(flow)), Q(r1)), n = (next[0] * 10n ** 18n) / next[1], u = n.toString().padStart(19, "0");
    start = u.slice(0, -18) + "." + u.slice(-18);
  }
  const got = C.linkedReturn(ps);
  if (!got.ok || !near(got.return_fraction, sub(g, ONE)) || !near(got.return_pct, mul(sub(g, ONE), q(100n)))) return { ps, got, want: Number(g[0] * 10n ** 9n / g[1]) / 1e9 - 1 };
});
{
  const eur = C.linkedReturn([{ start: "100", end: "110", currency: "EUR", fx_start: "1.10", fx_end: "0.99" }]);
  check("linked return: 10% in euros with the euro down 10% is −1% in dollars", eur.return_pct === "-1.0000", eur);
  check("linked return: one rate for a whole period is refused, as is a negative one", !C.linkedReturn([{ start: "100", end: "110", currency: "EUR", fx_end: "1.1" }]).ok && !C.linkedReturn([{ start: "100", end: "110", currency: "EUR", fx_start: "-1", fx_end: "1" }]).ok);
  check("linked return: an unreadable flow is refused, not read as zero", /invalid flow/.test(C.linkedReturn([{ start: "100", end: "110", flow_after: "abc" }, { start: "110", end: "121" }]).reason));
  check("linked return: losing everything is −100%, and nothing at all is refused", C.linkedReturn([{ start: "100", end: "0" }]).return_pct === "-100.0000" && !C.linkedReturn([]).ok);
}

/* ---------- rankings and tails (#851) ---------- */
property("rankings: a reversal is reported for exactly the pairs two metrics order differently", 800, (r) => {
  const subjects = ["a", "b", "c", "d", "e"].slice(0, int(r, 2, 5));
  const col = () => Object.fromEntries(subjects.map((s) => [s, r() < 0.12 ? null : pick(r, ["1", "2", "2.0", "3.5", "10", "-4"])]));
  const res = { leverage: col(), exposure: col() }, got = C.compareRankings(res), want = [];
  for (let i = 0; i < subjects.length; i++) for (let j = i + 1; j < subjects.length; j++) {
    const [x, y] = [subjects[i], subjects[j]], v = [res.leverage[x], res.leverage[y], res.exposure[x], res.exposure[y]];
    if (v.includes(null)) continue;
    if (cmp(Q(v[0]), Q(v[1])) * cmp(Q(v[2]), Q(v[3])) < 0) want.push([x, y].join());
  }
  const pairs = (got.reversals[0]?.pairs ?? []).map((p) => [...p].sort().join()).sort();
  if (JSON.stringify(pairs) !== JSON.stringify(want.sort())) return { res, pairs, want };
  if (got.unranked.leverage.join() !== subjects.filter((s) => res.leverage[s] === null).join()) return { unranked: got.unranked };
  if (got.combined_rank !== null) return { combined: got.combined_rank };
});
check("rankings: values that differ past 16 digits are still ordered", C.compareRankings({ m: { a: "1.0000000000000001", b: "1.0000000000000002" } }).orders.m.join() === "b,a");
{
  const s = Array.from({ length: 300 }, (_, i) => (i - 150) / 1000);
  check("tail: the mean of the worst 29% of 300 uses 87 samples", Math.abs(C.tailMeasure(s, "conditional_tail", 0.29).value - s.slice(0, 87).reduce((a, b) => a + b, 0) / 87) < 1e-15);
  check("tail: a sample that is not a number, a bad share or another metric is refused", !C.tailMeasure([...s, NaN]).ok && !C.tailMeasure([...s, null]).ok && !C.tailMeasure(s, "conditional_tail", 1).ok && !C.tailMeasure(s, "leverage").ok);
}

/* ---------- joint shock (#851) ---------- */
property("shock: sales never exceed the asset's depth, and debt = sold + shortfall, against the oracle", 1200, (r) => {
  const ps = Array.from({ length: int(r, 1, 6) }, (_, i) => ({ id: "p" + i, asset_id: pick(r, ["x", "y", "z"]), debt_asset_id: "u", collateral_units: amount(r, 2, 3), price: amount(r, 2, 2), debt_usd: amount(r, 2, 5), threshold: pick(r, TH) }));
  const shock = { price_shock: { x: pick(r, ["-0.2", "-0.5", "0.1"]) }, debt_shock: { u: pick(r, ["0", "0.25"]) } }, depth = { x: amount(r, 2, 4), y: amount(r, 2, 4) };
  const got = C.jointShock(shuffle(r, ps), { ...shock, depth }), left = { x: Q(depth.x), y: Q(depth.y) };
  if (got.exclusions.length || got.rows.length !== ps.length) return { got };
  for (const p of ps) {
    const row = got.rows.find((x) => x.id === p.id), col = mul(mul(Q(p.collateral_units), Q(p.price)), add(ONE, Q(shock.price_shock[p.asset_id] ?? "0"))), debt = mul(Q(p.debt_usd), add(ONE, Q(shock.debt_shock.u)));
    if (cmp(mul(col, Q(p.threshold)), debt) >= 0) { if (row.driver !== "none" || row.shortfall_usd !== "0.00") return { row }; continue; }
    if (!left[p.asset_id]) { if (row.shortfall_usd !== null || row.liquidated_usd !== null || !/depth unknown/.test(row.reason)) return { row, rule: "unknown depth" }; continue; }
    const want = cmp(col, debt) < 0 ? col : debt, sold = cmp(want, left[p.asset_id]) < 0 ? want : left[p.asset_id];
    left[p.asset_id] = sub(left[p.asset_id], sold);
    if (!near(row.liquidated_usd, sold) || !near(row.shortfall_usd, sub(debt, sold))) return { row };
  }
  for (const a of ["x", "y"]) if (!near(got.depth_remaining[a], left[a]) || left[a][0] < 0n) return { a, got: got.depth_remaining };
});
{
  const p = { id: "1", asset_id: "x", collateral_units: "1", price: "80", debt_usd: "90", threshold: "0.8" };
  const bad = C.jointShock([p], { price_shock: { x: "-2" }, depth: { x: "100" } });
  check("shock: a fall of more than 100% is refused, not a negative sale", bad.rows.length === 0 && /shock/.test(bad.exclusions[0].reason) && bad.depth_remaining.x === "100.00", bad);
  check("shock: a negative price, debt or size, or a threshold over 1, is excluded", ["price", "debt_usd", "collateral_units"].every((k) => C.jointShock([{ ...p, [k]: "-1" }], {}).exclusions.length === 1) && C.jointShock([{ ...p, threshold: "1.2" }], {}).exclusions.length === 1);
  const none = C.jointShock([p], { depth: { x: null } });
  check("shock: depth that was not read stays unknown", none.rows[0].shortfall_usd === null && none.depth_remaining.x === null, none);
  // d is a safe position whose debt grows past its collateral under the shock.
  const d = { ...p, price: "150", debt_asset_id: "e" }, unnamed = { ...d, debt_asset_id: undefined }, e = { debt_shock: { e: "0.5" }, depth: { x: "100" } };
  check("shock: a debt whose asset is not stated is excluded under a debt shock, not called safe", C.jointShock([d], e).rows[0].driver !== "none" && [unnamed, { ...d, debt_asset_id: null }, { ...d, debt_asset_id: "" }].every((x) => {
    const r = C.jointShock([x], e); return r.rows.length === 0 && /debt_asset_id/.test(r.exclusions[0]?.reason) && r.depth_remaining.x === "100.00"; }), C.jointShock([unnamed], e));
  check("shock: the same for a price shock and an unstated collateral asset", /asset_id/.test(C.jointShock([{ ...d, asset_id: undefined }], { price_shock: { x: "-0.5" } }).exclusions[0]?.reason));
  check("shock: an unstated debt asset does not matter without a debt shock or without a debt", [[unnamed, {}], [unnamed, { debt_shock: { e: "0" } }], [{ ...unnamed, debt_usd: "0" }, e]].every(([x, o]) => { const r = C.jointShock([x], o); return r.exclusions.length === 0 && r.rows[0].driver === "none"; }));
  check("shock: depth of zero is a known zero", C.jointShock([p], { depth: { x: "0" } }).rows[0].shortfall_usd === "90.00");
}
{
  const run = (o) => ({ metric: "conditional_tail", snapshot_hash: "s", membership_version: 1, cutoff: 1, price_basis: "p", ...o });
  check("comparison: a horizon neither run states is named, not treated as equal", C.incompatibilities(run(), run()).includes("horizon missing for conditional_tail") && C.incompatibilities(run({ horizon: "1d" }), run({ horizon: "1d" })).length === 0);
}

/* ---------- lending cohort study (#794) ---------- */
// The reference is a separate Python program written from the contract. Times
// fall on half days, so events, windows and the cutoff often coincide.
{
  const DAY = 86400, HALF = DAY / 2;
  const cohort = (r) => {
    const cutoff = 20 * DAY, half = (a, b) => int(r, a, b) * HALF, positions = [], history = [];
    for (let i = int(r, 0, 8); i > 0; i--) {
      const opened_at = half(2, 42);
      const events = Array.from({ length: int(r, 0, 4) }, () => {
        const e = { t: opened_at + half(0, 24), kind: pick(r, ["distress", "distress", "liquidation", "top_up", "repay_full", "migration", "disappeared"]) };
        if (r() < 0.15) e.available_at = e.t + half(0, 20);
        if (e.kind === "liquidation" && r() < 0.8) e.residual_debt = pick(r, ["0", "5", 0, 7, "", -1, null, "1e3", "00"]);
        if (e.kind === "migration" && r() < 0.6) e.destination = "fixture:venue";
        return e;
      });
      const p = { id: `p${int(r, 0, 9)}`, deployment: r() < 0.92 ? "d" : "other", source: r() < 0.92 ? "s" : "other", rights: r() < 0.92 ? "permitted" : pick(r, ["refused", null]), partition: pick(r, ["a", "b"]), opened_at, events };
      if (r() < 0.9) p.observed_until = opened_at + half(0, 40);
      if (r() < 0.1) p.available_at = opened_at + half(0, 30);
      if (r() < 0.4) p.label_revisions = Array.from({ length: int(r, 1, 3) }, () => ({ rev: int(r, 1, 2), at: half(2, 48), label: pick(r, ["l", "m"]), reviewer: pick(r, ["r1", "r2"]) }));
      positions.push(p);
      if (r() < 0.1) positions.push(structuredClone(p));
    }
    if (r() < 0.5) history.push([0, 30 * DAY]);
    else for (let i = int(r, 0, 4); i > 0; i--) { const a = half(0, 40); history.push([a, a + half(0, 20) - (r() < 0.5 ? 1 : 0)]); }
    const failure_thresholds = { min_coverage: pick(r, [0.5, 0.75, 0.95]), max_censored_share: pick(r, [0.2, 0.25, 0.5]), min_population: int(r, 0, 5) };
    return { prereg: { deployment: "d", target_days: 16, cutoff, allowed_data: ["s"], label_maturity_days: 5, failure_thresholds, registered_at: 0, feasibility: "synthetic", historical_feasibility: "synthetic" }, slice: { positions, history } };
  };
  const cases = Array.from({ length: 1500 }, (_, i) => cohort(rng(i + 1)));
  const py = spawnSync("python3", ["-I", fileURLToPath(new URL("../scripts/oracle/cohort_study_oracle.py", import.meta.url))], { input: JSON.stringify(cases), encoding: "utf8", maxBuffer: 1 << 28 });
  check("cohort study: python3 answered every case", py.status === 0, py.stderr || py.error?.message);
  const refs = py.status === 0 ? JSON.parse(py.stdout) : [];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b), by = (o) => Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1));
  const PARTS = {
    "who is counted, and why the others are not": (m, x) => [[m.manifest.population, m.manifest.exclusions.map((e) => [e.id, e.reason]).sort()], [x.population, x.left_out]],
    "every outcome and its time": (m, x) => [m.rows.map((w) => [w.id, w.outcome, w.at ?? null]).sort(), by(x.rows).map(([id, w]) => [id, w.outcome, w.at ?? null])],
    "debt left after a liquidation": (m, x) => [m.rows.map((w) => [w.id, w.residual_debt ?? null]).sort(), by(x.rows).map(([id, w]) => [id, w.residual == null ? null : String(w.residual)])],
    "labels as known at the cutoff and as restated": (m, x) => [m.rows.map((w) => [w.id, w.label_historical, w.label_restated]).sort(), by(x.rows).map(([id, w]) => [id, w.historical, w.restated])],
    "gaps in history and late events": (m, x) => [[m.manifest.gaps.map((g) => [g.from, g.to]), m.manifest.look_ahead_events_excluded], [x.gaps, x.look_ahead_events]],
    "the first and last opening": (m, x) => [[m.manifest.timestamp_bounds.min_opened_at, m.manifest.timestamp_bounds.max_opened_at], x.opened],
    "coverage": (m, x) => [Math.abs(m.manifest.coverage - x.coverage[0] / x.coverage[1]) <= 0.00005 + 1e-12, true],
    "what blocks a claim": (m, x) => [m.verdict.blockers ?? [], x.blockers],
    "the bounds on hidden losses": (m, x) => { const l = m.masked_loss; return [[l.loss_positions, l.residual_debt_positions, l.estimate], [{ lower: x.loss_positions[0], upper: x.loss_positions[1] }, { lower: x.residual_positions[0], upper: x.residual_positions[1] }, x.estimable ? "bounded_by_observation" : "not_estimable"]]; },
  };
  const ran = cases.map((c) => CS.runStudy(CS.preregister(c.prereg), c.slice));
  for (const [name, part] of Object.entries(PARTS)) {
    const at = refs.findIndex((x, i) => { const [got, want] = part(ran[i], x); return !same(got, want); });
    check(`cohort study: ${name} (${cases.length} cases)`, refs.length === cases.length && at < 0, at < 0 ? refs.length : { seed: at + 1, module_then_reference: part(ran[at], refs[at]) });
  }
  // The cases reach every outcome, exclusion and blocker, so agreement is not agreement about nothing.
  const met = (f) => new Set(refs.flatMap(f));
  check("cohort study: the cases reach every outcome, exclusion and blocker", met((x) => Object.keys(x.counts)).size === CS.OUTCOMES.length && met((x) => x.left_out.map((e) => e[1])).size === 7 && met((x) => x.blockers).size === 4, [[...met((x) => x.left_out.map((e) => e[1]))], [...met((x) => x.blockers)]]);
  const watched = (o) => CS.classify({ opened_at: 0, events: [{ kind: "distress", t: 1 }], ...o }, { cutoff: 100 * DAY, label_maturity_days: 5 });
  check("cohort study: a position nobody says was watched long enough is censored", [{}, { observed_until: null }, { observed_until: NaN }].every((o) => watched(o).reason === "observation_end_unknown") && watched({ observed_until: 5 * DAY }).outcome === "economic_distress" && watched({ observed_until: 5 * DAY - 1 }).reason === "label_not_mature");
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
