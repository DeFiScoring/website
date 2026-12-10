// #164 reconciliation: overlapping wrapped and bridged supply.
// Standalone: `node test/supply-netting-overlap.mjs`. Fixture-only (pure
// kernel, synthetic universe); see test/fixtures/cap/netting-overlap.mjs.
import { nettedUniverse, REASONS } from "../worker/lib/supply-netting.js";
import * as O from "./fixtures/cap/netting-overlap.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const { ids, dep, oracle } = O;
const run = (opts = {}) => nettedUniverse(O.assets, O.relationships, O.supplyObservations, O.prices, { asOf: O.AS_OF, tolerance: O.TOLERANCE, ...opts });
const uni = run();
const row = (u, id) => u.rows.find((r) => r.assetId === id);
const leg = (r, d) => r.legs.find((l) => l.deploymentId === d);

for (const [id, want] of Object.entries(oracle.status)) {
  check(`status of ${O.label(id)} is ${want}`, row(uni, id).status === want, { got: row(uni, id).status, reasons: row(uni, id).reasons });
}
check("netted total equals the hand-computed 4,051,000 exactly", uni.total.value === oracle.total, uni.total);
check("naive total equals the hand-computed 6,052,850", uni.naiveTotal.value === oracle.naive, uni.naiveTotal);
check("naive − netted is exactly the planted overlap (2,001,850)",
  BigInt(uni.naiveTotal.value.replace(".", "")) - BigInt(uni.total.value.replace(".", "")) === BigInt(oracle.planted) * 1_000_000n);
check("only NAT, USX and BRX are in the total; everything else is listed with a reason",
  JSON.stringify(uni.rows.filter((r) => r.inUniverseTotal).map((r) => r.assetId).sort()) === JSON.stringify([...oracle.inTotal].sort())
  && uni.notInTotal.length === O.assets.length - oracle.inTotal.length && uni.notInTotal.every((n) => n.reason), uni.notInTotal);

// Wrapped, then bridged.
{
  const w = row(uni, ids.wnat);
  check("WNAT: a wrapper of NAT, counted once via its underlying",
    w.representation?.kind === oracle.representation[ids.wnat].kind && w.representation.of === ids.nat && !w.inUniverseTotal
    && w.reasons.includes(REASONS.representation));
  check("WNAT: its own bridged leg is excluded and reconciles against escrow (150 = 150)",
    leg(w, dep.wnat10).counted === false && leg(w, dep.wnat10).reason === REASONS.bridgedLeg
    && w.residuals.length === 1 && w.residuals[0].reconciled === true, w.residuals);
  check("NAT counts its native supply only, never WNAT's legs", row(uni, ids.nat).counted.base === "1000" + "0".repeat(18));
}
// Bridged, then wrapped, then receipted.
{
  const u = row(uni, ids.usx);
  check("USX: native 1,000,000 + 50,000 counted; bridged 200,000 excluded",
    u.counted.base === "1050000000000" && u.counted.decimals === 6 && leg(u, dep.usxArb).counted === false, u.counted);
  check("USX: escrow 0.5 short of minted is within tolerance → reconciled, residual stated",
    u.residuals[0].reconciled === true && u.residuals[0].residual.base === "500000" && u.residuals[0].tolerance.base === "1000000", u.residuals);
  check("WUSX wraps USX (the bridged leg's asset), not in the total", row(uni, ids.wusx).representation?.of === ids.usx && !row(uni, ids.wusx).inUniverseTotal);
  check("SUSX is a receipt of WUSX: a representation of a representation stays out of the total",
    row(uni, ids.susx).representation?.kind === "reserve-backed-receipt" && row(uni, ids.susx).representation.of === ids.wusx && !row(uni, ids.susx).inUniverseTotal);
  const strict = run({ tolerance: undefined });
  check("without tolerance the 0.5 shortfall is unreconciled: withheld from the total (rule 4, rules 1.1.0)",
    row(strict, ids.usx).status === oracle.usxNoTolerance && row(strict, ids.usx).inUniverseTotal === false && row(strict, ids.usx).counted === null
      && row(strict, ids.usx).reasons.includes(REASONS.residual),
    { status: row(strict, ids.usx).status, reasons: row(strict, ids.usx).reasons, inTotal: row(strict, ids.usx).inUniverseTotal });
}
// Bridge backed by the wrapper's escrow.
{
  const c = row(uni, ids.can), w = row(uni, ids.wcan);
  check("CAN ↔ WCAN: bridged leg backed by the wrapper that wraps CAN is a cycle; both withheld, neither counted",
    c.status === "cycle-detected" && w.status === "cycle-detected" && c.counted === null && w.counted === null
    && c.reasons.includes(REASONS.cycle) && !c.inUniverseTotal && !w.inUniverseTotal, { c: c.reasons, w: w.reasons });
  check("…and the withheld CAN is in notInTotal with its status, not silently dropped",
    uni.notInTotal.some((n) => n.assetId === ids.can && n.reason === "cycle-detected"));
}
// One deployment bridged from two legs.
{
  const d = row(uni, ids.dup);
  check("DUP: a deployment bridged from two legs is withheld as an unresolved duplicate",
    d.status === "backing-unknown" && leg(d, dep.dup10).reason === REASONS.duplicateUnresolved && d.counted === null, d.reasons);
}
// Two bridge hops.
{
  const b = row(uni, ids.brx);
  check("BRX: two hops (1 → 10 → 137), both legs excluded, both reconciled, counted 1,000 once",
    b.counted.base === "1000000000" && [dep.brx10, dep.brx137].every((x) => leg(b, x).counted === false)
    && b.residuals.length === 2 && b.residuals.every((r) => r.reconciled), b.residuals);
  check("BRX: the second hop is backed by the first bridged leg, not by the native leg", leg(b, dep.brx137).backedBy === dep.brx10);
}
// History: the overlap is dated.
{
  const early = run({ asOf: O.BEFORE_WRAP });
  const w = row(early, ids.wnat);
  check("before the wraps-edge is valid, WNAT is standalone (no representation): its native leg counts",
    w.representation === null && w.status === oracle.beforeWrap.wnatStatus && w.inUniverseTotal === oracle.beforeWrap.wnatInTotal, { s: w.status, r: w.representation });
  check("…so the historical total is 5,251,000 (4,051,000 + WNAT 400 × 3,000), from the earlier observation round",
    early.total.value === oracle.beforeWrap.total, early.total);
}
// Determinism: order of inputs does not matter.
{
  const shuffled = nettedUniverse([...O.assets].reverse(), [...O.relationships].reverse(), [...O.supplyObservations].reverse(), O.prices, { asOf: O.AS_OF, tolerance: O.TOLERANCE });
  check("input order does not change the result", JSON.stringify(shuffled) === JSON.stringify(uni));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed (fixture-only)`);
process.exit(failed ? 1 : 0);
