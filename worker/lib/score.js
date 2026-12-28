// worker/lib/score.js
// ----------------------------------------------------------------------------
// Multi-chain wallet credit score (300–850).
//
// Composes the outputs of T3 (portfolio) + T4 (defi, nfts) into 5 named
// pillars, each tagged `real: true/false` so the dashboard can be honest
// about coverage. A pillar with `real: false` falls back to a neutral 50,
// never a fabricated number.
//
// This is the multi-chain successor to the Eth-only `handleHealthScore` in
// worker/index.js. The legacy endpoint is kept untouched for backward compat
// (front-end's dashboard.js + health-score.js still call it); /api/wallet-score
// is the new path the SPA (T7) will move to.
//
// Pillars (weights sum to 1.0):
//   loan_reliability     0.35   Aave/Spark HF + Compound- and Morpho-derived HF
//   portfolio_health     0.25   Diversification (top-N concentration) + size
//   liquidity_provision  0.15   USD value of live Uni V3 liquidity (count as fallback)
//   governance           0.10   Snapshot vote count
//   account_age          0.15   Oldest first-tx age across Tier-1 chains
//
// Bonuses/penalties:
//   +50  if any chain has Aave HF > 2.0 (proven safe lender)
//   +30  if portfolio is on >=3 chains (multichain user)
//   -150 if any Aave HF < 1.0 (active liquidation risk)
//   -50  if single-protocol concentration > 80%
// ----------------------------------------------------------------------------

import { scoringFetch } from "./scoring-fetch.js";
import { CHAINS } from './chains.js';
import { getAllDeFiPositions } from './defi.js';
import { ethCall, abiEncodeSingleAddr, abiHexWord, getFirstTxTimestamps, isTxTime } from './providers.js';
// Circular with score-freshness.js (it imports coverageOf from here). Both
// sides only call each other's hoisted functions at run time, never while the
// modules load, so the cycle is safe.
import { excludeExpiredInputs } from './score-freshness.js';
import { failedInputs } from './score-inputs.js';
import { healthText } from './health-text.js';

// =============================================================================
// Score bands — the single source of truth for the 300–850 → label mapping.
//
// This used to be redeclared inline wherever a band was needed, and the
// copies drifted: worker/handlers/badge.js and the legacy handleHealthScore
// in worker/index.js matched this file (720/660/580), but the *dashboard* —
// assets/js/dashboard.js's bandFor() and assets/js/defi-onchain.js's
// preliminaryScore() — used 750/670/580, and the landing page's static gauge
// legend and its animating JS each stated a third and fourth set (740/670
// and 670/580 with a "Great" label instead of "Excellent"). The same wallet
// could show "Good" on its badge and "Excellent" on its dashboard depending
// on which of these four copies answered.
//
// Fix: this array is the only place a threshold is allowed to be a literal.
// Every other surface — worker/handlers/badge.js, assets/js/dashboard.js,
// assets/js/defi-onchain.js, assets/js/landing.js, index.html's gauge legend
// — either imports BANDS (server-side) or mirrors it verbatim with a comment
// pointing back here (browser-side, where there's no bundler to import
// across). If you change a threshold, this is the only edit that matters;
// everywhere else is a copy that must be kept byte-identical to it.
//
// Ordered highest floor first so bandForScore can return on first match.
// The scoring model's version. Bump this whenever a change would move an
// existing wallet's score without its on-chain position changing — new or
// reweighted pillars, changed banding, new adjustments, a new data source
// feeding an existing pillar. Do NOT bump it for bug fixes that only affect
// which wallets can be scored at all, or for refactors.
//
// It is stamped into every score payload and persisted alongside every
// health_scores row, so a trend line spanning a model change can say so
// instead of presenting the discontinuity as if the wallet had moved.
// Format is YYYY.MM of the release that introduced the model.
export const SCORE_MODEL_VERSION = '2026.11';

// The candidate next version (#760, owner decision 2026-12-16). It differs
// from 2026.11 in one rule: the -50 `over_concentrated` adjustment compares the
// exact largest-holding share, the same comparison the portfolio pillar bands
// on, instead of the share rounded to three decimals. Under 2026.11 a holding
// of 80.04% takes the lower pillar value but escapes the penalty.
//
// It is not served. Production scores stay on SCORE_MODEL_VERSION until the
// candidate passes change control (#185: registration, approved review, shadow
// run, canary plan, promotion); promotion then sets SCORE_MODEL_VERSION to it.
// Until then it is evaluated only when asked for: computeWalletScore(..., { model }).
export const CANDIDATE_MODEL_VERSION = '2026.12';
export const EVALUABLE_MODEL_VERSIONS = Object.freeze([SCORE_MODEL_VERSION, CANDIDATE_MODEL_VERSION]);

// Whether a version leaves out inputs that are past their withhold budget
// (#146, owner decision 2026-12-19: candidate 2026.12, not served).
//
// Under 2026.12 every dated input goes through excludeExpiredInputs()
// (worker/lib/score-freshness.js) before the gate, the composite, the
// adjustments and coverage. An input that freshness() does not call usable
// turns its pillar into a neutral placeholder (`real: false`, value 50): it
// contributes no weight to coverage, and no adjustment reads it. A stale input
// is kept and reported.
//
// Dated inputs:
//   - governance: the Snapshot read made by this call, dated at the read
//     (dataset governance_votes).
//   - Any `inputs` the caller passes ({ input, pillar, dataset, as_of }), for
//     callers that score from stored observations.
// The other pillars have no observation time yet, and they are reported as
// `undated`, not excluded. Their sources are read live by this call (portfolio
// and DeFi positions), or they are an immutable fact (the first-transaction
// time). Treating undated as expired would turn every score into
// placeholders.
//
// The report is the top-level `input_freshness` field, present only for a
// version that applies the rule. Pillar objects keep their shape.
const EXCLUDES_EXPIRED_INPUTS = Object.freeze({ '2026.11': false, '2026.12': true });
const PILLAR_KEYS = Object.freeze(['loan_reliability', 'portfolio_health', 'liquidity_provision', 'governance', 'account_age']);

// Whether the concentration penalty applies, per version.
const OVER_CONCENTRATED = Object.freeze({
  // 2026.11: the reported share, rounded to three decimals (80.04% -> 0.8: no penalty).
  '2026.11': (ph) => ph.topPositionShare != null && ph.topPositionShare > 0.80,
  // 2026.12: the exact share in basis points (1e-6 bp resolution, so float
  // noise cannot decide a boundary): above 8000 bp (80.00%) applies, exactly
  // 8000 bp does not. 80.004% is 8000.4 bp and applies, like the pillar band.
  '2026.12': (ph) => Number.isFinite(ph[EXACT_TOP_BP]) && ph[EXACT_TOP_BP] > 8000,
});

export const BANDS = [
  { key: 'excellent', label: 'Excellent', floor: 720 },
  { key: 'good',      label: 'Good',      floor: 660 },
  { key: 'fair',      label: 'Fair',      floor: 580 },
  { key: 'poor',      label: 'Poor',      floor: 300 },
];

// Weight of each pillar in the composite, and the single source for both the
// coverage calculation and the weights published in the payload.
export const PILLAR_WEIGHTS = {
  loan_reliability:    0.35,
  portfolio_health:    0.25,
  liquidity_provision: 0.15,
  governance:          0.10,
  account_age:         0.15,
};

/**
 * What each pillar below reads: the field its function works with, the line the breakdown
 * dialog (assets/js/score-breakdown.js) prints for it, and the words that stand
 * for it in a sentence. The dialog may name nothing else for a pillar:
 * test/wallet-score-inputs.mjs compares this with the functions and the dialog.
 */
export const PILLAR_INPUTS = {
  loan_reliability: {
    lowestHealthFactor: { line: 'Lowest health factor across every protocol and chain read', words: ['health factor'] },
    totalCollateralUsd: { line: 'Collateral supplied', words: ['collateral', 'lending'] },
    totalDebtUsd:       { line: 'Debt owed', words: ['debt', 'loan', 'borrow'] },
  },
  portfolio_health: {
    topPositionShare: { line: 'Share of the largest position', words: ['largest position', 'position above'] },
    totalUsd:         { line: 'Total value (USD)', words: ['in total', 'balances'] },
    activeChains:     { line: 'Number of chains with a balance', words: ['chain'] },
  },
  liquidity_provision: {
    lpValueUsd:   { line: 'Value of the live positions (USD)', words: ['uniswap', 'liquidity'] },
    lpCount:      { line: 'Number of live positions, scored only when no value is known', words: ['number of positions', 'closed position'] },
    chainsWithLp: { line: 'Number of chains with a live position', words: ['chain'] },
  },
  governance: {
    voteCount:  { line: 'Number of Snapshot votes, up to 1,000', words: ['vote', 'snapshot'] },
    uniqueDaos: { line: 'Number of distinct DAOs, which is shown but not scored', words: ['dao'] },
  },
  account_age: {
    firstTxAt:      { line: 'Date of the earliest first transaction found on any scored chain', words: ['first transaction', 'age'] },
    firstTxChain:   { line: 'Which chain that transaction was on', words: ['chain'] },
    chainsAnswered: { line: 'How many chains answered the lookup', words: [] },
  },
};

/**
 * How much of a score rests on data we actually observed: the summed weight
 * of the pillars backed by real data. 1.0 means every pillar was answered;
 * 0.5 means half the score is a neutral placeholder.
 *
 * The rounding is not cosmetic. Of the 32 possible real/estimated
 * combinations exactly one drifts in binary floating point —
 * loan_reliability + governance sums to 0.44999999999999996 — and without
 * the guard that wallet's dashboard would read "45.000000000000004% live
 * data" after the percentage conversion.
 */
export function coverageOf(pillars) {
  let sum = 0;
  for (const [key, weight] of Object.entries(PILLAR_WEIGHTS)) {
    if (pillars && pillars[key] && pillars[key].real) sum += weight;
  }
  return Number(sum.toFixed(4));
}

export function bandForScore(score) {
  for (const b of BANDS) {
    if (score >= b.floor) return b.key;
  }
  return BANDS[BANDS.length - 1].key;
}

// Re-implemented from worker/index.js so the legacy handleHealthScore stays
// untouched. Callers pass { from, to, perpage, sort } to the providers
// layer if they want to use the existing fetcher; we use direct provider
// helpers here for the multi-chain version.

// =============================================================================
// Pillar 1: Loan reliability — Aave V3 health factor + debt utilization.
// =============================================================================

// Chain names in a sentence: "Base", "Base and Polygon", "Optimism, Base and Polygon".
const chainList = (names) => [...new Set(names.filter(Boolean))].join(', ').replace(/, ([^,]*)$/, ' and $1');

const LENDERS = new Set(['aave-v3', 'spark', 'compound-v3', 'morpho-blue']);

export function pillarLoanReliability(defiByChain) {
  // Score the riskiest lending position the wallet holds anywhere, across
  // both supported lenders. A wallet that is comfortable on four chains and
  // about to be liquidated on a fifth is a liquidation risk.
  //
  // Aave reports a health factor directly. Compound V3 has no healthFactor()
  // view, but lib/defi.js derives one on the same definition (risk-adjusted
  // collateral / debt) from Comet's per-asset balances, price feeds, and
  // liquidation collateral factors — so both protocols land on one scale and
  // share the bands below.
  let lowestHf = null;
  let lowestHfProtocol = null;
  let totalCollateral = 0;
  let totalDebt = 0;
  let hasAnyPosition = false;
  // Debt we can see but cannot assess: a Comet borrow whose collateral read
  // failed. Scoring it as if it were safe would be a guess in the wallet's
  // favour; scoring it as liquidatable would be a guess against it.
  let unassessableDebt = 0;
  // Debt held in a position whose price was not observed (#189): it exists,
  // so the wallet is a borrower, but it has no USD amount to add.
  let unpricedDebtPositions = 0;
  // Morpho debt with no readable price or market state. Never "no outstanding debt".
  let unassessedMorpho = 0;
  const seen = new Set();

  const noteHf = (hf, label) => {
    if (typeof hf !== 'number' || !Number.isFinite(hf)) return;
    if (lowestHf == null || hf < lowestHf) { lowestHf = hf; lowestHfProtocol = label; }
  };

  // Spark is an Aave V3 fork whose Pool reports the same health factor with
  // the same semantics, so both flow through the identical branch — only the
  // label differs.
  const AAVE_STYLE = { 'aave-v3': 'Aave V3', 'spark': 'Spark' };

  for (const c of defiByChain) {
    for (const p of c.protocols || []) {
      if (AAVE_STYLE[p.protocol] && p.hasPosition) {
        hasAnyPosition = true;
        seen.add(AAVE_STYLE[p.protocol]);
        totalCollateral += p.collateralUsd || 0;
        totalDebt       += p.debtUsd || 0;
        noteHf(p.healthFactor, AAVE_STYLE[p.protocol]);
      } else if (p.protocol === 'morpho-blue' && p.hasPosition) {
        // Morpho Blue is a set of ISOLATED markets, so there is no
        // account-level health factor to read. lib/morpho.js derives one per
        // market on the same definition Aave publishes (risk-adjusted
        // collateral over debt) and reports the riskiest, which is what this
        // pillar bands — so it lands on the same scale with no conversion.
        hasAnyPosition = true;
        seen.add('Morpho Blue');
        noteHf(p.healthFactor, 'Morpho Blue');
        // The reader reports a position only for a debt. Without a health factor it is a borrower we cannot assess.
        if (p.healthFactor == null) unassessedMorpho += 1;
      } else if (p.protocol === 'compound-v3' && p.hasPosition) {
        hasAnyPosition = true;
        seen.add('Compound V3');
        // Comet's base-asset supply is a lending position, not collateral for
        // it — collateral is a separate slot, read only when there is a borrow.
        totalCollateral += (p.supplyUsd || 0) + (p.collateralUsd || 0);
        totalDebt       += p.borrowUsd || 0;
        if (p.priced === false && (p.borrowAmount || 0) > 0) {
          unpricedDebtPositions += 1;
          if (typeof p.healthFactor === 'number' && Number.isFinite(p.healthFactor)) noteHf(p.healthFactor, 'Compound V3');
        } else if ((p.borrowUsd || 0) > 0) {
          if (typeof p.healthFactor === 'number' && Number.isFinite(p.healthFactor)) {
            noteHf(p.healthFactor, 'Compound V3');
          } else {
            unassessableDebt += p.borrowUsd || 0;
          }
        }
      }
    }
  }

  const protocols = [...seen];
  const named = protocols.length ? protocols.join(' + ') : 'Aave V3, Spark, Compound V3 or Morpho Blue';
  // "None found" is only said of reads that answered.
  const lenders = defiByChain.flatMap((c) => (c.protocols || []).filter((p) => LENDERS.has(p.protocol)));
  const noAnswer = (p) => Boolean(p.error || p.readFailed);
  const unread = chainList(defiByChain.filter((c) => c.error || (c.protocols || []).some((p) => LENDERS.has(p.protocol) && noAnswer(p))).map((c) => c.chainName || c.chain));

  if (!hasAnyPosition) {
    return { real: false, value: 50, lowestHealthFactor: null, totalCollateralUsd: 0, totalDebtUsd: 0,
             protocols: [],
             rationale: !unread ? 'No Aave V3, Spark, Compound V3 or Morpho Blue positions found across any chain — neutral score.'
               : lenders.some((p) => !noAnswer(p) && !p.unknown && p.deployed !== false)
                 ? `No Aave V3, Spark, Compound V3 or Morpho Blue positions found where they could be read; not every position on ${unread} could be read — neutral score.`
                 : `Aave V3, Spark, Compound V3 and Morpho Blue positions on ${unread} could not be read — neutral score.` };
  }
  // No debt? Wallet is supplying as a saver — that's a positive signal but
  // not as informative as a successfully managed leveraged position.
  //
  // `totalDebt` is a USD sum, and not every reader can produce one: Morpho
  // Blue's markets are isolated and priced by per-market oracles, so its
  // reader reports a health factor without a USD debt figure. A health factor
  // only EXISTS where there is debt — every reader returns null for a
  // debt-free position — so an observed HF is proof of borrowing even when
  // the dollar amount is unknown. Testing USD alone would file a leveraged
  // Morpho borrower as a debt-free saver and hand them an 80.
  if (totalDebt === 0 && lowestHf == null && unpricedDebtPositions === 0 && unassessedMorpho === 0) {
    return { real: true, value: 80, lowestHealthFactor: null, totalCollateralUsd: totalCollateral,
             totalDebtUsd: 0, protocols,
             rationale: unread ? `${named} supplier; no debt found where it could be read. Not every position on ${unread} could be read.`
               : `${named} supplier with no outstanding debt.` };
  }

  const utilization = totalCollateral > 0 ? totalDebt / totalCollateral : null;

  // Borrowing, but every borrow's backing was unreadable — we know there is
  // debt and nothing about how well it is covered. Neutral, and say so.
  if (lowestHf == null) {
    return {
      real: true, value: 50, lowestHealthFactor: null,
      totalCollateralUsd: totalCollateral, totalDebtUsd: totalDebt,
      utilization, unassessableDebtUsd: unassessableDebt, unpricedDebtPositions, protocols,
      rationale: unpricedDebtPositions
        ? `${named} borrower, but the borrowed asset's price could not be observed — neutral score.`
        : `${named} borrower, but the collateral backing the debt could not be read — neutral score.`,
    };
  }

  // Map health factor to score band (Aave HF semantics: <1 liquidatable,
  // 1-1.5 risky, 1.5-2 caution, >2 safe). 100 best possible, 0 worst.
  let value;
  if (lowestHf < 1)          value = 0;
  else if (lowestHf < 1.25)  value = 20;
  else if (lowestHf < 1.5)   value = 40;
  else if (lowestHf < 2)     value = 65;
  else if (lowestHf < 3)     value = 85;
  else                        value = 95;

  let rationale = `Lowest health factor across ${named}: ${healthText(lowestHf)}`;
  rationale += lowestHfProtocol ? ` (${lowestHfProtocol}).` : '.';
  if (unassessableDebt > 0) {
    rationale += ` $${Math.round(unassessableDebt).toLocaleString()} of Compound debt had unreadable collateral and is excluded from the health factor.`;
  }
  if (unpricedDebtPositions > 0) {
    rationale += ` ${unpricedDebtPositions} Compound debt position${unpricedDebtPositions === 1 ? '' : 's'} could not be priced and ${unpricedDebtPositions === 1 ? 'is' : 'are'} not in the USD totals.`;
  }

  return {
    real: true, value, lowestHealthFactor: lowestHf, lowestHealthFactorProtocol: lowestHfProtocol,
    totalCollateralUsd: totalCollateral, totalDebtUsd: totalDebt,
    utilization: utilization != null ? utilization : 0,
    unassessableDebtUsd: unassessableDebt,
    unpricedDebtPositions,
    protocols,
    rationale,
  };
}

// =============================================================================
// Pillar 2: Portfolio health — diversification + size.
// =============================================================================

const EXACT_TOP_BP = Symbol('topPositionShareBp');

// Why there is no value to score: nothing held, nothing read, or nothing priced.
function emptyPortfolioText(portfolio) {
  if (!portfolio || !portfolio.success) return 'Token balances could not be read — neutral score.';
  const chains = portfolio.chains || [], failed = chains.filter((c) => c.errors && c.errors.length), unread = chainList(failed.map((c) => c.chainName || c.chain));
  const unpriced = chains.some((c) => (c.tokens || []).some((t) => t.priceStatus === 'unpriced'));
  if (unpriced) return `Tokens found, but no price for them could be read${unread && `; not every balance on ${unread} could be read`} — neutral score.`;
  if (!unread) return 'No portfolio value detected — neutral score.';
  return failed.length === chains.length ? `Token balances on ${unread} could not be read in full — neutral score.`
    : `No portfolio value detected where balances could be read; not every balance on ${unread} could be read — neutral score.`;
}

export function pillarPortfolioHealth(portfolio) {
  if (!portfolio || !portfolio.success || (portfolio.portfolioFiat || 0) === 0) {
    return { real: false, value: 50, totalUsd: 0, activeChains: 0,
             rationale: emptyPortfolioText(portfolio) };
  }
  const total = portfolio.portfolioFiat;
  const activeChains = portfolio.activeChains || 0;
  // Concentration = largest single-position share of portfolio. A wallet
  // with everything in one token is more fragile than one spread across 10.
  let positions = [];
  for (const c of (portfolio.chains || [])) {
    for (const t of (c.tokens || [])) {
      if (t.valueFiat > 0) positions.push(t.valueFiat);
    }
  }
  positions.sort((a, b) => b - a);
  const topShare = positions.length ? positions[0] / total : 1;
  const top3Share = positions.slice(0, 3).reduce((s, v) => s + v, 0) / total;

  // Diversification score: lower top-position share = better.
  let diversityScore;
  if (topShare > 0.95)      diversityScore = 20;
  else if (topShare > 0.80) diversityScore = 45;
  else if (topShare > 0.60) diversityScore = 65;
  else if (topShare > 0.40) diversityScore = 80;
  else                       diversityScore = 95;

  // Size score: portfolio depth signals real engagement (not a burner).
  // Caps at $10k+ since the goal is to detect "real user", not whales.
  let sizeScore;
  if (total < 50)       sizeScore = 10;
  else if (total < 250) sizeScore = 35;
  else if (total < 1000) sizeScore = 60;
  else if (total < 10000) sizeScore = 80;
  else                    sizeScore = 95;

  // Multichain bonus: a wallet active on 3+ chains has demonstrated more
  // sophisticated DeFi usage than a single-chain wallet of the same value.
  const chainBonus = activeChains >= 3 ? 10 : activeChains >= 2 ? 5 : 0;

  const value = Math.min(100, Math.round(diversityScore * 0.5 + sizeScore * 0.5 + chainBonus));
  const out = {
    real: true, value, totalUsd: total, activeChains,
    topPositionShare: Number(topShare.toFixed(3)), top3Share: Number(top3Share.toFixed(3)),
    rationale: `$${Math.round(total).toLocaleString()} across ${activeChains} chain(s); top position ${Math.round(topShare*100)}% of portfolio.`,
  };
  // The exact share in basis points, for the 2026.12 concentration rule. Not
  // enumerable, so payloads and stored rows keep their shape. Rounded to the
  // nearest 1e-6 bp, so a share computed as 0.8000000000000002 is 8000.
  Object.defineProperty(out, EXACT_TOP_BP, { value: Math.round(topShare * 1e10) / 1e6, enumerable: false });
  return out;
}

// =============================================================================
// Pillar 3: Liquidity provision — Uni V3 LP NFT count summed across chains.
// =============================================================================

// Compact USD for rationales: "$1.2M", "$48K", "$720". Rationales are read by
// people and fed to the AI explainer, so precision past three significant
// figures is noise.
function fmtUsd(n) {
  if (!Number.isFinite(n)) return '$0';
  const abs = Math.abs(n);
  if (abs >= 1e9) return `$${(n / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `$${Math.round(n / 1e3)}K`;
  return `$${Math.round(n)}`;
}

export function pillarLiquidityProvision(defiByChain) {
  // lpCount is the number of position NFTs the wallet holds, which over-counts
  // real LP activity: Uniswap V3 does not burn the token when a position is
  // fully withdrawn, so a wallet that closed ten positions still holds ten
  // NFTs. activeLpCount (liquidity > 0) is the honest number and is preferred
  // wherever the reader could resolve it.
  let totalLpCount = 0;
  let chainsWithLp = 0;
  let verified = false;      // at least one chain resolved live positions
  let unverified = false;    // at least one chain could only give a raw count
  let truncated = false;
  let heldNfts = 0;
  // Deployed capital, where we could resolve it. Counting positions treats a
  // wallet with twenty dust NFTs as a bigger liquidity provider than one with
  // a single seven-figure position; value is the honest signal.
  let totalValueUsd = 0;
  let valuedPositions = 0;
  let unvaluedPositions = 0;
  const notChecked = [];     // chains whose Uniswap contracts the reader leaves out
  const notRead = [];        // chains that gave no answer about the number of positions
  let answered = false;

  for (const c of defiByChain) {
    if (c.error) notRead.push(c.chainName || c.chain);
    for (const p of c.protocols || []) {
      if (p.protocol !== 'uniswap-v3-lp') continue;
      if (p.reason === 'chain_not_scanned') { notChecked.push(c.chainName || c.chain || p.chain); continue; }
      if (p.error || p.lpCountFailed || p.lpCountUnread) notRead.push(c.chainName || c.chain || p.chain);
      else if (p.deployed !== false) answered = true;
      const resolved = p.activeLpCount != null;
      if (resolved) verified = true;
      const n = resolved ? p.activeLpCount : (p.lpCount || 0);
      if ((p.lpCount || 0) > 0) heldNfts += p.lpCount;
      if (!resolved && (p.lpCount || 0) > 0) unverified = true;
      if (p.lpCountTruncated) truncated = true;
      if (n > 0) {
        totalLpCount += n;
        chainsWithLp += 1;
      }
      if (typeof p.lpValueUsd === 'number') {
        totalValueUsd += p.lpValueUsd;
        valuedPositions += p.lpValuedCount || 0;
        unvaluedPositions += p.lpUnvaluedCount || 0;
      } else if (n > 0) {
        // Live positions we could not put a number on. Tracked separately so
        // the rationale can say the value is a floor.
        unvaluedPositions += n;
      }
    }
  }

  // "None found" must not be read as an answer about a chain nobody looked at.
  const limit = notChecked.length ? `${notChecked.join(' and ')} ${notChecked.length > 1 ? 'are' : 'is'} not checked yet` : '';
  // Nor about a chain that gave no answer.
  const unread = notRead.filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' and $1');

  if (totalLpCount === 0) {
    // Distinguish "holds NFTs but every one is closed" from "never provided
    // liquidity" — the first is an observation about a former LP.
    const rationale = verified && heldNfts > 0
      ? `${heldNfts} Uniswap V3 position NFT(s) held, but none ${truncated ? 'of those checked (the first 20 per chain) hold' : 'currently hold'} liquidity${unread && `; positions on ${unread} could not be read`}${limit && '; ' + limit} — neutral score.`
      : unread && !answered
        ? `Uniswap V3 LP positions on ${unread} could not be read${limit && '; ' + limit} — neutral score.`
        : `No Uniswap V3 LP positions found${unread && ` where they could be read; positions on ${unread} could not be read`}${limit && '; ' + limit} — neutral score.`;
    return { real: false, value: 50, lpCount: 0, activeLpCount: verified ? 0 : null,
             heldNftCount: heldNfts, chainsWithLp: 0, rationale };
  }

  // Prefer VALUE when we resolved any. Position count is a weak proxy — it
  // says how many times someone clicked "add liquidity", not how much capital
  // is at work — so it is the fallback, not the primary.
  let value;
  let basis;
  if (valuedPositions > 0) {
    basis = 'value';
    if (totalValueUsd >= 250000)     value = 95;   // market maker
    else if (totalValueUsd >= 50000) value = 85;
    else if (totalValueUsd >= 10000) value = 75;
    else if (totalValueUsd >= 1000)  value = 65;
    else if (totalValueUsd >= 100)   value = 55;   // real but small
    else                             value = 50;   // dust
  } else {
    basis = 'count';
    if (totalLpCount >= 20)     value = 95;
    else if (totalLpCount >= 5) value = 80;
    else if (totalLpCount >= 2) value = 65;
    else                         value = 50;
  }
  if (chainsWithLp >= 2) value = Math.min(100, value + 5);

  const noun = verified && !unverified ? 'live Uniswap V3 position' : 'Uniswap V3 LP position';
  let rationale = basis === 'value'
    ? `${fmtUsd(totalValueUsd)} of live Uniswap V3 liquidity across ${chainsWithLp} chain(s), ` +
      `in ${totalLpCount} ${noun}(s).`
    : `${totalLpCount} ${noun}(s) across ${chainsWithLp} chain(s).`;
  if (basis === 'count') {
    // Say plainly that the score rests on a count, so nobody reads it as a
    // statement about capital.
    rationale += ' Position values could not be resolved, so this is scored on position count.';
  } else if (unvaluedPositions > 0) {
    rationale += ` ${unvaluedPositions} further position(s) could not be priced, so the total is a floor.`;
  }
  if (verified && heldNfts > totalLpCount) {
    rationale += ` ${heldNfts - totalLpCount} further position NFT(s) hold no liquidity and were not counted.`;
  }
  if (unverified) {
    // Say so rather than implying the count is live positions.
    rationale += ' Counts on some chains are position NFTs held, which may include closed positions (no node to check them on).';
  }
  if (truncated) {
    rationale += ` Only the first ${20} positions per chain are checked, so this is a floor.`;
  }
  if (unread) rationale += ` Positions on ${unread} could not be read, so they are not counted.`;
  if (limit) rationale += ` ${limit}, so positions there are not counted.`;

  return { real: true, value, lpCount: totalLpCount,
           activeLpCount: verified ? totalLpCount : null,
           heldNftCount: heldNfts, chainsWithLp, verified, truncated, rationale };
}

// =============================================================================
// Pillar 4: Governance — Snapshot vote count.
// =============================================================================

const VOTE_PAGE = 1000;

export async function pillarGovernance(env, wallet) {
  const url = env.SNAPSHOT_API_URL || 'https://hub.snapshot.org/graphql';
  const query = `query($voter: String!) { votes(first: ${VOTE_PAGE}, where: { voter: $voter }) { id space { id } } }`;
  try {
    const res = await scoringFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { voter: wallet } }),
    });
    // A non-2xx answer is a failed read: it carries `error`, so failedInputs
    // marks the result partial and it is not persisted (#124). Without it an
    // HTTP 503 scored and stored as `observed`.
    if (!res.ok) return { real: false, value: 50, error: `http_${res.status}`, rationale: 'Snapshot API unavailable — neutral score.' };
    const j = await res.json();
    // Only a clean answer with an actual vote list is an observation. This
    // used to be `j?.data?.votes || []`, and Snapshot answers a failed query
    // with HTTP 200, an `errors` array and no `data` — so an outage read as
    // "this wallet has cast 0 votes": real=true at 30, which penalised the
    // wallet for the provider failing AND counted the pillar's weight toward
    // coverage. Errors with data alongside them are a partial answer; the list
    // may be missing votes, so it is not trusted either.
    const unreadable = (why) => ({
      real: false, value: 50, error: why,
      rationale: `Snapshot governance data unavailable (${why}) — neutral score.`,
    });
    if (Array.isArray(j?.errors) && j.errors.length) {
      const msg = String(j.errors[0]?.message || 'query error').slice(0, 80);
      return unreadable(j?.data?.votes ? `incomplete answer: ${msg}` : msg);
    }
    if (!Array.isArray(j?.data?.votes)) return unreadable('no vote list in the response');
    const votes = j.data.votes;
    const voteCount = votes.length;
    const uniqueDaos = new Set(votes.map((v) => v?.space?.id).filter(Boolean)).size;
    let value;
    if (voteCount === 0)        value = 30;
    else if (voteCount < 5)     value = 55;
    else if (voteCount < 25)    value = 75;
    else if (voteCount < 100)   value = 90;
    else                         value = 100;
    // The query asks for the first 1,000. A full page means at least that many,
    // not exactly — the band is the same (100), but the sentence should not
    // claim a count it never saw.
    const capped = voteCount >= VOTE_PAGE;
    return { real: true, value, voteCount, uniqueDaos, truncated: capped,
             rationale: capped
               ? `At least ${VOTE_PAGE.toLocaleString('en-US')} Snapshot votes across ${uniqueDaos}+ DAOs.`
               : `${voteCount} Snapshot votes across ${uniqueDaos} DAOs.` };
  } catch (e) {
    return { real: false, value: 50, error: String(e.message || e),
             rationale: 'Snapshot fetch failed — neutral score.' };
  }
}

// =============================================================================
// Pillar 5: Account age — age of the oldest first transaction across the
// Tier-1 chains, in days.
//
// This used to query Ethereum alone, which read an L2-native wallet as brand
// new: a two-year-old Base wallet scored 25/100 on a pillar worth 15% of the
// composite. Now every Tier-1 chain is queried in parallel (5 subrequests)
// and the oldest answer wins, so bridging to Ethereum later never resets a
// wallet's age.
//
// A chain that was not read may hold an older transaction. The date found on
// the others is then a lower bound, and without any date the age is unknown.
// The pillar says so and names those chains (`chainsUnread`).
// =============================================================================

function ageValue(ageDays) {
  if (ageDays < 30) return 25;
  if (ageDays < 180) return 50;
  if (ageDays < 365) return 70;
  if (ageDays < 1095) return 85;
  return 100;
}

// Display names in a sentence: "Base", "Base and Polygon", "Optimism, Base and Polygon".
function nameChains(ids) {
  const names = ids.map((id) => CHAINS.find((c) => c.id === id)?.name || id);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
}

// What was not read, as sentences to follow another one.
function unreadNote(chainsUnread) {
  const ids = (reason) => chainsUnread.filter((u) => u.reason === reason).map((u) => u.chain);
  const failed = ids('read_failed'), leftOut = ids('chain_not_scanned');
  return (failed.length ? ` No answer from ${nameChains(failed)}.` : '') +
    (leftOut.length ? ` ${nameChains(leftOut)} ${leftOut.length > 1 ? 'are' : 'is'} not checked.` : '');
}

// What one scan did not read, as "its balances on Base", and which of the four
// kinds are missing altogether. The sentence about an empty wallet may only
// say "no balances" where balances were read.
function unreadParts({ portfolio, defiByChain, governance, accountAge }) {
  const failed = failedInputs({ portfolio, defiByChain });
  const part = (input, scanned, words) => {
    const lost = [...new Set(failed.filter((f) => f.input === input).map((f) => f.chain))];
    if (!lost.length) return null;
    const all = lost.includes(null) || (scanned || []).every((c) => lost.includes(c.chain));
    return { all, text: all ? words : `${words} on ${nameChains(lost)}` };
  };
  const unread = (accountAge.chainsUnread || []).map((u) => u.chain);
  return {
    history: !accountAge.real && !accountAge.chainsAnswered ? { all: true, text: 'its transaction history' }
      : unread.length ? { all: false, text: `its transaction history on ${nameChains(unread)}` } : null,
    balances: part('portfolio', portfolio?.chains, 'its balances'),
    positions: part('defi', defiByChain, 'its DeFi positions'),
    votes: governance.real === false && governance.error ? { all: true, text: 'its governance votes' } : null,
  };
}

function withheldExplanation(reason, unread, accountAge) {
  const parts = Object.values(unread).filter(Boolean);
  const notRead = `Not read: ${parts.map((p) => p.text).join('; ')}.`;
  if (reason === 'data_unavailable') {
    return parts.length === 4 && parts.every((p) => p.all)
      ? 'None of our data sources responded for this wallet, so no score can ' +
        'be computed right now. Try again shortly.'
      : `Too little could be read for this wallet, so no score can be computed right now. ${notRead} Try again shortly.`;
  }
  if (!parts.length) {
    return 'This wallet has no on-chain footprint yet — no transactions, balances, ' +
      'DeFi positions, or governance votes were found on any scanned chain. ' +
      'A score would be meaningless; use the wallet and re-scan.';
  }
  const none = [['history', 'transactions'], ['balances', 'balances'], ['positions', 'DeFi positions'], ['votes', 'governance votes']]
    .filter(([key]) => !unread[key]?.all).map(([, words]) => words);
  const list = none.length > 2 ? `${none.slice(0, -1).join(', ')}, or ${none.at(-1)}` : none.join(' or ');
  // A chain that the explorer's plan leaves out is not read by a later scan either.
  const later = parts.length > 1 || !unread.history || accountAge.chainsUnread?.some((u) => u.reason === 'read_failed');
  return `No on-chain footprint was found for this wallet — no ${list}. ${notRead} ` +
    'So the wallet may have been used all the same. A score would be meaningless; ' +
    (later ? 're-scan later, or after using the wallet.' : 'use the wallet and re-scan.');
}

/**
 * getFirstTxTimestamps through the chain reader. The chains whose routed read gives no
 * answer are asked together in one present lookup, which keeps its pauses. In
 * `shadow` that is all of them, before any routed read.
 */
async function firstTxThroughReader(reader, chains, env, address) {
  const waiting = [];
  let open = chains.length;
  const decided = () => {
    if (--open || !waiting.length) return;
    getFirstTxTimestamps(waiting.map((w) => w.chain), env, address)
      .then((rs) => waiting.forEach((w, i) => w.go(rs[i])), (e) => waiting.forEach((w) => w.fail(e)));
  };
  return Promise.all(chains.map(async (chain) => {
    let asked = false;
    const found = await reader.readAs(chain.id, 'indexFirstTransaction', { address },
      (v) => (v.none ? { ok: true, firstTxAt: null } : isTxTime(v.timestamp * 1000) ? { ok: true, firstTxAt: v.timestamp * 1000 } : undefined),
      async (note) => {
        asked = true;
        const { chain: _, ...r } = await new Promise((go, fail) => { waiting.push({ chain, go, fail }); decided(); });
        if (r.ok) note('legacy_etherscan');
        return r;
      });
    if (!asked) decided();
    return { chain, ...found };
  }));
}

/** `reader`: the chain reader for this input (`reader.input(name)`, lib/chain/reader.js), or nothing. */
export async function pillarAccountAge(env, wallet, { reader = null } = {}) {
  if (!env.ETHERSCAN_API_KEY) {
    return { real: false, value: 50, rationale: 'No Etherscan key — neutral score.' };
  }
  const addr = String(wallet).toLowerCase();
  const cacheKey = `age:v2:${addr}`;
  const tier1 = CHAINS.filter((c) => c.tier === 1);

  // Kept: the oldest date so far, its chain, and the chains that have answered.
  // Those are not asked again. A wallet's first transaction never moves, and a
  // chain that had none when it answered cannot get one older than the date.
  // The 30-day TTL just bounds the blast radius of a bad write. Note we cache
  // the timestamp, never the derived age — ageDays has to be recomputed on
  // read or a cached wallet would stop ageing for a month. A record without
  // the list of chains is complete.
  let kept = env.DEFI_CACHE ? await env.DEFI_CACHE.get(cacheKey, 'json').catch(() => null) : null;
  if (!kept || typeof kept.firstTxAt !== 'number' || !isTxTime(kept.firstTxAt)) kept = null;
  const missing = !kept ? tier1
    : Array.isArray(kept.chains) ? tier1.filter((c) => !kept.chains.includes(c.id)) : [];

  // A chain the plan leaves out is the same for every wallet, so for a day no
  // scan asks for it again: the call would only take the place of another one.
  const leftOutKey = 'age:left-out:v1';
  const known = missing.length && env.DEFI_CACHE ? await env.DEFI_CACHE.get(leftOutKey, 'json').catch(() => null) : null;
  const leftOut = new Set(Array.isArray(known) ? known : []);
  const toAsk = missing.filter((c) => !leftOut.has(c.id));

  // One call per chain, all in flight together. Only a refused one costs more.
  const results = !toAsk.length ? []
    : reader ? await firstTxThroughReader(reader, toAsk, env, addr) : await getFirstTxTimestamps(toAsk, env, addr);
  const answered = results.filter((r) => r.ok);
  const refusedByPlan = results.filter((r) => r.refusal === 'plan').map((r) => r.chain.id);
  if (refusedByPlan.length) {
    refusedByPlan.forEach((id) => leftOut.add(id));
    await env.DEFI_CACHE?.put(leftOutKey, JSON.stringify([...leftOut]), { expirationTtl: 86400 }).catch(() => {});
  }
  const chainsUnread = missing.filter((c) => !answered.some((r) => r.chain === c))
    .map((c) => ({ chain: c.id, reason: leftOut.has(c.id) ? 'chain_not_scanned' : 'read_failed' }));
  const counts = {
    chainsQueried: results.length, chainsAnswered: answered.length,
    ...(chainsUnread.length ? { chainsUnread } : {}),
  };

  let firstTxAt = kept ? kept.firstTxAt : null;
  let firstTxChain = (kept && kept.chain) || null;
  let fromCache = !!kept;
  for (const { chain, firstTxAt: at } of answered) {
    // Oldest wins: an L2-native wallet's age lives on the L2, and a wallet
    // that later bridged to Ethereum should keep its original age.
    if (at != null && (firstTxAt == null || at < firstTxAt)) {
      firstTxAt = at;
      firstTxChain = chain.name;
      fromCache = false;
    }
  }

  if (firstTxAt == null) {
    // Every chain errored — that grades our infrastructure, not the wallet.
    if (!answered.length) {
      return { real: false, value: 50, chainsQueried: results.length,
               rationale: 'No chain gave this wallet\'s transaction history. The age is unknown — neutral score.' };
    }
    // "No history" needs every chain: the wallet may live on the one that did
    // not answer. Neither is kept. Caching "no history yet" would pin a
    // freshly-funded wallet at age zero for a month after it starts using it.
    if (chainsUnread.length) {
      return { real: false, value: 50, ...counts,
               rationale: `No transactions found on ${nameChains(answered.map((r) => r.chain.id))}.` +
                 `${unreadNote(chainsUnread)} The age is unknown — neutral score.` };
    }
    return { real: true, value: 20, ageDays: 0, firstTxAt: null, ...counts,
             rationale: 'No transaction history found on any Tier-1 chain.' };
  }

  if (env.DEFI_CACHE && answered.length) {
    const chains = tier1.map((c) => c.id).filter((id) => !chainsUnread.some((u) => u.chain === id));
    await env.DEFI_CACHE
      .put(cacheKey, JSON.stringify({ firstTxAt, chain: firstTxChain, chains }), { expirationTtl: 2592000 })
      .catch(() => {});
  }

  const ageDays = Math.max(0, Math.floor((Date.now() - firstTxAt) / 86400000));
  const since = 'since first transaction' + (firstTxChain ? ` (oldest on ${firstTxChain}).` : '.');
  return {
    real: true, value: ageValue(ageDays), ageDays,
    firstTxAt: new Date(firstTxAt).toISOString(),
    firstTxChain,
    cached: fromCache,
    ...counts,
    rationale: chainsUnread.length
      ? `At least ${ageDays} ${ageDays === 1 ? 'day' : 'days'} ${since}${unreadNote(chainsUnread)}`
      : `${ageDays} days ${since}`,
  };
}

// =============================================================================
// Main entry: compute everything in parallel, fold into one score payload.
// =============================================================================

export async function computeWalletScore(env, wallet, { portfolio, defiByChain, accountAge } = {}, { model = SCORE_MODEL_VERSION, inputs = [], now = Date.now() } = {}) {
  if (!EVALUABLE_MODEL_VERSIONS.includes(model)) throw new TypeError(`unknown wallet model version ${model}`);
  // Pillars 1, 2, 3 work off T3/T4 outputs that the caller passed in.
  // Pillars 4, 5 fan out their own HTTP calls (Snapshot + Etherscan). A caller
  // that started the age lookup with its scans passes the result as accountAge.
  let [Lr, Ph, Lp, Gv, Ag] = await Promise.all([
    Promise.resolve(pillarLoanReliability(defiByChain || [])),
    Promise.resolve(pillarPortfolioHealth(portfolio || {})),
    Promise.resolve(pillarLiquidityProvision(defiByChain || [])),
    pillarGovernance(env, wallet),
    accountAge || pillarAccountAge(env, wallet),
  ]);

  // Expired-input exclusion (2026.12 only; see EXCLUDES_EXPIRED_INPUTS).
  let input_freshness;
  if (EXCLUDES_EXPIRED_INPUTS[model]) {
    const readAt = new Date(now).toISOString();
    const dated = [];
    if (Gv.real) dated.push({ input: 'governance', pillar: 'governance', dataset: 'governance_votes', as_of: readAt });
    for (const i of Array.isArray(inputs) ? inputs : []) {
      if (!i || typeof i !== 'object') throw new TypeError('score input must be an object');
      if (!PILLAR_KEYS.includes(i.pillar)) throw new TypeError(`score input names an unknown pillar ${i.pillar}`);
      dated.push(i);
    }
    const r = excludeExpiredInputs(
      { loan_reliability: Lr, portfolio_health: Ph, liquidity_provision: Lp, governance: Gv, account_age: Ag },
      dated, now,
    );
    ({ loan_reliability: Lr, portfolio_health: Ph, liquidity_provision: Lp, governance: Gv, account_age: Ag } = r.pillars);
    const datedPillars = new Set(dated.map((i) => i.pillar));
    input_freshness = {
      excluded: r.inputs_excluded,
      stale: r.inputs_stale,
      undated: PILLAR_KEYS.filter((k) => r.pillars[k].real && !datedPillars.has(k)),
    };
  }

  // ---- Honest-score gate -----------------------------------------------
  //
  // Two situations must NOT produce a 300-850 number, because any number we
  // emit for them is fabricated:
  //
  //   1. `no_onchain_history` — the wallet has no footprint at all: zero
  //      portfolio value, zero DeFi positions, zero governance votes, no
  //      transaction on a chain that answered. A fresh address used to come
  //      out around the low 500s here (every empty pillar defaults to a
  //      neutral 50), and the client-side fallback famously minted "322 ·
  //      Poor" from nothing but a `hasBalance ? 70 : 20` floor. Credit bureaus
  //      solved this decades ago: a thin file is "unscorable", not "poor".
  //
  //   2. `data_unavailable` — every data source failed (RPC outage, rate
  //      limits, missing keys). Scoring on zero real signals would grade
  //      our infrastructure, not the wallet.
  //
  // Callers get `scored:false` + a machine-readable reason and the pillar
  // detail so the UI can explain exactly what was checked.
  //
  // A first-transaction time replayed from the cache is a remembered fact, not
  // a source answering now, so what counts is that a chain answered in this
  // scan. On its own a replayed time does not make an outage scoreable: a
  // wallet scanned last week would otherwise come out of a total outage with a
  // number built from four neutral placeholders, stored and shown on its badge
  // (#551).
  const ageAnswered = (Ag.chainsAnswered || 0) > 0;
  const anyLiveSignal = [Lr, Ph, Lp, Gv].some((p) => p.real) || ageAnswered;
  const hasFootprint =
    (Ph.real && (Ph.totalUsd || 0) > 0) ||
    // Tokens found but none priced (every price tier down) is still a real
    // footprint — don't let a pricing outage demote a wallet to "unscored".
    // An excluded portfolio input is not a footprint either (2026.12).
    (!Ph.excluded && (portfolio?.totalTokens || 0) > 0) ||
    Lr.real || Lp.real ||
    (Gv.real && (Gv.voteCount || 0) > 0) ||
    // firstTxAt (not ageDays) is the history signal: a wallet whose first
    // transaction was today has ageDays === 0 but very much has a footprint.
    (Ag.real && (Ag.firstTxAt != null || (Ag.ageDays || 0) > 0));

  // "No history" is a claim about the chain, so it needs a chain source that
  // answered. Snapshot alone answering "zero votes" while the explorer and
  // every portfolio tier were down is an outage, not an empty wallet (#119,
  // #124): it used to be withheld as no_onchain_history.
  // And it needs the balances: a wallet can hold tokens that it never sent.
  const chainAnswered = Ph.real || Lr.real || Lp.real || ageAnswered;

  if (!anyLiveSignal || !hasFootprint) {
    const unread = unreadParts({ portfolio, defiByChain, governance: Gv, accountAge: Ag });
    const reason = anyLiveSignal && chainAnswered && !unread.balances?.all ? "no_onchain_history" : "data_unavailable";
    return {
      success: true,
      wallet,
      scored: false,
      score: null,
      score_band: "unscored",
      model,
      ...(input_freshness ? { input_freshness } : {}),
      reason,
      explanation: withheldExplanation(reason, unread, Ag),
      pillars: {
        loan_reliability:    { weight: 0.35, ...Lr },
        portfolio_health:    { weight: 0.25, ...Ph },
        liquidity_provision: { weight: 0.15, ...Lp },
        governance:          { weight: 0.10, ...Gv },
        account_age:         { weight: 0.15, ...Ag },
      },
      adjustments: [],
      timestamp: new Date().toISOString(),
    };
  }

  // Weighted composite. Weights chosen to match the original 4-pillar
  // model (Lr 0.4, LPv 0.3, Gv 0.2, Ag 0.1) but rebalanced to make room
  // for the new portfolio_health pillar at 0.25.
  const Hs = (0.35 * Lr.value)
           + (0.25 * Ph.value)
           + (0.15 * Lp.value)
           + (0.10 * Gv.value)
           + (0.15 * Ag.value);

  let baseScore = Math.round(300 + (Hs / 100) * 550);

  // Bonuses & penalties.
  const adjustments = [];
  if (Lr.lowestHealthFactor != null && Lr.lowestHealthFactor > 2.0) {
    baseScore += 50;
    adjustments.push({ name: 'aave_safe_lender', delta: +50, reason: `HF > 2.0 (${Lr.lowestHealthFactor.toFixed(2)})` });
  }
  if (Ph.activeChains >= 3) {
    baseScore += 30;
    adjustments.push({ name: 'multichain_user', delta: +30, reason: `Active on ${Ph.activeChains} chains` });
  }
  if (Lr.lowestHealthFactor != null && Lr.lowestHealthFactor < 1.0) {
    baseScore -= 150;
    adjustments.push({ name: 'liquidation_risk', delta: -150, reason: `HF < 1.0 (${healthText(Lr.lowestHealthFactor)})` });
  }
  if (OVER_CONCENTRATED[model](Ph)) {
    baseScore -= 50;
    adjustments.push({ name: 'over_concentrated', delta: -50, reason: `${Math.round(Ph.topPositionShare*100)}% in single position` });
  }

  // Clamp to 300–850.
  const score = Math.max(300, Math.min(850, baseScore));
  const score_band = bandForScore(score);

  // Each pillar that fell back to a neutral 50 (`real: false`) contributes
  // its weight to the shortfall rather than to coverage.
  const coverage = coverageOf({
    loan_reliability: Lr, portfolio_health: Ph,
    liquidity_provision: Lp, governance: Gv, account_age: Ag,
  });

  return {
    success: true,
    wallet,
    scored: true,
    score,
    score_band,
    model,
    ...(input_freshness ? { input_freshness } : {}),
    coverage,
    raw_h_s: Number(Hs.toFixed(2)),
    pillars: {
      loan_reliability:    { weight: 0.35, ...Lr },
      portfolio_health:    { weight: 0.25, ...Ph },
      liquidity_provision: { weight: 0.15, ...Lp },
      governance:          { weight: 0.10, ...Gv },
      account_age:         { weight: 0.15, ...Ag },
    },
    adjustments,
    methodology:
      'Hs = 0.35*Lr + 0.25*Ph + 0.15*Lp + 0.10*Gv + 0.15*Ag, mapped to 300..850. ' +
      'Bonuses: +50 HF>2, +30 multichain. Penalties: -150 HF<1, -50 concentration>80%.',
    timestamp: new Date().toISOString(),
  };
}
