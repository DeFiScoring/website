/* Reserve liquidity ladder and redemption-run scenario (#515). Synthetic issuer,
 * invented amounts; every expected figure is hand-computed. Standalone:
 * `node test/reserve-ladder.mjs`.
 */
import fs from "node:fs";
import * as D from "../worker/lib/decimal.js";
import { assessLadder, runRedemption, describeRun, REDEMPTION_RUN_TEMPLATE, LADDER_TIERS } from "../worker/lib/reserve-ladder.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const AS_OF = "2026-12-01T00:00:00Z";
const OPTS = { as_of: AS_OF, max_age_days: 90 }; // fixture value, not the #189 limit
const ev = (id, as_of = "2026-11-15T00:00:00Z", source_document = "synthetic attestation") => ({ id, source_document, as_of, attestor: "synthetic attestor" });
const disc = (tiers, reported, source = "issuer report", at) => ({ source, reported_reserves: reported ? { amount: reported, evidence: ev("ev_rr", at) } : undefined,
  tiers: tiers.map(([tier, amount], i) => ({ tier, amount, evidence: ev(`ev_${source.replace(/\W/g, "")}_${i}`, at) })) });
const SUBJ = { id: "ast_00000000000000000000000se1", peer_group: "fiat_backed" };
const req = (parameters, extra = {}) => ({ subject: SUBJ, as_of: AS_OF, supply: "1000", parameters, ...extra });
const P = (run, p) => run.periods[p - 1];

// ── ladder states ───────────────────────────────────────────────────────────
const all0 = assessLadder([disc([["t0_same_day", "1000"]], "1000")], OPTS);
check("ladder: all reserves in the shortest tier → assessed, each tier tied to an evidence item", all0.state === "assessed" && all0.tiers[0].evidence.id === "ev_issuerreport_0", all0);
const partial = assessLadder([disc([["t0_same_day", "400"], ["t1_week", "600"]], "1200")], OPTS);
check("ladder: tiers summing below the reported reserves → partial, gap shown (1200 − 1000 = 200)", partial.state === "partial" && partial.gap === "200" && partial.tiers_sum === "1000", partial);
const stale = assessLadder([disc([["t0_same_day", "1000"]], "1000", "issuer report", "2026-08-01T00:00:00Z")], OPTS);
check("ladder: attestation past the evidence limit → stale (122 days > 90)", stale.state === "stale" && stale.age_days === 122, stale);
check("ladder: no tiered disclosure → insufficient", assessLadder([{ source: "issuer report", reported_reserves: { amount: "1000" }, tiers: [] }], OPTS).state === "insufficient");
check("ladder: a tier amount without an evidence item → insufficient, never assumed",
  assessLadder([{ source: "x", tiers: [{ tier: "t0_same_day", amount: "1", evidence: { as_of: "2026-11-15T00:00:00Z" } }] }], OPTS).reason === "tier_amount_without_evidence_item");
check("ladder: a tier outside the versioned definitions → insufficient", assessLadder([disc([["t9_whenever", "1"]])], OPTS).reason === "tier_not_in_definitions");
check("ladder: an evidence limit that is unset withholds", assessLadder([disc([["t0_same_day", "1"]])], { as_of: AS_OF }).reason === "parameters_unset");
{
  const a = disc([["t0_same_day", "1000"]], null, "issuer report"), b = disc([["t0_same_day", "900"]], null, "custodian letter");
  const x = assessLadder([a, b], OPTS), y = assessLadder([b, a], OPTS);
  check("ladder: two sources disagreeing on a tier at the same date → conflicting, in either order", x.state === "conflicting" && JSON.stringify(x) === JSON.stringify(y), x);
  check("ladder: a disclosure dated after the evaluation time is invisible",
    assessLadder([disc([["t0_same_day", "1000"]], null, "late", "2026-12-05T00:00:00Z")], OPTS).state === "insufficient");
}

// ── fixture 1: all reserves in the shortest tier, demand met ────────────────
const r1 = runRedemption(req({ demand_fraction: "0.1", horizon_periods: "3" }), all0);
check("run 1: demand met each period (100, 90, 81); no shortfall", r1.state === "complete" && ["100", "90", "81"].every((m, i) => P(r1, i + 1).met === m) && r1.first_shortfall_period.value === null, r1.periods);
check("run 1: remaining t0 after three periods = 1000 − 271 = 729", P(r1, 3).remaining_liquid.t0_same_day === "729");
check("run 1: no stated range → 'range not available', with the reason", r1.first_shortfall_period.range === "range not available");

// ── fixture 2: demand exhausts the first tier in a known period ─────────────
const lad2 = assessLadder([disc([["t0_same_day", "150"], ["t1_week", "850"]], "1000")], OPTS);
const r2 = runRedemption(req({ demand_fraction: { value: "0.1", low: "0.05", high: "0.2" }, horizon_periods: "3", haircuts: { t1_week: "0" }, settlement_delay: { t1_week: "3" } }), lad2);
check("run 2: period 1 met 100 from t0; period 2 demand 90 meets 50 → first shortfall in period 2",
  P(r2, 1).met === "100" && P(r2, 2).met === "50" && P(r2, 2).unmet === "40" && r2.first_shortfall_period.value === 2, r2.periods);
check("run 2: the unmet 40 queues into period 3 (due 85 + 40 = 125, none payable)", P(r2, 3).due === "125" && P(r2, 3).met === "0");
check("run 2: t1 is not drawn before its settlement delay", Object.keys(P(r2, 3).tiers_drawn).length === 0 && P(r2, 3).remaining_liquid.t1_week === "850");
check("run 2: shortfall range from the stated demand range (earliest 1 at 20%, none within horizon at 5%)",
  r2.first_shortfall_period.earliest === 1 && r2.first_shortfall_period.latest === null && /0.05–0.2/.test(r2.first_shortfall_period.range_basis), r2.first_shortfall_period);

// ── fixture 3: a gate switched on mid-run ───────────────────────────────────
const r3 = runRedemption(req({ demand_fraction: "0.1", horizon_periods: "3", gate_from_period: 2 }), all0);
check("run 3: gate from period 2 → nothing met in 2 and 3, demand queues (90, then 90 + 90 = 180)",
  P(r3, 1).met === "100" && P(r3, 2).gated && P(r3, 2).met === "0" && P(r3, 3).due === "180", r3.periods);
check("run 3: a gated period is not reported as a cash shortfall", r3.first_shortfall_period.value === null);

// ── fixture 4: partial ladder ───────────────────────────────────────────────
const r4 = runRedemption(req({ demand_fraction: "0.1", horizon_periods: "2" }), partial);
check("run 4: a partial ladder runs on the disclosed tiers only, says so, and carries the gap", r4.state === "complete_on_partial_ladder" && r4.ladder.gap === "200" && r4.reserve_coverage.basis === "disclosed tiers only");

// ── fixture 5: stale attestation → withheld ─────────────────────────────────
const r5 = runRedemption(req({}), stale);
check("run 5: attestation past the limit → withheld, no periods", r5.state === "withheld" && r5.reason === "ladder_stale" && !r5.periods);
check("run: no tiered disclosure → withheld, never a run on assumed composition", runRedemption(req({}), assessLadder([], OPTS)).reason === "ladder_insufficient");

// ── fixture 6: crypto-collateralized subject → not applicable ───────────────
const r6 = runRedemption(req({}, { subject: { id: "ast_00000000000000000000000cc1", peer_group: "crypto_collateralized" } }), all0);
check("run 6: crypto-collateralized subject → not_applicable with the reason", r6.state === "not_applicable" && /crypto_collateralized/.test(r6.reason));

// ── sources, separation, determinism, versioning ────────────────────────────
const a2 = Object.fromEntries(r2.assumptions.map((a) => [a.key, a]));
check("every haircut and delay names its source (request or template default)",
  a2["haircut.t1_week"].source === "request" && /template:provisional/.test(a2["haircut.t0_same_day"].source) &&
  a2["settlement_delay.t1_week"].source === "request" && r2.assumptions.filter((a) => /^(haircut|settlement_delay)\./.test(a.key)).every((a) => a.source));
check("every tier amount names its evidence item", r2.assumptions.filter((a) => a.key.startsWith("tier_amount.")).every((a) => /^evidence item ev_/.test(a.source)));
check("custodian outage: an unavailable tier contributes nothing",
  P(runRedemption(req({ demand_fraction: "0.1", horizon_periods: "1", custodian_unavailable: ["t0_same_day"] }), lad2), 1).met === "0");
check("reserve coverage is reported apart from the market discount, which is not inferred",
  r2.reserve_coverage.value === "1" && r2.market_discount.status === "not_inferred");
check("reserve coverage reflects haircuts (default t1 1%: (150 + 841.5) / 1000 = 0.9915)",
  runRedemption(req({ demand_fraction: "0.1", horizon_periods: "1" }), lad2).reserve_coverage.value === "0.9915");
check("same request twice → identical output and run id", JSON.stringify(runRedemption(req({ demand_fraction: "0.1", horizon_periods: "3" }), all0)) === JSON.stringify(r1) && /^rrn_[0-9a-f]{32}$/.test(r1.run_id));
check("inputs list the ladder evidence items", r2.inputs.ladder_evidence.length === 2);
check("the disclaimer is on every run; not_modelled lists the four exclusions", [r1, r2, r3, r5, r6].every((r) => r.disclaimer) && REDEMPTION_RUN_TEMPLATE.not_modelled.length === 4);
const retired = [{ ...REDEMPTION_RUN_TEMPLATE, status: "retired" }];
check("a past run stays readable after the template is retired", describeRun(r2, retired).readable && describeRun(r2, retired).template_status === "retired" && describeRun(r2, []).template_status === "retired_or_unknown");
check("tier definitions are versioned with stated time-to-cash", LADDER_TIERS.length === 4 && r2.template.tiers_version === "reserve-ladder-tiers@1");

// ── boundaries ──────────────────────────────────────────────────────────────
for (const [name, parameters, field] of [
  ["negative demand", { demand_fraction: "-0.1" }, "demand_fraction"], ["demand above the supply", { demand_fraction: "1.01" }, "demand_fraction"],
  ["a reversed range", { demand_fraction: { value: "0.1", low: "0.2", high: "0.05" } }, "demand_fraction"], ["half a range", { demand_fraction: { value: "0.1", low: "0.05" } }, "demand_fraction"],
  ["a haircut above 1", { haircuts: { t0_same_day: "1.01" } }, "haircuts.t0_same_day"], ["a negative haircut", { haircuts: { t0_same_day: "-0.1" } }, "haircuts.t0_same_day"],
  ["a haircut on a misspelt tier", { haircuts: { t0_sameday: "0.5" } }, "haircuts.t0_sameday"], ["a negative delay", { settlement_delay: { t1_week: "-1" } }, "settlement_delay.t1_week"],
  ["a horizon of 0", { horizon_periods: "0" }, "horizon_periods"], ["a horizon of 91", { horizon_periods: "91" }, "horizon_periods"], ["a horizon that is not a number", { horizon_periods: "soon" }, "horizon_periods"],
  ["a fractional horizon", { horizon_periods: "1.5" }, "horizon_periods"], ["a gate at period 0", { gate_from_period: 0 }, "gate_from_period"], ["a gate that is not a number", { gate_from_period: "x" }, "gate_from_period"],
  ["an outage on an unknown tier", { custodian_unavailable: ["t9"] }, "custodian_unavailable"], ["a misspelt parameter", { demand_fracton: "0.9" }, "demand_fracton"],
]) {
  const r = runRedemption(req(parameters), all0);
  check(`${name} → invalid_request naming ${field}, no periods`, r.state === "invalid_request" && r.field === field && !r.periods && !r.run_id, r);
}
{
  const edge = runRedemption(req({ demand_fraction: "1", horizon_periods: "1", haircuts: { t0_same_day: "0" } }), all0);
  check("equality: demand of the whole supply against equal reserves is met with no shortfall", edge.periods[0].unmet === "0" && edge.first_shortfall_period.value === null, edge.periods);
  check("equality: a haircut of 1 leaves nothing; horizons 1 and 90 run", runRedemption(req({ haircuts: { t0_same_day: "1" } }), all0).reserve_coverage.value === "0" && runRedemption(req({ horizon_periods: "90" }), all0).periods.length === 90);
  check("cutoff: a ladder with evidence after the run's as-of time is withheld", runRedemption({ ...req({}), as_of: "2026-11-14T23:59:59Z" }, all0).reason === "ladder_evidence_after_as_of" && runRedemption({ ...req({}), as_of: "2026-11-15T00:00:00Z" }, all0).state === "complete");
  check("ladder: a negative or non-decimal amount is insufficient, not an error", ["-1", "n/a"].every((x) => assessLadder([disc([["t0_same_day", x]])], OPTS).reason === "tier_amount_invalid"));
  const two = (a, b) => assessLadder([disc([["t0_same_day", "95"]], a, "s1"), disc([["t0_same_day", "95"]], b, "s2")], OPTS);
  check("ladder: two reported totals at one date conflict, in either order", two("100", "90").state === "conflicting" && JSON.stringify(two("100", "90")) === JSON.stringify(two("90", "100")), two("100", "90"));
  const agree = [disc([["t0_same_day", "95"]], "95", "s1"), disc([["t0_same_day", "95.0"]], "95", "s2")];
  check("ladder: agreeing sources give one ladder, whatever the order", JSON.stringify(assessLadder(agree, OPTS)) === JSON.stringify(assessLadder([...agree].reverse(), OPTS)));
}

{
  // Independent reference (scripts/oracle/capacity_oracle.py), frozen.
  const cases = JSON.parse(fs.readFileSync(new URL("./fixtures/shared-capacity-oracle.json", import.meta.url), "utf8")).redemption;
  const off = cases.filter((c) => {
    const r = runRedemption({ subject: SUBJ, as_of: AS_OF, supply: c.supply, parameters: c.parameters }, assessLadder([disc(Object.entries(c.tiers))], OPTS));
    const last = r.periods?.at(-1).remaining_liquid ?? {};
    return !r.periods || r.first_shortfall_period.value !== c.first_shortfall || r.periods.length !== c.met_unmet.length
      || r.periods.some((p, i) => D.cmp(p.met, c.met_unmet[i][0]) !== 0 || D.cmp(p.unmet, c.met_unmet[i][1]) !== 0)
      || Object.entries(c.remaining).some(([t, x]) => D.cmp(last[t], x) !== 0);
  });
  check(`run: met, unmet, first shortfall and remaining tiers agree exactly with the reference on ${cases.length} runs`, !off.length, off[0]);
}

// ── copy ────────────────────────────────────────────────────────────────────
const outText = JSON.stringify([r1, r2, r3, r4, r5, r6]).split(r1.disclaimer).join("");
const spec = fs.readFileSync(new URL("../docs/models/classes/stablecoin/reserve-ladder.md", import.meta.url), "utf8").replace(/## Wording[\s\S]*?(?=\n## |$)/, "");
check("no forecast, prediction, expected-loss or probability wording outside the disclaimer", !/forecast|predict|expected loss|probabilit|likelihood/i.test(outText + spec));

{
  // A claim waiting in the queue is not claimed a second time (#515).
  const deep = assessLadder([disc([["t0_same_day", "50"], ["t1_week", "150"]])], OPTS);
  const all = runRedemption({ subject: SUBJ, as_of: AS_OF, supply: "100", parameters: { demand_fraction: "1", horizon_periods: "3", haircuts: { t1_week: "0" } } }, deep);
  check("run: when everyone asks at once and half is paid, only the other half is still due",
    all.periods.map((p) => [p.new_demand, p.due, p.met, p.unmet].join()).join(" ") === "100,100,50,50 0,50,50,0 0,0,0,0", all.periods);
  const gated = runRedemption({ subject: SUBJ, as_of: AS_OF, supply: "100", parameters: { demand_fraction: "0.3", horizon_periods: "12", gate_from_period: 1 } }, deep);
  check("run: behind a gate the queue grows to the whole supply and stops there", gated.periods.at(-1).unmet === "100" && gated.periods.at(-1).new_demand === "0", gated.periods.map((p) => p.unmet));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
