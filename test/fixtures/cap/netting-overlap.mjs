// Overlapping wrapped and bridged supply (#164 reconciliation). Synthetic
// values only: no asset, chain balance or price here describes a real token.
// The oracle at the bottom is worked out by hand, not by the library.
import { fid, label } from "./netting-universe.mjs";

export const T0 = Date.UTC(2026, 10, 30);       // valid_from of every edge
export const AS_OF = Date.UTC(2026, 11, 1);
export const WRAP_FROM = AS_OF - 6 * 3_600_000;  // the WNAT wraps-edge starts later than the rest
export const BEFORE_WRAP = WRAP_FROM - 1;
const OBS = AS_OF - 60_000;
const EARLY = AS_OF - 12 * 3_600_000;            // an earlier round of the same observations

const A = (l) => fid("ast", `overlap:${l}`);
const D = (l) => fid("dep", `overlap:${l}`);

export const ids = {
  nat: A("NAT"), wnat: A("WNAT"), usx: A("USX"), wusx: A("WUSX"), susx: A("SUSX"),
  can: A("CAN"), wcan: A("WCAN"), dup: A("DUP"), brx: A("BRX"),
};
export const dep = {
  nat: D("NAT@slip44"),
  wnat1: D("WNAT@eip155:1"), wnat10: D("WNAT@eip155:10 bridged"),
  usx1: D("USX@eip155:1"), usxArb: D("USX@eip155:42161 bridged"), usxBase: D("USX@eip155:8453 native"),
  wusx: D("WUSX@eip155:42161"), susx: D("SUSX@eip155:42161"),
  can1: D("CAN@eip155:1"), can10: D("CAN@eip155:10 bridged from WCAN escrow"), wcan1: D("WCAN@eip155:1"),
  dup1: D("DUP@eip155:1"), dup56: D("DUP@eip155:56"), dup10: D("DUP@eip155:10 bridged twice"),
  brx1: D("BRX@eip155:1"), brx10: D("BRX@eip155:10 bridged"), brx137: D("BRX@eip155:137 bridged from the bridge"),
};
export { label };

const one = (id, decimals = 18) => ({ id, decimals });
export const assets = [
  // A native coin, and its 1:1 wrapper which is itself bridged to a second chain.
  { id: ids.nat, deployments: [one(dep.nat)] },
  { id: ids.wnat, deployments: [one(dep.wnat1), one(dep.wnat10)] },
  // A stablecoin with native issuance on two chains and a bridged leg; a
  // wrapper of the bridged leg; and a receipt of that wrapper.
  { id: ids.usx, deployments: [one(dep.usx1, 6), one(dep.usxArb, 6), one(dep.usxBase, 6)] },
  { id: ids.wusx, deployments: [one(dep.wusx, 6)] },
  { id: ids.susx, deployments: [one(dep.susx, 6)] },
  // A canonical asset whose bridged leg is backed by its own wrapper's escrow.
  { id: ids.can, deployments: [one(dep.can1), one(dep.can10)] },
  { id: ids.wcan, deployments: [one(dep.wcan1)] },
  // One deployment claimed as bridged from two different legs.
  { id: ids.dup, deployments: [one(dep.dup1, 6), one(dep.dup56, 6), one(dep.dup10, 6)] },
  // Two bridge hops: 1 → 10 → 137, each against escrow on the previous leg.
  { id: ids.brx, deployments: [one(dep.brx1, 6), one(dep.brx10, 6), one(dep.brx137, 6)] },
];

const edge = (kind, from_id, to_id, extra = {}) => ({
  kind, from_id, to_id, ratio: null, state: "current", valid_from: T0, valid_to: null,
  source_ref: "steward", evidence_locator: `fixture://evidence/${label(from_id)}->${label(to_id)}`, ...extra,
});
export const relationships = [
  edge("wraps", ids.wnat, ids.nat, { ratio: "1", valid_from: WRAP_FROM }),
  edge("bridged_from", dep.wnat10, dep.wnat1),
  edge("bridged_from", dep.usxArb, dep.usx1),
  edge("wraps", ids.wusx, ids.usx, { ratio: "1" }),
  edge("receipt_of", ids.susx, ids.wusx),
  edge("wraps", ids.wcan, ids.can, { ratio: "1" }),
  edge("bridged_from", dep.can10, dep.wcan1),
  edge("bridged_from", dep.dup10, dep.dup1),
  edge("bridged_from", dep.dup10, dep.dup56),
  edge("bridged_from", dep.brx10, dep.brx1),
  edge("bridged_from", dep.brx137, dep.brx10),
];

const tok = (whole, decimals, frac = "") => whole + frac.padEnd(decimals, "0");
const sup = (subject_id, base, decimals) => ({ subject_id, measure: "circulating", base, decimals, observed_at: OBS, status: "observed" });
const esc = (subject_id, base, decimals) => ({ subject_id, measure: "escrow", base, decimals, observed_at: OBS, status: "observed" });

const current = [
  sup(dep.nat, tok("1000", 18), 18),
  sup(dep.wnat1, tok("400", 18), 18),
  sup(dep.wnat10, tok("150", 18), 18), esc(dep.wnat10, tok("150", 18), 18),
  sup(dep.usx1, tok("1000000", 6), 6),
  sup(dep.usxArb, tok("200000", 6), 6), esc(dep.usxArb, tok("199999", 6, "5"), 6), // 0.5 short of minted
  sup(dep.usxBase, tok("50000", 6), 6),
  sup(dep.wusx, tok("80000", 6), 6),
  sup(dep.susx, tok("60000", 6), 6),
  sup(dep.can1, tok("500", 18), 18),
  sup(dep.can10, tok("200", 18), 18), esc(dep.can10, tok("200", 18), 18),
  sup(dep.wcan1, tok("300", 18), 18),
  sup(dep.dup1, tok("100", 6), 6), sup(dep.dup56, tok("100", 6), 6),
  sup(dep.dup10, tok("50", 6), 6), esc(dep.dup10, tok("50", 6), 6),
  sup(dep.brx1, tok("1000", 6), 6),
  sup(dep.brx10, tok("300", 6), 6), esc(dep.brx10, tok("300", 6), 6),
  sup(dep.brx137, tok("100", 6), 6), esc(dep.brx137, tok("100", 6), 6),
];
export const supplyObservations = [...current, ...current.map((o) => ({ ...o, observed_at: EARLY }))];

const usd = (amount) => ({ price: { amount, currency: "USD" } });
export const prices = {
  [ids.nat]: usd("3000"), [ids.wnat]: usd("3000"),
  [ids.usx]: usd("1"), [ids.wusx]: usd("1"), [ids.susx]: usd("1.02"),
  [ids.can]: usd("10"), [ids.wcan]: usd("10"),
  [ids.dup]: usd("1"), [ids.brx]: usd("1"),
};

// Escrow may fall short of minted supply by at most 1 USX (6 dp) here.
export const TOLERANCE = { base: "1000000", decimals: 6 };

// --- oracle (by hand) ---------------------------------------------------------------
//
// Counted once, with TOLERANCE:
//   NAT   1,000 × 3,000                   = 3,000,000
//   USX   (1,000,000 + 50,000) × 1        = 1,050,000   bridged 200,000 is escrow-backed (short 0.5 ≤ 1)
//   BRX   1,000 × 1                       =     1,000   both hops escrow-backed
//   total                                 = 4,051,000
//
// Not in the total:
//   WNAT  wrapper of NAT; its own bridged leg reconciles (150 = 150)
//   WUSX  wrapper of USX (whose bridged leg it wraps)
//   SUSX  receipt of WUSX: a representation of a representation
//   CAN, WCAN  CAN's bridged leg is backed by WCAN's escrow, and WCAN wraps
//              CAN: a cycle, so both are withheld (cycle-detected)
//   DUP   one deployment bridged from two legs: duplicate representation unresolved
//
// Naive (every observed leg of every priced row, no netting):
//   NAT 3,000,000; WNAT (400 + 150) × 3,000 = 1,650,000; USX 1,250,000;
//   WUSX 80,000; SUSX 60,000 × 1.02 = 61,200; CAN (500 + 200) × 10 = 7,000;
//   WCAN 3,000; DUP 250; BRX 1,400                        = 6,052,850
//   planted = 6,052,850 − 4,051,000                        = 2,001,850
//     = WNAT 1,650,000 + USX bridged 200,000 + WUSX 80,000 + SUSX 61,200
//       + CAN 7,000 + WCAN 3,000 + DUP 250 + BRX bridged 400
//
// Without TOLERANCE (zero): USX's 0.5 shortfall is unreconciled; under rules
// v1.0.0 rule 4 the row is flagged, kept in the total, status unreconciled.
//
// Before the WNAT wraps-edge is valid (BEFORE_WRAP; every other edge and the
// EARLY observation round already are), WNAT is not yet a known
// representation: it is a standalone asset whose bridged leg is netted, and
// it is in the total at 400 × 3,000 = 1,200,000. The overlap is a dated
// registry fact, not a guess.
export const oracle = {
  total: "4051000.000000",
  naive: "6052850.000000",
  planted: "2001850",
  status: {
    [ids.nat]: "no-representations",
    [ids.wnat]: "netted",
    [ids.usx]: "netted",
    [ids.wusx]: "netted",
    [ids.susx]: "netted",
    [ids.can]: "cycle-detected",
    [ids.wcan]: "cycle-detected",
    [ids.dup]: "backing-unknown",
    [ids.brx]: "netted",
  },
  inTotal: [ids.nat, ids.usx, ids.brx],
  representation: {
    [ids.wnat]: { kind: "wrapped", of: ids.nat },
    [ids.wusx]: { kind: "wrapped", of: ids.usx },
    [ids.susx]: { kind: "reserve-backed-receipt", of: ids.wusx },
  },
  usxNoTolerance: "unreconciled",
  beforeWrap: { wnatStatus: "netted", wnatInTotal: true, total: "5251000.000000" },
};
