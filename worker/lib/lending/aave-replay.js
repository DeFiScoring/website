// Aave V3-style event replay from a pinned manifest (C6 #790, pilot #712).
//
// A lending assessment needs a balance sheet that can be rebuilt from stored
// inputs and the rules that were actually in force at its cutoff. This module
// takes an immutable manifest (chain, pool, addresses provider, implementation
// code hash, ABI digest, valid block range, reserve metadata, decimals,
// indices, asset mode, thresholds, oracle rounds, a starting state and the
// event log) and replays it with the integer arithmetic of the contract
// version it names (aave-versions.js; no version, no numbers):
//
//   supply / withdraw / aToken transfer   scaled ± amount / liquidityIndex
//   borrow / repay                        scaled ± amount / variableBorrowIndex
//   accrual                               index_update events; balance = scaled × index
//                                         (half up to 3.4, directed from 3.5)
//   stable debt                           3.0 only: principal, rate and block times
//   eMode, isolation mode                 the account's category, its one isolated collateral
//   deficit                               from 3.3: debt written off when no collateral is left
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
import { RAY, abs, big, digest, freeze } from "./fixed.js";
import { CONTRACT_VERSIONS, SCALING, borrowableIn, categoryAt, healthFactor, isolationUnits, reserveIdsValid, reserveTerms, stableBalance, stableBurn, stableMint, uint, versionRules } from "./aave-versions.js";

export const MANIFEST_SCHEMA = "aave-replay-manifest/1";
export const SUPPORTED_ASSET_MODES = Object.freeze(["standard", "isolation"]);
export const REASONS = Object.freeze([
  "mixed_block_hash", "unknown_upgrade", "missing_reserve_price", "pruned_starting_state",
  "unsupported_asset_mode", "incomplete_predecessor_range", "unreconciled_residual",
  "duplicate_event", "unanchored_read", "index_decreased", "liquidation_mode_unstated", "ambiguous_rule_order",
  "stale_index", "stale_price", "unpinned_input", "rule_value_missing",
  "contract_version_unstated", "unsupported_contract_version", "rounding_version_mismatch", "unsupported_rule_change",
  "virtual_accounting_unstated", "unsupported_virtual_accounting",
  "emode_unstated", "emode_category_unknown", "emode_category_invalid", "emode_form_not_in_version", "reserve_id_invalid", "missing_emode_price", "stale_emode_price", "emode_borrow_not_allowed",
  "isolation_not_in_version", "isolated_collateral_not_alone", "isolation_terms_missing", "isolation_borrow_not_allowed", "isolation_ceiling_exceeded", "isolation_debt_unstated", "isolation_debt_mismatch",
  "stable_debt_not_in_version", "stable_debt_invalid", "block_time_missing", "stable_repay_exceeds_debt",
  "deficit_not_in_version", "deficit_mismatch",
]);
const GLOBAL = new Set(["pruned_starting_state", "incomplete_predecessor_range", "unknown_upgrade", "unpinned_input", "contract_version_unstated", "unsupported_contract_version", "rounding_version_mismatch"]);
// A start or cutoff on another branch makes every number a number of that branch.
const isGlobal = (r) => GLOBAL.has(r.code) || (r.code === "mixed_block_hash" && ["start_state", "cutoff"].includes(r.at.scope));
const EVENT_TYPES = new Set(["index_update", "supply", "withdraw", "transfer", "borrow", "repay", "collateral", "liquidation", "upgrade",
  "emode_set", "isolation_debt", "stable_borrow", "stable_repay", "stable_rebalance", "rate_swap", "deficit"]);

const isBps = (v) => Number.isInteger(v) && v >= 0 && v <= 10_000;

const CATEGORY_FIELDS = ["ltv_bps", "lt_bps", "liquidation_bonus_bps", "price_source", "collateral_bitmap", "borrowable_bitmap", "ltvzero_bitmap", "isolated"];
const isCeiling = (v) => typeof v === "string" && /^[1-9]\d*$/.test(v);

/** Why a reserve's own mode cannot be computed under these rules, or null. */
function modeProblem(m, V, meta) {
  const unsupported = (mode) => ({ code: "unsupported_asset_mode", mode });
  if (!SUPPORTED_ASSET_MODES.includes(meta.asset_mode)) return unsupported(meta.asset_mode);
  if (meta.asset_mode === "isolation" && !V.isolation) return { code: "isolation_not_in_version", mode: meta.asset_mode };
  // "isolation" states its ceiling; "standard" states none.
  const noCeiling = meta.debt_ceiling === undefined || meta.debt_ceiling === "0";
  if (meta.asset_mode === "isolation" ? !isCeiling(meta.debt_ceiling) : !noCeiling) return unsupported(meta.asset_mode === "isolation" ? "isolation" : "standard_with_debt_ceiling");
  if (V.emode === "category" && meta.emode_category === undefined) return { code: "emode_unstated", mode: "emode_category" };
  if (meta.emode_category !== undefined && !Number.isInteger(meta.emode_category)) return unsupported(`emode:${meta.emode_category}`);
  const cat = meta.emode_category ?? 0;
  if (cat !== 0 && V.emode !== "category") return { code: "emode_form_not_in_version", mode: `emode:${cat}` };
  if (cat !== 0 && !Object.hasOwn(m.emode_categories ?? {}, String(cat))) return unsupported(`emode:${cat}`);
  if (meta.virtual_accounting === false) return { code: "unsupported_virtual_accounting", mode: "virtual_accounting_off" };
  if (V.virtual_flag && meta.virtual_accounting !== true) return { code: "virtual_accounting_unstated", mode: "virtual_accounting" };
  return null;
}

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

/** Nothing is computed for a version whose arithmetic is not known. */
function refusedVersion(m, manifest_digest, reasons) {
  const why = [...new Set(reasons.map((r) => r.code))], hold = (names) => Object.fromEntries(names.map((n) => [n, { withheld: true, reasons: why }]));
  const body = {
    manifest_digest, chain_id: m.chain_id, market: m.market, cutoff: m.cutoff, implementation: m.implementation?.id, contract_version: null, status: "withheld",
    reasons, balances: {}, reconciliation: [], reconciliation_coverage: { balances: 0, compared: 0, uncompared: [] },
    aggregates: { reserves: hold(Object.keys(m.reserves)), accounts: hold(Object.keys(m.start_state.accounts ?? {})) }, isolation: {}, emode: {}, indices: {}, rules: {}, freshness: { limits: {}, reserves: {} },
  };
  return { ...body, run_digest: digest(body) };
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

  const V = versionRules(m);
  if (!V) {
    const stated = m.implementation?.contract_version;
    flag(stated == null ? "contract_version_unstated" : "unsupported_contract_version", { contract_version: stated ?? null, supported: Object.keys(CONTRACT_VERSIONS) });
    return refusedVersion(m, manifest_digest, reasons);
  }
  const S = SCALING[V.rounding];
  if (m.rounding !== undefined && m.rounding !== V.rounding) flag("rounding_version_mismatch", { stated: m.rounding, version: V.rounding });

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
    const p = modeProblem(m, V, meta);
    if (p) flag(p.code, { reserve: r, mode: p.mode });
  }

  // ---- state ----
  const idx = {}, idxBlock = {};
  for (const [r, v] of Object.entries(m.start_state.indices)) { idx[r] = { li: big(v.liquidity_index), vbi: big(v.variable_borrow_index) }; idxBlock[r] = m.start_state.block; }
  const acct = {};   // acct[a][r] = { s: scaledSupply, d: scaledDebt, st: stable debt or null, c: collateralEnabled, ops_s, ops_d }
  const pos = (a, r) => ((acct[a] ??= {})[r] ??= { s: 0n, d: 0n, st: null, c: false, ops_s: 0, ops_d: 0 });
  for (const [a, rs] of Object.entries(m.start_state.accounts ?? {})) {
    for (const [r, v] of Object.entries(rs)) Object.assign(pos(a, r), { s: big(v.scaled_supply ?? 0), d: big(v.scaled_debt ?? 0), c: !!v.collateral });
  }
  const badReserve = new Set(), badAccount = new Map();
  const flagReserve = (code, reserve, at = {}) => { flag(code, { reserve, ...at }); badReserve.add(reserve); };
  const flagAccount = (code, account, at = {}) => { flag(code, { account, ...at }); badAccount.set(account, (badAccount.get(account) ?? new Set()).add(code)); };

  // ---- the version's own state ----
  const timeAt = (b) => (Number.isSafeInteger(m.block_times?.[String(b)]) && m.block_times[String(b)] >= 0 ? BigInt(m.block_times[String(b)]) : null);
  const ceilingOf = (r) => (V.isolation && m.reserves[r]?.asset_mode === "isolation" && isCeiling(m.reserves[r].debt_ceiling) ? big(m.reserves[r].debt_ceiling) : 0n);
  const mode = {};    // the eMode category the log puts each account in; absent = nobody said
  for (const [a, c] of Object.entries(m.start_state.emode ?? {})) mode[a] = c;
  for (const [a, rs] of Object.entries(m.start_state.accounts ?? {})) for (const [r, v] of Object.entries(rs)) if (v.stable_debt !== undefined) {
    const s = v.stable_debt, principal = uint(s?.principal), rate = uint(s?.rate), t = Number.isSafeInteger(s?.last_update) && s.last_update >= 0 ? BigInt(s.last_update) : null;
    if (!V.stable_debt) flagReserve("stable_debt_not_in_version", r, { account: a });
    else if (principal === null || rate === null || t === null || t > (timeAt(m.start_state.block) ?? -1n)) flagReserve("stable_debt_invalid", r, { account: a });
    else pos(a, r).st = { principal, rate, t };
  }
  /** The account's stable debt at the time of a block; a missing time withholds the reserve. */
  const stableAt = (p, r, block) => {
    if (!p.st || p.st.principal === 0n) return 0n;
    const now = timeAt(block);
    if (now === null || now < p.st.t) { flagReserve("block_time_missing", r, { block }); return 0n; }
    return stableBalance(p.st, now);
  };

  // Isolation mode: exactly one enabled collateral, and it has a debt ceiling.
  const isolatedBy = (a) => { const on = Object.keys(acct[a] ?? {}).filter((r) => acct[a][r].c); return on.length === 1 && ceilingOf(on[0]) > 0n ? on[0] : null; };
  const checkIsolated = (a, event) => { const on = Object.keys(acct[a] ?? {}).filter((r) => acct[a][r].c); if (on.length > 1 && on.some((r) => ceilingOf(r) > 0n)) flagAccount("isolated_collateral_not_alone", a, { event }); };
  const isoDebt = {}, isoSaid = {};   // replayed total per isolated reserve, and the total the pool's own event gave
  for (const r of Object.keys(m.reserves)) if (ceilingOf(r) > 0n) isoDebt[r] = uint(m.start_state.isolation_debt?.[r]);
  const settleIso = (r) => {
    const said = isoSaid[r]; if (!said) return;
    delete isoSaid[r];
    if (isoDebt[r] !== null && isoDebt[r] !== said.total) flag("isolation_debt_mismatch", { isolated: r, event: said.event });
    isoDebt[r] ??= said.total;
  };
  const isoMove = (r, units, sign, e) => {
    if (isoDebt[r] !== null) {
      if (sign > 0) { isoDebt[r] += units; if (isoDebt[r] > ceilingOf(r)) { flagAccount("isolation_ceiling_exceeded", e.account, { event: e.id }); flag("isolation_ceiling_exceeded", { isolated: r, event: e.id }); } }
      else isoDebt[r] = isoDebt[r] > units ? isoDebt[r] - units : 0n;
    }
    settleIso(r);
  };
  /** The checks the pool makes on a borrow. A log that breaks them does not belong to this manifest. */
  const onBorrow = (e) => {
    const c = mode[e.account];
    if (c) {
      const got = categoryAt(m, V, c, e);
      if (got.category && (V.emode === "category" || reserveIdsValid(m)) && !borrowableIn(m, V, got.category, e.reserve)) flagAccount("emode_borrow_not_allowed", e.account, { event: e.id, category: c });
    }
    const iso = isolatedBy(e.account);
    if (!iso) return;
    const meta = m.reserves[e.reserve], units = isolationUnits(big(e.amount), meta.decimals);
    if (typeof meta.borrowable_in_isolation !== "boolean") flagAccount("isolation_terms_missing", e.account, { event: e.id, reserve_borrowed: e.reserve });
    else if (!meta.borrowable_in_isolation || units === null) flagAccount("isolation_borrow_not_allowed", e.account, { event: e.id });
    if (units !== null) isoMove(iso, units, 1, e);
  };
  const onRepay = (e, amount, r, iso) => { if (iso) { const units = isolationUnits(amount, m.reserves[r].decimals); if (units !== null) isoMove(iso, units, -1, e); } };
  const written = {};   // debt written off in a block whose liquidation event is still to come
  const reconciliation = [];
  const readsAfter = new Map();
  for (const rd of m.reads ?? []) { const l = readsAfter.get(rd.after_event) ?? []; l.push(rd); readsAfter.set(rd.after_event, l); }

  const checkReads = (eventId) => {
    for (const rd of readsAfter.get(eventId) ?? []) {
      if (!onChain(rd.block, rd.hash)) { flag("mixed_block_hash", { block: rd.block, scope: "read", read: rd.id }); badReserve.add(rd.reserve); continue; }
      const p = pos(rd.account, rd.reserve), ix = idx[rd.reserve];
      // Stable debt has no index: it must match a read to the unit.
      for (const [side, key, value, index, opsKey] of [["supply", "supply", () => S.supplied(p.s, ix.li), ix.li, "ops_s"], ["debt", "debt", () => S.owed(p.d, ix.vbi), ix.vbi, "ops_d"], ["stable_debt", "stable_debt", () => stableAt(p, rd.reserve, rd.block), 0n, null]]) {
        if (rd[key] == null) continue;
        const direct = big(rd[key]), reconstructed = value();
        const residual = direct - reconstructed;
        const unit = (index + RAY - 1n) / RAY;
        const bound = opsKey ? BigInt(p[opsKey]) * unit : 0n;
        const status = residual === 0n ? "exact" : abs(residual) <= bound ? "explained_rounding" : "unreconciled";
        reconciliation.push({
          read: rd.id, event: eventId, block: rd.block, account: rd.account, reserve: rd.reserve, side,
          direct: direct.toString(), reconstructed: reconstructed.toString(), residual: residual.toString(),
          rounding_bound: bound.toString(), status,
          explanation: status === "explained_rounding" ? `${p[opsKey]} scaled operation(s), each rounded${V.rounding === "half_up" ? " half up" : ""} to one scaled unit worth ${unit} unit(s)` : undefined,
        });
        if (status === "unreconciled") { flag("unreconciled_residual", { read: rd.id, reserve: rd.reserve, side }); badReserve.add(rd.reserve); }
        else if (opsKey) p[opsKey] = 0;
      }
    }
  };

  const events = [...(m.events ?? [])].sort((a, b) => a.block - b.block || a.log_index - b.log_index);
  // A read tied to no event would never be compared, so it would pass unseen.
  const anchors = new Set(["start", ...events.map((e) => e.id)]);
  for (const rd of m.reads ?? []) {
    if (!anchors.has(rd.after_event) || rd.block > m.cutoff.block) { flag("unanchored_read", { read: rd.id, reserve: rd.reserve }); badReserve.add(rd.reserve); }
  }

  for (const a of Object.keys(acct)) checkIsolated(a, "start");
  checkReads("start");
  const seen = new Set();
  for (const e of events) {
    // One log is one (block, log_index). A second copy is not applied, and
    // the reserves it names are withheld: the log set is not trustworthy.
    const at = `log:${e.block}:${e.log_index}`, id = `id:${e.id}`;
    if (seen.has(at) || seen.has(id)) {
      for (const r of new Set([e.reserve, e.collateral_reserve, e.debt_reserve])) if (r) { flag("duplicate_event", { event: e.id, reserve: r }); badReserve.add(r); }
      if (e.type === "emode_set") flagAccount("duplicate_event", e.account, { event: e.id });
      continue;
    }
    seen.add(at); seen.add(id);
    if (!EVENT_TYPES.has(e.type)) throw new TypeError(`event type ${e.type}`);
    if (!onChain(e.block, e.hash)) { const at = { block: e.block, scope: "event", event: e.id }; if (e.type === "emode_set") flagAccount("mixed_block_hash", e.account, at); else flag("mixed_block_hash", at); for (const r of [e.reserve, e.collateral_reserve, e.debt_reserve]) if (r) badReserve.add(r); }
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
      case "supply": { const p = pos(e.account, e.reserve); p.s += S.supply(big(e.amount), ix.li); p.ops_s += 1; break; }
      case "withdraw": { const p = pos(e.account, e.reserve); p.s -= S.withdraw(big(e.amount), ix.li); p.ops_s += 1; break; }
      case "transfer": {
        const sc = S.transfer(big(e.amount), ix.li);
        const f = pos(e.from, e.reserve), t = pos(e.to, e.reserve);
        f.s -= sc; t.s += sc; f.ops_s += 1; t.ops_s += 1; break;
      }
      case "borrow": { const p = pos(e.account, e.reserve); p.d += S.borrow(big(e.amount), ix.vbi); p.ops_d += 1; onBorrow(e); break; }
      case "repay": { const p = pos(e.account, e.reserve); p.d -= S.repay(big(e.amount), ix.vbi); p.ops_d += 1; onRepay(e, big(e.amount), e.reserve, isolatedBy(e.account)); break; }
      case "collateral": pos(e.account, e.reserve).c = !!e.enabled; checkIsolated(e.account, e.id); break;
      case "emode_set": mode[e.account] = e.category; break;
      case "isolation_debt": {
        // The pool logs the new total before the borrow or repayment that caused it.
        const total = uint(e.total_debt);
        if (ceilingOf(e.reserve) === 0n || total === null) flagReserve("isolation_terms_missing", e.reserve, { event: e.id });
        else { settleIso(e.reserve); isoSaid[e.reserve] = { total, event: e.id }; }
        break;
      }
      case "stable_borrow": case "stable_repay": case "stable_rebalance": case "rate_swap": {
        if (!V.stable_debt) { flagReserve("stable_debt_not_in_version", e.reserve, { event: e.id }); break; }
        const p = pos(e.account, e.reserve), now = timeAt(e.block), minting = e.type === "stable_borrow" || e.type === "stable_rebalance" || e.to === "stable", rate = uint(e.rate);
        if (now === null || (p.st && now < p.st.t)) { flagReserve("block_time_missing", e.reserve, { block: e.block }); break; }
        if ((minting && rate === null) || (e.type === "rate_swap" && !["stable", "variable"].includes(e.to))) { flagReserve("stable_debt_invalid", e.reserve, { event: e.id }); break; }
        const owed = stableBalance(p.st, now);
        if (e.type === "stable_borrow") { p.st = stableMint(p.st, big(e.amount), rate, now); onBorrow(e); }
        else if (e.type === "stable_repay") {
          const left = stableBurn(p.st, big(e.amount), now);
          if (!left) { flagReserve("stable_repay_exceeds_debt", e.reserve, { event: e.id }); break; }
          p.st = left; onRepay(e, big(e.amount), e.reserve, isolatedBy(e.account));
        } else if (e.type === "stable_rebalance") {
          if (owed === 0n) flagReserve("stable_debt_invalid", e.reserve, { event: e.id }); else p.st = stableMint(null, owed, rate, now);
        } else {
          const variable = S.owed(p.d, ix.vbi), moved = e.to === "variable" ? owed : variable;
          if (moved === 0n) { flagReserve("stable_debt_invalid", e.reserve, { event: e.id }); break; }
          p.ops_d += 1;
          if (e.to === "variable") { p.st = null; p.d += S.borrow(moved, ix.vbi); }
          else { p.d -= S.repay(moved, ix.vbi); p.st = stableMint(p.st, moved, rate, now); }
        }
        break;
      }
      case "deficit": {
        if (!V.deficit) { flagReserve("deficit_not_in_version", e.reserve, { event: e.id }); break; }
        // The pool burns the whole debt; the event gives the part no liquidator paid.
        const p = pos(e.account, e.reserve), all = S.owed(p.d, ix.vbi), lost = big(e.amount);
        if (lost <= 0n || lost > all) { flagReserve("deficit_mismatch", e.reserve, { event: e.id }); break; }
        p.d = 0n;
        if (lost < all) written[`${e.account}|${e.reserve}`] = { paid: all - lost, block: e.block, reserve: e.reserve, event: e.id };
        break;
      }
      case "liquidation": {
        const d = pos(e.borrower, e.debt_reserve), c = pos(e.borrower, e.collateral_reserve);
        const cover = big(e.debt_to_cover), vbi = idx[e.debt_reserve].vbi, key = `${e.borrower}|${e.debt_reserve}`, off = written[key];
        if (off && off.block === e.block) {
          // Its debt went with the write-off; what the liquidator paid must be the rest.
          delete written[key];
          if (off.paid !== cover) flagReserve("deficit_mismatch", e.debt_reserve, { event: e.id });
        } else if (d.st && d.st.principal > 0n && cover > S.owed(d.d, vbi)) {
          // Variable debt goes first, then stable.
          const now = timeAt(e.block), rest = cover - S.owed(d.d, vbi), left = now === null || now < d.st.t ? null : stableBurn(d.st, rest, now);
          if (!left) flagReserve(now === null || now < d.st.t ? "block_time_missing" : "stable_repay_exceeds_debt", e.debt_reserve, { event: e.id, block: e.block });
          else { d.d = 0n; d.st = left; d.ops_d += 1; }
        } else { d.d -= S.repay(cover, vbi); d.ops_d += 1; }
        // To 3.2 the ceiling is relieved only while the borrower is still isolated; from 3.3 whenever the collateral has one.
        onRepay({ id: e.id, account: e.borrower }, cover, e.debt_reserve, V.deficit ? (ceilingOf(e.collateral_reserve) > 0n ? e.collateral_reserve : null) : isolatedBy(e.borrower));
        const sc = S.transfer(big(e.collateral_seized), idx[e.collateral_reserve].li);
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
  for (const w of Object.values(written)) flagReserve("deficit_mismatch", w.reserve, { event: w.event });
  for (const r of Object.keys(isoSaid)) settleIso(r);
  const badCategory = new Map();
  const badRule = (g, code, at) => { if (g.reserve !== undefined) flagReserve(code, g.reserve, at); else { flag(code, { emode_category: g.emode_category, ...at }); badCategory.set(g.emode_category, code); } };
  for (const g of m.governance ?? []) if (!onChain(g.block, g.hash)) badRule(g, "mixed_block_hash", { block: g.block, scope: "governance", id: g.id });

  // The threshold in force before any governance change is a rule value too.
  for (const [r, meta] of Object.entries(m.reserves)) if (!isBps(meta?.lt_bps)) { flag("rule_value_missing", { reserve: r, id: "reserve" }); badReserve.add(r); }

  const execAt = new Set();
  for (const g of (m.governance ?? []).filter((x) => x.type === "execution")) {
    // A change to a parameter that is not modelled would leave an old rule in force.
    const known = ["id", "type", "block", "hash", "log_index", ...(g.reserve !== undefined ? ["reserve", "lt_bps", "ltv_bps", "liquidation_bonus_bps"] : ["emode_category", "set"])];
    if (Object.keys(g).some((k) => !known.includes(k)) || Object.keys(g.set ?? {}).some((k) => !CATEGORY_FIELDS.includes(k)) || (g.reserve === undefined && !Number.isInteger(g.emode_category))) badRule(g, "unsupported_rule_change", { id: g.id });
    if (g.reserve !== undefined ? !isBps(g.lt_bps) : !g.set || typeof g.set !== "object") badRule(g, "rule_value_missing", { id: g.id });
    const k = `${g.reserve ?? `emode:${g.emode_category}`}|${g.block}|${g.log_index ?? 0}`;
    if (execAt.has(k)) badRule(g, "ambiguous_rule_order", { block: g.block });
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
  const priced = {}, priceOf = (key) => {
    const o = m.oracle_rounds?.[key];
    // A round without a block cannot be shown to be known at the cutoff.
    if (!o || o.price == null || !Number.isSafeInteger(o.block) || o.block > m.cutoff.block) return null;
    // Zero or below is a failed feed, not a worthless asset: as a price it
    // would erase the debt of that reserve and report no health factor at all.
    const price = big(o.price);
    return price > 0n ? price : null;
  };
  for (const r of Object.keys(m.reserves)) priced[r] = priceOf(r);

  // ---- each account's eMode category at the cutoff ----
  const listed = Object.keys(m.emode_categories ?? {}).length > 0;
  const idsNeeded = V.emode === "bitmap" && listed;
  if (idsNeeded && !reserveIdsValid(m)) flag("reserve_id_invalid", { scope: "emode_bitmaps" });
  const emode = {};
  const categoryOf = (a) => {
    const c = mode[a];
    const bad = (code) => { flagAccount(code, a, { category: c ?? null }); return null; };
    if (c === undefined) {
      // One category per reserve and all of them 0: no category can apply.
      if (V.emode === "category" ? listed || Object.values(m.reserves).some((x) => x.emode_category !== 0) : m.emode_categories === undefined || listed) return bad("emode_unstated");
      return null;
    }
    if (c === 0) return null;
    if (!Number.isInteger(c) || c < 0 || c > 255) return bad("emode_category_invalid");
    if (badCategory.has(c)) return bad(badCategory.get(c));
    if (idsNeeded && !reserveIdsValid(m)) return bad("reserve_id_invalid");
    const got = categoryAt(m, V, c, { block: m.cutoff.block });
    if (got.problem) return bad(got.problem);
    if (V.emode === "category" && got.category.price_source !== null) {
      const o = m.oracle_rounds?.[got.category.price_source];
      if (priceOf(got.category.price_source) === null) return bad("missing_emode_price");
      if (freshness.limits.oracle_lag_blocks != null && !(m.cutoff.block - o.block <= freshness.limits.oracle_lag_blocks)) return bad("stale_emode_price");
    }
    emode[a] = { ...got.category, source: got.source };
    return got.category;
  };

  // ---- balances, aggregates ----
  const balances = {};
  const reserveTotals = {};
  for (const [a, rs] of Object.entries(acct)) {
    for (const [r, p] of Object.entries(rs)) {
      const supply = S.supplied(p.s, idx[r].li), debt = S.owed(p.d, idx[r].vbi), stable = stableAt(p, r, m.cutoff.block);
      ((balances[a] ??= {})[r] = { supply: supply.toString(), debt: debt.toString(), ...(p.st ? { stable_debt: stable.toString() } : {}), collateral: p.c, scaled_supply: p.s.toString(), scaled_debt: p.d.toString() });
      const t = (reserveTotals[r] ??= { supply: 0n, debt: 0n });
      t.supply += supply; t.debt += debt + stable;
    }
  }
  const global = reasons.some(isGlobal);
  const reserveWithheld = (r) => {
    const why = [];
    if (global) why.push(...reasons.filter(isGlobal).map((x) => x.code));
    if (badReserve.has(r)) why.push(...new Set(reasons.filter((x) => x.at.reserve === r || (x.code === "mixed_block_hash" && badReserve.has(r))).map((x) => x.code)));
    const p = modeProblem(m, V, m.reserves[r]);
    if (p) why.push(p.code);
    return [...new Set(why)];
  };
  const aggregates = { reserves: {}, accounts: {} };
  for (const [r, t] of Object.entries(reserveTotals)) {
    const why = reserveWithheld(r);
    if (priced[r] == null && (t.supply > 0n || t.debt > 0n)) { why.push("missing_reserve_price"); flag("missing_reserve_price", { reserve: r }); }
    aggregates.reserves[r] = why.length ? { withheld: true, reasons: [...new Set(why)] } : { total_supply: t.supply.toString(), total_debt: t.debt.toString() };
  }
  for (const [a, rs] of Object.entries(balances)) {
    const cat = categoryOf(a), why = [...(badAccount.get(a) ?? [])];
    let coll = 0n, weighted = 0n, lent = 0n, debt = 0n;
    for (const [r, b] of Object.entries(rs)) {
      const owed = big(b.debt) + big(b.stable_debt ?? 0);
      // Nothing left in a reserve only counts as nothing while that reserve's log holds.
      if (b.supply === "0" && owed === 0n && !badReserve.has(r)) continue;
      const agg = aggregates.reserves[r];
      if (agg.withheld) { why.push(...agg.reasons.map((x) => `${x}:${r}`)); continue; }
      const unit = 10n ** BigInt(m.reserves[r].decimals);
      const terms = reserveTerms(m, V, cat, r, ltAt(m, r, m.cutoff.block));
      const price = terms.price_key === r ? priced[r] : priceOf(terms.price_key);
      if (b.collateral && b.supply !== "0" && terms.counts) {
        // To 3.5 collateral whose own threshold is zero is left out of the
        // total, in eMode too; counting it would understate the LTV.
        const v = (big(b.supply) * price) / unit;
        coll += v; weighted += v * BigInt(terms.lt_bps);
        lent = lent === null || terms.ltv_bps === null ? null : lent + v * BigInt(terms.ltv_bps);
      }
      debt += S.debt_base(owed * price, unit);
    }
    if (why.length) { aggregates.accounts[a] = { withheld: true, reasons: [...new Set(why)].sort() }; continue; }
    aggregates.accounts[a] = {
      collateral_base: coll.toString(), debt_base: debt.toString(), avg_lt_bps: coll === 0n ? 0 : Number(weighted / coll),
      // null when an LTV in force is not stated: it is reported, never needed for the health factor.
      avg_ltv_bps: lent === null ? null : coll === 0n ? 0 : Number(lent / coll),
      health_factor_wad: healthFactor(V, { collateral: coll, weighted, debt })?.toString() ?? null,
      emode_category: cat?.id ?? 0, isolated_by: isolatedBy(a),
    };
  }
  // Isolation mode limits what may be borrowed; it does not enter a health factor.
  const isolation = {};
  for (const [r, total] of Object.entries(isoDebt)) {
    const why = reserveWithheld(r);
    if (total === null) { flag("isolation_debt_unstated", { isolated: r }); why.push("isolation_debt_unstated"); }
    for (const c of ["isolation_debt_mismatch", "isolation_ceiling_exceeded"]) if (reasons.some((x) => x.code === c && x.at.isolated === r)) why.push(c);
    isolation[r] = why.length ? { withheld: true, reasons: why } : { debt_ceiling: ceilingOf(r).toString(), total_debt: total.toString(), headroom: (ceilingOf(r) - total).toString(), decimals: 2 };
  }

  const rules = Object.fromEntries(Object.keys(m.reserves).map((r) => [r, effectiveIntervals(m, r)]));
  // How much of the result was compared with a direct read. A replay with no
  // reads can be complete and still have nothing behind its balances.
  const compared = new Set(reconciliation.filter((x) => x.status !== "unreconciled").map((x) => `${x.account}|${x.reserve}|${x.side}`));
  const held = Object.entries(balances).flatMap(([a, rs]) => Object.entries(rs).flatMap(([r, b]) => ["supply", "debt", "stable_debt"].filter((s) => b[s] !== undefined && b[s] !== "0").map((s) => `${a}|${r}|${s}`)));
  const reconciliation_coverage = { balances: held.length, compared: held.filter((k) => compared.has(k)).length, uncompared: held.filter((k) => !compared.has(k)).sort() };
  const body = {
    manifest_digest, chain_id: m.chain_id, market: m.market, cutoff: m.cutoff, implementation: impl.id, contract_version: V.version,
    status: global ? "withheld" : reasons.length ? "partial" : "complete",
    reasons, balances, reconciliation, reconciliation_coverage, aggregates, isolation, emode,
    indices: Object.fromEntries(Object.entries(idx).map(([r, i]) => [r, { liquidity_index: i.li.toString(), variable_borrow_index: i.vbi.toString() }])), rules, freshness,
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
    for (const side of ["supply", "debt", "stable_debt"]) {
      if (b[side] === undefined || b[side] === "0") continue;
      const rd = lastRead(r, side);
      const rec = run.reconciliation.find((x) => x.read === rd?.id && x.side === side);
      out.push({ component: `${side}:${r}`, value: b[side], observation: rd?.id ?? null, observed: rd ? String(rd[side]) : null, observed_block: rd?.block ?? null, status: rec?.status ?? "no_observation" });
    }
    if (b.supply !== "0") out.push({ component: `collateral_flag:${r}`, value: b.collateral, observation: lastFlagEvent(m, account, r), status: "event" });
    // In an eMode category the category's own price source and threshold apply, where the reserve is in it.
    const V = versionRules(m), cat = run.emode[account] ?? null, terms = reserveTerms(m, V, cat, r, ltAt(m, r, m.cutoff.block));
    const o = m.oracle_rounds?.[terms.price_key];
    out.push({ component: `price:${r}`, value: o?.price ?? null, observation: o?.observation ?? null, round_id: o?.round_id ?? null, status: o ? "pinned_round" : "missing" });
    const iv = effectiveIntervals(m, r).at(-1);
    if (terms.inside) out.push({ component: `lt_bps:${r}`, value: terms.lt_bps, observation: cat.source, status: "effective_emode_rule" });
    else out.push({ component: `lt_bps:${r}`, value: ltAt(m, r, m.cutoff.block), observation: iv.source, effective_from: iv.from_block, status: "effective_rule" });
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
 * rules in force. A withheld account gives its reasons and no legs. So does any
 * account from 3.5 on, because position-math.js rounds as 3.0 to 3.4 do and its
 * protocol figure would be wrong. The run's own health factor is right there.
 */
export function positionLegs(sealed, run, account) {
  const agg = run.aggregates.accounts[account];
  if (!agg) return { withheld: true, reasons: ["unknown_account"] };
  if (agg.withheld) return { withheld: true, reasons: agg.reasons };
  if (run.manifest_digest !== sealed.manifest_digest) return { withheld: true, reasons: ["manifest_mismatch"] };
  const m = sealed.manifest, V = versionRules(m), legs = [];
  if (V.rounding !== "half_up") return { withheld: true, reasons: ["leg_rounding_not_in_version"] };
  for (const [r, b] of Object.entries(run.balances[account])) {
    const d = m.reserves[r].decimals;
    const terms = reserveTerms(m, V, run.emode[account] ?? null, r, ltAt(m, r, m.cutoff.block)), owed = big(b.debt) + big(b.stable_debt ?? 0);
    const price = () => ({ price: unitsToDecimal(m.oracle_rounds[terms.price_key].price, 8), price_status: "observed" });
    if (b.supply !== "0") legs.push({ id: `supply:${r}`, side: "collateral", amount: unitsToDecimal(b.supply, d), ...price(), lt_bps: terms.lt_bps, collateral_enabled: b.collateral && terms.counts && terms.lt_bps > 0 });
    if (owed > 0n) legs.push({ id: `debt:${r}`, side: "debt", amount: unitsToDecimal(owed, d), ...price() });
  }
  return { withheld: false, as_of: { chain_id: m.chain_id, block: m.cutoff.block, hash: m.cutoff.hash }, manifest_digest: sealed.manifest_digest, legs };
}
function lastFlagEvent(m, account, r) {
  const e = (m.events ?? []).filter((x) => x.type === "collateral" && x.account === account && x.reserve === r).at(-1);
  return e ? e.id : "start_state";
}
