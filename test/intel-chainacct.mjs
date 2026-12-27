/* INT-045 (#1113): blockchain state and protocol accounting.
 * Runs the synthetic fixtures in test/fixtures/intel/chain/ through
 * tools/intel/lib/chainacct.js and requires every invariant's two independent
 * checkers to agree (event replay vs snapshot; look-through vs base census;
 * integer pool arithmetic vs INT-044 exact rationals). Offline, no live chain.
 *   node --import ./test/lib/net-guard.mjs test/intel-chainacct.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as C from "../tools/intel/lib/chainacct.js";
import * as R from "../tools/intel/lib/numref.js";
import { nettedSupply } from "../worker/lib/supply-netting.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
const j = (v) => String(JSON.stringify(v, (k, x) => (typeof x === "bigint" ? `${x}n` : x))).slice(0, 500);
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + j(detail)));
}
const codeOf = (fn) => { try { fn(); return null; } catch (e) { return e instanceof C.ChainAcctError ? e.code : `not ChainAcctError: ${e && e.message}`; } };
const load = (f) => JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/intel/chain", f), "utf8"));
const str = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === "object" ? str(v) : v.toString()]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (o) => JSON.parse(JSON.stringify(o, (k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v)));

for (const f of ["ledger.json", "pool.json", "finality.json", "bridge.json", "exposure.json"])
  check(`fixture ${f}: contract version matches the module`, load(f).contract === C.CONTRACT_VERSION, load(f).contract);

/* ---------- 1. amounts ---------- */
{
  check("parseRaw accepts uint256 max", C.parseRaw(C.UINT256_MAX.toString()) === C.UINT256_MAX);
  for (const [x, why] of [[(C.UINT256_MAX + 1n).toString(), "2^256"], [1, "JS number"], ["1e3", "exponent"], ["0x10", "hex"], [" 1", "whitespace"], ["", "empty"], [-1n, "negative BigInt"], [null, "null"]])
    check(`parseRaw refuses ${why}`, codeOf(() => C.parseRaw(x)) === "invalid_amount", codeOf(() => C.parseRaw(x)));
  check("checkDecimals: 0 and 36 accepted, -1 and 37 refused", C.checkDecimals(0) === 0 && C.checkDecimals(36) === 36 && codeOf(() => C.checkDecimals(-1)) === "invalid_decimals" && codeOf(() => C.checkDecimals(37)) === "invalid_decimals");
  const r = C.rescaleRaw(1000000500000000000n, 18, 6, "floor");
  check("rescaleRaw 18→6 floor keeps the sub-unit remainder as dust", r.raw === 1000000n && r.dust === 500000000000n, r);
  const c = C.rescaleRaw(1000000500000000000n, 18, 6, "ceil");
  check("rescaleRaw 18→6 ceil rounds up, dust negative", c.raw === 1000001n && c.dust === -500000000000n, c);
  check("rescaleRaw: raw*k + dust reconstructs the input (floor and ceil)", r.raw * 10n ** 12n + r.dust === 1000000500000000000n && c.raw * 10n ** 12n + c.dust === 1000000500000000000n);
  check("rescaleRaw exact refuses a remainder", codeOf(() => C.rescaleRaw(1000000500000000000n, 18, 6, "exact")) === "invalid_amount");
  check("rescaleRaw exact accepts a whole amount", C.rescaleRaw(10n ** 18n, 18, 6, "exact").raw === 10n ** 6n);
  check("rescaleRaw up-scaling 6→18 is exact", C.rescaleRaw(1n, 6, 18, "floor").raw === 10n ** 12n);
  check("rescaleRaw refuses an unnamed rounding mode", codeOf(() => C.rescaleRaw(1n, 18, 6, "half_even")) === "invalid_rounding" && codeOf(() => C.rescaleRaw(1n, 18, 6)) === "invalid_rounding");
  check("rescaleRaw 36→0 floor on uint256 max", C.rescaleRaw(C.UINT256_MAX, 36, 0, "floor").raw === C.UINT256_MAX / 10n ** 36n);
  check("formatUnits pads and splits", C.formatUnits(1n, 18) === "0.000000000000000001" && C.formatUnits(7n, 0) === "7" && C.formatUnits(1234567n, 6) === "1.234567");
}

/* ---------- 2. ledger: replay (checker A) vs snapshot (checker B) ---------- */
{
  const L = load("ledger.json");
  const st = C.replayLedger(L.tokens, L.events);
  check("ledger: per-event conservation held for every event", st.checked === L.events.length, st.checked);
  check("ledger: supply matches the hand-computed expectation", same(sorted(str(st.supply)), sorted(L.expected.supply)), str(st.supply));
  check("ledger: balances match the hand-computed expectation", same(sorted(str(st.balances)), sorted(L.expected.balances)), str(st.balances));
  for (const [k, want] of Object.entries(L.expected.formatted)) {
    const [tok, acct] = k.split(".");
    check(`ledger: formatUnits ${k} = ${want}`, C.formatUnits(st.balances[tok][acct], L.tokens[tok].decimals) === want, C.formatUnits(st.balances[tok][acct], L.tokens[tok].decimals));
  }
  const snap = C.snapshotOf(st);
  check("ledger: checker B (snapshot) agrees with checker A (replay): no problems", C.checkSnapshotConservation(L.tokens, snap).length === 0, C.checkSnapshotConservation(L.tokens, snap));
  check("ledger: checker B on the fixture's own expected snapshot", C.checkSnapshotConservation(L.tokens, { supply: L.expected.supply, balances: L.expected.balances }).length === 0);
  for (const a of L.adversarial_events) {
    const got = codeOf(() => C.replayLedger(L.tokens, [...L.events, a.append]));
    check(`ledger adversarial: ${a.name} → ${a.error}`, got === a.error, got);
  }
  for (const t of L.tampered_snapshots) {
    const s = JSON.parse(JSON.stringify(snap));
    let o = s; for (const k of t.path.slice(0, -1)) o = o[k]; o[t.path.at(-1)] = t.value;
    let got; try { got = C.checkSnapshotConservation(L.tokens, s).map((p) => p.code)[0] ?? null; } catch (e) { got = e.code; }
    check(`ledger tampered snapshot: ${t.name} → ${t.problem}`, got === t.problem, got);
  }
  for (const b of L.bad_tokens) {
    const got = codeOf(() => C.replayLedger({ ...L.tokens, BAD: b.token }, [{ type: "mint", token: "BAD", to: "x", amount: "1" }]));
    check(`ledger bad token: ${b.name} → ${b.error}`, got === b.error, got);
  }
  // Property: random transfer sequences never break conservation, and both checkers agree.
  let a = 12345; const rnd = (n) => { a = (a * 1103515245 + 12345) % 2147483648; return a % n; };
  let agree = true, n = 0;
  for (let run = 0; run < 50; run++) {
    const accts = ["p", "q", "r", "s"], ev = [{ type: "mint", token: "TKB", to: "p", amount: String(1 + rnd(10 ** 9)) }];
    const bal = { p: BigInt(ev[0].amount), q: 0n, r: 0n, s: 0n };
    for (let i = 0; i < 40; i++) {
      const from = accts[rnd(4)], to = accts[rnd(4)];
      if (bal[from] === 0n) { const m = String(1 + rnd(1000)); ev.push({ type: "mint", token: "TKB", to: from, amount: m }); bal[from] += BigInt(m); continue; }
      const amt = 1n + BigInt(rnd(Number(bal[from] > 1000000n ? 1000000n : bal[from])));
      if (from === to) { ev.push({ type: "burn", token: "TKB", from, amount: amt.toString() }); bal[from] -= amt; }
      else { ev.push({ type: "transfer", token: "TKB", from, to, amount: amt.toString() }); bal[from] -= amt; bal[to] += amt; }
    }
    const s2 = C.replayLedger(L.tokens, ev); n += s2.checked;
    if (C.checkSnapshotConservation(L.tokens, C.snapshotOf(s2)).length) agree = false;
    for (const k of accts) if ((s2.balances.TKB?.[k] ?? 0n) !== bal[k]) agree = false;
  }
  check(`ledger property: 50 random sequences (${n} events) replay to the independently tracked balances and pass checker B`, agree);
}

/* ---------- 3. lending pool ---------- */
{
  const P = load("pool.json");
  const p = C.replayPool(P.lifecycle.events);
  const E = P.lifecycle.expected;
  for (const k of ["cash", "borrows", "reserves", "shares", "rate"]) check(`pool lifecycle: ${k} = ${E[k]}`, p[k].toString() === E[k], p[k].toString());
  check("pool lifecycle: dust = 0", C.poolDust(p).toString() === E.dust, C.poolDust(p));
  check("pool lifecycle: alice's claim = 1011 USDX", ((p.owners.alice * p.rate) / C.RAY).toString() === E.alice_claim);
  // Independent check with INT-044 exact rationals: replay the lifecycle at full
  // precision; the integer pool's claims never exceed the exact ones (rounding favours the pool).
  {
    let cash = R.rat(0n), borrows = R.rat(0n), reserves = R.rat(0n), shares = R.rat(0n), rate = R.rat(1n);
    const owners = {};
    let ok = true;
    for (const e of P.lifecycle.events) {
      const a = R.rat(BigInt(e.amount ?? 0));
      if (e.type === "deposit") { const m = R.rdiv(a, rate); cash = R.radd(cash, a); shares = R.radd(shares, m); owners[e.who] = R.radd(owners[e.who] ?? R.rat(0n), m); }
      if (e.type === "borrow") { cash = R.rsub(cash, a); borrows = R.radd(borrows, a); }
      if (e.type === "repay") { cash = R.radd(cash, a); borrows = R.rsub(borrows, a); }
      if (e.type === "accrue") { borrows = R.radd(borrows, a); reserves = R.radd(reserves, R.rdiv(R.rmul(a, R.rat(BigInt(e.reserveFactorBps))), R.rat(10000n))); rate = R.rdiv(R.rsub(R.radd(cash, borrows), reserves), shares); }
      if (e.type === "withdraw") { const pay = R.rmul(a, rate); cash = R.rsub(cash, pay); shares = R.rsub(shares, a); owners[e.who] = R.rsub(owners[e.who], a); }
      if (e.type === "bad_debt") { borrows = R.rsub(borrows, a); const fr = R.rcmp(a, reserves) < 0 ? a : reserves; reserves = R.rsub(reserves, fr); rate = R.rdiv(R.rsub(R.radd(cash, borrows), reserves), shares); }
      const exactIdentity = R.rcmp(R.radd(cash, borrows), R.radd(R.rmul(shares, rate), reserves)) === 0;
      if (!exactIdentity) ok = false;
    }
    check("pool lifecycle, exact rationals (INT-044): cash + borrows = shares·rate + reserves after every event", ok);
    const rateInt = R.rat(p.rate, C.RAY);
    check("pool lifecycle: the integer rate never exceeds the exact rate", R.rcmp(rateInt, rate) <= 0, [R.ratToFixedString(rateInt, 30, "floor"), R.ratToFixedString(rate, 30, "floor")]);
    check("pool lifecycle: integer cash/borrows/reserves equal the exact values (no rounding in this path)", R.rcmp(R.rat(p.cash), cash) === 0 && R.rcmp(R.rat(p.borrows), borrows) === 0 && R.rcmp(R.rat(p.reserves), reserves) === 0);
  }
  const q = C.replayPool(P.rounding.events);
  check("pool rounding: shares = 1999", q.shares.toString() === P.rounding.expected.shares, q.shares);
  check("pool rounding: dave mints floor(1000/1.001) = 999 shares", q.owners.dave.toString() === P.rounding.expected.dave_shares, q.owners.dave);
  check("pool rounding: dust = 1 (in the pool's favour, never negative)", C.poolDust(q).toString() === P.rounding.expected.dust, C.poolDust(q));
  {
    const exactClaim = R.rmul(R.rat(q.shares), R.rat(q.rate, C.RAY));
    const assets = R.rat(q.cash + q.borrows - q.reserves);
    check("pool rounding, exact rationals: assets − exact claims at the stored rate is in [0, 2) base units", R.rcmp(R.rsub(assets, exactClaim), R.rat(0n)) >= 0 && R.rcmp(R.rsub(assets, exactClaim), R.rat(2n)) < 0, R.ratToFixedString(R.rsub(assets, exactClaim), 6, "floor"));
  }
  {
    const w = C.poolApply(q, { type: "withdraw", who: "dave", amount: "999" });
    check("pool rounding: dave redeems 999 shares for floor(999 × 1.001) = 999, never 1000", q.cash - w.cash === 999n && C.poolDust(w) >= 0n, [q.cash - w.cash, C.poolDust(w)]);
  }
  for (const a of P.attacks) {
    const got = codeOf(() => C.replayPool(a.events));
    check(`pool attack: ${a.name} → ${a.error}`, got === a.error, got);
  }
  check("pool: maxRoundingLossBps 0 refuses dave's 1-unit rounding loss", codeOf(() => C.replayPool(P.rounding.events, { maxRoundingLossBps: 0 })) === "rounding_loss");
  {
    const p = C.replayPool([{ type: "deposit", who: "a", amount: "5000" }, { type: "borrow", amount: "5000" }, { type: "repay", amount: "5000" }, { type: "withdraw", who: "a", amount: "5000" }]);
    check("pool: borrowing all cash, repaying all debt and withdrawing all shares are allowed", p.cash === 0n && p.borrows === 0n && p.shares === 0n);
    const T = { X: { decimals: 6 } }, mint = { type: "mint", token: "X", to: "a", amount: "9" };
    check("ledger: a transfer and a burn of the whole balance are allowed, one unit more is refused", C.replayLedger(T, [mint, { type: "transfer", token: "X", from: "a", to: "b", amount: "9" }, { type: "burn", token: "X", from: "b", amount: "9" }]).supply.X === 0n
      && codeOf(() => C.replayLedger(T, [mint, { type: "transfer", token: "X", from: "a", to: "b", amount: "10" }])) === "insufficient_balance");
  }
  check("pool: newPool refuses an invalid loss bound", codeOf(() => C.newPool({ maxRoundingLossBps: 10001 })) === "invalid_event" && codeOf(() => C.newPool({ maxRoundingLossBps: 1.5 })) === "invalid_event");
  check("pool: unknown event type refused", codeOf(() => C.replayPool([{ type: "flash_loan", amount: "1" }])) === "invalid_event");
  check("pool: poolApply does not mutate its input", (() => { const p0 = C.replayPool(P.lifecycle.events.slice(0, 2)); const before = j(p0); C.poolApply(p0, { type: "borrow", amount: "1" }); return j(p0) === before; })());
  // Property: random operation sequences keep dust ≥ 0 and the rate non-decreasing absent bad debt.
  let s = 777; const rnd = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return s % n; };
  let ok = true, steps = 0, refused = 0;
  for (let run = 0; run < 40; run++) {
    let pool = C.replayPool([{ type: "deposit", who: "seed", amount: "1000000" }]);
    for (let i = 0; i < 60; i++) {
      const prevRate = pool.rate;
      const ops = [
        { type: "deposit", who: ["u", "v", "w"][rnd(3)], amount: String(1 + rnd(5000000)) },
        { type: "borrow", amount: String(1 + rnd(Number(pool.cash > 1n ? (pool.cash > 2000000n ? 2000000n : pool.cash) : 1n))) },
        { type: "repay", amount: String(1 + rnd(Number(pool.borrows > 0n ? (pool.borrows > 2000000n ? 2000000n : pool.borrows) : 1n))) },
        { type: "accrue", amount: String(1 + rnd(5000)), reserveFactorBps: rnd(3000) },
        { type: "withdraw", who: ["u", "v", "w"][rnd(3)], amount: String(1 + rnd(1000000)) },
      ];
      // Without bad debt the pool can never become insolvent: an "insolvent" refusal here is a rounding bug.
      try { pool = C.poolApply(pool, ops[rnd(ops.length)]); steps++; } catch (e) { if (!(e instanceof C.ChainAcctError) || e.code === "insolvent") ok = false; refused++; continue; }
      if (C.poolDust(pool) < 0n || pool.rate < prevRate) ok = false;
    }
  }
  check(`pool property: ${steps} random accepted operations (${refused} refused) keep dust ≥ 0 and the share rate non-decreasing`, ok && steps > 1000);
}

/* ---------- 4. finality ---------- */
{
  const F = load("finality.json");
  const E = F.expected;
  const v = C.finalityView(F.blocks, F.before);
  check("finality: finalized height before the reorg = 6", v.at("finalized").number === E.before_finalized_height);
  const names = (xs) => xs.map((o) => o.block);
  const atFin = C.observationsAt(F.blocks, F.before, "finalized", F.observations);
  check("finality: usable at finalized before the reorg", same(names(atFin.ok), E.before_ok_at_finalized), names(atFin.ok));
  const atLatest = C.observationsAt(F.blocks, F.before, "latest", F.observations);
  check("finality: usable at latest before the reorg", same(names(atLatest.ok), E.before_ok_at_latest), names(atLatest.ok));
  check("finality: the forked-branch observation is stale before the reorg", same(names(atLatest.stale), E.before_stale) && atLatest.stale.every((o) => o.code === "stale_branch"), atLatest.stale);
  const next = C.acceptHead(F.blocks, F.before, F.reorg_above_finalized);
  check("finality: reorg above finalized is accepted", next.at("latest").hash === "f11" && next.onCanonical("m6") && next.onCanonical("m7"));
  const after = C.observationsAt(F.blocks, F.reorg_above_finalized, "latest", F.observations);
  check("finality: usable at latest after the reorg", same(names(after.ok), E.after_ok_at_latest), names(after.ok));
  check("finality: values read at the old latest are stale after the reorg", same(names(after.stale), E.after_stale), names(after.stale));
  const finVals = (r) => r.ok.filter((o) => o.block === "m6").map((o) => o.balance);
  check("finality: the finalized value survives the accepted reorg", same(finVals(atFin), finVals(C.observationsAt(F.blocks, F.reorg_above_finalized, "finalized", F.observations))));
  check("finality: reorg below finalized is refused", codeOf(() => C.acceptHead(F.blocks, F.before, F.reorg_below_finalized)) === "reorg_below_finalized");
  check("finality: finalized moving backwards is refused", codeOf(() => C.acceptHead(F.blocks, F.before, { latest: "m10", safe: "m8", finalized: "m5" })) === "reorg_below_finalized");
  for (const b of F.broken) check(`finality broken: ${b.name} → ${b.error}`, codeOf(() => C.finalityView(F.blocks, b.tags)) === b.error, codeOf(() => C.finalityView(F.blocks, b.tags)));
  for (const b of F.broken_blocks) check(`finality broken blocks: ${b.name} → ${b.error}`, codeOf(() => C.canonical(b.blocks, b.head)) === b.error, codeOf(() => C.canonical(b.blocks, b.head)));
  check("finality: canonical chain of m10 is m0..m10 oldest first", same(C.canonical(F.blocks, "m10").map((b) => b.hash), Array.from({ length: 11 }, (_, i) => `m${i}`)));
  check("finality: depthOf counts confirmations", v.depthOf("m10") === 0 && v.depthOf("m6") === 4);
}

/* ---------- 5. cross-chain bridge: replay (A) vs snapshot reconciliation (B) ---------- */
{
  const B = load("bridge.json");
  const r = C.bridgeReplay(B.decimals, B.messages);
  for (const k of ["escrow", "supply", "dust", "pendingLocks", "pendingReleases"]) check(`bridge replay: ${k} = ${B.expected[k]}`, r[k].toString() === B.expected[k], r[k].toString());
  const rec = C.reconcileBridge(B.decimals, { escrow: r.escrow.toString(), destSupply: r.supply.toString(), pendingLocks: r.pendingLocks.toString(), pendingReleases: r.pendingReleases.toString(), dust: r.dust.toString() });
  check("bridge: checker B reconciles checker A's state exactly (residual 0)", rec.status === "reconciled" && rec.residual === "0", rec);
  for (const s of B.snapshots) {
    const got = C.reconcileBridge(B.decimals, s.observed);
    check(`bridge snapshot: ${s.name} → ${s.status}`, got.status === s.status, got);
  }
  for (const a of B.attacks) {
    const got = codeOf(() => C.bridgeReplay(B.decimals, [...B.messages, ...a.append]));
    check(`bridge attack: ${a.name} → ${a.error}`, got === a.error, got);
  }
  check("bridge: reconcileBridge refuses a destination supply it cannot express in source units", codeOf(() => C.reconcileBridge({ ds: 6, dd: 18 }, { escrow: "1", destSupply: "1", pendingLocks: "0", pendingReleases: "0" })) === "invalid_amount");
  // Property: every prefix of a random message stream satisfies escrow = supply + pending + dust.
  let s = 4242; const rnd = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return s % n; };
  let ok = true, prefixes = 0;
  const msgs = [], unminted = [], unreleased = [];
  let supply = 0n;
  for (let i = 0; i < 300; i++) {
    const k = rnd(4);
    if (k === 0) { const id = `l${i}`; msgs.push({ type: "lock", id, amount: String(10n ** 12n + BigInt(rnd(10 ** 9)) * 10n ** 9n + BigInt(rnd(10 ** 9))) }); unminted.push(id); }
    else if (k === 1 && unminted.length) { const id = unminted.splice(rnd(unminted.length), 1)[0]; msgs.push({ type: "mint", id }); supply += C.rescaleRaw(BigInt(msgs.find((m) => m.id === id && m.type === "lock").amount), 18, 6, "floor").raw; }
    else if (k === 2 && supply > 0n) { const amt = 1n + BigInt(rnd(Number(supply > 1000000n ? 1000000n : supply))); const id = `b${i}`; msgs.push({ type: "burn", id, amount: amt.toString() }); supply -= amt; unreleased.push(id); }
    else if (k === 3 && unreleased.length) msgs.push({ type: "release", id: unreleased.splice(rnd(unreleased.length), 1)[0] });
    else continue;
    const st = C.bridgeReplay({ ds: 18, dd: 6 }, msgs); prefixes++;
    const rc = C.reconcileBridge({ ds: 18, dd: 6 }, { escrow: st.escrow.toString(), destSupply: st.supply.toString(), pendingLocks: st.pendingLocks.toString(), pendingReleases: st.pendingReleases.toString(), dust: st.dust.toString() });
    if (rc.status !== "reconciled" || st.supply !== supply) ok = false;
  }
  check(`bridge property: ${prefixes} random message prefixes all reconcile exactly`, ok && prefixes > 100);
  const cs = C.crossChainSupply({ canonicalSupply: "10000000000000000000", escrow: r.escrow.toString(), bridged: [{ supply: r.supply.toString(), decimals: 6, sourceDecimals: 18 }] });
  check("bridge: cross-chain supply counts the canonical supply once; the bridged claim is backed by escrow", cs.netted === "10000000000000000000" && cs.doubleCounted === "500000000000000000" && cs.backed === true, cs);
  // Regression against production worker/lib/supply-netting.js on a native + bridged asset.
  {
    const asset = { id: "syn:asset", deployments: [{ id: "syn:a", decimals: 18 }, { id: "syn:b", decimals: 6 }] };
    const edges = [{ kind: "bridged_from", from_id: "syn:b", to_id: "syn:a", evidence_locator: "fixture://evidence/syn-b->syn-a", state: "current", valid_from: "2026-01-01T00:00:00Z" }];
    const obs = (escrowBase) => [
      { subject_id: "syn:a", measure: "circulating", base: "10000000000000000000", decimals: 18, observed_at: "2026-06-01T00:00:00Z", status: "observed" },
      { subject_id: "syn:b", measure: "circulating", base: r.supply.toString(), decimals: 6, observed_at: "2026-06-01T00:00:00Z", status: "observed" },
      { subject_id: "syn:b", measure: "escrow", base: escrowBase, decimals: 18, observed_at: "2026-06-01T00:00:00Z", status: "observed" },
    ];
    // Production compares minted vs escrow directly (no pending-message model), so feed it the escrow net of pending messages and dust.
    const escrowNet = (r.escrow - r.pendingLocks - r.pendingReleases - r.dust).toString();
    const prod = nettedSupply(asset, edges, obs(escrowNet), { asOf: "2026-06-02T00:00:00Z" });
    const prodCounted = prod.counted && BigInt(prod.counted.base) * 10n ** BigInt(18 - prod.counted.decimals);
    check("regression vs supply-netting.js: production counts the canonical leg once, as crossChainSupply does", prodCounted === BigInt(cs.netted), prod.counted);
    check("regression vs supply-netting.js: both reconcile the bridged leg at zero residual", prod.residuals[0]?.reconciled === true && rec.status === "reconciled", prod.residuals);
    const prodBad = nettedSupply(asset, edges, obs((BigInt(escrowNet) - 1n).toString()), { asOf: "2026-06-02T00:00:00Z" });
    const oursBad = C.reconcileBridge(B.decimals, { escrow: (r.escrow - 1n).toString(), destSupply: r.supply.toString(), pendingLocks: r.pendingLocks.toString(), pendingReleases: r.pendingReleases.toString(), dust: r.dust.toString() });
    check("regression vs supply-netting.js: a 1-wei escrow shortfall is flagged by both", prodBad.residuals[0]?.reconciled === false && oursBad.status === "unbacked", [prodBad.residuals, oursBad]);
    const prodRaw = nettedSupply(asset, edges, obs(r.escrow.toString()), { asOf: "2026-06-02T00:00:00Z" });
    check("documented divergence: production, given raw escrow including pending locks and dust, reports a residual that chainacct explains as pending messages", prodRaw.residuals[0]?.reconciled === false && rec.status === "reconciled", prodRaw.residuals);
  }
}

/* ---------- 6. double counting: look-through (A) vs base census (B) ---------- */
{
  const X = load("exposure.json");
  const agg = C.aggregateExposure(X.tokens, X.holdings, { issuers: X.issuers });
  check("exposure: naive totals", same(sorted(agg.naive), sorted(X.expected.naive)), agg.naive);
  check("exposure: look-through netted totals", same(sorted(agg.netted), sorted(X.expected.netted)), agg.netted);
  const census = C.baseCensus(X.tokens, X.holdings);
  check("exposure: base census", same(sorted(census), sorted(X.expected.census)), census);
  check("exposure: checker A (netted look-through) = checker B (base census) when every claim is fully backed", same(sorted(agg.netted), sorted(census)));
  check("exposure: overlap holders are the issuers' backing", same([...new Set(agg.overlaps.map((o) => o.holder))].sort(), X.expected.overlap_holders), agg.overlaps);
  check("exposure: naive − netted = the backing counted twice", Object.keys(agg.naive).every((t) => BigInt(agg.naive[t]) - BigInt(agg.netted[t]) === agg.overlaps.filter((o) => o.base === t).reduce((a, o) => { const lt = C.lookThrough(X.tokens, o.token); return a + (BigInt(o.raw) * lt.num) / lt.den; }, 0n)));
  const lt = C.lookThrough(X.tokens, "rrUSDX");
  check("exposure: nested receipt looks through two layers to USDX at 1.02", lt.base === "USDX" && lt.num * 100n === lt.den * 102n && same(lt.path, ["rrUSDX", "rUSDX", "USDX"]), lt);
  {
    const hs = X.holdings.map((h) => (h.holder === X.underbacked.replace.holder && h.token === X.underbacked.replace.token ? X.underbacked.replace : h));
    const a2 = C.aggregateExposure(X.tokens, hs, { issuers: X.issuers }), c2 = C.baseCensus(X.tokens, hs);
    check("exposure under-backed: census − netted = −110 USDX (checkers disagree, which is the signal)", (BigInt(c2.USDX) - BigInt(a2.netted.USDX)).toString() === X.underbacked.census_minus_netted, [c2, a2.netted]);
  }
  check("exposure: a claim cycle is refused", codeOf(() => C.lookThrough(X.cycle.tokens, "P")) === X.cycle.error);
  check("exposure: the cycle is reported at its first repeat, with its path", (() => { try { C.lookThrough(X.cycle.tokens, "P"); } catch (e) { return e.detail === "P -> Q -> P"; } return false; })());
  check("exposure: an unknown underlying is refused", codeOf(() => C.lookThrough(X.unknown_underlying.tokens, "Z")) === X.unknown_underlying.error);
  check("exposure: an LP token is refused, not guessed", codeOf(() => C.lookThrough(X.lp_token.tokens, "LP")) === X.lp_token.error);
  check("exposure: a non-positive ratio is refused", codeOf(() => C.lookThrough({ B: { decimals: 6, kind: "base" }, W: { decimals: 6, kind: "wrapped", of: "B", ratio: { num: "0", den: "1" } } }, "W")) === "invalid_amount");
  check("exposure: an issuer for an unknown claim token is refused", codeOf(() => C.aggregateExposure(X.tokens, X.holdings, { issuers: { NOPE: "x" } })) === "unknown_token");
  {
    const t = { B: { decimals: 6, kind: "base" }, R: { decimals: 6, kind: "receipt", of: "B", ratio: { num: "1", den: "3" } } };
    const a3 = C.aggregateExposure(t, [{ holder: "u", token: "R", raw: "10" }]);
    check("exposure: look-through floors per holding and counts rounded holdings", a3.netted.B === "3" && a3.roundedHoldings === 1, a3);
  }
}

/* ---------- 6b. hostile inputs and edge states ---------- */
{
  const run = (ev, opts) => C.replayPool(ev, opts);
  // A loan can outlive the last share: 1000 in, 1 out on loan, 1000 shares redeemed after a repayment.
  const orphan = [{ type: "deposit", who: "a", amount: "1000" }, { type: "borrow", amount: "1" }, { type: "accrue", amount: "100", reserveFactorBps: 10000 }, { type: "repay", amount: "1" }, { type: "withdraw", who: "a", amount: "1000" }];
  const po = run(orphan);
  check("pool: a loan with no shares left is reachable", po.shares === 0n && po.borrows === 100n && po.reserves === 100n, po);
  const pi = C.poolApply(po, { type: "accrue", amount: "50", reserveFactorBps: 1000 });
  check("pool: interest with no depositor goes to reserves by the factor, and the rest is dust", pi.borrows === 150n && pi.reserves === 105n && C.poolDust(pi) === 45n && pi.rate === po.rate, pi);
  const lost = [{ type: "deposit", who: "a", amount: "1000" }, { type: "borrow", amount: "1000" }, { type: "bad_debt", amount: "1000" }];
  check("pool: after a total loss a share is worth zero", run(lost).rate === 0n);
  check("pool: a deposit after a total loss is refused, not divided by zero", codeOf(() => run([...lost, { type: "deposit", who: "b", amount: "5000" }])) === "insolvent");
  check("pool: accrue without a reserve factor is refused, not taken as 0", codeOf(() => run([...orphan.slice(0, 2), { type: "accrue", amount: "5" }])) === "invalid_event");
  {
    // By hand: a leaves; 500000 + 400000 of interest: 500000 to reserves, 400000 owned by nobody; b deposits at rate 1.
    const before = [{ type: "deposit", who: "a", amount: "1000000" }, { type: "borrow", amount: "500000" }, { type: "accrue", amount: "500000", reserveFactorBps: 10000 }, { type: "repay", amount: "500000" }, { type: "withdraw", who: "a", amount: "1000000" },
      { type: "accrue", amount: "400000", reserveFactorBps: 0 }, { type: "deposit", who: "b", amount: "1000000" }];
    const rate = (e) => run([...before, e]).rate, unit = C.RAY + C.RAY / 1000000n;
    check("pool: a write-off never raises the share rate through interest nobody owns", rate({ type: "bad_debt", amount: "100000" }) === C.RAY, String(rate({ type: "bad_debt", amount: "100000" })));
    check("pool: one unit accrued or donated credits the depositor one unit", rate({ type: "accrue", amount: "1", reserveFactorBps: 0 }) === unit && rate({ type: "donate", amount: "1" }) === unit);
    const deep = run([...before, { type: "bad_debt", amount: "500000" }, { type: "borrow", amount: "900000" }, { type: "bad_debt", amount: "400000" }]);
    check("pool: losses go to reserves (500000), then to what nobody owns (400000), and only then to depositors", deep.reserves === 0n && deep.unowned === 0n && deep.rate === C.RAY && run([...before, { type: "borrow", amount: "900000" }, { type: "bad_debt", amount: "1000000" }]).rate === (C.RAY * 9n) / 10n, deep);
  }
  for (const bad of [0.5, -1, 10001, "10", NaN, true]) check(`pool: reserveFactorBps ${String(bad)} (${typeof bad}) is refused`, codeOf(() => run([...orphan.slice(0, 2), { type: "accrue", amount: "5", reserveFactorBps: bad }])) === "invalid_event");
  const max = C.UINT256_MAX.toString();
  check("pool: a balance past uint256 is refused", codeOf(() => run([{ type: "deposit", who: "a", amount: max }, { type: "deposit", who: "a", amount: "1" }])) === "invalid_amount");
  check("pool: a deposit with no owner is refused", codeOf(() => run([{ type: "deposit", amount: "5000" }])) === "invalid_event");
  const pp = run([{ type: "deposit", who: "__proto__", amount: "5000" }, { type: "deposit", who: "constructor", amount: "4000" }]);
  check("pool: owners named like object internals keep their own shares", pp.owners["__proto__"] === 5000n && pp.owners.constructor === 4000n && Object.keys(pp.owners).length === 2);

  // Whatever the sequence, a refusal is a named error and shares always belong to someone.
  let seed = 7; const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  const raw = [], drift = [], reached = { noShares: 0, zeroRate: 0 };
  for (let s = 0; s < 400; s++) {
    let p = C.newPool({ minShares: BigInt(rnd(3)), maxRoundingLossBps: 10000 });
    for (let i = 0; i < 25; i++) {
      const type = ["deposit", "withdraw", "borrow", "repay", "donate", "accrue", "bad_debt"][rnd(7)];
      const who = ["a", "b"][rnd(2)];
      const pick = { withdraw: p.owners[who] ?? 0n, borrow: p.cash, repay: p.borrows, bad_debt: p.borrows }[type];
      const amount = pick !== undefined && rnd(3) ? pick : BigInt(rnd(6));
      const was = p;
      try { p = C.poolApply(p, { type, who, amount, reserveFactorBps: [0, 2500, 10000][rnd(3)] }); } catch (e) { if (!(e instanceof C.ChainAcctError)) raw.push([type, String(e)]); continue; }
      if (p.shares === 0n && p.borrows > 0n) reached.noShares++;
      if (p.rate === 0n) reached.zeroRate++;
      if (type === "bad_debt" && p.rate > was.rate) drift.push(["bad_debt raised the rate"]);
      if (p.unowned < 0n || p.unowned > C.poolDust(p)) drift.push(["unowned outside the dust", type]);
      if (Object.values(p.owners).reduce((a, b) => a + b, 0n) !== p.shares || C.poolDust(p) < 0n) drift.push([type, p.shares]);
    }
  }
  check("pool: 10,000 random steps raise only named errors", raw.length === 0, raw.slice(0, 3));
  check("pool: owners' shares always add up and dust is never negative", drift.length === 0, drift.slice(0, 3));
  check("pool: that search reached both edge states", reached.noShares > 0 && reached.zeroRate > 0, reached);

  check("rescaleRaw takes the same string form as parseRaw", C.rescaleRaw("100", 2, 4, "exact").raw === 10000n && C.rescaleRaw("150", 2, 0, "floor").raw === 1n);
  check("rescaleRaw refuses a result past uint256", codeOf(() => C.rescaleRaw(C.UINT256_MAX, 0, 1, "exact")) === "invalid_amount" && C.rescaleRaw(C.UINT256_MAX, 5, 5, "exact").raw === C.UINT256_MAX);
  check("formatUnits takes a string", C.formatUnits("1500000", 6) === "1.500000");

  const tk = { T: { decimals: 0 } };
  const led = C.replayLedger(tk, [{ type: "mint", token: "T", to: "__proto__", amount: "5" }, { type: "transfer", token: "T", from: "__proto__", to: "constructor", amount: "2" }]);
  check("ledger: accounts named like object internals hold balances", led.balances.T["__proto__"] === 3n && led.balances.T.constructor === 2n && led.supply.T === 5n);
  const snap = C.snapshotOf(led);
  check("ledger: their snapshot is conserved too", C.checkSnapshotConservation(tk, snap).length === 0 && Object.keys(snap.balances.T).length === 2, snap);
  check("ledger: a token named constructor is unknown", codeOf(() => C.replayLedger(tk, [{ type: "mint", token: "constructor", to: "a", amount: "1" }])) === "unknown_token");
  check("ledger: a movement without an account is refused", codeOf(() => C.replayLedger(tk, [{ type: "mint", token: "T", amount: "1" }])) === "invalid_event");

  const chain = [{ number: 0, hash: "g", parent: null }, { number: 1, hash: "b1", parent: "g" }, { number: 2, hash: "b2", parent: "b1" }];
  const tags = { latest: "b2", safe: "b1", finalized: "g" };
  const obs = ["g", "b1", "b2", "gone"].map((block) => ({ block }));
  for (const tag of ["finalized", "safe", "latest"]) {
    const o = C.observationsAt(chain, tags, tag, obs);
    check(`finality: at ${tag} every observation is in exactly one list`, o.ok.length + o.pending.length + o.stale.length === obs.length && o.stale.length === 1 && o.ok.length === { finalized: 1, safe: 2, latest: 3 }[tag], o);
  }
  check("finality: the same block listed twice is harmless", C.canonical([...chain, { ...chain[1] }], "b2").length === 3);
  for (const other of [{ number: 9, hash: "b1", parent: "g" }, { number: 1, hash: "b1", parent: "zz" }])
    for (const bs of [[...chain, other], [other, ...chain]])
      check(`finality: one hash with two contents is refused (${j(other).slice(0, 40)}, ${bs[0] === other ? "first" : "last"})`, codeOf(() => C.observationsAt(bs, tags, "latest", obs)) === "broken_chain");
  check("finality: an unknown tag is refused", codeOf(() => C.observationsAt(chain, tags, "newest", obs)) === "unknown_block");

  check("bridge: a burn the source cannot pay out exactly is refused at the burn", codeOf(() => C.bridgeReplay({ ds: 6, dd: 18 }, [{ type: "lock", id: "1", amount: "5" }, { type: "mint", id: "1" }, { type: "burn", id: "2", amount: "1" }])) === "invalid_amount");
  check("bridge: a zero burn is refused", codeOf(() => C.bridgeReplay({ ds: 6, dd: 6 }, [{ type: "burn", id: "2", amount: "0" }])) === "invalid_event");
  check("pool and ledger: an owner or account must be text", codeOf(() => run([{ type: "deposit", who: 7, amount: "5000" }])) === "invalid_event" && codeOf(() => C.replayLedger(tk, [{ type: "burn", token: "T", amount: "1" }])) === "invalid_event" && codeOf(() => C.replayLedger(tk, [{ type: "transfer", token: "T", to: "a", amount: "1" }])) === "invalid_event");
  check("ledger: an emptied account leaves the ledger", !("a" in C.replayLedger(tk, [{ type: "mint", token: "T", to: "a", amount: "1" }, { type: "burn", token: "T", from: "a", amount: "1" }]).balances.T));
  const orphanSupply = C.checkSnapshotConservation(tk, { supply: {}, balances: { T: { a: "1" } } });
  check("ledger: balances without a reported supply are a problem", orphanSupply.length === 1 && orphanSupply[0].token === "T", orphanSupply);
  check("pool: exactly uint256 max is accepted", run([{ type: "deposit", who: "a", amount: max }]).cash === C.UINT256_MAX);
  for (const bad of [{ hash: 1, number: 0 }, { hash: "g", number: "0" }, { hash: "g", number: 0.5 }, { hash: "g", number: -1 }, null]) check(`finality: malformed block ${JSON.stringify(bad)} is refused`, codeOf(() => C.canonical([bad], "g")) === "broken_chain");
  check("exposure: a token named constructor is unknown", codeOf(() => C.lookThrough({}, "constructor")) === "unknown_token" && codeOf(() => C.baseCensus({}, [{ holder: "a", token: "toString", raw: "1" }])) === "unknown_token");
  check("exposure: a fractional ratio is a named error", codeOf(() => C.lookThrough({ B: { decimals: 0, kind: "base" }, W: { decimals: 0, kind: "wrapped", of: "B", ratio: { num: 1.5, den: 1 } } }, "W")) === "invalid_amount");
}

/* ---------- 7. contract and isolation ---------- */
{
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/chainacct.js"), "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const imports = [...code.matchAll(/\bimport\b[^;]*?from\s*["']([^"']+)["']/g)].map((m) => m[1]);
  check("chainacct.js imports only INT-043 finmath.js", same(imports, ["./finmath.js"]), imports);
  check("chainacct.js: no require, fetch, network, clock or randomness", !/\brequire\s*\(|\bfetch\s*\(|Math\.random|Date\.now|new Date|performance\.now|WebSocket|XMLHttpRequest/.test(code));
  check("chainacct.js: no JS-number arithmetic on amounts (no parseFloat/Number( on amounts)", !/parseFloat|Number\(\s*(raw|amt|amount)/.test(code));
  check("ERROR_CODES lists every code the module throws", [...code.matchAll(/fail\("([a-z_]+)"/g)].every((m) => C.ERROR_CODES.includes(m[1])));
  const file = path.join(root, "tools/intel/contracts/chainacct.v1.json");
  const onDisk = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  check("contract file matches the module (regenerate with: node tools/intel/lib/chainacct-contract.mjs)", onDisk && JSON.stringify(onDisk) === JSON.stringify(C.contract()));
  const fixtures = fs.readdirSync(path.join(root, "test/fixtures/intel/chain")).filter((f) => f.endsWith(".json")).map((f) => fs.readFileSync(path.join(root, "test/fixtures/intel/chain", f), "utf8")).join("\n");
  check("fixtures: only synthetic chain ids and no 0x addresses", !/0x[0-9a-fA-F]{40}/.test(fixtures) && [...fixtures.matchAll(/"chain":\s*"([^"]+)"/g)].every((m) => m[1].startsWith("synthetic:")));
}

{
  const pair = [7, "7"].flatMap((id) => [{ type: "lock", id, amount: "1000000000000000000" }, { type: "mint", id }]);
  for (const [name, msgs] of [["ids 7 and \"7\"", pair], ["no id", [{ type: "lock", ID: "a", amount: "1000000000000" }]], ["an empty id", [{ type: "lock", id: "", amount: "1000000000000" }]]]) {
    check(`bridge: ${name} refused`, codeOf(() => C.bridgeReplay({ ds: 18, dd: 6 }, msgs)) === "invalid_event");
  }
  check("a misspelt option is refused, not ignored", codeOf(() => C.newPool({ minShare: 1 })) === "invalid_event" && codeOf(() => C.aggregateExposure({ U: { decimals: 6, kind: "base" } }, [], { issuer: {} })) === "invalid_event");
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
