// Which Aave V3 rules apply to which contract version (C6 #790, pilot #712).
//
// A manifest names its version; nothing here infers one. Each entry was read
// from the Solidity source at the tag in `source`, never from a summary. A
// version that is not listed is refused by the replay. The evidence per rule
// (file and tag) is in docs/data-contracts/aave-contract-versions.md.
//
// Integers only. No source call, no clock.
import { RAY, rayMul, rayDiv, wadDiv, percentMul, big } from "./fixed.js";

const HALF = Object.freeze({ rounding: "half_up", hf: "average" });
const DIRECTIONAL = Object.freeze({ rounding: "directional", hf: "sum" });
const CLOSE_BY_RESERVE = Object.freeze({ close: "reserve_half", needed: "half_up", split: "half_up", no_collateral_left: null });
const CLOSE_BY_VALUE = Object.freeze({ close: "value_floor", needed: "half_up", split: "half_up", no_collateral_left: "base" });

/**
 * emode              "category": one category per reserve, optional price source
 *                    "bitmap":   a category lists its reserves by reserve id
 * zero_lt_counts     collateral whose own threshold is 0 still counts (3.6 on)
 * virtual_flag       a reserve may have virtual accounting off (GHO), whose
 *                    debt token the replay does not model
 */
export const CONTRACT_VERSIONS = Object.freeze(Object.fromEntries(Object.entries({
  "3.0": { source: "aave/aave-v3-core@v1.19.4", ...HALF, emode: "category", stable_debt: true, isolation: true, liquidation: CLOSE_BY_RESERVE },
  "3.1": { source: "aave-dao/aave-v3-origin@v3.1.0", ...HALF, emode: "category", isolation: true, virtual_flag: true, liquidation: CLOSE_BY_RESERVE },
  "3.2": { source: "aave-dao/aave-v3-origin@v3.2.0", ...HALF, emode: "bitmap", isolation: true, virtual_flag: true, liquidation: CLOSE_BY_RESERVE },
  "3.3": { source: "aave-dao/aave-v3-origin@v3.3.0", ...HALF, emode: "bitmap", isolation: true, virtual_flag: true, deficit: true, liquidation: CLOSE_BY_VALUE },
  "3.4": { source: "aave-dao/aave-v3-origin@v3.4.0", ...HALF, emode: "bitmap", isolation: true, deficit: true, liquidation: CLOSE_BY_VALUE },
  "3.5": { source: "aave-dao/aave-v3-origin@v3.5.0", ...DIRECTIONAL, emode: "bitmap", isolation: true, deficit: true, liquidation: { ...CLOSE_BY_VALUE, needed: "up" } },
  "3.6": { source: "aave-dao/aave-v3-origin@v3.6.0", ...DIRECTIONAL, emode: "bitmap", emode_ltvzero: true, zero_lt_counts: true, isolation: true, deficit: true, liquidation: { ...CLOSE_BY_VALUE, needed: "up" } },
  "3.7": { source: "aave-dao/aave-v3-origin@v3.7.0", ...DIRECTIONAL, emode: "bitmap", emode_ltvzero: true, emode_isolated: true, zero_lt_counts: true, deficit: true, liquidation: { close: "value_floor", needed: "up", split: "against_liquidator", no_collateral_left: "scaled" } },
}).map(([k, v]) => [k, Object.freeze({ version: k, stable_debt: false, isolation: false, virtual_flag: false, deficit: false, emode_ltvzero: false, emode_isolated: false, zero_lt_counts: false, ...v, liquidation: Object.freeze({ ...v.liquidation }) })])));

/** The rules of the version the manifest names, or null. */
export const versionRules = (m) => {
  const v = m.implementation?.contract_version;
  return typeof v === "string" && Object.hasOwn(CONTRACT_VERSIONS, v) ? CONTRACT_VERSIONS[v] : null;
};

// ---- directed division ----
export const divUp = (n, d) => (n + d - 1n) / d;
const rayDivDown = (a, i) => (a * RAY) / i, rayDivUp = (a, i) => divUp(a * RAY, i);

/** Scaled amounts, balances and base values. From 3.5 every step favours the protocol. */
export const SCALING = Object.freeze({
  half_up: Object.freeze({ supply: rayDiv, withdraw: rayDiv, transfer: rayDiv, borrow: rayDiv, repay: rayDiv, supplied: rayMul, owed: rayMul, debt_base: (v, u) => v / u }),
  directional: Object.freeze({ supply: rayDivDown, withdraw: rayDivUp, transfer: rayDivUp, borrow: rayDivUp, repay: rayDivDown, supplied: (s, i) => (s * i) / RAY, owed: (s, i) => divUp(s * i, RAY), debt_base: divUp }),
});

/** Health factor in WAD from the base totals; null without debt. */
export function healthFactor(V, { collateral, weighted, debt }) {
  if (debt === 0n) return null;
  if (V.hf === "sum") return wadDiv(weighted, debt) / 10_000n;
  return wadDiv(percentMul(collateral, collateral === 0n ? 0n : weighted / collateral), debt);
}

// ---- eMode ----
const isBps = (v) => Number.isInteger(v) && v >= 0 && v <= 10_000;
const bitmap = (v) => { if (typeof v !== "string" || !/^(0x[0-9a-fA-F]+|\d+)$/.test(v)) return null; const n = BigInt(v); return n < 1n << 128n ? n : null; };
const hasBit = (map, id) => ((BigInt(map) >> BigInt(id)) & 1n) === 1n;
const before = (g, at) => g.block < at.block || (g.block === at.block && (at.log_index == null || (g.log_index ?? 0) < at.log_index));

/** Reserve ids must be known and distinct before a bitmap can be read. */
export function reserveIdsValid(m) {
  const ids = Object.values(m.reserves).map((r) => r.reserve_id);
  return ids.every((i) => Number.isInteger(i) && i >= 0 && i < 128) && new Set(ids).size === ids.length;
}

const FORM = { price_source: (V) => V.emode === "category", collateral_bitmap: (V) => V.emode === "bitmap", borrowable_bitmap: (V) => V.emode === "bitmap", ltvzero_bitmap: (V) => V.emode_ltvzero, isolated: (V) => V.emode_isolated };

/**
 * One category as in force at `at` ({ block, log_index? }): the manifest's entry
 * with every executed change merged in. { problem } when it cannot be used.
 */
export function categoryAt(m, V, id, at) {
  const base = Object.hasOwn(m.emode_categories ?? {}, String(id)) ? m.emode_categories[String(id)] : null;
  const changes = (m.governance ?? []).filter((g) => g.type === "execution" && g.emode_category === id && before(g, at)).sort((a, b) => a.block - b.block || (a.log_index ?? 0) - (b.log_index ?? 0));
  if (!base && !changes.length) return { problem: "emode_category_unknown" };
  const c = Object.assign({}, base, ...changes.map((g) => g.set));
  // A field of another version's form means the manifest mixes two versions.
  for (const [k, has] of Object.entries(FORM)) if (!has(V) && c[k] !== undefined) return { problem: "emode_form_not_in_version" };
  const maps = V.emode === "bitmap" ? ["collateral_bitmap", "borrowable_bitmap", ...(V.emode_ltvzero ? ["ltvzero_bitmap"] : [])] : [];
  const ok = isBps(c.ltv_bps) && isBps(c.lt_bps) && c.lt_bps > 0 && c.ltv_bps <= c.lt_bps
    && Number.isInteger(c.liquidation_bonus_bps) && c.liquidation_bonus_bps > 10_000 && c.liquidation_bonus_bps <= 65_535
    && maps.every((k) => bitmap(c[k]) !== null)
    && (V.emode !== "category" || c.price_source === null || (typeof c.price_source === "string" && c.price_source !== ""))
    && (!V.emode_isolated || typeof c.isolated === "boolean");
  return ok ? { category: { id, ...c }, source: changes.at(-1)?.id ?? base.observation ?? null } : { problem: "emode_category_invalid" };
}

const member = (m, V, c, r, map) => (c === null ? false : V.emode === "category" ? m.reserves[r].emode_category === c.id : hasBit(c[map], m.reserves[r].reserve_id));
export const borrowableIn = (m, V, c, r) => member(m, V, c, r, "borrowable_bitmap");

/** The last executed value of one reserve parameter. An executed change that leaves it out makes it unknown. */
function reserveParam(m, r, key) {
  const done = (m.governance ?? []).filter((g) => g.type === "execution" && g.reserve === r && g.block <= m.cutoff.block).sort((a, b) => a.block - b.block || (a.log_index ?? 0) - (b.log_index ?? 0));
  const v = done.length ? done.at(-1)[key] : m.reserves[r][key];
  return Number.isInteger(v) ? v : null;
}

/**
 * What the pool uses for reserve r as collateral or debt of an account whose
 * category is c (null outside eMode). own_lt is the reserve's own threshold.
 */
export function reserveTerms(m, V, c, r, own_lt) {
  const inside = member(m, V, c, r, "collateral_bitmap");
  const own_ltv = reserveParam(m, r, "ltv_bps");
  let ltv;
  if (V.emode_ltvzero) ltv = inside ? (hasBit(c.ltvzero_bitmap, m.reserves[r].reserve_id) ? 0 : c.ltv_bps) : V.emode_isolated && c?.isolated ? 0 : own_ltv;
  // Before 3.6 a reserve whose own LTV is 0 lends nothing, in eMode too.
  else ltv = own_ltv === null || own_ltv === 0 ? own_ltv : inside ? c.ltv_bps : own_ltv;
  return {
    inside, ltv_bps: ltv,
    lt_bps: inside ? c.lt_bps : own_lt,
    counts: V.zero_lt_counts || own_lt > 0,
    bonus_bps: inside ? c.liquidation_bonus_bps : reserveParam(m, r, "liquidation_bonus_bps"),
    price_key: inside && V.emode === "category" && c.price_source !== null ? c.price_source : r,
  };
}

// ---- isolation mode ----
/** The debt ceiling counts whole hundredths of the borrowed asset (2 decimals, truncated); null when it has fewer decimals. */
export const isolationUnits = (amount, decimals) => (decimals < 2 ? null : amount / 10n ** BigInt(decimals - 2));

// ---- stable debt (3.0 only) ----
const YEAR = 31_536_000n, RAY_PER_WAD = 10n ** 9n;
/** MathUtils.calculateCompoundedInterest: three terms of the binomial, truncated as the contract does. */
export function compounded(rate, seconds) {
  if (seconds === 0n) return RAY;
  const two = rayMul(rate, rate) / (YEAR * YEAR), three = rayMul(two, rate) / YEAR, less2 = seconds > 2n ? seconds - 2n : 0n;
  return RAY + (rate * seconds) / YEAR + (seconds * (seconds - 1n) * two) / 2n + (seconds * (seconds - 1n) * less2 * three) / 6n;
}
/** s = { principal, rate, t }: one account's stable debt. */
export const stableBalance = (s, now) => (s && s.principal > 0n ? rayMul(s.principal, compounded(s.rate, now - s.t)) : 0n);
export function stableMint(s, amount, rate, now) {
  const owed = stableBalance(s, now), old = s?.rate ?? 0n;
  const next = rayDiv(rayMul(old, owed * RAY_PER_WAD) + rayMul(amount * RAY_PER_WAD, rate), (owed + amount) * RAY_PER_WAD);
  return { principal: owed + amount, rate: next, t: now };
}
/** null when more is burned than is owed. */
export function stableBurn(s, amount, now) {
  const owed = stableBalance(s, now);
  if (amount > owed) return null;
  return amount === owed ? { principal: 0n, rate: 0n, t: 0n } : { principal: owed - amount, rate: s.rate, t: now };
}
export const uint = (v) => (typeof v === "string" && /^\d+$/.test(v) ? big(v) : null);
