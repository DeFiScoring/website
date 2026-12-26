// Risk R1 (#760): position counting, exact share thresholds and identity-safe
// concentration. Synthetic positions and claims.
import { countPositions, lpCoverage, compareShare, underlyingConcentration } from "../worker/lib/risk/wallet-completeness.js";
import { scanScope } from "../worker/lib/risk/scan-scope.js";
import { failedInputs } from "../worker/lib/score-inputs.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
{
  const ps = [{ id: "lp1", read: "ok", state: "active" }, ...Array.from({ length: 19 }, (_, i) => ({ id: "u" + i, read: "unchecked" }))];
  const c = countPositions(ps);
  check("1 known active LP + 19 unchecked → 1 active, 19 unknown, no credit for unread slots", c.active === 1 && c.unknown === 19 && c.closed === 0 && !c.complete, c);
  const c2 = countPositions([...Array.from({ length: 20 }, (_, i) => ({ id: "c" + i, read: "ok", state: "closed" })), { id: "x", read: "unchecked" }]);
  check("20 closed of 21 leaves one unassessed", c2.closed === 20 && c2.unassessed === 1 && c2.unknown === 1, c2);
  check("a failed read counts as unknown, not closed", countPositions([{ id: "f", read: "failed", state: "closed" }]).unknown === 1);
}
{
  // >80%: amounts in raw units so 80.04% etc. are exact. total 100000.
  const T = 100000n, rule = { num: 80, den: 100, op: "gt" };
  const at = (part) => compareShare(part, T, rule).result;
  check("80.04% triggers", at(80040n) === "triggered");
  check("80.06% triggers", at(80060n) === "triggered");
  check("exactly 80% does not trigger (strict >)", at(80000n) === "not_triggered" && compareShare(80000n, T, rule).equal);
  check("79.996% (which rounds to 80.00% for display) does not trigger", at(79996n) === "not_triggered");
  check("80.004% (which rounds to 80.00% for display) triggers: integers compared before rounding", at(80004n) === "triggered");
  // both input orders: the part summed from legs in either order
  const legs = [50020n, 30020n];
  const sumA = legs.reduce((a, b) => a + b, 0n), sumB = [...legs].reverse().reduce((a, b) => a + b, 0n);
  check("both input orders give the same exact answer", compareShare(sumA, T, rule).result === compareShare(sumB, T, rule).result && at(sumA) === "triggered");
  check("zero total is not defined, never a trigger", compareShare(0n, 0n, rule).result === "not_defined");
}
{
  const ex = [
    { id: "e_eth", network: "ethereum", amount: 4000, symbol: "XUSD", claim_id: "clm_test_x", claim_verified: true },
    { id: "e_arb", network: "arbitrum", amount: 3000, symbol: "XUSD", claim_id: "clm_test_x", claim_verified: true, bridge: "brg_test_canonical" },
    { id: "e_op", network: "optimism", amount: 3000, symbol: "XUSD.e", claim_id: "clm_test_x", claim_verified: true, bridge: "brg_test_third_party" },
  ];
  const c = underlyingConcentration(ex);
  check("4,000 + 3,000 + 3,000 backed by one verified claim → 100% underlying concentration",
    c.groups.length === 1 && c.groups[0].basis === "verified_claim" && c.groups[0].share_num === c.groups[0].share_den && c.total === "10000", c.groups);
  check("separate network and bridge exposures are preserved", c.rows.length === 3 && c.groups[0].members.map((m) => m.bridge).filter(Boolean).length === 2);
  const tickerOnly = underlyingConcentration([{ id: "a", network: "ethereum", amount: 4000, symbol: "XUSD" }, { id: "b", network: "bsc", amount: 6000, symbol: "XUSD" }]);
  check("a matching ticker alone never merges identities", tickerOnly.groups.length === 2 && tickerOnly.groups.every((g) => g.basis === "unmerged"));
  const unverified = underlyingConcentration([{ ...ex[0] }, { ...ex[1], claim_verified: false }]);
  check("an unverified claim does not merge", unverified.groups.length === 2);
}
{
  const s = scanScope({ filter: "ethereum", chains: ["ethereum"], defaultChains: ["ethereum", "arbitrum"], at: 0 });
  check("scan scope: a filtered scan is incomplete, says why and carries its time", !s.complete && s.excluded_from_history.includes("chain_filter") && s.scanned_at === "1970-01-01T00:00:00.000Z");
  check("scan scope: the default set with no failure is complete", scanScope({ chains: ["arbitrum", "ethereum"], defaultChains: ["ethereum", "arbitrum"] }).complete);
  check("scan scope: a failed input is incomplete", !scanScope({ chains: ["ethereum"], defaultChains: ["ethereum"], failed: true }).complete);
}
// Live LP reads: a failed read excludes the scan, the reader's own limit does not.
{
  const D = ["ethereum"], row = (p) => [{ chain: "ethereum", protocols: [{ protocol: "uniswap-v3-lp", chain: "ethereum", ...p }] }];
  const scope = (rows) => scanScope({ chains: D, defaultChains: D, positions: lpCoverage(rows).attempted });
  const inputs = (rows) => failedInputs({ defiByChain: rows }).map((f) => f.source).join();
  const read = row({ lpCount: 3, positionsAttempted: 3, positionsRead: 3, activeLpCount: 1 });
  check("a fully read wallet with one active LP is complete (active is not unread)", scope(read).complete && lpCoverage(read).summary.complete && inputs(read) === "", scope(read));
  const partial = row({ lpCount: 20, positionsAttempted: 20, positionsRead: 1, activeLpCount: 1 });
  const ps = lpCoverage(partial).summary;
  check("1 of 20 read: 1 active, 19 unknown, excluded and a failed input", ps.active === 1 && ps.unknown === 19 && ps.read_failed === 19 && scope(partial).excluded_from_history.join() === "positions_unread" && inputs(partial) === "uniswap-v3-lp:positions", ps);
  const over = row({ lpCount: 21, positionsAttempted: 20, positionsRead: 20, activeLpCount: 0 });
  const os = lpCoverage(over).summary;
  check("20 closed of 21, one past the limit: reported as unknown, scan still enters history", os.closed === 20 && os.not_attempted === 1 && os.unknown === 1 && !os.complete && scope(over).complete && inputs(over) === "", os);
  const noKey = row({ lpCount: 2, positionsAttempted: 0, positionsRead: null, activeLpCount: null });
  check("no batch provider: nothing is claimed as read, scan unchanged", lpCoverage(noKey).summary.not_attempted === 2 && scope(noKey).complete && inputs(noKey) === "");
  const noCount = row({ lpCountFailed: true });
  check("an unread position count excludes the scan and names the chain", !scope(noCount).complete && lpCoverage(noCount).summary.count_unread.join() === "ethereum" && inputs(noCount) === "uniswap-v3-lp:positions");
  const reports = (rows) => { const s = lpCoverage(rows).summary; return s.complete === false && s.count_unread.join() === "ethereum"; };
  const noProvider = row({ lpCountUnread: true });
  check("no provider for the count: reported as unread, scan still enters history", reports(noProvider) && scope(noProvider).complete && inputs(noProvider) === "", lpCoverage(noProvider));
  const leftOut = row({ unknown: true, reason: "chain_not_scanned" });
  check("a chain the reader leaves out: reported as unread, scan still enters history", reports(leftOut) && scope(leftOut).complete && inputs(leftOut) === "", lpCoverage(leftOut));
  const threw = row({ error: "boom" });
  check("a count read that throws is reported as unread and excludes the scan", reports(threw) && !scope(threw).complete && inputs(threw) === "uniswap-v3-lp", lpCoverage(threw));
  const lost = [{ chain: "ethereum", protocols: [], error: "boom" }];
  check("a chain that fails as a whole is reported as unread and excludes the scan", reports(lost) && !scope(lost).complete && inputs(lost) === "scan", lpCoverage(lost));
  check("no LP rows at all is complete", scope([]).complete && lpCoverage(undefined).summary.held === 0);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
