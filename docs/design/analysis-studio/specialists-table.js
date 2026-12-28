// The specialists table of the prototype (#865). The product page has no hosted runs, so it does not
// load this; a product page that offers them draws it with the shared table module (docs/data-table.md).
import { esc, label, taskName } from '../../../assets/js/pro/analysis-studio-view.js';

function taskRow(t, receipt) {
  const cost = receipt?.specialists?.find((s) => s.task === t.task) ?? (t.task === 'editor' ? receipt?.shared_editor : null);
  const waived = receipt?.waived_attempts?.some((w) => w.task === t.task);
  return `<tr><th scope="row">${esc(taskName(t.task))}</th><td>${esc(label(t.state))}${t.reason ? `<small>${esc(label(t.reason))}</small>` : ''}</td><td>${esc((t.fields ?? []).map(label).join(', ') || '—')}</td>
    <td>${cost ? `${esc(cost.usd)} USD` : waived ? 'Waived' : '—'}</td></tr>`;
}

export const specialistsTable = (tasks, plan, receipt) => `<table class="as-table"><caption class="as-sr-only">Specialists, status, allowed evidence and cost</caption><thead><tr><th scope="col">Task</th><th scope="col">Status</th><th scope="col">Allowed evidence</th><th scope="col">Cost</th></tr></thead><tbody>${tasks.map((task) => taskRow({ ...task, fields: (plan?.tasks ?? []).find((t) => t.task === task.task)?.fields ?? task.fields }, receipt)).join('')}</tbody></table>`;
