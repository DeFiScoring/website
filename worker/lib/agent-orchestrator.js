// worker/lib/agent-orchestrator.js — deterministic coordinator for scoped
// Workers AI specialists and one optional editor (#863).
// ----------------------------------------------------------------------------
// The coordinator, not a model, decides task count, mode and spend. It runs a
// compiled plan (#862) against one Workers AI binding (a mock in tests):
//
//   reserve (#858) → allocate per task → dispatch once → run tasks in plan
//   order → verify claims (#864) → editor sees only approved outputs →
//   price accepted receipts (#857) → settle once (#859)
//
// Inputs are scoped per specialist: portfolio gets precomputed measures, trade
// flow gets the reconciled ledger, source gets permitted dated claims. Model
// output may only contain { claims, summary }; tool calls, actions (approve,
// transfer, allocate budget, pick a client) are rejected. Run state is kept
// per job so a resumed run never dispatches or pays twice, and a timeout with
// uncertain completion is reconciled from the binding's receipt log before
// any repeat. A superseded epoch halts later tasks. Whatever happens, the
// deterministic report is returned.
// ----------------------------------------------------------------------------

import { runAttempt, supersede } from './ai-adapter.js';
import { priceRun, PRICE_BOOK } from './usage-pricebook.js';
import { checkTaskPin, planStillValid } from './agent-plan.js';
import { verifyClaims, checkEditor, fallback, stripReasoning } from './claim-verify.js';
import { hashOf } from './pi-hash.js';

export const OUTPUT_SCHEMA = 'specialist-output/1';
const FORBIDDEN_KEYS = ['tool_calls', 'actions', 'approve', 'transfer', 'allocate_budget', 'client', 'spawn'];

function scopedInput(task, inputs, rights) {
  if (task === 'portfolio') return inputs.portfolio_measures ? { measures: inputs.portfolio_measures } : null;
  if (task === 'trade_flow') return inputs.reconciled_ledger ? { flows: inputs.reconciled_ledger } : null;
  if (task === 'source') {
    if (!rights.news) return null;
    const claims = (inputs.dated_claims || []).filter((c) => c.allowed_use !== false);
    return claims.length ? { claims } : null;
  }
  return null;
}

function parseOutput(text) {
  let o;
  try { o = JSON.parse(text); } catch { return { ok: false, code: 'not_json' }; }
  if (!o || typeof o !== 'object') return { ok: false, code: 'not_object' };
  for (const k of FORBIDDEN_KEYS) if (k in o) return { ok: false, code: 'forbidden_field_' + k };
  o = stripReasoning(o);
  if (!Array.isArray(o.claims)) return { ok: false, code: 'schema' };
  return { ok: true, output: o };
}

export function emptyRunStore() { return { runs: new Map() }; }

/**
 * ctx: { plan, quote_key, scope (ledger reserve scope), ledger, binding, inputs, rights, ledgerFacts,
 *        current_view, epoch, currentEpoch(), deterministic, now, timeout_ms, signal, tariff_multiplier }
 */
export async function runPlan(store, ctx) {
  const { plan, ledger } = ctx;
  const deterministic = ctx.deterministic;
  const still = planStillValid(plan, ctx.current_view);
  if (!still.ok) return { status: 'halted', reason: 'plan_invalid', changed: still.changed, deterministic };
  if (plan.max_calls === 0) return { status: 'deterministic_only', calls: 0, deterministic };

  const res = ledger.reserve({ key: ctx.quote_key, scope: ctx.scope, now: ctx.now });
  if (!res.ok) return { status: 'not_reserved', reason: res.code, deterministic, calls: 0 };
  const job = res.job;
  let run = store.runs.get(job.job_id);
  if (!run) {
    run = { job_id: job.job_id, tasks: new Map(), receipts: [], records: [], settled: null, epoch: ctx.epoch };
    store.runs.set(job.job_id, run);
    const per = job.max_nano / BigInt(plan.tasks.length);
    const al = ledger.allocate(ctx.quote_key, plan.tasks.map((t) => ({ task: t.task, max_nano: per })));
    if (!al.ok) return { status: 'not_reserved', reason: al.code, deterministic, calls: 0 };
    const d = ledger.dispatch(ctx.quote_key);
    if (!d.ok) return { status: 'not_dispatched', reason: d.code, deterministic, calls: 0 };
  }
  if (run.settled) return { ...run.settled, resumed: true };

  let calls = 0;
  const approved = [];
  for (const t of plan.tasks) {
    if (ctx.currentEpoch() !== run.epoch) { run.halted = 'superseded_epoch'; break; }
    if (ctx.signal?.aborted) { run.halted = 'canceled'; break; }
    const prior = run.tasks.get(t.task);
    if (prior && ['accepted', 'rejected', 'unavailable', 'failed'].includes(prior.state)) { if (prior.state === 'accepted') approved.push(prior); continue; }
    if (prior && prior.state === 'uncertain') {
      // Reconcile before any repeat: did the provider complete it?
      const found = ctx.binding.lookup ? ctx.binding.lookup(prior.request_id) : null;
      if (!found) { run.tasks.set(t.task, { ...prior, state: 'failed', reason: 'uncertain_not_completed' }); continue; }
      run.receipts = run.receipts.filter((x) => x.request_id !== prior.request_id);   // the timed-out attempt is replaced by the reconciled one
      run.receipts.push(found.receipt);
      const p = parseOutput(found.output);
      const rec = { task: t.task, state: p.ok ? 'accepted_pending_verify' : 'rejected', output: p.output, request_id: prior.request_id, receipt: found.receipt };
      run.tasks.set(t.task, rec);
      if (p.ok) approved.push(rec);
      continue;
    }
    if (t.task === 'editor') continue;   // editor runs after verification
    const input = scopedInput(t.task, ctx.inputs, ctx.rights || {});
    if (!input) { run.tasks.set(t.task, { task: t.task, state: 'unavailable', reason: t.task === 'source' && !ctx.rights?.news ? 'rights_denied' : 'source_lost' }); continue; }
    const pin = checkTaskPin(plan, t.task, { pin: ctx.inputs.pin });
    if (!pin.ok) { run.tasks.set(t.task, { task: t.task, state: 'unavailable', reason: pin.code }); continue; }
    const request_id = `${job.job_id}:${t.task}`;
    const a = await runAttempt(ctx.binding, { model: t.model, messages: [{ role: 'user', content: JSON.stringify({ template: t.prompt_hash, input }) }],
      max_tokens: t.limits.output_tokens, request_id, timeout_ms: ctx.timeout_ms ?? 30_000, signal: ctx.signal, now: ctx.now });
    calls++;
    if (a.receipt) run.receipts.push(a.receipt);
    if (!a.ok) {
      run.tasks.set(t.task, { task: t.task, state: a.code === 'timed_out' ? 'uncertain' : 'failed', reason: a.code, request_id });
      continue;
    }
    if ((a.receipt.usage?.prompt_tokens ?? 0) > t.limits.input_tokens || (a.receipt.usage?.completion_tokens ?? 0) > t.limits.output_tokens) {
      run.tasks.set(t.task, { task: t.task, state: 'rejected', reason: 'token_envelope_exceeded', request_id }); continue;
    }
    const p = parseOutput(a.output);
    const rec = { task: t.task, state: p.ok ? 'accepted_pending_verify' : 'rejected', reason: p.ok ? null : p.code, output: p.output, request_id, receipt: a.receipt };
    run.tasks.set(t.task, rec);
    if (p.ok) approved.push(rec);
  }

  // Verify specialist claims against the risk ledger.
  const verification = verifyClaims(approved.map((x) => ({ task: x.task, claims: x.output.claims })), ctx.ledgerFacts);
  for (const x of approved) {
    const mine = verification.results.filter((v) => v.task === x.task);
    x.state = mine.some((v) => v.critical) ? 'rejected' : (x.output.claims.length ? 'accepted' : 'rejected');
    if (!x.output.claims.length) x.reason = 'empty_result';
    if (mine.some((v) => v.critical)) x.reason = 'critical_flag';
    run.records.push({ run: job.job_id, task: x.task, model: x.receipt.model, schema: OUTPUT_SCHEMA, receipt: x.receipt.request_id,
      source_refs: [...new Set(x.output.claims.flatMap((c) => c.sources || []))], result_digest: hashOf(x.output) });
  }

  // Editor: only approved structured outputs, only if the plan has one and nothing halted.
  let narrative = null;
  const editorTask = plan.tasks.find((t) => t.task === 'editor');
  const accepted = approved.filter((x) => x.state === 'accepted');
  if (editorTask && !run.halted && accepted.length && !run.tasks.has('editor')) {
    const visible = accepted.map((x) => ({ task: x.task, claims: x.output.claims.filter((c) => verification.results.find((v) => v.claim_id === c.id)?.class === 'supported') }));
    const request_id = `${job.job_id}:editor`;
    const a = await runAttempt(ctx.binding, { model: editorTask.model, messages: [{ role: 'user', content: JSON.stringify({ approved: visible }) }], max_tokens: editorTask.limits.output_tokens, request_id, timeout_ms: ctx.timeout_ms ?? 30_000, now: ctx.now });
    calls++;
    if (a.receipt) run.receipts.push(a.receipt);
    const p = a.ok ? parseOutput(a.output) : { ok: false, code: a.code };
    const ed = p.ok ? checkEditor(p.output.summary || '', verification) : { accepted: false, reason: p.code };
    run.tasks.set('editor', { task: 'editor', state: ed.accepted ? 'accepted' : 'rejected', reason: ed.reason ?? null, request_id, receipt: a.receipt });
    if (ed.accepted) { narrative = ed; run.records.push({ run: job.job_id, task: 'editor', model: a.receipt.model, schema: OUTPUT_SCHEMA, receipt: request_id, source_refs: [], result_digest: ed.text_digest }); }
  }

  // Price only accepted work; everything else is waived. Settle once.
  const acceptedIds = new Set([...run.tasks.values()].filter((x) => x.state === 'accepted').map((x) => x.request_id));
  const billable = supersede(run.receipts).filter((r) => acceptedIds.has(r.request_id));
  const priced = priceRun(billable, PRICE_BOOK, { qualified_override: ctx.qualified_override === true });
  const anyAccepted = acceptedIds.size > 0;
  const uncertain = [...run.tasks.values()].some((x) => x.state === 'uncertain');
  if (uncertain && !run.halted) {
    ledger.markUncertain(ctx.quote_key);
    return { status: 'uncertain', job_id: job.job_id, calls, deterministic, tasks: summarize(run) };
  }
  const settle = ledger.settle(ctx.quote_key, { nano: anyAccepted ? priced.nano : 0n, accepted_digest: anyAccepted ? hashOf([...acceptedIds].sort()) : null,
    rate_revision: ctx.scope.rate_revision, callback_id: `${job.job_id}:settle` }, ctx.now);
  const out = {
    status: run.halted ? 'halted' : verification.blocked && !anyAccepted ? 'fallback' : 'complete',
    reason: run.halted ?? null,
    job_id: job.job_id, calls, deterministic,
    narrative: narrative ? narrative.text : null,
    verification: { supported: verification.results.filter((v) => v.class === 'supported').map((v) => ({ claim_id: v.claim_id, kind: v.kind, subject: v.subject, value: v.value })),
      disagreements: verification.disagreements, critical: verification.critical.map((c) => ({ claim_id: c.claim_id, critical: c.critical, rule: c.rule })), inserted: verification.inserted },
    fallback: verification.blocked ? fallback(deterministic, verification, { run_id: job.job_id }) : null,
    records: run.records,
    charge: { charged_nano: settle.charged_nano ?? 0n, released_nano: settle.released_nano ?? 0n, reason: settle.reason ?? null },
    tasks: summarize(run),
  };
  run.settled = out;
  return out;
}

function summarize(run) {
  return [...run.tasks.values()].map((x) => ({ task: x.task, state: x.state, reason: x.reason ?? null }));
}
