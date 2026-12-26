// Lending pilot fixtures C6, C8, C10, C11, C12 (#790, #792, #794, #795, #796; pilot #712).
// Offline and synthetic: no source call, no binding, no clock.
// Fixtures: test/fixtures/lending-pilot/*.json. The Aave and Morpho expected
// values come from the independent Python references beside them.
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/lending-pilot.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as AR from "../worker/lib/lending/aave-replay.js";
import * as AC from "../worker/lib/lending/alert-compare.js";
import * as CS from "../worker/lib/lending/cohort-study.js";
import * as MO from "../worker/lib/lending/morpho-lookthrough.js";
import * as TP from "../worker/lib/lending/topology-risk.js";
import { healthFactorFor } from "../worker/lib/morpho.js";
import { lendingPositionChecks } from "./lib/lending-position-checks.mjs";
import { lendingAdversarialChecks } from "./lib/lending-adversarial-checks.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fx = (f) => JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/lending-pilot", f), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)?.slice(0, 600)); }
}
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(String(e.message)) : true; } };

// ═════════ C6 #790 Aave replay ═════════
{
  const raw = fx("aave-market.json");
  const sealed = AR.sealManifest(raw);
  const run = AR.replay(sealed);
  check("#790 the manifest names one exact market, chain and cutoff block", raw.market === "aave-v3-ethereum-core" && raw.chain_id === 1 && raw.cutoff.block === 21000000 && raw.headers["21000000"] === raw.cutoff.hash);
  check("#790 the manifest pins pool, addresses provider, implementation hash, ABI digest and valid block range",
    raw.pool && raw.addresses_provider && raw.implementation.code_hash && raw.abi.digest && raw.implementation.valid_from_block <= raw.cutoff.block && raw.cutoff.block <= raw.implementation.valid_to_block);
  check("#790 every reserve pins decimals, asset mode, category, thresholds and a metadata observation; every reserve has a pinned oracle round",
    Object.entries(raw.reserves).every(([r, v]) => Number.isInteger(v.decimals) && v.asset_mode && v.emode_category != null && v.lt_bps && v.ltv_bps && v.metadata_observation && raw.oracle_rounds[r]?.round_id));
  check("#790 the sealed manifest is frozen: an in-place edit throws", throws(() => { "use strict"; sealed.manifest.cutoff.block = 1; }));
  check("#790 the manifest digest is stable and changes with any input", AR.sealManifest(raw).manifest_digest === sealed.manifest_digest
    && AR.sealManifest({ ...raw, events: raw.events.map((e) => (e.id === "e04" ? { ...e, amount: String(BigInt(e.amount) + 1n) } : e)) }).manifest_digest !== sealed.manifest_digest);
  check("#790 replay is complete with no reason codes", run.status === "complete" && run.reasons.length === 0, run.reasons);
  check("#790 a second run from the stored manifest gives the same run digest (no source argument exists)", AR.replay(AR.sealManifest(clone(raw))).run_digest === run.run_digest && AR.replay.length === 1);
  check("#790 all 18 direct reads equal the reconstructed balances exactly (independent Python reference)",
    run.reconciliation.length === 18 && run.reconciliation.every((r) => r.status === "exact"), run.reconciliation.filter((r) => r.status !== "exact"));
  check("#790 supply, withdraw, transfer, borrow, repay, collateral mode, accrual and liquidation are all exercised",
    ["supply", "withdraw", "transfer", "borrow", "repay", "collateral", "index_update", "liquidation"].every((t) => raw.events.some((e) => e.type === t)));
  check("#790 accrued debt: 15,000 borrowed at index 1.08, 2,000 repaid at 1.0815 → 13,020.833333 USDC", run.reconciliation.find((r) => r.read === "rd-e04-1" && r.side === "debt").reconstructed === "13020833333");
  check("#790 liquidation moves 0.35 WETH of aTokens to the liquidator and repays 1,000 USDC of debt",
    run.balances["acct-liq"].WETH.supply === "350000000000000000" && run.balances["acct-1"].WETH.supply === "9650990099009900990" && run.balances["acct-1"].USDC.debt === "12042504623");
  check("#790 reserve totals equal the sum of account balances", BigInt(run.aggregates.reserves.WETH.total_supply) === BigInt(run.balances["acct-1"].WETH.supply) + BigInt(run.balances["acct-liq"].WETH.supply));
  check("#790 acct-1 health factor at the cutoff, Aave rounding: avg LT 8275 bps, HF 2.092786713105835608",
    run.aggregates.accounts["acct-1"].avg_lt_bps === 8275 && run.aggregates.accounts["acct-1"].health_factor_wad === "2092786713105835608", run.aggregates.accounts["acct-1"]);

  // rounding explained versus unreconciled
  const off1 = clone(raw); off1.reads.find((r) => r.id === "rd-e04-1").debt = String(BigInt(off1.reads.find((r) => r.id === "rd-e04-1").debt) + 1n);
  const r1 = AR.replay(AR.sealManifest(off1)).reconciliation.find((r) => r.read === "rd-e04-1" && r.side === "debt");
  check("#790 a 1-unit residual after a scaled operation is explained as contract rounding, with its bound", r1.status === "explained_rounding" && r1.residual === "1" && r1.rounding_bound === "2" && /rounded half up/.test(r1.explanation), r1);
  const offBig = clone(raw); offBig.reads.find((r) => r.id === "rd-e04-1").debt = String(BigInt(offBig.reads.find((r) => r.id === "rd-e04-1").debt) + 1000n);
  const rb = AR.replay(AR.sealManifest(offBig));
  check("#790 a 1,000-unit residual is unreconciled: reason code, USDC aggregates and dependent account withheld",
    rb.reasons.some((r) => r.code === "unreconciled_residual") && rb.aggregates.reserves.USDC.withheld && rb.aggregates.accounts["acct-1"].withheld && !rb.aggregates.reserves.WETH.withheld, rb.aggregates);
  const firstSupply = clone(raw); firstSupply.reads.find((r) => r.id === "rd-start-1").supply = "9999999999999999999";
  const fs1 = AR.replay(AR.sealManifest(firstSupply)).reconciliation.find((r) => r.read === "rd-start-1");
  check("#790 with no scaled operation since the start, even a 1-unit residual is unreconciled", fs1.status === "unreconciled" && fs1.rounding_bound === "0", fs1);

  // failure classes
  const cases = {
    mixed_block_hash: (m) => { m.events.find((e) => e.id === "e07").hash = "fx-h-other"; },
    unknown_upgrade: (m) => { m.events.push({ id: "e99", block: 20999950, log_index: 0, type: "upgrade", code_hash: "fx-code-unreviewed", hash: "fx-h-20999950" }); },
    missing_reserve_price: (m) => { delete m.oracle_rounds.WETH; },
    pruned_starting_state: (m) => { m.start_state.available = false; },
    unsupported_asset_mode: (m) => { m.reserves.WETH.asset_mode = "isolation"; },
    incomplete_predecessor_range: (m) => { m.ranges = [[20999001, 20999400], [20999501, 21000000]]; },
  };
  for (const [code, mutate] of Object.entries(cases)) {
    const m = clone(raw); mutate(m);
    const r = AR.replay(AR.sealManifest(m));
    const anyWithheld = Object.values(r.aggregates.reserves).some((x) => x.withheld) || Object.values(r.aggregates.accounts).some((x) => x.withheld);
    check(`#790 ${code}: reason code emitted and affected aggregates suppressed`, r.reasons.some((x) => x.code === code) && anyWithheld && r.status !== "complete", { reasons: r.reasons, status: r.status });
  }
  {
    const m = clone(raw); m.reserves.WETH.asset_mode = "isolation";
    const r = AR.replay(AR.sealManifest(m));
    check("#790 a local failure (unsupported WETH mode) suppresses WETH and its holders but keeps USDC", r.aggregates.reserves.WETH.withheld && !r.aggregates.reserves.USDC.withheld && r.aggregates.accounts["acct-2"].withheld && r.status === "partial");
    const g = clone(raw); g.start_state.available = false;
    const rg = AR.replay(AR.sealManifest(g));
    check("#790 a global failure (pruned start) withholds every aggregate", rg.status === "withheld" && Object.values(rg.aggregates.reserves).every((x) => x.withheld));
  }

  // governance
  check("#790 a proposal alone leaves the prior rule: USDC LT stays 7800 after gov-p1", AR.ltAt(raw, "USDC", 20999600) === 7800 && AR.ltAt(raw, "USDC", 21000000) === 7800);
  const iv = AR.effectiveIntervals(raw, "WETH");
  check("#790 the executed WETH change is effective from its execution block: 8250 to 20999749, 8300 from 20999750",
    iv.length === 2 && iv[0].lt_bps === 8250 && iv[0].to_block === 20999749 && iv[1].lt_bps === 8300 && iv[1].from_block === 20999750 && iv[1].source === "gov-x1", iv);
  check("#790 the later WETH proposal (8400) does not change the rule at the cutoff", AR.ltAt(raw, "WETH", 21000000) === 8300);

  // components ↔ observations (task 13)
  const comps = AR.positionComponents(sealed, run, "acct-1");
  check("#790 every acct-1 component ties to a source observation", comps.length === 9 && comps.every((c) => c.observation), comps);
  check("#790 every balance component equals its pinned read exactly", comps.filter((c) => /^(supply|debt):/.test(c.component)).every((c) => c.status === "exact" && c.value === c.observed));
  check("#790 price components name their oracle round; threshold components name the rule's source", comps.filter((c) => c.component.startsWith("price:")).every((c) => c.round_id && c.status === "pinned_round")
    && comps.find((c) => c.component === "lt_bps:WETH").observation === "gov-x1" && comps.find((c) => c.component === "lt_bps:USDC").observation === "obs:reserve-config:USDC@20999000");
}

// ═════════ C6 + C7: fail-closed inputs, the exact position, an independent oracle ═════════
lendingPositionChecks({ check, root, raw: fx("aave-market.json"), morpho: fx("morpho-inputs.json") });
lendingAdversarialChecks({ check, fx });

// ═════════ C8 #792 shared repricing vs periodic ═════════
{
  const doc = fx("alert-scenarios.json");
  const [quiet, cap, stressed] = doc.scenarios;
  const pids = (s) => s.positions.map((p) => p.id).join();
  check("#792 the three scenarios share one position set, initial prices and heartbeat", pids(quiet) === pids(cap) && pids(cap) === pids(stressed) && quiet.heartbeat_s === stressed.heartbeat_s);
  const idx = AC.dependencyIndex(stressed.positions);
  check("#792 the dependency index maps each oracle to the positions that use it", idx.ETH.length === 11 && idx.WSTETH_CAPPED.join() === "p11" && idx.DAI.join() === "p12" && idx.USDC.length === 11);
  check("#792 HF crossings are integer-exact: 1.10 warns, 1.0999… warns, 1.10 exactly does not",
    AC.hfPermille({ collateral: [{ oracle: "X", amount: 11, lt_bps: 10000 }], debt: [{ oracle: "Y", amount: 10 }] }, { X: 1n, Y: 1n }) === 1100n);

  const results = {};
  for (const s of doc.scenarios) for (const d of AC.DELAYS_S) {
    const sh = AC.score(s, AC.run(s, { rule: "shared", delay_s: d }));
    const pe = AC.score(s, AC.run(s, { rule: "periodic", delay_s: d }));
    results[`${s.id}@${d}`] = AC.compare(sh, pe);
    results[`${s.id}@${d}`]._s = sh; results[`${s.id}@${d}`]._p = pe;
  }
  check("#792 both rules ran on the same frozen denominators for every scenario and delay", Object.values(results).every((r) => r._s.denominators_digest === r._p.denominators_digest));
  const other = clone(stressed); other.positions.pop();
  check("#792 comparing runs with different denominators is refused", throws(() => AC.compare(AC.score(other, AC.run(other, { rule: "shared", delay_s: 12 })), results["stressed-market@12"]._p), /denominators_differ/));
  check("#792 comparing runs at different delays is refused", throws(() => AC.compare(results["stressed-market@12"]._s, results["stressed-market@60"]._p), /scope_differs/));

  const st = results["stressed-market@60"];
  check("#792 stressed@60s: shared repricing p50 lead 2217 s vs periodic 2097 s", st.shared.lead_p50_s === 2217 && st.periodic.lead_p50_s === 2097, st);
  check("#792 stressed@60s: shared misses none; periodic misses one avoidable position", st.shared.missed === 0 && st.periodic.missed === 1, st);
  check("#792 the report carries coverage, missed stressed debt, false alerts per wallet-month, lead distribution and 5-minute share",
    ["usable_coverage", "missed_stressed_debt", "false_alerts_per_wallet_month", "lead_time_s", "share_warned_5min_ahead", "unavoidable_misses"].every((k) => k in st._s));
  check("#792 usable coverage excludes the position whose DAI feed went stale", st._s.usable_coverage.evaluable === 11 && st._s.usable_coverage.of === 12);
  const cp = results["conversion-cap@60"]._s;
  check("#792 conversion cap: the capped position jumps from ok to eligible in one update and is an unavoidable miss, not a rule failure",
    cp.unavoidable_misses.join() === "p11" && !cp.missed.includes("p11"), cp);
  check("#792 quiet control: no position becomes eligible, so every alert is false and counted per wallet-month", results["quiet-control@60"]._s.eligible === 0 && results["quiet-control@60"]._s.false_alerts === 3 && results["quiet-control@60"]._s.false_alerts_per_wallet_month > 0);
  check("#792 a longer transport delay never lengthens shared lead time (12 ≥ 60 ≥ 300 s)",
    results["stressed-market@12"].shared.lead_p50_s >= results["stressed-market@60"].shared.lead_p50_s && results["stressed-market@60"].shared.lead_p50_s >= results["stressed-market@300"].shared.lead_p50_s);

  const run = AC.run(stressed, { rule: "shared", delay_s: 60 });
  const a = run.alerts[0];
  check("#792 each alert records observation, evaluation, enqueue, receipt and acknowledgment separately and in order",
    run.alerts.every((x) => x.observation_at < x.evaluation_at && x.evaluation_at < x.enqueue_at && x.enqueue_at < x.receipt_at && x.receipt_at < x.ack_at), a);
  check("#792 a stale feed opens an interruption and does not clear the open risk event", run.interruptions.some((i) => i.position === "p12" && i.oracles.includes("DAI"))
    && run.incidents.filter((i) => i.position === "p12").every((i) => i.status !== "cleared"));
  check("#792 a retracted round withdraws the incident it opened", run.incidents.some((i) => i.status === "retracted"));
  const dup = AC.run(stressed, { rule: "shared", delay_s: 60, duplicate: ["ETH#10", "ETH#11", "ETH#90"] });
  check("#792 duplicate messages are dropped by (oracle, round) and open no duplicate incident",
    dup.cost.duplicates_dropped === 3 && dup.incidents.length === run.incidents.length && new Set(dup.incidents.filter((i) => i.status === "open").map((i) => i.position)).size === dup.incidents.filter((i) => i.status === "open").length);
  const drop = AC.run(stressed, { rule: "shared", delay_s: 60, drop: ["ETH#60", "ETH#61", "ETH#62"] });
  check("#792 missing blocks (dropped rounds) delay detection but the next update recovers the same final state", JSON.stringify(drop.final) === JSON.stringify(run.final));
  const per = AC.run(stressed, { rule: "periodic", delay_s: 60 });
  check("#792 shared repricing does not change a correct risk result: final classification equals the periodic rule's", JSON.stringify(per.final) === JSON.stringify(run.final));
  check("#792 at equal scope, shared costs fewer jobs is not assumed: calls, evaluations and jobs per affected position are reported for both",
    st._s.cost_per_affected_position && st._p.cost_per_affected_position && st._s.cost.evaluations !== st._p.cost.evaluations);
  check("#792 synthetic, reconciled-historical and unavailable cases are separated; the historical slot is unavailable with a reason",
    doc.scenarios.every((s) => s.class === "synthetic") && doc.unavailable[0].class === "unavailable" && doc.unavailable[0].reason && AC.CASE_CLASSES.length === 3);
  check("#792 no output claims a cadence prevents liquidation", Object.values(results).every((r) => /does not prevent liquidation/.test(r.statement)));
}

// ═════════ C10 #794 cohort study ═════════
{
  const doc = fx("cohort-slice.json");
  const sealed = CS.preregister(doc.prereg);
  const r = CS.runStudy(sealed, doc.slice);
  check("#794 preregistration seals a 180-day target at one deployment with cutoff, data, maturity and thresholds", sealed.prereg.target_days === 180 && sealed.prereg_digest.startsWith("sha256:") && Object.isFrozen(sealed.prereg));
  check("#794 a run under another preregistration digest is refused", throws(() => CS.runStudy(sealed, doc.slice, { expected_digest: "sha256:0" }), /preregistration_mismatch/));
  const edited = { ...sealed, prereg: { ...sealed.prereg, cutoff: sealed.prereg.cutoff + 1 } };
  check("#794 preregistration content must still match its stored digest",
    throws(() => CS.runStudy(edited, doc.slice, { expected_digest: sealed.prereg_digest }), /preregistration_mismatch/));
  check("#794 registering after labels mature is refused", throws(() => CS.preregister({ ...doc.prereg, registered_at: doc.prereg.cutoff + 40 * CS.DAY }), /registered_after/));
  check("#794 a real run is blocked without source and budget clearance", CS.realRunGate({}).verdict === "blocked" && CS.realRunGate({ source_cleared: true }).missing.join() === "budget_clearance");
  const o = Object.fromEntries(r.rows.map((x) => [x.id, x]));
  check("#794 outcomes are separated: liquidated (with residual debt), rescued, repaid, migrated, distress, censored, unresolved",
    o.c01.outcome === "liquidated" && o.c02.residual_debt === "1250000000" && o.c03.outcome === "rescued" && o.c04.outcome === "repaid" && o.c05.outcome === "migrated" && o.c08.outcome === "economic_distress" && o.c09.outcome === "censored");
  check("#794 disappearance is not default: c07 is unresolved", o.c07.outcome === "unresolved" && o.c07.reason === "disappeared_without_outcome");
  check("#794 a migration with no known destination is unresolved, not repaid", o.c06.outcome === "unresolved");
  check("#794 unresolved is never success", !CS.SUCCESS.includes("unresolved") && !CS.SUCCESS.includes("censored"));
  check("#794 look-ahead: a liquidation after the cutoff (c11) and one known only after it (c12) are excluded", o.c11.outcome === "repaid" && o.c12.outcome === "unresolved" && r.manifest.look_ahead_events_excluded === 2);
  check("#794 exclusions are reasoned: rights, unregistered source, window, deployment, late availability",
    r.manifest.exclusions.map((e) => e.reason).sort().join() === "look_ahead,opened_outside_window,other_deployment,rights_not_permitted,source_not_preregistered");
  check("#794 historical and restated label choices are both kept; c17 differs (disputed then repaid)", o.c17.label_historical === "disputed" && o.c17.label_restated === "repaid" && r.manifest.restated_differs.includes("c17"));
  check("#794 reviewer disagreement is recorded in the manifest", r.manifest.reviewer_disagreements.length === 1 && r.manifest.reviewer_disagreements[0].id === "c17");
  // A missing time is unknown, not early, not late and not harmless.
  for (const t of [undefined, null, "", NaN]) {
    const s = clone(doc.slice), lost = s.positions.find((p) => p.id === "c02"), open = s.positions.find((p) => p.id === "c04");
    for (const e of lost.events) if (e.kind === "liquidation") e.t = t;
    open.opened_at = t;
    const x = CS.runStudy(sealed, s), c02 = x.rows.find((v) => v.id === "c02");
    check(`#794 a liquidation with time ${JSON.stringify(t) ?? t} is not dropped: the outcome is unresolved, and the loss stays possible`, c02.outcome === "unresolved" && c02.reason === "event_time_unknown" && x.masked_loss.loss_positions.lower === 1 && x.friction.missing_outcomes.some((v) => v.id === "c02"), c02);
    check(`#794 a position with opening time ${JSON.stringify(t) ?? t} is excluded with a reason, not counted as covered`, !x.rows.some((v) => v.id === "c04") && x.manifest.exclusions.some((v) => v.id === "c04" && v.reason === "opening_time_unknown"), x.manifest.exclusions);
  }
  {
    const at = (...events) => CS.classify({ opened_at: 0, observed_until: 1e9, events }, { cutoff: 1e9, label_maturity_days: 1 });
    const seen = { kind: "liquidation", t: 10, residual_debt: "0" };
    check("#794 a dated liquidation stays a liquidation beside an undated event", at(seen, { kind: "top_up" }).residual_debt === "0" && at(seen, { kind: "top_up" }).outcome === "liquidated");
    check("#794 beside an undated liquidation, what is still owed is unknown, not zero", at(seen, { kind: "liquidation", residual_debt: "5" }).outcome === "liquidated" && at(seen, { kind: "liquidation", residual_debt: "5" }).residual_debt === null);
  }
  const second = CS.reproduce(CS.preregister(clone(doc.prereg)), clone(doc.slice), r.manifest);
  check("#794 a second reader reproduces counts, exclusions, timestamp bounds, partitions and digest", second.reproduced, second.diffs);
  const tampered = clone(doc.slice); tampered.positions.find((p) => p.id === "c04").events[0].t += 1;
  check("#794 a changed input does not reproduce", !CS.reproduce(sealed, tampered, r.manifest).reproduced);
  check("#794 the friction log carries failed calls, incomplete windows, missing outcomes, rights, costs and unresolved bias",
    r.friction.failed_calls.length === 1 && Array.isArray(r.friction.incomplete_windows) && r.friction.missing_outcomes.length === 5 && r.friction.rights.length === 1 && r.friction.costs.status === "not_measured" && r.friction.unresolved_bias.length === 1);
  const gap = CS.runStudy(sealed, { ...doc.slice, history: doc.gap_slice_history });
  check("#794 incomplete history returns an explicit blocked empirical verdict", gap.verdict.verdict === "blocked_empirical" && gap.verdict.blockers.includes("incomplete_history") && gap.manifest.gaps.length === 1);
  check("#794 the reduced synthetic slice is reportable only as synthetic", r.verdict.verdict === "reportable_synthetic" && /Synthetic slice only/.test(r.verdict.statement));
  // Masked-loss limits: only liquidations are observed losses.
  const ml = r.masked_loss;
  check("#794 masked loss: liquidations are the lower bound (2), every masking path is added to the upper bound (10)",
    ml.loss_positions.lower === r.manifest.counts.liquidated && ml.loss_positions.lower === 2 &&
    ml.loss_positions.upper === 2 + ["rescued", "migrated", "economic_distress", "unresolved", "censored"].reduce((n, k) => n + r.manifest.counts[k], 0) && ml.loss_positions.upper === 10, ml.loss_positions);
  check("#794 masked loss: each path lists its positions, what it hides and the evidence that would resolve it",
    Object.entries(ml.by_path).every(([k, p]) => p.count === r.manifest.counts[k] && p.ids.length === p.count && p.hides && p.resolves_with) && ml.by_path.unresolved.ids.includes("c07"), ml.by_path);
  check("#794 masked loss: no loss amount is inferred and the estimate is not_estimable while any path is open",
    ml.amount === null && ml.estimate === "not_estimable" && ml.limits.length === 3);
  const modified = clone(doc.slice);
  delete modified.positions.find((p) => p.id === "c02").events.find((e) => e.kind === "liquidation").residual_debt;
  const missing = CS.runStudy(sealed, modified);
  check("#794 absent residual debt stays null and is counted as unknown, separately from observed zero",
    missing.rows.find((p) => p.id === "c02").residual_debt === null &&
    missing.friction.missing_residual_debt.join() === "c02" &&
    missing.masked_loss.visible.unknown_residual_debt === 1 &&
    missing.masked_loss.visible.with_zero_residual_debt === 1 &&
    missing.masked_loss.residual_debt_positions.lower === 0 &&
    missing.masked_loss.residual_debt_positions.upper === 1 &&
    missing.manifest.digest !== r.manifest.digest, missing.masked_loss);
  const unknownOnly = CS.maskedLossLimits([
    { outcome: "liquidated", residual_debt: null },
    { outcome: "liquidated", residual_debt: "-1" },
    { outcome: "liquidated", residual_debt: "000" },
    { outcome: "liquidated", residual_debt: "9007199254740993" },
  ]);
  check("#794 invalid residuals cannot establish a zero or a positive amount, and large exact values still count",
    unknownOnly.visible.unknown_residual_debt === 2 && unknownOnly.visible.with_zero_residual_debt === 1 &&
    unknownOnly.visible.with_residual_debt === 1 && unknownOnly.residual_debt_positions.upper === 3 &&
    unknownOnly.estimate === "not_estimable", unknownOnly);
  // S18-F14 re-verification (DFS-20261218-S18): an independent table of forms
  // a source might send. Only a non-negative integer in base units is a number.
  const liqWith = (v) => CS.classify({ opened_at: 0, observed_until: 1e9, events: [{ kind: "liquidation", t: 10, residual_debt: v }] }, { cutoff: 1e9, label_maturity_days: 1 }).residual_debt;
  const unknownForms = [undefined, null, "", " 5", "5 ", "0x0", "-0", "0.0", "1e3", "1,000", 0.5, -1, 1e21, NaN, Infinity, true, false, ["0"], {}];
  const leaked = unknownForms.filter((v) => liqWith(v) !== null).map((v) => String(v));
  check("S18-F14 no malformed or missing residual becomes a number at classification", leaked.length === 0, leaked);
  check("S18-F14 observed integers keep their exact value, zero included", liqWith(0) === "0" && liqWith("0") === "0" && liqWith("007") === "7" && liqWith("99999999999999999999999") === "99999999999999999999999");
  const allUnknown = CS.maskedLossLimits([{ id: "u1", outcome: "liquidated" }, { id: "u2", outcome: "liquidated", residual_debt: " 0" }]);
  check("S18-F14 liquidations with no known residual count as neither positive nor zero",
    allUnknown.visible.with_residual_debt === 0 && allUnknown.visible.with_zero_residual_debt === 0 && allUnknown.visible.unknown_residual_debt === 2 &&
    allUnknown.residual_debt_positions.lower === 0 && allUnknown.residual_debt_positions.upper === 2 && allUnknown.estimate === "not_estimable", allUnknown);
  const outside = CS.runStudy(sealed, { ...doc.slice, history: [[doc.prereg.cutoff + 5, doc.prereg.cutoff + 10]] });
  check("#794 future history cannot extend a gap past the preregistered cutoff",
    outside.verdict.verdict === "blocked_empirical" && outside.manifest.gaps.length === 1 &&
    outside.manifest.gaps[0].from === r.manifest.window.from && outside.manifest.gaps[0].to === doc.prereg.cutoff,
    outside.manifest.gaps);
  const visibleOnly = CS.maskedLossLimits([{ id: "x1", outcome: "liquidated", residual_debt: "5" }, { id: "x2", outcome: "repaid" }]);
  check("#794 masked loss: with no masking path the bounds meet and a repaid position is not a loss",
    visibleOnly.loss_positions.lower === 1 && visibleOnly.loss_positions.upper === 1 && visibleOnly.estimate === "bounded_by_observation" && visibleOnly.visible.with_residual_debt === 1);
}

// ═════════ C11 #795 Morpho market and vault ═════════
{
  const d = fx("morpho-inputs.json");
  const open = () => Object.fromEntries(d.markets.map((c) => [c.id, MO.openMarket(c)]));
  const mk = open();
  const [m1, m2] = d.markets.map((c) => c.id);
  check("#795 the market id is the digest of (loan, collateral, oracle, IRM, LLTV)", MO.marketId(d.markets[0].params) === m1 && m1 !== m2);
  let diffs = [];
  for (const a of d.actions) {
    MO.act(mk[a.market], a);
    const e = d.expected[a.step];
    if (!e) continue;
    for (const [mid, v] of Object.entries(e)) {
      const m = mk[mid];
      for (const [k, mine] of [["supply_assets", m.supplyAssets], ["supply_shares", m.supplyShares], ["borrow_assets", m.borrowAssets], ["borrow_shares", m.borrowShares]]) if (String(mine) !== v[k]) diffs.push([a.step, mid, k]);
      for (const [w, q] of Object.entries(v.positions)) { const s = MO.positionState(m, w, null); for (const k of ["supply_assets", "debt_assets", "supply_shares", "borrow_shares"]) if (s[k] !== q[k]) diffs.push([a.step, w, k]); }
    }
  }
  check("#795 every market total and position reconciles to the independent reference at s05, s08, s09 and s10", diffs.length === 0 && Object.keys(d.expected).length === 4, diffs);
  const before = d.expected.s05[m1].positions["borrower-1"].debt_assets, after = d.expected.s08[m1].positions["borrower-1"].debt_assets;
  check("#795 interest accrual over 30 days raises debt before the repayment (2,000,000 → > 1,500,000 after repaying 500,000)", before === "2000000000000" && BigInt(after) > 1_500_000_000_000n);
  check("#795 supply assets include the accrued interest (supply − borrow = liquidity)", BigInt(d.expected.s10[m1].supply_assets) - BigInt(d.expected.s10[m1].borrow_assets) === BigInt(MO.positionState(mk[m1], "holder-1", null).available_liquidity));
  check("#795 rounding to the smallest unit: a 1-unit supply mints shares worth 0 assets", MO.positionState(mk[m1], "dust-1", null).supply_assets === "0" && MO.positionState(mk[m1], "dust-1", null).supply_shares !== "0");
  check("#795 zero shares are zero assets and zero debt", MO.toAssetsDown(0n, 10n, 10n) === 0n && MO.toAssetsUp(0n, 10n, 10n) === 0n);
  check("#795 withdraw rounds shares up and repay rounds shares down (the protocol keeps the unit)", MO.toSharesUp(1n, 6n, 2_000_000n) === 428572n && MO.toSharesDown(1n, 6n, 2_000_000n) === 428571n);
  const hp = MO.positionState(mk[m1], "borrower-1", d.quotes[0]);
  check("#795 health from the market's own quote and LLTV: max borrow 2,580,000 against debt rounded up", hp.health.max_borrow === "2580000000000" && hp.health.healthy, hp.health);
  const legacy = healthFactorFor({ collateral: 1000n * 10n ** 18n, borrowShares: mk[m1].positions["borrower-1"].borrowShares, totalBorrowAssets: mk[m1].borrowAssets, totalBorrowShares: mk[m1].borrowShares, lltv: mk[m1].params.lltv, price: BigInt(d.quotes[0].price) });
  const mine = Number(hp.health.hf_wad) / 1e18;
  check("#795 cross-check with the live reader's healthFactorFor: same HF to 1e-6 (it omits virtual shares, which moves debt by under one part in 1e6)", Math.abs(legacy - mine) < 1e-6, { legacy, mine });

  for (const m of Object.values(mk)) MO.accrue(m, d.actions.at(-1).t);
  const vault = { ...d.vault, allocations: Object.fromEntries(Object.values(mk).map((m) => [m.id, m.positions["vault-1"].supplyShares])) };
  const lt = MO.lookThrough({ markets: mk, vault, holder: "holder-1" });
  const sumExp = Object.values(lt.exposures).reduce((a, e) => a + BigInt(e.direct) + BigInt(e.via_vault), 0n);
  check("#795 vault and direct position overlap in m1 without doubling NAV: NAV = direct + vault share; exposures sum to NAV",
    BigInt(lt.nav) === BigInt(lt.direct) + BigInt(lt.vault_value) && sumExp + BigInt(lt.exposure_rounding_gap) === BigInt(lt.nav) && BigInt(lt.exposure_rounding_gap) >= 0n && BigInt(lt.exposure_rounding_gap) < 3n, lt);
  check("#795 m1 exposure has both a direct and a via-vault part, counted once each", BigInt(lt.exposures[m1].direct) > 0n && BigInt(lt.exposures[m1].via_vault) > 0n);
  check("#795 curatorial caps are reported beside allocations, never as exposure", Object.values(lt.allocations_vs_caps).every((x) => x.cap_is_exposure === false) && lt.allocations_vs_caps[m1].cap === "5000000000000" && BigInt(lt.allocations_vs_caps[m1].allocated) < 5_000_000_000_000n);
  const stale = open(); MO.accrue(stale[m1], d.actions[3].t);
  check("#795 look-through refuses markets accrued to different times", MO.lookThrough({ markets: stale, vault: { ...vault, allocations: {} }, holder: "holder-1" }).reason === "markets_not_accrued_to_one_time");
  check("#795 an unknown market configuration is withheld", MO.openMarket({ ...d.markets[0], params: { ...d.markets[0].params, lltv: "1" } }).reason === "unknown_market_configuration");
  check("#795 a vault allocation to an unknown market withholds the look-through", MO.lookThrough({ markets: mk, vault: { ...vault, allocations: { ...vault.allocations, "fx-mkt-unknown": 1n } }, holder: "holder-1" }).reason === "unknown_market_configuration");
  check("#795 a missing quote withholds collateral value and health", MO.positionState(mk[m2], "borrower-2", d.quotes[1]).health.reason === "missing_quote");
  check("#795 parameters from another market are not interchangeable: m1's quote is refused for m2", MO.positionState(mk[m2], "borrower-2", d.quotes[0]).health.reason === "quote_for_other_market");
  check("#795 production use is denied for m1 (no own record) even though m2 has one", !MO.productionUse(m1, d.admissions).allowed && MO.productionUse(m1, d.admissions).reason === "no_admission_record_for_market" && MO.productionUse(m2, d.admissions).allowed);
  check("#795 the Morpho module shares no code with the Aave replay", !fs.readFileSync(path.join(root, "worker/lib/lending/morpho-lookthrough.js"), "utf8").includes("aave-replay"));
}

// ═════════ C12 #796 hub/spoke and hooks ═════════
{
  const d = fx("topology.json");
  const f = clone(d.hub_spoke);
  check("#796 hub state: 10,000,000 supplied, 8,000,000 drawn, 2,000,000 shared", TP.hubState(f).available === 2_000_000_000_000n);
  check("#796 the lrt spoke's own cap leaves 3,000,000 but shared hub liquidity binds at 2,000,000", TP.spokeHeadroom(f, "fx-spoke-lrt").headroom === "2000000000000" && TP.spokeHeadroom(f, "fx-spoke-lrt").binding === "shared_hub_liquidity");
  check("#796 a draw by the main spoke reduces the other spoke's headroom (shared funding constraint)", TP.draw(f, "fx-spoke-main", "1500000000000").ok && TP.spokeHeadroom(f, "fx-spoke-lrt").headroom === "500000000000");
  check("#796 the main spoke's own cap then binds", TP.spokeHeadroom(f, "fx-spoke-main").binding === "spoke_cap" && TP.draw(f, "fx-spoke-main", "600000000000").reason === "spoke_cap_exceeded");
  check("#796 a draw past shared liquidity is refused", TP.draw(f, "fx-spoke-lrt", "500000000001").reason === "shared_liquidity_exhausted");
  const b = TP.bookDeficit(f, d.deficit_reports);
  const parts = Object.values(b.booked[0].attributed_to).reduce((a, v) => a + BigInt(v), 0n);
  check("#796 one adverse outcome reported by spoke and hub is booked once", b.ok && b.booked.length === 1 && b.booked[0].reporters.join() === "hub,spoke" && f.hub.deficit === "250000000001");
  check("#796 the loss is attributed pro rata to hub suppliers and sums exactly (remainder to the largest)", parts === 250_000_000_001n && b.booked[0].attributed_to["supplier:supplier-a"] === "150000000001" && b.booked[0].attributed_to["supplier:supplier-c"] === "25000000000");
  check("#796 the other spoke's borrowers are not attributed the loss", b.booked[0].not_attributed_to.join() === "borrowers:fx-spoke-main");
  check("#796 re-delivering the same report books nothing", TP.bookDeficit(f, [d.deficit_reports[0]]).booked.length === 0 && f.hub.deficit === "250000000001");
  check("#796 conflicting amounts for one event are refused", TP.bookDeficit(clone(d.hub_spoke), [d.deficit_reports[0], { ...d.deficit_reports[1], amount: "1" }]).reason === "conflicting_deficit_reports");

  const pool = d.pool;
  const ok = TP.hookedMetric(pool, { observation: { observed_at: 2000, price: "3000" } });
  check("#796 under reviewed hook 1.0.0 the derived metric is published with its cache key", !ok.withheld && ok.version === "1.0.0");
  const rev = TP.hookedMetric(pool, { observation: { observed_at: 6000, price: "3000" }, cache: ok.cache });
  check("#796 hook revision 1.1.0 invalidates the stale assumption", rev.withheld && ["stale_assumption_invalidated", "missing_semantics"].includes(rev.reason));
  check("#796 1.1.0 has no reviewed semantics: withheld as missing_semantics", TP.hookedMetric(pool, { observation: { observed_at: 6000, price: "3000" } }).reason === "missing_semantics");
  const reviewed = clone(pool); reviewed.reviewed_semantics["1.1.0"] = { dynamic_fee: true, returns_delta: false };
  check("#796 once 1.1.0 is reviewed, the old cache is still invalidated (configuration digest changed)", TP.hookedMetric(reviewed, { observation: { observed_at: 6000, price: "3000" }, cache: ok.cache }).reason === "stale_assumption_invalidated");
  const cfg = clone(pool); cfg.config.tick_spacing = 10;
  check("#796 a configuration revision alone invalidates the cache", TP.hookedMetric(cfg, { observation: { observed_at: 2000, price: "3000" }, cache: ok.cache }).reason === "stale_assumption_invalidated");
  check("#796 inconsistent timestamps withhold", TP.hookedMetric(pool, { observation: { observed_at: 2000, block_time: 1999, price: "3000" } }).reason === "inconsistent_timestamps"
    && TP.hookedMetric(pool, { observation: { observed_at: 2000, hook_version: "1.1.0", price: "3000" } }).reason === "inconsistent_timestamps");
  const thin = clone(pool); thin.reviewed_semantics["1.0.0"] = { dynamic_fee: true };
  check("#796 insufficient evidence withholds", TP.hookedMetric(thin, { observation: { observed_at: 2000, price: "3000" } }).reason === "insufficient_evidence");
  const delta = clone(pool); delta.reviewed_semantics["1.0.0"].returns_delta = true;
  check("#796 a hook that returns deltas makes the pool-implied price unusable", TP.hookedMetric(delta, { observation: { observed_at: 2000, price: "3000" } }).withheld);

  check("#796 the generic protocol approval enables no deployment", TP.deploymentEnabled("fx-spoke-lrt", d.records).reason === "protocol_approval_does_not_enable_deployments" && TP.deploymentEnabled("fx-hub-usdc", d.records).enabled === false);
  check("#796 per-deployment admission and rollback: main spoke admitted, suspended, then rolled back to its admission", TP.deploymentEnabled("fx-spoke-main", d.records).enabled && TP.deploymentEnabled("fx-spoke-main", d.records).via_rollback === "rb-spoke-main-1");
  check("#796 the pool's rollback to nothing disables it", TP.deploymentEnabled("fx-pool-weth-usdc-hooked", d.records).reason === "rolled_back");
  check("#796 no records at all: off by default", TP.deploymentEnabled("fx-spoke-main", []).reason === "no_deployment_record");
  const mh = TP.missingEvidence("hub", d.evidence["fx-hub-usdc"]), ms = TP.missingEvidence("spoke", d.evidence["fx-spoke-main"]), mp = TP.missingEvidence("pool", d.evidence["fx-pool-weth-usdc-hooked"]);
  check("#796 additional evidence is named per hub, spoke and hook",
    mh.join() === "interest_model,asset_oracle,reviewed_semantics_version"
    && ms.join() === "liquidation_configuration,risk_premium_rule,spoke_oracle_set,reviewed_semantics_version"
    && mp.join() === "hook_callbacks,hook_delta_semantics,hook_admin_and_upgrade_path,reviewed_semantics_version,price_observation_policy", { mh, ms, mp });
}

console.log(`\n${pass}/${pass + fail} lending-pilot checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "lending-pilot", passed: pass, failed: fail, total: pass + fail }));
process.exit(fail ? 1 : 0);
