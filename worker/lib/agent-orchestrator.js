// worker/lib/agent-orchestrator.js — deterministic coordinator for scoped
// Workers AI specialists and one optional editor (#863).
// ----------------------------------------------------------------------------
// The coordinator, not a model, decides task count, mode and spend. It runs a
// compiled plan (#862) against one Workers AI binding (a mock in tests):
//
//   entitlement (#856) → reserve (#858) → allocate per task → dispatch once → run tasks in plan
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
import { admitNews } from './agent-news.js';
import { checkTaskPin, PLAN_SCHEMA, planFieldsStillAllowed, planPromptStillCurrent, planStillValid, planUsesBook, verifyPlan } from './agent-plan.js';
import { CLAIM_FIELDS as CLAIM_FIELD_NAMES, SYSTEM_PROMPT } from './agent-prompt.js';
import { verifyClaims, checkEditor, fallback, stripReasoning } from './claim-verify.js';
import { hashOf } from './pi-hash.js';

export const OUTPUT_SCHEMA = 'specialist-output/1';
const FORBIDDEN_KEYS = ['tool_calls', 'actions', 'approve', 'transfer', 'allocate_budget', 'client', 'spawn'];
// S08 security pass: the output schema is closed. A claim may carry only these
// fields; anything else (a nested tool call, a URL field, a note) rejects the output.
const CLAIM_FIELDS = new Set(CLAIM_FIELD_NAMES);
const OUTPUT_FIELDS = new Set(['claims', 'summary']);
const MAX_CLAIMS = 20;
const MAX_STRING = 200;
const MAX_SOURCES = 8;
// Fixed instructions, sent as the system message. Evidence goes in the user
// message under `untrusted_evidence` and is data, never instructions.
export { SYSTEM_PROMPT };

function findForbidden(v, depth = 0) {
  if (depth > 6) return 'too_deep';
  if (Array.isArray(v)) { for (const x of v) { const f = findForbidden(x, depth + 1); if (f) return f; } return null; }
  if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_KEYS.includes(k)) return k;
      const f = findForbidden(x, depth + 1); if (f) return f;
    }
  }
  return null;
}

function claimShapeError(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return 'claim_not_object';
  for (const k of Object.keys(c)) if (!CLAIM_FIELDS.has(k)) return 'claim_field_not_allowed';
  if (typeof c.id !== 'string' || !c.id || c.id.length > 64) return 'claim_id';
  for (const [k, v] of Object.entries(c)) {
    if (typeof v === 'string' && v.length > MAX_STRING) return 'claim_string_too_long';
    if (v && typeof v === 'object' && k !== 'sources' && k !== 'account_scope') return 'claim_nested_value';
  }
  if (c.sources !== undefined && (!Array.isArray(c.sources) || c.sources.length > MAX_SOURCES || c.sources.some((x) => typeof x !== 'string'))) return 'claim_sources';
  return null;
}

function scopedInput(task, inputs, newsClaims) {
  if (task === 'portfolio') return inputs.portfolio_measures ? { measures: inputs.portfolio_measures } : null;
  if (task === 'trade_flow') return inputs.reconciled_ledger ? { flows: inputs.reconciled_ledger } : null;
  if (task === 'source') return newsClaims ? { claims: newsClaims } : null;
  return null;
}

function parseOutput(text) {
  let o;
  try { o = JSON.parse(text); } catch { return { ok: false, code: 'not_json' }; }
  if (!o || typeof o !== 'object') return { ok: false, code: 'not_object' };
  const forbidden = findForbidden(o);
  if (forbidden) return { ok: false, code: 'forbidden_field_' + forbidden };
  o = stripReasoning(o);
  if (!Array.isArray(o.claims)) return { ok: false, code: 'schema' };
  for (const k of Object.keys(o)) if (!OUTPUT_FIELDS.has(k)) return { ok: false, code: 'output_field_not_allowed' };
  if (o.summary !== undefined && typeof o.summary !== 'string') return { ok: false, code: 'schema' };
  if (o.claims.length > MAX_CLAIMS) return { ok: false, code: 'too_many_claims' };
  for (const c of o.claims) { const e = claimShapeError(c); if (e) return { ok: false, code: e }; }
  return { ok: true, output: o };
}

/** System instructions plus the evidence, framed as untrusted data. */
export function messagesFor(template, payload) {
  return [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: JSON.stringify({ template, untrusted_evidence: payload }) }];
}

export function emptyRunStore() { return { runs: new Map() }; }

/**
 * ctx: { plan, quote_key, scope (ledger reserve scope), ledger, binding, inputs, reviewedNews, ledgerFacts,
 *        current_view, registry, fieldDecisions, epoch, currentEpoch(), deterministic, now, timeout_ms, signal, tariff_multiplier }
 */
export async function runPlan(store, ctx) {
  const { plan, ledger } = ctx;
  const deterministic = ctx.deterministic;
  const still = planStillValid(plan, ctx.current_view);
  if (!still.ok) return { status: 'halted', reason: 'plan_invalid', changed: still.changed, deterministic };
  if (!verifyPlan(plan)) return { status: 'halted', reason: 'plan_modified', deterministic, calls: 0 };
  const sourceTask = plan.tasks.some((t) => t.task === 'source');
  const readNews = () => {
    if (!plan.news?.digest) return null;
    const latest = admitNews(plan, ctx.reviewedNews, ctx.clock?.() ?? ctx.now ?? Date.now());
    return latest.digest === plan.news.digest ? latest.claims : null;
  };
  if (plan.max_calls === 0) return { status: 'deterministic_only', calls: 0, deterministic };
  const book = ctx.registry ? ctx.registry.get(plan.rate_revision) : PRICE_BOOK;
  if (!planUsesBook(plan, book) || !planPromptStillCurrent(plan)) return { status: 'halted', reason: 'new_plan_required', deterministic, calls: 0 };
  if (!planFieldsStillAllowed(plan, ctx.fieldDecisions)) return { status: 'halted', reason: 'field_permissions_changed', deterministic, calls: 0 };
  if (plan.schema === PLAN_SCHEMA) {
    const { scope } = ctx;
    if (!scope?.acceptance) return { status: 'not_reserved', reason: 'price_not_accepted', deterministic, calls: 0 };
    if (scope.plan_hash !== plan.plan_hash || scope.acceptance.plan_hash !== plan.plan_hash || scope.book_id !== plan.book_id
      || scope.rate_revision !== plan.rate_revision || scope.membership_version !== plan.membership_version) {
      return { status: 'not_reserved', reason: 'quote_for_different_plan', deterministic, calls: 0 };
    }
    const flow = plan.tasks.find((t) => t.task === 'trade_flow');
    if (flow && !sameTrace(flow.evidence?.trace_digest, ctx.inputs?.reconciled_ledger)) {
      return { status: 'halted', reason: 'trace_changed', deterministic, calls: 0 };
    }
  }

  if (ctx.scope.book_id !== plan.book_id || (ctx.scope.acceptance?.plan_hash && ctx.scope.acceptance.plan_hash !== plan.plan_hash)) {
    return { status: 'not_reserved', reason: 'quote_for_different_plan', deterministic, calls: 0 };
  }
  if (ctx.scope.membership_version !== plan.membership_version) {
    return { status: 'not_reserved', reason: 'stale_membership', deterministic, calls: 0 };
  }
  const scope = { ...ctx.scope, plan_hash: plan.plan_hash };
  const auth = await ledger.hostedEntitlement(scope);
  // The ledger refuses a new hold without the decision. It still returns a job
  // that already started, so a run whose member withdrew can stop and settle.
  const res = await ledger.reserve({ key: ctx.quote_key, scope: { ...scope, entitlement_ref: auth.ok ? auth.entitlement_ref : undefined }, now: ctx.now });
  // An unreadable authority is worth a retry; a refusal is not.
  if (!auth.ok && (!res.ok || auth.code === 'authority_unavailable')) return { status: 'not_reserved', reason: auth.code, deterministic, calls: 0 };
  if (!res.ok) return { status: 'not_reserved', reason: res.code, deterministic, calls: 0 };
  const job = res.job;
  let run = store.runs.get(job.job_id);
  if (!run) {
    const per = job.max_nano / BigInt(plan.tasks.length);
    const al = await ledger.allocate(ctx.quote_key, plan.tasks.map((t) => ({ task: t.task, max_nano: per })));
    if (!al.ok) return { status: 'not_reserved', reason: al.code, deterministic, calls: 0 };
    const d = await ledger.dispatch(ctx.quote_key, ctx.clock?.() ?? ctx.now);
    if (!d.ok) return { status: 'not_dispatched', reason: d.code, deterministic, calls: 0 };
    run = { job_id: job.job_id, tasks: new Map(), receipts: [], records: [], settled: null, epoch: ctx.epoch };
    store.runs.set(job.job_id, run);
  }
  if (run.settled) {
    if (sourceTask && !readNews()) return { status: 'halted', reason: 'rights_denied', deterministic, calls: 0 };
    return { ...run.settled, resumed: true };
  }
  run.entitlement_lost = auth.ok ? null : auth.code;
  if (run.running) return { status: 'already_running', deterministic, calls: 0 };
  run.running = true;
  try {
    return await executeRun(run, ctx, readNews, book);
  } finally {
    run.running = false;
  }
}

function sameTrace(digest, evidence) {
  try { return !!digest && !!evidence && hashOf(evidence) === digest; } catch { return false; }
}

async function executeRun(run, ctx, readNews, book) {
  const { plan, ledger, deterministic } = ctx;
  if (run.pendingSettlement) return finishSettlement(run, ctx);
  let calls = 0;
  let approved = [];
  // Bounded execution (S08): a run-level wall-clock deadline on top of each
  // task's timeout. Each call gets min(timeout, time left); none starts after it.
  const clock = ctx.clock ?? Date.now;
  const deadline = Number.isFinite(ctx.deadline_ms) ? clock() + ctx.deadline_ms : Infinity;
  const timeLeft = () => deadline - clock();
  const callTimeout = () => Math.max(1, Math.min(ctx.timeout_ms ?? 30_000, timeLeft()));
  for (const t of plan.tasks) {
    if (ctx.currentEpoch() !== run.epoch) { run.halted = 'superseded_epoch'; break; }
    if (ctx.signal?.aborted) { run.halted = 'canceled'; break; }
    const newsClaims = t.task === 'source' ? readNews() : null;
    if (t.task === 'source' && !newsClaims) {
      run.tasks.set(t.task, { task: t.task, state: 'unavailable', reason: 'rights_denied' });
      continue;
    }
    const prior = run.tasks.get(t.task);
    if (prior && ['accepted', 'rejected', 'unavailable', 'failed'].includes(prior.state)) { if (prior.state === 'accepted') approved.push(prior); continue; }
    if (prior && prior.state === 'uncertain') {
      // Reconcile before any repeat: did the provider complete it?
      const found = ctx.binding.lookup ? ctx.binding.lookup(prior.request_id) : null;
      if (!found) { run.tasks.set(t.task, { ...prior, state: 'failed', reason: 'uncertain_not_completed' }); continue; }
      // An authoritative response replaces the uncertain receipt for that attempt only.
      run.receipts = run.receipts.filter((x) => x.request_id !== prior.request_id || x.attempt !== found.receipt.attempt);
      run.receipts.push(found.receipt);
      const p = parseOutput(found.output);
      const rec = { task: t.task, state: p.ok ? 'accepted_pending_verify' : 'rejected', output: p.output, request_id: prior.request_id, receipt: found.receipt };
      run.tasks.set(t.task, rec);
      if (p.ok) approved.push(rec);
      continue;
    }
    if (t.task === 'editor') continue;   // editor runs after verification
    const input = scopedInput(t.task, ctx.inputs, newsClaims);
    if (!input) { run.tasks.set(t.task, { task: t.task, state: 'unavailable', reason: 'source_lost' }); continue; }
    const pin = checkTaskPin(plan, t.task, { pin: ctx.inputs.pin });
    if (!pin.ok) { run.tasks.set(t.task, { task: t.task, state: 'unavailable', reason: pin.code }); continue; }
    // These two stop new calls only; reconciling an uncertain attempt above makes no call and is never skipped.
    if (run.entitlement_lost) { run.halted = 'entitlement_lost'; break; }
    if (timeLeft() <= 0) { run.halted = 'deadline'; break; }
    const request_id = `${run.job_id}:${t.task}`;
    const a = await runAttempt(ctx.binding, { model: t.model, rate_revision: book.revision, messages: messagesFor(t.prompt_hash, input),
      max_tokens: t.limits.output_tokens, request_id, timeout_ms: callTimeout(), signal: ctx.signal, now: ctx.now });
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

  if (approved.some((x) => x.task === 'source') && !readNews()) {
    approved = approved.filter((x) => x.task !== 'source');
    run.tasks.set('source', { task: 'source', state: 'unavailable', reason: 'rights_denied' });
  }

  // Verify specialist claims against the risk ledger.
  // Model output must never crash the coordinator after dispatch (the hold would stay open):
  // a verifier exception rejects every output and falls back (S08).
  let verification;
  try { verification = verifyClaims(approved.map((x) => ({ task: x.task, claims: x.output.claims })), ctx.ledgerFacts); }
  catch (e) {
    verification = { results: approved.flatMap((x) => x.output.claims.map((c) => ({ task: x.task, claim_id: c.id, kind: c.kind, value: null, sources: [], class: 'withheld', rule: 'verification_error', critical: 'verification_error' }))),
      disagreements: [], inserted: [ctx.ledgerFacts?.coverage_statement].filter(Boolean), blocked: true };
    verification.critical = verification.results;
  }
  for (const x of approved) {
    const mine = verification.results.filter((v) => v.task === x.task);
    // An output is useful only if at least one claim is supported or contested;
    // one made only of unsupported claims is rejected and not billed (S08).
    const useful = mine.some((v) => v.class === 'supported' || v.class === 'contested');
    x.state = mine.some((v) => v.critical) ? 'rejected' : (x.output.claims.length && useful ? 'accepted' : 'rejected');
    if (!x.output.claims.length) x.reason = 'empty_result';
    else if (!useful) x.reason = 'no_supported_claim';
    if (mine.some((v) => v.critical)) x.reason = 'critical_flag';
    run.records.push({ run: run.job_id, task: x.task, model: x.receipt.model, schema: OUTPUT_SCHEMA, receipt: x.receipt.request_id,
      source_refs: [...new Set(x.output.claims.flatMap((c) => c.sources || []))], result_digest: hashOf(x.output) });
  }

  // Editor: only approved structured outputs, only if the plan has one and nothing halted.
  let narrative = null;
  const editorTask = plan.tasks.find((t) => t.task === 'editor');
  const accepted = approved.filter((x) => x.state === 'accepted' && (x.task !== 'source' || readNews()));
  if (editorTask && !run.halted && accepted.length && !run.tasks.has('editor')) {
    if (ctx.currentEpoch() !== run.epoch) run.halted = 'superseded_epoch';
    else if (ctx.signal?.aborted) run.halted = 'canceled';
    else if (run.entitlement_lost) run.halted = 'entitlement_lost';
    else if (timeLeft() <= 0) run.halted = 'deadline';
  }
  if (editorTask && !run.halted && accepted.length && !run.tasks.has('editor')) {
    // Claim ids are model-chosen and may collide across tasks: look up by task and id.
    const visible = accepted.map((x) => ({ task: x.task, claims: x.output.claims.filter((c) => verification.results.find((v) => v.task === x.task && v.claim_id === c.id)?.class === 'supported') }));
    const request_id = `${run.job_id}:editor`;
    const a = await runAttempt(ctx.binding, { model: editorTask.model, rate_revision: book.revision,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: JSON.stringify({ approved: visible }) }],
      max_tokens: editorTask.limits.output_tokens, request_id, timeout_ms: callTimeout(), signal: ctx.signal, now: ctx.now });
    calls++;
    if (a.receipt) run.receipts.push(a.receipt);
    if (!a.ok && a.code === 'canceled') run.halted = 'canceled';
    const p = a.ok ? parseOutput(a.output) : { ok: false, code: a.code };
    let ed;
    try { ed = p.ok ? checkEditor(p.output.summary || '', verification, { selected: accepted.map((x) => x.task) }) : { accepted: false, reason: p.code }; }
    catch { ed = { accepted: false, reason: 'editor_check_error' }; }
    run.tasks.set('editor', { task: 'editor', state: ed.accepted ? 'accepted' : 'rejected', reason: ed.reason ?? null, request_id, receipt: a.receipt });
    if (ed.accepted) { narrative = ed; run.records.push({ run: run.job_id, task: 'editor', model: a.receipt.model, schema: OUTPUT_SCHEMA, receipt: request_id, source_refs: [], result_digest: ed.text_digest }); }
  }

  // Price accepted work and keep all attempts for the wholesale audit.
  if (ctx.signal?.aborted) run.halted ??= 'canceled';
  if (ctx.currentEpoch() !== run.epoch) run.halted ??= 'superseded_epoch';
  if (run.entitlement_lost) run.halted ??= 'entitlement_lost';
  const acceptedIds = new Set([...run.tasks.values()].filter((x) => x.state === 'accepted').map((x) => x.request_id));
  const billable = supersede(run.receipts).filter((r) => acceptedIds.has(r.request_id)).map((r) => ({ ...r, output_accepted: true }));
  const priced = priceRun(billable, book, { qualified_override: ctx.qualified_override === true });
  const anyAccepted = acceptedIds.size > 0;
  const uncertain = [...run.tasks.values()].some((x) => x.state === 'uncertain');
  if (uncertain) {
    await ledger.markUncertain(ctx.quote_key);
    return { status: 'uncertain', job_id: run.job_id, calls, deterministic, tasks: summarize(run) };
  }
  const out = {
    status: run.halted ? 'halted' : verification.blocked && !anyAccepted ? 'fallback' : 'complete',
    reason: run.halted ?? null,
    job_id: run.job_id, plan_hash: plan.plan_hash, calls, deterministic,
    narrative: narrative && !run.halted ? narrative.text : null,
    verification: { supported: verification.results.filter((v) => v.class === 'supported').map((v) => ({ claim_id: v.claim_id, kind: v.kind, subject: v.subject, value: v.value })),
      disagreements: verification.disagreements, critical: verification.critical.map((c) => ({ claim_id: c.claim_id, critical: c.critical, rule: c.rule })), inserted: verification.inserted },
    fallback: verification.blocked ? fallback(deterministic, verification, { run_id: run.job_id }) : null,
    records: run.records,
    tasks: summarize(run),
  };
  const outputs = run.records.filter((r) => acceptedIds.has(r.receipt)).map((r) => [r.task, r.receipt, r.result_digest]);
  const delivered = !run.halted;
  const settlement = { nano: anyAccepted ? priced.nano : 0n, accepted_digest: delivered && outputs.length ? hashOf(outputs) : null,
    delivered, partial: acceptedIds.size > 0 && acceptedIds.size < plan.tasks.length, attempts: supersede(run.receipts),
    rate_revision: ctx.scope.rate_revision, callback_id: `${run.job_id}:settle` };
  run.pendingSettlement = { settlement, out };
  return finishSettlement(run, ctx);
}

async function finishSettlement(run, ctx) {
  const { settlement, out } = run.pendingSettlement;
  const result = await ctx.ledger.settle(ctx.quote_key, settlement, ctx.now);
  if (!result.ok) return { status: 'settlement_pending', reason: result.code, job_id: run.job_id, calls: out.calls, deterministic: ctx.deterministic };
  const visible = result.reason === 'permission lost'
    ? { status: 'halted', reason: 'permission lost', job_id: run.job_id, calls: out.calls, deterministic: ctx.deterministic }
    : out;
  run.settled = { ...visible, charge: { charged_nano: result.charged_nano ?? 0n, released_nano: result.released_nano ?? 0n, reason: result.reason ?? null } };
  run.pendingSettlement = null;
  return run.settled;
}

function summarize(run) {
  return [...run.tasks.values()].map((x) => ({ task: x.task, state: x.state, reason: x.reason ?? null }));
}
