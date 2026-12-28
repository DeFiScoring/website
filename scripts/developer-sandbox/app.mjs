import { createSandboxSession, FIXTURE_LIMIT } from './session.mjs';

const sandbox = createSandboxSession();
const byId = (id) => document.getElementById(id);
const scopes = byId('scopes');
const previous = byId('previous');
const scenario = byId('example');
const request = byId('request');
const response = byId('response');
const keyState = byId('key-state');
const status = byId('result-status');
const credential = byId('credential');
const run = byId('run');

function clearCredential() {
  credential.textContent = '';
  credential.hidden = true;
}

function renderKey(message) {
  const state = sandbox.state(previous.checked);
  const active = state.key && state.key.revoked_at === null && state.key.expires_at > state.now;
  byId('create').hidden = state.draft || active;
  byId('confirm').hidden = !state.draft;
  byId('cancel').hidden = !state.draft;
  byId('reveal').hidden = !state.canReveal;
  byId('rotate').hidden = !active || !state.member || previous.checked;
  byId('revoke').hidden = !active || !state.member;
  byId('previous-row').hidden = !state.previous;
  byId('overlap').hidden = !state.previous;
  scopes.hidden = !!active && !state.draft;
  scopes.disabled = state.draft;
  if (message) keyState.textContent = message;
  else if (state.key) keyState.textContent = `${state.key.prefix}… · ${active && state.member ? 'Active' : 'Inactive'} · ${state.key.scopes.join(', ')}`;
  else keyState.textContent = 'No key issued.';
  const usage = byId('usage');
  const meter = byId('quota');
  meter.hidden = state.usage?.requests == null;
  if (!meter.hidden) {
    meter.value = Math.min(state.usage.requests, FIXTURE_LIMIT);
    const count = state.usage.requests;
    usage.textContent = `${count} request ${count === 1 ? 'attempt' : 'attempts'} · ${FIXTURE_LIMIT} allowed per fixture day`;
  } else usage.textContent = state.key ? 'No requests recorded for this customer today.' : 'Issue a key to track requests.';
  const days = byId('days');
  days.hidden = !state.days.length;
  days.replaceChildren(...state.days.map((day) => Object.assign(document.createElement('li'),
    { textContent: `${day.day}: ${day.requests ?? 'not recorded'}` })));
}

function renderRequest() {
  const example = sandbox.cases[scenario.value];
  request.textContent = [`${example.payload ? 'POST' : 'GET'} ${example.path}`, 'Authorization: Bearer <sandbox key>',
    ...(example.payload ? ['', JSON.stringify(example.payload, null, 2)] : [])].join('\n');
  response.hidden = true;
  response.textContent = '';
  status.textContent = 'Run a request to see its response.';
}

function handle(id, action) {
  byId(id).addEventListener('click', () => {
    clearCredential();
    action();
  });
}

handle('create', () => {
  const chosen = [...scopes.querySelectorAll('input:checked')].map((input) => input.value);
  const draft = sandbox.prepare(chosen);
  renderKey(draft.ok ? 'Review the selected scopes and confirm the fixture key.' : 'Select a scope and check fixture membership.');
  if (draft.ok) byId('confirm').focus();
});
handle('confirm', () => {
  const result = sandbox.confirm();
  if (result.ok) previous.checked = false;
  renderKey(result.ok ? undefined : 'Key creation expired or permission was withdrawn.');
  (result.ok ? run : byId('create')).focus();
});
handle('cancel', () => { sandbox.cancel(); renderKey('Key creation cancelled.'); byId('create').focus(); });
handle('reveal', () => {
  credential.textContent = sandbox.revealOnce() ?? '';
  credential.hidden = !credential.textContent;
  renderKey();
  run.focus();
});
handle('rotate', () => {
  const result = sandbox.rotate();
  renderKey(result.ok ? 'Key rotated. The previous fixture key stays active for two minutes.' : 'The selected key could not be rotated.');
});
handle('revoke', () => {
  const result = sandbox.revoke(previous.checked);
  renderKey(result.ok ? 'Selected key revoked.' : 'The selected key could not be revoked.');
  run.focus();
});
handle('overlap', () => { sandbox.endOverlap(); renderKey('Fixture clock advanced by two minutes.'); });
scenario.addEventListener('change', () => { clearCredential(); renderRequest(); });
previous.addEventListener('change', () => { clearCredential(); renderKey(); });
byId('membership').addEventListener('change', (event) => {
  clearCredential();
  sandbox.setMember(event.target.checked);
  renderKey(event.target.checked ? 'Fixture membership restored.' : 'Fixture membership withdrawn.');
});
run.addEventListener('click', async () => {
  clearCredential();
  const name = scenario.value;
  const usePrevious = previous.checked;
  run.disabled = true;
  try {
    const result = await sandbox.request(sandbox.cases[name], usePrevious);
    if (name === scenario.value && usePrevious === previous.checked) {
      const reason = result.body.error?.code ?? result.body.rating?.value_reason ?? result.body.status;
      status.textContent = `HTTP ${result.status}${reason ? ` · ${reason}` : ''}${result.retryAfter ? ` · retry in ${result.retryAfter}s` : ''}`;
      response.textContent = JSON.stringify(result.body, null, 2);
      response.hidden = false;
    }
    renderKey();
  } catch {
    status.textContent = 'The fixture could not answer. Try again.';
  } finally {
    run.disabled = false;
  }
});

byId('copy').addEventListener('click', async () => {
  clearCredential();
  const note = byId('copy-state');
  try {
    await navigator.clipboard.writeText(byId('client').textContent);
    note.textContent = 'Client copied. It holds no key.';
  } catch {
    byId('client').closest('details').open = true;
    note.textContent = 'Your browser did not allow copying. Select the text below.';
  }
});

renderRequest();
renderKey();
