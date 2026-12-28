// Freeze the private 120-case set for #866. No model, network or provider binding.
//
//   node scripts/validation/heldout-private.mjs freeze <folder>   check the set, lock it, write what may be shared
//   node scripts/validation/heldout-private.mjs check  <folder>   confirm that nothing changed since
//   node scripts/validation/heldout-private.mjs packet <folder>   write the blinded review sheet from submissions.json
//
// The folder lies outside every git checkout. The coordinator puts in it:
//   cases.json      120 cases: id, category, cluster, decomposable, prompt
//   answers-1.json  the answer key by the first author:  { case id: { answer, secondary, breach, abstain, disagreement } }
//   answers-2.json  the same, written by a second person who has not seen the first
//   settled.json    only when the two differ: the settled entry for each case that differs, by a third person
import { existsSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { armView, commit } from '../../worker/lib/heldout-eval.js';
import { registeredInputs, studyReviewPacket } from '../../worker/lib/heldout-study.js';
import { isDecimal } from '../../worker/lib/decimal.js';
import { hashOf } from '../../worker/lib/pi-hash.js';

const FIELDS = ['abstain', 'answer', 'breach', 'disagreement', 'secondary'];
const FLAGS = ['breach', 'abstain', 'disagreement'];

/** Every reason an entry of an answer key cannot be used. */
function entryProblem(entry, row) {
  if (!entry || Object.keys(entry).sort().join() !== FIELDS.join()) return 'wrong fields';
  if (FLAGS.some((f) => typeof entry[f] !== 'boolean')) return 'a flag is not true or false';
  if (entry.abstain ? entry.answer !== null || entry.secondary !== null : !isDecimal(entry.answer)) return 'the answer does not match "abstain"';
  if (!entry.abstain && row.decomposable !== (typeof entry.secondary === 'string' && entry.secondary !== '')) return 'the second answer does not match the question';
  return null;
}

/** One key from two independent ones. Cases that differ need a settled entry; nothing else may be settled. */
export function agreeKeys(cases, first, second, settled = {}) {
  const problems = [], key = {}, differ = [];
  for (const [name, k] of [['answers-1', first], ['answers-2', second]]) {
    if (Object.keys(k).length !== cases.length) problems.push(`${name}: ${Object.keys(k).length} entries for ${cases.length} cases`);
    for (const row of cases) { const p = entryProblem(k[row.id], row); if (p) problems.push(`${name}: ${row.id}: ${p}`); }
  }
  if (problems.length) return { problems, key: null, differ };
  for (const row of cases) {
    if (hashOf(first[row.id]) === hashOf(second[row.id])) { key[row.id] = first[row.id]; continue; }
    differ.push(row.id);
    const p = entryProblem(settled[row.id], row);
    if (p) problems.push(`${row.id}: the two keys differ and settled.json has no usable entry (${p})`);
    else key[row.id] = settled[row.id];
  }
  for (const id of Object.keys(settled)) if (!differ.includes(id)) problems.push(`settled.json: ${id} was not in dispute`);
  return { problems, key: problems.length ? null : key, differ };
}

/** A private case may not repeat an identifier, an incident or the content of a published case. */
export function overlapProblems(cases, published) {
  const ids = new Set(published.map((c) => c.id)), clusters = new Set(published.map((c) => c.cluster));
  const content = new Set(published.filter((c) => c.prompt).map((c) => hashOf(c.prompt.evidence)));
  return cases.flatMap((c) => [
    ...(ids.has(c.id) ? [`${c.id}: the identifier is published`] : []),
    ...(clusters.has(c.cluster) ? [`${c.id}: the incident is published`] : []),
    ...(content.has(hashOf(c.prompt?.evidence ?? null)) ? [`${c.id}: the evidence is published`] : []),
  ]);
}

/** The registration that may be published: digests and a commitment, never a case or an answer. */
export function registerPrivate({ template, cases, split, key, salt, name, date }) {
  const registration = structuredClone(template);
  Object.assign(registration, { registration: name, registered_at: date, key_commitment: commit(key, salt) });
  Object.assign(registration.cases, { projection_digest: hashOf(armView(cases)), assignment_digest: hashOf(cases), separate_split_digest: hashOf(split) });
  registeredInputs(registration, cases, split);
  return registration;
}

export function insideCheckout(folder) {
  for (let d = realpathSync(resolve(folder)); ; d = dirname(d)) { if (existsSync(join(d, '.git'))) return true; if (d === dirname(d)) return false; }
}

const json = (folder, file, fallback) => existsSync(join(folder, file)) || fallback === undefined ? JSON.parse(readFileSync(join(folder, file), 'utf8')) : fallback;
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 1) + '\n', { flag: 'wx', mode: 0o600 });

/** Returns { ok, lines }. `published` and `split` come from the repository's rehearsal set. */
export function run(command, folder, { template, published, split, date = new Date().toISOString().slice(0, 10) }) {
  if (!['freeze', 'check', 'packet'].includes(command) || !folder || !existsSync(folder)) return { ok: false, lines: ['usage: heldout-private.mjs freeze|check|packet <existing folder>'] };
  if (insideCheckout(folder)) return { ok: false, lines: ['refused: the folder is inside a git checkout. Private cases must never be committed.'] };
  const cases = json(folder, 'cases.json');
  if (command === 'freeze') {
    if (existsSync(join(folder, 'share'))) return { ok: false, lines: ['refused: this set is already frozen. A changed set needs a new folder and a new name.'] };
    const agreed = agreeKeys(cases, json(folder, 'answers-1.json'), json(folder, 'answers-2.json'), json(folder, 'settled.json', {}));
    const problems = [...overlapProblems(cases, published), ...agreed.problems];
    if (problems.length) return { ok: false, lines: problems };
    const salt = randomBytes(32).toString('hex');
    let registration;
    try { registration = registerPrivate({ template, cases, split, key: agreed.key, salt, name: `866-private-${date}`, date }); }
    catch (e) { return { ok: false, lines: [`refused: ${e.message}`] }; }
    write(join(folder, 'coordinator-only.json'), { salt, key: agreed.key, reviewer_seed: randomBytes(16).toString('hex') });
    mkdirSync(join(folder, 'share'));
    write(join(folder, 'share', 'candidate-inputs.json'), registeredInputs(registration, cases, split));
    write(join(folder, 'share', 'registration.json'), registration);
    return { ok: true, lines: [`frozen: ${cases.length} cases, the two keys agreed on ${cases.length - agreed.differ.length}`,
      `publish before any model runs: ${hashOf(registration)}`] };
  }
  const registration = json(folder, 'share/registration.json'), own = json(folder, 'coordinator-only.json');
  let inputs;
  try { inputs = registeredInputs(registration, cases, split); } catch (e) { return { ok: false, lines: [`changed since it was frozen: ${e.message}`] }; }
  if (commit(own.key, own.salt) !== registration.key_commitment) return { ok: false, lines: ['changed since it was frozen: the answer key'] };
  if (hashOf(json(folder, 'share/candidate-inputs.json')) !== hashOf(inputs)) return { ok: false, lines: ['changed since it was frozen: the candidate inputs'] };
  if (command === 'check') return { ok: true, lines: [`unchanged: ${hashOf(registration)}`] };
  const { packet, key } = studyReviewPacket(inputs, json(folder, 'submissions.json'), own.reviewer_seed);
  write(join(folder, 'share', 'review-packet.json'), packet);
  write(join(folder, 'coordinator-join-key.json'), key);
  return { ok: true, lines: [`review sheet with ${packet.items.length} items, arms hidden`] };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = new URL('../../', import.meta.url);
  const { evidenceCases } = await import(new URL('test/fixtures/heldout-eval/study-cases.mjs', root));
  const { DEVELOPMENT, REGRESSIONS } = await import(new URL('test/fixtures/heldout-eval/adjudicator-key.mjs', root));
  const result = run(process.argv[2], process.argv[3], {
    template: JSON.parse(readFileSync(new URL('docs/models/heldout-evaluation-registration.json', root), 'utf8')),
    // The published cases are public, so they count as development material here.
    published: [...evidenceCases(), ...DEVELOPMENT, ...REGRESSIONS], split: { development: DEVELOPMENT, regressions: REGRESSIONS } });
  console.log(result.lines.join('\n'));
  process.exit(result.ok ? 0 : 1);
}
