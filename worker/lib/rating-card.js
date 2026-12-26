// worker/lib/rating-card.js — correction-aware embeddable rating card (#799).
// ----------------------------------------------------------------------------
// Renders a /v2 rating response (worker/lib/ratings-v2.js) as a small card.
// The card applies the same policy as the API and then a stricter one: a
// value is shown only while it is approved, displayable, unexpired and not
// withdrawn, corrected or superseded. Otherwise the card says why it is
// withheld and contains no number at all, including in attributes or the
// screen-reader text. The old value is never shown as current.
// A loaded card also expires on the API's own clock, counted from the last
// check of the source and not from the read: when that is older than
// MAX_AUTHORITY_AGE_MS the API would answer `stale`, so the card must not go
// on showing the value.
// ----------------------------------------------------------------------------

import { checkCounts } from './ratings-v2.js';

export const DEFAULT_MAX_AGE_MS = 24 * 3600_000;
export const WITHHELD_REASONS = Object.freeze({
  no_response: 'No rating could be loaded.',
  unavailable: 'The rating is unavailable for this subject.',
  source_stalled: 'The source could not be confirmed in the last 15 minutes; reload to check again.',
  no_display_right: 'This page is not licensed to display the rating.',
  withdrawn: 'The rating was withdrawn.',
  corrected: 'A correction was published; reload to see the corrected rating.',
  superseded: 'A newer rating replaced this one; reload to see it.',
  pending_update: 'An update to this rating is still arriving; reload to see it.',
  expired: 'The rating is older than this page may show.',
});

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DIRECTION = { higher_is_safer: 'higher is safer', higher_is_riskier: 'higher is riskier' };

export function cardState(body, { now, max_age_ms = DEFAULT_MAX_AGE_MS, events = null, rights = { display: false } }) {
  if (body?.error?.code === 'stale') return { state: 'withheld', reason: 'source_stalled' };
  if (!body?.rating || !body.revision || !body.timing) return { state: 'withheld', reason: 'no_response' };   // an error body is not a rating
  if (!rights || rights.display !== true) return { state: 'withheld', reason: 'no_display_right' };
  if (events?.withdrawn) return { state: 'withheld', reason: 'withdrawn' };
  if (events && events.revision && events.revision !== body.revision.id) return { state: 'withheld', reason: 'corrected' };
  if (events?.pending) return { state: 'withheld', reason: 'pending_update' };
  if (events?.status != null && events.status !== 'approved') return { state: 'withheld', reason: 'unavailable' };
  if (body.revision.superseded_by) return { state: 'withheld', reason: 'superseded' };
  if (body.revision.superseded_at) return { state: 'withheld', reason: 'withdrawn' };   // ended with no successor
  if (body.status !== 'approved' || body.rating.value === null) return { state: 'withheld', reason: 'unavailable' };
  const published = Date.parse(body.timing.published_at);
  if (!Number.isFinite(published) || now - published > max_age_ms) return { state: 'withheld', reason: 'expired' };
  if (![body.timing.as_of, body.timing.checked_at].every((t) => checkCounts(Date.parse(t), now))) return { state: 'withheld', reason: 'source_stalled' };
  return { state: 'live', reason: null };
}

export function renderCard(body, opts) {
  const { theme = 'light', label = 'Rated subject', correctionsUrl = '/methodology/corrections/' } = opts;
  const st = cardState(body, opts);
  const asOf = body?.timing?.as_of ?? null;
  const asOfText = asOf ? asOf.replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC') : 'unknown';
  let inner, sr;
  if (st.state === 'live') {
    const r = body.rating;
    const cov = body.assessed_denominator;
    const covText = cov ? `${cov.assessed} of ${cov.total} ${cov.unit} assessed` : 'coverage not stated';
    sr = `${label}: rating ${r.value} on a ${r.scale} scale, ${DIRECTION[r.direction] || r.direction}. As of ${asOfText}. ${covText}. Method ${body.method.id} ${body.method.version}.`;
    inner = `<p class="dfs-value"><span class="dfs-num">${esc(r.value)}</span> <span class="dfs-scale">on ${esc(r.scale)}, ${esc(DIRECTION[r.direction] || r.direction)}</span></p>
<dl class="dfs-meta"><dt>As of</dt><dd>${esc(asOfText)}</dd><dt>Coverage</dt><dd>${esc(covText)}</dd>
<dt>Method</dt><dd>${esc(body.method.id)} ${esc(body.method.version)}</dd><dt>Evidence</dt><dd>${esc(body.evidence?.id ?? 'none')}</dd></dl>`;
  } else {
    sr = `${label}: rating withheld. ${WITHHELD_REASONS[st.reason]}${asOf ? ` Last checked ${asOfText}.` : ''}`;
    inner = `<p class="dfs-withheld"><strong>Rating withheld.</strong> ${esc(WITHHELD_REASONS[st.reason])}</p>
<dl class="dfs-meta"><dt>Last checked</dt><dd>${esc(asOfText)}</dd></dl>`;
  }
  const html = `<section class="dfs-card dfs-${theme === 'dark' ? 'dark' : 'light'}" data-state="${st.state}" aria-label="${esc(label)} rating">
<style>.dfs-card{box-sizing:border-box;max-width:100%;min-width:0;padding:12px;border:1px solid;border-radius:8px;font:14px/1.4 system-ui,sans-serif;overflow-wrap:anywhere}
.dfs-light{background:#fff;color:#1a1a1a;border-color:#767676}.dfs-dark{background:#121212;color:#f2f2f2;border-color:#9a9a9a}
.dfs-card h2{font-size:15px;margin:0 0 6px}.dfs-num{font-size:24px;font-weight:700}.dfs-meta{display:grid;grid-template-columns:auto 1fr;gap:2px 8px;margin:6px 0}
.dfs-meta dt{font-weight:600}.dfs-meta dd{margin:0;min-width:0}.dfs-card a{color:inherit}.dfs-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}</style>
<h2>${esc(label)}</h2>
<div class="dfs-visual" aria-hidden="true">
${inner}
</div>
<p class="dfs-note">Display only. Onward distribution needs permission from DeFi Scoring. <a href="${esc(correctionsUrl)}">Corrections</a></p>
<p class="dfs-sr" role="status">${esc(sr)}</p>
</section>`;
  return { ...st, html, sr_text: sr };
}
