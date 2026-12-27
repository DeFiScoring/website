// Browser controller. The injected service owns permissions, quote acceptance,
// idempotency and persistence. Rendering, navigation and status reads never start a run.
import { renderStudio, SPECIALISTS } from './analysis-studio-view.js';

const ACTIVE = new Set(['queued', 'running', 'interrupted', 'checking']);

export function mountAnalysisStudio(root, service, { entry, initial = 'studio', status }) {
  let selection = { question: service.defaultQuestion(entry), shock: '-15', specialists: [...SPECIALISTS] };
  let page = initial;
  let mode = 'included';
  let state;
  let quoted;
  let included = service.baseline(entry, selection.question);
  let busy = false;
  let run = service.resume(entry);
  let scope = service.scope(entry);
  if (run && run.plan.view_hash !== scope.revision_id) state = 'stale_revision';
  let generation = 0;

  function draw(focus) {
    const plan = quoted?.plan ?? run?.plan;
    root.innerHTML = page === 'entry' ? service.renderEntry(entry, Boolean(run)) : renderStudio({
      ...service.viewer(), ...selection, mode, state, busy, run, included, plan,
      ...service.entryLabels(entry), scope: { ...scope, disclosed: mode === 'hosted' ? disclosed(plan) : [] },
      connectedFields: service.connectedFields(entry), quote: quoted?.quote, receipt: run?.receipt, pinned: service.pinned(entry),
    });
    if (focus) root.querySelector(focus)?.focus({ preventScroll: false });
  }

  function disclosed(plan) {
    return [...new Set((plan?.tasks ?? []).filter((t) => t.task !== 'editor').flatMap((t) => t.fields.map((field) => field.replaceAll('_', ' '))))];
  }

  function announce(message) {
    if (status) status.textContent = message;
  }

  function navigate(next) {
    generation++;
    page = next;
    quoted = null;
    state = undefined;
    busy = false;
    if (next === 'studio') {
      run = service.resume(entry);
      if (run && run.plan.view_hash !== scope.revision_id) state = 'stale_revision';
      else if (run?.status === 'interrupted') state = 'interrupted';
    }
    draw(next === 'studio' ? '#as-h' : '#as-entry-title');
  }

  async function effect(work, apply, fallbackFocus) {
    if (busy) return;
    const expected = generation;
    busy = true;
    draw();
    try {
      const result = await work();
      if (generation !== expected) return;
      busy = false;
      const focus = apply(result);
      draw(focus ?? fallbackFocus);
    } catch {
      if (generation !== expected) return;
      busy = false;
      state = run && ACTIVE.has(run.status) ? 'interrupted' : 'unavailable';
      announce(run ? 'The existing run can be checked again.' : 'Analysis is temporarily unavailable.');
      draw(`[data-action="${state}"]`);
    }
  }

  function showQuote(update) {
    mode = 'hosted';
    quoted = update.ok ? update : null;
    state = update.state;
    announce(update.ok ? 'Hosted estimate and maximum are ready to review.' : 'A hosted quote is unavailable for this scope.');
    return update.ok && update.quote.sufficient !== false ? '[data-action="start-hosted"]' : state ? `[data-action="${state}"]` : '[data-action="get-quote"]';
  }

  function showRun(update) {
    run = update.run ?? run;
    state = update.state;
    if (run?.included) included = run.included;
    announce(update.message ?? (run?.status === 'fallback' ? 'The hosted result was withheld. The included report is available.'
      : run ? `Run ${run.status}.` : 'No run was started.'));
    if (state) return `[data-action="${state}"]`;
    return run && ACTIVE.has(run.status) ? '[data-action="check-status"]' : '#as-review-title';
  }

  function requestQuote() {
    if (!service.viewer().canPay || (run && ACTIVE.has(run.status)) || !selection.specialists.length) return;
    return effect(() => service.quote(entry, selection), showQuote, '[data-action="get-quote"]');
  }

  function checkStatus() {
    if (!run) {
      state = undefined;
      mode = 'included';
      return draw('[data-action="run-included"]');
    }
    return effect(() => service.status(entry, run.id), showRun, '[data-action="check-status"]');
  }

  root.addEventListener('change', (event) => {
    const { field } = event.target.dataset;
    if (!field || busy) return;
    if (field === 'specialist') {
      selection = { ...selection, specialists: [...root.querySelectorAll('[data-field="specialist"]:checked')].map((input) => input.value) };
    } else if (field === 'question' || field === 'shock') selection = { ...selection, [field]: event.target.value };
    else return;
    quoted = null;
    if (state !== 'stale_revision') state = undefined;
    announce('Analysis scope updated.');
    draw(field === 'specialist' ? `[data-field="specialist"][value="${event.target.value}"]` : `[data-field="${field}"]`);
  });

  root.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    event.preventDefault();
    const { action, value, task, claim } = target.dataset;
    const { role, canPay } = service.viewer();
    if (action === 'leave' || action === 'canceled') return service.leave ? service.leave(entry) : navigate('entry');
    if (action === 'analyze' || action === 'resume') return navigate('studio');
    if (busy || page !== 'studio') return;
    switch (action) {
      case 'mode':
        mode = value;
        quoted = null;
        if (state !== 'stale_revision' && state !== 'interrupted') state = undefined;
        return draw(`[data-action="mode"][data-value="${value}"]`);
      case 'run-included':
        if (state === 'stale_revision') return;
        return effect(() => service.included(entry, selection), (result) => {
          included = result;
          if (service.scopeAfterIncluded) scope = service.scope(entry); // the snapshot the result used
          announce(result?.unavailable ? 'The calculation did not run.' : 'Included calculation ready. No charge.');
          return '#as-review-title';
        });
      case 'get-quote':
      case 'expired_quote':
        return requestQuote();
      case 'denied_source':
        selection = { ...selection, specialists: selection.specialists.filter((id) => id !== 'source') };
        quoted = null;
        state = undefined;
        if (!selection.specialists.length) {
          mode = 'included';
          return draw('[data-action="run-included"]');
        }
        draw('[data-action="get-quote"]');
        return requestQuote();
      case 'start-hosted': {
        if (!canPay || mode !== 'hosted' || !quoted || quoted.quote.sufficient === false || (run && ACTIVE.has(run.status))) return;
        const ref = quoted.ref;
        quoted = null;
        return effect(() => service.start(entry, ref), showRun);
      }
      case 'check-status':
      case 'interrupted':
        return checkStatus();
      case 'unavailable':
        if (run && ACTIVE.has(run.status)) return checkStatus();
        state = undefined;
        mode = 'included';
        return draw('[data-action="run-included"]');
      case 'cancel':
        if (role !== 'member' || !run || !ACTIVE.has(run.status)) return;
        return effect(() => service.cancel(entry, run.id), showRun);
      case 'stale_revision':
        if (role !== 'member') return;
        return effect(() => service.refresh(entry), (updated) => {
          scope = updated;
          const latest = service.resume(entry);
          run = latest?.plan.view_hash === updated.revision_id ? latest : undefined;
          included = service.baseline(entry, selection.question);
          quoted = null;
          state = undefined;
          announce('The latest portfolio revision is ready.');
          return '#as-h';
        });
      case 'pin':
        if (role !== 'member' || run?.result?.status !== 'complete' || run.result.scope_revision !== scope.revision_id) return;
        return effect(() => service.pin(entry, run.id, { task, claim_id: claim }), (result) => {
          announce(result.ok ? 'Claim pinned to the report draft with its evidence.' : 'This claim could not be pinned.');
          return '#as-review-title';
        });
    }
  });

  draw();
}
