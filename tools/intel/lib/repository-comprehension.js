import { assembleContext, TRUST_LABELS } from './context.js';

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

const abstain = (reason) => ({ version: COMPREHENSION_VERSION, status: 'abstained', reason, findings: [], citations: [] });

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
  if (!citations.length) return abstain('no_citable_evidence');

  return {
    version: COMPREHENSION_VERSION, status: 'answered', repository, commit, kind, subject,
    findings: citations.map((citation) => ({ ...matching.get(citation.record_id), citation_id: citation.cid })),
    citations,
  };
}
