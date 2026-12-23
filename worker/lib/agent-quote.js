import { admitNews } from './agent-news.js';
import { planFieldsStillAllowed, planPromptStillCurrent, planStillValid, planUsesBook, traceFor, verifyPlan } from './agent-plan.js';
import { PRICE_BOOK } from './usage-pricebook.js';
import { buildQuote } from './usage-statement.js';

const fail = (code, extra = {}) => ({ ok: false, code, ...extra });

/** Convert a verified plan to quote tasks. Use the limits as conservative estimates when no estimate is supplied. */
export function planQuoteTasks(plan, estimates = {}) {
  if (!verifyPlan(plan)) return fail('plan_modified');
  if (!plan.tasks.length) return fail('no_hosted_tasks');
  const selected = new Set(plan.tasks.map((task) => task.task));
  if (!estimates || typeof estimates !== 'object' || Array.isArray(estimates) || Object.keys(estimates).some((task) => !selected.has(task))) return fail('invalid_estimates');
  const tasks = [];
  for (const { task, model, limits } of plan.tasks) {
    const estimate = estimates[task];
    const max_in = limits?.input_tokens, max_out = limits?.output_tokens;
    const est_in = estimate === undefined ? max_in : estimate?.input_tokens;
    const est_out = estimate === undefined ? max_out : estimate?.output_tokens;
    if (![est_in, est_out, max_in, max_out].every((n) => Number.isSafeInteger(n) && n >= 0) || est_in > max_in || est_out > max_out) {
      return fail('invalid_token_bounds', { task });
    }
    tasks.push({ task, model, est_in, est_out, max_in, max_out });
  }
  return { ok: true, tasks };
}

/** Quote the current plan and bind the displayed terms to its hash. */
export function quoteAnalysisPlan(plan, { current_view, reviewedNews, trace, fieldDecisions, registry, estimates, ...ctx } = {}) {
  const result = planQuoteTasks(plan, estimates);
  if (!result.ok) return result;
  const current = planStillValid(plan, current_view);
  if (!current.ok) return fail('new_plan_required', { changed: current.changed });
  if (current_view.book_id !== plan.book_id || (ctx.book_id !== undefined && ctx.book_id !== plan.book_id)) return fail('book_mismatch');
  if (!Number.isFinite(ctx.now)) return fail('price_clock_required');
  if (!planPromptStillCurrent(plan)) return fail('new_plan_required', { changed: ['prompt or model adapter changed'] });
  if (!planFieldsStillAllowed(plan, fieldDecisions)) return fail('new_plan_required', { changed: ['field permissions changed'] });
  if (plan.tasks.some((t) => t.task === 'source') && admitNews(plan, reviewedNews, ctx.now).digest !== plan.news?.digest) {
    return fail('new_plan_required', { changed: ['reviewed news changed'] });
  }
  const flow = plan.tasks.find((t) => t.task === 'trade_flow');
  if (flow && traceFor(plan, trace) !== flow.evidence?.trace_digest) return fail('new_plan_required', { changed: ['trace changed'] });
  const book = registry ? registry.at(ctx.now) : PRICE_BOOK;
  if (!planUsesBook(plan, book)) return fail('new_plan_required', { changed: ['price book changed'] });
  return buildQuote(result.tasks, { ...ctx, book_id: plan.book_id, book, plan_hash: plan.plan_hash });
}
