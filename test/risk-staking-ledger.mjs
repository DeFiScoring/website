// Risk R10 (#769): staking and restaking losses while a withdrawal is pending. Synthetic strategies.
import { readFileSync } from "node:fs";
import { openStake, exposure, requestWithdrawal, transferReceipt, terminalRecovery, exitAlternatives, chooseExit, restakingAllocation, UNSUPPORTED_CASES } from "../worker/lib/risk/staking-ledger.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
// Independent reference: plain integer replay of the same fixture.
function referenceReplay({ underlying, penalties, cutoffMs }) {
  let loss = 0;
  for (const p of penalties) if (Date.parse(p.interval_end) <= cutoffMs) loss += Number(p.amount);
  return Math.max(0, underlying - loss);
}
const T = (h) => new Date(Date.UTC(2026, 11, 1) + h * 3.6e6).toISOString();
{
  const s = openStake({ id: "stk_test_1", holder: "0xa", shares: "80", rate: "1.25", operator: "op_test_1", product_version: "pv_test_1" });
  check("100 underlying backing 80 shares at 1.25 is one exposure of 100", exposure(s).economic_exposure === "100");
  requestWithdrawal(s, { receipt_id: "wr_1", shares: "80", requested_at: T(0) });
  const e = exposure(s);
  check("a withdrawal receipt replacing the shares adds no capital", e.economic_exposure === "100" && e.shares_underlying === "0" && e.receipts_underlying === "100", e);
  const tr = transferReceipt(s, { receipt_id: "wr_1", to: "0xb" });
  check("a transferred receipt updates the holder without changing total claims", s.receipts[0].holder === "0xb" && tr.before === tr.after);

  const r = s.receipts[0];
  const pens = [{ kind: "consensus", amount: "10", interval_end: T(10) }];
  const pass = terminalRecovery(r, { version: "lp_test_1", reviewed: true, rule: "pass_through_until_finalization" }, pens, { finalized_at: T(24) });
  check("pass-through model: a 10-unit penalty before finalization → recovery 90", pass.recovery === "90" && pass.consensus_penalty === "10", pass);
  check("…matches the independent replay", Number(pass.recovery) === referenceReplay({ underlying: 100, penalties: pens, cutoffMs: Date.parse(T(24)) }));
  const early = terminalRecovery(r, { version: "lp_test_2", reviewed: true, rule: "documented_cutoff", cutoff_at: T(5) }, pens, { finalized_at: T(24) });
  check("documented earlier cutoff applies the alternative rule → recovery 100", early.recovery === "100" && early.applied === 0, early);
  check("…matches the independent replay", Number(early.recovery) === referenceReplay({ underlying: 100, penalties: pens, cutoffMs: Date.parse(T(5)) }));
  const missing = terminalRecovery(r, { version: "lp_test_3", reviewed: true, rule: "documented_cutoff" }, pens, { finalized_at: T(24) });
  check("missing cutoff → unresolved exposure", missing.state === "unresolved" && missing.reason === "penalty_cutoff_missing" && missing.exposure === "100");
  check("an unreviewed policy is unresolved", terminalRecovery(r, { version: "x", reviewed: false }, pens, { finalized_at: T(24) }).state === "unresolved");
  const svc = terminalRecovery(r, { version: "lp_test_1", reviewed: true, rule: "pass_through_until_finalization" }, [...pens, { kind: "service", amount: "3", interval_end: T(12) }], { finalized_at: T(24) });
  check("consensus and service penalties are reported separately", svc.consensus_penalty === "10" && svc.service_penalty === "3" && svc.recovery === "87");

  const alts = exitAlternatives(r, { sale_quote_discount: "0.02", redemption_eta_days: 9 });
  check("a quoted sale discount and a delayed redemption are separate alternatives", alts.alternatives[0].proceeds === "98" && alts.alternatives[1].time_to_cash_days === 9 && alts.alternatives[1].market_discount === "0");
  check("counting a sale and a redemption together is refused", chooseExit(alts, ["secondary_sale", "protocol_redemption"]).error === "exits_are_mutually_exclusive");
  check("choosing one route returns only that one", chooseExit(alts, ["protocol_redemption"]).proceeds === "100");
}
{
  const a = restakingAllocation({ underlying: "100", operators: [{ id: "op1", allocated: "100" }, { id: "op2", allocated: "60" }] });
  check("restaking: allocation to two operators reuses the same 100, flagged, not new capital", a.over_allocated && a.underlying === "100");
  check("an unsupported-case list is published", UNSUPPORTED_CASES.length >= 4 && UNSUPPORTED_CASES.some((c) => c.startsWith("frequency")));
}

/* ---------- independent reference and refusals ---------- */
const oracle = JSON.parse(readFileSync(new URL("./fixtures/risk-ledger-oracle.json", import.meta.url), "utf8")); // scripts/oracle/ledger_oracle.py, frozen
const refused = (f) => { try { f(); return false; } catch (e) { return e instanceof RangeError; } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
{
  const bad = oracle.staking.map((c) => {
    const s = openStake({ id: "s", holder: "0xa", shares: c.shares, rate: c.rate, operator: "o", product_version: "p" });
    requestWithdrawal(s, { receipt_id: "w", shares: c.withdraw, requested_at: c.requested_at });
    return { c, e: exposure(s), o: terminalRecovery(s.receipts[0], c.policy, c.penalties, { finalized_at: c.finalized_at }) };
  }).filter(({ c, e, o }) => !same(e, c.exposure) || !Object.keys(c.out).every((k) => o[k] === c.out[k]));
  check(`${oracle.staking.length} withdrawals match the independent reference exactly`, !bad.length, bad[0]);
  const stake = () => openStake({ id: "s", holder: "0xa", shares: "80", rate: "1.25", operator: "o", product_version: "p" });
  const s = requestWithdrawal(stake(), { receipt_id: "w", shares: "40", requested_at: T(0) });
  const end = (penalty, finalized_at = T(24)) => terminalRecovery(s.receipts[0], { version: "v", reviewed: true, rule: "pass_through_until_finalization" }, [{ kind: "consensus", amount: "10", interval_end: T(10), ...penalty }], { finalized_at });
  check("a penalty that cannot be placed leaves the exposure unresolved, never a full recovery",
    end({ interval_end: "soon" }).reason === "penalty_interval_unreadable" && end({ interval_start: T(20), interval_end: T(10) }).reason === "penalty_interval_unreadable"
    && end({ kind: "other" }).reason === "penalty_kind_unknown" && end({}, "later").reason === "penalty_cutoff_unreadable"
    && end({ interval_start: T(20), interval_end: T(30) }).reason === "penalty_interval_spans_cutoff" && end({ interval_end: "soon" }).exposure === "50");
  check("a negative penalty, a discount above 1, and more shares than the stake has are refused",
    refused(() => end({ amount: "-10" })) && refused(() => exitAlternatives(s.receipts[0], { sale_quote_discount: "1.5" })) && refused(() => requestWithdrawal(s, { receipt_id: "x", shares: "41", requested_at: T(1) })));
  check("a receipt id is used once, and a refused request changes nothing", refused(() => requestWithdrawal(s, { receipt_id: "w", shares: "1", requested_at: T(1) })) && exposure(s).shares_underlying === "50" && s.receipts.length === 1);
  check("a premium is a negative discount", exitAlternatives(s.receipts[0], { sale_quote_discount: "-0.02" }).alternatives[0].proceeds === "51");
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
