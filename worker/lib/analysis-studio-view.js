// The Analysis Studio projects the accepted plan, quote and verified run. It does
// not authorize work. The host supplies a role-bound service for each action.
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const label = (value) => String(value ?? '').replaceAll('_', ' ');
const taskName = (id) => ({ portfolio: 'Portfolio', trade_flow: 'Trade flow', source: 'Sources', editor: 'Editor' }[id] ?? label(id));
const runStatus = (status) => status === 'fallback' ? 'Included result only' : label(status);
const dateTime = (value) => typeof value === 'string' && value.endsWith('Z') ? `${value.replace('T', ' ').slice(0, 16)} UTC` : value;

export const STATES = Object.freeze({
  expired_quote: { text: 'This quote expired. No charge was made.', action: 'Get a fresh quote' },
  denied_source: { text: 'The source specialist cannot use this evidence. Continue with a new scope.', action: 'Continue without sources' },
  interrupted: { text: 'The run was interrupted. Check the existing run before starting another.', action: 'Check status' },
  stale_revision: { text: 'The portfolio revision changed. Make a new plan for the current evidence.', action: 'Make a new plan' },
  canceled: { text: 'Run canceled. The unused hold was released.', action: 'Back to the book' },
  unavailable: { text: 'Hosted analysis is unavailable. The included calculation is still available.', action: 'Return to included' },
});

const MODES = [
  ['included', 'Included', 'Deterministic models'],
  ['hosted', 'Hosted', 'Workers AI specialists'],
  ['connected', 'Connected', 'Read-only assistant'],
];
export const QUESTIONS = [ ['stress', 'Collateral shock'], ['flows', 'Trade flows'], ['sources', 'Source comparison'] ];
export const SPECIALISTS = ['portfolio', 'trade_flow', 'source'];
const canPay = (ctx) => ctx.role === 'member' && ctx.canPay !== false;
const selectOptions = (entries, selected) => entries.map(([value, text]) => `<option value="${esc(value)}"${selected === value ? ' selected' : ''}>${esc(text)}</option>`).join('');
const button = (action, text, extra = '') => `<button type="button" data-action="${action}" ${extra}>${text}</button>`;

function scopeDetails(s) {
  return `<dl class="as-scope">
    <div><dt>Book</dt><dd>${esc(s.book)}</dd></div>
    <div><dt>Revision</dt><dd>${esc(s.revision)}</dd></div>
    <div><dt>Evidence cutoff</dt><dd>${esc(dateTime(s.cutoff))}</dd></div>
    <div><dt>Disclosed to models</dt><dd>${esc((s.disclosed ?? []).join(', ') || 'None')}</dd></div>
  </dl>`;
}

function quoteDetails(q) {
  return `<div class="as-quote" id="as-quote"><dl>
    <div><dt>Estimate</dt><dd><strong>${esc(q.estimate.usd)} USD</strong>${q.estimate.label ? `<small>${esc(q.estimate.label)}</small>` : ''}</dd></div>
    <div><dt>Hard maximum</dt><dd><strong>${esc(q.maximum.usd)} USD</strong></dd></div></dl>
    <p>Payer ${esc(q.payer_label ?? q.payer_id)} · expires ${esc(dateTime(q.expires_at))}</p>
    <ul>${q.lines.map((line) => `<li>${esc(taskName(line.task))} · ${esc(line.model.replace('@cf/openai/', ''))} · up to ${esc(line.maximum.usd)} USD</li>`).join('')}</ul>
    ${q.sufficient === false ? '<p>Remaining allowance is below the maximum. The included calculation is available.</p>' : ''}</div>`;
}

function setup(ctx) {
  const { mode = 'included', question = 'stress', shock = '-15', specialists = [], busy, quote, run } = ctx;
  const seated = run && ['queued', 'running', 'interrupted', 'checking'].includes(run.status);
  const disabled = busy || seated || ctx.state === 'stale_revision' ? 'disabled' : '';
  const status = STATES[ctx.state];
  const canRecover = status && (ctx.role === 'member' || ['interrupted', 'unavailable', 'canceled'].includes(ctx.state));
  const warning = status ? `<div class="as-banner" role="status"><p>${esc(status.text)}</p>${canRecover ? button(ctx.state, esc(status.action), busy ? 'disabled' : '') : ''}</div>` : '';
  const modes = MODES.map(([id, title, desc]) => `<button type="button" class="as-mode" data-action="mode" data-value="${id}" aria-pressed="${mode === id}" ${busy ? 'disabled' : ''}><strong>${title}</strong><span>${desc}</span></button>`).join('');
  let body;
  if (mode === 'connected') {
    body = `<div class="as-mode-info"><h3>Read-only scope</h3><p>Share only the permitted fields for this book and revision with a client you select. This studio does not connect a client.</p>
      <details><summary>View disclosed fields</summary><ul>${(ctx.connectedFields ?? []).map((f) => `<li>${esc(f)}</li>`).join('')}</ul></details></div>`;
  } else if (mode === 'hosted' && !canPay(ctx)) {
    body = `<div class="as-mode-info"><h3>${ctx.role === 'member' ? 'Hosted allowance unavailable' : 'Read-only access'}</h3><p>A member with a hosted allowance must confirm a quote. Included calculations are available.</p></div>`;
  } else {
    const fields = `<div class="as-inputs"><label>Question<select data-field="question" ${disabled}>${selectOptions(QUESTIONS, question)}</select></label>
      ${question === 'stress' ? `<label>Shock size<select data-field="shock" ${disabled}>${selectOptions([['0', 'Baseline'], ['-10', '−10%'], ['-15', '−15%'], ['-20', '−20%']], shock)}</select></label>` : ''}</div>`;
    const hosted = `<fieldset class="as-specialists" ${disabled}><legend>Specialists</legend>${SPECIALISTS.map((id) => `<label><input type="checkbox" data-field="specialist" value="${id}"${specialists.includes(id) ? ' checked' : ''}>${taskName(id)}</label>`).join('')}</fieldset>`;
    body = mode === 'included' ? `${fields}${button('run-included', 'Run included scenario', `class="as-primary" ${busy || ctx.state === 'stale_revision' ? 'disabled' : ''}`)}` : `${fields}${hosted}
      ${quote ? `${quoteDetails(quote)}${button('start-hosted', 'Confirm and start hosted run', `class="as-primary" aria-describedby="as-quote" ${disabled || (quote.sufficient === false ? 'disabled' : '')}`)}`
        : button('get-quote', 'Get a hosted quote', `class="as-primary" ${disabled || (!specialists.length ? 'disabled' : '')}`)}`;
  }
  return `<section class="as-card as-setup" aria-labelledby="as-setup-title"><h2 id="as-setup-title">Analysis setup</h2>
    <div class="as-modes" aria-label="Analysis type" role="group">${modes}</div>${warning}${body}</section>`;
}

function taskRow(t, receipt) {
  const cost = receipt?.specialists?.find((s) => s.task === t.task) ?? (t.task === 'editor' ? receipt?.shared_editor : null);
  const waived = receipt?.waived_attempts?.some((w) => w.task === t.task);
  return `<tr><th scope="row">${esc(taskName(t.task))}</th><td>${esc(label(t.state))}${t.reason ? `<small>${esc(label(t.reason))}</small>` : ''}</td><td>${esc((t.fields ?? []).map(label).join(', ') || '—')}</td>
    <td>${cost ? `${esc(cost.usd)} USD` : waived ? 'Waived' : '—'}</td></tr>`;
}

function disagreement(d) {
  return `<li class="as-dispute"><p>${esc(d.subject ?? label(d.key?.split('|')[0]) ?? 'Observation')}</p><dl>${d.positions.map((p) => `<div><dt>${esc(taskName(p.task))}</dt>
    <dd><strong>${esc(p.value)}</strong><span>${esc(label(p.class))} · ${esc(label(p.rule))}</span>${p.proof?.evidence_refs?.length || p.sources?.length ? `<small>Evidence ${esc([...new Set([...(p.proof?.evidence_refs ?? []), ...(p.sources ?? [])])].join(', '))}</small>` : ''}
    ${p.proof?.basis?.method ? `<small>${esc(p.proof.basis.method)} · ${esc(p.proof.basis.unit)} / ${esc(p.proof.basis.denominator)}</small>` : ''}</dd></div>`).join('')}</dl></li>`;
}

function includedResult(result) {
  if (!result) return '<p class="as-muted">Choose an included calculation to review this snapshot.</p>';
  const exposure = result.exposures?.length ? `<ul class="as-exposures">${result.exposures.map((x) => `<li><div><strong>${esc(x.name)}</strong><small>${esc(x.detail)}</small></div><div><strong>${esc(x.value)}</strong><small>${esc(x.status)}</small></div></li>`).join('')}</ul>` : '';
  return `<p>${esc(result.summary)}</p>${exposure}`;
}

function review(ctx) {
  const r = ctx.result ?? ctx.run?.result;
  const v = r?.verification;
  const run = ctx.run;
  const busy = ctx.busy ? 'disabled' : '';
  const active = run && ['queued', 'running', 'interrupted', 'checking'].includes(run.status);
  const related = r && ctx.scope.revision_id != null && ctx.scope.revision_id === r.scope_revision;
  const supported = (v?.supported ?? []).filter((claim) => claim.proof?.evidence_refs?.length || claim.sources?.length);
  const alreadyPinned = (c) => (ctx.pinned ?? []).some((p) => p.task === c.task && p.claim_id === c.claim_id && p.revision_id === ctx.scope.revision_id);
  return `<section class="as-card as-review" aria-labelledby="as-review-title"><div class="as-heading"><h2 id="as-review-title" tabindex="-1">Results and evidence</h2>${run ? `<span class="as-status">${esc(runStatus(run.status))}</span>` : ''}</div>
    ${run?.revision && run.plan?.view_hash !== ctx.scope.revision_id ? `<p class="as-muted">Earlier evidence · ${esc(run.revision)}</p>` : ''}
    ${active ? `<div class="as-run-actions">${button('check-status', 'Check run status', busy)}${ctx.role === 'member' ? button('cancel', 'Cancel run', busy) : ''}</div>` : ''}
    <div class="as-included"><h3>Deterministic result</h3>${ctx.included ? includedResult(ctx.included) : r?.deterministic ? `<p>${esc(r.deterministic)}</p>` : includedResult(null)}</div>
    ${(r?.tasks ?? run?.tasks)?.length ? `<div class="as-review-block"><h3>Specialists</h3><table class="as-table"><caption class="as-sr-only">Specialists, status, allowed evidence and cost</caption><thead><tr><th scope="col">Task</th><th scope="col">Status</th><th scope="col">Allowed evidence</th><th scope="col">Cost</th></tr></thead><tbody>${(r?.tasks ?? run.tasks).map((task) => taskRow({ ...task, fields: (ctx.plan?.tasks ?? []).find((t) => t.task === task.task)?.fields ?? task.fields }, ctx.receipt)).join('')}</tbody></table></div>` : ''}
    ${v?.disagreements?.length ? `<div class="as-review-block"><h3>Disagreement</h3><ul class="as-disagreements">${v.disagreements.map(disagreement).join('')}</ul></div>` : ''}
    ${v?.critical?.length ? `<div class="as-review-block"><h3>Withheld statements</h3><ul>${v.critical.map((claim) => `<li>${esc(claim.claim_id)} · ${esc(label(claim.critical))}</li>`).join('')}</ul></div>` : ''}
    ${v?.inserted?.length ? `<div class="as-review-block"><h3>Coverage and unresolved exposure</h3><ul>${v.inserted.map((text) => `<li>${esc(text)}</li>`).join('')}</ul></div>` : ''}
    ${r?.status === 'complete' && r.narrative && r.narrative_digest ? `<div class="as-review-block"><h3>Verified synthesis</h3><p>${esc(r.narrative)}</p></div>` : ''}
    ${ctx.receipt ? `<div class="as-review-block as-receipt"><h3>Cost receipt</h3><dl><div><dt>Billable total</dt><dd>${esc(ctx.receipt.billable_total.usd)} USD</dd></div><div><dt>Unused hold released</dt><dd>${esc(ctx.receipt.unused_hold.usd)} USD</dd></div></dl><small>Price revision ${esc(ctx.receipt.final_price_version)}</small></div>` : ''}
    ${ctx.role === 'member' && related && r.status === 'complete' && supported.length ? `<div class="as-review-block"><h3>Add to report draft</h3><ul class="as-pin">${supported.map((claim) => `<li><span>${esc(label(claim.kind))} · ${esc(claim.value)}</span>${alreadyPinned(claim) ? '<span>Pinned</span>' : button('pin', 'Pin with evidence', `data-task="${esc(claim.task)}" data-claim="${esc(claim.claim_id)}" aria-label="Pin ${esc(label(claim.kind))} with evidence" ${busy}`)}</li>`).join('')}</ul></div>` : ''}
    ${(ctx.pinned ?? []).length ? `<div class="as-review-block"><h3>Pinned to draft</h3><ul>${ctx.pinned.map((item) => `<li>${esc(item.claim_id)} · ${esc(item.value)} · ${esc(item.evidence.join(', '))}</li>`).join('')}</ul></div>` : ''}
  </section>`;
}

/** Data comes from a role-filtered host. Each action is committed separately. */
export function renderStudio(ctx) {
  return `<section class="as" aria-labelledby="as-h"><a class="as-return" href="#entry" data-action="leave">← Back to ${esc(ctx.entryLabel ?? 'book')}</a>
    <div class="as-title"><h1 id="as-h" tabindex="-1">Analysis Studio</h1>${ctx.entryTitle && ctx.entryTitle !== ctx.scope.book ? `<p>${esc(ctx.entryTitle)}</p>` : ''}</div>
    ${scopeDetails(ctx.scope)}<div class="as-grid">${setup(ctx)}${review(ctx)}</div></section>`;
}

/** Pin only the named verified claim in the current draft scope. */
export function pinToDraft(draft, verification, reference) {
  const { claim_id, task } = typeof reference === 'string' ? { claim_id: reference } : reference ?? {};
  const matches = verification.results.filter((x) => x.claim_id === claim_id && (task === undefined || x.task === task));
  if (!matches.length) return { ok: false, code: 'unknown_claim' };
  if (matches.length > 1) return { ok: false, code: 'ambiguous_claim' };
  const [v] = matches;
  if (v.class !== 'supported') return { ok: false, code: 'not_supported', class: v.class };
  const evidence = [...new Set([...(v.sources ?? []), ...(v.proof?.evidence_refs ?? [])])];
  if (!evidence.length) return { ok: false, code: 'evidence_missing' };
  if (draft.revision_id && draft.revision_id !== verification.revision_id) return { ok: false, code: 'stale_revision' };
  draft.pinned ??= [];
  if (!draft.pinned.some((p) => p.claim_id === claim_id && p.task === v.task && p.revision_id === draft.revision_id)) {
    draft.pinned.push({ claim_id, task: v.task, value: v.value, evidence, rule: v.rule, ...(draft.revision_id && { revision_id: draft.revision_id }) });
  }
  return { ok: true };
}

export function insertNarrative(draft, result) {
  if (!result.narrative || !result.narrative_digest || result.status !== 'complete' || (draft.revision_id && result.scope_revision !== draft.revision_id)) {
    return { ok: false, code: 'narrative_not_accepted' };
  }
  draft.narrative = result.narrative;
  return { ok: true };
}
