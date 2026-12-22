import { decideUse, itemTimes } from '../../assets/js/pro/news-sources.js';
import { hashOf } from './pi-hash.js';

const CLAIM_FIELDS = ['id', 'source', 'as_of', 'kind', 'value', 'subject', 'topic', 'unit', 'method', 'denominator', 'text'];

function instant(value) {
  if (typeof value === 'number' && Number.isFinite(new Date(value).getTime())) {
    return new Date(value).toISOString();
  }
  const at = itemTimes({ first_observed_at: value }).first_observed_at;
  const time = Date.parse(at);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

// Context comes from the worker's reviewed register and sealed book evidence.
// Request JSON must never supply this context or its audience and territory.
export function admitNews(view, context, now = view.cutoff) {
  const decisions = [];
  const claims = [];
  const provenance = [];
  const cutoff = instant(view.cutoff);
  const useAt = instant(now);
  if (!context || context.book_id !== view.book_id || context.view_hash !== view.view_hash ||
      !cutoff || !useAt || useAt < cutoff) return { decisions, claims, digest: null };

  const sources = new Map();
  for (const source of context.sources ?? []) {
    if (source?.source_id) sources.set(source.source_id, sources.has(source.source_id) ? null : source);
  }
  const bySource = new Map();
  for (const claim of context.claims ?? []) {
    if (typeof claim?.source !== 'string') continue;
    if (!bySource.has(claim.source)) bySource.set(claim.source, []);
    bySource.get(claim.source).push(claim);
  }
  for (const id of [...bySource.keys()].sort()) {
    const source = sources.get(id);
    const decide = (at) => decideUse(source, {
      use: 'model_ingestion', audience: context.audience, territory: context.territory, at,
    });
    let decision = source ? decide(cutoff) : { allowed: false, reason: 'source_unknown_or_ambiguous' };
    if (decision.allowed) {
      const revision = instant(source.revision_at);
      const review = instant(source.reviewed.at);
      decision = !revision || !review || revision > cutoff || review > cutoff
        ? { allowed: false, reason: 'source_not_known_at_cutoff' } : decide(useAt);
    }
    const known = bySource.get(id).filter((claim) => {
      const observed = instant(claim.first_observed_at);
      return typeof claim.id === 'string' && observed && observed <= cutoff;
    });
    if (decision.allowed && !known.length) decision = { allowed: false, reason: 'no_claim_known_at_cutoff' };
    decisions.push({ source_id: id, allowed: decision.allowed, reason: decision.reason ?? 'permitted' });
    if (!decision.allowed) continue;
    for (const claim of known) {
      const payload = {};
      for (const key of CLAIM_FIELDS) {
        const value = claim[key];
        if (key === 'as_of') {
          const at = instant(value);
          if (at) payload.as_of = Date.parse(at);
        } else if (typeof value === 'string') payload[key] = key === 'text' ? value.slice(0, 600) : value;
        else if (typeof value === 'number' && Number.isFinite(value)) payload[key] = value;
      }
      claims.push(payload);
      provenance.push([source.evidence_ref, source.revision_at, claim.first_observed_at]);
    }
  }
  return { decisions, claims, digest: claims.length ? hashOf({ claims, provenance, audience: context.audience, territory: context.territory }) : null };
}
