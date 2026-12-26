// Aave V3-style event replay from a pinned manifest (C6 #790, pilot #712).
//
// A lending assessment needs a balance sheet that can be rebuilt from stored
// inputs and the rules that were actually in force at its cutoff. This module
// takes an immutable manifest (chain, pool, addresses provider, implementation
// code hash, ABI digest, valid block range, reserve metadata, decimals,
// indices, asset mode, thresholds, oracle rounds, a starting state and the
// event log) and replays it with the protocol's integer arithmetic:
//
//   supply / withdraw / aToken transfer   scaled ± rayDiv(amount, liquidityIndex)
//   borrow / repay                        scaled ± rayDiv(amount, variableBorrowIndex)
//   accrual                               index_update events; balance = rayMul(scaled, index)
//   collateral mode                       per account and reserve flag
//   liquidation                           debt_to_cover repaid; collateral_seized moves to the
//                                         liquidator, or leaves the pool when receive_a_token is false
//
// It never calls a source. Replay takes only the manifest, so a second run
// from the stored manifest gives the same run digest.
//
// Each pinned direct read is compared to the reconstructed balance at the
// event it follows. A residual of zero is exact. A non-zero residual within
// one scaled unit per scaled operation since the last read is explained by
// contract rounding (rayDiv rounds every scaled amount to one scaled unit,
// worth ceil(index / RAY) units). Anything larger is unreconciled and fails.
//
// Failure classes each emit a reason code and suppress the aggregates they
// touch, never the whole report unless the failure is global.
//
// Governance: a proposal changes nothing. Only an executed parameter change
// moves a threshold, from its execution block onwards.
import { RAY, rayMul, rayDiv, wadDiv, percentMul, abs, big, digest, freeze } from "./fixed.js";

export const MANIFEST_SCHEMA = "aave-replay-manifest/1";
export const SUPPORTED_ASSET_MODES = Object.freeze(["standard"]);
export const REASONS = Object.freeze([
  "mixed_block_hash", "unknown_upgrade", "missing_reserve_price", "pruned_starting_state",
  "unsupported_asset_mode", "incomplete_predecessor_range", "unreconciled_residual",
  "duplicate_event", "unanchored_read", "index_decreased", "liquidation_mode_unstated", "ambiguous_rule_order",
  "stale_index", "stale_price", "unpinned_input", "rule_value_missing",
]);
const GLOBAL = new Set(["pruned_starting_state", "incomplete_predecessor_range", "unknown_upgrade", "unpinned_input"]);
// A start or cutoff on another branch makes every number a number of that branch.
const isGlobal = (r) => GLOBAL.has(r.code) || (r.code === "mixed_block_hash" && ["start_state", "cutoff"].includes(r.at.scope));
const EVENT_TYPES = new Set(["index_update", "supply", "withdraw", "transfer", "borrow", "repay", "collateral", "liquidation", "upgrade"]);

const isBps = (v) => Number.isInteger(v) && v >= 0 && v <= 10_000;

// An eMode category carries its own thresholds and price source, which this replay does not model.
const supported = (meta) => SUPPORTED_ASSET_MODES.includes(meta.asset_mode) && Number(meta.emode_category ?? 0) === 0;

/** Seal a manifest: frozen copy plus its digest. The digest names the exact inputs. */
export function sealManifest(input) {
  if (input?.schema !== MANIFEST_SCHEMA) throw new TypeError("manifest schema");
  const m = freeze(structuredClone(input));
  return { manifest: m, manifest_digest: digest(m) };
}

/** Executed threshold changes only; a proposal alone leaves the prior rule in force. */
export function effectiveIntervals(manifest, reserve) {
  const base = manifest.reserves[reserve];
  const execs = (manifest.governance ?? []).filter((g) => g.type === "execution" && g.reserve === reserve).sort((a, b) => a.block - b.block || (a.log_index ?? 0) - (b.log_index ?? 0));
  const out = [];
  let from = manifest.start_state.block, lt = base.lt_bps, source = base.metadata_observation;
  for (const e of execs) {
    out.push({ from_block: from, to_block: e.block - 1, lt_bps: lt, source });
    from = e.block; lt = e.lt_bps; source = e.id;
  }
  out.push({ from_block: from, to_block: null, lt_bps: lt, source });
  return out;
}
export function ltAt(manifest, reserve, block) {
  const iv = effectiveIntervals(manifest, reserve).find((i) => block >= i.from_block && (i.to_block == null || block <= i.to_block));
  return iv ? iv.lt_bps : null;
}

function coverageProblem(m) {
  const want = m.start_state.block + 1, end = m.cutoff.block;
  const ranges = [...(m.ranges ?? [])].sort((a, b) => a[0] - b[0]);
  let next = want;
  for (const [a, b] of ranges) { if (a > next) return { from: next, to: a - 1 }; next = Math.max(next, b + 1); }
  return next > end ? null : { from: next, to: end };
}

/**
 * Replay the sealed manifest. Returns balances, the reconciliation table,
 * aggregates (some withheld with reasons), effective rules and a run digest.
 */
export function replay(sealed) {
  const { manifest: m, manifest_digest } = sealed;
  const reasons = [];
  const flag = (code, at = {}) => { if (!reasons.some((r) => r.code === code && JSON.stringify(r.at) === JSON.stringify(at))) reasons.push({ code, at }); };
  const hashOf = (b) => m.headers?.[String(b)];
  // A block nobody recorded a hash for is not a match, on either side.
  const onChain = (b, hash) => typeof hash === "string" && hash !== "" && hashOf(b) === hash;

  // ---- pre-replay checks ----
  if (!m.start_state.available) flag("pruned_starting_state", { block: m.start_state.block });
  const gap = coverageProblem(m);
  if (gap) flag("incomplete_predecessor_range", gap);
  if (!onChain(m.start_state.block, m.start_state.hash)) flag("mixed_block_hash", { block: m.start_state.block, scope: "start_state" });
  if (!onChain(m.cutoff.block, m.cutoff.hash)) flag("mixed_block_hash", { block: m.cutoff.block, scope: "cutoff" });
  const impl = m.implementation;
  if (!(m.cutoff.block >= impl.valid_from_block && m.cutoff.block <= impl.valid_to_block)) flag("unknown_upgrade", { scope: "cutoff_outside_valid_range" });
  // The pinned code must also be the code that ran at the first replayed block.
  else if (!(impl.valid_from_block <= m.start_state.block + 1)) flag("unknown_upgrade", { scope: "range_starts_before_implementation" });
  for (const [name, v] of [["pool", m.pool], ["addresses_provider", m.addresses_provider], ["implementation.code_hash", impl.code_hash], ["abi.digest", m.abi?.digest]]) {
    if (typeof v !== "string" || !v) flag("unpinned_input", { input: name });
  }
  for (const [r, meta] of Object.entries(m.reserves)) {
    if (!supported(meta)) flag("unsupported_asset_mode", { reserve: r, mode: SUPPORTED_ASSET_MODES.includes(meta.asset_mode) ? `emode:${meta.emode_category}` : meta.asset_mode });
  }

  // ---- state ----
  const idx = {}, idxBlock = {};
  for (const [r, v] of Object.entries(m.start_state.indices)) { idx[r] = { li: big(v.liquidity_index), vbi: big(v.variable_borrow_index) }; idxBlock[r] = m.start_state.block; }
  const acct = {};   // acct[a][r] = { s: scaledSupply, d: scaledDebt, c: collateralEnabled, ops_s, ops_d }
  const pos = (a, r) => ((acct[a] ??= {})[r] ??= { s: 0n, d: 0n, c: false, ops_s: 0, ops_d: 0 });
  for (const [a, rs] of Object.entries(m.start_state.accounts ?? {})) {
    for (const [r, v] of Object.entries(rs)) Object.assign(pos(a, r), { s: big(v.scaled_supply ?? 0), d: big(v.scaled_debt ?? 0), c: !!v.collateral });
  }
  const badReserve = new Set();
  const reconciliation = [];
  const readsAfter = new Map();
  for (const rd of m.reads ?? []) { const l = readsAfter.get(rd.after_event) ?? []; l.push(rd); readsAfter.set(rd.after_event, l); }

  const checkReads = (eventId) => {
    for (const rd of readsAfter.get(eventId) ?? []) {
      if (!onChain(rd.block, rd.hash)) { flag("mixed_block_hash", { block: rd.block, scope: "read", read: rd.id }); badReserve.add(rd.reserve); continue; }
      const p = pos(rd.account, rd.reserve), ix = idx[rd.reserve];
      for (const [side, key, scaled, index, opsKey] of [["supply", "supply", p.s, ix.li, "ops_s"], ["debt", "debt", p.d, ix.vbi, "ops_d"]]) {
        if (rd[key] == null) continue;
        const direct = big(rd[key]), reconstructed = rayMul(scaled, index);
        const residual = direct - reconstructed;
        const unit = (index + RAY - 1n) / RAY;
        const bound = BigInt(p[opsKey]) * unit;
        const status = residual === 0n ? "exact" : abs(residual) <= bound ? "explained_rounding" : "unreconciled";
        reconciliation.push({
          read: rd.id, event: eventId, block: rd.block, account: rd.account, reserve: rd.reserve, side,
          direct: direct.toString(), reconstructed: reconstructed.toString(), residual: residual.toString(),
          rounding_bound: bound.toString(), status,
          explanation: status === "explained_rounding" ? `${p[opsKey]} scaled operation(s), each rounded half up to one scaled unit worth ${unit} unit(s)` : undefined,
        });
        if (status === "unreconciled") { flag("unreconciled_residual", { read: rd.id, reserve: rd.reserve, side }); badReserve.add(rd.reserve); }
        else p[opsKey] = 0;
      }
    }
  };

  const events = [...(m.events ?? [])].sort((a, b) => a.block - b.block || a.log_index - b.log_index);
  // A read tied to no event would never be compared, so it would pass unseen.
  const anchors = new Set(["start", ...events.map((e) => e.id)]);
  for (const rd of m.reads ?? []) {
    if (!anchors.has(rd.after_event) || rd.block > m.cutoff.block) { flag("unanchored_read", { read: rd.id, reserve: rd.reserve }); badReserve.add(rd.reserve); }
  }

  checkReads("start");
  const seen = new Set();
  for (const e of events) {
    // One log is one (block, log_index). A second copy is not applied, and
    // the reserves it names are withheld: the log set is not trustworthy.
    const at = `log:${e.block}:${e.log_index}`, id = `id:${e.id}`;
    if (seen.has(at) || seen.has(id)) {
      for (const r of new Set([e.reserve, e.collateral_reserve, e.debt_reserve])) if (r) { flag("duplicate_event", { event: e.id, reserve: r }); badReserve.add(r); }
      continue;
    }
    seen.add(at); seen.add(id);
    if (!EVENT_TYPES.has(e.type)) throw new TypeError(`event type ${e.type}`);
    if (!onChain(e.block, e.hash)) { flag("mixed_block_hash", { block: e.block, scope: "event", event: e.id }); for (const r of [e.reserve, e.collateral_reserve, e.debt_reserve]) if (r) badReserve.add(r); }
    if (e.block <= m.start_state.block || e.block > m.cutoff.block) throw new RangeError(`event ${e.id} outside the replay range`);
    const ix = idx[e.reserve];
    switch (e.type) {
      case "upgrade":
        if (e.code_hash !== impl.code_hash) flag("unknown_upgrade", { block: e.block, code_hash: e.code_hash });
        break;
      case "index_update": {
        const next = { li: big(e.liquidity_index), vbi: big(e.variable_borrow_index) };
        // Both indices only grow; a fall means a wrong or misordered log.
        if (ix && (next.li < ix.li || next.vbi < ix.vbi)) { flag("index_decreased", { event: e.id, reserve: e.reserve }); badReserve.add(e.reserve); }
        idx[e.reserve] = next; idxBlock[e.reserve] = e.block;
        break;
      }
      case "supply": { const p = pos(e.account, e.reserve); p.s += rayDiv(big(e.amount), ix.li); p.ops_s += 1; break; }
      case "withdraw": { const p = pos(e.account, e.reserve); p.s -= rayDiv(big(e.amount), ix.li); p.ops_s += 1; break; }
      case "transfer": {
        const sc = rayDiv(big(e.amount), ix.li);
        const f = pos(e.from, e.reserve), t = pos(e.to, e.reserve);
        f.s -= sc; t.s += sc; f.ops_s += 1; t.ops_s += 1; break;
      }
      case "borrow": { const p = pos(e.account, e.reserve); p.d += rayDiv(big(e.amount), ix.vbi); p.ops_d += 1; break; }
      case "repay": { const p = pos(e.account, e.reserve); p.d -= rayDiv(big(e.amount), ix.vbi); p.ops_d += 1; break; }
      case "collateral": pos(e.account, e.reserve).c = !!e.enabled; break;
      case "liquidation": {
        const d = pos(e.borrower, e.debt_reserve), c = pos(e.borrower, e.collateral_reserve);
        d.d -= rayDiv(big(e.debt_to_cover), idx[e.debt_reserve].vbi); d.ops_d += 1;
        const sc = rayDiv(big(e.collateral_seized), idx[e.collateral_reserve].li);
        c.s -= sc; c.ops_s += 1;
        // The event says whether the liquidator took aTokens or the asset itself.
        if (typeof e.receive_a_token !== "boolean") { flag("liquidation_mode_unstated", { event: e.id, reserve: e.collateral_reserve }); badReserve.add(e.collateral_reserve); }
        else if (e.receive_a_token) { const l = pos(e.liquidator, e.collateral_reserve); l.s += sc; l.ops_s += 1; }
        break;
      }
    }
    for (const p of Object.values(acct)) for (const v of Object.values(p)) if (v.s < 0n || v.d < 0n) throw new RangeError(`negative scaled balance after ${e.id}`);
    checkReads(e.id);
  }
  for (const g of m.governance ?? []) if (!onChain(g.block, g.hash)) { flag("mixed_block_hash", { block: g.block, scope: "governance", id: g.id }); badReserve.add(g.reserve); }

  // The threshold in force before any governance change is a rule value too.
  for (const [r, meta] of Object.entries(m.reserves)) if (!isBps(meta?.lt_bps)) { flag("rule_value_missing", { reserve: r, id: "reserve" }); badReserve.add(r); }

  const execAt = new Set();
  for (const g of (m.governance ?? []).filter((x) => x.type === "execution")) {
    if (!isBps(g.lt_bps)) { flag("rule_value_missing", { reserve: g.reserve, id: g.id }); badReserve.add(g.reserve); }
    const k = `${g.reserve}|${g.block}|${g.log_index ?? 0}`;
    if (execAt.has(k)) { flag("ambiguous_rule_order", { reserve: g.reserve, block: g.block }); badReserve.add(g.reserve); }
    execAt.add(k);
  }

  // ---- how old the last index and price are ----
  // Interest accrued since the last index is not in the balances, so a debt is
  // understated by it. The lag is always reported; it is refused only against
  // a limit the manifest states, because no limit is assumed here.
  const freshness = { limits: { index_lag_blocks: m.limits?.index_lag_blocks ?? null, oracle_lag_blocks: m.limits?.oracle_lag_blocks ?? null }, reserves: {} };
  for (const r of Object.keys(m.reserves)) {
    const o = m.oracle_rounds?.[r];
    const lag = { index_lag_blocks: idxBlock[r] == null ? null : m.cutoff.block - idxBlock[r], oracle_lag_blocks: o?.block == null ? null : m.cutoff.block - o.block };
    freshness.reserves[r] = lag;
    for (const [k, code] of [["index_lag_blocks", "stale_index"], ["oracle_lag_blocks", "stale_price"]]) {
      if (freshness.limits[k] != null && !(lag[k] <= freshness.limits[k])) { flag(code, { reserve: r, lag_blocks: lag[k] }); badReserve.add(r); }
    }
  }

  // ---- prices at the cutoff ----
  const priced = {};
  for (const r of Object.keys(m.reserves)) {
    const o = m.oracle_rounds?.[r];
    // A round without a block cannot be shown to be known at the cutoff.
    if (!o || o.price == null || !Number.isSafeInteger(o.block) || o.block > m.cutoff.block) { priced[r] = null; continue; }
    // Zero or below is a failed feed, not a worthless asset: as a price it
    // would erase the debt of that reserve and report no health factor at all.
    const price = big(o.price);
    priced[r] = price > 0n ? price : null;
  }

  // ---- balances, aggregates ----
  const global = reasons.some(isGlobal);
  const balances = {};
  const reserveTotals = {};
  for (const [a, rs] of Object.entries(acct)) {
    for (const [r, p] of Object.entries(rs)) {
      const supply = rayMul(p.s, idx[r].li), debt = rayMul(p.d, idx[r].vbi);
      ((balances[a] ??= {})[r] = { supply: supply.toString(), debt: debt.toString(), collateral: p.c, scaled_supply: p.s.toString(), scaled_debt: p.d.toString() });
      const t = (reserveTotals[r] ??= { supply: 0n, debt: 0n });
      t.supply += supply; t.debt += debt;
    }
  }
  const reserveWithheld = (r) => {
    const why = [];
    if (global) why.push(...reasons.filter(isGlobal).map((x) => x.code));
    if (badReserve.has(r)) why.push(...new Set(reasons.filter((x) => x.at.reserve === r || (x.code === "mixed_block_hash" && badReserve.has(r))).map((x) => x.code)));
    if (!supported(m.reserves[r])) why.push("unsupported_asset_mode");
    return [...new Set(why)];
  };
  const aggregates = { reserves: {}, accounts: {} };
  for (const [r, t] of Object.entries(reserveTotals)) {
    const why = reserveWithheld(r);
    if (priced[r] == null && (t.supply > 0n || t.debt > 0n)) { why.push("missing_reserve_price"); flag("missing_reserve_price", { reserve: r }); }
    aggregates.reserves[r] = why.length ? { withheld: true, reasons: [...new Set(why)] } : { total_supply: t.supply.toString(), total_debt: t.debt.toString() };
  }
  for (const [a, rs] of Object.entries(balances)) {
    const why = [];
    let coll = 0n, weighted = 0n, debt = 0n;
    for (const [r, b] of Object.entries(rs)) {
      if (b.supply === "0" && b.debt === "0") continue;
      const agg = aggregates.reserves[r];
      if (agg.withheld) { why.push(...agg.reasons.map((x) => `${x}:${r}`)); continue; }
      const unit = 10n ** BigInt(m.reserves[r].decimals);
      if (b.collateral && b.supply !== "0") {
        // Aave V3 leaves collateral with a zero threshold out of the total;
        // counting it would understate the LTV.
        const lt = BigInt(ltAt(m, r, m.cutoff.block));
        const v = (big(b.supply) * priced[r]) / unit;
        if (lt > 0n) { coll += v; weighted += v * lt; }
      }
      debt += (big(b.debt) * priced[r]) / unit;
    }
    if (why.length) { aggregates.accounts[a] = { withheld: true, reasons: why.sort() }; continue; }
    const avgLt = coll === 0n ? 0n : weighted / coll;
    aggregates.accounts[a] = {
      collateral_base: coll.toString(), debt_base: debt.toString(), avg_lt_bps: Number(avgLt),
      health_factor_wad: debt === 0n ? null : wadDiv(percentMul(coll, avgLt), debt).toString(),
    };
  }

  const rules = Object.fromEntries(Object.keys(m.reserves).map((r) => [r, effectiveIntervals(m, r)]));
  // How much of the result was compared with a direct read. A replay with no
  // reads can be complete and still have nothing behind its balances.
  const compared = new Set(reconciliation.filter((x) => x.status !== "unreconciled").map((x) => `${x.account}|${x.reserve}|${x.side}`));
  const held = Object.entries(balances).flatMap(([a, rs]) => Object.entries(rs).flatMap(([r, b]) => ["supply", "debt"].filter((s) => b[s] !== "0").map((s) => `${a}|${r}|${s}`)));
  const reconciliation_coverage = { balances: held.length, compared: held.filter((k) => compared.has(k)).length, uncompared: held.filter((k) => !compared.has(k)).sort() };
  const body = {
    manifest_digest, chain_id: m.chain_id, market: m.market, cutoff: m.cutoff, implementation: impl.id,
    status: global ? "withheld" : reasons.length ? "partial" : "complete",
    reasons, balances, reconciliation, reconciliation_coverage, aggregates, rules, freshness,
  };
  return { ...body, run_digest: digest(body) };
}

/**
 * Every component of one account's position at the cutoff, each tied to the
 * source observation it rests on (a pinned read, an oracle round or the
 * reserve metadata), with the reconstructed value beside the observed one.
 */
export function positionComponents(sealed, run, account) {
  const m = sealed.manifest;
  const lastRead = (r, side) => [...(m.reads ?? [])].filter((x) => x.account === account && x.reserve === r && x[side] != null).sort((a, b) => a.block - b.block).at(-1);
  const out = [];
  for (const [r, b] of Object.entries(run.balances[account] ?? {})) {
    for (const side of ["supply", "debt"]) {
      if (b[side] === "0") continue;
      const rd = lastRead(r, side);
      const rec = run.reconciliation.find((x) => x.read === rd?.id && x.side === side);
      out.push({ component: `${side}:${r}`, value: b[side], observation: rd?.id ?? null, observed: rd ? String(rd[side]) : null, observed_block: rd?.block ?? null, status: rec?.status ?? "no_observation" });
    }
    if (b.supply !== "0") out.push({ component: `collateral_flag:${r}`, value: b.collateral, observation: lastFlagEvent(m, account, r), status: "event" });
    const o = m.oracle_rounds?.[r];
    out.push({ component: `price:${r}`, value: o?.price ?? null, observation: o?.observation ?? null, round_id: o?.round_id ?? null, status: o ? "pinned_round" : "missing" });
    const iv = effectiveIntervals(m, r).at(-1);
    out.push({ component: `lt_bps:${r}`, value: ltAt(m, r, m.cutoff.block), observation: iv.source, effective_from: iv.from_block, status: "effective_rule" });
  }
  return out;
}
/** An integer count of smallest units as an exact decimal string. */
function unitsToDecimal(v, decimals) {
  const s = String(v).padStart(decimals + 1, "0");
  const i = s.slice(0, s.length - decimals), f = decimals ? s.slice(-decimals).replace(/0+$/, "") : "";
  return f ? `${i}.${f}` : i;
}

/**
 * One account at the cutoff as the legs position-math.js takes (C7 #791), so
 * the exact LTV and health factor rest on the reconstructed balances and the
 * rules in force. A withheld account gives its reasons and no legs.
 */
export function positionLegs(sealed, run, account) {
  const agg = run.aggregates.accounts[account];
  if (!agg) return { withheld: true, reasons: ["unknown_account"] };
  if (agg.withheld) return { withheld: true, reasons: agg.reasons };
  if (run.manifest_digest !== sealed.manifest_digest) return { withheld: true, reasons: ["manifest_mismatch"] };
  const m = sealed.manifest, legs = [];
  for (const [r, b] of Object.entries(run.balances[account])) {
    const d = m.reserves[r].decimals;
    const price = () => ({ price: unitsToDecimal(m.oracle_rounds[r].price, 8), price_status: "observed" });
    if (b.supply !== "0") {
      const lt_bps = ltAt(m, r, m.cutoff.block);
      legs.push({ id: `supply:${r}`, side: "collateral", amount: unitsToDecimal(b.supply, d), ...price(), lt_bps, collateral_enabled: b.collateral && lt_bps > 0 });
    }
    if (b.debt !== "0") legs.push({ id: `debt:${r}`, side: "debt", amount: unitsToDecimal(b.debt, d), ...price() });
  }
  return { withheld: false, as_of: { chain_id: m.chain_id, block: m.cutoff.block, hash: m.cutoff.hash }, manifest_digest: sealed.manifest_digest, legs };
}
function lastFlagEvent(m, account, r) {
  const e = (m.events ?? []).filter((x) => x.type === "collateral" && x.account === account && x.reserve === r).at(-1);
  return e ? e.id : "start_state";
}
