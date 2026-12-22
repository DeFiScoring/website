// worker/lib/analysis-studio-view.js — mobile-first Analyze panel and
// side-by-side review (#865). Renders HTML from the plan (#862), quote (#860)
// and run result (#863/#864). Not wired into any page: the design frames
// (#716/#738) decide placement. Tested in Chromium at 390×844, 320×568 and
// 1440×900 by test/analysis-studio.mjs.
//
// Rules carried in the markup:
//   - Included analysis is always first and needs no payment or AI setup.
//   - Hosted specialists and a connected assistant are separate choices.
//   - Scope, evidence cutoff, disclosed data, estimate and hard maximum are
//     shown before any paid start.
//   - A viewer cannot switch payer or start paid work (no such controls).
//   - Hidden model reasoning is never rendered.
//   - Expired quote, denied source, interrupted run and stale revision each
//     offer a safe action; none retries silently or spends.
//   - Only supported claims with evidence can be pinned to a draft.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const STATES = Object.freeze({
  expired_quote: { text: 'This quote expired. Nothing was charged.', action: 'Get a fresh quote' },
  denied_source: { text: 'The source analyst could not run: news rights are not granted for this book.', action: 'Continue without sources' },
  interrupted: { text: 'The run was interrupted. Its outcome is being reconciled before anything is repeated.', action: 'Check status' },
  stale_revision: { text: 'The book changed after this plan was made. Results below are for the earlier revision.', action: 'Make a new plan' },
  canceled: { text: 'You canceled the run. Unused holds are released.', action: 'Back to the book' },
});

function choiceBlock(ctx) {
  const q = ctx.quote;
  const paid = ctx.role === 'member' && q
    ? `<li><button type="button" class="as-choice" data-action="start-hosted" aria-describedby="as-quote">Hosted specialists (paid)</button>
<div id="as-quote" class="as-quote"><p>Estimate <strong>${esc(q.estimate.usd)} USD</strong>${q.estimate.label ? ` (${esc(q.estimate.label)})` : ''}; hard maximum <strong>${esc(q.maximum.usd)} USD</strong>.</p>
<p>Models: ${esc([...new Set(q.lines.map((l) => l.model.replace('@cf/openai/', '')))].join(', '))}. Quote expires ${esc(q.expires_at.replace('T', ' ').slice(0, 16))} UTC.</p></div></li>`
    : `<li><p class="as-note">${ctx.role === 'viewer' ? 'Viewers can read results. Starting paid analysis needs a member of this book.' : 'No hosted quote is available.'}</p></li>`;
  return `<ul class="as-choices">
<li><button type="button" class="as-choice" data-action="run-included">Included scenario (no charge)</button></li>
${paid}
<li><button type="button" class="as-choice" data-action="connected-assistant">Use a connected assistant</button></li>
</ul>`;
}

function taskRow(t, receipt) {
  const cost = receipt ? (receipt.specialists.find((s) => s.task === t.task) || (t.task === 'editor' ? receipt.shared_editor : null)) : null;
  const waived = receipt?.waived_attempts.filter((w) => w.task === t.task).length ?? 0;
  return `<tr><th scope="row">${esc(t.task)}</th><td>${esc(t.state)}${t.reason ? ` (${esc(t.reason)})` : ''}</td><td>${esc((t.fields || []).join(', ') || '—')}</td>
<td>${cost ? `${esc(cost.usd)} USD` : waived ? 'waived' : '—'}</td></tr>`;
}

function disagreementRow(d) {
  const positions = d.positions.map((p) => `${esc(p.task)}: ${esc(p.value)} (${esc(p.class)}, rule ${esc(p.rule)}${p.sources.length ? `, sources ${esc(p.sources.join(', '))}` : ''})`).join(' vs ');
  const evidence = d.positions.filter((p) => p.proof?.evidence_refs?.length).map((p) => {
    const { basis, evidence_refs: refs } = p.proof;
    return `<li>${esc(p.task)} · ${esc(refs.join(', '))}${basis?.method ? ` · ${esc(basis.method)} · ${esc(basis.unit)} / ${esc(basis.denominator)}` : ''}</li>`;
  }).join('');
  return `<li>${positions}. Shown side by side, not averaged.${evidence ? `<ul>${evidence}</ul>` : ''}</li>`;
}

/**
 * ctx: { role: 'member'|'viewer', scope: { book, revision, cutoff, disclosed }, quote, result, receipt, plan, state, pinned }
 */
export function renderStudio(ctx) {
  const s = ctx.scope;
  const r = ctx.result;
  const banner = ctx.state && STATES[ctx.state]
    ? `<div class="as-banner" role="alert"><p>${esc(STATES[ctx.state].text)}</p><button type="button" data-action="${esc(ctx.state)}">${esc(STATES[ctx.state].action)}</button></div>` : '';
  const fields = Object.fromEntries((ctx.plan?.tasks || []).map((t) => [t.task, t.fields]));
  const tasks = r ? r.tasks.map((t) => taskRow({ ...t, fields: fields[t.task] }, ctx.receipt)).join('') : '';
  const disagreements = r?.verification?.disagreements?.length
    ? `<section aria-labelledby="as-dis"><h3 id="as-dis">Disagreement</h3><ul>${r.verification.disagreements.map(disagreementRow).join('')}</ul></section>` : '';
  const critical = r?.verification?.critical?.length
    ? `<section aria-labelledby="as-crit"><h3 id="as-crit">Withheld statements</h3><ul>${r.verification.critical.map((c) => `<li>${esc(c.claim_id)}: ${esc(c.critical)}</li>`).join('')}</ul></section>` : '';
  const unresolved = (r?.verification?.inserted || []).map((x) => `<li>${esc(x)}</li>`).join('');
  const pinned = (ctx.pinned || []).map((p) => `<li>${esc(p.claim_id)} · ${esc(p.value)} · evidence ${esc(p.evidence.join(', ') || 'ledger')}</li>`).join('');
  return `<section class="as" aria-labelledby="as-h">
<style>.as{box-sizing:border-box;max-width:100%;font:16px/1.45 system-ui,sans-serif;color:#1a1a1a;padding:12px}.as *{box-sizing:border-box}
.as h2{font-size:20px;margin:0 0 8px}.as h3{font-size:17px;margin:16px 0 6px}.as-scope{display:grid;grid-template-columns:auto 1fr;gap:2px 8px;margin:0}
.as-scope dd{margin:0;min-width:0;overflow-wrap:anywhere}.as-choices{list-style:none;padding:0;margin:12px 0;display:grid;gap:8px}
.as button{font:inherit;min-height:44px;padding:8px 12px;border:2px solid #1a1a1a;border-radius:8px;background:#fff;color:#1a1a1a;width:100%;text-align:left}
.as button:focus-visible{outline:3px solid #0b57d0;outline-offset:2px}.as-banner{border:2px solid #8a4b00;background:#fff4e5;padding:8px;border-radius:8px;margin:8px 0}
.as-table{width:100%;border-collapse:collapse;table-layout:fixed}.as-table th,.as-table td{border-top:1px solid #767676;padding:4px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
@media (min-width:900px){.as-grid{display:grid;grid-template-columns:1fr 1fr;gap:24px}.as button{width:auto}}</style>
<h2 id="as-h">Analyze</h2>
<dl class="as-scope"><dt>Book</dt><dd>${esc(s.book)}</dd><dt>Revision</dt><dd>${esc(s.revision)}</dd><dt>Evidence cutoff</dt><dd>${esc(s.cutoff)}</dd><dt>Disclosed to models</dt><dd>${esc(s.disclosed.join(', '))}</dd></dl>
${banner}
<div class="as-grid"><div>
<h3>Choose</h3>
${choiceBlock(ctx)}
</div><div>
<h3>Deterministic result</h3>
<p>${esc(r?.deterministic ?? 'Run the included scenario to see it.')}</p>
${r ? `<h3>Specialists</h3><table class="as-table"><caption class="as-note">Status, allowed evidence and cost per specialist</caption><thead><tr><th scope="col">Task</th><th scope="col">Status</th><th scope="col">Evidence</th><th scope="col">Cost</th></tr></thead><tbody>${tasks}</tbody></table>` : ''}
${disagreements}${critical}
${unresolved ? `<section aria-labelledby="as-un"><h3 id="as-un">Coverage and unresolved exposure</h3><ul>${unresolved}</ul></section>` : ''}
${r?.narrative ? `<section aria-labelledby="as-nar"><h3 id="as-nar">Model summary (checked against the ledger)</h3><p>${esc(r.narrative)}</p></section>` : ''}
${ctx.receipt ? `<p>Billable total <strong>${esc(ctx.receipt.billable_total.usd)} USD</strong>; unused hold ${esc(ctx.receipt.unused_hold.usd)} USD released; price version ${esc(ctx.receipt.final_price_version)}.</p>` : ''}
${pinned ? `<section aria-labelledby="as-pin"><h3 id="as-pin">Pinned to draft</h3><ul>${pinned}</ul></section>` : ''}
${ctx.role === 'member' && r ? '<button type="button" data-action="cancel">Cancel run</button>' : ''}
</div></div>
</section>`;
}

/** Pin a claim to the report draft. Only supported claims with their evidence; rejected narrative never. */
export function pinToDraft(draft, verification, reference) {
  const { claim_id, task } = typeof reference === 'string' ? { claim_id: reference } : reference ?? {};
  const matches = verification.results.filter((x) => x.claim_id === claim_id && (task === undefined || x.task === task));
  if (!matches.length) return { ok: false, code: 'unknown_claim' };
  if (matches.length > 1) return { ok: false, code: 'ambiguous_claim' };
  const [v] = matches;
  if (v.class !== 'supported') return { ok: false, code: 'not_supported', class: v.class };
  draft.pinned = draft.pinned || [];
  if (!draft.pinned.some((p) => p.claim_id === claim_id && p.task === v.task)) {
    draft.pinned.push({ claim_id, task: v.task, value: v.value, evidence: [...new Set([...v.sources, ...(v.proof?.evidence_refs ?? [])])], rule: v.rule });
  }
  return { ok: true };
}

export function insertNarrative(draft, result) {
  if (!result.narrative || result.status !== 'complete') return { ok: false, code: 'narrative_not_accepted' };
  draft.narrative = result.narrative;
  return { ok: true };
}
