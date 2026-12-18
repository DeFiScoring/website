// Synthetic capitalization universe and the eight named scenarios of #168.
//
// Every asset, collection, amount, price and locator is invented and seeded.
// None of it describes a real asset, issuer, wallet, customer or incident.
// A dataset is an ordered list of events, each { key, at, type, payload }.
// `fold()` removes duplicates by key and sorts by (at, key), so the same
// events in any order, or replayed twice, fold to the same state.
import { fid } from "./netting-universe.mjs";

export const DAY = 86_400_000;
export const T0 = Date.UTC(2026, 10, 1);     // universe genesis
export const T1 = T0 + 10 * DAY;             // first snapshot
export const T2 = T0 + 20 * DAY;             // second snapshot

// ---- seeded generator -----------------------------------------------------------
export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296);
}
const digits = (r, n) => { let s = String(1 + Math.floor(r() * 9)); for (let i = 1; i < n; i++) s += Math.floor(r() * 10); return s; };

let evSeq = 0;
const ev = (type, at, payload, key) => ({ key: key || `${type}:${payload.id || payload.subject_id || payload.assetId}:${at}:${evSeq++}`, at, type, payload });
const tokens = (whole, decimals) => whole + "0".repeat(decimals);

/** Adds one fungible asset with native deployments, a ticker, a supply per leg and a price. */
export function assetEvents(o) {
  const id = fid("ast", o.label);
  const at = o.at ?? T0;
  const out = [ev("asset", at, { id, label: o.label, classLabel: o.classLabel || "token" }, `asset:${id}`)];
  out.push(ev("name", at, { subject_id: id, kind: "ticker", value: o.ticker || o.label }, `name:${id}`));
  (o.legs || [{ chain: "eip155:1", decimals: 18, whole: o.whole }]).forEach((leg, i) => {
    const dep = fid("dep", `${o.label}@${leg.chain}${leg.bridgedFrom != null ? ":bridged" : ""}`);
    out.push(ev("deployment", at, { id: dep, assetId: id, decimals: leg.decimals, chain: leg.chain }, `dep:${dep}`));
    if (leg.whole != null) out.push(ev("supply", at, { subject_id: dep, measure: "circulating", base: tokens(leg.whole, leg.decimals), decimals: leg.decimals, status: "observed" }, `supply:${dep}:${at}`));
    if (leg.unavailable) out.push(ev("supply", at, { subject_id: dep, measure: "circulating", base: null, decimals: leg.decimals, status: "unavailable" }, `supply:${dep}:${at}`));
    if (leg.bridgedFrom != null) {
      const target = fid("dep", `${o.label}@${o.legs[leg.bridgedFrom].chain}`);
      out.push(ev("relationship", at, { kind: "bridged_from", from_id: dep, to_id: target, state: "current", valid_from: at, valid_to: null, evidence_locator: `fixture://bridge/${o.label}/${leg.chain}` }, `rel:bridged_from:${dep}`));
      out.push(ev("supply", at, { subject_id: dep, measure: "escrow", base: tokens(leg.escrow, o.legs[leg.bridgedFrom].decimals), decimals: o.legs[leg.bridgedFrom].decimals, status: "observed" }, `escrow:${dep}:${at}`));
    }
  });
  if (o.price) out.push(ev("price", at, { assetId: id, amount: o.price, currency: o.currency || "USD" }, `price:${id}:${at}`));
  return out;
}

/** Adds one NFT collection with a floor, an eligible supply and its sales. */
export function collectionEvents(o) {
  const id = fid("col", o.label);
  const at = o.at ?? T0;
  return [
    ev("collection", at, { id, label: o.label, identity: o.identity || "resolved", selfListedFloor: !!o.selfListedFloor }, `col:${id}`),
    ev("floor", o.floorAt ?? at, { subject_id: id, amount: o.floor, currency: "USD", source: "fixture-marketplace" }, `floor:${id}:${o.floorAt ?? at}`),
    ev("eligible", at, { subject_id: id, base: String(o.eligible) }, `eligible:${id}`),
    ev("sales", at, { subject_id: id, count: String(o.sales ?? 10), window: "30d" }, `sales:${id}`),
  ];
}

/** A seeded base universe: `n` assets with distinct caps, and two healthy collections. */
export function baseUniverse(seed = 168, n = 8) {
  const r = rng(seed);
  const out = [];
  for (let i = 1; i <= n; i++) {
    const legs = [{ chain: "eip155:1", decimals: [6, 8, 18][i % 3], whole: digits(r, 5 + (i % 4)) }];
    if (i % 3 === 0) legs.push({ chain: "eip155:10", decimals: 6, whole: digits(r, 4) });
    out.push(...assetEvents({ label: `SYN${String(i).padStart(2, "0")}`, legs, price: `${digits(r, 2)}.${digits(r, 3)}` }));
  }
  out.push(...collectionEvents({ label: "COLA", floor: "12.5", eligible: 1000, sales: 40 }));
  out.push(...collectionEvents({ label: "COLB", floor: "0.75", eligible: 9000, sales: 12 }));
  // Fresh floors shortly before each snapshot, so the healthy collections stay in budget.
  for (const [lab, amt] of [["COLA", "12.5"], ["COLB", "0.75"]]) {
    for (const t of [T1 - 3_600_000, T2 - 3_600_000]) {
      const id = fid("col", lab);
      out.push(ev("floor", t, { subject_id: id, amount: amt, currency: "USD", source: "fixture-marketplace" }, `floor:${id}:${t}`));
    }
  }
  return out;
}

// ---- folding ---------------------------------------------------------------------
export function fold(events) {
  const byKey = new Map();
  for (const e of events) {
    const prev = byKey.get(e.key);
    if (prev && JSON.stringify(prev) !== JSON.stringify(e)) throw new Error(`conflicting event for key ${e.key}`);
    byKey.set(e.key, e);
  }
  const sorted = [...byKey.values()].sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const st = { events: sorted, assets: new Map(), names: [], relationships: [], supply: [], prices: [], fx: [], lifecycle: [], collections: new Map(), floors: [], eligible: new Map(), sales: new Map() };
  for (const { at, type, payload: p } of sorted) {
    switch (type) {
      case "asset": st.assets.set(p.id, { ...p, at, deployments: [] }); break;
      case "deployment": st.assets.get(p.assetId).deployments.push({ id: p.id, decimals: p.decimals, chain: p.chain }); break;
      case "name": st.names.push({ ...p, at }); break;
      case "relationship": st.relationships.push({ ...p }); break;
      case "supply": st.supply.push({ ...p, observed_at: at }); break;
      case "price": st.prices.push({ ...p, observed_at: at }); break;
      case "fx": st.fx.push({ ...p, observed_at: at }); break;
      case "lifecycle": st.lifecycle.push({ ...p, at }); break;
      case "collection": st.collections.set(p.id, { ...p, at }); break;
      case "floor": st.floors.push({ ...p, observed_at: at }); break;
      case "eligible": st.eligible.set(p.subject_id, p.base); break;
      case "sales": st.sales.set(p.subject_id, p); break;
      default: throw new Error(`unknown event type ${type}`);
    }
  }
  return st;
}

// ---- the named scenarios --------------------------------------------------------
// Each scenario adds events on top of the base universe and names the
// snapshot instants its assertions read. The assertions live in
// test/cap-scenarios.mjs.
export const L = (label) => fid("ast", label);
export const C = (label) => fid("col", label);
export const Dp = (label) => fid("dep", label);

export const scenarios = {
  "1-depeg": () => [
    ...assetEvents({ label: "STB", classLabel: "stablecoin", whole: "1000000", price: "1.0000" }),
    ev("price", T1 + DAY, { assetId: L("STB"), amount: "0.8700", currency: "USD" }, "price:STB:depeg"),
    ...assetEvents({ label: "NBR", whole: "900000", price: "1" }),
    ...assetEvents({ label: "EURX", whole: "500", price: "2", currency: "EUR" }),
    ev("fx", T0, { base: "EUR", quote: "USD", rate: "1.08", kind: "fiat", date: "2026-11-01" }, "fx:EUR:T0"),
  ],
  "2-duplicate-ticker": () => [
    ...assetEvents({ label: "DUPA", ticker: "DUP", whole: "1000", price: "3.5" }),
    ...assetEvents({ label: "DUPB", ticker: "DUP", whole: "1000", price: "0.02" }),
  ],
  "3-missing-supply": () => [
    ...assetEvents({ label: "MISS", legs: [{ chain: "eip155:1", decimals: 18, unavailable: true }], price: "5" }),
  ],
  "4-stale-floor": () => [
    ...collectionEvents({ label: "STALE", floor: "3", eligible: 5000, floorAt: T0 }),
  ],
  "5-spam-collection": () => [
    ...collectionEvents({ label: "SPAMC", floor: "999999", eligible: 10000, sales: 0, identity: "unresolved", selfListedFloor: true }),
  ],
  "6-delisting": () => [
    ...assetEvents({ label: "DLST", whole: "42000", price: "7" }),
    ev("lifecycle", T1 + DAY, { assetId: L("DLST"), status: "delisted", reason: "fixture: issuer wound down" }, "life:DLST:delist"),
  ],
  "7-cross-chain-stablecoin": () => [
    ...assetEvents({
      label: "XSTB", classLabel: "stablecoin", price: "0.999",
      legs: [
        { chain: "eip155:1", decimals: 6, whole: "1000000" },
        { chain: "eip155:10", decimals: 6, whole: "250000" },
        { chain: "solana:mainnet", decimals: 9, whole: "125000" },
        { chain: "eip155:56", decimals: 18, whole: "40000", bridgedFrom: 0, escrow: "40000" },
      ],
    }),
  ],
  "8-rank-replay": () => [
    // A planted exact tie, broken by canonical ID.
    ...assetEvents({ label: "TIEA", whole: "3000", price: "2" }),
    ...assetEvents({ label: "TIEB", whole: "6000", price: "1" }),
    // A restatement observed after the T1 snapshot; T1 replays must not see it.
    ev("supply", T1 + 3 * DAY, { subject_id: Dp("TIEA@eip155:1"), measure: "circulating", base: tokens("3100", 18), decimals: 18, status: "observed" }, "supply:TIEA:restated"),
  ],
  // Duplicate tickers and a stale floor in one dataset (#168 residual check):
  // two assets share a ticker, and of two collections one floor goes stale
  // while the other is refreshed before each snapshot.
  "9-duplicate-ticker-stale-floor": () => [
    ...assetEvents({ label: "TWNA", ticker: "TWIN", whole: "1000", price: "4" }),
    ...assetEvents({ label: "TWNB", ticker: "TWIN", whole: "1000", price: "0.03" }),
    ...collectionEvents({ label: "STL2", floor: "2", eligible: 4000, floorAt: T0 }),
    ...collectionEvents({ label: "FRS2", floor: "6", eligible: 700 }),
    ...[T1 - 3_600_000, T2 - 3_600_000].map((t) => ev("floor", t, { subject_id: C("FRS2"), amount: "6", currency: "USD", source: "fixture-marketplace" }, `floor:${C("FRS2")}:${t}`)),
  ],
};
