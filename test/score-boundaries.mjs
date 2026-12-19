/* Scoring thresholds at their exact boundaries, per model version (#592).
 *
 * One comparison changed in the scoring code (`<` to `<=`, `>=` to `>`) moves
 * a result only for an input that sits exactly on the threshold, and the other
 * suites use inputs well inside each band. This suite evaluates every ladder
 * of the wallet score just below, at and just above each threshold, and the
 * composite score at the boundaries of its four adjustments and of the
 * 300..850 clamp. The account age is also taken a fraction of a day below each
 * threshold, which pins how it is rounded to days.
 *
 * Beside the wallet score: the asset-risk reference bands; the freshness
 * budgets of three datasets (price_observation, wallet_score,
 * governance_votes) and the clock-skew allowance; one alert rule in each
 * direction and the score-change delta. What is left out is listed under
 * Limits in docs/models/change-control.md.
 *
 * The expected values are not in this file. They are the table for the
 * current version in test/fixtures/score-boundaries.json. A version without a
 * table fails here, and a moved threshold fails until the table changes; the
 * table's rule is a version bump and a new table in the same reviewed change
 * (docs/models/change-control.md). The current model is the reference: the
 * suite says where the thresholds are, not where they should be.
 *
 * Pure functions, a fixed clock and a stubbed Snapshot answer: no network, no
 * database. scripts/score-mutants.mjs shows what the suite catches.
 */
import fs from "node:fs";
import {
  SCORE_MODEL_VERSION, EVALUABLE_MODEL_VERSIONS, PILLAR_WEIGHTS, bandForScore, computeWalletScore,
  pillarLoanReliability, pillarPortfolioHealth, pillarLiquidityProvision,
  pillarGovernance, pillarAccountAge,
} from "../worker/lib/score.js";
import { REFERENCE_BANDS, bandFor } from "../worker/lib/asset-bands.js";
import { FRESHNESS_REGISTRY_VERSION, freshness } from "../worker/lib/freshness.js";
import { ALERT_STATE_VERSION, EVENT, replay } from "../worker/lib/alert-state.js";
import { BOUNDARY_TABLE_SHA256, boundaryTableHash } from "../worker/lib/model-registry.js";

const FIXTURE = "test/fixtures/score-boundaries.json";
const TABLES = JSON.parse(fs.readFileSync(new URL("./fixtures/score-boundaries.json", import.meta.url), "utf8"));

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The table for the version the code declares, or one FAIL line that says it
// is missing. Its ladders are then skipped: comparing against another
// version's rows would say nothing.
function tableFor(section, constant, version) {
  const versions = Object.keys(TABLES[section] || {});
  const table = (TABLES[section] || {})[String(version)];
  check(`Model version: ${FIXTURE} has the ${section} table for ${constant} ${JSON.stringify(version)}`, !!table,
    { missing: String(version), tables: versions, fix: "add the table for this version in the change that bumps it" });
  return table || null;
}

// Every row of one ladder: [input, expected]. A ladder the table does not
// hold fails rather than passing with nothing checked.
const read = new Map();
async function ladder(area, table, key, fn) {
  if (!table) return;
  read.set(table, (read.get(table) || new Set()).add(key));
  const rows = table[key];
  if (!Array.isArray(rows) || rows.length === 0) {
    check(`${area}: the table has rows for ${key}`, false, { key, rows: rows ?? null });
    return;
  }
  rowCount(area, table, key, rows.length);
  for (const [input, expected] of rows) {
    const actual = await fn(input);
    check(`${area}: ${input} → ${expected}`, actual === expected, { input, expected, actual });
  }
}
// A row taken out of a ladder would leave fewer checks, all of them passing.
// The table records how many rows each ladder has.
function rowCount(area, table, key, actual) {
  const recorded = table.row_counts?.[key];
  check(`${area}: the table records ${actual} rows for ${key}`, recorded === actual,
    { key, rows: actual, row_counts: recorded ?? null, fix: "a row was added or removed without row_counts; an existing version's rows are not edited" });
}
// Rows nothing evaluates would look pinned without being pinned.
function allRead(section, table, also = []) {
  if (!table) return;
  const known = new Set([...(read.get(table) || []), ...also, "$comment", "row_counts"]);
  const extra = Object.keys(table).filter((k) => !known.has(k));
  check(`Model version: every ${section} ladder in the table is evaluated`, extra.length === 0, extra);
}

/* ---------- synthetic inputs ---------- */
const NOW = Date.UTC(2026, 0, 15);
const DAY = 86400000;
const WALLET = "0x" + "0".repeat(37) + "592";

const lending = (healthFactor) =>
  ({ protocols: [{ protocol: "aave-v3", hasPosition: true, collateralUsd: 250, debtUsd: 100, healthFactor }] });
const liquidity = (count, more = {}) =>
  ({ protocols: [{ protocol: "uniswap-v3-lp", activeLpCount: count, lpCount: count, ...more }] });
const portfolio = (total, holdings, activeChains = 1) => ({
  success: true, portfolioFiat: total, activeChains, totalTokens: holdings.length,
  chains: [{ tokens: holdings.map((valueFiat) => ({ valueFiat })) }],
});
const split = (total, top) => [top, (total - top) / 2, (total - top) / 2];
// First transaction `days` ago, answered from the cache the pillar reads first.
const envAged = (days) => ({
  ETHERSCAN_API_KEY: "stub",
  DEFI_CACHE: { get: async () => ({ firstTxAt: NOW - days * DAY, chain: "ethereum" }), put: async () => {} },
});

let votes = 0;
const realFetch = globalThis.fetch;
const realNow = Date.now;
globalThis.fetch = async () => Response.json({
  data: { votes: Array.from({ length: votes }, (_, i) => ({ id: "v" + i, space: { id: "dao" } })) },
});
Date.now = () => NOW;

try {
  /* ---------- wallet score: pillar ladders and bands ---------- */
  const model = tableFor("score_model", "SCORE_MODEL_VERSION", SCORE_MODEL_VERSION);

  // The pillar ladders are the same functions in every evaluable version; a
  // candidate's table repeats them, and they are checked against it as well.
  async function ladders(model, tag = "") {
    await ladder(tag + "Loan HF", model, "loan_health_factor", (hf) => pillarLoanReliability([lending(hf)]).value);
    await ladder(tag + "Portfolio USD", model, "portfolio_usd", (usd) => pillarPortfolioHealth(portfolio(usd, [usd])).value);
    await ladder(tag + "Largest position", model, "top_position_usd_of_1000",
      (top) => pillarPortfolioHealth(portfolio(1000, split(1000, top))).value);
    await ladder(tag + "Chains", model, "active_chains", (n) => pillarPortfolioHealth(portfolio(1000, [1000], n)).value);
    await ladder(tag + "LP USD", model, "lp_value_usd",
      (usd) => pillarLiquidityProvision([liquidity(1, { lpValuedCount: 1, lpValueUsd: usd })]).value);
    await ladder(tag + "LP count", model, "lp_count", (n) => pillarLiquidityProvision([liquidity(n)]).value);
    await ladder(tag + "Age days", model, "account_age_days", async (days) => (await pillarAccountAge(envAged(days), WALLET)).value);
    await ladder(tag + "Votes", model, "governance_votes", async (n) => { votes = n; return (await pillarGovernance({}, WALLET)).value; });
    await ladder(tag + "Wallet band", model, "wallet_band", (score) => bandForScore(score));
  }
  await ladders(model);

  /* ---------- wallet score: the composite ---------- */
  // Every evaluable version with a table: the served one, and the candidate
  // (#760), which differs only in the concentration rule.
  async function composite(model, version, tag) {
    if (!model) return;
    check(`${tag}: PILLAR_WEIGHTS are the table's weights`, same(PILLAR_WEIGHTS, model.pillar_weights),
      { expected: model.pillar_weights, actual: PILLAR_WEIGHTS });
    const { base, cases } = model.composite || {};
    check(`${tag}: the table has cases`, base && Array.isArray(cases) && cases.length > 0, model.composite ?? null);
    rowCount(tag, model, "composite.cases", (cases || []).length);
    for (const c of cases || []) {
      const w = { ...base, ...c.input };
      votes = w.votes;
      const inputs = () => ({
        portfolio: portfolio(w.portfolio_usd, split(w.portfolio_usd, w.portfolio_usd * w.top_share), w.chains),
        defiByChain: [
          lending(w.health_factor),
          ...Array.from({ length: w.lp_chains }, () => liquidity(1, { lpValuedCount: 1, lpValueUsd: w.lp_value_usd })),
        ],
      });
      const r = await computeWalletScore(envAged(w.age_days), WALLET, inputs(), { model: version });
      // The same inputs in reverse order (holdings and per-chain DeFi results):
      // the result must not depend on the order providers answered in.
      const rev = inputs();
      rev.portfolio.chains.forEach((ch) => ch.tokens.reverse());
      rev.defiByChain.reverse();
      const rr = await computeWalletScore(envAged(w.age_days), WALLET, rev, { model: version });
      const sig = (x) => JSON.stringify([x.score, x.score_band, x.raw_h_s, x.coverage, x.adjustments,
        Object.fromEntries(Object.entries(x.pillars || {}).map(([k, p]) => [k, p.value]))]);
      check(`${tag}: ${c.case}: reordered inputs give an identical score, adjustments and coverage`, sig(rr) === sig(r), { order: sig(r), reversed: sig(rr) });
      const pillars = r.pillars || {};
      const adjustments = (r.adjustments || []).map((a) => [a.name, a.delta]);
      const weighted = Object.entries(PILLAR_WEIGHTS).reduce((s, [k, weight]) => s + weight * (pillars[k]?.value ?? NaN), 0);

      check(`${tag}: ${c.case} → ${c.score} ${c.band}`,
        r.scored === true && r.score === c.score && r.score_band === c.band && r.model === version,
        { expected: [c.score, c.band], actual: [r.score, r.score_band], model: r.model });
      check(`${tag}: ${c.case}: adjustments ${JSON.stringify(c.adjustments)}`, same(adjustments, c.adjustments), adjustments);
      // The composite's own literals against the published weights: a weight
      // changed in one place and not the other shows here.
      check(`${tag}: ${c.case}: raw_h_s ${c.raw_h_s} is the PILLAR_WEIGHTS-weighted sum of the pillar values`,
        r.raw_h_s === c.raw_h_s && Math.abs(weighted - r.raw_h_s) < 0.006 &&
          Object.entries(PILLAR_WEIGHTS).every(([k, weight]) => pillars[k]?.weight === weight),
        { expected: c.raw_h_s, raw_h_s: r.raw_h_s, weighted, weights: Object.fromEntries(Object.entries(pillars).map(([k, p]) => [k, p.weight])) });
      for (const [k, value] of Object.entries(c.pillars || {})) {
        check(`${tag}: ${c.case}: ${k} ${value}`, pillars[k]?.value === value, pillars[k]?.value);
      }
      if ("top_position_share" in c) {
        check(`${tag}: ${c.case}: reported top position share ${c.top_position_share}`,
          pillars.portfolio_health?.topPositionShare === c.top_position_share, pillars.portfolio_health?.topPositionShare);
      }
      if ("unclamped" in c) {
        const unclamped = Math.round(300 + (weighted / 100) * 550) + adjustments.reduce((s, [, delta]) => s + delta, 0);
        check(`${tag}: ${c.case}: ${c.unclamped} before the clamp, ${c.score} after`,
          unclamped === c.unclamped && r.score === c.score, { unclamped, score: r.score });
      }
    }
    }
  await composite(model, SCORE_MODEL_VERSION, "Composite");
  {
    // The candidate is evaluated only on request; nothing served changes (#760).
    votes = 5;
    const w = () => ({ portfolio: portfolio(1000, split(1000, 800.4), 1), defiByChain: [lending(1.6)] });
    const served = await computeWalletScore(envAged(400), WALLET, w());
    const cand = await computeWalletScore(envAged(400), WALLET, w(), { model: EVALUABLE_MODEL_VERSIONS[1] });
    check("Candidate: with no model asked for, the served version scores (80.04%: no penalty, as 2026.11)",
      served.model === SCORE_MODEL_VERSION && !served.adjustments.some((a) => a.name === "over_concentrated"), { model: served.model, adj: served.adjustments });
    check("Candidate: asked for by version, it applies its own rule and says so",
      cand.model === EVALUABLE_MODEL_VERSIONS[1] && cand.adjustments.some((a) => a.name === "over_concentrated"), { model: cand.model, adj: cand.adjustments });
    check("Candidate: the exact share is not serialised: payload keys are the same under both versions",
      JSON.stringify(Object.keys(served.pillars.portfolio_health)) === JSON.stringify(Object.keys(cand.pillars.portfolio_health)) &&
      !/Bp|bp"/.test(JSON.stringify(cand)), Object.keys(cand.pillars.portfolio_health));
    let refused = false;
    try { await computeWalletScore(envAged(400), WALLET, w(), { model: "2099.01" }); } catch (e) { refused = e instanceof TypeError; }
    check("Candidate: an unknown model version is refused, never scored", refused);
  }
  {
    // Expired-input exclusion (#146, owner decision 2026-12-19): candidate
    // 2026.12 only. A wallet with no concentration difference, so both
    // versions agree when every input is in budget.
    const CAND = "2026.12";
    const { DATASETS } = await import("../worker/lib/freshness.js");
    const iso = (t) => new Date(t).toISOString();
    const G = DATASETS.governance_votes, P = DATASETS.price_observation, S = DATASETS.supply_observation;
    const expired = (d) => iso(NOW - d.withhold_after_ms - 1);
    votes = 5;
    const w = () => ({ portfolio: portfolio(1000, [400, 300, 300], 3), defiByChain: [lending(2.5), liquidity(1, { lpValuedCount: 1, lpValueUsd: 500 })] });
    const base11 = await computeWalletScore(envAged(400), WALLET, w());
    const base12 = await computeWalletScore(envAged(400), WALLET, w(), { model: CAND });
    const sig = (r) => JSON.stringify([r.scored, r.score, r.score_band, r.coverage, r.raw_h_s, r.adjustments, r.pillars]);
    check("Exclusion: the served version has no input_freshness field and ignores dated inputs",
      !("input_freshness" in base11) &&
      sig(await computeWalletScore(envAged(400), WALLET, w(), { inputs: [{ input: "g", pillar: "governance", dataset: "governance_votes", as_of: expired(G) }] })) === sig(base11),
      Object.keys(base11));
    check("Exclusion: with every input in budget the candidate scores as the served version (same score, coverage, pillars)",
      sig(base12) === sig(base11), { served: sig(base11), cand: sig(base12) });
    check("Exclusion: the candidate reports the live governance read as dated, the other real pillars as undated, nothing excluded",
      base12.input_freshness && base12.input_freshness.excluded.length === 0 && base12.input_freshness.stale.length === 0 &&
      same(base12.input_freshness.undated, ["loan_reliability", "portfolio_health", "liquidity_provision", "account_age"]), base12.input_freshness);

    const gx = await computeWalletScore(envAged(400), WALLET, w(), { model: CAND, inputs: [{ input: "governance_votes", pillar: "governance", dataset: "governance_votes", as_of: expired(G) }] });
    const gExpect = Math.max(300, Math.min(850, Math.round(300 + ((base12.raw_h_s + 0.10 * (50 - base12.pillars.governance.value)) / 100) * 550)
      + base12.adjustments.reduce((n, a) => n + a.delta, 0)));
    check("Exclusion: an expired governance input makes the pillar a neutral 50, drops coverage by 0.10 and rescores",
      gx.pillars.governance.real === false && gx.pillars.governance.value === 50 && gx.pillars.governance.excluded === "input_expired" &&
      gx.coverage === Number((base12.coverage - 0.10).toFixed(4)) && gx.score === gExpect &&
      gx.input_freshness.excluded.length === 1 && gx.input_freshness.excluded[0].reason === "input_expired",
      { score: gx.score, gExpect, cov: gx.coverage, ex: gx.input_freshness });

    const px = await computeWalletScore(envAged(400), WALLET, w(), { model: CAND, inputs: [{ input: "prices", pillar: "portfolio_health", dataset: "price_observation", as_of: expired(P) }] });
    check("Exclusion: an expired portfolio input removes the pillar and every adjustment that reads it (multichain), coverage -0.25",
      px.pillars.portfolio_health.real === false && !px.adjustments.some((a) => a.name === "multichain_user") &&
      base12.adjustments.some((a) => a.name === "multichain_user") && px.coverage === Number((base12.coverage - 0.25).toFixed(4)),
      { adj: px.adjustments, cov: px.coverage });
    {
      votes = 5;
      const conc = () => ({ portfolio: portfolio(1000, split(1000, 900), 1), defiByChain: [lending(1.6)] });
      const c0 = await computeWalletScore(envAged(400), WALLET, conc(), { model: CAND });
      const c1 = await computeWalletScore(envAged(400), WALLET, conc(), { model: CAND, inputs: [{ input: "prices", pillar: "portfolio_health", dataset: "price_observation", as_of: expired(P) }] });
      check("Exclusion: the concentration penalty does not fire on an excluded portfolio",
        c0.adjustments.some((a) => a.name === "over_concentrated") && !c1.adjustments.some((a) => a.name === "over_concentrated"), { c0: c0.adjustments, c1: c1.adjustments });
    }
    const loans = await computeWalletScore(envAged(400), WALLET, w(), { model: CAND, inputs: [{ input: "positions", pillar: "loan_reliability", dataset: "supply_observation", as_of: expired(S) }] });
    check("Exclusion: an excluded loan input removes the health-factor adjustments",
      base12.adjustments.some((a) => a.name === "aave_safe_lender") && !loans.adjustments.some((a) => /aave_safe_lender|liquidation_risk/.test(a.name)), loans.adjustments);

    // Every chain input expired, Snapshot down and the age served from the
    // cache: nothing usable answered, so the honest-score gate must withhold.
    // The same chain pillars in budget score (the gate reads the pillars after
    // exclusion, not before).
    const allChain = ["loan_reliability", "portfolio_health", "liquidity_provision"].map((pillar) => ({ input: pillar, pillar, dataset: "supply_observation", as_of: expired(S) }));
    {
      const savedFetch = globalThis.fetch;
      globalThis.fetch = async () => new Response("down", { status: 503 });
      const live = await computeWalletScore(envAged(400), WALLET, w(), { model: CAND });
      const gate = await computeWalletScore(envAged(400), WALLET, w(), { model: CAND, inputs: allChain });
      globalThis.fetch = savedFetch;
      check("Exclusion: with every chain input expired and nothing else live, the gate withholds (data_unavailable) and lists the exclusions",
        live.scored === true && gate.scored === false && gate.score === null && gate.reason === "data_unavailable" &&
        gate.input_freshness.excluded.length === 3, { live: live.scored, scored: gate.scored, reason: gate.reason });
    }

    const st = await computeWalletScore(envAged(400), WALLET, w(), { model: CAND, inputs: [{ input: "prices", pillar: "portfolio_health", dataset: "price_observation", as_of: iso(NOW - P.stale_after_ms - 1) }] });
    check("Exclusion: a stale input is kept (same score) and listed as stale",
      st.score === base12.score && st.input_freshness.stale.length === 1 && st.input_freshness.excluded.length === 0, st.input_freshness);
    const nd = await computeWalletScore(envAged(400), WALLET, w(), { model: CAND, inputs: [{ input: "prices", pillar: "portfolio_health", dataset: "price_observation" }] });
    check("Exclusion: a passed input with no as_of is excluded as unknown-age, never assumed fresh",
      nd.pillars.portfolio_health.real === false && nd.input_freshness.excluded[0]?.reason === "input_age_unknown", nd.input_freshness);
    const fut = await computeWalletScore(envAged(400), WALLET, w(), { model: CAND, inputs: [{ input: "prices", pillar: "portfolio_health", dataset: "price_observation", as_of: iso(NOW + 24 * 3600e3) }] });
    check("Exclusion: an input dated in the future is excluded as invalid-age", fut.input_freshness.excluded[0]?.reason === "input_age_invalid", fut.input_freshness);
    const throwsT = async (inputs, re) => { try { await computeWalletScore(envAged(400), WALLET, w(), { model: CAND, inputs }); return false; } catch (e) { return re.test(String(e.message)); } };
    check("Exclusion: an input for an unknown pillar is refused", await throwsT([{ input: "x", pillar: "nope", dataset: "price_observation", as_of: iso(NOW) }], /unknown pillar/));
    check("Exclusion: an input naming an unregistered dataset is refused (budget-unset), never fresh", await throwsT([{ input: "x", pillar: "governance", dataset: "nope", as_of: iso(NOW) }], /budget-unset/));
    check("Exclusion: a non-object input is refused", await throwsT([null], /must be an object/));
    check("Exclusion: pillar keys are unchanged between versions for every pillar in budget",
      Object.keys(base11.pillars).every((k) => same(Object.keys(base11.pillars[k]), Object.keys(base12.pillars[k]))));

    {
      // Tokens held but the portfolio input expired, no positions, zero votes
      // and no explorer key: nothing left is a footprint, so the wallet is
      // withheld rather than scored from placeholders.
      votes = 0;
      const tok = () => ({ portfolio: portfolio(1000, [1000], 1), defiByChain: [] });
      const kept = await computeWalletScore({}, WALLET, tok(), { model: CAND });
      const gone = await computeWalletScore({}, WALLET, tok(), { model: CAND, inputs: [{ input: "prices", pillar: "portfolio_health", dataset: "price_observation", as_of: expired(P) }] });
      votes = 5;
      check("Exclusion: an excluded portfolio is not a footprint (tokens alone do not make the wallet scoreable)",
        kept.scored === true && gone.scored === false, { kept: kept.scored, gone: gone.scored, reason: gone.reason });
    }
    // A Snapshot outage: governance is neither dated nor undated (not real).
    const savedFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("down", { status: 503 });
    const down = await computeWalletScore(envAged(400), WALLET, w(), { model: CAND });
    globalThis.fetch = savedFetch;
    check("Exclusion: a failed governance read is not dated and not listed as undated",
      down.pillars.governance.real === false && !down.input_freshness.undated.includes("governance") && down.input_freshness.excluded.length === 0, down.input_freshness);
  }
  for (const v of EVALUABLE_MODEL_VERSIONS.filter((v) => v !== SCORE_MODEL_VERSION)) {
    const t = TABLES.score_model?.[v];
    check(`Candidate ${v}: ${FIXTURE} has its score_model table`, !!t, { tables: Object.keys(TABLES.score_model || {}) });
    await ladders(t, `${v} `);
    await composite(t, v, `Composite: ${v}`);
    if (t) allRead("score_model", t, ["pillar_weights", "composite"]);
  }
  allRead("score_model", model, ["pillar_weights", "composite"]);

  /* ---------- asset-risk reference bands ---------- */
  // No version constant: the reference table is provisional. Its rows were
  // reviewed for the effective_from recorded beside them.
  const asset = TABLES.asset_reference_bands || {};
  const assetCurrent = "effective_from" in asset && asset.effective_from === REFERENCE_BANDS.effective_from;
  check(`Model version: ${FIXTURE} asset_reference_bands rows are for REFERENCE_BANDS effective_from ${JSON.stringify(REFERENCE_BANDS.effective_from)}`,
    assetCurrent, { table: asset.effective_from, code: REFERENCE_BANDS.effective_from, fix: "review the rows and record the new effective_from in the same change" });
  await ladder("Asset band", assetCurrent ? asset : null, "severity", (severity) => bandFor(severity));
  allRead("asset_reference_bands", assetCurrent ? asset : null, ["effective_from"]);

  /* ---------- freshness budgets ---------- */
  const budgets = tableFor("freshness_registry", "FRESHNESS_REGISTRY_VERSION", FRESHNESS_REGISTRY_VERSION);
  const aged = (dataset) => (age) => freshness(dataset, NOW - age, NOW).freshness;
  await ladder("Quote age", budgets, "price_observation_age_ms", aged("price_observation"));
  await ladder("Score age", budgets, "wallet_score_age_ms", aged("wallet_score"));
  await ladder("Vote age", budgets, "governance_votes_age_ms", aged("governance_votes"));
  allRead("freshness_registry", budgets);

  /* ---------- alert rule state ---------- */
  const alerts = tableFor("alert_state", "ALERT_STATE_VERSION", ALERT_STATE_VERSION);
  const events = (rule, values) => replay(rule, values.map((value, i) => ({ value, at: NOW + 60000 * i, status: "observed" })))
    .events.map((e) => e.type);
  await ladder("Alarm HF", alerts, "alarm", (hf) => events(alerts.rule, [hf]).includes(EVENT.BREACHED));
  await ladder("Clear HF", alerts, "clear", (hf) => events(alerts.rule, [1.4, hf]).includes(EVENT.CLEARED));
  // The other direction: the same two comparisons take their other branch.
  await ladder("Alarm above", alerts, "alarm_above", (v) => events(alerts.rule_above, [v]).includes(EVENT.BREACHED));
  await ladder("Clear above", alerts, "clear_above", (v) => events(alerts.rule_above, [110, v]).includes(EVENT.CLEARED));
  // No parameters: the rule's default delta.
  await ladder("Score change", alerts, "score_change_default",
    (points) => events({ id: "sc", kind: "score_change" }, [700, 700 + points]).includes(EVENT.CHANGED));
  allRead("alert_state", alerts, ["rule", "rule_above"]);
} finally {
  globalThis.fetch = realFetch;
  Date.now = realNow;
}

/* ---------- frozen tables (#592, owner decision 2026-12-16) ---------- */
// Versions compare as dotted numbers (2026.11 < 2026.12, 1 < 2). A candidate
// newer than the served version is not published and needs no hash yet.
const newerOrSame = (v, code) => {
  const a = String(v).split(".").map(Number), b = String(code).split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return true;
};
// A published version's table never changes. Every table with a recorded hash
// must still match it, and every version older than the one the code declares
// must have one: an old version cannot be edited, and a table cannot be
// replaced under the current version's number once its successor exists.
{
  const current = { score_model: SCORE_MODEL_VERSION, freshness_registry: FRESHNESS_REGISTRY_VERSION, alert_state: ALERT_STATE_VERSION };
  for (const [section, code] of Object.entries(current)) {
    const recorded = BOUNDARY_TABLE_SHA256[section] || {};
    const versions = Object.keys(TABLES[section] || {}).filter((v) => !v.startsWith("$"));
    for (const v of versions) {
      const got = boundaryTableHash(TABLES[section][v]);
      if (recorded[v]) {
        check(`Frozen table: ${section} ${v} matches its recorded sha256`, got === recorded[v],
          { recorded: recorded[v], now: got, fix: "a changed table is a new version: restore this one and add the next" });
      } else {
        check(`Frozen table: ${section} ${v} is not older than the code's version without a recorded sha256`, newerOrSame(v, code),
          { version: v, code, now: got, fix: "record this hash in BOUNDARY_TABLE_SHA256 (worker/lib/model-registry.js)" });
      }
    }
    check(`Frozen table: every recorded ${section} version still has its table`, Object.keys(recorded).every((v) => versions.includes(v)),
      { recorded: Object.keys(recorded), tables: versions });
  }
  check("Frozen table: comment keys do not count toward the hash",
    boundaryTableHash({ $comment: "a", rows: [[1, "x"]] }) === boundaryTableHash({ $comment: "b", rows: [[1, "x"]] }) &&
    boundaryTableHash({ rows: [[1, "x"]] }) !== boundaryTableHash({ rows: [[1, "y"]] }));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} score-boundaries checks passed`);
process.exit(failed.length ? 1 : 0);
