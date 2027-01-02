// #849 chain records → movements. Synthetic records, a simulated chain, and a small ledger that
// executes random call trees and keeps its own balances. The ledger shares no code with the module.
import { movementsFrom, fromUnits, NO_LOG_INDEX, FEE_RECIPIENT } from "../worker/lib/flow-movements.js";
import { reconcile, netPnl, replayBranches } from "../worker/lib/flow-reconcile.js";
import { createHttpsRpcAdapter } from "../worker/lib/chain/adapters/https-rpc.js";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { handleRpc } from "./sim/rpc-shim.mjs";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)?.slice(0, 900)}`); };
const A = (n) => "0x" + n.toString(16).padStart(40, "0"), H = (n) => "0x" + n.toString(16).padStart(64, "0");
const CHAIN = "eip155:1", W1 = A(0xa1), W2 = A(0xa2), EXT = A(0xe0), ROUTER = A(0xf0), P1 = A(0xf1), P2 = A(0xf2), USD = A(0xc1), DAI = A(0xc2), FOT = A(0xc3);
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", SWAP = H(0x51), SYNC = H(0x52), MINT = H(0x53);
const members = [W1, W2];
const assets = [
  { chain: CHAIN, native: true, asset_id: "ast_eth", decimals: 18 }, { chain: CHAIN, address: USD, asset_id: "ast_usd", decimals: 6, takes_fee: false },
  { chain: CHAIN, address: DAI, asset_id: "ast_dai", decimals: 18, takes_fee: false }, { chain: CHAIN, address: FOT, asset_id: "ast_fot", decimals: 2, takes_fee: true },
];
const venues = [P1, P2].map((address) => ({ chain: CHAIN, address, swap_topic: SWAP, neutral_topics: [SYNC], evidence_ref: "ev_pool" }));
const block = { number: 100, hash: H(0xb100) };
let seq = 0;
// A whole record: one call from `from` to `to`, its logs and a complete trace, unless a test changes it.
function tx(o = {}) {
  const hash = o.hash ?? H(++seq), b = o.block ?? block, to = o.to === undefined ? USD : o.to, value = o.value ?? "0", from = o.from ?? W1;
  const logs = (o.logs ?? []).map((l, i) => ({ blockNumber: b.number, blockHash: b.hash, transactionHash: hash, logIndex: 7 + i, ...l }));
  const root = { path: [], type: "call", from, to: to ?? o.created, value };
  return { chain: CHAIN, hash, block: b, from, to, value, fee: "21000000000000", status: "ok", logs_complete: true, trace: { complete: true, calls: [root, ...(o.calls ?? [])] }, ...o, logs };
}
const T = (address, from, to, amount) => ({ address, event: "Transfer", from, to, amount });
const E = (address, topic) => ({ address, topics: [topic], data: "0x" });
const run = (transactions, more = {}) => movementsFrom({ transactions: [transactions].flat(), members, assets, venues, ...more });
const book = (r, branch) => { const { internal: inner, ...rest } = reconcile({ members, movements: r.movements, branch }); return { ...rest, inner }; };
const of = (r, kind) => r.movements.filter((m) => m.kind === kind);
const refOf = (t, i) => `${CHAIN}:${t.hash}:${i}`;

console.log("fields");
{
  const t = tx({ logs: [T(USD, W1, W2, "300000001")] });
  const r = run(t), [m] = of(r, "transfer"), [fee] = of(r, "fee");
  check("a movement carries chain, hash, event index, origin, beneficiary, asset, amount, block and evidence revision",
    m.chain === CHAIN && m.tx_hash === t.hash && m.event_index === 7 && m.from === W1 && m.to === W2 && m.asset_id === "ast_usd" && m.amount === "300.000001" && m.block.hash === block.hash && /^sha256:[0-9a-f]{64}$/.test(m.evidence_revision), m);
  check("the fee is its own movement, paid by the sender in the native asset", fee.from === W1 && fee.to === FEE_RECIPIENT && fee.amount === "0.000021" && fee.asset_id === "ast_eth", fee);
  check("a complete record leaves no gap", r.gaps.length === 0, r.gaps);
  const b = book(r);
  check("between two members it is internal, with the fee as the only cost", b.inner.length === 1 && b.costs.length === 1 && !b.contributions.length && !b.unresolved.length && !b.quarantine.length, b);
  const out = book(run(tx({ logs: [T(USD, W1, EXT, "5")] })));
  check("to an unknown wallet it stays unresolved", out.unresolved.length === 1 && out.unresolved[0].direction === "out" && !out.withdrawals.length, out);
  check("units become exact decimals", [["0", 6, "0"], ["1", 18, "0.000000000000000001"], ["1500000", 6, "1.5"], ["12", 0, "12"], ["340282366920938463463374607431768211455", 18, "340282366920938463463.374607431768211455"]].every(([u, d, w]) => fromUnits(u, d) === w));
  check("units that are not a whole number, or unknown decimals, give null and not 0", [fromUnits("0x10", 6), fromUnits("1.5", 6), fromUnits("-1", 6), fromUnits("", 6), fromUnits(null, 6), fromUnits("1", null), fromUnits("01", 2)].every((x) => x === null));
  const upper = structuredClone(t); upper.logs[0].from = "0x" + W1.slice(2).toUpperCase();
  check("letter case of an address does not matter", run(upper).movements.find((x) => x.kind === "transfer").from === W1);
}

console.log("trace coverage");
{
  const base = () => tx({ to: ROUTER, value: "1000000000000000000", logs: [T(USD, EXT, W1, "5000000")], calls: [{ path: [0], type: "call", from: ROUTER, to: W2, value: "400000000000000000" }] });
  const whole = run(base());
  check("value moved inside a call is a movement", whole.movements.some((m) => m.event_index === NO_LOG_INDEX.internal && m.to === W2 && m.amount === "0.4"), whole.movements);
  const cases = {
    "no trace": [(t) => { t.trace = null; }, "trace missing"],
    "trace not marked complete": [(t) => { t.trace.complete = undefined; }, "trace incomplete"],
    "a call is missing between others": [(t) => { t.trace.calls.push({ path: [2], type: "call", from: ROUTER, to: EXT, value: "1" }); }, "trace has a gap"],
    "a call without its parent": [(t) => { t.trace.calls.push({ path: [1, 0], type: "call", from: ROUTER, to: EXT, value: "1" }); }, "trace has a gap"],
    "the trace of another transaction": [(t) => { t.trace.calls[0].value = "2"; }, "trace does not match the transaction"],
    "a call of an unknown type": [(t) => { t.trace.calls[1].type = "teleport"; }, "trace has an unreadable call"],
    "two calls at one position": [(t) => { t.trace.calls.push({ ...t.trace.calls[1], value: "9" }); }, "trace has two calls at one position"],
    "logs from a filtered read": [(t) => { t.logs_complete = undefined; }, "receipt logs incomplete"],
    "a hole in the log numbers": [(t) => { t.logs.push({ ...t.logs[0], logIndex: 9 }); }, "a log is missing"],
    "an unreadable transfer of a verified token": [(t) => { t.logs.push({ ...t.logs[0], event: undefined, logIndex: 8, topics: [TRANSFER], data: "0x" }); }, "a transfer of a verified token cannot be read"],
    "a call from a contract that is not running": [(t) => { t.trace.calls[1].from = EXT; }, "trace has a call from another contract"],
    "a reverted transaction that says ok": [(t) => { t.trace.calls[0].reverted = true; }, "trace does not match the transaction"],
    "a log of a replaced block": [(t) => { t.logs[0].blockHash = H(0xdead); }, "a log belongs to another block"],
    "a removed log": [(t) => { t.logs[0].removed = true; }, "a log belongs to another block"],
    "a log without its transaction": [(t) => { delete t.logs[0].transactionHash; }, "a log belongs to another transaction"],
    "two different logs at one index": [(t) => { t.logs.push({ ...t.logs[0], amount: "1" }); }, "two logs share one index"],
    "no transaction value": [(t) => { t.value = null; t.trace.calls[0].value = null; }, "missing transaction value"],
  };
  for (const [name, [change, reason]] of Object.entries(cases)) {
    const t = base(); change(t);
    const r = run(t), b = book(r), others = r.movements.filter((m) => m.kind !== "fee");
    check(`${name}: nothing but the fee is counted, and the reason is kept`, r.gaps.some((g) => g.reason === reason && g.ref === `${CHAIN}:${t.hash}`) && others.every((m) => m.traced === false)
      && !b.unresolved.length && !b.inner.length && !b.contributions.length && !b.economic.length && b.costs.length === 1 && b.quarantine.length === others.length, { gaps: r.gaps, b });
  }
  const purposed = base(); purposed.trace = null;
  const ref = refOf(purposed, 7);
  check("a stated purpose does not replace a missing trace", !book(run(purposed, { purposes: { [ref]: { purpose: "deposit", evidence_ref: "ev_1" } } })).contributions.length);
}

console.log("call tree");
{
  const t = tx({ to: ROUTER, value: "0", calls: [
    { path: [0], type: "call", from: ROUTER, to: W1, value: "10", reverted: true }, { path: [0, 0], type: "call", from: W1, to: W2, value: "11" },
    { path: [1], type: "delegatecall", from: ROUTER, to: EXT, value: "12" }, { path: [1, 0], type: "call", from: ROUTER, to: W2, value: "13" },
    { path: [2], type: "callcode", from: ROUTER, to: EXT, value: "14" }, { path: [3], type: "staticcall", from: ROUTER, to: EXT, value: "0" },
    { path: [4], type: "selfdestruct", from: ROUTER, to: W1, value: "15" }, { path: [5], type: "create2", from: ROUTER, to: A(0x99), value: "16" },
  ] });
  const amounts = (x) => of(run(x), "transfer").map((m) => BigInt(Math.round(Number(m.amount) * 1e18)).toString());
  check("reverted calls, delegate calls, callcode and static calls move nothing; the rest do", amounts(t).join() === "13,15,16", amounts(t));
  const mixed = structuredClone(t); mixed.trace.calls.reverse();
  check("the order of the calls in the answer changes nothing", JSON.stringify(run(mixed)) === JSON.stringify(run(t)));
  const made = tx({ to: null, created: A(0x77), value: "5" });
  check("a contract creation sends its value to the new contract", of(run(made), "transfer")[0].to === A(0x77), run(made));
  const failed = tx({ status: "failed", value: "1000", trace: null });
  const f = run(failed);
  const odd = run(tx({ status: "failed", trace: null, logs: [T(USD, W1, W2, "1")] }));
  check("a failed transaction that has logs is a contradiction: it is listed and nothing but the fee counts", odd.movements.length === 1 && odd.gaps.some((g) => g.reason === "a failed transaction has logs"), odd);
  check("a failed transaction costs its fee and moves nothing, and needs no trace", f.movements.length === 1 && f.movements[0].kind === "fee" && f.gaps.length === 0, f);
}

console.log("missing values are never 0");
{
  const noFee = run(tx({ fee: null, logs: [T(USD, W1, W2, "1")] })), b = book(noFee);
  check("an unstated fee is quarantined and listed", of(noFee, "fee")[0].amount === null && noFee.gaps.some((g) => g.reason === "fee not stated") && !b.costs.length && b.quarantine.length === 1 && b.inner.length === 1, { noFee, b });
  const unknown = run(tx({ logs: [T(A(0xbad), EXT, W1, "1000000")] }));
  check("a token that is not verified has no asset and no amount", unknown.gaps.some((g) => g.reason === "asset not verified") && book(unknown).quarantine.length === 1 && !book(unknown).unresolved.length, unknown);
  const twice = run(tx({ logs: [T(USD, W1, W2, "1")] }), { assets: [...assets, { chain: CHAIN, address: USD, asset_id: "ast_other", decimals: 8 }] });
  check("two entries for one contract: neither is taken", of(twice, "transfer")[0].asset_id === null, twice);
  const fine = run(tx({ logs: [T(USD, W1, W2, "1")] }), { assets: [assets[0], { chain: CHAIN, address: USD, asset_id: "ast_x", decimals: 24 }] });
  check("an amount finer than 18 decimals is refused, not rounded", fine.gaps.some((g) => /amount is not a supported decimal/.test(g.reason)) && book(fine).quarantine.length === 1, fine);
  const nft = run(tx({ logs: [{ address: USD, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", H(1), H(2), H(3)], data: "0x" }] }));
  check("an NFT transfer is listed, and is no amount", nft.movements.length === 1 && nft.gaps.some((g) => /without a fungible amount/.test(g.reason)), nft);
  const wrong = run([null, {}, { ...tx(), status: undefined }, { ...tx(), block: null }]);
  check("an unusable record gives no movement and one gap each", wrong.movements.length === 0 && wrong.gaps.length === 4, wrong);
}

console.log("routes");
{
  const WETH = A(0xc4), withOut = [...assets, { chain: CHAIN, address: WETH, asset_id: "ast_weth", decimals: 18, takes_fee: false }];
  const direct = tx({ to: ROUTER, logs: [T(USD, W1, P1, "200000000"), T(DAI, P1, P2, "199500000000000000000"), E(P1, SYNC), E(P1, SWAP), T(WETH, P2, W1, "65500000000000000"), E(P2, SWAP)] });
  const r = run(direct, { assets: withOut }), b = book(r), e = b.economic[0];
  check("200 in, 0.0655 out is one swap; the 399.50 of pool inputs stay venue activity", b.economic.length === 1 && e.gave.amount === "200" && e.received.amount === "0.0655" && e.pool_leg_inputs_total === "399.50" && e.hops === 3 && !b.unresolved.length, b);
  const held = structuredClone(direct);
  held.logs.splice(1, 1, { ...held.logs[1], to: ROUTER }, { ...held.logs[1], from: ROUTER });
  held.logs.forEach((l, i) => { l.logIndex = 7 + i; });
  const h = book(run(held, { assets: withOut }));
  check("a router that holds the token between two pools does not count it twice", h.economic[0]?.pool_leg_inputs_total === "399.50" && h.unresolved.length === 1 && h.unresolved[0].direction === "none", h);
  const lp = structuredClone(direct); lp.logs.push({ ...E(P2, MINT), blockNumber: 100, blockHash: block.hash, transactionHash: lp.hash, logIndex: 13 });
  check("a pool that also had liquidity added is not taken as a swap", !book(run(lp, { assets: withOut })).economic.length);
  check("without a verified venue nothing is a swap: every transfer stays unresolved", !book(run(direct, { assets: withOut, venues: [] })).economic.length && book(run(direct, { assets: withOut, venues: [] })).unresolved.length === 3);
  check("a venue without evidence, or of another chain, is not used", [{ evidence_ref: "" }, { chain: "eip155:10" }].every((o) => !of(run(direct, { assets: withOut, venues: venues.map((v) => ({ ...v, ...o })) }), "swap_leg").length));
  const blind = structuredClone(direct); blind.trace = null;
  const q = book(run(blind, { assets: withOut }));
  check("a swap without its trace is no swap yet", !q.economic.length && !q.legs.length && q.quarantine.length === 3, q);
  const unreadable = structuredClone(direct); unreadable.logs.push({ ...E(DAI, TRANSFER), blockNumber: 100, blockHash: block.hash, transactionHash: unreadable.hash, logIndex: 13 });
  check("a swap with a transfer that cannot be read is no swap", !book(run(unreadable, { assets: withOut })).economic.length);
  for (const [name, change] of [["pays a native part", (t) => { t.value = t.trace.calls[0].value = "1000000000000000000"; }], ["gets a native part", (t) => { t.trace.calls.push({ path: [0], type: "call", from: ROUTER, to: W1, value: "7" }); }]]) {
    const t = structuredClone(direct); change(t); const x = run(t, { assets: withOut }), y = book(x);
    check(`a member who also ${name}: the swap is left open, because its amount would be too low`, !y.economic.length && y.quarantine.some((q) => /ambiguous route/.test(q.reason)) && x.gaps.some((g) => /native asset/.test(g.reason)) && y.unresolved.length === 1, y);
  }
  const inside = structuredClone(direct); inside.trace.calls.push({ path: [0], type: "call", from: ROUTER, to: P1, value: "7" });
  check("native value between contracts does not touch the swap of the member", book(run(inside, { assets: withOut })).economic.length === 1);
  const via = book(run(tx({ to: ROUTER, logs: [T(USD, W1, ROUTER, "1"), T(USD, ROUTER, P1, "1"), E(P1, SWAP), T(DAI, P1, W1, "1")] })));
  check("a member who paid the router and not the pool: left open with the reason, not guessed", !via.economic.length && via.unresolved.length === 1 && via.quarantine.some((x) => /0 member inputs/.test(x.reason)), via);
}

console.log("purposes and tokens that take a fee");
{
  const t = tx({ from: EXT, logs: [T(USD, EXT, W1, "500000000")] }), ref = refOf(t, 7);
  const dep = book(run(t, { purposes: { [ref]: { purpose: "deposit", evidence_ref: "ev_1" } } }));
  check("a deposit with evidence is a contribution", dep.contributions.length === 1 && dep.contributions[0].amount === "500", dep);
  const bare = run(t, { purposes: { [ref]: { purpose: "deposit" } } });
  check("a purpose without evidence is not used", !book(bare).contributions.length && bare.gaps.some((g) => g.reason === "purpose has no evidence"), bare);
  const rep = tx({ from: EXT, logs: [T(USD, EXT, P1, "75000000")] });
  const r = book(run(rep, { purposes: { [refOf(rep, 7)]: { purpose: "repayment", on_behalf_of: W2, evidence_ref: "ev_2" } } }));
  check("a repayment by someone else for a member is a delegated repayment", r.contributions[0]?.kind === "delegated_repayment" && r.contributions[0].amount === "75", r);
  const f = tx({ logs: [T(FOT, W1, W2, "10000")] });
  const open = run(f);
  check("a token that takes a fee: what arrived must be proven", book(open).quarantine.length === 1 && open.gaps.some((g) => /what arrived is not proven/.test(g.reason)), open);
  const unproven = run(f, { arrivals: { [refOf(f, 7)]: { units: "9800" } } });
  check("an arrived amount without its evidence is not used", book(unproven).quarantine.length === 1 && unproven.movements.every((m) => m.received_amount === undefined), unproven);
  for (const takes_fee of [undefined, null, "no"]) {
    const un = run(tx({ logs: [T(USD, W1, W2, "5")] }), { assets: [assets[0], { chain: CHAIN, address: USD, asset_id: "ast_usd", decimals: 6, takes_fee }] });
    check(`takes_fee ${takes_fee}: not known is not "no fee"`, book(un).quarantine.length === 1 && !book(un).inner.length && un.gaps.some((g) => /not known whether the token takes a fee/.test(g.reason)), un);
  }
  const known = book(run(f, { arrivals: { [refOf(f, 7)]: { units: "9800", evidence_ref: "ev_3" } } }));
  check("with proof, 100 sent and 98 arrived is a 2.00 cost", known.inner[0]?.received === "98" && known.costs.some((c) => c.kind === "fee_on_transfer" && c.amount === "2.00"), known);
  const more = book(run(f, { arrivals: { [refOf(f, 7)]: { units: "10001", evidence_ref: "ev_3" } } }));
  check("more arrived than was sent: quarantined", !more.inner.length && more.quarantine.length === 1, more);
}

console.log("repeated records and replaced branches");
{
  const t = tx({ from: EXT, logs: [T(USD, EXT, W1, "500000000"), T(DAI, W1, W2, "1")] }), purposes = { [refOf(t, 7)]: { purpose: "deposit", evidence_ref: "ev_1" } };
  const again = structuredClone(t); again.logs.reverse(); again.logs.push(structuredClone(again.logs[0]));
  check("the same logs in another order, one of them twice, give the same movements", JSON.stringify(run(again)) === JSON.stringify(run(t)));
  const two = book(run([t, again], { purposes }));
  check("a record delivered twice counts once", two.duplicates.length === 3 && two.contributions.length === 1 && two.inner.length === 1, two);
  const moved = structuredClone(t); moved.block = { number: 101, hash: H(0xb101) }; for (const l of moved.logs) { l.blockNumber = 101; l.blockHash = moved.block.hash; }
  const both = book(run([t, moved], { purposes }));
  check("one transaction in two competing blocks: neither is taken", !both.contributions.length && both.quarantine.every((q) => q.reason === "conflicting receipt content"), both);
  const runs = [["b1", t, "1557.40"], ["b2", moved, "1555.20"]].map(([id, rec, close]) => ({ members, branch: { id, head_hash: rec.block.hash }, movements: run(rec, { purposes }).movements, valuation: { start: "1040", close, contributions: ["500"] } }));
  const rb = replayBranches(runs);
  check("1,040 + 500 → 1,557.40 is 17.40; on the replacement branch 15.20; both manifests are kept", rb[0].pnl === "17.40" && rb[1].pnl === "15.20" && rb[0].manifest_hash !== rb[1].manifest_hash, rb);
  check("the contribution comes from the chain record", netPnl({ start: "1040", close: "1557.40", contributions: reconcile(runs[0]).contributions.map((c) => c.amount) }).pnl === "17.40");
  const late = structuredClone(t); late.trace = null;
  check("a later, fuller record has another evidence revision", run(late).movements[0].evidence_revision !== run(t).movements[0].evidence_revision);
  const plain = tx({ to: EXT, value: "3" }), sibling = { ...structuredClone(plain), block: { number: plain.block.number, hash: H(0xb100b) } };
  check("two blocks at one height give two evidence revisions", run(plain).movements[0].evidence_revision !== run(sibling).movements[0].evidence_revision);
  const many = [t, tx({ logs: [T(USD, W1, W2, "2")] }), tx({ value: "3", to: EXT })];
  check("the order of the records changes nothing", JSON.stringify(run(many)) === JSON.stringify(run([...many].reverse())));
}

console.log("against a ledger that executes the calls");
{
  let s = 849; const rnd = (n) => (s = (s * 48271) % 2147483647) % n;
  const people = [W1, W2, EXT, ROUTER, P1], wrong = [], blind = [];
  for (let round = 0; round < 400; round++) {
    const bal = new Map(), key = (a, x) => `${a}|${x}`;
    const shift = (from, to, asset, n) => { bal.set(key(from, asset), (bal.get(key(from, asset)) ?? 0n) - n); if (to) bal.set(key(to, asset), (bal.get(key(to, asset)) ?? 0n) + n); };
    const records = [];
    for (let k = 0; k < 3; k++) {
      let logs = []; const first = rnd(50); const calls = [];
      const pick = () => people[rnd(people.length)];
      // Runs one call: value first, then events and inner calls; a revert restores both.
      const exec = (path, from, to, value, type, depth, mayRevert, self = to) => {
        const saved = new Map(bal), savedLogs = logs.slice(), c = { path, type, from, to, value: String(value) };
        calls.push(c);
        if (type === "call") shift(from, to, "ast_eth", value);
        let child = 0;
        for (let i = rnd(4); i > 0; i--) {
          if (rnd(2)) { const token = [USD, DAI][rnd(2)], a = pick(), b = pick(), n = BigInt(rnd(1e6)); shift(a, b, token === USD ? "ast_usd" : "ast_dai", n); logs.push(T(token, a, b, String(n))); }
          else if (depth < 3) { const t = ["call", "call", "delegatecall"][rnd(3)]; const next = pick(); exec([...path, child++], self, next, t === "call" ? BigInt(rnd(1e6)) : value, t, depth + 1, true, t === "call" ? next : self); }
        }
        if (mayRevert && rnd(4) === 0) { c.reverted = true; bal.clear(); for (const [x, y] of saved) bal.set(x, y); logs = savedLogs; }
      };
      const from = pick(), to = pick(), value = BigInt(rnd(3) ? rnd(1e6) : 0), fee = BigInt(1 + rnd(1e6));
      shift(from, null, "ast_eth", fee);
      if (rnd(6) === 0) records.push(tx({ from, to, value: String(value), fee: String(fee), status: "failed", trace: null }));
      else { exec([], from, to, value, "call", 0, false); records.push(tx({ from, to, value: String(value), fee: String(fee), logs: logs.map((l, i) => ({ ...l, logIndex: first + i })), trace: { complete: true, calls } })); }
    }
    const scale = { ast_eth: 18, ast_dai: 18, ast_usd: 6 };
    const units = (text, asset) => { const [i, f = ""] = text.replace("-", "").split("."); const n = BigInt(i + f.padEnd(18, "0").slice(0, scale[asset])); return text.startsWith("-") ? -n : n; };
    const r = run(records, { venues: [] }), got = new Map();
    for (const m of r.movements) { const n = units(m.amount, m.asset_id); got.set(key(m.from, m.asset_id), (got.get(key(m.from, m.asset_id)) ?? 0n) - n); if (m.kind !== "fee") got.set(key(m.to, m.asset_id), (got.get(key(m.to, m.asset_id)) ?? 0n) + n); }
    for (const k of new Set([...bal.keys(), ...got.keys()])) if ((bal.get(k) ?? 0n) !== (got.get(k) ?? 0n)) wrong.push([round, k]);
    // And through reconcile(): what the book lost or gained is what it lists as unresolved or as a cost.
    const b = book(r), net = {};
    for (const u of b.unresolved) if (u.direction !== "none" && u.reason !== "fee not paid by a member") net[u.asset_id] = (net[u.asset_id] ?? 0n) + (u.direction === "in" ? 1n : -1n) * units(u.amount, u.asset_id);
    for (const c of b.costs) net[c.asset_id] = (net[c.asset_id] ?? 0n) - units(c.amount, c.asset_id);
    for (const a of Object.keys(scale)) if ((net[a] ?? 0n) !== members.reduce((t, w) => t + (bal.get(key(w, a)) ?? 0n), 0n)) wrong.push([round, "book", a]);
    if (r.gaps.length || b.quarantine.length) wrong.push([round, "gap", r.gaps, b.quarantine]);
    const cut = structuredClone(records); for (const t of cut) t.trace = null;
    if (run(cut).movements.some((m) => m.kind !== "fee" && m.traced !== false)) blind.push(round);
  }
  check("400 random sets of transactions: every wallet and asset changes by exactly what the ledger says", wrong.length === 0, wrong.slice(0, 4));
  check("the same sets without traces: nothing but fees counts", blind.length === 0, blind);
}

console.log("rows as the RPC adapter returns them, on the simulated chain");
{
  const chain = createChain({ profile: "evm", seed: "flow-movements" });
  chain.mint(W1, 1_000_000n).advance(1);
  chain.transfer(W1, W2, 250_000n).advance(1);
  const ep = createEndpoint(chain, { id: "sim" });
  // The simulator does not name transactions: one is derived from the block and the log index.
  const name = (l) => "0x" + (BigInt(l.blockHash) ^ (BigInt(l.logIndex) + 1n)).toString(16).padStart(64, "0");
  const one = (q) => { const r = handleRpc(ep, q); if (q.method === "eth_getLogs" && r.result) for (const l of r.result) l.transactionHash = name(l); return r; };
  const { adapter } = createHttpsRpcAdapter({ endpointId: "sim", readClass: "interactive", expected: { networkId: chain.networkId, genesisHash: chain.genesisHash }, transport: { async send(b) { return Array.isArray(b) ? b.map(one) : one(b); } } });
  const read = async () => {
    const r = await adapter.getLogs({ fromBlock: 2, toBlock: 2 });
    const [l] = r.value;
    return { l, record: { chain: chain.networkId, hash: l.transactionHash, block: { number: l.blockNumber, hash: l.blockHash }, from: l.from, to: l.address, value: "0", fee: "1", status: "ok", logs: r.value, logs_complete: true, trace: { complete: true, calls: [{ path: [], type: "call", from: l.from, to: l.address, value: "0" }] } } };
  };
  const before = await read();
  const own = [{ chain: chain.networkId, native: true, asset_id: "ast_eth", decimals: 18 }, { chain: chain.networkId, address: before.l.address, asset_id: "ast_sim", decimals: 6, takes_fee: false }];
  const go = (t) => book(movementsFrom({ transactions: [t], members, assets: own }));
  const b = go(before.record);
  check("a transfer read through the adapter becomes one internal movement of 0.25", b.inner.length === 1 && b.inner[0].amount === "0.25" && !b.quarantine.length, b);
  chain.reorg(1, [[{ type: "transfer", from: W1, to: W2, amount: 100_000n }]]);
  const after = await read(), c = go(after.record);
  check("after a reorganization the new record gives 0.1, and its manifest differs", c.inner[0]?.amount === "0.1" && c.manifest_hash !== b.manifest_hash, c);
  const stale = go({ ...after.record, logs: before.record.logs });
  check("logs of the replaced block under the new transaction are not counted", !stale.inner.length, stale);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
