// RWA size cohorts (#171) and the NFT indicative cohort (#172): pure transforms.
// Synthetic issuers, funds and collections only. None describes a real one.
import { readFileSync } from "node:fs";
import {
  MEASURE, COHORT_STATUS, ROW_STATUS, COHORT_TRANSFORMS_VERSION,
  rankCohort, rwaCohorts, rwaRow, nftIndicativeCohort, nftRow, nftEvidence,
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

// ---- RWA universe (rules 2.0.0: type cohorts, supply × NAV per token) --------------
const rwa = {
  fund: A("FUND"),       // distributed fund token: supply × NAV/token; market price and fund NAV as comparisons
  tbill: A("TBILL"),     // distributed, NAV goes stale
  credit: A("CREDIT"),   // represented: platform-reported supply (curated) × NAV/token
  stable: A("STBRWA"),   // RWA-labelled stablecoin: excluded, counted in the fungible total
  eurf: A("EURF"),       // represented, EUR NAV/token with FX for the valuation date
  eurx: A("EURX"),       // represented, EUR NAV/token with FX for another date
  empty: A("EMPTY"),     // NAV feed answered successfully with nothing
  cur: A("CURATED"),     // steward-entered NAV/token with a document reference
  bad: A("NODOC"),       // curated NAV/token without a document reference
  curdist: A("CURDIST"), // distributed asset with a curated (platform) supply: refused
  untyped: A("UNTYPED"), // no tokenization type declared
  noev: A("NOEVTYPE"),   // type declared without steward evidence
};
// Reviewed before every replay date below: a type reviewed after a snapshot does not place the asset in it.
const typeEv = { steward_role: "rwa-steward", document_ref: "fixture://doc/transfer-restrictions", review_date: AS_OF - 120 * DAY };
const T = (id, type, extra = {}) => ({ id, tokenizationType: type, typeEvidence: typeEv, ...extra });
const rwaAssets = [
  T(rwa.fund, "distributed"), T(rwa.tbill, "distributed"), T(rwa.credit, "represented"),
  T(rwa.stable, "distributed", { assetClass: "stablecoin" }), T(rwa.eurf, "represented"), T(rwa.eurx, "represented"),
  T(rwa.empty, "distributed"), T(rwa.cur, "distributed"), T(rwa.bad, "distributed"), T(rwa.curdist, "distributed"),
  { id: rwa.untyped }, { id: rwa.noev, tokenizationType: "distributed" },
];
const o = (subject_id, kind, at, extra) => ({ subject_id, kind, observed_at: at, source: "fixture-feed", evidence: ev(`${kind}`), ...extra });
const usd = (amount) => ({ amount, currency: "USD" });
const fxEUR = (date, rate = "1.08") => ({ base: "EUR", quote: "USD", rate, kind: "fiat", date });
const steward = { steward_role: "rwa-steward", document_ref: "fixture://doc/administrator-statement-2026-11", review_date: AS_OF - 3 * DAY };
const sup = (id, base, decimals, at = AS_OF - DAY, extra = {}) => o(id, "supply", at, { supply: { base, decimals }, ...extra });
const nv = (id, amount, currency, vd, extra = {}) => o(id, "nav", AS_OF - DAY, { navPerToken: { amount, currency }, valuation_date: vd, ...extra });
const rwaObs = [
  sup(rwa.fund, tok("1000", 18), 18), nv(rwa.fund, "100", "USD", AS_OF - 2 * DAY),                       // 1,000 × 100 = 100,000
  o(rwa.fund, "price", AS_OF - DAY, { price: usd("101") }),                                                 // market 101,000
  o(rwa.fund, "fund_nav", AS_OF - DAY, { amount: { value: "5200000", currency: "USD" }, valuation_date: AS_OF - 2 * DAY }),
  sup(rwa.tbill, tok("2000000", 6), 6, AS_OF - 61 * DAY),
  o(rwa.tbill, "nav", AS_OF - 60 * DAY, { navPerToken: usd("1.001"), valuation_date: AS_OF - 60 * DAY }), // 2,002,000, stale at AS_OF
  { ...sup(rwa.credit, "750000", 0), source: undefined, evidence: undefined, curated: steward },          // platform-reported supply
  nv(rwa.credit, "1", "USD", AS_OF - 2 * DAY),                                                              // 750,000
  sup(rwa.stable, tok("9000000", 6), 6), nv(rwa.stable, "1", "USD", AS_OF - DAY),
  sup(rwa.eurf, "1000000", 0), nv(rwa.eurf, "1", "EUR", Date.UTC(2026, 10, 29), { fx: fxEUR("2026-11-29") }),         // 1,080,000
  sup(rwa.eurx, "1000000", 0), nv(rwa.eurx, "1", "EUR", Date.UTC(2026, 10, 29), { fx: fxEUR("2026-11-20", "1.20") }),
  sup(rwa.empty, "10", 0), o(rwa.empty, "nav", AS_OF - DAY, { status: "empty" }),
  sup(rwa.cur, "3000", 0),
  { subject_id: rwa.cur, kind: "nav", observed_at: AS_OF - DAY, navPerToken: usd("100"), valuation_date: AS_OF - 5 * DAY, curated: steward }, // 300,000
  sup(rwa.bad, "3000", 0),
  { subject_id: rwa.bad, kind: "nav", observed_at: AS_OF - DAY, navPerToken: usd("999999"), valuation_date: AS_OF - 5 * DAY, curated: { ...steward, document_ref: "" } },
  { ...sup(rwa.curdist, "5", 0), curated: steward }, nv(rwa.curdist, "1", "USD", AS_OF - DAY),
  sup(rwa.untyped, "1", 0), nv(rwa.untyped, "1", "USD", AS_OF - DAY),
];
const REFS = { "rwa-represented": { measure: MEASURE.rwaNavValue, total: "3660000", source: "fixture-reference", asOf: AS_OF } };
const R = rwaCohorts(rwaAssets, rwaObs, { asOf: AS_OF, navBudgetMs: NAV_BUDGET, divergenceThreshold: "0.005", references: REFS });
const [dist, rep] = ["rwa-distributed", "rwa-represented"].map((k) => R.cohorts[k]);
const find = (c, id) => [...c.ranked, ...c.withheld, ...c.notApplicable, ...c.excluded].find((r) => r.id === id);

check("two RWA cohorts, split by tokenization type (RWA.xyz), both ranked by supply × NAV per token",
  Object.keys(R.cohorts).join() === "rwa-distributed,rwa-represented" && [dist, rep].every((c) => c.measure === MEASURE.rwaNavValue)
  && dist.ranked.every((r) => r.tokenizationType === "distributed") && rep.ranked.every((r) => r.tokenizationType === "represented"));
check("value = supply × NAV per token, exact: fund 1,000 × 100 = 100,000; curated 3,000 × 100 = 300,000 (ranks 2 and 1)",
  find(dist, rwa.fund).value.value === "100000.000000" && find(dist, rwa.fund).rank === 2 && find(dist, rwa.cur).rank === 1, dist.ranked.map((r) => [r.id, r.value.value]));
check("cohort totals: distributed 400,000; represented 1,080,000 + 750,000 = 1,830,000",
  dist.total.value === "400000.000000" && rep.total.value === "1830000.000000", [dist.total, rep.total]);
check("each row states its type evidence, NAV per token, valuation date, NAV age and supply time",
  dist.ranked.every((r) => r.typeEvidence.documentRef && r.nav.perToken && Number.isInteger(r.nav.valuationDate) && Number.isInteger(r.navAgeMs) && Number.isInteger(r.supply.observedAt)));
check("no cross-cohort total and no market-price or fund-NAV ranking", !("total" in R) && !Object.values(R.cohorts).some((c) => c.measure !== MEASURE.rwaNavValue));
check("ranking a row of another measure throws (market value cannot be ranked as NAV value)",
  throwsType(() => rankCohort("rwa-distributed", [{ ...dist.ranked[0], measure: MEASURE.rwaMarketValue }])));
check("unknown cohort throws, including the retired rwa-nav", throwsType(() => rankCohort("rwa-nav", [])) && throwsType(() => rankCohort("rwa-blended", [])));
{
  const c = R.comparisons.find((x) => x.id === rwa.fund);
  check("comparisons: market value 1,000 × 101 = 101,000 beside the NAV value, ratio 1.010000, flagged beyond 0.005",
    c.marketValue.value === "101000.000000" && c.marketValue.measure === MEASURE.rwaMarketValue && c.marketToNavValue === "1.010000" && c.flagged === true, c);
  check("comparisons: reported fund NAV 5,200,000; token value is 0.019231 of it (comparison only)",
    c.fundNav.value === "5200000.000000" && c.tokenShareOfFundNav === "0.019231", c);
}
{
  const t = find(dist, rwa.tbill);
  check("NAV older than budget → stale-nav withheld (stricter than RWA.xyz's carry-forward)", t.status === ROW_STATUS.staleNav && !dist.ranked.some((r) => r.id === rwa.tbill), t);
  check("…last value shown only as dated history, with NAV age", t.history.value === "2002000.000000" && t.history.valuationDate === AS_OF - 60 * DAY && t.navAgeMs === 60 * DAY);
}
{
  const s = find(dist, rwa.stable);
  check("stablecoin is excluded from RWA cohorts (RWA.xyz), counted in the fungible total; inside catalogued, outside eligible",
    s.status === ROW_STATUS.excludedStablecoin && s.reason === "stablecoin-counted-in-fungible-total" && dist.excluded.some((r) => r.id === rwa.stable)
    && dist.coverage.remainder["excluded:stablecoin-counted-in-fungible-total"] === 1);
}
check("non-USD NAV per token with FX for the valuation date converts exactly (1,000,000 × 1 EUR × 1.08)", find(rep, rwa.eurf).value.value === "1080000.000000");
check("non-USD NAV with FX for another date → withheld, not converted at the wrong rate", find(rep, rwa.eurx).reason === "nav:fx-not-for-valuation-date");
{
  const noFx = rwaRow(T(rwa.eurf, "represented"), rwaObs.filter((x) => x.subject_id === rwa.eurf).map((x) => (x.kind === "nav" ? { ...x, fx: undefined } : x)), { asOf: AS_OF, navBudgetMs: NAV_BUDGET });
  check("non-USD NAV without FX → withheld (no 1:1 fallback)", noFx.status === ROW_STATUS.withheld && noFx.reason === "value:missing-fx", noFx);
}
check("empty successful NAV feed → unavailable, never $0", find(dist, rwa.empty).status === ROW_STATUS.unavailable && find(dist, rwa.empty).reason === "nav:empty-feed" && !find(dist, rwa.empty).value);
{
  const c = find(dist, rwa.cur);
  check("curated NAV per token with steward role, document and review date → ranked as curated, with those shown",
    c.status === ROW_STATUS.curated && c.nav.curated.stewardRole === "rwa-steward" && c.nav.curated.documentRef.startsWith("fixture://"));
  check("curated NAV without a document → withheld, its value never shown", find(dist, rwa.bad).reason === "nav:curated-without-document" && !find(dist, rwa.bad).value);
  const person = rwaRow(T(rwa.cur, "distributed"), rwaObs.filter((x) => x.subject_id === rwa.cur).map((x) => (x.kind === "nav" ? { ...x, curated: { ...steward, steward_role: "Jane Doe" } } : x)), { asOf: AS_OF, navBudgetMs: NAV_BUDGET });
  check("a personal name in place of a steward role is rejected", person.reason === "nav:curated-without-steward-role");
}
check("a distributed asset's supply must be chain-observed; a platform-reported (curated) supply is refused",
  find(dist, rwa.curdist).reason === "supply:distributed-must-be-chain-observed");
check("a represented asset may carry platform-reported supply with steward evidence (ranked as curated)",
  find(rep, rwa.credit).status === ROW_STATUS.curated && find(rep, rwa.credit).supply.curated.documentRef.startsWith("fixture://") && find(rep, rwa.credit).value.value === "750000.000000");
check("no declared type → unclassified, in neither cohort or denominator",
  R.unclassified.some((u) => u.id === rwa.untyped && u.reason === "type-not-declared") && ![dist, rep].some((c) => find(c, rwa.untyped)));
check("a type without steward evidence → unclassified type-without-evidence", R.unclassified.some((u) => u.id === rwa.noev && u.reason === "type-without-evidence"));
{
  // Reconstruction as of a snapshot (#167): evidence reviewed after it is not read.
  const late = { ...typeEv, review_date: AS_OF + DAY };
  check("type evidence reviewed after the snapshot → type-reviewed-after-snapshot, not placed",
    rwaRow({ id: rwa.fund, tokenizationType: "distributed", typeEvidence: late }, rwaObs, { asOf: AS_OF, navBudgetMs: NAV_BUDGET }).reason === "type-reviewed-after-snapshot");
  const lateObs = rwaObs.map((o) => (o.curated ? { ...o, curated: { ...o.curated, review_date: AS_OF + DAY } } : o));
  check("steward evidence on an observation reviewed after the snapshot is not read",
    rwaCohorts(rwaAssets, lateObs, { asOf: AS_OF, navBudgetMs: NAV_BUDGET }).cohorts["rwa-represented"].withheld.some((r) => /curated-reviewed-after-snapshot/.test(r.reason)));
}
check("a type outside distributed/represented → type-unknown", rwaRow({ id: rwa.noev, tokenizationType: "native", typeEvidence: typeEv }, [], {}).reason === "type-unknown");
check("missing evidence on a supply observation → withheld supply:no-evidence",
  rwaRow(T(rwa.fund, "distributed"), [{ ...rwaObs[0], evidence: undefined }, rwaObs[1]], { asOf: AS_OF, navBudgetMs: NAV_BUDGET }).reason === "supply:no-evidence");
check("coverage: distributed 2 ranked of 6 eligible (0.333333), catalogued 7 with the stablecoin; represented reference 1,830,000 / 3,660,000 = 0.500000",
  dist.coverage.denominator === 6 && dist.coverage.catalogued === 7 && dist.coverage.ratio === "0.333333"
  && rep.coverage.reference.status === "computed" && rep.coverage.reference.ratio === "0.500000", [dist.coverage, rep.coverage.reference]);
check("coverage without a named reference → not-available with a reason", dist.coverage.reference.status === "not-available" && dist.coverage.reference.reason);
check("cohort status: partial when anything is withheld", dist.status === COHORT_STATUS.partial && rep.status === COHORT_STATUS.partial);
{
  const early = rwaCohorts(rwaAssets, rwaObs, { asOf: AS_OF - 90 * DAY, navBudgetMs: NAV_BUDGET });
  check("as-of before any observation: every typed row withheld with supply:no-observation, nothing zero",
    Object.values(early.cohorts).every((c) => c.ranked.length === 0 && c.withheld.every((r) => r.reason === "supply:no-observation" && !r.value)));
  const mid = rwaCohorts(rwaAssets, rwaObs, { asOf: AS_OF - 59 * DAY, navBudgetMs: NAV_BUDGET });
  check("as-of replay: when the TBILL NAV was fresh it is ranked, with its as-of age", mid.cohorts["rwa-distributed"].ranked.some((r) => r.id === rwa.tbill && r.navAgeMs === DAY));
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
check("an excluded collection keeps its review state; none recorded → unreviewed, never confirmed", nf(nft.spam).review?.state === "unreviewed" && nf(nft.spam).review.reviewedAt === null);
{
  const ex = (inc) => nftRow({ id: "nft_x", inclusion: { status: "excluded", reason: "spam", ...inc } }, [], { asOf: AS_OF, floorBudgetMs: FLOOR_BUDGET }).review;
  check("a dated review of an exclusion is kept; an undated one, or one after the snapshot, reads unreviewed",
    ex({ review_state: "confirmed", reviewed_at: AS_OF - DAY }).state === "confirmed" && ex({ review_state: "confirmed" }).state === "unreviewed" && ex({ review_state: "confirmed", reviewed_at: AS_OF + DAY }).state === "unreviewed",
    ex({ review_state: "confirmed", reviewed_at: AS_OF + DAY }));
}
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
  const noQuote = nftRow(collections.find((x) => x.id === nft.crypto), nftObs.filter((x) => x.subject_id !== QUOTE), { asOf: AS_OF, floorBudgetMs: FLOOR_BUDGET });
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
    ["rwa-distributed", "rwa-represented", "nft-indicative"].every((k) => throwsType(() => rankCohort(k, [fdvRow]))
      && throwsType(() => rankCohort(k, [{ ...fdvRow, measure: "circulating_market_cap" }]))));
  check("no cohort here is measured as FDV or circulating market cap (those stay with the fungible snapshot, #165)",
    !Object.values(MEASURE).some((m) => m === "fully_diluted_valuation" || m === "circulating_market_cap"));
}

// ---- contradictions, missing limits, future dates (rules 2.2.0) ----------------------
{
  const id = rwa.fund, asset = T(id, "distributed"), opt = { asOf: AS_OF, navBudgetMs: NAV_BUDGET }, both = (a, b) => [[a, b], [b, a]];
  const S0 = sup(id, "1000", 0), N0 = nv(id, "100", "USD", AS_OF - 2 * DAY), rw = (obs, o = opt) => rwaRow(asset, obs, o);
  const why = (r) => [r.status, r.reason, r.value === undefined].join();
  check("RWA: two NAVs of the same time that differ → withheld, in either order", both(N0, { ...N0, navPerToken: usd("200") }).every((p) => why(rw([S0, ...p])) === "withheld,nav:conflicting-observations,true"));
  check("RWA: two supplies of the same time that differ → withheld", both(S0, sup(id, "2000", 0)).every((p) => why(rw([N0, ...p])) === "withheld,supply:conflicting-observations,true"));
  const twins = both(N0, { ...N0, source: "another-feed" }).map((p) => JSON.stringify(rw([S0, ...p])));
  check("RWA: two sources that agree → ranked, and the source shown does not depend on the order", twins[0] === twins[1] && JSON.parse(twins[0]).value.value === "100000.000000", twins);
  check("RWA: a source that failed beside one that answered is no contradiction", both(N0, { ...N0, status: "unavailable" }).every((p) => rw([S0, ...p]).status === ROW_STATUS.computed));
  check("RWA: without a limit on the NAV's age nothing is ranked", [undefined, null, NaN, -1, "10"].every((b) => why(rw([S0, N0], { asOf: AS_OF, navBudgetMs: b })) === "withheld,nav:budget-not-set,true"));
  check("RWA: without a snapshot time nothing is ranked", why(rw([S0, N0], { navBudgetMs: NAV_BUDGET })) === "withheld,as-of-not-set,true");
  check("RWA: a NAV dated after the snapshot → withheld", why(rw([S0, nv(id, "100", "USD", AS_OF + 1)])) === "withheld,nav:valuation-after-snapshot,true" && rw([S0, nv(id, "100", "USD", AS_OF)]).status === ROW_STATUS.computed);
  const aged = (ms, o) => rw([sup(id, "1000", 0, AS_OF - ms), N0], { ...opt, ...o });
  check("RWA: a supply older than its limit → withheld; the limit is the NAV's unless one is given", why(aged(NAV_BUDGET + 1)) === "withheld,supply:older-than-budget,true" && aged(NAV_BUDGET).status === ROW_STATUS.computed && aged(DAY + 1, { supplyBudgetMs: DAY }).reason === "supply:older-than-budget" && aged(NAV_BUDGET + 1, { supplyBudgetMs: 2 * NAV_BUDGET }).status === ROW_STATUS.computed);
  const late = o(id, "fund_nav", AS_OF - DAY, { amount: { value: "5200000", currency: "USD" }, valuation_date: AS_OF + DAY });
  check("RWA: a fund NAV dated after the snapshot is not compared either", !rwaCohorts([asset], [S0, N0, late], opt).comparisons.some((c) => c.fundNav));

  const C0 = { id: "nft_c", contract: "0x01", identity: "resolved" }, at = AS_OF - 3600_000, n = (kind, x, t = at) => ({ subject_id: C0.id, kind, observed_at: t, source: "s", ...x });
  const F0 = n("floor", { amount: "50", currency: "USD" }), E0 = n("eligible", { base: "1000" }), SL = n("sales", { window: "30d", count: "2", volume: { amount: "80", currency: "USD" } }), B0 = n("bids", { levels: [{ price: "50", quantity: "1" }] });
  const nr = (obs, x = {}) => nftRow(C0, obs, { asOf: AS_OF, floorBudgetMs: FLOOR_BUDGET, ...x });
  check("NFT: two floors, or two eligible counts, of the same time that differ → withheld", both(F0, { ...F0, amount: "60" }).every((p) => why(nr([E0, ...p])) === "withheld,floor:conflicting-observations,true") && both(E0, { ...E0, base: "9" }).every((p) => why(nr([F0, ...p])) === "withheld,eligible-supply:conflicting-observations,true"));
  const q = [n("floor", { amount: "1", quoteAssetId: "q" }), E0, { subject_id: "q", kind: "price", observed_at: at, amount: "10" }, { subject_id: "q", kind: "price", observed_at: at, amount: "11" }];
  check("NFT: two prices of the quote asset that differ → withheld", why(nr(q)) === "withheld,quote-price-conflicting,true");
  const p = nr([F0, E0, SL, { ...SL, count: "3" }, B0, { ...B0, levels: [] }]);
  check("NFT: contradictory sales or bids are left out and named; the value stays", p.status === ROW_STATUS.partial && p.sales.status === "conflicting" && p.bids.status === "conflicting" && p.missing.join() === "sales,bids" && p.value.value === "50000.000000" && nftEvidence(p).executed_sales.source_id === null, p);
  check("NFT: without a limit on the floor's age, or a snapshot time, nothing is ranked", why(nftRow(C0, [F0, E0], { asOf: AS_OF })) === "withheld,floor:budget-not-set,true" && why(nftRow(C0, [F0, E0], { floorBudgetMs: 1 })) === "withheld,as-of-not-set,true");
  const oldE = n("eligible", { base: "1000" }, AS_OF - FLOOR_BUDGET - 1);
  check("NFT: an eligible count older than its limit → no value", nr([F0, oldE]).status === ROW_STATUS.noEligibleSupply && nr([F0, oldE]).value === undefined && nr([F0, oldE], { eligibleBudgetMs: 2 * FLOOR_BUDGET }).value.value === "50000.000000");
  const zero = nr([F0, E0, { ...SL, count: 0 }]), num = nr([F0, E0, { ...SL, count: 2 }]);
  check("NFT: a sales count sent as a number: zero is an observed zero and never a division, two is two", zero.sales.status === "observed-zero" && zero.sales.averageToFloor === undefined && num.sales.count === "2" && num.sales.averageToFloor === "0.800000", [zero.sales, num.sales]);
}

// ---- determinism, purity -----------------------------------------------------------------
{
  let seed = 172;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const shuffle = (a) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
  const ref = JSON.stringify([R, N]);
  let same = true;
  for (let k = 0; k < 20; k++) {
    const r2 = rwaCohorts(shuffle(rwaAssets), shuffle(rwaObs), { asOf: AS_OF, navBudgetMs: NAV_BUDGET, divergenceThreshold: "0.005",
      references: REFS });
    const n2 = nftIndicativeCohort(shuffle(collections), shuffle(nftObs), { asOf: AS_OF, floorBudgetMs: FLOOR_BUDGET });
    if (JSON.stringify([r2, n2]) !== ref) { same = false; break; }
  }
  check("output byte-identical across 20 input shuffles", same);
  check("every cohort carries the transform version", [dist, rep, N].every((c) => c.version === COHORT_TRANSFORMS_VERSION));
  const src = readFileSync(new URL("../worker/lib/cohort-transforms.js", import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
  const offenders = ["Number(", "parseFloat", "parseInt", "toFixed", "Math.round", "Math.floor"].filter((t) => src.includes(t));
  check("no floating-point conversion on money or quantity in the transforms", offenders.length === 0, offenders);
  check("transforms are pure: no fetch, env, D1 or KV access", !/\bfetch\(|\benv\.|\.prepare\(|\bKV\b/.test(src));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
