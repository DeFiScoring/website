# Access classes (#223), proposed

Status: **proposed, pending product approval.** The source of truth is
[`assets/fixtures/access/access-map.json`](../assets/fixtures/access/access-map.json);
`test/access-classes.mjs` fails when this table and the JSON disagree, when a
research page or a `/api/v1` route used by the research scripts has no class,
or when a published-data row is not public.

## Classes
- **public**: signed-out, no cookie and no key. Rate limit only (per IP, #80).
- **signed_in**: any account, including Free. Personal data only.
- **paid**: from the named tier. The minimum tier is the lowest tier whose
  limit for the row's quota key is above zero in `worker/lib/tiers.js`.

Rules:
1. Every published rating, capitalization figure, evidence item, model card and
   changelog entry is **public**. Only personal features, history depth and
   request budgets vary by class or tier.
2. An API key changes the budget a request is charged to
   (`bulk_api.requests.day`), never what a published snapshot shows.
3. Licence limits from the register (#195) apply to every class alike unless
   the licence itself differentiates.
4. A lapsed subscription pauses paid features and keeps the data. It never
   deletes data and never widens access.
5. If billing cannot be checked, paid features fail closed; public reads are
   unaffected.
6. A feature without a class or key refuses rather than allows.

## Map

| ID | Route or feature | Issue | Class | Quota key | Refusals |
|---|---|---|---|---|---|
| `page.research-index` | /research/ | #217 | public | — | `rate_limited` |
| `page.research-asset` | /research/asset/ | #218 | public | — | `rate_limited` |
| `page.research-compare` | /research/compare/ | #219 | public | — | `rate_limited` |
| `page.research-rating` | /research/rating/ | #220 | public | — | `rate_limited` |
| `page.research-changelog` | /research/changelog/ | #220 | public | — | `rate_limited` |
| `page.asset-watchlists` | /research/watchlists/ | #226 | signed_in | `asset_watchlist.size` (proposed) | `sign_in_required`, `quota_exhausted`, `subscription_lapsed` |
| `page.threshold-rule` | /research/alerts/rule/ | #227 | paid (from pro) | `alerts.rules` | `sign_in_required`, `tier_required`, `quota_exhausted`, `subscription_lapsed`, `billing_unavailable` |
| `page.saved-views` | /research/views/ | #233 | signed_in | `saved_views.count` (proposed) | `sign_in_required`, `quota_exhausted`, `subscription_lapsed` |
| `page.portfolio-analysis` | /research/portfolio/ | #224 | signed_in | `portfolio.imports` (proposed) | `sign_in_required`, `tier_required`, `subscription_lapsed` |
| `page.portfolio-import` | /research/portfolio/import/ | #224 | signed_in | `portfolio.imports` (proposed) | `sign_in_required`, `quota_exhausted`, `subscription_lapsed` |
| `page.reviewer-incident` | /research/review/incident/ | #225 | signed_in | none (reviewer role and scope, provisional) | `sign_in_required`, `subscription_lapsed`; out of scope reads as not found |
| `page.report-record` | /research/review/report/ | #225 | signed_in | none (owner or reviewer scope, provisional) | `sign_in_required`, `subscription_lapsed`; not yours reads as not found |
| `page.report-verify` | /research/review/verify/ | #225 | public | none | `rate_limited` |
| `page.methodology` | /methodology/ | #220 | public | — | — |
| `feature.evidence-export` | /research/asset/#export | #222 | public | — | `rate_limited` |
| `api.assets` | GET /api/v1/assets | #157 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.asset` | GET /api/v1/assets/{id} | #157 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.entity` | GET /api/v1/entities/{id} | #157 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.excluded` | GET /api/v1/excluded | #157 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.registry-changes` | GET /api/v1/registry/changes | #157 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.resolve` | GET /api/v1/resolve | #157 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.rankings` | GET /api/v1/rankings/{cohort} | #217 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.asset-timeline` | GET /api/v1/assets/{id}/timeline | #218 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.compare` | GET /api/v1/compare | #219 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.peers` | GET /api/v1/assets/{id}/peers | #219 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.rating` | GET /api/v1/ratings/{snapshot_id} | #220 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.methodology-changes` | GET /api/v1/methodology/changes | #220 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.asset-evidence` | GET /api/v1/assets/{id}/evidence | #222 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `api.licences` | GET /api/v1/licences | #222 | public | `bulk_api.requests.day` | `rate_limited`, `quota_exhausted` |
| `feature.asset-watchlist` | /research/watchlists/ (route per #216) | #226 | signed_in | `asset_watchlist.size` (proposed) | `sign_in_required`, `quota_exhausted`, `subscription_lapsed` |
| `feature.threshold-alerts` | alert rules on assets, watchlists, portfolios | #227 | paid (from pro) | `alerts.rules` | `sign_in_required`, `tier_required`, `quota_exhausted`, `subscription_lapsed`, `billing_unavailable` |
| `feature.portfolio-import` | read-only portfolio import | #229 | signed_in | `portfolio.imports` (proposed) | `sign_in_required`, `quota_exhausted`, `subscription_lapsed` |
| `feature.stress-lab` | stress lab scenarios | #231 | paid (from pro) | `simulator.runs.day` | `sign_in_required`, `tier_required`, `quota_exhausted`, `subscription_lapsed`, `billing_unavailable` |
| `feature.saved-views` | saved views (live or pinned) | #233 | signed_in | `saved_views.count` (proposed) | `sign_in_required`, `quota_exhausted`, `subscription_lapsed` |
| `feature.report-history` | export history and reproducible report | #234 | paid (from plus) | `reports.stored` (proposed) | `sign_in_required`, `tier_required`, `quota_exhausted`, `subscription_lapsed`, `billing_unavailable` |

## Refusals
Each refusal returns a typed `error` and renders distinctly through
`assets/js/access-state.js` (DefiAccess). Synthetic envelopes:
[`assets/fixtures/access/refusals.json`](../assets/fixtures/access/refusals.json).

| Reason | HTTP | Carries | Shown as |
|---|---|---|---|
| `sign_in_required` | 401 | `sign_in_url` | "Sign in to use this", says a free account is enough and public content stays open |
| `tier_required` | 402 | `current_tier`, `required_tier`, `pricing_url` | "<Tier> plan feature", names both plans |
| `quota_exhausted` | 429 | `quota_key`, `used`, `limit`, `reset_at` (null for size limits) | "Limit reached", with used/limit and the reset time if there is one |
| `rate_limited` | 429 | `Retry-After`, `retry_after_seconds` | "Too many requests", with seconds to wait |
| `subscription_lapsed` | 402 | `subscription_status`, `data_retained` | "Subscription paused", data kept |
| `billing_unavailable` | 503 | — | "Plan check unavailable", paid paused, public unaffected |
| `not_permitted` | 403 | — | "Not permitted": signed in, but this account may not use the feature; says retrying will not help, public unaffected. The worker's `forbidden` and `role_required` read as this reason |

The existing `worker/lib/tiers.js` `requireTier()` returns 402
`upgrade_required`; DefiAccess reads it as `tier_required` until the worker
owner renames it.

## For the worker/API owner (not changed here)
- Proposed new quota keys, with no values: `asset_watchlist.size` (#226, separate from the wallet
  `watchlist.size`), `portfolio.imports` (#229),
  `saved_views.count` (#233), `reports.stored` (#234). Values follow baseline
  measurement and licence review.
- `getSubscription()` returns `free/active` when `HEALTH_DB` is missing. That
  is safe for paid features only because free has no paid entitlements. A
  failed lookup is not distinguished from "no subscription", so
  `billing_unavailable` cannot be raised today.
- Refusal counts by reason are not yet exposed to operations.

## Pricing page against the tier table
`test/access-classes.mjs` checks the rows that both state: linked wallets,
score history, and email alerts from Pro. Open discrepancies for product,
listed but not resolved here:
- AI: the pricing table shows the AI Risk Profiler from Plus;
  `ai.explain.day` is 20 on Pro. These may be different features; product to
  confirm.
- Watchlists: the Plus card lists "Custom watchlists & tags";
  `watchlist.size` is 5 on Free and 50 on Pro.
- API key budget: the FAQ says a key swaps the shared limit for "your
  account's own metered daily allowance"; `bulk_api.requests.day` is 0 on Free
  and Pro, so a key on those plans has no allowance.
- `simulator.runs.day` (Pro 10) is not on the pricing page.
