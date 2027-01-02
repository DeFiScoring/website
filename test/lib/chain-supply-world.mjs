// An asset whose published market capitalization rests on supply read from a
// chain (#215, outcome 4). It takes a synthetic /api/v1 world
// (test/lib/v1-world.mjs), stores one chain-derived supply reading through the
// Worker's own writer and publishes a ranking snapshot with it through the
// Worker's own builder. Every figure is invented.
import { appendPrice, appendSupply, latestPrice, latestSupply } from "../../worker/lib/observations.js";
import { buildSnapshot, persistSnapshot } from "../../worker/lib/rank-snapshot.js";

const HOUR = 3600000;
const iso = (t) => new Date(t).toISOString();

/**
 * Publish a snapshot one hour after `block.time` (unix ms). `supply` is in base
 * units. The other assets of `others` keep the readings they had.
 */
export async function publishChainSupply(db, { id, supply, decimals, chain, block, price = "2.5", others = [] }) {
  const subject = { subject_type: "asset", subject_id: id }, at = block.time + HOUR;
  const seen = { subject, source_id: "src:fixture", observed_at: block.time, ingested_at: block.time + 1000, status: "observed" };
  const s = await appendSupply(db, { ...seen, evidence_locator: `fixture:chain-supply#${block.number}`, definition: "circulating", amount_base: supply, decimals, units: "token",
    attribution: "chain_derived", methodology_ref: "fixture", chain_ref: chain, block_ref: `${block.number}/${block.hash}` });
  const p = await appendPrice(db, { ...seen, evidence_locator: `fixture:chain-price#${block.number}`, quote_currency: "USD", price, source_kind: "aggregator" });
  const member = (sub, pr, su) => ({ subject_type: sub.subject_type, subject_id: sub.subject_id, decision: "eligible", reasons: [],
    price: { amount: pr.price, currency: pr.quote_currency, observed_at: iso(pr.observed_at) }, supply: { base: su.amount_base, decimals: su.decimals, observed_at: iso(su.observed_at) },
    inputs: { price_obs_id: pr.obs_id, supply_obs_id: su.obs_id, source_verdict: "agreed" } });
  const members = [member(subject, await latestPrice(db, subject, { asOf: at }), await latestSupply(db, subject, "circulating", { asOf: at }))];
  for (const o of others) {
    const sub = { subject_type: "asset", subject_id: o };
    members.push(member(sub, await latestPrice(db, sub, { asOf: at }), await latestSupply(db, sub, "circulating", { asOf: at })));
  }
  const built = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(at), max_observation_age_s: 400 * 86400, policies: { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" }, crawl: { complete: true }, members });
  const pub = await persistSnapshot(db, built, { now: iso(at + 1000) });
  if (pub.status !== "published") throw new Error("snapshot not published: " + JSON.stringify(pub));
  return { snapshot_id: pub.snapshot_id, at, supply_obs_id: s.obs_id ?? s.id, price_obs_id: p.obs_id ?? p.id };
}
