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
import { PRICE_BOOK, rateFor } from './usage-pricebook.js';

export const PLAN_SCHEMA = 'analysis-plan/1';
export const DETERMINISTIC = Object.freeze({
  liquidation_shock: 'loan-health/1',
  flow_pnl: 'flow-reconcile/1',
  model_comparison: 'model-compare/1',
});
export const SPECIALISTS = Object.freeze({
  portfolio: { fields: ['positions', 'loan_health', 'exposure'], tools: ['read_view', 'read_loan_health'], needs: [] },
  trade_flow: { fields: ['flows', 'economic_transactions'], tools: ['read_view', 'read_flows'], needs: ['trace'] },
  source: { fields: ['news_claims', 'source_groups'], tools: ['read_view', 'read_sources'], needs: ['news_rights'] },
});
export const EDITOR = Object.freeze({ fields: ['specialist_outputs'], tools: [], needs: [] });
export const ALLOWED_DESTINATIONS = Object.freeze(['cloudflare-workers-ai']);
export const MODELS = Object.freeze(['@cf/openai/gpt-oss-20b', '@cf/openai/gpt-oss-120b']);
const LIMITS = Object.freeze({ input_tokens: 6000, output_tokens: 800 });

export function compilePlan(req, reviewedNews) {
  const denied = [];
  const unavailable = [];
  const view = req.view;
  if (!view || view.status !== 'complete' && view.status !== 'partial') return { ok: false, code: 'no_sealed_view' };
  // One frozen portfolio (#862): the plan names a sealed view by its hash, and it must be the book the user selected.
  if (typeof view.view_hash !== 'string' || !view.view_hash) return { ok: false, code: 'view_not_sealed' };
  if (req.book_id !== undefined && req.book_id !== view.book_id) return { ok: false, code: 'book_mismatch' };
  if (req.destination && !ALLOWED_DESTINATIONS.includes(req.destination)) return { ok: false, code: 'destination_denied', denied: [req.destination] };
  for (const q of req.questions || []) if (!DETERMINISTIC[q]) denied.push(`unknown question ${q}`);
  const base = {
    schema: PLAN_SCHEMA, mode: req.mode, book_id: view.book_id, view_hash: view.view_hash, membership_version: view.membership_version,
    cutoff: view.cutoff, scenario: req.scenario ?? null, consent_version: req.consent_version, policy_revision: view.policy_revision,
  };
  const deterministic = (req.questions || []).filter((q) => DETERMINISTIC[q]).map((q) => ({ task: q, kind: 'deterministic', model: DETERMINISTIC[q], calls: 0 }));
  const tasks = [];
  let news;
  if (req.mode === 'deterministic') {
    if ((req.specialists || []).length || req.editor) denied.push('deterministic mode takes no specialist or editor');
  } else if (req.mode === 'single' || req.mode === 'panel') {
    const want = req.specialists || [];
    if (req.mode === 'single' && want.length !== 1) denied.push('single mode needs exactly one specialist');
    if (req.mode === 'single' && req.editor) denied.push('single mode cannot add an editor');
    if (req.mode === 'panel' && (want.length < 1 || want.length > 3)) denied.push('panel takes one to three specialists');
    if (!MODELS.includes(req.model)) denied.push(`model ${req.model} not permitted`);
    if (new Set(want).size !== want.length) denied.push('a specialist may appear only once');
    for (const s of want) {
      const spec = SPECIALISTS[s];
      if (!spec) { denied.push(`unknown specialist ${s}`); continue; }
      if (s === 'source') {
        const { decisions, digest } = admitNews(view, reviewedNews);
        news = { decisions, digest };
      }
      const missing = spec.needs.filter((n) => n === 'trace' ? !req.available?.trace : !news?.digest);
      if (missing.length) { unavailable.push({ task: s, reason: `missing ${missing.join(', ')}` }); continue; }
      tasks.push(task(s, spec, req, view));
    }
    if (req.mode === 'panel' && req.editor && tasks.length) tasks.push(task('editor', EDITOR, req, view));
  } else denied.push(`unknown mode ${req.mode}`);
  if (denied.length) return { ok: false, code: 'invalid_plan', denied };
  const calls = tasks.length;
  const rate = calls ? rateFor(PRICE_BOOK, req.model) : null;
  const max_nano = rate ? BigInt(calls) * (BigInt(LIMITS.input_tokens) * rate.input + BigInt(LIMITS.output_tokens) * rate.output) : 0n;
  const body = { ...base, deterministic, tasks, unavailable, ...(news && { news }), max_calls: calls, rate_revision: rate?.revision ?? null, max_list_nano: max_nano.toString() };
  return { ok: true, plan: deepFreeze({ ...body, plan_hash: hashOf(body) }) };
}

function deepFreeze(o) { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; }

function task(name, spec, req, view) {
  return {
    pin: { book_id: view.book_id, view_hash: view.view_hash, cutoff: view.cutoff, scenario: req.scenario ?? null },
    task: name, kind: 'model', model: req.model, destination: 'cloudflare-workers-ai', fields: spec.fields, tools: spec.tools,
    can_spawn: false, limits: LIMITS, prompt_hash: hashOf({ template: name, version: '1', fields: spec.fields }),
    permissions: ['read:' + spec.fields.join(',')],
  };
}

/** A plan holds only while its book revision, membership and consent are unchanged. */
export function planStillValid(plan, current) {
  const changed = [];
  if (current.book_id !== undefined && plan.book_id !== current.book_id) changed.push('book changed');
  if (plan.view_hash !== current.view_hash) changed.push('evidence or revision replaced');
  if (plan.membership_version !== current.membership_version) changed.push('membership changed');
  if (plan.consent_version !== current.consent_version) changed.push('consent changed');
  return changed.length ? { ok: false, requires: 'new plan and fresh quote', changed } : { ok: true };
}

/** A task input must carry exactly the plan's book, revision, cutoff and scenario. */
export function checkTaskPin(plan, taskName, input) {
  const t = plan.tasks.find((x) => x.task === taskName);
  if (!t) return { ok: false, code: 'task_not_in_plan' };
  for (const k of ['book_id', 'view_hash', 'cutoff', 'scenario']) {
    if ((input.pin?.[k] ?? null) !== (t.pin[k] ?? null)) return { ok: false, code: 'pin_mismatch', field: k };
  }
  return { ok: true };
}

/** Recompute a plan's hash: any edit after authorization (an added task, field or tool) breaks it. */
export function verifyPlan(plan) {
  if (!plan || typeof plan.plan_hash !== 'string') return false;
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
  const widened = [];
  if (call.spawn) widened.push('spawn');
  if (call.view_hash !== plan.view_hash) widened.push('view');
  if (call.tool !== undefined && !t.tools.includes(call.tool)) widened.push(`tool:${call.tool}`);
  for (const f of call.fields || []) if (!t.fields.includes(f)) widened.push(`field:${f}`);
  if (call.model !== t.model) widened.push('model');
  if (call.destination !== t.destination) widened.push('destination');
  if (!(Number.isInteger(call.input_tokens) && call.input_tokens >= 0 && call.input_tokens <= t.limits.input_tokens)) widened.push('input_tokens');
  if (!(Number.isInteger(call.output_tokens) && call.output_tokens >= 0 && call.output_tokens <= t.limits.output_tokens)) widened.push('output_tokens');
  return widened.length ? { ok: false, code: 'scope_widened', widened } : { ok: true };
}
