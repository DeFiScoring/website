// worker/lib/cohort-selection.js — first-cohort selection, reconciliation
// worksheet, publication reconciliation (#589) and shadow comparison (#169).
// ----------------------------------------------------------------------------
// Procedure: docs/methodology/first-cohort-selection.md (SELECTION_VERSION).
// Pure: reads no tables. The caller gathers each candidate's current
// inclusion decision (#153), its latest price and supply observations (#160)
// and source flags (#161), and passes the members this returns to the #165
// snapshot builder.
//
// The first N are the N largest by comparable USD circulating cap among
// candidates that the inclusion policy includes and that carry no
// withholding flag. Every candidate that is larger than the Nth (or whose
// size cannot be compared) and is not ranked is listed in the queue with
// its reason. The list is an output of the procedure; nobody picks it.
// ----------------------------------------------------------------------------

import { circulatingCapUsd, parseDecimal, CAP_STATUS } from './cap-math.js';

export const SELECTION_VERSION = '1.0.0';
export const SELECTION_URL = '/docs/methodology/first-cohort-selection/';
export const WORKSHEET_VERSION = '1.0.0';

// Flags that make an included candidate a withheld row (#165 FLAG_REASONS).
const FLAGS = ['underCorrection', 'licenceRestricted', 'conflictingSources', 'unreconciled'];
const FLAG_REASON = {
  underCorrection: 'under-correction', licenceRestricted: 'licence-restricted',
  conflictingSources: 'conflicting-sources', unreconciled: 'unreconciled-representation',
};

const cmpBytes = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const capInt = (cap) => parseDecimal(cap.value).int;

function comparableCap(c) {
  if (!c.price || !c.supply) return null;
  const cap = circulatingCapUsd(
    { base: c.supply.base, decimals: c.supply.decimals },
    { amount: c.price.amount, currency: c.price.currency },
    c.fx ? { ...c.fx } : undefined,
  );
  return cap.status === CAP_STATUS.computed ? cap : null;
}

/**
 * selectCohort(candidates, { size })
 *   candidate = { subject: {subject_type, subject_id}, inclusion: {decision, reasons},
 *                 price?, supply?, fx?, flags?, inputs? }
 *   price/supply/fx carry observed_at (ISO) as the snapshot builder expects.
 * Returns { version, size, selected, cutoff, members, queue }.
 */
export function selectCohort(candidates, { size = 25 } = {}) {
  if (!Number.isInteger(size) || size < 1) throw new TypeError('size must be a positive integer');
  const seen = new Set();
  const contenders = [], members = [], others = [];
  for (const c of candidates) {
    const id = c?.subject?.subject_id;
    if (!id || !c.subject.subject_type) throw new TypeError('each candidate needs a subject');
    if (seen.has(id)) throw new TypeError(`duplicate candidate ${id}`);
    seen.add(id);
    const cap = comparableCap(c);
    const base = { subject_type: c.subject.subject_type, subject_id: id, inputs: c.inputs ?? null };
    const dec = c.inclusion?.decision || 'pending';
    const reasons = (c.inclusion?.reasons || []).join(',');
    if (dec === 'excluded') { others.push({ c, cap, row: 'excluded', reason: reasons || 'inclusion-policy', member: { ...base, decision: 'excluded', reason: reasons || 'inclusion-policy' } }); continue; }
    if (dec === 'unranked') { others.push({ c, cap, row: 'excluded', reason: `unranked:${reasons}`, member: { ...base, decision: 'excluded', reason: `unranked:${reasons}` } }); continue; }
    if (dec !== 'included') { others.push({ c, cap, row: 'pending', reason: reasons || 'inclusion-pending', member: { ...base, decision: 'pending', reason: reasons || 'inclusion-pending' } }); continue; }
    const eligible = { ...base, decision: 'eligible', price: c.price, supply: c.supply, fx: c.fx, flags: c.flags };
    const flag = FLAGS.find((f) => c.flags?.[f]);
    if (flag || !cap) {
      // Included by policy but not rankable now: a withheld row with its reason.
      others.push({ c, cap, row: 'withheld', reason: flag ? FLAG_REASON[flag] : (!c.supply ? 'no-attributable-supply' : !c.price ? 'no-price' : 'cap-not-computed'), member: eligible });
      continue;
    }
    contenders.push({ c, cap, member: eligible });
  }
  contenders.sort((a, b) => {
    const x = capInt(a.cap), y = capInt(b.cap);
    return x > y ? -1 : x < y ? 1 : cmpBytes(a.c.subject.subject_id, b.c.subject.subject_id);
  });
  const chosen = contenders.slice(0, size);
  const rest = contenders.slice(size);
  const cutoff = chosen.length === size ? chosen[size - 1].cap.value : null;
  for (const x of chosen) members.push(x.member);
  // Withheld rows stay in the snapshot (and in its denominator); candidates
  // that are excluded, unranked, pending or below the cut-off are kept as
  // excluded/pending rows so the snapshot lists the whole candidate set.
  for (const o of others) members.push(o.member);
  for (const r of rest) {
    members.push({ subject_type: r.member.subject_type, subject_id: r.member.subject_id, inputs: r.member.inputs, decision: 'excluded', reason: 'outside-cohort-size' });
  }
  const larger = (cap) => cutoff === null || cap === null || capInt(cap) > parseDecimal(cutoff).int;
  const queue = others.filter((o) => larger(o.cap)).map((o) => ({
    subject_id: o.c.subject.subject_id, row_status: o.row, reason: o.reason,
    comparable_cap: o.cap ? o.cap.value : null, cap_comparable: !!o.cap,
  })).sort((a, b) => cmpBytes(a.subject_id, b.subject_id));
  return {
    version: SELECTION_VERSION, size, cutoff,
    selected: chosen.map((x) => x.c.subject.subject_id),
    short: chosen.length < size ? size - chosen.length : 0,
    members, queue,
  };
}

/**
 * Reconciliation worksheet for a published snapshot: for each row, the
 * observations used, their sources, definitions and ages, the netting
 * applied and the cap recomputed from the observations; or the exception.
 *   observations: { price: Map obs_id -> price_observations row, supply: Map, fx: Map }
 */
export function buildWorksheet({ header, rows, observations, selection }) {
  const at = Date.parse(header.snapshot_at);
  const out = rows.map((r) => {
    const inputs = typeof r.inputs === 'string' ? JSON.parse(r.inputs) : (r.inputs || {});
    const base = { subject_id: r.subject_id, row_status: r.row_status, rank: r.rank ?? null };
    if (r.row_status !== 'ranked') return { ...base, exception: r.reason };
    const p = observations.price.get(inputs?.price_obs_id), s = observations.supply.get(inputs?.supply_obs_id);
    const f = inputs?.fx_obs_id ? observations.fx?.get(inputs.fx_obs_id) : null;
    if (!p || !s) return { ...base, exception: 'observation-not-found', reconciled: false };
    const cap = circulatingCapUsd(
      { base: s.amount_base, decimals: s.decimals },
      { amount: p.price, currency: p.quote_currency },
      f ? { base: f.base, quote: f.quote, rate: f.rate, date: f.fx_date, kind: 'fiat' } : undefined,
    );
    return {
      ...base,
      price: { obs_id: p.obs_id, value: p.price, currency: p.quote_currency, source_id: p.source_id, observed_at: new Date(p.observed_at).toISOString(), age_s: Math.floor((at - p.observed_at) / 1000) },
      supply: { obs_id: s.obs_id, amount_base: s.amount_base, decimals: s.decimals, definition: s.definition, attribution: s.attribution, source_id: s.source_id, observed_at: new Date(s.observed_at).toISOString(), age_s: Math.floor((at - s.observed_at) / 1000) },
      fx: f ? { obs_id: f.obs_id, rate: f.rate, fx_date: f.fx_date } : null,
      netting: Array.isArray(inputs?.netted) ? inputs.netted : [],
      cap_published: r.cap_value,
      cap_recomputed: cap.status === CAP_STATUS.computed ? cap.value : null,
      reconciled: cap.status === CAP_STATUS.computed && cap.value === r.cap_value,
    };
  });
  return {
    worksheet_version: WORKSHEET_VERSION,
    snapshot_id: header.snapshot_id, content_hash: header.content_hash, snapshot_at: header.snapshot_at,
    selection: selection ? { version: selection.version, url: SELECTION_URL, size: selection.size, cutoff: selection.cutoff, queue: selection.queue } : null,
    rows: out,
    summary: {
      ranked: out.filter((x) => x.row_status === 'ranked').length,
      reconciled: out.filter((x) => x.reconciled === true).length,
      exceptions: out.filter((x) => x.exception).length,
    },
  };
}

/**
 * Publication precondition (#589): every ranked row must reconcile with the
 * observations its `inputs` cite. This is the worksheet's recomputation plus
 * the subject rule of #588. No job calls it yet (#165, #169); the publishing
 * job is to refuse publication unless `ok` is true.
 *
 * A ranked row is unreconciled, for the first reason that applies, when
 *   observation-not-found  its price or supply observation is not in the maps
 *                          (a ranked row that cites nothing is one of these);
 *   foreign-subject        a cited price or supply observation belongs to
 *                          another subject: another id, or the same id under
 *                          another subject type. An FX row has no subject;
 *   value-mismatch         the cap recomputed from the cited price, supply and
 *                          FX observations is not the published cap_value.
 *
 * Netting: the cited supply observation is the supply the cap is expected to
 * come from. A `netted` list in the inputs is carried into the report and
 * adjusts nothing, because its entries have no contracted amounts yet (#164).
 * A netted row therefore reconciles only when its cited supply observation
 * already is the supply after netting; otherwise it is a value-mismatch.
 *   observations: as for buildWorksheet.
 */
export function reconcileSnapshot({ header, rows, observations }) {
  const ws = buildWorksheet({ header, rows, observations });
  const unreconciled = [];
  rows.forEach((r, i) => {
    if (r.row_status !== 'ranked') return;
    const w = ws.rows[i];
    const inputs = (typeof r.inputs === 'string' ? JSON.parse(r.inputs) : r.inputs) || {};
    const foreign = [['price', observations.price.get(inputs.price_obs_id)], ['supply', observations.supply.get(inputs.supply_obs_id)]]
      .filter(([, o]) => o && (o.subject_type !== r.subject_type || o.subject_id !== r.subject_id))
      .map(([input, o]) => ({ input, obs_id: o.obs_id, subject_type: o.subject_type, subject_id: o.subject_id }));
    const reason = w.exception || (foreign.length ? 'foreign-subject' : w.reconciled ? null : 'value-mismatch');
    if (!reason) return;
    unreconciled.push({
      subject_type: r.subject_type, subject_id: r.subject_id, rank: r.rank, reason,
      cap_published: r.cap_value, cap_recomputed: w.cap_recomputed ?? null,
      price_obs_id: inputs.price_obs_id ?? null, supply_obs_id: inputs.supply_obs_id ?? null, fx_obs_id: inputs.fx_obs_id ?? null,
      netting: Array.isArray(inputs.netted) ? inputs.netted : [],
      ...(foreign.length ? { foreign } : {}),
    });
  });
  const ranked = rows.filter((r) => r.row_status === 'ranked').length;
  return {
    ok: unreconciled.length === 0,
    snapshot_at: header.snapshot_at, content_hash: header.content_hash,
    ranked, reconciled: ranked - unreconciled.length, unreconciled,
  };
}

/**
 * Shadow comparison: every rank difference between snapshot N and N+1 must
 * be explained by input changes. A subject whose own inputs did not change
 * is explained only by subjects with changed inputs that crossed it.
 *   a, b = { rows } (rank_snapshot_rows-shaped, inputs JSON or object)
 */
export function explainShadowDiff(a, b) {
  const key = (r) => { const i = typeof r.inputs === 'string' ? JSON.parse(r.inputs) : (r.inputs || {}); return `${i?.price_obs_id ?? ''}|${i?.supply_obs_id ?? ''}|${i?.fx_obs_id ?? ''}`; };
  const A = new Map(a.rows.map((r) => [r.subject_id, r])), B = new Map(b.rows.map((r) => [r.subject_id, r]));
  const changed = new Set();
  for (const [id, rb] of B) { const ra = A.get(id); if (!ra || key(ra) !== key(rb) || ra.row_status !== rb.row_status) changed.add(id); }
  for (const id of A.keys()) if (!B.has(id)) changed.add(id);
  const out = [];
  for (const [id, rb] of B) {
    const ra = A.get(id);
    const from = ra?.rank ?? null, to = rb.rank ?? null;
    if (from === to) continue;
    if (changed.has(id)) { out.push({ subject_id: id, from, to, explained_by: 'own-inputs' }); continue; }
    const crossers = [...changed].filter((o) => {
      const oa = A.get(o)?.rank ?? null, ob = B.get(o)?.rank ?? null;
      const beforeA = oa !== null && from !== null && oa < from, beforeB = ob !== null && to !== null && ob < to;
      return beforeA !== beforeB;
    }).sort();
    out.push({ subject_id: id, from, to, explained_by: crossers.length ? crossers : null });
  }
  out.sort((x, y) => cmpBytes(x.subject_id, y.subject_id));
  return { changes: out, unexplained: out.filter((x) => x.explained_by === null).map((x) => x.subject_id) };
}
