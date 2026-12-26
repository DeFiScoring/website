// A synthetic catalogue in D1 for cohort assembly and reconstruction tests
// (#165, #169, #170). Written only through the registry, inclusion,
// observation and corrections writers. Every value is invented.
//
// `truth` is what the fixture's author declares about each asset: a price and
// a supply, or the row status and reason it must get. The oracle in
// test/cohort-reconstruction.mjs works from `truth` alone.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { D1 } from "../d1.mjs";
import { applyEvent, mintRegistryId } from "../../worker/lib/registry-lifecycle.js";
import { addRelationship } from "../../worker/lib/registry.js";
import { assertLabel } from "../../worker/lib/classification.js";
import { recordDecision, evaluate } from "../../worker/lib/inclusion.js";
import { appendEscrow, appendPrice, appendSupply } from "../../worker/lib/observations.js";
import { createControlRecord } from "../../worker/lib/recovery-fence.js";
import { syncWriteFence } from "../../worker/lib/publication-fence.js";
import { SOURCE_POLICY_V1 } from "../../worker/lib/source-policy.js";

export const MIN = 60000, H = 60 * MIN, DAY = 24 * H;
export const T = Date.parse("2026-12-20T00:00:00Z"); // what the snapshot describes
export const PUB = T + 10 * MIN;                     // when it was published
const T0 = T - 60 * DAY;
export const MAX_AGE_S = 86400;

// The published policy has unset thresholds and selects nothing. These two
// numbers exist only so the code can run here; they are not proposals.
export const FIXTURE_POLICY = { ...SOURCE_POLICY_V1, version: "1.0.0-fixture",
  price: { ...SOURCE_POLICY_V1.price, tolerance_bps: 100 }, supply: { ...SOURCE_POLICY_V1.supply, divergence_bps: 200 } };
export const SOURCES = [
  { source_id: "src:venue", kind: "venue", attests: ["price"], licence_class: "redistributable", independence_group: "g-venue" },
  { source_id: "src:agg", kind: "aggregator", attests: ["price", "supply:circulating"], licence_class: "redistributable", independence_group: "g-agg" },
  { source_id: "src:chain", kind: "chain_reader", attests: ["supply:circulating"], licence_class: "redistributable", independence_group: "g-chain" },
  { source_id: "src:unlicensed", kind: "venue", attests: ["price"], licence_class: "unrecorded", independence_group: "g-unlicensed" },
];

export const prov = (t, k) => ({ sourceRef: "steward", observedAt: t, recordedAt: t, recordedBy: "steward:fixture", evidenceLocator: `fixture:cohort-world#${k}`, evidenceHash: null });
/** A CAIP-10 account on chain 1, made of one repeated byte. */
export const account = (n) => `eip155:1:0x${String(n).padStart(2, "0").repeat(20)}`;
export const S = (id) => ({ subject_type: "asset", subject_id: id });
const ok = (r, what) => { if (!["applied", "recorded"].includes(r.status ?? r.result)) throw new Error(`${what}: ${JSON.stringify(r)}`); return r; };

// The D1 copy of a new recovery control record: generation 1, open (#755).
export const openWriteFence = (db, control = createControlRecord()) => syncWriteFence(db, control, { now: new Date(T).toISOString() });

export async function cohortWorld({ ordinary = 125 } = {}) {
  const db = new D1(fileURLToPath(new URL("../../migrations", import.meta.url)));
  await openWriteFence(db);
  const seeded = (k) => () => new Uint8Array(createHash("sha256").update(`cohort-world:${k}`).digest().subarray(0, 16));
  const truth = new Map(), ids = {}, deps = {};
  let n = 0;

  const deployment = async (key, assetId, chain, t = T0) => {
    const id = await mintRegistryId(db, "deployment", { random: seeded(`dep:${key}`) });
    ok(await applyEvent(db, { eventKey: `cw:dep:${key}`, op: "add-deployment", reason: "fixture", prov: prov(t, key),
      args: { effectiveAt: t, deployment: { id, assetId, chainNamespace: "eip155", chainReference: chain, assetNamespace: "erc20", assetReference: "0x" + createHash("sha256").update(key).digest("hex").slice(0, 40), decimals: 18, finalized: true, firstSeenRef: "fixture:block-1" } } }), key);
    deps[key] = id;
    return id;
  };
  const asset = async (key, { chains = ["1"], decision = {}, decide = true, labels = ["protocol_token"] } = {}) => {
    const id = await mintRegistryId(db, "asset", { random: seeded(`ast:${key}`) });
    ids[key] = id;
    ok(await applyEvent(db, { eventKey: `cw:ast:${key}`, op: "create-asset", reason: "fixture", args: { id, effectiveAt: T0 }, prov: prov(T0, key) }), key);
    for (const c of chains) await deployment(chains.length > 1 ? `${key}@${c}` : key, id, c);
    for (const [i, label] of labels.entries()) ok(await assertLabel(db, { subjectId: id, label, primary: i === 0, effectiveAt: T0 }, prov(T0, `l${i || ""}:${key}`), { reason: "fixture", eventKey: `cw:l${i || ""}:${key}` }), key);
    if (decide) {
      ok(await recordDecision(db, { subject: S(id), decided_at: T - 2 * DAY, decided_by: "job:fixture", class: labels[0], chains: chains.map((c) => `eip155:${c}`),
        result: evaluate({ identity: "resolved", class: labels[0], independent_sources: 3, supply_attributable: true, data_age_s: 60, duplicate_of: null, licence_restricted: false, symbol: "TKN", name: "Token", ...decision }) }), key);
    }
    return id;
  };
  const price = (key, value, o = {}) => appendPrice(db, { subject: S(ids[key]), source_id: "src:venue", source_kind: "venue", evidence_locator: `fixture:p${++n}`,
    observed_at: T - 5 * MIN, ingested_at: T - 4 * MIN, status: "observed", quote_currency: "USD", price: value, ...o });
  const supply = (key, base, { chain = null, ...o } = {}) => appendSupply(db, { subject: S(ids[key]), source_id: chain ? "src:chain" : "src:agg", evidence_locator: `fixture:s${++n}`,
    observed_at: T - H, ingested_at: T - H + MIN, status: "observed", definition: "circulating", units: "token", methodology_ref: "fixture", decimals: 18, amount_base: base,
    ...(chain ? { attribution: "chain_derived", chain_ref: `eip155:${chain}`, block_ref: "1" } : { attribution: "third_party_computed" }), ...o });
  const edge = (kind, from, to, k, evidence = `fixture:edge#${k}`) => addRelationship(db, { kind, fromId: from, toId: to, validFrom: T0 }, { ...prov(T0, k), evidenceLocator: evidence }, { reason: "fixture", eventKey: `cw:e:${k}` });
  const whole = (n_, d = 18) => `${n_}${"0".repeat(d)}`;
  const is = (key, status, reason) => truth.set(ids[key], { key, status, reason });
  const ranks = (key, p, base, decimals = 18) => truth.set(ids[key], { key, status: "ranked", price: p, base, decimals });

  // Ordinary assets. Mixed decimals, 8-digit price fractions, two price
  // sources that agree, supply from the chain or from an aggregator.
  let seed = 0x1d10;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < ordinary; i++) {
    const key = `ord${i}`, decimals = [6, 9, 18][i % 3];
    await asset(key);
    const p = `${1 + Math.floor(rnd() * 400)}.${String(1 + Math.floor(rnd() * 99999998)).padStart(8, "0")}`.replace(/0+$/, "");
    const base = `${1_000_000 + Math.floor(rnd() * 9_000_000)}${String(Math.floor(rnd() * 1e6)).padStart(6, "0")}${"0".repeat(decimals - 6)}`;
    await price(key, p);
    if (i % 2) await price(key, p, { source_id: "src:agg", source_kind: "aggregator" });
    await supply(key, base, { decimals, chain: i % 4 === 0 ? "1" : null });
    ranks(key, p, base, decimals);
  }

  // Everything below is larger than every ordinary asset, so a mistake in any
  // of them takes a place in the first 25. One defect each.
  const BIG = whole(9_000_000_000);
  const big = async (key, o) => { await asset(key, o); await price(key, "900"); await supply(key, BIG); return ids[key]; };

  await asset("stale-price"); await price("stale-price", "900", { observed_at: T - 2 * H, ingested_at: T - 2 * H }); await supply("stale-price", BIG); is("stale-price", "withheld", "stale-input");
  await asset("aged-supply"); await price("aged-supply", "900"); await supply("aged-supply", BIG, { observed_at: T - 30 * H, ingested_at: T - 30 * H }); is("aged-supply", "withheld", "stale-input");
  await asset("no-price"); await supply("no-price", BIG); is("no-price", "withheld", "no-price");
  await asset("no-supply"); await price("no-supply", "900"); is("no-supply", "withheld", "no-attributable-supply");
  await asset("total-only"); await price("total-only", "900"); await supply("total-only", BIG, { definition: "total" }); is("total-only", "withheld", "no-attributable-supply");
  await big("sources-disagree"); await price("sources-disagree", "700", { source_id: "src:agg", source_kind: "aggregator" }); is("sources-disagree", "withheld", "conflicting-sources");
  await big("price-contradicts-itself"); await price("price-contradicts-itself", "901"); is("price-contradicts-itself", "withheld", "conflicting-sources");
  await big("supply-contradicts-itself"); await supply("supply-contradicts-itself", whole(8_000_000_000)); is("supply-contradicts-itself", "withheld", "conflicting-sources");
  await asset("unlicensed"); await price("unlicensed", "900", { source_id: "src:unlicensed" }); await supply("unlicensed", BIG); is("unlicensed", "withheld", "licence-restricted");
  await big("unresolved", { decision: { identity: "unresolved" } }); is("unresolved", "excluded", "identity-unresolved");
  await big("undecided", { decide: false }); is("undecided", "pending", "not-evaluated");
  await big("delisted"); ok(await applyEvent(db, { eventKey: "cw:delist", op: "delist", reason: "fixture", args: { assetId: ids.delisted, effectiveAt: T - DAY }, prov: prov(T - DAY, "delist") }), "delist"); is("delisted", "tombstoned", "delisted");

  // Values that rank, with a trap beside each.
  await asset("future-price"); await price("future-price", "310.5"); await price("future-price", "999", { observed_at: T + MIN, ingested_at: T + 2 * MIN }); await supply("future-price", whole(20_000_000)); ranks("future-price", "310.5", whole(20_000_000));
  await asset("duplicated"); await price("duplicated", "300.25"); await price("duplicated", "300.25"); await supply("duplicated", whole(20_000_000)); await supply("duplicated", whole(20_000_000)); ranks("duplicated", "300.25", whole(20_000_000));
  await asset("restated"); const wrong = await price("restated", "290", { observed_at: T - 6 * MIN, ingested_at: T - 6 * MIN });
  await price("restated", "289.5", { observed_at: T - 6 * MIN, supersedes: wrong.obs_id }); await supply("restated", whole(20_000_000)); ranks("restated", "289.5", whole(20_000_000));
  await asset("tie-a"); await asset("tie-b"); for (const k of ["tie-a", "tie-b"]) { await price(k, "280"); await supply(k, whole(20_000_000)); ranks(k, "280", whole(20_000_000)); }

  // Real-world assets have their own cohorts (#171). The primary class decides.
  await big("rwa", { labels: ["rwa"] }); is("rwa", "excluded", "separate-rwa-cohort");
  await asset("rwa-no-price", { labels: ["rwa"] }); await supply("rwa-no-price", BIG); is("rwa-no-price", "excluded", "separate-rwa-cohort");
  await asset("rwa-stablecoin", { labels: ["stablecoin", "rwa"] }); await price("rwa-stablecoin", "1.0004"); await supply("rwa-stablecoin", whole(5_300_000_000)); ranks("rwa-stablecoin", "1.0004", whole(5_300_000_000));

  // One value, several representations (#164).
  await asset("wrapper"); await price("wrapper", "310.5"); await supply("wrapper", whole(19_000_000)); await edge("wraps", ids.wrapper, ids["future-price"], "wrap"); is("wrapper", "excluded", "duplicate-representation");
  await big("receipt"); await edge("receipt_of", ids.receipt, ids.duplicated, "receipt"); is("receipt", "excluded", "duplicate-representation");
  await big("rwa-receipt"); await edge("receipt_of", ids["rwa-receipt"], ids.rwa, "rwa-receipt"); is("rwa-receipt", "excluded", "duplicate-representation");
  await big("wraps-delisted"); await edge("wraps", ids["wraps-delisted"], ids.delisted, "wrapsd"); is("wraps-delisted", "withheld", "unreconciled-representation");
  // Two deployments. The bridged leg is backed by escrow; the whole-asset figure is gross.
  await asset("bridged", { chains: ["1", "10"] }); await price("bridged", "270"); await supply("bridged", whole(25_000_000));
  await supply("bridged", whole(20_000_000), { chain: "1" }); await supply("bridged", whole(5_000_000), { chain: "10" }); await edge("bridged_from", deps["bridged@10"], deps["bridged@1"], "bridge"); ranks("bridged", "270", whole(20_000_000));
  await asset("escrow-short", { chains: ["1", "10"] }); await price("escrow-short", "900"); await supply("escrow-short", BIG);
  await supply("escrow-short", whole(8_000_000_000), { chain: "1" }); await supply("escrow-short", whole(1_000_000_000), { chain: "10" }); await edge("bridged_from", deps["escrow-short@10"], deps["escrow-short@1"], "short"); is("escrow-short", "withheld", "unreconciled-representation");
  // One chain's figure must not pass for the whole asset, and a missing leg is not zero.
  await asset("one-leg-only", { chains: ["1", "10"] }); await price("one-leg-only", "900"); await supply("one-leg-only", BIG, { chain: "1" }); is("one-leg-only", "withheld", "no-attributable-supply");
  await asset("leg-missing", { chains: ["1", "10"] }); await price("leg-missing", "900"); await supply("leg-missing", BIG); await supply("leg-missing", BIG, { chain: "1" }); is("leg-missing", "withheld", "unreconciled-representation");
  await asset("two-native", { chains: ["1", "10"] }); await price("two-native", "260"); await supply("two-native", whole(20_000_000)); await supply("two-native", whole(12_000_000), { chain: "1" }); await supply("two-native", whole(8_000_000), { chain: "10" }); ranks("two-native", "260", whole(20_000_000));

  // A bridged asset with a figure per chain and none for the whole: no supply to rank, but its excluded leg is still shown.
  await asset("bridged-no-total", { chains: ["1", "10"] }); await price("bridged-no-total", "900"); await supply("bridged-no-total", BIG, { chain: "1" }); await supply("bridged-no-total", whole(1_000_000_000), { chain: "10" });
  await edge("bridged_from", deps["bridged-no-total@10"], deps["bridged-no-total@1"], "nototal"); is("bridged-no-total", "withheld", "no-attributable-supply");

  // Locked balances. `bridged` is held in two accounts; `escrow-short` is one token short.
  const escrow = (key, base, o = {}) => appendEscrow(db, { bridged_deployment_id: deps[`${key}@10`], escrow_deployment_id: deps[`${key}@1`], escrow_account: account(1),
    source_id: "src:chain", evidence_locator: `fixture:e${++n}`, observed_at: T - H, ingested_at: T - H + MIN, status: "observed", amount_base: base, decimals: 18, block_ref: "1", ...o });
  await escrow("bridged", whole(3_000_000)); await escrow("bridged", whole(2_000_000), { escrow_account: account(2) });
  await escrow("escrow-short", whole(999_999_999), { escrow_account: account(3) });
  await escrow("bridged-no-total", whole(1_000_000_000), { escrow_account: account(4) });
  return { db, ids, deps, truth, price, supply, asset, edge, whole, escrow,
    options: { cohort_id: "fungible", size: 25, max_observation_age_s: MAX_AGE_S, sources: SOURCES, sourcePolicy: FIXTURE_POLICY, crawl: { complete: true } } };
}
