// Shared observation jobs kept apart from tenant alerts and paid runs (#848, parent #843).
//
// Several books may watch one address. Public reads are grouped into one job
// per (source, network, address, filter); the job holds no tenant, book,
// permission or payer, so a shared fetch can never carry one subscriber's
// rights to another. Outcomes are projected per book at projection time,
// from that book's own current membership, alert rules and AI authorization:
//
//   - an alert fires only under the book's own permitted rule;
//   - a book unlinked during a refresh loses its pending alert and AI run,
//     while the other books are untouched and the observation is kept as
//     historical evidence;
//   - a zero AI balance or a blocked assistant never suppresses a
//     deterministic alert or a monitoring interruption;
//   - community activity alone never creates a paid run;
//   - an AI run is charged to the book's own payer, never to the first
//     subscriber.
// Pure: no storage, no network.

import { hashOf } from './pi-hash.js';

const jobKey = (s) => [s.source, s.chain, String(s.address).toLowerCase(), s.filter ?? '*'].join('|');

/** Group subscriptions into shared jobs. Jobs carry only public read parameters and a count. */
export function groupJobs(subscriptions) {
  const jobs = new Map();
  for (const s of subscriptions) {
    const key = jobKey(s);
    if (!jobs.has(key)) {
      const [source, chain, address, filter] = key.split('|');
      jobs.set(key, { job_id: 'obs_' + hashOf({ key }).slice(7, 23), source, chain, address, filter, subscribers: 0 });
    }
    jobs.get(key).subscribers++;
  }
  return [...jobs.values()].sort((a, b) => (a.job_id < b.job_id ? -1 : 1));
}

/**
 * Project one observation of a job into per-book outcomes.
 * books: current state, read now: [{ book_id, tenant_id, members: Set(address), monitored: bool,
 *   rules: [{ rule_id, permitted, kind: 'deterministic', fires(obs) }], ai: { authorized, payer_id, balance_nano } }]
 * observation: { job_id, kind: 'chain_read'|'community'|'interruption', value, at }
 */
export function project(job, observation, books) {
  if (observation.job_id !== job.job_id) return { ok: false, code: 'job_mismatch' };
  const evidence = { job_id: job.job_id, at: observation.at, kept: true };
  const out = [];
  for (const b of books) {
    const subscribed = b.members.has(job.address) && b.monitored !== false;
    if (!subscribed) { out.push({ book_id: b.book_id, alerts: [], ai_run: null, dropped: 'not_subscribed_at_projection' }); continue; }
    const alerts = [];
    if (observation.kind === 'interruption') alerts.push({ kind: 'monitoring_interruption', book_id: b.book_id });
    else for (const r of b.rules) if (r.permitted === true && r.fires(observation)) alerts.push({ kind: 'deterministic', rule_id: r.rule_id, book_id: b.book_id });
    let ai_run = null, ai_skipped = null;
    if (observation.kind === 'community') ai_skipped = 'community_activity_cannot_start_paid_run';
    else if (alerts.length && b.ai?.authorized === true) {
      if (BigInt(b.ai.balance_nano ?? 0) > 0n) ai_run = { payer_id: b.ai.payer_id, book_id: b.book_id, needs: 'own reservation (#858)' };
      else ai_skipped = 'ai_balance_zero';
    }
    out.push({ book_id: b.book_id, alerts, ai_run, ai_skipped });
  }
  return { ok: true, evidence, outcomes: out };
}
