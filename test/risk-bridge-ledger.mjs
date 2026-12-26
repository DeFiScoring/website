// Risk R6 (#765): cross-chain claim conservation. Synthetic route, no RPC.
import { readFileSync } from "node:fs";
import { Q } from "../worker/lib/risk/liquidation-journal.js";
import { openLedger, send, receipt, bankCredit, balances, billCoverage, competingInstructions, EVIDENCE, CLAIM_STATE, LEGACY_ROUTES } from "../worker/lib/risk/bridge-ledger.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const base = { route_version: "rv_test_1", source_event: "src_ev_1", message_id: "msg_1", beneficiary: "0xbene" };
const mk = (policy = {}) => openLedger({ route_version: "rv_test_1", source_chain: "chainA", destination_chain: "chainB", token: "XUSD",
  opening: { source: "10000", destination: "1000" }, policy: { supported_destinations: ["chainB"], ...policy } });
const ok = { origin_finalized: true, destination_seen: true, recipient: "0xbene", token: "XUSD" };

{
  const L = mk();
  send(L, { ...base, amount: "6000", at: "2026-12-01T00:00:00Z", deadline: "2026-12-01T06:00:00Z" });
  let b = balances(L);
  check("6,000 sent from 10,000: 4,000 source + 6,000 pending + 1,000 usable", b.source === "4000" && b.pending === "6000" && b.usable === "1000", b);
  check("the pending 6,000 is never credited to a bill", billCoverage(L, { id: "bill_1", amount: "5000" }).covered_by_usable === "1000");
  receipt(L, { ...base, ...ok, receipt_id: "r1", at: "2026-12-01T01:00:00Z" });
  b = balances(L);
  check("verified 1:1 receipt: 4,000 + 0 + 7,000", b.source === "4000" && b.pending === "0" && b.usable === "7000", b);
  receipt(L, { ...base, ...ok, receipt_id: "r1", at: "2026-12-01T01:00:00Z" });
  receipt(L, { ...base, ...ok, receipt_id: "r1-reindexed", at: "2026-12-01T01:05:00Z" });
  b = balances(L);
  check("repeated receipt indexing leaves totals unchanged", b.usable === "7000" && b.pending === "0", b);
  const conserved = Number(b.source) + Number(b.pending) + Number(b.usable);
  check("total is conserved at 11,000", conserved === 11000);
  check("token receipt does not establish bank credit", [...L.claims.values()][0].bank_credit === false);
  bankCredit(L, { ...base, bank_reference: "bank_test_1", at: "2026-12-01T03:00:00Z" });
  check("bank credit is recorded only from its own observation", [...L.claims.values()][0].bank_credit.reference === "bank_test_1");
}
{
  const cases = [
    ["finalized origin with missing destination", { origin_finalized: true, destination_seen: false }, EVIDENCE.AWAITING_DESTINATION, CLAIM_STATE.PENDING],
    ["proof at a strict boundary", { ...ok, proof_at: "2026-12-01T02:00:00Z", boundary_at: "2026-12-01T02:00:00Z" }, EVIDENCE.PROOF_AT_BOUNDARY, CLAIM_STATE.CHALLENGE],
    ["replaced proof", { ...ok, proof_replaced: true }, EVIDENCE.PROOF_REPLACED, CLAIM_STATE.PENDING],
    ["recipient mismatch", { ...ok, recipient: "0xother" }, EVIDENCE.RECIPIENT_MISMATCH, CLAIM_STATE.PENDING],
    ["wrong token", { ...ok, token: "YUSD" }, EVIDENCE.WRONG_TOKEN, CLAIM_STATE.PENDING],
    ["reverted source event", { ...ok, source_reverted: true }, EVIDENCE.SOURCE_REVERTED, CLAIM_STATE.UNRESOLVED],
    ["unsupported destination under strict policy", { ...ok, destination_chain: "chainZ" }, EVIDENCE.UNSUPPORTED_DESTINATION, CLAIM_STATE.PENDING],
  ];
  const seen = new Set();
  for (const [name, checks, ev, st] of cases) {
    const L = mk();
    send(L, { ...base, amount: "6000", at: "2026-12-01T00:00:00Z" });
    receipt(L, { ...base, ...checks, receipt_id: "r", at: "2026-12-01T02:00:00Z" });
    const c = [...L.claims.values()][0], b = balances(L);
    seen.add(c.evidence[0].state);
    check(`${name} → ${ev}, nothing credited`, c.evidence[0].state === ev && c.state === st && b.usable === "1000" && billCoverage(L, { id: "b", amount: "7000" }).shortfall === "6000", { ev: c.evidence, st: c.state, b });
  }
  check("all seven failure evidence states are distinct", seen.size === cases.length);
}
{
  const L = mk();
  send(L, { ...base, amount: "6000", at: "2026-12-01T00:00:00Z", deadline: "2026-12-01T06:00:00Z" });
  receipt(L, { ...base, ...ok, receipt_id: "late", received: "5985", fee: "10", at: "2026-12-01T07:00:00Z" });
  const c = [...L.claims.values()][0];
  check("receipt after deadline is late", c.late === true);
  receipt(L, { ...base, ...ok, receipt_id: "late", at: "2026-12-01T07:00:00Z" });
  receipt(L, { ...base, ...ok, receipt_id: "late-reindex", at: "2026-12-01T05:00:00Z" });
  check("a late receipt remains late on replay, even with an earlier-stamped re-index", c.late === true && balances(L).usable === "6985");
  const fee = L.entries.find((x) => x.kind === "fee"), conv = L.entries.find((x) => x.kind === "conversion_difference");
  check("actual fee (10) and conversion difference (5) are separate entries", fee?.amount === "10" && conv?.amount === "5", L.entries);
}
{
  const r = competingInstructions([{ id: "p5", nonce: 7, amount: "5000" }, { id: "p3", nonce: 7, amount: "3000" }]);
  check("same-nonce 5,000 and 3,000 proposals bound one branch to at most 5,000", r[0].mutually_exclusive && r[0].branch_bound === "5000");
  check("both obligations stay open until independently reconciled", r[0].obligations.every((o) => o.status === "open"));
  const r2 = competingInstructions([{ id: "p5", nonce: 7, amount: "5000" }, { id: "p3", nonce: 7, amount: "3000" }], { p5: true });
  check("reconciling one leaves the other open", r2[0].obligations.find((o) => o.id === "p3").status === "open");
  check("legacy routes: none supported, stated explicitly", LEGACY_ROUTES.supported.length === 0);
}
{
  const L = mk();
  receipt(L, { ...base, ...ok, receipt_id: "orphan", at: "2026-12-01T00:00:00Z" });
  check("a receipt with no send is an unresolved exception, never credited", L.exceptions.length === 1 && balances(L).usable === "1000");
}

/* ---------- independent reference and refusals ---------- */
const oracle = JSON.parse(readFileSync(new URL("./fixtures/risk-ledger-oracle.json", import.meta.url), "utf8")); // scripts/oracle/ledger_oracle.py, frozen
const refused = (f) => { try { f(); return false; } catch (e) { return e instanceof RangeError; } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
{
  const SAW = { verified: {}, reverted: { source_reverted: true }, boundary: { proof_at: "2026-12-01T02:00:00Z", boundary_at: "2026-12-01T02:00:00Z" }, replaced: { proof_replaced: true }, not_final: { origin_finalized: false } };
  const kept = (L) => L.entries.filter((e) => /^(fee|conversion_difference)/.test(e.kind)).reduce((a, e) => a.add(e.amount), Q.of(0)).toString();
  const bad = oracle.bridge.map((c) => {
    const L = openLedger({ route_version: "rv", source_chain: "chainA", destination_chain: "chainB", token: "XUSD", opening: { source: c.opening[0], destination: c.opening[1] }, policy: { supported_destinations: ["chainB"] } });
    for (const e of c.events) {
      const id = { ...base, source_event: `s${e.claim}`, at: "2026-12-01T03:00:00Z" };
      if (e.do === "send") send(L, { ...id, amount: e.amount }); else receipt(L, { ...id, ...ok, ...SAW[e.saw], receipt_id: e.id, received: e.received, fee: e.fee });
    }
    return { c, b: balances(L), k: kept(L), x: L.exceptions.map((e) => e.kind).filter((k) => k !== "receipt_without_send").sort() };
  }).filter(({ c, b, k, x }) => !Object.keys(c.balances).every((n) => b[n] === c.balances[n]) || k !== c.kept || !same(x, c.exceptions));
  check(`${oracle.bridge.length} random event histories match the independent reference exactly, fees and reversals included`, !bad.length, bad[0]);

  const at = "2026-12-01T01:00:00Z";
  const L = receipt(send(mk(), { ...base, amount: "6000", at }), { ...base, ...ok, receipt_id: "a", at, received: "5985", fee: "10" });
  receipt(L, { ...base, ...ok, receipt_id: "b", at, proof_at: at, boundary_at: at });
  check("a later unverified observation leaves a credited claim as it is", balances(L).usable === "6985" && balances(L).challenge === "0", balances(L));
  receipt(L, { ...base, ...ok, receipt_id: "c", at, source_reverted: true });
  check("a source reverted after the credit: 6,000 unresolved, 1,000 usable, never both", balances(L).usable === "1000" && balances(L).unresolved === "6000" && kept(L) === "0", balances(L));
  check("…and it covers no bill", billCoverage(L, { id: "b", amount: "5000" }).covered_by_usable === "1000");
  const M = send(send(mk(), { ...base, amount: "6000", at }), { ...base, amount: "7000", at });
  send(M, { ...base, source_event: "other", amount: "4001", at });
  check("a send with another amount, or above what the source holds, is an exception and moves nothing", same(M.exceptions.map((e) => e.kind), ["conflicting_send", "send_exceeds_source"]) && balances(M).source === "4000" && balances(M).pending === "6000", M.exceptions);
  const N = () => send(mk(), { ...base, amount: "6000", at, deadline: "2026-12-01T06:00:00Z" });
  check("negative amounts and an unreadable deadline are refused", refused(() => send(mk(), { ...base, amount: "-1", at })) && refused(() => receipt(N(), { ...base, ...ok, at, received: "-5" })) && refused(() => receipt(N(), { ...base, ...ok, at, fee: "-5" })) && refused(() => send(mk(), { ...base, amount: "1", deadline: "soon" })));
  check("an unreadable proof time does not verify", balances(receipt(N(), { ...base, ...ok, at, proof_at: "x", boundary_at: at })).usable === "1000");
  check("a deadline with an unreadable receipt time is not known to be met", [...receipt(N(), { ...base, ...ok, at: "x" }).claims.values()][0].late === null);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
