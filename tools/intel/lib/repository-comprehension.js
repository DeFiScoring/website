import { candidates } from '../code/index.mjs';
import { assembleContext, CLASS_TRUST, TRUST_LABELS } from './context.js';

export const COMPREHENSION_VERSION = 'intel-repository-comprehension/1';
export const QUESTION_RELATIONS = Object.freeze({
  architecture: Object.freeze(['entry-point', 'component-file', 'dependency']),
  symbol: Object.freeze(['definition']),
  'change-impact': Object.freeze(['direct-dependent']),
});

const REPOSITORY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const COMMIT = /^[a-f0-9]{40}$/;
const IDENTIFIER = /^[A-Za-z0-9_$][A-Za-z0-9._:/#$-]{0,255}$/;
const PATH = /^[A-Za-z0-9._/-]{1,512}$/;
const isRepositoryPath = (path) => typeof path === 'string' && PATH.test(path)
  && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

const QUOTED = /(['"`])((?:(?!\1)[^\\\n])+)\1/g;
const imports = (text, from, target) => [...text.matchAll(QUOTED)]
  .some(([, , specifier]) => /^\.\.?(?:\/|$)/.test(specifier) && candidates(from, specifier).includes(target));

/**
 * Whether the excerpt itself shows the fact. A record's digest covers its text,
 * not its repository_fact, so a mislabelled fact must not borrow a valid citation.
 */
function supported({ kind, subject, relation, target_path }, path, text) {
  if (kind === 'symbol') return (text.match(/[A-Za-z0-9_$]+/g) ?? []).includes(subject.split(/[.:/#-]/).at(-1));
  if (kind === 'change-impact') return imports(text, path, subject);
  if (relation === 'dependency') return imports(text, path, target_path) || text.includes(target_path);
  return path === target_path || text.includes(target_path);
}

const abstain = (reason) => ({ version: COMPREHENSION_VERSION, status: 'abstained', reason, findings: [], citations: [] });

export const FACT_FIELDS = Object.freeze(['kind', 'subject', 'relation', 'target_path']);

/**
 * The `data` of an INT-027 knowledge record for one repositoryFacts() record. A released
 * record holds only flat values, so the fact is written as fact_kind, fact_subject and so on.
 */
export function factRecordData({ text, provenance, repository_fact }) {
  const { repository, commit, path, line_start, line_end } = provenance;
  return { text, repository, commit, path, line_start, line_end, ...Object.fromEntries(FACT_FIELDS.map((k) => [`fact_${k}`, repository_fact[k]])) };
}

/**
 * The generation of an INT-028 sync client with the facts of the hit records, for
 * comprehendRepository(). contextGeneration() leaves out the fact and the repository, so they are
 * read from the same signed record: one whose digest is not the generation's gets no fact.
 * Returns { ok, generation } or { ok: false, reason }.
 */
export async function releasedFacts(client, hits) {
  const release = await client.contextGeneration();
  if (!release.ok) return release;
  const facts = new Map();
  for (const id of new Set((Array.isArray(hits) ? hits : []).map((hit) => hit?.record_id))) {
    const found = await client.get(id);
    if (found.ok) facts.set(id, found.hit);
  }
  const records = release.generation.records.map((record) => {
    const hit = facts.get(record.record_id);
    if (!hit || !record.provenance || hit.provenance.object_digest !== record.ref) return record;
    return { ...record, provenance: { ...record.provenance, repository: hit.data.repository },
      repository_fact: Object.fromEntries(FACT_FIELDS.map((k) => [k, hit.data[`fact_${k}`]])) };
  });
  return { ok: true, generation: { ...release.generation, records } };
}

/**
 * Answer a typed question from relationship facts in a verified release.
 * The release producer supplies graph and symbol facts with their source
 * excerpts. INT-052 enforces admission, retrieval rights and context limits.
 */
export function comprehendRepository(input) {
  const { question, generation, hits, budget_tokens, rights, heldout = new Set() } = input ?? {};
  const { repository, commit, kind, subject } = question ?? {};
  if (typeof repository !== 'string' || repository.length > 200 || !REPOSITORY.test(repository)
    || typeof commit !== 'string' || !COMMIT.test(commit)
    || typeof kind !== 'string' || !Object.hasOwn(QUESTION_RELATIONS, kind)
    || (kind === 'change-impact' ? !isRepositoryPath(subject) : typeof subject !== 'string' || !IDENTIFIER.test(subject))) {
    return abstain('invalid_question');
  }
  if (!(heldout instanceof Set) || !Array.isArray(hits)) return abstain('invalid_input');
  if (!Number.isSafeInteger(budget_tokens) || budget_tokens < 1) return abstain('invalid_budget');

  if (!Array.isArray(generation?.records)
    || (generation.revoked !== undefined && typeof generation.revoked !== 'boolean')
    || (generation.revocations !== undefined && (!Array.isArray(generation.revocations)
      || [...generation.revocations].some((ref) => typeof ref !== 'string' || !ref)))) {
    return abstain('invalid_generation');
  }
  if (generation.verified !== true) return abstain('generation_unverified');
  if (generation.revoked === true) return abstain('generation_revoked');

  const rankedHits = hits.filter((hit) => typeof hit?.record_id === 'string' && Number.isFinite(hit.score));
  const candidateIds = new Set(rankedHits.map((hit) => hit.record_id));
  const recordIds = new Set();
  const matching = new Map();
  const records = [];
  for (const record of generation.records) {
    const id = record?.record_id;
    if (typeof id !== 'string' || !id || recordIds.has(id)) return abstain('invalid_generation');
    recordIds.add(id);
    if (!candidateIds.has(id)) continue;
    const { provenance, repository_fact: fact, text } = record;
    if (!IDENTIFIER.test(id) || !provenance || provenance.repository !== repository || provenance.commit !== commit
      || !isRepositoryPath(provenance.path) || !Number.isSafeInteger(provenance.line_start) || !Number.isSafeInteger(provenance.line_end)
      || typeof text !== 'string' || /\r(?!\n)/.test(text)
      || !fact || fact.kind !== kind || fact.subject !== subject || !QUESTION_RELATIONS[kind].includes(fact.relation)
      || !isRepositoryPath(fact.target_path)) continue;
    // Definitions and dependents cite the actual defining or importing file.
    if (kind !== 'architecture' && fact.target_path !== provenance.path) continue;
    if (kind === 'change-impact' && fact.target_path === subject) continue;
    if (!supported(fact, provenance.path, text)) continue;
    matching.set(id, { relation: fact.relation, target_path: fact.target_path });
    records.push(Object.freeze({ ...record, provenance: Object.freeze({ ...provenance }) }));
  }

  const context = assembleContext({
    query: JSON.stringify({ repository, commit, kind, subject }), generation: { ...generation, records },
    hits: rankedHits.filter((hit) => matching.has(hit.record_id)),
    budget_tokens, rights, heldout, on_injection: 'exclude',
  });
  if (!context.ok) return abstain(context.code);

  // A whole source range is required. A truncated excerpt may omit the line
  // that supports the repository fact.
  const citations = context.citations
    .filter((citation) => !citation.truncated && TRUST_LABELS.includes(citation.trust))
    .map((citation) => ({ ...citation, repository }));
  // INT-052 places identical text in context once. Two files can hold the same
  // import line, so each still gets its own citation; the record passed every
  // other INT-052 check before it was set aside as a duplicate.
  const quoted = new Set(citations.map((citation) => citation.digest));
  const byId = new Map(records.map((record) => [record.record_id, record]));
  let next = context.citations.length;
  for (const { record_id, reason } of context.excluded) {
    const record = byId.get(record_id);
    if (reason !== 'duplicate_content' || !quoted.has(record.digest)) continue;
    const { path, line_start, line_end } = record.provenance;
    const cid = `C${++next}`;
    citations.push({ cid, record_id, digest: record.digest, trust: CLASS_TRUST[record.class], path, commit, injection_suspect: false,
      line_start, line_end, truncated: false, citation: `[${cid}] ${path}:L${line_start}-L${line_end}@${commit}`, repository });
  }
  if (!citations.length) return abstain('no_citable_evidence');

  // Say when matching evidence was left out, so a partial answer is not read as a full one.
  const cited = new Set(citations.map((citation) => citation.record_id));
  const reasons = new Map(context.excluded.map(({ record_id, reason }) => [record_id, reason]));
  const left = records.filter((record) => !cited.has(record.record_id));
  const over_budget = left.filter(({ record_id }) => ['over_budget', undefined].includes(reasons.get(record_id))).length;

  return {
    version: COMPREHENSION_VERSION, status: 'answered', repository, commit, kind, subject,
    findings: citations.map((citation) => ({ ...matching.get(citation.record_id), citation_id: citation.cid })),
    citations,
    omitted: { over_budget, withheld: left.length - over_budget },
  };
}
