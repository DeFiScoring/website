// worker/lib/pro/commentary.js: attach a verified AI run to a frozen report (#871, #864).
// ----------------------------------------------------------------------------
// The figures a run reads come from the report revision itself, so its text can
// only repeat numbers the reader sees. The note is a separate, removable
// section; it never changes a figure or the revision digest. Every mismatch is
// refused with a reason, and nothing is repaired here.
//
// Not wired to the live router: `acceptedReportCommentary` stays unset until
// the commentary release gate is approved.
// ----------------------------------------------------------------------------

import { hashOf, opaqueRef } from '../pi-hash.js';
import { verifyPlan } from '../agent-plan.js';
import { cmp, sub } from '../decimal.js';
import { verifyRevision } from '../../../assets/js/pro/revision.js';

export const COMMENTARY_METHOD = 'claim-verify/1';
const refuse = (code, extra = {}) => ({ ok: false, code, ...extra });

/** One health factor per account. An account with several loan markets, or an incomplete one, has none to quote. */
function accountLoans(revision) {
  const byAccount = new Map();
  for (const s of revision.lending?.baseline ?? []) byAccount.set(s.account_id, [...(byAccount.get(s.account_id) ?? []), s]);
  const loans = {};
  for (const [account, scopes] of byAccount) {
    const [s] = scopes;
    if (scopes.length === 1 && s.status === 'computed' && s.coverage?.complete && s.health_factor != null) loans[account] = { hf: s.health_factor };
  }
  return loans;
}

/**
 * What a run may read and is checked against: opaque account ids, no wallet
 * address, alias, note or excluded position's value.
 */
export function reportFacts(revision, { book_id }) {
  const { holdings, debt } = revision.consolidated_exposure ?? {};
  return {
    book_id, cutoff: Date.parse(revision.cutoff),
    loans: accountLoans(revision),
    exposure: { net: holdings != null && debt != null ? sub(holdings, debt) : null },
    pnl: {}, prices: {}, governance: {}, sources: {},
    coverage_statement: `Coverage: ${revision.coverage.label}.`,
    abstentions: [],
  };
}

/** Evidence behind one supported figure, or null when the report does not hold that figure. */
function evidenceFor(claim, revision, facts) {
  const assessed = revision.positions.filter((p) => p.status === 'assessed');
  if (claim.kind === 'health_factor') {
    const account = Array.isArray(claim.subject) ? claim.subject[0] : claim.subject;
    const hf = Object.hasOwn(facts.loans, account) ? facts.loans[account].hf : null;
    if (hf === null || cmp(claim.value, hf) !== 0) return null;
    return assessed.filter((p) => p.account_id === account && (p.kind === 'collateral' || p.kind === 'debt')).flatMap((p) => p.evidence_ids);
  }
  if (claim.kind === 'net_exposure') {
    if (facts.exposure.net === null || cmp(claim.value, facts.exposure.net) !== 0) return null;
    return assessed.flatMap((p) => p.evidence_ids);
  }
  return null;
}

/**
 * run: the settled result of runPlan(). plan: the plan it ran.
 * Returns { ok, commentary } in the shape the report composer checks again.
 */
export function commentaryFromRun({ run, plan, revision }) {
  const checked = revision ? verifyRevision(revision) : null;
  if (!checked?.ok || revision.state === 'withheld') return refuse('report_not_current');
  if (!verifyPlan(plan)) return refuse('plan_modified');
  const src = revision.sources;
  if (!src || src.view_hash !== plan.view_hash || src.membership_version !== plan.membership_version || Date.parse(revision.cutoff) !== plan.cutoff) {
    return refuse('different_evidence');
  }
  if (run?.plan_hash !== plan.plan_hash) return refuse('run_of_another_plan');
  // A run that was stopped, fell back, or was released without an accepted output has nothing to attach.
  if (run.status !== 'complete' || !run.charge || run.charge.reason) return refuse('run_not_accepted');
  const editor = run.records.find((r) => r.task === 'editor');
  if (!run.narrative || !editor || editor.result_digest !== hashOf(run.narrative)) return refuse('no_accepted_text');
  if (run.verification.critical.length || run.verification.disagreements.length) return refuse('claims_not_settled');
  const facts = reportFacts(revision, { book_id: plan.book_id });
  const evidence = new Set();
  for (const claim of run.verification.supported) {
    const ids = evidenceFor(claim, revision, facts);
    if (!ids?.length) return refuse('claim_not_in_report', { claim_id: claim.claim_id });
    for (const id of ids) evidence.add(id);
  }
  if (!evidence.size) return refuse('no_supported_claim');
  const basis = { job: run.job_id, revision: revision.digest, text: editor.result_digest };
  return { ok: true, commentary: {
    id: opaqueRef('note', basis), text: run.narrative, method: `${COMMENTARY_METHOD} · ${editor.model}`,
    evidence_ids: [...evidence].sort(), accepted_receipt: opaqueRef('acceptance', basis),
    revision_digest: revision.digest, authorized: true,
  } };
}

/**
 * The provider the report route asks. `find` reads the member's own stored
 * note; `stillAuthorized` rechecks consent and plan now. An error or anything
 * but a clear yes means no note, and the report opens without it.
 */
export function commentaryProvider({ find, stillAuthorized }) {
  return async ({ user_id, revision_digest, now }) => {
    const note = await find({ user_id, revision_digest });
    if (!note || note.revision_digest !== revision_digest) return null;
    return (await stillAuthorized({ user_id, note, now })) === true ? { ...note, authorized: true } : null;
  };
}
