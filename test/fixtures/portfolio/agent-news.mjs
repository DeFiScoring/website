import { SOURCES } from '../../../assets/js/pro/news-samples.js';

export function reviewedNews(view, claims) {
  return {
    book_id: view.book_id,
    view_hash: view.view_hash,
    audience: 'owner',
    territory: 'GB',
    sources: ['src-1', 'src-3'].map((source_id) => ({ ...SOURCES[0], source_id })),
    claims: claims.map((claim) => ({ first_observed_at: '2026-12-02T00:00:00Z', ...claim })),
  };
}
