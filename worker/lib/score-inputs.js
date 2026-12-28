// worker/lib/score-inputs.js
// ----------------------------------------------------------------------------
// Which inputs of a wallet score failed to read (#124).
//
// The score engine treats a failed read and an empty one the same way: both
// give a neutral pillar ("No positions found — neutral score"). So during a
// provider outage a wallet can get a different number than it had a minute
// ago. If that number were stored, the cron's score_change rule would fire
// on the outage and again on recovery.
//
// This module lists the failures that the portfolio and DeFi scans, and the
// governance and account-age pillars, already record. It returns failure
// classes only, never provider messages, which can carry URLs or keys. A
// scored result with any failed input is `partial` and is not persisted.
// That stays the rule until a stored row can carry its own status, which
// needs a migration slot via #200.
// ----------------------------------------------------------------------------

import { STATUS, fromWalletReason } from './data-status.js';

const isArr = Array.isArray;

export function failedInputs({ portfolio, defiByChain, pillars } = {}) {
  const out = [];
  const add = (input, chain, source) => {
    const key = `${input}|${chain || ''}|${source}`;
    if (!out.some((x) => x._k === key)) out.push({ _k: key, input, chain: chain || null, source });
  };
  if (portfolio && portfolio.success === false) add('portfolio', null, 'request');
  for (const c of (portfolio && isArr(portfolio.chains) ? portfolio.chains : [])) {
    for (const e of (c && isArr(c.errors) ? c.errors : [])) add('portfolio', c.chain, String((e && e.source) || 'scan'));
  }
  // A full pricing outage (#73, owner decision 2026-12-16): every holding is
  // unpriced, or every native-coin holding is (a native coin always has a
  // market price, so none priced on any chain means the price sources failed).
  // The portfolio pillar's neutral value is then not a reading, so the result
  // is partial and is not stored. Some unpriced holdings among priced ones are
  // normal (an obscure contract, one chain's native) and are not a failure.
  const holdings = [];
  for (const c of (portfolio && isArr(portfolio.chains) ? portfolio.chains : [])) {
    for (const t of (c && isArr(c.tokens) ? c.tokens : [])) if (t) holdings.push(t);
  }
  const natives = holdings.filter((t) => t.contract === 'native');
  if (holdings.length && holdings.every((t) => t.priceStatus === 'unpriced')) add('pricing', null, 'all_unpriced');
  else if (natives.length && natives.every((t) => t.priceStatus === 'unpriced')) add('pricing', null, 'native_prices');
  for (const c of (isArr(defiByChain) ? defiByChain : [])) {
    if (!c) continue;
    if (c.error) add('defi', c.chain, 'scan');
    for (const p of (isArr(c.protocols) ? c.protocols : [])) {
      if (p && p.error) add('defi', c.chain, String(p.protocol || 'protocol'));
      // A lending read that did not answer, in whole or in part, is not "no position" (#124).
      else if (p && p.readFailed) add('defi', c.chain, `${String(p.protocol || 'protocol')}:read`);
      // A borrow whose collateral could not be read has no health factor.
      else if (p && p.collateralRead === false) add('defi', c.chain, `${String(p.protocol || 'protocol')}:collateral`);
      // A position read without an observed price (#189) is not a valued input.
      else if (p && p.priced === false) add('defi', c.chain, `${String(p.protocol || 'protocol')}:price`);
      // LP slots we tried to read and could not (#760). The pillar then falls
      // back to NFTs held, which credits unread and closed positions.
      else if (p && (p.lpCountFailed || (p.positionsAttempted || 0) > (p.positionsRead || 0))) add('defi', c.chain, `${String(p.protocol || 'protocol')}:positions`);
    }
  }
  const gv = pillars && pillars.governance;
  if (gv && gv.real === false && gv.error) add('governance', null, 'snapshot');
  const ag = pillars && pillars.account_age;
  if (ag && ag.real === false && 'chainsQueried' in ag && !ag.chainsAnswered) add('account_age', null, 'first_tx');
  // An older transaction on a chain that was not read could only raise the value, so at the top it
  // changes nothing. A chain the provider's plan leaves out is the same for every wallet and does not
  // come and go: with a date from another chain it is a stated limit, as in the lending scan.
  for (const u of (ag && isArr(ag.chainsUnread) ? ag.chainsUnread : [])) {
    if (ag.real && (ag.value >= 100 || u.reason === 'chain_not_scanned')) continue;
    add('account_age', u.chain, 'first_tx');
  }
  return out.map(({ _k, ...rest }) => rest);
}

// Position reads that got no answer and that failedInputs() does not name: the
// score takes them as "no position" and keeps its status. They are named here
// so that a page never tells a reader "nothing found" about a market nobody
// could read. `chain_not_scanned` is left out: it is a documented limit of the
// Morpho reader, the same for every wallet, not a read that went wrong.
export function unreadInputs(defiByChain) {
  const failed = failedInputs({ defiByChain });
  const out = [];
  for (const c of (isArr(defiByChain) ? defiByChain : [])) {
    for (const p of (c && isArr(c.protocols) ? c.protocols : [])) {
      if (!p || !(p.readFailed || p.lpCountUnread || (p.unknown && p.reason !== 'chain_not_scanned'))) continue;
      const chain = c.chain || null, source = String(p.protocol || 'protocol');
      const named = (x) => x.chain === chain && x.source.split(':')[0] === source;
      if (!failed.some(named) && !out.some(named)) out.push({ input: 'defi', chain, source });
    }
  }
  return out;
}

// Labels the score payload in place. Existing fields are not renamed:
// `scored` / `reason` keep their meaning, `status` and `inputs_failed` are
// added.
export function markFailedInputs(result, failed) {
  if (!result || typeof result !== 'object') return result;
  const list = isArr(failed) ? failed : [];
  if (list.length) result.inputs_failed = list;
  if (result.scored !== false) result.status = list.length ? STATUS.PARTIAL : STATUS.OBSERVED;
  // An abstention says why there is no number, in the #119 vocabulary (#124):
  // no_onchain_history → insufficient, data_unavailable → unavailable. A
  // reason the mapping does not know is still not a reading: unavailable.
  else result.status = fromWalletReason(result.reason) || STATUS.UNAVAILABLE;
  return result;
}

export const hasFailedInputs = (payload) => !!(payload && isArr(payload.inputs_failed) && payload.inputs_failed.length);
