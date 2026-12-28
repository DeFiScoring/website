// worker/handlers/wallet-score.js
// ----------------------------------------------------------------------------
// GET /api/wallet-score?wallet=&fiat=&chains=&tier=
//
// The score is always computed in US dollars. `?fiat=` is accepted for
// compatibility and echoed back as `requested_fiat`, but it does not reach the
// portfolio that is scored. See SCORING_CURRENCY below for why.
//
// Multi-chain composite credit score (300–850, FICO-style). Composes T3
// portfolio + T4 DeFi positions + governance + account age into 5 named
// pillars with `real:true/false` flags.
//
// Sibling to (not replacement for) the legacy POST /api/health-score in
// worker/index.js — that endpoint is still wired for the existing
// dashboard.js + health-score.js consumers.
// ----------------------------------------------------------------------------

import { scanScope } from "../lib/risk/scan-scope.js";
import { lpCoverage } from "../lib/risk/wallet-completeness.js";
import { CHAINS } from '../lib/chains.js';
import { handlePortfolio } from './portfolio.js';
import { getAllDeFiPositions } from '../lib/defi.js';
import { computeWalletScore, pillarAccountAge, SCORE_MODEL_VERSION } from '../lib/score.js';
import { failedInputs, markFailedInputs, hasFailedInputs, unreadInputs } from '../lib/score-inputs.js';
import { scoringBudgetExhausted, scoringBudgetLeft } from '../lib/scoring-fetch.js';
import { chainReader } from '../lib/chain/reader.js';
import { walletSubject } from '../lib/subject.js';
import { walletAdditive } from '../lib/legacy-additive.js';
import { scoreFreshness } from '../lib/score-freshness.js';
import { currentScoreHold } from '../lib/public-status.js';

// The unit the score is computed in. Not a preference — a property of the
// model. pillarPortfolioHealth buckets portfolio size against fixed dollar
// thresholds ($50 / $250 / $1,000 / $10,000), and the liquidity pillar and the
// rationales are written in dollars too. This handler used to forward the
// caller's ?fiat= into the portfolio it scored, so identical holdings moved
// with the exchange rate: about $100 of ETH scored portfolio pillar 28 in USD
// and 58 in JPY (¥15,000 cleared the $10,000 bucket), and EUR — worth more than
// a dollar — dropped wallets a band instead. That number was then persisted to
// history, the badge and the share card.
//
// Display currency is a separate concern and lives where it belongs: the
// dashboard asks /api/portfolio for its chosen currency, and that path is
// unchanged. test/currency.mjs pins both halves.
export const SCORING_CURRENCY = 'USD';

// The requests a scan needs left before it may use the chain reader: the most the
// reader makes for one score (300 reads of 3 requests), and after it the present
// path again, in case the reader fails late. A scheduled rescore has 80 in all (rescore.js), so it
// stays on the present path until RESCORE_SUBREQUEST_BUDGET is raised above this.
// test/chain-reader-wallet-score.mjs measures both parts.
export const READER_MIN_BUDGET = 1000;

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;
const isAddress = (a) => ADDR_RE.test(a || '');

export async function handleWalletScore(request, env, baseHeaders = {}) {
  const url = new URL(request.url);
  const address = (url.searchParams.get('address') || url.searchParams.get('wallet') || '').toLowerCase();
  // Read only so it can be echoed back; it never reaches the scored portfolio.
  const requestedFiat = (url.searchParams.get('fiat') || SCORING_CURRENCY).toUpperCase();
  const chainFilter = url.searchParams.get('chains');
  // Match /api/portfolio's contract exactly: `?tier=all` means every chain,
  // anything else (including absent) means Tier 1 only. This handler used to
  // read `?tier=1` instead, so a default call scored DeFi positions across
  // all 11 chains while the portfolio half of the same score only covered 5 —
  // two pillars computed over different chain sets, and ~2x the subrequest
  // budget the portfolio handler was carefully sized for.
  const allChains = url.searchParams.get('tier') === 'all';

  if (!isAddress(address)) {
    return jsonRes({ success: false, error: 'invalid wallet address' }, 400, baseHeaders);
  }

  let chainsToScan = CHAINS;
  if (chainFilter) {
    const wanted = new Set(chainFilter.split(',').map((s) => s.trim()).filter(Boolean));
    chainsToScan = CHAINS.filter((c) => wanted.has(c.id));
  } else if (!allChains) {
    chainsToScan = CHAINS.filter((c) => c.tier === 1);
  }
  if (!chainsToScan.length) {
    return jsonRes({ success: false, error: 'no known chains in ?chains= filter' }, 400, baseHeaders);
  }

  const { result, unread } = await scoreAndPersistWallet(env, url.origin, address, { chainFilter, allChains, chainsToScan, requestedFiat });
  // Additive fields only (#180): quantity and scale, stated scored or not.
  // The result itself is what was persisted; it is not changed.
  // #146: `as_of` (the time the score describes, its own `timestamp`) and
  // `freshness` (the wallet_score budget's label for it), scored or not.
  // `inputs_unread` names position reads nobody answered (see unreadInputs).
  // Added to the served body only, never to the stored row.
  return jsonRes(walletAdditive({ ...result, ...(unread.length ? { inputs_unread: unread } : {}),
    ...scoreFreshness(result.timestamp), ...(await heldScore(env, result)) }), 200, baseHeaders);
}

/** #820: tells a page not to present this score as current while a price feed is stopped. Adds nothing otherwise. */
export async function heldScore(env, result) {
  if (result.scored === false) return {};
  const hold = await currentScoreHold(env, { live: true });
  return hold ? { current_score_hold: { reason: 'price_feed_stopped', last_verified_at: hold.last_verified_at } } : {};
}

/**
 * Score a wallet with the current engine and persist it (only when scored).
 * Shared by GET /api/wallet-score and the legacy POST /api/health-score
 * (#173), so the two routes cannot disagree on scored vs unscored or write
 * rows without a model identifier. Returns { result, persisted, unread }.
 * `readerOptions` is for tests; no caller passes any.
 */
export async function scoreAndPersistWallet(env, origin, address, { chainFilter = null, allChains = false, chainsToScan = null, requestedFiat = SCORING_CURRENCY, source = 'wallet-score' } = {}, readerOptions = {}) {
  if (!chainsToScan) {
    chainsToScan = allChains ? CHAINS : CHAINS.filter((c) => c.tier === 1);
  }
  // Run portfolio + defi scans in parallel — both are needed by the score
  // engine and each is independently rate-limited at the lower /api/portfolio
  // and /api/defi handlers (this composite endpoint pays the same cost). The
  // account age starts with them, because a busy explorer makes it wait.
  const portfolioReq = new Request(
    `${origin}/api/portfolio?wallet=${address}&fiat=${SCORING_CURRENCY}` +
    (chainFilter ? `&chains=${encodeURIComponent(chainFilter)}` : '') +
    (allChains ? '&tier=all' : ''),
    { method: 'GET' }
  );
  // One chain reader per score (lib/chain/reader.js, off by default). Off, nothing below differs.
  const made = scoringBudgetLeft() < READER_MIN_BUDGET ? null : await chainReader(env, { ...readerOptions, family: 'wallet_score' });
  const reader = made && made.mode !== 'off' ? made : null;
  const [portfolioRes, defiByChain, accountAge] = await Promise.all([
    handlePortfolio(portfolioReq, env, {}, { reader }),
    getAllDeFiPositions(env, address, chainsToScan, reader ? { reader: reader.input('lending') } : {}),
    pillarAccountAge(env, address, { reader: reader?.input('account_age') }),
  ]);
  const portfolio = await portfolioRes.json();

  const result = await computeWalletScore(env, address, { portfolio, defiByChain, accountAge });
  markFailedInputs(result, failedInputs({ portfolio, defiByChain, pillars: result.pillars }));
  result.scoring_currency = SCORING_CURRENCY;
  // What this number is about (#156). Additive: no existing field changes.
  result.subject = walletSubject(address);
  // Only when it differs, so a caller who asked for JPY can see that it did
  // not apply to the number they got back. Absent on a plain USD request.
  // Echoed only in ISO-4217 shape (the same check dashboard.js applies to its
  // own preference) — the response should not reflect arbitrary query input.
  if (requestedFiat !== SCORING_CURRENCY && /^[A-Z]{3}$/.test(requestedFiat)) {
    result.requested_fiat = requestedFiat;
  }

  // Persist so the wallet's score has a history and a badge. Only the legacy
  // Ethereum-only POST /api/health-score wrote to health_scores, which meant
  // scanning a wallet through this (newer, multi-chain) endpoint left
  // /badge/{addr}.svg and /api/health-score/{addr}/history permanently empty.
  // Best-effort: a write failure must never fail the score response.
  // #760: only a complete scan enters health_scores, which is the badge, the
  // history and the rescore watermark. A filtered or interrupted scan is
  // answered with its own scope and time and stored nowhere.
  const lp = lpCoverage(defiByChain);
  const scope = scanScope({
    filter: chainFilter, chains: chainsToScan.map((c) => c.id),
    defaultChains: (allChains ? CHAINS : CHAINS.filter((c) => c.tier === 1)).map((c) => c.id),
    failed: hasFailedInputs(result), scored: result.scored !== false,
    positions: lp.attempted,
  });
  const persisted = scope.complete ? await persistWalletScore(env, address, result, source) : false;
  result.scan_scope = { ...scope, positions: lp.summary, persisted };
  if (reader) {
    const sources = inputSources(reader, chainsToScan);
    if (sources) result.input_sources = sources;
    await reader.settle();
  }
  return { result, persisted, unread: unreadInputs(defiByChain) };
}

/** Where each chain input of a score came from, on the chains whose reads the reader serves (`on`). Not stored. */
function inputSources(reader, scanned) {
  const rows = [];
  for (const input of ['native_balance', 'token_balances', 'lending', 'account_age']) {
    // The wallet's age is read on every tier-1 chain, whatever the scan covers.
    for (const c of input === 'account_age' ? CHAINS.filter((x) => x.tier === 1) : scanned) {
      const from = reader.input(input).inputOf(c.id);
      if (!from) continue;
      // The age of a wallet seen before comes from DEFI_CACHE, which does not say who gave it.
      if (input === 'account_age' && from.read_status === 'not_read') from.source.effective = 'cache';
      rows.push({ input, chain: c.id, ...from });
    }
  }
  return rows.length ? rows : null;
}

async function persistWalletScore(env, wallet, payload, source = 'wallet-score') {
  if (!env.HEALTH_DB || !payload || !payload.pillars) return false;
  // Unscored results (no on-chain footprint / all providers down) carry no
  // number worth charting — persisting them would pollute the trend and the
  // badge with nulls.
  if (payload.scored === false) return false;
  // A score computed while inputs failed is not stored (#124, worker/lib/score-inputs.js).
  if (hasFailedInputs(payload) || scoringBudgetExhausted()) return false;
  try {
    const p = payload.pillars;
    await env.HEALTH_DB.prepare(
      'INSERT INTO health_scores (wallet, score, loan_reliability, liquidity_provision, ' +
      'governance, account_age, raw_h_s, source_json, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(
      wallet,
      payload.score,
      p.loan_reliability?.value ?? null,
      p.liquidity_provision?.value ?? null,
      p.governance?.value ?? null,
      p.account_age?.value ?? null,
      payload.raw_h_s ?? null,
      JSON.stringify({
        // Which route asked: 'wallet-score' or 'health-score' (legacy POST,
        // same engine since #173).
        source,
        // Rows written before this field existed carry no denomination. Every
        // internal caller (dashboard, scheduled rescore, recommendations)
        // scored in USD, so those rows are USD unless a direct API call passed
        // ?fiat=. docs/scoring-currency.md says how to tell them apart and what
        // not to do to them.
        scoring_currency: SCORING_CURRENCY,
        // Which scoring model produced this row. Read back by the history
        // endpoint so the trend chart can mark where the model changed.
        model: payload.model || SCORE_MODEL_VERSION,
        // Share of the score's weight backed by observed data (0..1). Read
        // back by the public badge so a thin-coverage score is labelled as
        // such there too, not only on the dashboard.
        coverage: typeof payload.coverage === 'number' ? payload.coverage : null,
        score_band: payload.score_band,
        adjustments: payload.adjustments || [],
        portfolio_health: p.portfolio_health || null,
        // Compact per-pillar summaries so the explanation endpoint can
        // narrate a persisted score without recomputing it. Values and
        // weights already live in dedicated columns; what's new here is the
        // rationale strings and real flags.
        pillars: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, {
          value: v?.value ?? null,
          weight: v?.weight ?? null,
          real: v?.real === true,
          rationale: typeof v?.rationale === 'string' ? v.rationale.slice(0, 300) : null,
        }])),
      }),
      Date.now(),
    ).run();
    return true;
  } catch (e) {
    console.warn('[wallet-score] persist failed:', e && e.message ? e.message : e);
    return false;
  }
}

function jsonRes(data, status, baseHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=120',
      ...baseHeaders,
    },
  });
}
