// Synthetic universe for the double-count kernel (#164), with a hand-computed
// oracle. Every asset, chain amount, price and locator here is invented. None
// describes a real asset, issuer, bridge, wallet or incident.
//
// IDs follow the #149 contract (docs/data-contracts/identifiers.md): a kind
// prefix plus 26 Crockford base32 characters holding 128 bits, so the first
// character is 0–7. They are derived from a label hash so that the fixture is
// stable and readable in failures (see `label`).
import { createHash } from "node:crypto";

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
const LABELS = new Map();
export function fid(prefix, labelText) {
  const h = createHash("sha256").update(`fixture:${prefix}:${labelText}`).digest();
  let n = 0n;
  for (const b of h.subarray(0, 16)) n = (n << 8n) | BigInt(b);
  let body = "";
  for (let i = 0; i < 26; i++) { body = CROCKFORD[Number(n & 31n)] + body; n >>= 5n; }
  const id = `${prefix}_${body}`;
  LABELS.set(id, labelText);
  return id;
}
export const label = (id) => LABELS.get(id) || id;

const T0 = Date.UTC(2026, 10, 30);      // valid_from of every edge
export const AS_OF = Date.UTC(2026, 11, 1); // the snapshot instant
const OBS = AS_OF - 60_000;               // observation time of every supply

const A = (l) => fid("ast", l);
const D = (l) => fid("dep", l);

// --- assets -------------------------------------------------------------------
export const ids = {
  stbl: A("STBL"), base: A("BASE"), stk: A("STK"), wstk: A("WSTK"), wbase: A("WBASE"),
  rcpt: A("RCPT"), hint: A("HINT"), orph: A("ORPH"), ghost: A("GHOST-not-in-universe"),
  spam: A("SPAM"), brdg: A("BRDG"), part: A("PART"), cya: A("CYA"), cyb: A("CYB"), noev: A("NOEV"),
};
const dep = {
  s1: D("STBL@eip155:1"), s2: D("STBL@eip155:10"), s3: D("STBL@solana"), s4: D("STBL@eip155:56 bridged"),
  s5: D("STBL@eip155:137 withdrawn"),
  base: D("BASE@slip44"), stk: D("STK@eip155:1"), wstk: D("WSTK@eip155:1"), wbase: D("WBASE@eip155:1"),
  rcpt: D("RCPT@eip155:1"), hint: D("HINT@eip155:1"), orph: D("ORPH@eip155:1"), spam: D("SPAM@eip155:1"),
  b1: D("BRDG@eip155:1"), b2: D("BRDG@eip155:42161 bridged"),
  p1: D("PART@eip155:1"), p2: D("PART@eip155:10"),
  cya: D("CYA@eip155:1"), cyb: D("CYB@eip155:1"),
  n1: D("NOEV@eip155:1"), n2: D("NOEV@eip155:10 bridged"),
};

const one = (id, decimals = 18, extra = {}) => ({ id, decimals, ...extra });

export const assets = [
  // Cross-chain stablecoin: the issuer mints natively on three chains (one
  // at 18 decimals); a bridge mints a fourth leg against escrow on chain 1;
  // a fifth deployment was withdrawn by a reorganization.
  { id: ids.stbl, deployments: [one(dep.s1, 6), one(dep.s2, 6), one(dep.s3, 18), one(dep.s4, 18), one(dep.s5, 6, { status: "withdrawn" })] },
  // Native coin with a 1:1 wrapper.
  { id: ids.base, deployments: [one(dep.base)] },
  { id: ids.wbase, deployments: [one(dep.wbase)] },
  // Rebasing staking token and its rate-bearing wrapper: one exposure.
  { id: ids.stk, deployments: [one(dep.stk)] },
  { id: ids.wstk, deployments: [one(dep.wstk)] },
  // Reserve-backed receipt whose reserve is the stablecoin.
  { id: ids.rcpt, deployments: [one(dep.rcpt, 6)] },
  // Missing canonical mapping: only an untyped ticker hint (like the
  // `underlying: 'ETH'` strings in worker/lib/defi-protocols.js).
  { id: ids.hint, deployments: [one(dep.hint)], representationHint: "ETH" },
  // Wrapper whose canonical asset is not in the universe.
  { id: ids.orph, deployments: [one(dep.orph)] },
  // Excluded by the inclusion policy (#153).
  { id: ids.spam, deployments: [one(dep.spam)], exclusion: { reason: "inclusion-policy:unverified-issuer" } },
  // Bridge whose escrow is smaller than the minted supply.
  { id: ids.brdg, deployments: [one(dep.b1, 6), one(dep.b2, 6)] },
  // One native leg has no supply observation that can be used.
  { id: ids.part, deployments: [one(dep.p1, 6), one(dep.p2, 6)] },
  // Two-node wrapper loop.
  { id: ids.cya, deployments: [one(dep.cya)] },
  { id: ids.cyb, deployments: [one(dep.cyb)] },
  // Bridged leg whose edge carries no evidence.
  { id: ids.noev, deployments: [one(dep.n1, 6), one(dep.n2, 6)] },
];

const edge = (kind, from_id, to_id, extra = {}) => ({
  kind, from_id, to_id, ratio: null, state: "current", valid_from: T0, valid_to: null,
  source_ref: "steward", evidence_locator: `fixture://evidence/${label(from_id)}->${label(to_id)}`, ...extra,
});

export const relationships = [
  edge("bridged_from", dep.s4, dep.s1),
  edge("wraps", ids.wbase, ids.base, { ratio: "1" }),
  edge("wraps", ids.wstk, ids.stk, { ratio: "1.15" }),
  edge("receipt_of", ids.rcpt, ids.stbl),
  edge("wraps", ids.orph, ids.ghost),
  edge("bridged_from", dep.b2, dep.b1),
  edge("wraps", ids.cya, ids.cyb),
  edge("wraps", ids.cyb, ids.cya),
  edge("bridged_from", dep.n2, dep.n1, { evidence_locator: "" }),
  // Unrelated edges the kernel must ignore.
  edge("issued_by", ids.stbl, fid("ent", "Synthetic Issuer")),
  // A closed historical edge: wbase once wrapped stk. Must not apply.
  edge("wraps", ids.wbase, ids.stk, { state: "closed", valid_from: T0 - 86_400_000, valid_to: T0 - 1 }),
];

const sup = (subject_id, base, decimals, extra = {}) => ({ subject_id, measure: "circulating", base, decimals, observed_at: OBS, status: "observed", ...extra });
const esc = (subject_id, base, decimals) => ({ subject_id, measure: "escrow", base, decimals, observed_at: OBS, status: "observed" });
const tok = (whole, decimals, frac = "") => whole + frac.padEnd(decimals, "0"); // base units

export const supplyObservations = [
  sup(dep.s1, tok("1000000", 6), 6),
  sup(dep.s2, tok("250000", 6), 6),
  sup(dep.s3, tok("125000", 18, "5"), 18),       // 125,000.5
  sup(dep.s4, tok("40000", 18), 18),
  esc(dep.s4, tok("40000", 6), 6),                // escrow held on chain 1, 6 decimals
  sup(dep.s5, tok("7777", 6), 6),                 // withdrawn: listed, never counted
  sup(dep.base, tok("1000", 18), 18),
  sup(dep.wbase, tok("300", 18), 18),
  sup(dep.stk, tok("500", 18), 18),
  sup(dep.wstk, tok("100", 18), 18),
  sup(dep.rcpt, tok("200000", 6), 6),
  sup(dep.hint, tok("50", 18), 18),
  sup(dep.orph, tok("10", 18), 18),
  sup(dep.spam, tok("999999999", 18), 18),
  sup(dep.b1, tok("1000", 6), 6),
  sup(dep.b2, tok("300", 6), 6),
  esc(dep.b2, tok("250", 6), 6),
  sup(dep.p1, tok("70", 6), 6),
  sup(dep.p2, null, 6, { status: "unavailable" }),
  sup(dep.cya, tok("1", 18), 18),
  sup(dep.cyb, tok("1", 18), 18),
  sup(dep.n1, tok("100", 6), 6),
  sup(dep.n2, tok("20", 6), 6),
];

const usd = (amount) => ({ price: { amount, currency: "USD" } });
export const prices = {
  [ids.stbl]: usd("0.999"),       // observed below par: no peg assumption
  [ids.base]: usd("2000.5"),
  [ids.wbase]: usd("2000.5"),
  [ids.stk]: usd("2000"),
  [ids.wstk]: usd("2300"),
  [ids.rcpt]: usd("1.05"),
  [ids.hint]: usd("2000"),
  [ids.orph]: usd("1"),
  [ids.spam]: usd("1000"),
  [ids.brdg]: usd("1"),
  [ids.part]: usd("1"),
  [ids.cya]: usd("1"),
  [ids.cyb]: usd("1"),
  [ids.noev]: usd("1"),
};

// --- oracle (computed by hand, not by the library) -------------------------------
//
// Counted once:
//   STBL  (1,000,000 + 250,000 + 125,000.5) × 0.999   = 1,373,625.4995
//   BASE  1,000 × 2,000.5                              = 2,000,500
//   STK   500 × 2,000                                  = 1,000,000
//   total                                              = 4,374,125.4995
//   (BRDG is unreconciled and so withheld under rules 1.1.0; under 1.0.0 it
//    was flagged and kept at 1,000, for a total of 4,375,125.4995)
//
// What a naive sum adds on top (every observed leg of every priced,
// policy-included row):
//   STBL bridged leg   40,000 × 0.999   = 39,960
//   BRDG both legs     1,000 + 300      =  1,300   (withheld: unreconciled)
//   RCPT receipt       200,000 × 1.05   = 210,000
//   WSTK wrapper       100 × 2,300      = 230,000
//   WBASE wrapper      300 × 2,000.5    = 600,150
//   HINT unmapped      50 × 2,000       = 100,000
//   ORPH orphan        10 × 1           =     10
//   CYA + CYB loop     1 + 1            =      2
//   NOEV both legs     100 + 20         =    120
//   PART observed leg  70 × 1           =     70
//   planted                              = 1,181,612
//   naive = 4,374,125.4995 + 1,181,612 = 5,555,737.4995
export const oracle = {
  total: "4374125.499500",
  totalExact: "4374125.4995",
  planted: "1181612",
  naive: "5555737.499500",
  stblCounted: { base: "1375000500000000000000000", decimals: 18 },
  status: {
    [ids.stbl]: "netted",
    [ids.base]: "no-representations",
    [ids.wbase]: "netted",
    [ids.stk]: "no-representations",
    [ids.wstk]: "netted",
    [ids.rcpt]: "netted",
    [ids.hint]: "backing-unknown",
    [ids.orph]: "backing-unknown",
    [ids.spam]: "no-representations",
    [ids.brdg]: "unreconciled",
    [ids.part]: "partial",
    [ids.cya]: "cycle-detected",
    [ids.cyb]: "cycle-detected",
    [ids.noev]: "backing-unknown",
  },
  inTotal: [ids.stbl, ids.base, ids.stk],
};
export { dep, OBS, T0 };
