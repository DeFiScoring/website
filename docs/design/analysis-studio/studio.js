import { mountAnalysisStudio } from '../../../assets/js/pro/analysis-studio.js';
import { ENTRIES, fixtureService } from './fixture.js';

const params = new URLSearchParams(location.search);
const choose = (value, options, fallback) => options.includes(value) ? value : fallback;
const entry = choose(params.get('entry'), Object.keys(ENTRIES), 'book');
const role = choose(params.get('role'), ['member', 'viewer'], 'member');
const scenario = choose(params.get('case'), ['ready', 'expired_quote', 'denied_source', 'interrupted', 'stale_revision', 'rejected', 'unavailable', 'no_allowance'], 'ready');
document.querySelector('[name="entry"]').value = entry;
document.querySelector('[name="role"]').value = role;
document.querySelector('[name="case"]').value = scenario;
document.querySelector('.studio-controls form').action = location.pathname;
let storage;
try { storage = sessionStorage; storage.getItem('analysis-studio-fixture/1'); }
catch {
  const values = new Map();
  storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}
mountAnalysisStudio(document.querySelector('#studio'), fixtureService({ role, scenario, storage }), {
  entry, initial: location.hash === '#entry' || params.get('entryView') === 'true' ? 'entry' : 'studio', status: document.querySelector('#studio-status'),
});
