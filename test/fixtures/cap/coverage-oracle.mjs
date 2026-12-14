/* Independent #167 coverage oracle: a synthetic eligible cohort and its
 * expected coverage, worked out by hand (arithmetic shown beside each value).
 * Nothing here is read from a live source or produced by the kernel under
 * test, so it can serve as the comparison for any coverage implementation.
 * FIXTURE ONLY: these numbers describe no real market and never count as
 * live coverage.
 *
 * Cohort: 34 catalogued subjects at SNAPSHOT_AT.
 *   1–25  ranked, cap_i = i × 1000 + i × 0.000001 USD  (sum 325,000.000325)
 *   26–30 withheld (eligible, no cap): 2 stale-price, 1 unreconciled,
 *         1 no-attributable-supply, 1 policy-not-calibrated
 *   31–33 excluded (catalogued, not eligible): 2 spam-name, 1 inclusion-policy
 *   34    pending
 */

export const SNAPSHOT_AT = "2026-12-01T00:00:00.000Z";
export const LATER_AT = "2026-12-02T00:00:00.000Z";
export const ETH = "eip155:1";
export const BASE = "eip155:8453";
export const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const DAY_S = 86400;
export const REFERENCE_BUDGET_S = 7 * DAY_S;

// 26 Crockford characters, first 0–7 (#149); digits only, so always valid.
export const sid = (n) => "ast_" + String(n).padStart(26, "0");
const cap = (i) => `${i * 1000}.${String(i).padStart(6, "0")}`;

const WITHHELD = {
  26: "stale-price", 27: "stale-price", 28: "unreconciled-representation",
  29: "no-attributable-supply", 30: "policy-not-calibrated",
};
const EXCLUDED = { 31: "spam-name", 32: "spam-name", 33: "inclusion-policy" };

export function rows() {
  const out = [];
  for (let i = 1; i <= 34; i++) {
    const r = { subject_type: "asset", subject_id: sid(i), row_status: null, rank: null, reason: null, cap_value: null };
    if (i <= 25) Object.assign(r, { row_status: "ranked", rank: 26 - i, cap_value: cap(i) });
    else if (WITHHELD[i]) Object.assign(r, { row_status: "withheld", reason: WITHHELD[i] });
    else if (EXCLUDED[i]) Object.assign(r, { row_status: "excluded", reason: EXCLUDED[i] });
    else Object.assign(r, { row_status: "pending", reason: "inclusion-pending" });
    out.push(r);
  }
  return out;
}

export const header = (snapshot_id = "rsn_fixture_a", snapshot_at = SNAPSHOT_AT) => ({
  snapshot_id, cohort_id: "fungible", snapshot_at,
  n_catalogued: 34, n_eligible: 30, n_ranked: 25, n_withheld: 5, n_excluded: 3, n_pending: 1,
});

// Where each subject is deployed (for per-chain entity coverage). Subject 2
// also has a bridged deployment on BASE: deployed there, but no cap share.
export function chains() {
  const m = new Map();
  for (let i = 1; i <= 34; i++) m.set(sid(i), [ETH]);
  m.set(sid(1), [ETH, BASE]);
  m.set(sid(2), [ETH, BASE, SOL]);
  m.set(sid(3), [SOL]);
  m.set(sid(4), [BASE]);
  m.set(sid(5), [ETH, BASE, SOL]);
  m.set(sid(28), [BASE]);
  m.set(sid(29), [SOL]);
  m.set(sid(32), [BASE]);
  return m;
}

// #164 nettedSupply() legs carry a deploymentId, not a chain. The deployment
// → chain lookup below stands in for the registry (#150); no module yet
// joins the two for coverage. Mixed decimals are deliberate.
export const DEPLOYMENT_CHAIN = {
  dep_1e: ETH, dep_1b: BASE, dep_2e: ETH, dep_2s: SOL, dep_2b: BASE,
  dep_3s: SOL, dep_4b: BASE, dep_5e: ETH, dep_5b: BASE, dep_5s: SOL,
};
for (let i = 7; i <= 25; i++) DEPLOYMENT_CHAIN[`dep_${i}e`] = ETH;

export function nettingLegs() {
  const L = (deploymentId, leg, counted, base, decimals) => ({ deploymentId, leg, counted, supply: { base, decimals }, observedAt: SNAPSHOT_AT, reason: counted ? null : "bridged-representation-of-escrowed-supply" });
  const m = new Map();
  m.set(sid(1), [L("dep_1e", "native", true, "1000000000000000000", 18), L("dep_1b", "native", true, "1000000", 6)]);   // 1 : 1
  m.set(sid(2), [L("dep_2e", "native", true, "3000000", 6), L("dep_2s", "native", true, "1000000000", 9),              // 3 : 1
    L("dep_2b", "bridged", false, "9000000000000000000", 18)]);                                                          // never counted
  m.set(sid(3), [L("dep_3s", "native", true, "7", 0)]);
  m.set(sid(4), [L("dep_4b", "native", true, "7", 0)]);
  m.set(sid(5), [L("dep_5e", "native", true, "1", 0), L("dep_5b", "native", true, "1", 0), L("dep_5s", "native", true, "1", 0)]); // 1:1:1
  // subject 6: no legs → its cap is not attributable to any chain.
  for (let i = 7; i <= 25; i++) m.set(sid(i), [L(`dep_${i}e`, "native", true, "5", 0)]);
  return m;
}

/** Fixture-only adapter: #164 legs + deployment → chain lookup → chain-shaped legs. */
export function legsWithChain(byAsset, depChain = DEPLOYMENT_CHAIN) {
  const out = new Map();
  for (const [id, legs] of byAsset) out.set(id, legs.map((l) => ({ ...l, chain: depChain[l.deploymentId] ?? null })));
  return out;
}

const ref = (total, as_of, extra = {}) => ({ total, source: "fixture:reference", as_of, licence: "fixture", ...extra });
export const references = () => ({
  "*": ref("650000.000650", "2026-11-30T00:00:00.000Z"),           // 1 day old, full scope
  [BASE]: ref("6000.000000", "2026-11-30T00:00:00.000Z"),           // smaller than the ranked sum
  [SOL]: ref("10333.333342", "2026-11-01T00:00:00.000Z"),           // 30 days old, budget 7
  // ETH: no reference named
});

// ---- expected, by hand -------------------------------------------------------------
// Ratios are floored to 6 places (coverage is never rounded up).
export const EXPECTED = {
  cohort_cap_sum: "325000.000325",        // Σ i·1000 (=325,000) + Σ i·0.000001 (=0.000325), i = 1..25
  unattributed: [sid(6)],                  // no legs
  chain_attributed_sum: "319000.000319",   // 325,000.000325 − 6,000.000006
  // Per-asset splits (largest remainder in micro-USD, ties by chain id):
  splits: {
    // 1,000,000,001 µ at 1:1 → 500,000,000 r1 each; 1 µ left → ETH (eip155:1 < eip155:8453)
    [sid(1)]: { [ETH]: "500.000001", [BASE]: "500.000000" },
    // 2,000,000,002 µ at 3:1 → 1,500,000,001.5 / 500,000,000.5; 1 µ left, tied → ETH; bridged BASE leg gets nothing
    [sid(2)]: { [ETH]: "1500.000002", [SOL]: "500.000000" },
    // 5,000,000,005 µ at 1:1:1 → 1,666,666,668 r2 each; 1 µ left → ETH
    [sid(5)]: { [ETH]: "1666.666669", [BASE]: "1666.666668", [SOL]: "1666.666668" },
  },
  "*": {
    entity: { status: "computed", numerator: "25", denominator: "30", ratio: "0.833333",
      remainder: { "withheld:no-attributable-supply": 1, "withheld:policy-not-calibrated": 1, "withheld:stale-price": 2, "withheld:unreconciled-representation": 1 } },
    entity_catalogued: { status: "computed", numerator: "25", denominator: "34", ratio: "0.735294",       // 25/34 = 0.7352941…
      remainder: { "excluded:inclusion-policy": 1, "excluded:spam-name": 2, "pending:inclusion-pending": 1, "withheld:no-attributable-supply": 1,
        "withheld:policy-not-calibrated": 1, "withheld:stale-price": 2, "withheld:unreconciled-representation": 1 } },
    cap_weighted: { status: "computed", numerator: "325000.000325", denominator: "650000.000650", ratio: "0.500000" },
  },
  [ETH]: {
    // ranked on ETH: 1, 2, 5, 6, 7–25 = 23; eligible + 26, 27, 30 = 26; catalogued + 31, 33, 34 = 29
    entity: { status: "computed", numerator: "23", denominator: "26", ratio: "0.884615" },                 // 0.8846153…
    entity_catalogued: { status: "computed", numerator: "23", denominator: "29", ratio: "0.793103" },      // 0.7931034…
    // 7–25 whole (304,000.000304) + 500.000001 + 1,500.000002 + 1,666.666669; subject 6 unattributed
    cap_weighted: { status: "not-available", numerator: "307666.666976", denominator: null, ratio: null },
  },
  [BASE]: {
    // ranked: 1, 2 (bridged deployment), 4, 5 = 4; eligible + 28 = 5; catalogued + 32 = 6
    entity: { status: "computed", numerator: "4", denominator: "5", ratio: "0.800000" },
    entity_catalogued: { status: "computed", numerator: "4", denominator: "6", ratio: "0.666666" },        // floored, not 0.666667
    // 500.000000 + 4,000.000004 + 1,666.666668; reference 6,000 is smaller → partial
    cap_weighted: { status: "partial-reference", numerator: "6166.666672", denominator: "6000.000000", ratio: "1.027777" },
  },
  [SOL]: {
    // ranked: 2, 3, 5 = 3; eligible + 29 = 4; catalogued 4
    entity: { status: "computed", numerator: "3", denominator: "4", ratio: "0.750000" },
    entity_catalogued: { status: "computed", numerator: "3", denominator: "4", ratio: "0.750000" },
    // 500.000000 + 3,000.000003 + 1,666.666668 = 5,166.666671 = half of the reference, but it is 30 days old
    cap_weighted: { status: "stale-reference", numerator: "5166.666671", denominator: "10333.333342", ratio: "0.500000" },
  },
};

// A later snapshot: subject 26 is now ranked. Publishing it must not change
// the coverage stored for the first snapshot.
export function laterRows() {
  return rows().map((r) => (r.subject_id === sid(26) ? { ...r, row_status: "ranked", rank: 26, reason: null, cap_value: "1.000000" } : r));
}
export const laterHeader = () => ({ ...header("rsn_fixture_b", LATER_AT), n_ranked: 26, n_withheld: 4 });
