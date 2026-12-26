// Versioned analysis-plan compiler over one frozen portfolio (#862, parent #843).
//
// The user picks the financial questions first. The plan then fixes, before
// any authorization or quote: the book and its sealed revision, the clock,
// the scenario, the evidence fields each task may read, the model, the
// maximum calls and the permissions. Three modes:
//   deterministic  included calculations only; zero model calls
//   single         exactly one permitted specialist
//   panel          the requested specialists (at most three) and one editor
// No task can create another task: there is no free-form recursion.
// Only Cloudflare Workers AI is an allowed inference destination (#843).

import { admitNews } from './agent-news.js';
import { hashOf } from './pi-hash.js';
import { bookDigest, PRICE_BOOK, rateFor } from './usage-pricebook.js';
import { decide } from './plan-rights.js';
import { promptHash } from './agent-prompt.js';

export const PLAN_SCHEMA = 'analysis-plan/2';
export const DETERMINISTIC = Object.freeze({
  liquidation_shock: 'loan-health/1',
  flow_pnl: 'flow-reconcile/1',
  model_comparison: 'model-compare/1',
});
export const SPECIALISTS = deepFreeze({
  portfolio: { fields: ['positions', 'loan_health', 'exposure'], tools: ['read_view', 'read_loan_health'], needs: [] },
  trade_flow: { fields: ['flows', 'economic_transactions'], tools: ['read_view', 'read_flows'], needs: ['trace'] },
  source: { fields: ['news_claims', 'source_groups'], tools: ['read_view', 'read_sources'], needs: ['news_rights'] },
});
export const EDITOR = deepFreeze({ fields: ['specialist_outputs'], tools: [], needs: [] });
export const ALLOWED_DESTINATIONS = Object.freeze(['cloudflare-workers-ai']);
export const MODELS = Object.freeze(['@cf/openai/gpt-oss-20b', '@cf/openai/gpt-oss-120b']);
const LIMITS = Object.freeze({ input_tokens: 6000, output_tokens: 800 });
const MODEL_REVISION = 'workers-ai-binding-messages/1';
const hasText = (s) => typeof s === 'string' && s.trim() !== '';
const version = (n) => Number.isSafeInteger(n) && n >= 0;
const failure = (code, extra = {}) => ({ ok: false, code, ...extra });

function verifiedView(view) {
  if (!view.schema) return true;   // Lightweight, already verified view references used by the fixture runners.
  const { view_hash, ...body } = view;
  try { return view.schema === 'portfolio-view/1' && hashOf(body) === view_hash; } catch { return false; }
}

export function traceFor(view, ref) {
  return ref?.book_id === view.book_id && ref.view_hash === view.view_hash && ref.cutoff === view.cutoff && hasText(ref.digest) ? ref.digest : null;
}

export function planUsesBook(plan, book) {
  return !!book && plan.rate_revision === book.revision
    && (plan.schema === 'analysis-plan/1' || plan.price_book_digest === bookDigest(book));
}

export function planPromptStillCurrent(plan) {
  return plan.schema === 'analysis-plan/1' || plan.tasks.every((task) => task.model_revision === MODEL_REVISION
    && task.prompt_hash === promptHash(task.task, task.fields));
}

export function planFieldsStillAllowed(plan, decisions) {
  return plan.tasks.every((task) => (task.evidence?.field_policies ?? []).every(({ field, policy_id, policy_version }) => {
    const current = decisions?.[field];
    return current?.decision === 'allow' && (current.policy_id ?? null) === policy_id && (current.policy_version ?? null) === policy_version;
  }));
}

/** The reviewed news and Worker options are trusted inputs, separate from the selection request. */
export function compilePlan(req, reviewedNews, { trace, fieldDecisions, account, registry, now } = {}) {
  const denied = [];
  const unavailable = [];
  const view = req?.view;
  if (!view || view.status !== 'complete' && view.status !== 'partial') return { ok: false, code: 'no_sealed_view' };
  // One frozen portfolio (#862): the plan names a sealed view by its hash, and it must be the book the user selected.
  if (!hasText(view.view_hash) || !verifiedView(view)) return failure('view_not_sealed');
  if (!hasText(view.book_id) || !hasText(view.policy_revision) || !version(view.membership_version) || !Number.isFinite(view.cutoff) || Math.abs(view.cutoff) > 8.64e15) return failure('incomplete_view_pin');
  if (!version(req.consent_version) || (req.scenario != null && !hasText(req.scenario))) return failure('invalid_selection');
  if (req.book_id !== undefined && req.book_id !== view.book_id) return { ok: false, code: 'book_mismatch' };
  if (req.destination !== undefined && !ALLOWED_DESTINATIONS.includes(req.destination)) return failure('destination_denied');
  const questions = req.questions ?? [], want = req.specialists ?? [];
  if (![questions, want].every((list) => Array.isArray(list) && list.every(hasText)) || (req.editor !== undefined && typeof req.editor !== 'boolean')) return failure('invalid_plan');
  for (const q of questions) if (!Object.hasOwn(DETERMINISTIC, q)) denied.push(`unknown question ${q}`);
  if (new Set(questions).size !== questions.length) denied.push('a question may appear only once');
  const base = {
    schema: PLAN_SCHEMA, mode: req.mode, book_id: view.book_id, view_hash: view.view_hash, membership_version: view.membership_version,
    cutoff: view.cutoff, scenario: req.scenario ?? null, consent_version: req.consent_version, policy_revision: view.policy_revision,
  };
  const deterministic = questions.filter((q) => Object.hasOwn(DETERMINISTIC, q)).map((q) => ({ task: q, kind: 'deterministic', model: DETERMINISTIC[q], calls: 0 }));
  const tasks = [];
  let news;
  const traceDigest = traceFor(view, trace);
  const pin = { book_id: view.book_id, view_hash: view.view_hash, membership_version: view.membership_version, policy_revision: view.policy_revision,
    consent_version: req.consent_version, cutoff: view.cutoff, scenario: req.scenario ?? null };
  if (req.mode === 'deterministic') {
    if (want.length || req.editor) denied.push('deterministic mode takes no specialist or editor');
  } else if (req.mode === 'single' || req.mode === 'panel') {
    if (req.mode === 'single' && want.length !== 1) denied.push('single mode needs exactly one specialist');
    if (req.mode === 'single' && req.editor) denied.push('single mode cannot add an editor');
    if (req.mode === 'panel' && (want.length < 1 || want.length > 3)) denied.push('panel takes one to three specialists');
    if (!MODELS.includes(req.model)) denied.push(`model ${req.model} not permitted`);
    if (new Set(want).size !== want.length) denied.push('a specialist may appear only once');
    const entitlement = account && decide(account.kind, 'hosted_specialist_run', { flag: account.flag, hosted_opt_in: true });
    // Preview eligibility only. Actual opt-in and budget reservation remain separate.
    const blocked = entitlement && entitlement.reason !== 'budget_reservation_required' && !entitlement.allowed;
    for (const s of want) {
      if (!Object.hasOwn(SPECIALISTS, s)) { denied.push(`unknown specialist ${s}`); continue; }
      if (blocked) { unavailable.push({ task: s, reason: entitlement.reason }); continue; }
      const spec = SPECIALISTS[s];
      const decisions = fieldDecisions && spec.fields.map((field) => ({ field, decision: fieldDecisions[field] }));
      if (decisions && decisions.some(({ decision }) => decision?.decision !== 'allow')) {
        unavailable.push({ task: s, reason: 'field_permission_missing', fields: decisions.filter(({ decision }) => decision?.decision !== 'allow').map(({ field }) => field) });
        continue;
      }
      if (s === 'source') {
        const { decisions, digest } = admitNews(view, reviewedNews, now ?? view.cutoff);
        news = { decisions, digest };
      }
      const missing = spec.needs.filter((n) => n === 'trace' ? !traceDigest : !news?.digest);
      if (missing.length) { unavailable.push({ task: s, reason: `missing ${missing.join(', ')}` }); continue; }
      const evidence = s === 'trade_flow' ? { trace_digest: traceDigest } : s === 'source' ? { news_digest: news.digest } : {};
      if (decisions) evidence.field_policies = decisions.map(({ field, decision }) => ({ field, policy_id: decision.policy_id ?? null, policy_version: decision.policy_version ?? null }));
      tasks.push(task(s, spec, req.model, pin, evidence));
    }
    if (req.mode === 'panel' && req.editor) {
      if (tasks.length) tasks.push(task('editor', EDITOR, req.model, pin, {}));
      else unavailable.push({ task: 'editor', reason: 'no_eligible_specialists' });
    }
  } else denied.push(`unknown mode ${req.mode}`);
  if (denied.length) return { ok: false, code: 'invalid_plan', denied };
  const calls = tasks.length;
  if (calls && registry && !Number.isFinite(now)) return failure('price_clock_required');
  const book = calls ? registry ? registry.at(now) : PRICE_BOOK : null;
  if (calls && !book) return failure('price_book_unavailable');
  const rate = book ? rateFor(book, req.model) : null;
  if (book && !rate) return failure('model_not_priced');
  const max_nano = rate ? BigInt(calls) * (BigInt(LIMITS.input_tokens) * rate.input + BigInt(LIMITS.output_tokens) * rate.output) : 0n;
  const body = { ...base, deterministic, tasks, unavailable, ...(news && { news }), max_calls: calls,
    rate_revision: rate?.revision ?? null, price_book_digest: book ? bookDigest(book) : null, max_list_nano: max_nano.toString() };
  return { ok: true, plan: deepFreeze({ ...body, plan_hash: hashOf(body) }) };
}

function deepFreeze(o) { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; }

function task(name, spec, model, pin, evidence) {
  return {
    pin, evidence, task: name, kind: 'model', model, model_revision: MODEL_REVISION, destination: 'cloudflare-workers-ai', fields: spec.fields, tools: spec.tools,
    can_spawn: false, limits: LIMITS, prompt_hash: promptHash(name, spec.fields),
    permissions: ['read:' + spec.fields.join(',')],
  };
}

/** A plan holds only while its book revision, membership and consent are unchanged. */
export function planStillValid(plan, current) {
  if (!plan || !current) return { ok: false, requires: 'new plan and fresh quote', changed: ['current scope unavailable'] };
  const changed = [];
  if (current.book_id !== undefined && plan.book_id !== current.book_id) changed.push('book changed');
  if (plan.view_hash !== current.view_hash) changed.push('evidence or revision replaced');
  if (plan.membership_version !== current.membership_version) changed.push('membership changed');
  if (plan.consent_version !== current.consent_version) changed.push('consent changed');
  if (current.cutoff !== undefined && plan.cutoff !== current.cutoff) changed.push('cutoff changed');
  if (current.policy_revision !== undefined && plan.policy_revision !== current.policy_revision) changed.push('policy changed');
  if (current.scenario !== undefined && plan.scenario !== current.scenario) changed.push('scenario changed');
  return changed.length ? { ok: false, requires: 'new plan and fresh quote', changed } : { ok: true };
}

/** A task input must carry the same scope as its manifest. */
export function checkTaskPin(plan, taskName, input) {
  const t = plan.tasks.find((x) => x.task === taskName);
  if (!t) return { ok: false, code: 'task_not_in_plan' };
  const fields = ['book_id', 'view_hash', 'cutoff', 'scenario'];
  if (plan.schema === PLAN_SCHEMA) fields.push('membership_version', 'policy_revision', 'consent_version');
  for (const k of fields) {
    if ((input?.pin?.[k] ?? null) !== (t.pin[k] ?? null)) return { ok: false, code: 'pin_mismatch', field: k };
  }
  return { ok: true };
}

/** Recompute a plan's hash: any edit after authorization (an added task, field or tool) breaks it. */
export function verifyPlan(plan) {
  if (!plan || ![PLAN_SCHEMA, 'analysis-plan/1'].includes(plan.schema) || typeof plan.plan_hash !== 'string' || !Array.isArray(plan.tasks)) return false;
  const { plan_hash, ...body } = plan;
  try { return hashOf(body) === plan_hash; } catch { return false; }
}

/**
 * Gate every specialist call during orchestration (#863). A call may only use
 * its own task's tools and fields, on the plan's view, with the plan's model
 * and destination, within its limits; nothing can spawn work. The plan itself
 * must still match its authorized hash.
 * call: { task, tool, fields[], view_hash, model, destination, input_tokens, output_tokens, spawn? }
 */
export function authorizeCall(plan, call) {
  if (!verifyPlan(plan)) return { ok: false, code: 'plan_modified' };
  const t = (plan.tasks || []).find((x) => x.task === call?.task);
  if (!t) return { ok: false, code: 'task_not_in_plan' };
  if (!Array.isArray(t.tools) || !Array.isArray(t.fields) || !t.limits || t.can_spawn !== false
    || !ALLOWED_DESTINATIONS.includes(t.destination) || !MODELS.includes(t.model)) return failure('invalid_task');
  const widened = [];
  if (call.spawn) widened.push('spawn');
  if (call.view_hash !== plan.view_hash) widened.push('view');
  if (call.tool !== undefined && !t.tools.includes(call.tool)) widened.push(`tool:${call.tool}`);
  if (call.fields != null && !Array.isArray(call.fields)) widened.push('fields');
  else for (const f of call.fields || []) if (!t.fields.includes(f)) widened.push(`field:${f}`);
  if (call.model !== t.model) widened.push('model');
  if (call.destination !== t.destination) widened.push('destination');
  if (call.model_revision !== undefined && call.model_revision !== t.model_revision) widened.push('model_revision');
  if (!(Number.isInteger(call.input_tokens) && call.input_tokens >= 0 && call.input_tokens <= t.limits.input_tokens)) widened.push('input_tokens');
  if (!(Number.isInteger(call.output_tokens) && call.output_tokens >= 0 && call.output_tokens <= t.limits.output_tokens)) widened.push('output_tokens');
  return widened.length ? { ok: false, code: 'scope_widened', widened } : { ok: true };
}
