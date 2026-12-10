// RWA size cohorts (#171) and the NFT indicative cohort (#172): pure transforms.
// Synthetic issuers, funds and collections only. None describes a real one.
import { readFileSync } from "node:fs";
import {
  MEASURE, COHORT_STATUS, ROW_STATUS, COHORT_TRANSFORMS_VERSION,
  rankCohort, rwaCohorts, rwaRow, nftIndicativeCohort, nftRow,
} from "../worker/lib/cohort-transforms.js";
import { fid } from "./fixtures/cap/netting-universe.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const throwsType = (fn) => { try { fn(); return false; } catch (e) { return e instanceof TypeError; } };

const DAY = 86_400_000;
const AS_OF = Date.UTC(2026, 11, 1);
const NAV_BUDGET = 35 * DAY;      // fixture budget; the real one is set after baseline measurement
const FLOOR_BUDGET = 3 * DAY;
const A = (l) => fid("ast", `rwa:${l}`), Cl = (l) => fid("col", `nft:${l}`);
const ev = (l) => `fixture://doc/${l}`;
const tok = (whole, d) => whole + "0".repeat(d);

// ---- RWA universe -------------------------------------------------------------------
const rwa = {
  fund: A("FUND"),     // tokenized fund: small distributed supply, large NAV and represented value
  credit: A("CREDIT"), // private credit: represented only
  tbill: A("TBILL"),   // NAV + distributed, NAV goes stale
  stable: A("STBRWA"), // RWA-labelled stablecoin, already in the fungible total
  eurf: A("EURF"),     // EUR NAV
  eurx: A("EURX"),     // EUR NAV with FX for the wrong date
  empty: A("EMPTY"),   // issuer feed answered successfully with nothing
  cur: A("CURATED"),   // steward-entered NAV with a document reference
  bad: A("NODOC"),     // curated NAV without a document reference
};
const rwaAssets = [
  { id: rwa.fund, measures: ["distributed", "represented", "nav"] },
  { id: rwa.credit, measures: ["represented"] },
  { id: rwa.tbill, measures: ["distributed", "nav"] },
  { id: rwa.stable, measures: ["distributed"], inFungibleTotal: true },
  { id: rwa.eurf, measures: ["nav"] },
  { id: rwa.eurx, measures: ["nav"] },
  { id: rwa.empty, measures: ["nav"] },
  { id: rwa.cur, measures: ["nav"] },
  { id: rwa.bad, measures: ["nav"] },
];
const o = (subject_id, kind, at, extra) => ({ subject_id, kind, observed_at: at, source: "fixture-feed", evidence: ev(`${kind}`), ...extra });
const usd = (amount) => ({ amount, currency: "USD" });
const fxEUR = (date, rate = "1.08") => ({ base: "EUR", quote: "USD", rate, kind: "fiat", date });
const rwaObs = [
  o(rwa.fund, "distributed", AS_OF - DAY, { supply: { base: tok("1000", 18), decimals: 18 }, price: usd("100") }),          // 100,000
  o(rwa.fund, "represented", AS_OF - DAY, { amount: { value: "5000000", currency: "USD" } }),                               // 5,000,000
  o(rwa.fund, "nav", AS_OF - DAY, { amount: { value: "5200000", currency: "USD" }, valuation_date: AS_OF - 2 * DAY }),     // 5,200,000
  o(rwa.credit, "represented", AS_OF - DAY, { amount: { value: "750000.5", currency: "USD" } }),
  o(rwa.tbill, "distributed", AS_OF - DAY, { supply: { base: tok("2000000", 6), decimals: 6 }, price: usd("1.001") }),     // 2,002,000
  o(rwa.tbill, "nav", AS_OF - 60 * DAY, { amount: { value: "2000000", currency: "USD" }, valuation_date: AS_OF - 60 * DAY }),
  o(rwa.stable, "distributed", AS_OF - DAY, { supply: { base: tok("9000000", 6), decimals: 6 }, price: usd("0.9995") }),
  o(rwa.eurf, "nav", AS_OF - DAY, { amount: { value: "1000000", currency: "EUR" }, valuation_date: Date.UTC(2026, 10, 29), fx: fxEUR("2026-11-29") }),
  o(rwa.eurx, "nav", AS_OF - DAY, { amount: { value: "1000000", currency: "EUR" }, valuation_date: Date.UTC(2026, 10, 29), fx: fxEUR("2026-11-20", "1.20") }),
  o(rwa.empty, "nav", AS_OF - DAY, { status: "empty" }),
  { subject_id: rwa.cur, kind: "nav", observed_at: AS_OF - DAY, amount: { value: "300000", currency: "USD" }, valuation_date: AS_OF - 5 * DAY,
    curated: { steward_role: "rwa-steward", document_ref: "fixture://doc/administrator-statement-2026-11", review_date: AS_OF - 3 * DAY } },
  { subject_id: rwa.bad, kind: "nav", observed_at: AS_OF - DAY, amount: { value: "999999999", currency: "USD" }, valuation_date: AS_OF - 5 * DAY,
    curated: { steward_role: "rwa-steward", document_ref: "", review_date: AS_OF - 3 * DAY } },
];
const R = rwaCohorts(rwaAssets, rwaObs, { asOf: AS_OF, navBudgetMs: NAV_BUDGET, divergenceThreshold: "0.5",
  references: { "rwa-nav": { measure: MEASURE.rwaNav, total: "100000000", source: "fixture-reference", asOf: AS_OF } } });
const [dist, rep, nav] = ["rwa-distributed", "rwa-represented", "rwa-nav"].map((k) => R.cohorts[k]);
const find = (c, id) => [...c.ranked, ...c.withheld, ...c.notApplicable, ...c.excluded].find((r) => r.id === id);

check("three separate RWA cohorts, each with exactly one measure",
  dist.measure === MEASURE.rwaDistributed && rep.measure === MEASURE.rwaRepresented && nav.measure === MEASURE.rwaNav
  && [dist, rep, nav].every((c) => [...c.ranked, ...c.withheld, ...c.notApplicable].every((r) => r.measure === c.measure)));
check("no cross-measure total exists: each total is labelled with its single measure, and there is no combined key",
  [dist, rep, nav].every((c) => !c.total || c.total.measure === c.measure) && !("total" in R) && !("combined" in R));
check("ranking a row of another measure in a cohort throws (no cross-basis comparison)",
  throwsType(() => rankCohort("rwa-nav", [...nav.ranked, { ...dist.ranked[0] }])));
check("unknown cohort throws", throwsType(() => rankCohort("rwa-blended", [])));
{
  const fd = find(dist, rwa.fund), fn = find(nav, rwa.fund), fr = find(rep, rwa.fund);
  check("distributed supply much smaller than represented value: the fund appears in all its cohorts with different values",
    fd.value.value === "100000.000000" && fr.value.value === "5000000.000000" && fn.value.value === "5200000.000000");
  check("…and different ranks (3rd of 3 by distributed, 1st of 2 by represented)", fd.rank === 3 && fr.rank === 1, [fd.rank, fr.rank]);
}
{
  const t = find(nav, rwa.tbill);
  check("NAV older than budget → stale-nav, rank withheld", t.status === ROW_STATUS.staleNav && !nav.ranked.some((r) => r.id === rwa.tbill), t);
  check("…last value shown only as dated history, with NAV age", t.history.value === "2000000.000000" && t.history.valuationDate === AS_OF - 60 * DAY && t.navAgeMs === 60 * DAY);
  check("ranked NAV rows state valuation date and NAV age", nav.ranked.every((r) => Number.isInteger(r.valuationDate) && Number.isInteger(r.navAgeMs)));
}
{
  const s = find(dist, rwa.stable);
  check("stablecoin-labelled RWA is ranked but flagged and left out of the RWA total (counted once, in the fungible total)",
    s.rank > 0 && s.inTotal === false && s.alsoInFungibleTotal === true && dist.coverage.notInTotal === 1);
  check("distributed cohort total = fund + tbill only (100,000 + 2,002,000)", dist.total.value === "2102000.000000", dist.total);
}
check("non-USD NAV with fiat FX for the valuation date converts exactly (1,000,000 EUR × 1.08)", find(nav, rwa.eurf).value.value === "1080000.000000");
check("non-USD NAV with FX for another date → withheld, not converted at the wrong rate",
  find(nav, rwa.eurx).status === ROW_STATUS.withheld && find(nav, rwa.eurx).reason === "fx-not-for-valuation-date");
{
  const noFx = rwaRow({ id: rwa.eurf, measures: ["nav"] }, "nav", [{ ...rwaObs.find((x) => x.subject_id === rwa.eurf), fx: undefined }], { asOf: AS_OF });
  check("non-USD NAV without FX → withheld missing-fx (no 1:1 fallback)", noFx.status === ROW_STATUS.withheld && noFx.reason === "missing-fx", noFx);
}
{
  const e = find(nav, rwa.empty);
  check("empty successful feed → unavailable, never $0 and never a default issuer", e.status === ROW_STATUS.unavailable && e.reason === "empty-feed" && !e.value && !("issuer" in e));
}
{
  const c = find(nav, rwa.cur);
  check("curated NAV with steward role, document and review date → ranked as curated, with those shown", c.status === ROW_STATUS.curated && c.rank > 0
    && c.curated.stewardRole === "rwa-steward" && c.curated.documentRef.startsWith("fixture://") && Number.isInteger(c.curated.reviewDate));
  check("curated NAV without a document reference → rejected (withheld), its value never shown", find(nav, rwa.bad).reason === "curated-without-document" && !find(nav, rwa.bad).value);
  const person = rwaRow({ id: rwa.cur, measures: ["nav"] }, "nav", [{ ...rwaObs.find((x) => x.subject_id === rwa.cur), curated: { steward_role: "Jane Doe", document_ref: "x", review_date: 1 } }], { asOf: AS_OF });
  check("a personal name in place of a steward role is rejected", person.reason === "curated-without-steward-role");
  const curDist = rwaRow({ id: rwa.fund, measures: ["distributed"] }, "distributed", [{ ...rwaObs[0], curated: { steward_role: "rwa-steward", document_ref: "x", review_date: 1 } }], { asOf: AS_OF });
  check("distributed must be chain-observed: a curated distributed figure is withheld", curDist.reason === "distributed-must-be-chain-observed");
}
check("a measure that does not apply → not-applicable, outside the denominator",
  find(rep, rwa.tbill).status === ROW_STATUS.notApplicable && rep.notApplicable.length === rwaAssets.length - 2);
check("missing evidence → withheld no-evidence",
  rwaRow({ id: rwa.credit, measures: ["represented"] }, "represented", [{ ...rwaObs[3], evidence: undefined }], { asOf: AS_OF }).reason === "no-evidence");
{
  const d = R.divergence.find((x) => x.id === rwa.fund);
  check("divergence block: distributed vs NAV exact ratio (100,000 / 5,200,000 = 0.019231), flagged beyond threshold",
    d && d.distributedToNav === "0.019231" && d.flagged === true, d);
  check("no divergence block when NAV is stale (not both computed)", !R.divergence.some((x) => x.id === rwa.tbill));
}
check("coverage: counts reconcile and the NAV reference ratio is exact",
  [dist, rep, nav].every((c) => c.coverage.ranked + c.coverage.withheld === c.coverage.denominator && c.coverage.denominator + c.coverage.excluded === c.coverage.catalogued)
  && nav.coverage.reference.status === "computed" && nav.coverage.reference.ratio === "0.065800", nav.coverage);
check("coverage without a named reference → not-available with a reason", dist.coverage.reference.status === "not-available" && dist.coverage.reference.reason);
check("cohort status: partial when anything is withheld, published otherwise", nav.status === COHORT_STATUS.partial && rep.status === COHORT_STATUS.published);
{
  const early = rwaCohorts(rwaAssets, rwaObs, { asOf: AS_OF - 90 * DAY, navBudgetMs: NAV_BUDGET });
  check("as-of before any observation: every applicable row withheld with no-observation, cohorts unavailable, nothing zero",
    Object.values(early.cohorts).every((c) => c.ranked.length === 0 && c.status === COHORT_STATUS.unavailable && c.withheld.every((r) => r.reason === "no-observation" && !r.value)));
  const mid = rwaCohorts(rwaAssets, rwaObs, { asOf: AS_OF - 59 * DAY, navBudgetMs: NAV_BUDGET });
  check("as-of replay: at the time the TBILL NAV was fresh it is ranked, with its as-of age", mid.cohorts["rwa-nav"].ranked.some((r) => r.id === rwa.tbill && r.navAgeMs === DAY));
  check("cohort with no members → none-yet", rankCohort("rwa-represented", []).status === COHORT_STATUS.noneYet);
}

// ---- NFT universe --------------------------------------------------------------------
const nft = {
  blue: Cl("BLUE"), mid: Cl("MID"), stale: Cl("STALE"), spam: Cl("SPAM"), unres: Cl("UNRES"),
  down: Cl("DOWN"), nobid: Cl("NOBID"), shA: Cl("SHARED-A"), shB: Cl("SHARED-B"), crypto: Cl("CRYPTOQ"), nosales: Cl("NOSALES"),
};
const SHARED = "0x" + "ab".repeat(20);
const col = (id, extra = {}) => ({ id, identity: "resolved", contract: "0x" + id.slice(4, 24).padEnd(40, "0"), inclusion: { status: "included" }, ...extra });
const collections = [
  col(nft.blue), col(nft.mid), col(nft.stale), col(nft.down), col(nft.nobid), col(nft.crypto), col(nft.nosales),
  col(nft.spam, { inclusion: { status: "excluded", reason: "excluded-spam: self-listed floor, no executed sales" } }),
  col(nft.unres, { identity: "unresolved", contract: null }),
  col(nft.shA, { contract: SHARED, tokenRange: "0-4999" }),
  col(nft.shB, { contract: SHARED, tokenRange: "5000-5999" }),
];
const QUOTE = fid("ast", "nft:quote-asset");
const n = (subject_id, kind, at, extra) => ({ subject_id, kind, observed_at: at, source: "fixture-marketplace", ...extra });
const fresh = AS_OF - 3_600_000;
const std = (id, floor, eligible, extra = {}) => [
  n(id, "floor", fresh, { amount: floor, currency: "USD", ...extra.floor }),
  n(id, "eligible", fresh, { base: eligible, definition: "nft_eligible" }),
  ...(extra.noSales ? [] : [n(id, "sales", fresh, { window: "30d", count: "25", volume: { amount: "1000", currency: "USD" } })]),
  n(id, "bids", fresh, { levels: extra.bids ?? [{ price: floor, quantity: "2" }, { price: "1", quantity: "5" }] }),
];
const nftObs = [
  ...std(nft.blue, "50", "10000", { bids: [{ price: "50", quantity: "3" }, { price: "46", quantity: "4" }, { price: "41", quantity: "10" }, { price: "30", quantity: "100" }] }),
  ...std(nft.mid, "2.5", "8000"),
  n(nft.stale, "floor", AS_OF - 10 * DAY, { amount: "9", currency: "USD" }), n(nft.stale, "eligible", AS_OF - 10 * DAY, { base: "4000" }),
  ...std(nft.spam, "999999", "10000"),
  ...std(nft.unres, "100", "100"),
  n(nft.down, "floor", fresh, { status: "unavailable" }), n(nft.down, "eligible", fresh, { base: "1000" }),
  ...std(nft.nobid, "4", "500", { bids: [] }),
  ...std(nft.shA, "1", "5000"), ...std(nft.shB, "1", "1000"),
  // Floor quoted in a crypto asset during that asset's price shock (2000 → 1200 USD).
  n(nft.crypto, "floor", fresh, { amount: "0.5", quoteAssetId: QUOTE }), n(nft.crypto, "eligible", fresh, { base: "2000" }),
  n(nft.crypto, "sales", fresh, { window: "30d", count: "3", volume: { amount: "1.5", currency: "USD" } }), n(nft.crypto, "bids", fresh, { levels: [] }),
  n(QUOTE, "price", AS_OF - 2 * DAY, { amount: "2000" }), n(QUOTE, "price", fresh - 60_000, { amount: "1200" }),
  ...std(nft.nosales, "3", "100", { noSales: true }),
];
const N = nftIndicativeCohort(collections, nftObs, { asOf: AS_OF, floorBudgetMs: FLOOR_BUDGET });
const nf = (id) => [...N.ranked, ...N.withheld, ...N.excluded].find((r) => r.id === id);

check("indicative value = floor × eligible supply, exact (50 × 10,000)", nf(nft.blue).value.value === "500000.000000" && nf(nft.blue).rank === 2 && nf(nft.crypto).rank === 1);
check("every NFT figure is labelled indicative and measured as nft_indicative_value, never a capitalization key",
  N.label === "indicative" && N.measure === MEASURE.nftIndicative && N.ranked.every((r) => r.label === "indicative" && r.value.measure === MEASURE.nftIndicative)
  && !/circulating_market_cap|market_cap"/.test(JSON.stringify(N)));
check("an NFT row cannot be ranked in a fungible/RWA cohort", throwsType(() => rankCohort("rwa-distributed", [N.ranked[0]])));
check("stale floor → stale-floor withheld, dated history kept", nf(nft.stale).status === ROW_STATUS.staleFloor && nf(nft.stale).history.amount === "9" && nf(nft.stale).history.observedAt === AS_OF - 10 * DAY);
check("spam collection → excluded with reason; absent from ranking and total; present in excluded queue",
  nf(nft.spam).status === ROW_STATUS.excludedSpam && N.excluded.some((r) => r.id === nft.spam) && !N.ranked.some((r) => r.id === nft.spam));
check("unresolved identity → identity-unresolved, excluded", nf(nft.unres).status === ROW_STATUS.identityUnresolved);
check("provider exhaustion for floor → unavailable, never a zero floor or count", nf(nft.down).status === ROW_STATUS.unavailable && !nf(nft.down).value);
{
  const r = nf(nft.nobid);
  check("bid depth affirmatively zero → computed, bid depth observed-zero, absorbable sales 0",
    r.status === ROW_STATUS.computed && r.bids.status === "observed-zero" && r.bids.absorbableFloorSales === "0" && r.bids.depth.every((d) => d.value === "0"), r.bids);
}
{
  const b = nf(nft.blue).bids;
  check("bid depth at stated levels of the floor (100/90/80%): exact value and quantity",
    b.depth[0].quantity === "3" && b.depth[0].value === "150" && b.depth[1].quantity === "7" && b.depth[1].value === "334" && b.depth[2].quantity === "17" && b.depth[2].value === "744", b.depth);
  check("absorbable floor-priced sales shown beside the indicative value (3 of 10,000)", b.absorbableFloorSales === "3");
  const s = nf(nft.blue).sales;
  check("executed sales shown with window, count, volume, source and time; wash-trading flag reserved (null)", s.window === "30d" && s.count === "25" && s.observedAt === fresh && s.washTradingFlag === null);
}
check("two collections sharing one contract are two subjects with distinct eligible supply",
  nf(nft.shA).identity.contract === nf(nft.shB).identity.contract && nf(nft.shA).identity.tokenRange !== nf(nft.shB).identity.tokenRange
  && nf(nft.shA).value.value === "5000.000000" && nf(nft.shB).value.value === "1000.000000");
{
  const c = nf(nft.crypto);
  check("non-USD (crypto-quoted) floor during a price shock follows the dated price observation (0.5 × 1200 × 2000)",
    c.value.value === "1200000.000000" && c.floor.quotePrice.amount === "1200", c.floor);
  const before = nftIndicativeCohort(collections, nftObs.map((x) => (x.subject_id === nft.crypto ? { ...x, observed_at: AS_OF - 2 * DAY } : x)), { asOf: AS_OF - 2 * DAY + 1, floorBudgetMs: FLOOR_BUDGET });
  check("…and before the shock it used the earlier price (0.5 × 2000 × 2000)", before.ranked.find((r) => r.id === nft.crypto).value.value === "2000000.000000");
  const noQuote = nftRow(collections.find((x) => x.id === nft.crypto), nftObs.filter((x) => x.subject_id !== QUOTE), { asOf: AS_OF });
  check("crypto-quoted floor without a quote price → withheld, not valued at 1:1", noQuote.status === ROW_STATUS.withheld && noQuote.reason === "no-quote-price");
}
check("sales unavailable → partial: indicative shown, missing part labelled", nf(nft.nosales).status === ROW_STATUS.partial && nf(nft.nosales).missing.includes("sales") && nf(nft.nosales).rank > 0);
check("NFT coverage counts reconcile to the denominator; reference not named → not-available",
  N.coverage.ranked + N.coverage.withheld + N.coverage.excluded === collections.length && N.coverage.catalogued === collections.length && N.coverage.denominator === N.coverage.ranked + N.coverage.withheld && N.coverage.reference.status === "not-available");
check("NFT cohort is partial (some withheld) with ranks 1..n by exact value",
  N.status === COHORT_STATUS.partial && N.ranked.every((r, i) => r.rank === i + 1 && (i === 0 || N.ranked[i - 1].value.sortKey >= r.value.sortKey)));

// ---- sale vs stale floor, bid-depth safety, FDV ---------------------------------------
{
  const SAFE = col(Cl("SAFE")), CQ = col(Cl("SAFE-CRYPTO"));
  const old = AS_OF - 10 * DAY;
  const eq = (a, b) => { const f = (x) => { const [i, d = ""] = String(x).split("."); return i.replace(/^0+(?=\d)/, "") + "." + d.replace(/0+$/, ""); }; return f(a) === f(b); };
  const obs = (over = {}) => [
    n(SAFE.id, "floor", over.floorAt ?? fresh, { amount: "50", currency: "USD" }),
    n(SAFE.id, "eligible", fresh, { base: over.eligible ?? "1000" }),
    n(SAFE.id, "sales", over.salesAt ?? fresh, { window: "30d", count: over.count ?? "25", volume: { amount: "1000", currency: "USD" } }),
    n(SAFE.id, "bids", over.bidsAt ?? fresh, { levels: over.levels ?? [{ price: "50", quantity: "2" }], ...(over.bidUnit || {}) }),
  ];
  const row = (o, c = SAFE) => nftRow(c, o, { asOf: AS_OF, floorBudgetMs: FLOOR_BUDGET });

  const staleSales = row(obs({ salesAt: old }));
  check("fresh floor, stale sales → partial: value kept (50 × 1,000), sales marked stale, not used",
    staleSales.status === ROW_STATUS.partial && staleSales.sales.status === "stale" && staleSales.missing.includes("sales") && staleSales.value.value === "50000.000000", staleSales.sales);
  const staleFloor = row(obs({ floorAt: old }));
  check("stale floor with a fresh sale → still stale-floor: a sale never refreshes or replaces the floor", staleFloor.status === ROW_STATUS.staleFloor && !staleFloor.value);
  check("average executed price beside the floor, evidence only: 1,000 / 25 = 40 vs 50 → 0.800000; value unchanged",
    nf(nft.blue).sales.averageToFloor === "0.800000" && nf(nft.blue).value.value === "500000.000000", nf(nft.blue).sales);
  check("…for a crypto-quoted floor it is taken against the USD floor at the floor time: 0.5 / 600 → 0.000833",
    nf(nft.crypto).sales.averageToFloor === "0.000833", nf(nft.crypto).sales);
  const badCount = row(obs({ count: "2.5" }));
  check("sales count that is not a whole number → rejected-input, listed as missing", badCount.sales.status === "rejected-input" && badCount.missing.includes("sales"));

  const staleBids = row(obs({ bidsAt: old }));
  check("stale bid book → partial, bids stale, no depth computed", staleBids.status === ROW_STATUS.partial && staleBids.bids.status === "stale" && !staleBids.bids.depth);
  let threw = false, bad;
  try { bad = row(obs({ levels: [{ price: "50", quantity: "1.5" }] })); } catch { threw = true; }
  check("a bid level with a fractional quantity → rejected-input, never a throw", !threw && bad.bids.status === "rejected-input" && bad.missing.includes("bids"), bad?.bids);
  const neg = row(obs({ levels: [{ price: "-50", quantity: "1" }] }));
  check("a bid level with a negative price → rejected-input", neg.bids.status === "rejected-input");
  const over = row(obs({ eligible: "3", levels: [{ price: "50", quantity: "5" }] }));
  check("more bids at the floor (5) than eligible items (3) → shown and flagged, not capped; value still 50 × 3",
    over.bids.absorbableFloorSales === "5" && over.bids.exceedsEligibleSupply === true && over.value.value === "150.000000", over.bids);
  check("…and a book smaller than supply is not flagged", nf(nft.blue).bids.exceedsEligibleSupply === false);
  check("bids stated in USD for a USD floor are accepted", row(obs({ bidUnit: { currency: "USD" } })).bids.status === "observed");
  check("bids stated in another currency than the floor → unit-mismatch, not compared",
    row(obs({ bidUnit: { currency: "EUR" } })).bids.status === "unit-mismatch");

  // Crypto-quoted floor: bids in the same quote asset are converted at the floor's quote price.
  const cq = [
    n(CQ.id, "floor", fresh, { amount: "0.5", quoteAssetId: QUOTE }), n(CQ.id, "eligible", fresh, { base: "100" }),
    n(CQ.id, "sales", fresh, { window: "30d", count: "1", volume: { amount: "0.4", quoteAssetId: QUOTE } }),
    n(CQ.id, "bids", fresh, { levels: [{ price: "0.5", quantity: "2" }, { price: "0.45", quantity: "3" }, { price: "0.3", quantity: "9" }] }),
    n(QUOTE, "price", fresh - 60_000, { amount: "1200" }),
  ];
  const c = row(cq, CQ);
  const d = Object.fromEntries(c.bids.depth.map((x) => [x.level, x]));
  check("crypto-quoted bids are converted at the floor's quote price: at floor (600) 2 × 600 = 1,200; at 0.9 (540) + 3 × 540 = 2,820",
    d["1"].quantity === "2" && eq(d["1"].value, "1200") && d["0.9"].quantity === "5" && eq(d["0.9"].value, "2820") && d["0.8"].quantity === "5" && c.bids.absorbableFloorSales === "2", c.bids.depth);
  check("…and the quote-unit sales volume is converted the same way: 0.4 × 1,200 / 600 → 0.800000", c.sales.averageToFloor === "0.800000", c.sales);
  const mixed = row(cq.map((o) => (o.kind === "bids" ? { ...o, currency: "USD" } : o)), CQ);
  check("USD bids against a crypto-quoted floor → unit-mismatch (never compared across units)", mixed.bids.status === "unit-mismatch");

  // Market cap vs FDV: no cohort here measures either; an FDV row is refused everywhere.
  const fdvRow = { id: A("FDV"), measure: "fully_diluted_valuation", status: ROW_STATUS.computed, value: nf(nft.blue).value };
  check("an FDV (or circulating market cap) row cannot be ranked in any RWA or NFT cohort",
    ["rwa-distributed", "rwa-represented", "rwa-nav", "nft-indicative"].every((k) => throwsType(() => rankCohort(k, [fdvRow]))
      && throwsType(() => rankCohort(k, [{ ...fdvRow, measure: "circulating_market_cap" }]))));
  check("no cohort here is measured as FDV or circulating market cap (those stay with the fungible snapshot, #165)",
    !Object.values(MEASURE).some((m) => m === "fully_diluted_valuation" || m === "circulating_market_cap"));
}

// ---- determinism, purity -----------------------------------------------------------------
{
  let seed = 172;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const shuffle = (a) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
  const ref = JSON.stringify([R, N]);
  let same = true;
  for (let k = 0; k < 20; k++) {
    const r2 = rwaCohorts(shuffle(rwaAssets), shuffle(rwaObs), { asOf: AS_OF, navBudgetMs: NAV_BUDGET, divergenceThreshold: "0.5",
      references: { "rwa-nav": { measure: MEASURE.rwaNav, total: "100000000", source: "fixture-reference", asOf: AS_OF } } });
    const n2 = nftIndicativeCohort(shuffle(collections), shuffle(nftObs), { asOf: AS_OF, floorBudgetMs: FLOOR_BUDGET });
    if (JSON.stringify([r2, n2]) !== ref) { same = false; break; }
  }
  check("output byte-identical across 20 input shuffles", same);
  check("every cohort carries the transform version", [dist, rep, nav, N].every((c) => c.version === COHORT_TRANSFORMS_VERSION));
  const src = readFileSync(new URL("../worker/lib/cohort-transforms.js", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  const offenders = ["Number(", "parseFloat", "parseInt", "toFixed", "Math.round", "Math.floor"].filter((t) => src.includes(t));
  check("no floating-point conversion on money or quantity in the transforms", offenders.length === 0, offenders);
  check("transforms are pure: no fetch, env, D1 or KV access", !/\bfetch\(|\benv\.|\.prepare\(|\bKV\b/.test(src));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
