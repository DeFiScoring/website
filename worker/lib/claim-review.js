import { VERIFIER_VERSION } from './claim-verify.js';
import { hashOf } from './pi-hash.js';
import { authorizeBook } from './pro/books.js';
import { instant } from './pro/instant.js';

const notFound = () => ({ ok: false, status: 404, reason: 'not_found' });
const unavailable = () => ({ ok: false, status: 503, reason: 'review_unavailable' });

export function claimReviewPacket(runId, plan, verification, output) {
  const body = {
    schema: 'claim-review/1', verifier: VERIFIER_VERSION, run_id: runId,
    scope: { book_id: plan.book_id, view_hash: plan.view_hash, cutoff: plan.cutoff, plan_hash: plan.plan_hash, ledger_digest: verification.ledger_digest ?? null },
    disposition: output.status, failure: output.reason ?? output.fallback?.disposition.reason ?? null, accepted_text_digest: output.narrative_digest ?? null,
    decisions: verification.results.map(({ task, claim_id, kind, subject, value, class: classification, rule, critical, sources, proof, field, observed_at, origins, expected_direction, expected_horizon }) =>
      ({ task, claim_id, kind, subject, value, class: classification, rule, critical, sources, proof, field, observed_at, origins, expected_direction, expected_horizon })),
    coverage: verification.inserted,
  };
  return { ...body, digest: hashOf(body) };
}

/** Called by authenticated server code. The book mandate is checked before the packet is read. */
export async function readClaimReview(db, store, { user_id, book_id, run_id, now } = {}) {
  if (!user_id) return { ok: false, status: 401, reason: 'not_authenticated' };
  if (typeof book_id !== 'string' || !book_id || typeof run_id !== 'string' || !/^run_[a-f0-9]{20}$/.test(run_id)) return notFound();
  if (!db || !store) return unavailable();
  try {
    const access = await authorizeBook(db, { user_id, book_id, action: 'review', now: instant(now) });
    if (!access.ok) return access;
    const packet = await store.loadReview(book_id, run_id);
    if (!packet || packet.schema !== 'claim-review/1' || packet.run_id !== run_id || packet.scope?.book_id !== book_id) return notFound();
    const { digest, ...body } = packet;
    if (hashOf(body) !== digest) return unavailable();
    return { ok: true, packet };
  } catch {
    return unavailable();
  }
}
