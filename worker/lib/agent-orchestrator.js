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

import { inputEnvelope, runAttempt, supersede } from './ai-adapter.js';
import { priceRun, PRICE_BOOK } from './usage-pricebook.js';
import { admitNews } from './agent-news.js';
import { authorizeCall, checkTaskPin, PLAN_SCHEMA, planFieldsStillAllowed, planPromptStillCurrent, planStillValid, planUsesBook, verifyPlan } from './agent-plan.js';
import { CLAIM_FIELDS as CLAIM_FIELD_NAMES, EDITOR_SELECTION_PROMPT, SYSTEM_PROMPT } from './agent-prompt.js';
import { verifyClaims, checkEditor, fallback, stripReasoning, RISK_LEDGER_SCHEMA, ledgerMatchesPlan } from './claim-verify.js';
import { claimReviewPacket } from './claim-review.js';
import { hashOf } from './pi-hash.js';

export const OUTPUT_SCHEMA = 'specialist-output/2';
const FORBIDDEN_KEYS = ['tool_calls', 'actions', 'approve', 'transfer', 'allocate_budget', 'client', 'spawn'];
// S08 security pass: the output schema is closed. A claim may carry only these
// fields; anything else (a nested tool call, a URL field, a note) rejects the output.
const CLAIM_FIELDS = new Set(CLAIM_FIELD_NAMES);
const OUTPUT_FIELDS = new Set(['claims', 'summary']);
const MAX_CLAIMS = 20;
const MAX_STRING = 200;
const MAX_SOURCES = 8;
const MAX_OUTPUT_BYTES = 16_384;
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
  if (c.account_scope != null && typeof c.account_scope !== 'string'
    && (!Array.isArray(c.account_scope) || c.account_scope.length > MAX_SOURCES || c.account_scope.some((x) => typeof x !== 'string' || x.length > MAX_STRING))) return 'claim_account_scope';
  return null;
}

function scopedInput(task, inputs, newsClaims) {
  if (task === 'portfolio') return inputs?.portfolio_measures ? { measures: inputs.portfolio_measures } : null;
  if (task === 'trade_flow') return inputs?.reconciled_ledger ? { flows: inputs.reconciled_ledger } : null;
  if (task === 'source') return newsClaims ? { claims: newsClaims } : null;
  return null;
}

export function parseOutput(text, selection = false) {
  if (typeof text !== 'string' || new TextEncoder().encode(text).length > MAX_OUTPUT_BYTES) return { ok: false, code: 'output_size' };
  let o;
  try { o = JSON.parse(text); } catch { return { ok: false, code: 'not_json' }; }
  if (!o || typeof o !== 'object') return { ok: false, code: 'not_object' };
  const forbidden = findForbidden(o);
  if (forbidden) return { ok: false, code: 'forbidden_field_' + forbidden };
  o = stripReasoning(o);
  if (selection) {
    if (Object.keys(o).some((key) => !['highlights', 'summary'].includes(key)) || !Array.isArray(o.highlights) || !o.highlights.length
      || o.highlights.length > 12 || (o.summary !== undefined && (typeof o.summary !== 'string' || o.summary.trim()))
      || o.highlights.some((ref) => !ref || Object.keys(ref).length !== 2 || typeof ref.task !== 'string' || ref.task.length > 20
        || typeof ref.claim_id !== 'string' || ref.claim_id.length > 64)) return { ok: false, code: 'editor_requires_highlights' };
    return { ok: true, output: { claims: [], highlights: o.highlights } };
  }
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

async function haltReason(run, ctx) {
  if (ctx.signal?.aborted) return 'canceled';
  if (ctx.runControl) return ctx.runControl();
  return await ctx.currentEpoch() !== run.epoch ? 'superseded_epoch' : null;
}

/**
 * ctx: { plan, quote_key, scope (ledger reserve scope), ledger, binding, inputs, reviewedNews, ledgerFacts,
 *        current_view, registry, fieldDecisions, epoch, currentEpoch(), deterministic, now, timeout_ms, signal, tariff_multiplier }
 */
export async function runPlan(store, ctx) {
  const { plan, ledger } = ctx;
  const deterministic = ctx.deterministic;
  const still = planStillValid(plan, ctx.current_view);
  if (!still.ok) return { status: 'halted', reason: 'plan_invalid', changed: still.changed, deterministic, calls: 0 };
  if (!verifyPlan(plan)) return { status: 'halted', reason: 'plan_modified', deterministic, calls: 0 };
  const sourceTask = plan.tasks.some((t) => t.task === 'source');
  const readNews = () => {
    if (!plan.news?.digest) return null;
    const latest = admitNews(plan, ctx.reviewedNews, ctx.clock?.() ?? ctx.now ?? Date.now());
    return latest.digest === plan.news.digest ? latest.claims : null;
  };
  if (plan.max_calls === 0) return { status: 'deterministic_only', calls: 0, deterministic };
  if (!ledgerMatchesPlan(ctx.ledgerFacts, plan)) return { status: 'halted', reason: 'ledger_revision_mismatch', deterministic, calls: 0 };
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
  const checkpoint = ctx.checkpoint ?? ((_name, action) => action());
  // The ledger refuses a new hold without the decision. It still returns a job
  // that already started, so a run whose member withdrew can stop and settle.
  const res = await checkpoint('reserve', async () => {
    const auth = await ledger.hostedEntitlement(scope);
    const held = await ledger.reserve({ key: ctx.quote_key, scope: { ...scope, entitlement_ref: auth.ok ? auth.entitlement_ref : undefined }, now: ctx.now });
    // An unreadable authority is worth a retry; a refusal is not.
    if (!auth.ok && (!held.ok || auth.code === 'authority_unavailable')) return auth;
    return { ...held, entitlement_lost: auth.ok ? null : auth.code };
  });
  if (!res.ok) return { status: 'not_reserved', reason: res.code, deterministic, calls: 0 };
  const job = res.job;
  let run = store.runs.get(job.job_id);
  if (!run) {
    const per = job.max_nano / BigInt(plan.tasks.length);
    const al = await checkpoint('allocate', () => ledger.allocate(ctx.quote_key, plan.tasks.map((t) => ({ task: t.task, max_nano: per }))));
    const d = al.ok ? await checkpoint('dispatch', async () => {
      const halted = await haltReason({ epoch: ctx.epoch }, ctx);
      return halted ? { ok: false, code: halted } : ledger.dispatch(ctx.quote_key, ctx.clock?.() ?? ctx.now, ctx.workflow_id);
    }) : al;
    if (!d.ok) {
      let charge;
      if (d.code !== 'authority_unavailable' && ledger.cancel) {
        const canceled = await checkpoint('cancel undispatched hold', () => ledger.cancel(ctx.quote_key, ctx.clock?.() ?? ctx.now));
        if (canceled.ok) charge = { charged_nano: 0n, released_nano: canceled.released_nano };
      }
      if (d.code === 'canceled') return { status: 'halted', reason: d.code, deterministic, calls: 0, charge };
      return { status: al.ok ? 'not_dispatched' : 'not_reserved', reason: d.code, deterministic, calls: 0 };
    }
    run = { job_id: job.job_id, tasks: new Map(), receipts: [], settled: null, epoch: ctx.epoch };
    store.runs.set(job.job_id, run);
  }
  if (run.settled) {
    const halted = await haltReason(run, ctx);
    if (halted) return { status: 'halted', reason: halted, deterministic, calls: 0 };
    if (sourceTask && !readNews()) return { status: 'halted', reason: 'rights_denied', deterministic, calls: 0 };
    return { ...run.settled, resumed: true };
  }
  run.entitlement_lost = res.entitlement_lost;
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

async function callTask(ctx, book, task, request_id, buildMessages, timeout_ms, stillEligible = () => true) {
  if (!stillEligible()) return { ok: false, invoked: false, code: 'rights_denied' };
  let messages;
  try { messages = buildMessages(); } catch { return { ok: false, invoked: false, code: 'invalid_task_input' }; }
  const gate = authorizeCall(ctx.plan, {
    task: task.task, fields: task.fields, view_hash: task.pin.view_hash, model: task.model, model_revision: task.model_revision,
    destination: task.destination, input_tokens: inputEnvelope({ messages }).max_input_tokens, output_tokens: task.limits.output_tokens,
  });
  if (!gate.ok) return { ok: false, invoked: false, code: gate.widened?.includes('input_tokens') ? 'token_envelope_exceeded' : gate.code };
  const call = () => runAttempt(ctx.binding, { model: task.model, rate_revision: book.revision, messages, max_tokens: task.limits.output_tokens,
    request_id, timeout_ms, signal: ctx.signal, now: ctx.clock?.() ?? ctx.now });
  return ctx.invokeTask ? ctx.invokeTask(task.task, request_id, messages, stillEligible, call) : call();
}

function matchesReceipt(receipt, request_id, model, revision) {
  return receipt?.request_id === request_id && receipt.attempt === 1 && receipt.model === model && receipt.rate_revision === revision
    && ['complete', 'truncated', 'missing_usage'].includes(receipt.status);
}

function recordAttempt(run, task, request_id, attempt, selection = false) {
  const { receipt, output } = attempt;
  if (receipt) run.receipts.push(receipt);
  const rec = { task: task.task, request_id, receipt, state: 'failed', reason: attempt.code ?? null };
  if (attempt.code === 'entitlement_lost') run.entitlement_lost = attempt.code; // withdrawn since the run started
  if (attempt.code === 'timed_out' || attempt.code === 'outcome_unknown') rec.state = 'uncertain';
  if (attempt.ok) {
    const parsed = attempt.parsed ?? parseOutput(output, selection);
    const overLimit = receipt?.usage && (!Number.isSafeInteger(receipt.usage.prompt_tokens) || receipt.usage.prompt_tokens < 0
      || receipt.usage.prompt_tokens > task.limits.input_tokens || !Number.isSafeInteger(receipt.usage.completion_tokens)
      || receipt.usage.completion_tokens < 0 || receipt.usage.completion_tokens > task.limits.output_tokens);
    rec.state = parsed.ok && !overLimit ? 'received' : 'rejected';
    rec.reason = overLimit ? 'token_envelope_exceeded' : parsed.code ?? null;
    if (parsed.ok) rec.output = parsed.output;
    if (parsed.ok) rec.digest = hashOf(parsed.output);
    else if (typeof output === 'string' || attempt.result_digest) rec.digest = attempt.result_digest ?? hashOf(output);
  }
  run.tasks.set(task.task, rec);
  return rec;
}

function outputRecord(run, task) {
  const record = run.tasks.get(task.task);
  if (!record?.receipt || !record.digest) return [];
  return [{ run: run.job_id, task: task.task, model: task.model, model_revision: task.model_revision ?? null, prompt_hash: task.prompt_hash,
    schema: OUTPUT_SCHEMA, receipt: record.receipt.request_id, attempt: record.receipt.attempt,
    source_refs: record.source_refs ?? [...new Set(record.output?.claims.flatMap((c) => c.sources || []) ?? [])], result_digest: record.digest }];
}

async function uncertainRun(run, ctx, calls) {
  await ctx.ledger.markUncertain(ctx.quote_key);
  return { status: 'uncertain', job_id: run.job_id, calls, deterministic: ctx.deterministic, tasks: summarize(run) };
}

async function executeRun(run, ctx, readNews, book) {
  const { plan, ledger, deterministic } = ctx;
  const strict = ctx.ledgerFacts?.schema === RISK_LEDGER_SCHEMA;
  if (run.pendingSettlement) return finishSettlement(run, ctx, readNews);
  let calls = 0;
  let approved = [];
  // Bounded execution (S08): a run-level wall-clock deadline on top of each
  // task's timeout. Each call gets min(timeout, time left); none starts after it.
  const clock = ctx.clock ?? Date.now;
  const deadline = ctx.deadline_at ?? (Number.isFinite(ctx.deadline_ms) ? clock() + ctx.deadline_ms : Infinity);
  const timeLeft = () => deadline - clock();
  const callTimeout = () => Math.max(1, Math.min(ctx.timeout_ms ?? 30_000, timeLeft()));
  for (const t of plan.tasks) {
    const prior = run.tasks.get(t.task);
    if (prior?.state !== 'uncertain') continue;
    const recovered = ctx.recoverReceipt
      ? await ctx.recoverReceipt(prior.request_id)
      : await ctx.binding?.lookup?.(prior.request_id);
    if (recovered?.status === 'not_completed') {
      run.tasks.set(t.task, { ...prior, state: 'failed', reason: 'uncertain_not_completed' });
      continue;
    }
    if (!matchesReceipt(recovered?.receipt, prior.request_id, t.model, book.revision)) return await uncertainRun(run, ctx, calls);
    run.receipts = run.receipts.filter((r) => r.request_id !== prior.request_id);
    recordAttempt(run, t, prior.request_id, { ...recovered, ok: true }, strict && t.task === 'editor');
  }
  for (const t of plan.tasks) {
    run.halted ??= await haltReason(run, ctx);
    if (run.halted) break;
    if (t.task === 'editor') continue;
    const newsClaims = t.task === 'source' ? readNews() : null;
    if (t.task === 'source' && !newsClaims) {
      run.tasks.set(t.task, { task: t.task, state: 'unavailable', reason: 'rights_denied' });
      continue;
    }
    const prior = run.tasks.get(t.task);
    if (prior) {
      if (['received', 'accepted'].includes(prior.state)) approved.push(prior);
      continue;
    }
    const input = scopedInput(t.task, ctx.inputs, newsClaims);
    if (!input) { run.tasks.set(t.task, { task: t.task, state: 'unavailable', reason: 'source_lost' }); continue; }
    const pin = checkTaskPin(plan, t.task, { pin: ctx.inputs.pin });
    if (!pin.ok) { run.tasks.set(t.task, { task: t.task, state: 'unavailable', reason: pin.code }); continue; }
    // These two stop new calls only; reconciling an uncertain attempt above makes no call and is never skipped.
    if (run.entitlement_lost) { run.halted = 'entitlement_lost'; break; }
    if (timeLeft() <= 0) { run.halted = 'deadline'; break; }
    const request_id = `${run.job_id}:${t.task}`;
    const a = await callTask(ctx, book, t, request_id, () => messagesFor(t.prompt_hash, input), callTimeout(), () => t.task !== 'source' || !!readNews());
    if (a.invoked !== false) calls++;
    const rec = recordAttempt(run, t, request_id, a);
    if (rec.state === 'uncertain') return await uncertainRun(run, ctx, calls);
    if (rec.state === 'received') approved.push(rec);
  }

  if (approved.some((x) => x.task === 'source') && !readNews()) {
    approved = approved.filter((x) => x.task !== 'source');
    run.tasks.set('source', { task: 'source', state: 'unavailable', reason: 'rights_denied' });
  }

  // Verify specialist claims against the risk ledger.
  // Model output must never crash the coordinator after dispatch (the hold would stay open):
  // a verifier exception rejects every output and falls back (S08).
  let verification;
  try { verification = verifyClaims(approved.map((x) => ({ task: x.task, claims: x.output.claims })), ctx.ledgerFacts, { allowed_citations: ctx.allowedCitations }); }
  catch (e) {
    verification = { ledger_schema: ctx.ledgerFacts?.schema ?? null, results: approved.flatMap((x) => x.output.claims.map((c) => ({ task: x.task, claim_id: c.id, kind: c.kind, value: null, sources: [], class: 'withheld', rule: 'verification_error', critical: 'verification_error' }))),
      disagreements: [], inserted: [ctx.ledgerFacts?.coverage_statement].filter(Boolean), blocked: true };
    verification.critical = verification.results;
  }
  for (const x of approved) {
    const mine = verification.results.filter((v) => v.task === x.task);
    // An output is useful only if at least one claim is supported or contested;
    // one made only of unsupported claims is rejected and not billed (S08).
    const useful = mine.some((v) => v.class === 'supported' || !strict && v.class === 'contested');
    x.state = mine.some((v) => v.critical) ? 'rejected' : (x.output.claims.length && useful ? 'accepted' : 'rejected');
    if (!x.output.claims.length) x.reason = 'empty_result';
    else if (!useful) x.reason = 'no_supported_claim';
    if (mine.some((v) => v.critical)) x.reason = 'critical_flag';
  }

  // Editor: only approved structured outputs, only if the plan has one and nothing halted.
  let narrative = null;
  const editorTask = plan.tasks.find((t) => t.task === 'editor');
  const accepted = approved.filter((x) => x.state === 'accepted' && (x.task !== 'source' || readNews()));
  const maySynthesize = editorTask && accepted.length && (!strict || !verification.blocked);
  if (maySynthesize && !run.halted) {
    run.halted = await haltReason(run, ctx);
    if (!run.halted && !run.tasks.has('editor')) run.halted = run.entitlement_lost ? 'entitlement_lost' : timeLeft() <= 0 ? 'deadline' : null;
  }
  if (maySynthesize && !run.halted) {
    // Claim ids are model-chosen and may collide across tasks: look up by task and id.
    const visible = accepted.map((x) => ({ task: x.task, claims: x.output.claims.filter((c) => verification.results.find((v) => v.task === x.task && v.claim_id === c.id)?.class === 'supported') }));
    const request_id = `${run.job_id}:editor`;
    let ed = run.tasks.get('editor');
    if (!ed) {
      const messages = () => [{ role: 'system', content: strict ? EDITOR_SELECTION_PROMPT : SYSTEM_PROMPT }, { role: 'user', content: JSON.stringify({ approved: visible }) }];
      const a = await callTask(ctx, book, editorTask, request_id, messages, callTimeout(), () => !accepted.some((x) => x.task === 'source') || !!readNews());
      if (a.invoked !== false) calls++;
      ed = recordAttempt(run, editorTask, request_id, a, strict);
      if (ed.state === 'uncertain') return await uncertainRun(run, ctx, calls);
      if (a.code === 'canceled') { ed.state = 'rejected'; run.halted = 'canceled'; }
    }
    if (ed.state === 'received') {
      let checked;
      try { checked = checkEditor(ed.output.summary || '', verification, { selected: accepted.map((x) => x.task), highlights: ed.output.highlights }); }
      catch { checked = { accepted: false, reason: 'editor_check_error' }; }
      ed.state = checked.accepted ? 'accepted' : 'rejected';
      ed.reason = checked.reason ?? null;
      if (checked.accepted) {
        ed.digest = checked.text_digest;
        if (strict) {
          const chosen = new Set(ed.output.highlights.map((ref) => `${ref.task}:${ref.claim_id}`));
          ed.source_refs = [...new Set(verification.results.filter((claim) => chosen.has(`${claim.task}:${claim.claim_id}`))
            .flatMap((claim) => [...claim.sources, ...(claim.proof?.evidence_refs ?? [])]))];
        }
        narrative = checked;
      }
    }
  }

  // Price accepted work and keep all attempts for the wholesale audit.
  run.halted ??= await haltReason(run, ctx);
  if (run.entitlement_lost) run.halted ??= 'entitlement_lost';
  const acceptedIds = new Set([...run.tasks.values()].filter((x) => x.state === 'accepted').map((x) => x.request_id));
  const billable = supersede(run.receipts).filter((r) => acceptedIds.has(r.request_id)).map((r) => ({ ...r, output_accepted: true }));
  const priced = priceRun(billable, book, { qualified_override: ctx.qualified_override === true });
  const anyAccepted = acceptedIds.size > 0;
  const validationFailed = strict && (verification.blocked || !anyAccepted || (editorTask && !narrative)) || !strict && verification.blocked && !anyAccepted;
  const records = plan.tasks.flatMap((t) => outputRecord(run, t));
  const out = {
    status: run.halted ? 'halted' : validationFailed ? 'fallback' : 'complete',
    reason: run.halted ?? null,
    job_id: run.job_id, plan_hash: plan.plan_hash, calls, deterministic,
    narrative: narrative && !run.halted && !validationFailed ? narrative.text : null,
    narrative_digest: narrative && !run.halted && !validationFailed ? narrative.text_digest : null,
    verification: { ledger_schema: verification.ledger_schema, supported: verification.results.filter((v) => v.class === 'supported')
      .map((v) => ({ task: v.task, claim_id: v.claim_id, kind: v.kind, subject: v.subject, value: v.value, proof: v.proof ?? null })),
      disagreements: verification.disagreements, critical: verification.critical.map((c) => ({ claim_id: c.claim_id, critical: c.critical, rule: c.rule })), inserted: verification.inserted },
    fallback: (validationFailed || verification.blocked) ? fallback(deterministic, verification, {
      run_id: run.job_id, scope: plan, reason: run.tasks.get('editor')?.reason ?? 'no_validated_claims',
    }) : null,
    records,
    tasks: summarize(run),
  };
  const outputs = records.filter((r) => acceptedIds.has(r.receipt)).map((r) => [r.task, r.receipt, r.result_digest]);
  // A run with nothing accepted has nothing to deliver: its receipt says "no accepted output", not "not delivered".
  const delivered = !run.halted && !(validationFailed && anyAccepted);
  const settlement = { nano: anyAccepted ? priced.nano : 0n, accepted_digest: delivered && outputs.length ? hashOf(outputs) : null,
    delivered, partial: acceptedIds.size > 0 && acceptedIds.size < plan.tasks.length, attempts: supersede(run.receipts),
    uncompleted_tasks: [...run.tasks.values()].filter((task) => task.reason === 'uncertain_not_completed').map((task) => task.task),
    rate_revision: ctx.scope.rate_revision, callback_id: `${run.job_id}:settle` };
  run.pendingSettlement = { settlement, out, verification };
  return finishSettlement(run, ctx, readNews);
}

async function deliveryBlock(run, ctx, verification, readNews) {
  return await haltReason(run, ctx) ?? (run.tasks.get('source')?.state === 'accepted' && !readNews()
    || verification.ledger_schema === RISK_LEDGER_SCHEMA && ctx.allowedCitations && verification.results.some((claim) =>
      claim.class === 'supported' && claim.sources.some((id) => !ctx.allowedCitations.has(id))) ? 'rights_denied' : null);
}

async function finishSettlement(run, ctx, readNews) {
  let { out, settlement } = run.pendingSettlement;
  const { verification } = run.pendingSettlement;
  let halted = await deliveryBlock(run, ctx, verification, readNews);
  if (!halted && verification.ledger_schema === RISK_LEDGER_SCHEMA && ctx.saveReview) {
    const saved = await ctx.saveReview(claimReviewPacket(run.job_id, ctx.plan, verification, out));
    if (!saved) {
      settlement = { ...settlement, delivered: false, accepted_digest: null };
      out = { ...out, status: 'fallback', narrative: null, narrative_digest: null,
        fallback: fallback(ctx.deterministic, verification, { run_id: run.job_id, scope: ctx.plan, reason: 'review_unavailable' }) };
    }
    halted = await deliveryBlock(run, ctx, verification, readNews);
  }
  if (halted) settlement = { ...settlement, delivered: false, accepted_digest: null };
  const result = await ctx.ledger.settle(ctx.quote_key, settlement, ctx.clock?.() ?? ctx.now);
  if (result.code === 'reconciliation_required') {
    // A resumed Workflow can reach settlement past the deadline without replaying an earlier inference step.
    // Recover any missing attempt identified by the durable ledger before releasing its hold.
    for (const task of result.pending_tasks) {
      run.tasks.set(task, { task, request_id: `${run.job_id}:${task}`, state: 'uncertain', reason: 'outcome_unknown' });
    }
    run.pendingSettlement = null;
    return uncertainRun(run, ctx, out.calls);
  }
  if (!result.ok) return { status: 'settlement_pending', reason: result.code, job_id: run.job_id, calls: out.calls, deterministic: ctx.deterministic };
  const withheld = halted ?? (result.reason === 'permission lost' ? result.reason : null);
  const visible = withheld
    ? { status: 'halted', reason: withheld, job_id: run.job_id, calls: out.calls, deterministic: ctx.deterministic, narrative: null, tasks: out.tasks }
    : out;
  run.settled = { ...visible, charge: { charged_nano: result.charged_nano ?? 0n, released_nano: result.released_nano ?? 0n, reason: result.reason ?? null } };
  run.pendingSettlement = null;
  return run.settled;
}

function summarize(run) {
  return [...run.tasks.values()].map((x) => ({ task: x.task, state: x.state, reason: x.reason ?? null }));
}
