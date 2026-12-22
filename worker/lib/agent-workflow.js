import { emptyRunStore, parseOutput, runPlan } from './agent-orchestrator.js';
import { planFieldsStillAllowed, planStillValid } from './agent-plan.js';
import { RISK_LEDGER_SCHEMA } from './claim-verify.js';
import { payerLedgerClient } from './payer-ledger-client.js';
import { hashOf } from './pi-hash.js';
import { createBookRegistry } from './usage-pricebook.js';

const validRef = (ref) => typeof ref === 'string' && /^[a-f0-9]{64}$/.test(ref);
const instanceId = (ref) => `analysis-${ref}`;
const RECOVERY_DELAYS = ['15 seconds', '60 seconds'];
const refused = (reason) => ({ status: 'halted', reason, calls: 0 });
const uncertain = () => ({ ok: false, code: 'outcome_unknown', invoked: false });

export function analysisQuoteRef(acceptance) {
  if (acceptance?.kind !== 'quote' || typeof acceptance.member_id !== 'string' || !acceptance.member_id
    || typeof acceptance.payer_id !== 'string' || !acceptance.payer_id || typeof acceptance.ref !== 'string'
    || !acceptance.ref.startsWith('sha256:') || !validRef(acceptance.ref.slice(7))) return null;
  return hashOf({ quote: acceptance.ref, payer: acceptance.payer_id, member: acceptance.member_id }).slice(7);
}

function resultForStep(attempt, selection) {
  if (!attempt || typeof attempt !== 'object') return null;
  const { ok, code, status, receipt, output } = attempt;
  const parsed = parseOutput(output, selection);
  return { ok, code, status, receipt, parsed, result_digest: !parsed.ok && typeof output === 'string' ? hashOf(output) : null };
}

function encode(value) {
  return JSON.stringify(value, (_, x) => typeof x === 'bigint' ? { $n: String(x) } : x);
}

function decode(value) {
  return JSON.parse(value, (_, x) => x && typeof x === 'object' && Object.keys(x).length === 1 && '$n' in x ? BigInt(x.$n) : x);
}

/** A queue delivery carries only the opaque reference derived from price acceptance. */
export async function consumeAnalysisQueue(batch, workflows) {
  for (const message of batch.messages) {
    const body = message.body;
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !validRef(body.quote_ref)) {
      message.ack();
      continue;
    }
    const id = instanceId(body.quote_ref);
    try {
      await workflows.create({ id, params: { quote_ref: body.quote_ref } });
      message.ack();
    } catch {
      try {
        const existing = await workflows.get(id);
        const { status } = await existing.status();
        if (status && status !== 'unknown') { message.ack(); continue; }
      } catch {
        // A failed create without an observable instance remains retryable.
      }
      message.retry();
    }
  }
}

/** The private context service supplies the immutable run packet and current controls. */
export async function runAgentWorkflow(step, event, env, clock = Date.now) {
  const ref = event.payload?.quote_ref;
  if (!validRef(ref) || event.instanceId !== instanceId(ref)) return refused('invalid_quote_reference');
  const context = env.ANALYSIS_CONTEXT;
  if (!context || !env.ANALYSIS_AI || !env.PAYER_LEDGER) return refused('analysis_bindings_unavailable');
  const data = await context.load(ref);
  if (!data?.scope || !data.plan || !data.payer_id || !Number.isSafeInteger(data.epoch)
    || analysisQuoteRef(data.scope.acceptance) !== ref || data.scope.acceptance.payer_id !== data.payer_id) {
    return { ...refused('price_not_accepted'), deterministic: data?.deterministic };
  }
  if (data.ledgerFacts?.schema !== RISK_LEDGER_SCHEMA) return { ...refused('typed_ledger_required'), deterministic: data.deterministic };

  const workflow_id = event.instanceId;
  const ledger = payerLedgerClient(env.PAYER_LEDGER, data.payer_id);
  const now = await step.do('start clock', () => clock());
  const checkpoint = async (name, action) => decode(await step.do(name, async () => {
    // Retry idempotent ledger effects when the reply could not be obtained.
    const value = await action();
    if (value?.code === 'authority_unavailable') throw new Error('payer authority unavailable');
    return encode(value);
  }));
  const store = emptyRunStore();
  let round = 0;
  const ctx = {
    plan: data.plan, scope: data.scope, current_view: data.authorized_view, inputs: data.inputs, ledgerFacts: data.ledgerFacts,
    reviewedNews: data.reviewedNews, fieldDecisions: data.fieldDecisions, deterministic: data.deterministic, epoch: data.epoch,
    registry: data.priceBooks && createBookRegistry(data.priceBooks),
    quote_key: ref, workflow_id, now, clock, deadline_at: now + 120_000, checkpoint,
    binding: { run: (model, input) => env.ANALYSIS_AI.run(model, input) },
    ledger: {
      ...ledger,
      markUncertain: (key) => checkpoint('mark uncertain', () => ledger.markUncertain(key)),
      settle: (...args) => checkpoint(`settle ${round}`, () => ledger.settle(...args)),
    },
  };
  ctx.runControl = async () => {
    let state;
    try { state = await context.control(ref); } catch { return 'permission lost'; }
    if (state?.canceled) return 'canceled';
    if (!state?.allowed) return 'permission lost';
    if (state.epoch !== data.epoch) return 'superseded_epoch';
    if (!planStillValid(data.plan, state.view).ok || !planFieldsStillAllowed(data.plan, state.fieldDecisions)) return 'permission lost';
    ctx.reviewedNews = state.reviewedNews;
    ctx.allowedCitations = new Set(Array.isArray(state.allowed_citations) ? state.allowed_citations : []);
    return null;
  };
  ctx.saveReview = async (packet) => {
    try {
      return await step.do(`record review ${packet.digest.slice(7, 27)}`, async () => (await context.saveReview(ref, packet))?.ok === true);
    } catch { return false; }
  };
  ctx.invokeTask = async (task, request_id, messages, stillEligible, call) => {
    const input = hashOf(messages);
    try {
      const checkpointed = await step.do(`infer ${task}`, { retries: { limit: 0, delay: '1 second' }, timeout: '35 seconds' }, async () => {
        const halted = await ctx.runControl();
        if (halted || clock() >= ctx.deadline_at) return { input, attempt: { ok: false, code: halted ?? 'deadline', invoked: false } };
        if (!stillEligible()) return { input, attempt: { ok: false, code: 'rights_denied', invoked: false } };
        const claim = await ledger.claimAttempt(ref, workflow_id, task);
        if (!claim.ok || claim.request_id !== request_id) {
          const unclear = claim.ok || ['attempt_already_claimed', 'authority_unavailable'].includes(claim.code);
          return { input, attempt: unclear ? uncertain() : { ok: false, code: claim.code, invoked: false } };
        }
        return { input, attempt: resultForStep(await call(), task === 'editor') };
      });
      return checkpointed.input === input ? checkpointed.attempt : uncertain();
    } catch {
      // A lost checkpoint may mean the binding completed. Only the receipt service can resolve it.
      return uncertain();
    }
  };

  let result = await runPlan(store, ctx);
  for (const delay of RECOVERY_DELAYS) {
    if (result.status !== 'uncertain' && result.status !== 'settlement_pending') break;
    round++;
    await step.sleep(`recovery wait ${round}`, delay);
    ctx.recoverReceipt = (requestId) => step.do(`receipt ${round} ${requestId}`, async () => {
      try { return resultForStep(await context.receipt(ref, requestId), requestId.endsWith(':editor')); } catch { return null; }
    });
    result = await runPlan(store, ctx);
  }
  return result;
}
