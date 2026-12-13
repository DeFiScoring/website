// Planted-ordering fixtures for the #251 baselines. SYNTHETIC DATA ONLY:
// invented subjects and values; the "outcome" is a planted number, not an
// observed event, and nothing here supports a conclusion about real assets.
//
// Each scenario builds a pit-archive/1 delivery stream for 60 subjects over
// 45 days plus a planted outcome severity per subject (higher = worse), held
// outside the archive. By construction:
//   size        — outcome follows market cap (smaller = worse); vol and depth independent
//   volatility  — outcome follows the subject's true volatility; cap and depth independent
//   liquidity   — outcome follows depth (shallower = worse); cap and vol independent
//   composite   — outcome = z(vol) * z(-log cap): neither alone orders it, the product does
// and every scenario carries the same defects:
//   - 4 subjects with no supply (no cap record): must abstain, not rank last
//   - 2 subjects whose cap is a non-computed cap-math result (missing-fx)
//   - 2 subjects whose depth stopped 5 days before decision (stale)
//   - 1 subject delisted on day 30 (not in the decision-date universe)
//   - a planted leak: a cap entry ingested AFTER the decision time whose value
//     encodes the outcome; the as-of interface must never return it.
import { seededRandom, round } from "../../lib/canonical.js";

export const UNIVERSE = "fixture-baselines";
export const START = "2026-01-01";
export const DAYS = 45;
export const DECISION_TIME = "2026-02-14T12:00:00.000Z"; // day 45, after its 00:05 ingestion
export const SCENARIOS = Object.freeze(["size", "volatility", "liquidity", "composite"]);
export const SOURCES = Object.freeze({ src_fx_prices: "full", src_fx_depth: "full", src_fx_cap: "full" });

const B32 = "0123456789abcdefghjkmnpqrstvwxyz";
function id(n) {
  const r = seededRandom(0xba5e + n);
  let s = "";
  for (let i = 0; i < 26; i++) s += B32[Math.floor(r() * 32)];
  return "ast_" + s;
}
const dayDate = (d) => new Date(Date.parse(START + "T00:00:00Z") + (d - 1) * 86400000).toISOString().slice(0, 10);
const at = (d, hm = "00:05") => `${dayDate(d)}T${hm}:00.000Z`;
const gauss = (r) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
const z = (xs) => { const m = xs.reduce((s, x) => s + x, 0) / xs.length; const sd = Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length); return xs.map((x) => (x - m) / sd); };
/** Fixed-point decimal string for a positive number, as cap-math would emit (6 dp). */
const dec = (x) => x.toFixed(6);

export function generateScenario(name, seed = 251) {
  if (!SCENARIOS.includes(name)) throw new Error("unknown scenario " + name);
  const r = seededRandom(seed + SCENARIOS.indexOf(name) * 1000);
  const N = 60;
  const subjects = Array.from({ length: N }, (_, i) => id(i + 1));
  // Latent, independent characteristics.
  const logCap = subjects.map(() => 16 + r() * 8);         // cap 10^~7..10^~10.5 (synthetic)
  const vol = subjects.map(() => 0.01 + r() * 0.07);         // true daily vol
  const logDepth = subjects.map(() => 10 + r() * 6);         // depth
  const noise = subjects.map(() => gauss(r) * 0.05);
  const zc = z(logCap.map((x) => -x)), zv = z(vol), zd = z(logDepth.map((x) => -x));
  const planted = {
    size: zc,
    volatility: zv,
    liquidity: zd,
    composite: zv.map((v, i) => v * zc[i]),
  }[name];
  const outcome = Object.fromEntries(subjects.map((s, i) => [s, round(planted[i] + noise[i], 6)]));

  const noSupply = new Set(subjects.slice(0, 4));
  const capNotComputed = new Set(subjects.slice(4, 6));
  const staleDepth = new Set(subjects.slice(6, 8));
  const delisted = subjects[8];

  const out = [];
  for (const s of subjects) out.push({ kind: "membership", universe: UNIVERSE, subject_id: s, valid_from: START, valid_to: null, end_reason: null, successor_id: null, evidence: null, ingested_at: at(1, "00:00") });
  out.push({ kind: "membership", universe: UNIVERSE, subject_id: delisted, valid_from: START, valid_to: dayDate(30), end_reason: "delisted", successor_id: null, evidence: "fixture", ingested_at: at(30, "12:00") });

  const price = subjects.map(() => 1 + r() * 50);
  for (let d = 1; d <= DAYS; d++) {
    subjects.forEach((s, i) => {
      if (s === delisted && d > 30) return;
      price[i] = price[i] * Math.exp(gauss(r) * vol[i]);
      const base = { kind: "observation", subject_id: s, observed_at: at(d, "00:00"), effective_date: dayDate(d), unit: "USD", status: "observed", ingested_at: at(d) };
      out.push({ ...base, source: "src_fx_prices", dataset: "price_usd", value: round(price[i], 8) });
      if (!(staleDepth.has(s) && d > DAYS - 5)) {
        out.push({ ...base, source: "src_fx_depth", dataset: "depth_usd_2pct", value: round(Math.exp(logDepth[i] + gauss(r) * 0.02), 2) });
      }
      if (noSupply.has(s)) return;
      if (capNotComputed.has(s)) {
        out.push({ ...base, source: "src_fx_cap", dataset: "circulating_market_cap_usd", value: null, status: "unavailable", reason: "missing-fx" });
        return;
      }
      out.push({ ...base, source: "src_fx_cap", dataset: "circulating_market_cap_usd", value: dec(Math.exp(logCap[i] + gauss(r) * 0.01)) });
    });
  }
  // Planted leak: day-45 cap restated after the decision time with a value that
  // orders subjects exactly by outcome. Ingested 1 day late.
  subjects.forEach((s, i) => {
    if (noSupply.has(s) || capNotComputed.has(s) || s === delisted) return;
    out.push({ kind: "observation", subject_id: s, source: "src_fx_cap", dataset: "circulating_market_cap_usd", observed_at: at(DAYS, "00:00"), effective_date: dayDate(DAYS), unit: "USD", status: "observed", value: dec(1e6 * Math.exp(-outcome[s])), ingested_at: `${dayDate(DAYS + 1)}T00:05:00.000Z` });
  });
  return {
    name, subjects, outcome, deliveries: out,
    defects: { noSupply: [...noSupply], capNotComputed: [...capNotComputed], staleDepth: [...staleDepth], delisted },
    latent: { logCap, vol, logDepth },
  };
}
