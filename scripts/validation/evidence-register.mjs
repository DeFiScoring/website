/* Evidence register for research decisions and production claims (Assurance X1, #821).
 *
 * The register is version-controlled JSON
 * (validation/evidence-register/register.json), generated from a sanitized
 * study map (study id → issue numbers, no study content). Restricted
 * material is referenced only by opaque ids.
 *
 * Rules:
 *   - A row never becomes passed from an issue closure or a document date.
 *     Status changes only with an evidence record.
 *   - A measured claim needs a fixture or cohort, version, population,
 *     uncertainty, reviewer and result.
 *   - The statuses are planned, simulated, reproduced, independently_checked,
 *     blocked, withdrawn and externally_permitted.
 *   - A conflicted reviewer cannot independently check a row. A new source
 *     revision reopens the row. A superseded row points to its replacement.
 *
 *   node scripts/validation/evidence-register.mjs            write register.json
 *   node scripts/validation/evidence-register.mjs --gaps     print the gap list
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './walk-forward.mjs';

export const REGISTER_VERSION = '0.1.0';
export const STATUSES = Object.freeze(['planned', 'simulated', 'reproduced', 'independently_checked', 'blocked', 'withdrawn', 'externally_permitted']);
export const FIELDS = Object.freeze(['study_id', 'question_ref', 'implementation', 'mapping', 'class', 'evidence_status', 'data_cutoff', 'owner_role',
  'permitted_claim', 'required_review', 'due_date', 'exclusion', 'unresolved_decision', 'superseded_by', 'release_gate', 'evidence', 'source_revision']);
const MEASURED_REQUIRED = ['fixture_or_cohort', 'version', 'population', 'uncertainty', 'reviewer', 'result'];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const ids = () => [
  ...Array.from({ length: 28 }, (_, i) => `R${String(i + 1).padStart(2, '0')}`),
  ...Array.from({ length: 18 }, (_, i) => `A${String(i).padStart(2, '0')}`),
  ...Array.from({ length: 92 }, (_, i) => `DS-${String(i + 1).padStart(2, '0')}`),
];
const classOf = (id) => (id.startsWith('R') ? 'risk_research' : id.startsWith('A') ? 'assurance' : 'data_science');
const ownerOf = (id) => ({ risk_research: 'risk research owner', assurance: 'assurance owner', data_science: 'data science owner' })[classOf(id)];
const PRO = new Set([783, 784, 827, 829, 830, 831]);

/** Evidence recorded by this branch: synthetic fixture runs only. */
export const SIMULATED = Object.freeze({
  'DS-37': 'test/risk-scan-scope.mjs', 'DS-38': 'test/risk-wallet-completeness.mjs', 'DS-39': 'test/risk-wallet-completeness.mjs', 'DS-40': 'test/risk-wallet-completeness.mjs',
  'DS-90': 'test/risk-performance-ledger.mjs', 'DS-91': 'test/risk-performance-ledger.mjs', 'DS-92': 'test/risk-performance-ledger.mjs',
});

/** Seed rows from the sanitized map. Issue state is deliberately not an input. */
export function seed(studyMap, { simulated = SIMULATED } = {}) {
  return ids().map((id) => {
    const tickets = studyMap[id] ?? [];
    const mapping = tickets.length === 0 ? 'deferred_no_mapping' : tickets.length === 1 ? 'implementation' : 'documented_overlap';
    const sim = simulated[id];
    return {
      study_id: id, question_ref: `opaque:${id}`, implementation: tickets, mapping, class: classOf(id),
      evidence_status: sim ? 'simulated' : 'planned', data_cutoff: null, owner_role: ownerOf(id),
      permitted_claim: sim ? 'fixture behaviour only; no measured claim' : 'none', required_review: 'qualified reviewer (owner to name)',
      due_date: null, exclusion: null,
      unresolved_decision: mapping === 'deferred_no_mapping' ? 'Owner to supply a sanitized mapping or a reasoned deferral for this study id.' : null,
      superseded_by: null, release_gate: tickets.some((n) => PRO.has(n)) ? 'pro_pilot' : 'research_only',
      evidence: sim ? { kind: 'synthetic_fixture', fixture_or_cohort: sim, version: 'branch claude/gallant-clarke-365o9k-risk', result: 'see validation record' } : null,
      source_revision: null,
    };
  });
}

const MEASURED_STATUSES = ['reproduced', 'independently_checked', 'externally_permitted'];
const NO_CLAIM = new Set(['none', 'fixture behaviour only; no measured claim']);
/**
 * Whether a row's claim is a measured claim (S18-F06). The word "measured" is
 * not required: a claim that states a number or a percentage is quantitative
 * whatever else it says, and any claim on a measured status is a measured claim.
 */
export function isMeasuredClaim(r) {
  if (r.claim_kind === 'measured') return true;
  const c = String(r.permitted_claim ?? '').trim();
  if (!c || NO_CLAIM.has(c)) return false;
  if (/[0-9%]/.test(c)) return true;
  if (/measured/i.test(c) && !/\bno measured\b/i.test(c)) return true;
  return MEASURED_STATUSES.includes(r.evidence_status);
}
const norm = (s) => String(s ?? '').trim().toLowerCase();

/** Validate one row. Measured claims need the full evidence set. */
export function validateRow(r) {
  const errs = [];
  for (const f of FIELDS) if (!(f in r)) errs.push(`missing_${f}`);
  if (!STATUSES.includes(r.evidence_status)) errs.push('unknown_status');
  if (r.mapping === 'deferred_no_mapping' && !r.unresolved_decision) errs.push('deferral_without_reason');
  if (isMeasuredClaim(r)) {
    const missing = MEASURED_REQUIRED.filter((k) => r.evidence?.[k] == null);
    if (missing.length) errs.push(`measured_claim_missing:${missing.join(',')}`);
  }
  if (['reproduced', 'independently_checked', 'externally_permitted'].includes(r.evidence_status) && !r.evidence?.reviewer) errs.push('status_requires_reviewer');
  if (r.evidence_status === 'independently_checked' && r.evidence?.conflicted) errs.push('conflicted_reviewer');
  if (r.evidence_status === 'externally_permitted' && !r.evidence?.permission_ref) errs.push('permission_ref_required');
  return errs;
}

/**
 * Apply an evidence event. Closing an issue or dating a document is not an
 * evidence event and is refused.
 */
export function applyEvent(row, ev) {
  if (ev.kind === 'issue_closed' || ev.kind === 'document_dated') return { ok: false, error: 'not_evidence', row };
  // A superseded row permits no claim; the claim it carried is kept for the record (S18-F08).
  if (ev.kind === 'supersede') {
    const { claim_kind, ...rest } = row;
    return { ok: true, row: { ...rest, evidence_status: 'withdrawn', superseded_by: ev.by, permitted_claim: 'none', withdrawn_claim: row.permitted_claim } };
  }
  if (ev.kind === 'source_revision') {
    if (row.source_revision === ev.revision) return { ok: true, row };
    // Reopening removes the measured status and the claim; both are kept in `reopened` (S18-F08).
    const { claim_kind, ...rest } = row;
    return { ok: true, row: { ...rest, source_revision: ev.revision, evidence_status: row.evidence_status === 'withdrawn' ? 'withdrawn' : 'planned',
      permitted_claim: 'none', reopened: { from: row.evidence_status, revision: ev.revision, claim: row.permitted_claim } } };
  }
  if (ev.kind === 'evidence') {
    // A superseded row stays superseded: new evidence belongs on its replacement (S18-F08).
    if (row.superseded_by) return { ok: false, error: 'row_superseded', superseded_by: row.superseded_by, row };
    // Independence cannot be established without knowing who the authors are (S18-F07).
    if (ev.status === 'independently_checked' && !(Array.isArray(ev.authors) && ev.authors.some((a) => norm(a)))) {
      return { ok: false, error: 'invalid_evidence', errors: ['authors_required_for_independent_check'], row };
    }
    const next = { ...row, evidence_status: ev.status, evidence: { ...row.evidence, ...ev.evidence }, permitted_claim: ev.permitted_claim ?? row.permitted_claim, claim_kind: ev.claim_kind };
    // Names are compared trimmed and without case, so "Session-X " is the author session-x (S18-F07).
    if (ev.evidence?.reviewer && (ev.authors ?? []).some((a) => norm(a) === norm(ev.evidence.reviewer))) next.evidence.conflicted = true;
    const errs = validateRow(next);
    return errs.length ? { ok: false, error: 'invalid_evidence', errors: errs, row } : { ok: true, row: next };
  }
  return { ok: false, error: 'unknown_event', row };
}

/** Gap list grouped by evidence owner and release gate. */
export function gaps(rows) {
  const out = {};
  for (const r of rows) {
    if (['independently_checked', 'externally_permitted', 'withdrawn'].includes(r.evidence_status)) continue;
    const k = `${r.owner_role} | ${r.release_gate}`;
    (out[k] ??= []).push({ study_id: r.study_id, status: r.evidence_status, mapping: r.mapping, next: r.mapping === 'deferred_no_mapping' ? 'supply mapping or deferral' : r.evidence_status === 'planned' ? 'run fixture or cohort study' : 'reproduce and review' });
  }
  return out;
}

export function buildRegister(studyMap) {
  const rows = seed(studyMap);
  const bad = rows.map((r) => [r.study_id, validateRow(r)]).filter(([, e]) => e.length);
  if (bad.length) throw new Error('invalid seed rows: ' + JSON.stringify(bad.slice(0, 3)));
  return { version: REGISTER_VERSION, generated_from: 'validation/evidence-register/study-map.json', rows, rows_hash: sha256(rows) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const map = JSON.parse(fs.readFileSync(path.join(root, 'validation/evidence-register/study-map.json'), 'utf8')).map;
  const reg = buildRegister(map);
  if (process.argv.includes('--gaps')) console.log(JSON.stringify(gaps(reg.rows), null, 1));
  else { fs.writeFileSync(path.join(root, 'validation/evidence-register/register.json'), JSON.stringify(reg, null, 1) + '\n'); console.log(`wrote ${reg.rows.length} rows`); }
}
