// worker/lib/observations.js
// ----------------------------------------------------------------------------
// Typed append/read helpers for price, supply, FX, TVL and capitalization
// observations (#160). Schema: migrations/0027_cap_observations.sql. Contract:
// docs/data-contracts/capitalization.md, "Observations".
//
// Rules the helpers enforce before the schema does:
//   - Money and quantities are exact strings. A JavaScript number is a
//     TypeError (numbers lose integer precision above 2^53 - 1).
//   - Times are unix ms UTC integers. An observation time later than the
//     ingestion time is stored as given and flagged (clock_skew), never swapped.
//   - Rows are appended, never updated; a restatement names what it replaces.
//   - A capitalization is computed only from stored observation IDs and only
//     from a circulating supply. FDV and protocol TVL have their own tables
//     and cannot enter the circulating-cap path.
//   - A cap or FDV for a subject is computed only from that subject's own
//     price and supply observations, and only from inputs ingested by the
//     time the derived row is recorded. Anything else is a TypeError and
//     stores nothing.
//   - Absence of a row reads as status 'none', never as zero.
// ----------------------------------------------------------------------------

import { CAP_MATH_VERSION, CAP_STATUS, circulatingCapUsd, parseDecimal } from './cap-math.js';
import { STATUSES } from './data-status.js';

/**
 * The #119 data-status vocabulary as persisted for observations: the shared
 * spellings of worker/lib/data-status.js (STATUS_VERSION "1"), minus
 * `unpriced` and `demo`, which never describe a stored source observation.
 * Imported, not copied (#160).
 */
export const OBSERVATION_STATUSES = Object.freeze(STATUSES.filter((s) => s !== 'unpriced' && s !== 'demo'));
/** Documented extensions: derived (superseded, restated) or cap-only states. */
export const STATUS_EXTENSIONS = Object.freeze(['superseded', 'computed', 'withheld', 'restated']);

export const SUPPLY_DEFINITIONS = Object.freeze(['circulating', 'total', 'max', 'distributed', 'represented', 'nft_eligible']);
export const SOURCE_KINDS = Object.freeze(['aggregator', 'venue', 'issuer_nav', 'oracle']);
export const ATTRIBUTIONS = Object.freeze(['issuer_reported', 'third_party_computed', 'chain_derived']);
export const CAP_EXCLUSION_REASONS = Object.freeze([
  'no-price', 'no-supply', 'no-fx', 'price-unusable', 'supply-unusable', 'fx-unusable', 'stale-input',
  'rejected-input', 'unit-mismatch', 'missing-fx', 'not-circulating', 'not-total-or-max',
]);
export const MEASURE_CIRCULATING = 'circulating_market_cap';
export const MEASURE_FDV = 'fully_diluted_valuation';

const NO_VALUE = new Set(['unavailable', 'insufficient']);
const REASON_OPTIONAL = new Set(['observed', 'observed_zero']);

// ---- validation ------------------------------------------------------------------

function fail(msg) { throw new TypeError(msg); }

function exactString(name, v, { integer = false } = {}) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'bigint') fail(`${name} must be an exact string, not a ${typeof v}`);
  if (typeof v !== 'string') fail(`${name} must be a string`);
  const d = parseDecimal(v);
  if (!d || (integer && d.scale !== 0)) fail(`${name} is not a ${integer ? 'base-unit integer' : 'decimal'} string: ${v}`);
  // Canonical form: no trailing fractional zeros, no trailing dot.
  if (!v.includes('.')) return v;
  const t = v.replace(/0+$/, '').replace(/\.$/, '');
  return t === '' ? '0' : t;
}

function ms(name, v) {
  if (!Number.isSafeInteger(v) || v < 0) fail(`${name} must be unix ms (integer)`);
  return v;
}

function subjectOf(o) {
  const s = o?.subject;
  if (!s || typeof s.subject_type !== 'string' || typeof s.subject_id !== 'string' || !s.subject_type || !s.subject_id) {
    fail('subject {subject_type, subject_id} is required (#156)');
  }
  return s;
}

function common(o, valueName, value) {
  if (!OBSERVATION_STATUSES.includes(o.status)) fail(`status ${JSON.stringify(o.status)} is outside the #119 vocabulary`);
  if (!REASON_OPTIONAL.has(o.status) && !o.reason) fail(`status ${o.status} needs a reason`);
  if (NO_VALUE.has(o.status) && value !== null) fail(`${valueName} must be null when status is ${o.status}`);
  if (!NO_VALUE.has(o.status) && value === null) fail(`${valueName} is required when status is ${o.status}`);
  const zero = value !== null && parseDecimal(value).int === 0n;
  if (o.status === 'observed_zero' && !zero) fail('observed_zero needs a zero value');
  if (o.status !== 'observed_zero' && zero) fail(`a zero ${valueName} must carry status observed_zero`);
  if (typeof o.source_id !== 'string' || !o.source_id) fail('source_id is required');
  if (typeof o.evidence_locator !== 'string' || !o.evidence_locator) fail('evidence_locator is required');
  const observed_at = ms('observed_at', o.observed_at);
  const ingested_at = ms('ingested_at', o.ingested_at);
  return {
    observed_at, ingested_at, clock_skew: observed_at > ingested_at ? 1 : 0,
    source_id: o.source_id, evidence_locator: o.evidence_locator, evidence_hash: o.evidence_hash ?? null,
    status: o.status, reason: o.reason ?? null, supersedes: o.supersedes ?? null,
  };
}

function newId(prefix) { return prefix + crypto.randomUUID().replace(/-/g, ''); }

// A restatement replaces a row of the same series only (#162). Superseding a
// row of another subject, definition, currency or pair would hide that row
// from every as-of read, so it is refused. The prior row is never changed.
const SAME_SERIES = {
  price_observations: ['subject_type', 'subject_id', 'quote_currency'],
  supply_observations: ['subject_type', 'subject_id', 'definition'],
  fx_observations: ['base', 'quote'],
  tvl_observations: ['subject_type', 'subject_id'],
  escrow_observations: ['bridged_deployment_id', 'escrow_account'],
  cap_observations: ['subject_type', 'subject_id', 'measure'],
  fdv_observations: ['subject_type', 'subject_id', 'measure'],
};

async function checkSupersedes(db, table, idCol, row) {
  if (row.supersedes === null || row.supersedes === undefined) return;
  const prior = await db.prepare(`SELECT * FROM ${table} WHERE ${idCol} = ?`).bind(row.supersedes).first();
  if (!prior) fail(`${table}: supersedes ${row.supersedes}, which is not a row of this table`);
  const differs = SAME_SERIES[table].filter((c) => prior[c] !== row[c]);
  if (differs.length) fail(`${table}: ${row.supersedes} is another series (${differs.join(', ')} differ); a restatement replaces a row of the same series only`);
}

// `ifLatest` = { match: { column: value }, id } makes the append conditional:
// the row is written only while the newest row matching `match` is still `id`
// (null: there is none). One statement decides, so two runs that both read
// "no row yet" cannot both append. Returns null when the row was not written.
async function insert(db, table, row, ifLatest = null) {
  const idCol = table.startsWith('cap_') ? 'cap_id' : table.startsWith('fdv_') ? 'fdv_id' : 'obs_id';
  await checkSupersedes(db, table, idCol, row);
  const cols = Object.keys(row);
  const marks = cols.map(() => '?').join(', ');
  const values = cols.map((c) => row[c]);
  if (!ifLatest) {
    await db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${marks})`).bind(...values).run();
    return row;
  }
  const by = Object.keys(ifLatest.match);
  const unknown = by.filter((c) => !cols.includes(c));
  if (!by.length || unknown.length) fail(`${table}: ifLatest names no column of this row (${unknown.join(', ') || 'empty'})`);
  const res = await db.prepare(
    `INSERT INTO ${table} (${cols.join(', ')}) SELECT ${marks} WHERE (SELECT ${idCol} FROM ${table}
       WHERE ${by.map((c) => `${c} = ?`).join(' AND ')} ORDER BY ingested_at DESC, rowid DESC LIMIT 1) IS ?`,
  ).bind(...values, ...by.map((c) => ifLatest.match[c]), ifLatest.id ?? null).run();
  return Number(res?.meta?.changes || 0) > 0 ? row : null;
}

// ---- append ----------------------------------------------------------------------

/**
 * Append a price observation. Returns { obs_id, clock_skew }, or null when
 * `ifLatest` is given and another row was appended first (see insert()).
 */
export async function appendPrice(db, o, { ifLatest = null } = {}) {
  const s = subjectOf(o);
  const price = exactString('price', o.price);
  if (!/^[A-Z]{3}$/.test(o.quote_currency || '')) fail('quote_currency must be ISO-4217');
  if (!SOURCE_KINDS.includes(o.source_kind)) fail(`source_kind must be one of ${SOURCE_KINDS.join(', ')}`);
  const row = {
    obs_id: newId('pob_'), subject_type: s.subject_type, subject_id: s.subject_id, ...common(o, 'price', price),
    quote_currency: o.quote_currency, price, source_kind: o.source_kind, aggregation_method: o.aggregation_method ?? null,
  };
  if (!await insert(db, 'price_observations', row, ifLatest)) return null;
  return { obs_id: row.obs_id, clock_skew: !!row.clock_skew };
}

function supplyRow(o) {
  const s = subjectOf(o);
  const amount = exactString('amount_base', o.amount_base, { integer: true });
  if (!SUPPLY_DEFINITIONS.includes(o.definition)) fail(`definition must be one of ${SUPPLY_DEFINITIONS.join(', ')}`);
  if (!ATTRIBUTIONS.includes(o.attribution)) fail(`attribution must be one of ${ATTRIBUTIONS.join(', ')}`);
  if (!Number.isInteger(o.decimals) || o.decimals < 0 || o.decimals > 36) fail('decimals must be an integer 0-36');
  if (o.units !== 'token' && o.units !== 'nft') fail("units must be 'token' or 'nft'");
  if (!o.methodology_ref) fail('methodology_ref is required');
  if (o.attribution === 'chain_derived' && (!o.chain_ref || !o.block_ref)) fail('chain-derived supply needs chain_ref and block_ref');
  const row = {
    obs_id: newId('sob_'), subject_type: s.subject_type, subject_id: s.subject_id, ...common(o, 'amount_base', amount),
    definition: o.definition, amount_base: amount, decimals: o.decimals, units: o.units, attribution: o.attribution,
    methodology_ref: o.methodology_ref, chain_ref: o.chain_ref ?? null, block_ref: o.block_ref ?? null,
  };
  return row;
}

/** The checks of appendSupply() without writing, for a caller that commits the row in a batch of its own (#158). */
export async function prepareSupply(db, o) {
  const row = supplyRow(o), cols = Object.keys(row);
  await checkSupersedes(db, 'supply_observations', 'obs_id', row);
  return { row, stmt: db.prepare(`INSERT INTO supply_observations (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...cols.map((c) => row[c])) };
}

/** Append a supply observation (base-unit integer string + decimals). `ifLatest` as in appendPrice. */
export async function appendSupply(db, o, { ifLatest = null } = {}) {
  const row = supplyRow(o);
  if (!await insert(db, 'supply_observations', row, ifLatest)) return null;
  return { obs_id: row.obs_id, clock_skew: !!row.clock_skew };
}

/**
 * Append the balance locked behind one bridged deployment (#164, migration
 * 0074). Both deployments must be registered for the same asset, and the
 * balance must be read on the escrow deployment's chain, in its decimals.
 */
export async function appendEscrow(db, o) {
  const amount = exactString('amount_base', o.amount_base, { integer: true });
  if (!Number.isInteger(o.decimals) || o.decimals < 0 || o.decimals > 36) fail('decimals must be an integer 0-36');
  if (!o.block_ref) fail('block_ref is required: an escrow balance is read at a finalized block');
  const find = (id) => db.prepare('SELECT * FROM registry_deployments WHERE id = ?').bind(id ?? '').first();
  const [bridged, escrow] = [await find(o.bridged_deployment_id), await find(o.escrow_deployment_id)];
  if (!bridged || !escrow) fail('bridged_deployment_id and escrow_deployment_id must be registered deployments');
  if (bridged.id === escrow.id || bridged.asset_id !== escrow.asset_id) fail('the escrow must be another deployment of the same asset');
  const chain_ref = `${escrow.chain_namespace}:${escrow.chain_reference}`;
  if (o.chain_ref !== undefined && o.chain_ref !== chain_ref) fail(`the escrow deployment is on ${chain_ref}, not ${o.chain_ref}`);
  if (escrow.decimals !== null && escrow.decimals !== o.decimals) fail(`the escrow deployment has ${escrow.decimals} decimals, not ${o.decimals}`);
  const account = String(o.escrow_account ?? '');
  if (!account.startsWith(`${chain_ref}:`) || !/^[-.%a-zA-Z0-9]{1,128}$/.test(account.slice(chain_ref.length + 1))) fail(`escrow_account must be a CAIP-10 account on ${chain_ref}`);
  // One spelling per account: a second one would be added as a second balance.
  const escrow_account = escrow.chain_namespace === 'eip155' ? account.toLowerCase() : account;
  if (escrow.chain_namespace === 'eip155' && !/:0x[0-9a-f]{40}$/.test(escrow_account)) fail('escrow_account is not an EVM address');
  const row = {
    obs_id: newId('eob_'), bridged_deployment_id: bridged.id, escrow_deployment_id: escrow.id, escrow_account,
    ...common(o, 'amount_base', amount), amount_base: amount, decimals: o.decimals, chain_ref, block_ref: String(o.block_ref),
  };
  await insert(db, 'escrow_observations', row);
  return { obs_id: row.obs_id, clock_skew: !!row.clock_skew };
}

/** Append a fiat FX observation: 1 base = rate quote, for fx_date. */
export async function appendFx(db, o) {
  const rate = exactString('rate', o.rate);
  if (!/^[A-Z]{3}$/.test(o.base || '') || !/^[A-Z]{3}$/.test(o.quote || '') || o.base === o.quote) fail('base/quote must be two different ISO-4217 codes');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.fx_date || '')) fail('fx_date (YYYY-MM-DD) is required');
  const row = {
    obs_id: newId('fob_'), subject_type: 'fx_pair', subject_id: `${o.base}/${o.quote}`, ...common(o, 'rate', rate),
    base: o.base, quote: o.quote, rate, fx_date: o.fx_date,
  };
  await insert(db, 'fx_observations', row);
  return { obs_id: row.obs_id, clock_skew: !!row.clock_skew };
}

/** Append a protocol TVL observation. TVL is never a market cap. */
export async function appendTvl(db, o) {
  const s = subjectOf(o);
  if (s.subject_type !== 'protocol') fail('TVL is a protocol measure');
  const tvl = exactString('tvl_usd', o.tvl_usd);
  const row = { obs_id: newId('tob_'), subject_type: s.subject_type, subject_id: s.subject_id, ...common(o, 'tvl_usd', tvl), tvl_usd: tvl };
  await insert(db, 'tvl_observations', row);
  return { obs_id: row.obs_id, clock_skew: !!row.clock_skew };
}

// ---- derived: circulating cap and FDV -------------------------------------------------

// How far a caller's recorded_at may differ from the writer's clock (#587).
// The stored recorded_at is always the writer's clock; a caller's value is
// only checked against it, so a derived row cannot be back-dated (or
// forward-dated) by its input.
export const RECORDED_AT_SKEW_MS = 60_000;

const ALLOWED_CAP_KEYS = new Set(['subject', 'effective_at', 'price_obs_id', 'supply_obs_id', 'fx_obs_id', 'max_age_ms', 'recorded_at', 'supersedes', 'source_policy_version']);

async function derive(db, o, clock, { table, idCol, prefix, measure, definitions, wrongDefinition }) {
  for (const k of Object.keys(o)) {
    if (!ALLOWED_CAP_KEYS.has(k)) fail(`${table} is computed from observation IDs only; unexpected field ${k}`);
  }
  const s = subjectOf(o);
  const effective_at = ms('effective_at', o.effective_at);
  // Trusted recording time (#587): the stored recorded_at is the writer's
  // clock, never the caller's claim. A pinned read bounds FDV by
  // recorded_at <= published_at, so a row written after a publication must
  // not be able to say it was recorded before it. A historical import or a
  // licensed backfill records at the time it runs, with the past date in
  // effective_at; it is new knowledge and shows in snapshots published after
  // it, never in one already published.
  const now = ms('now', clock?.now ?? Date.now());
  if (o.recorded_at !== undefined) {
    const claimed = ms('recorded_at', o.recorded_at);
    if (Math.abs(claimed - now) > RECORDED_AT_SKEW_MS) {
      fail(`${table}: recorded_at ${claimed} is not the write time ${now} (more than ${RECORDED_AT_SKEW_MS} ms apart); a derived row cannot be back-dated or forward-dated`);
    }
  }
  const recorded_at = now;
  const maxAge = o.max_age_ms ?? null;
  const price = o.price_obs_id ? await db.prepare('SELECT * FROM price_observations WHERE obs_id = ?').bind(o.price_obs_id).first() : null;
  const supply = o.supply_obs_id ? await db.prepare('SELECT * FROM supply_observations WHERE obs_id = ?').bind(o.supply_obs_id).first() : null;
  const fx = o.fx_obs_id ? await db.prepare('SELECT * FROM fx_observations WHERE obs_id = ?').bind(o.fx_obs_id).first() : null;
  // Identity: the price and the supply must be observations of the subject the
  // derived row is labelled with. (An FX row is keyed by its currency pair,
  // which the arithmetic checks against the price currency.)
  for (const [name, input] of [['price', price], ['supply', supply]]) {
    if (input && (input.subject_type !== s.subject_type || input.subject_id !== s.subject_id)) {
      fail(`${table} for ${s.subject_type} ${s.subject_id} cannot use ${name} observation ${input.obs_id} of ${input.subject_type} ${input.subject_id}`);
    }
  }
  // Availability: a row recorded at T uses only inputs ingested by T, the rule
  // the as-of readers apply. Compared with recorded_at, not effective_at, so a
  // derivation recorded now for a past date can use data that arrived late.
  for (const [name, input] of [['price', price], ['supply', supply], ['fx', fx]]) {
    if (input && input.ingested_at > recorded_at) {
      fail(`${table} recorded at ${recorded_at} cannot use ${name} observation ${input.obs_id} ingested at ${input.ingested_at}`);
    }
  }
  if (supply && !definitions.includes(supply.definition)) {
    fail(`${table} needs a ${definitions.join(' or ')} supply, got ${supply.definition} (${wrongDefinition})`);
  }
  const row = {
    [idCol]: newId(prefix), subject_type: s.subject_type, subject_id: s.subject_id, effective_at, measure,
    value: null, exact: null, sort_key: null,
    price_obs_id: price?.obs_id ?? null, supply_obs_id: supply?.obs_id ?? null, fx_obs_id: fx?.obs_id ?? null,
    price_staleness_ms: price ? effective_at - price.observed_at : null,
    supply_staleness_ms: supply ? effective_at - supply.observed_at : null,
    fx_staleness_ms: fx ? effective_at - fx.observed_at : null,
    arithmetic_version: CAP_MATH_VERSION, source_policy_version: o.source_policy_version ?? null,
    status: 'withheld', exclusion_reason: null,
    recorded_at, supersedes: o.supersedes ?? null,
  };
  const withhold = async (reason) => {
    row.exclusion_reason = reason;
    // A negative staleness (input observed after the effective time) is not
    // stored as a staleness; the exclusion reason says why.
    for (const k of ['price_staleness_ms', 'supply_staleness_ms', 'fx_staleness_ms']) if (row[k] !== null && row[k] < 0) row[k] = null;
    await insert(db, table, row);
    return { [idCol]: row[idCol], status: 'withheld', exclusion_reason: reason };
  };
  if (!price) return withhold('no-price');
  if (!supply) return withhold('no-supply');
  if (price.status !== 'observed') return withhold('price-unusable');
  if (supply.status !== 'observed' && supply.status !== 'observed_zero') return withhold('supply-unusable');
  if (price.quote_currency !== 'USD' && !fx) return withhold('no-fx');
  if (fx && fx.status !== 'observed') return withhold('fx-unusable');
  const ages = [row.price_staleness_ms, row.supply_staleness_ms, row.fx_staleness_ms].filter((x) => x !== null);
  if (ages.some((x) => x < 0 || (maxAge !== null && x > maxAge))) return withhold('stale-input');

  const r = circulatingCapUsd(
    { base: supply.amount_base, decimals: supply.decimals },
    { amount: price.price, currency: price.quote_currency },
    fx ? { base: fx.base, quote: fx.quote, rate: fx.rate, date: fx.fx_date, kind: 'fiat' } : undefined,
  );
  if (r.status !== CAP_STATUS.computed && r.status !== CAP_STATUS.observedZero) {
    return withhold(CAP_EXCLUSION_REASONS.includes(r.status) ? r.status : 'rejected-input');
  }
  Object.assign(row, { status: 'computed', value: r.value, exact: r.exact, sort_key: r.sortKey });
  await insert(db, table, row);
  return { [idCol]: row[idCol], status: 'computed', value: r.value, sort_key: r.sortKey };
}

/**
 * Compute and store a USD circulating market cap from stored observations.
 * Takes observation IDs only: a TVL or FDV figure has no way in. A
 * non-circulating supply observation is a TypeError (and a trigger backs it).
 * So is a price or supply observation of another subject, and any input
 * ingested after `recorded_at`; no row is stored in either case.
 *
 * `clock` ({ now }) is the writer's clock, injected by the job runner and by
 * tests; it is never read from input data. The stored `recorded_at` is
 * `clock.now` (default `Date.now()`). A `recorded_at` in `o` is only checked:
 * more than RECORDED_AT_SKEW_MS away from the clock is a TypeError, nothing
 * stored (#587).
 */
export function computeCap(db, o, clock) {
  return derive(db, o, clock, {
    table: 'cap_observations', idCol: 'cap_id', prefix: 'cap_', measure: MEASURE_CIRCULATING,
    definitions: ['circulating'], wrongDefinition: 'not-circulating',
  });
}

/** Fully diluted valuation: max (or total) supply × price. Its own table. */
export function computeFdv(db, o, clock) {
  return derive(db, o, clock, {
    table: 'fdv_observations', idCol: 'fdv_id', prefix: 'fdv_', measure: MEASURE_FDV,
    definitions: ['max', 'total'], wrongDefinition: 'not-total-or-max',
  });
}

// ---- read ------------------------------------------------------------------------

const NONE = Object.freeze({ status: 'none' });

// Latest row as of T: observed and ingested by T, and not replaced by a
// restatement ingested by T.
function latestSql(table, where) {
  return `SELECT * FROM ${table} o
     WHERE ${where} AND o.observed_at <= ? AND o.ingested_at <= ?
       AND NOT EXISTS (SELECT 1 FROM ${table} r WHERE r.supersedes = o.obs_id AND r.ingested_at <= ?)
     ORDER BY o.observed_at DESC, o.ingested_at DESC LIMIT 1`;
}

/** Latest price for a subject (optionally one source) as of T. Absence → {status:'none'}. */
export async function latestPrice(db, subject, { asOf = Date.now(), source_id } = {}) {
  const where = 'o.subject_type = ? AND o.subject_id = ?' + (source_id ? ' AND o.source_id = ?' : '');
  const binds = [subject.subject_type, subject.subject_id, ...(source_id ? [source_id] : []), asOf, asOf, asOf];
  return (await db.prepare(latestSql('price_observations', where)).bind(...binds).first()) || NONE;
}

/** Latest supply of one definition as of T. */
export async function latestSupply(db, subject, definition, { asOf = Date.now(), source_id } = {}) {
  if (!SUPPLY_DEFINITIONS.includes(definition)) fail('unknown supply definition');
  const where = 'o.subject_type = ? AND o.subject_id = ? AND o.definition = ?' + (source_id ? ' AND o.source_id = ?' : '');
  const binds = [subject.subject_type, subject.subject_id, definition, ...(source_id ? [source_id] : []), asOf, asOf, asOf];
  return (await db.prepare(latestSql('supply_observations', where)).bind(...binds).first()) || NONE;
}

/** All inputs of one cap observation, with its derived state. */
export async function capInputs(db, capId) {
  const cap = await db.prepare('SELECT * FROM cap_observations WHERE cap_id = ?').bind(capId).first();
  if (!cap) return null;
  const [price, supply, fx, restatement] = await Promise.all([
    cap.price_obs_id ? db.prepare('SELECT * FROM price_observations WHERE obs_id = ?').bind(cap.price_obs_id).first() : null,
    cap.supply_obs_id ? db.prepare('SELECT * FROM supply_observations WHERE obs_id = ?').bind(cap.supply_obs_id).first() : null,
    cap.fx_obs_id ? db.prepare('SELECT * FROM fx_observations WHERE obs_id = ?').bind(cap.fx_obs_id).first() : null,
    db.prepare('SELECT cap_id FROM cap_observations WHERE supersedes = ?').bind(capId).first(),
  ]);
  return { cap, state: restatement ? 'restated' : cap.status, restated_by: restatement?.cap_id ?? null, price, supply, fx };
}

/** The SQL of the two named queries, exported for EXPLAIN QUERY PLAN tests. */
export const NAMED_QUERIES = Object.freeze({
  latestPriceBySource: latestSql('price_observations', 'o.subject_type = ? AND o.subject_id = ? AND o.source_id = ?'),
  latestSupplyBySource: latestSql('supply_observations', 'o.subject_type = ? AND o.subject_id = ? AND o.definition = ? AND o.source_id = ?'),
  capInputs: `SELECT c.cap_id, p.price, s.amount_base, s.decimals, f.rate
                FROM cap_observations c
                LEFT JOIN price_observations p ON p.obs_id = c.price_obs_id
                LEFT JOIN supply_observations s ON s.obs_id = c.supply_obs_id
                LEFT JOIN fx_observations f ON f.obs_id = c.fx_obs_id
               WHERE c.cap_id = ?`,
});
