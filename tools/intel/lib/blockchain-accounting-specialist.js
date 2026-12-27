import { assembleContext, CLASS_TRUST } from './context.js';
import {
  CONTRACT_VERSION, ChainAcctError, acceptHead, aggregateExposure, baseCensus, checkDecimals,
  checkSnapshotConservation, crossChainSupply, finalityView, lookThrough, parseRaw,
  reconcileBridge, replayLedger, snapshotOf,
} from './chainacct.js';
import { parseUnambiguous } from './unambiguous-json.js';

export const SPECIALIST_VERSION = 'intel-blockchain-accounting-specialist/1';
export const INPUT_VERSION = 'intel-blockchain-accounting-input/1';

const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_EXPOSURE_TOKENS = 256;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isLabel = (value) => typeof value === 'string' && LABEL.test(value);
const isKey = (value) => isLabel(value) && !Object.hasOwn(Object.prototype, value);
const isIndex = (value) => Number.isSafeInteger(value) && value >= 0;

const refuse = (code) => ({ version: SPECIALIST_VERSION, status: 'refused', code });
// A field this tool does not know is refused: a misspelt one would otherwise fall back to a default.
const onlyFields = (value, fields, code) => requireInput(isObject(value) && Object.keys(value).every((key) => fields.includes(key)), code);
const TOKEN_FIELDS = ['decimals', 'chain', 'kind', 'of', 'ratio', 'symbol'];
function requireInput(condition, code = 'invalid_inputs') {
  if (!condition) throw new ChainAcctError(code, 'specialist input rejected');
}

/** Execute an offline tool using a complete, admitted release record as its only input. */
export function runBlockchainAccounting(input) {
  const { operation, evidence_id, generation, budget_tokens, rights, heldout = new Set() } = input ?? {};
  if (!OPERATIONS.includes(operation)) return refuse('unsupported_operation');
  if (typeof evidence_id !== 'string' || !RECORD_ID.test(evidence_id) || !(heldout instanceof Set)) return refuse('invalid_evidence');
  if (!Number.isSafeInteger(budget_tokens) || budget_tokens < 1) return refuse('invalid_budget');
  if (!Array.isArray(generation?.records)
    || (generation.revoked !== undefined && typeof generation.revoked !== 'boolean')
    || (generation.revocations !== undefined && (!Array.isArray(generation.revocations)
      || [...generation.revocations].some((ref) => typeof ref !== 'string' || !ref)))) return refuse('invalid_generation');
  if (generation.verified !== true) return refuse('generation_unverified');
  if (generation.revoked === true) return refuse('generation_revoked');

  const matches = generation.records.filter((record) => record?.record_id === evidence_id);
  if (matches.length !== 1) return refuse('invalid_evidence');
  const record = matches[0];
  if (typeof record.class !== 'string' || !Object.hasOwn(CLASS_TRUST, record.class)
    || (record.eval_holdout !== undefined && typeof record.eval_holdout !== 'boolean')
    || typeof record.text !== 'string' || /\r(?!\n)/.test(record.text)
    || typeof record.digest !== 'string' || !isObject(record.provenance)
    || typeof record.provenance.commit !== 'string' || typeof record.provenance.path !== 'string'
    || !Number.isSafeInteger(record.provenance.line_start) || !Number.isSafeInteger(record.provenance.line_end)) return refuse('invalid_evidence');
  const snapshot = Object.freeze({ ...record, provenance: Object.freeze({ ...record.provenance }) });
  const context = assembleContext({
    query: operation, hits: [{ record_id: evidence_id, score: 1 }],
    generation: { ...generation, records: [snapshot] }, budget_tokens, rights, heldout, on_injection: 'exclude',
  });
  if (!context.ok) return refuse(context.code);
  const citation = context.citations[0];
  if (!citation || citation.truncated) return refuse('evidence_unavailable');

  let payload;
  try { payload = parseUnambiguous(snapshot.text); } catch { return refuse('invalid_inputs'); }
  if (payload?.schema !== INPUT_VERSION || payload.operation !== operation || !isObject(payload.inputs)) return refuse('invalid_inputs');

  try {
    return {
      version: SPECIALIST_VERSION, operation, methodology: CONTRACT_VERSION,
      generation_id: context.generation_id, manifest_sha256: context.manifest_sha256, citation,
      ...TOOLS[operation]((onlyFields(payload.inputs, INPUT_FIELDS[operation]), payload.inputs)),
    };
  } catch (error) {
    if (error instanceof ChainAcctError) return refuse(error.code);
    throw error;
  }
}

function finalizedCut(input) {
  requireInput(isObject(input), 'invalid_finality');
  onlyFields(input, ['chain_id', 'blocks', 'tags', 'as_of', 'previous_finalized'], 'invalid_finality');
  const { chain_id, blocks, tags, as_of, previous_finalized } = input;
  requireInput(isLabel(chain_id) && /^synthetic:.+$/.test(chain_id), 'invalid_chain');
  requireInput(Array.isArray(blocks) && isObject(tags)
    && ['latest', 'safe', 'finalized'].every((tag) => isLabel(tags[tag])) && isLabel(as_of), 'invalid_finality');

  const indexed = new Map();
  for (const block of blocks) {
    onlyFields(block, ['hash', 'number', 'parent'], 'invalid_finality');
    requireInput(isObject(block) && isLabel(block.hash) && isIndex(block.number)
      && (block.parent === null || isLabel(block.parent)) && !indexed.has(block.hash), 'invalid_finality');
    indexed.set(block.hash, block);
  }
  let view;
  if (previous_finalized === undefined) {
    view = finalityView(blocks, tags);
  } else {
    requireInput(isLabel(previous_finalized) && indexed.has(previous_finalized), 'invalid_finality');
    view = acceptHead(blocks, { finalized: previous_finalized }, tags);
  }
  requireInput(as_of === tags.finalized, 'snapshot_not_finalized');
  return {
    indexed, view,
    receipt: { chain_id, block: as_of, height: view.at('finalized').number, previous_finalized: previous_finalized ?? null },
  };
}

function validateTokens(tokens) {
  requireInput(isObject(tokens));
  for (const [token, specification] of Object.entries(tokens)) {
    requireInput(isKey(token) && isObject(specification));
    onlyFields(specification, TOKEN_FIELDS);
    if (specification.ratio !== undefined) onlyFields(specification.ratio, ['num', 'den']);
    checkDecimals(specification.decimals);
  }
}

function reconstructLedger({ chain, tokens, observations, observed_snapshot }) {
  const { indexed, view, receipt } = finalizedCut(chain);
  requireInput(view.chain[0].number === 0 && view.chain[0].parent === null, 'incomplete_ledger_history');
  validateTokens(tokens);
  for (const token of Object.values(tokens)) {
    requireInput(token.chain === undefined || token.chain === receipt.chain_id, 'invalid_chain');
  }
  requireInput(Array.isArray(observations) && isObject(observed_snapshot)
    && isObject(observed_snapshot.supply) && isObject(observed_snapshot.balances));
  for (const [token, amount] of Object.entries(observed_snapshot.supply)) {
    requireInput(Object.hasOwn(tokens, token), 'unknown_token');
    parseRaw(amount);
  }
  for (const [token, accounts] of Object.entries(observed_snapshot.balances)) {
    requireInput(Object.hasOwn(tokens, token), 'unknown_token');
    requireInput(isObject(accounts));
    for (const [account, amount] of Object.entries(accounts)) {
      requireInput(isKey(account));
      parseRaw(amount);
    }
  }

  const seen = new Set();
  const eligible = [];
  const excluded = { stale_branch: 0, unfinalized: 0 };
  onlyFields(observed_snapshot, ['supply', 'balances']);
  for (const observation of observations) {
    onlyFields(observation, ['block', 'index', 'event']);
    requireInput(isObject(observation) && isLabel(observation.block) && isIndex(observation.index));
    const block = indexed.get(observation.block);
    requireInput(block, 'unknown_block');
    // Also for an event that is left out below: a record with a malformed one is not evidence.
    const event = observation.event;
    onlyFields(event, ['type', 'token', 'amount', 'from', 'to'], 'invalid_event');
    requireInput(isKey(event.token) && Object.hasOwn(tokens, event.token), 'invalid_event');
    requireInput(
      (event.type === 'mint' && isKey(event.to))
      || (event.type === 'burn' && isKey(event.from))
      || (event.type === 'transfer' && isKey(event.from) && isKey(event.to)),
      'invalid_event',
    );
    parseRaw(event.amount);
    if (!view.onCanonical(block.hash)) {
      excluded.stale_branch++;
    } else if (block.number > receipt.height) {
      excluded.unfinalized++;
    } else {
      const key = `${block.number}:${observation.index}`;
      requireInput(!seen.has(key), 'duplicate_event');
      seen.add(key);
      eligible.push({ ...observation, height: block.number });
    }
  }
  eligible.sort((a, b) => a.height - b.height || a.index - b.index);
  const replay = replayLedger(tokens, eligible.map(({ event }) => event));
  const reconstructed = snapshotOf(replay);
  const conservation = checkSnapshotConservation(tokens, observed_snapshot);
  const differences = [];
  for (const token of Object.keys(tokens)) {
    const expected = reconstructed.supply[token] ?? '0';
    const observed = observed_snapshot.supply[token] ?? '0';
    if (expected !== observed) differences.push({ token, expected, observed });
    const replayed = reconstructed.balances[token] ?? {};
    const reported = observed_snapshot.balances[token] ?? {};
    for (const account of new Set([...Object.keys(replayed), ...Object.keys(reported)])) {
      const expected = replayed[account] ?? '0';
      const observed = reported[account] ?? '0';
      if (expected !== observed) differences.push({ token, account, expected, observed });
    }
  }
  return {
    status: conservation.length || differences.length ? 'discrepancy' : 'reconciled',
    finality: receipt, applied_events: replay.checked, excluded, reconstructed, conservation, differences,
  };
}

function reconcileBridgeSnapshot({ source, destination, decimals, snapshot }) {
  const { receipt: sourceCut } = finalizedCut(source);
  const { receipt: destinationCut } = finalizedCut(destination);
  requireInput(sourceCut.chain_id !== destinationCut.chain_id, 'invalid_chain');
  requireInput(isObject(decimals) && isObject(snapshot) && !Object.hasOwn(snapshot, 'tolerance'));
  onlyFields(decimals, ['ds', 'dd']);
  onlyFields(snapshot, ['escrow', 'destSupply', 'pendingLocks', 'pendingReleases', 'dust', 'canonicalSupply']);
  const { ds, dd } = decimals;
  checkDecimals(ds);
  checkDecimals(dd);
  const { escrow, destSupply, pendingLocks, pendingReleases, dust, canonicalSupply } = snapshot;
  for (const amount of [escrow, destSupply, pendingLocks, pendingReleases, dust, canonicalSupply]) parseRaw(amount);
  const reconciliation = reconcileBridge({ ds, dd }, { escrow, destSupply, pendingLocks, pendingReleases, dust });
  const supply = crossChainSupply({ canonicalSupply, escrow, bridged: [{ supply: destSupply, decimals: dd, sourceDecimals: ds }] });
  const escrowWithinSupply = BigInt(escrow) <= BigInt(canonicalSupply);
  return {
    status: reconciliation.status === 'reconciled' && supply.backed && escrowWithinSupply ? 'reconciled' : 'discrepancy',
    finality: { source: sourceCut, destination: destinationCut }, decimals: { source: ds, destination: dd },
    reconciliation, supply, escrow_within_canonical_supply: escrowWithinSupply,
  };
}

function reconcileExposure({ chain, tokens, holdings, issuers }) {
  const { receipt } = finalizedCut(chain);
  validateTokens(tokens);
  requireInput(Array.isArray(holdings) && isObject(issuers));
  const tokenEntries = Object.entries(tokens);
  requireInput(tokenEntries.length <= MAX_EXPOSURE_TOKENS, 'exposure_token_limit');
  const balances = new Map();
  const totals = new Map();
  for (const holding of holdings) {
    onlyFields(holding, ['holder', 'token', 'raw']);
    requireInput(isKey(holding.holder) && isKey(holding.token));
    requireInput(Object.hasOwn(tokens, holding.token), 'unknown_token');
    const key = `${holding.holder}/${holding.token}`;
    requireInput(!balances.has(key), 'duplicate_holding');
    const amount = parseRaw(holding.raw);
    balances.set(key, amount);
    totals.set(holding.token, (totals.get(holding.token) ?? 0n) + amount);
  }

  for (const claim of Object.keys(issuers)) {
    requireInput(Object.hasOwn(tokens, claim) && tokens[claim].kind !== 'base', 'invalid_issuer');
  }
  const collateral = [];
  const usedBacking = new Set();
  for (const [claim, token] of tokenEntries) {
    requireInput(token.chain === undefined || token.chain === receipt.chain_id, 'invalid_chain');
    if (token.kind === 'base') {
      // A base asset is a claim on nothing: a backing named here would be ignored.
      requireInput(token.of === undefined && token.ratio === undefined, 'invalid_token');
      continue;
    }
    requireInput(isKey(token.of) && Object.hasOwn(tokens, token.of), 'unknown_claim');
    requireInput(token.ratio === undefined || isObject(token.ratio));
    const num = parseRaw(token.ratio === undefined ? '1' : token.ratio.num);
    const den = parseRaw(token.ratio === undefined ? '1' : token.ratio.den);
    requireInput(num > 0n && den > 0n, 'invalid_amount');
    requireInput(Object.hasOwn(issuers, claim) && isKey(issuers[claim]), 'invalid_issuer');
    const key = `${issuers[claim]}/${token.of}`;
    requireInput(!usedBacking.has(key), 'ambiguous_backing');
    usedBacking.add(key);
    const backing = balances.get(key) ?? 0n;
    const residual = backing * den - (totals.get(claim) ?? 0n) * num;
    collateral.push({ claim, issuer: issuers[claim], underlying: token.of, backing: backing.toString(),
      residual: { numerator: residual.toString(), denominator: den.toString() } });
  }
  // Check each path, including claims without holdings, after validating all ratios.
  for (const token of Object.keys(tokens)) lookThrough(tokens, token);
  const exposure = aggregateExposure(tokens, holdings, { issuers });
  const census = baseCensus(tokens, holdings);
  const differences = Object.fromEntries(tokenEntries
    .filter(([, token]) => token.kind === 'base')
    .map(([token]) => [token, (BigInt(census[token] ?? '0') - BigInt(exposure.netted[token] ?? '0')).toString()]));
  const collateralMismatch = collateral.some(({ residual }) => residual.numerator !== '0');
  const censusMismatch = Object.values(differences).some((value) => value !== '0');
  let status = 'reconciled';
  if (collateralMismatch) status = 'discrepancy';
  else if (censusMismatch) status = exposure.roundedHoldings ? 'rounding_difference' : 'discrepancy';
  return { status, finality: receipt, exposure, census, differences, collateral };
}

const INPUT_FIELDS = {
  reconstruct_ledger: ['chain', 'tokens', 'observations', 'observed_snapshot'],
  reconcile_bridge: ['source', 'destination', 'decimals', 'snapshot'],
  reconcile_exposure: ['chain', 'tokens', 'holdings', 'issuers'],
};
const TOOLS = { reconstruct_ledger: reconstructLedger, reconcile_bridge: reconcileBridgeSnapshot, reconcile_exposure: reconcileExposure };
export const OPERATIONS = Object.freeze(Object.keys(TOOLS));
