// Risk R6 (#765): cross-chain claim conservation. Synthetic route, no RPC.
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
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
