# Ratings, evidence and stress API, `/api/v2` (#797)

Status: **proposed, not routed.** The handler is `worker/handlers/ratings-v2.js`; the logic is in `worker/lib/ratings-v2.js`.
- **Off by default.** It is off unless `RATINGS_V2_ENABLED` is `"true"`; while off, every route answers `404 feature_disabled`.
- **Wiring.** The `worker/index.js` line is requested from S03 on #200.
- **OpenAPI.** `docs/data-contracts/schemas/ratings-v2.openapi.json`. Its examples are generated from the handler on `test/fixtures/ratings-v2/publications.json`, and `test/ratings-v2.mjs` fails if they drift.

## Routes

| Route | Answer |
|---|---|
| `GET /api/v2/ratings/{kind}/{subject}[?as_of=<UTC>]` | One subject's rating revision: the current one, or the one published at or before `as_of` (labelled `historical`). |
| `GET /api/v2/evidence/{id}` | One evidence pointer: digest, observed time, block, finality, source, method. Never a raw upstream body. |
| `POST /api/v2/stress` | Health factor of a **frozen Pro report revision** under 1–4 bounded collateral shocks. |

- `kind` is one of `wallet`, `protocol`, `asset` or `portfolio`.
- `subject` is an opaque id (`sub_…`). An address, slug or name is refused with `422 invalid_subject`.

## Resolution order

Every request resolves these steps in order, before it reads any rating or evidence:
1. tenant
2. subject
3. grant (the kind, and the book when the subject belongs to one)
4. quota
5. data rights
6. publication revision
7. evidence pointer

A refusal at any step stops the request there. The tests pin this:
- a denied book reads only the subject record;
- an exhausted quota reads nothing past the subject.

## Values

- **Decimals are strings.** Each rating carries `scale` (min, max, places) and `direction`.
- **Null is never a score.** An unavailable rating or component keeps `value: null` with a reason; it is never `0`.
- **Status:** `approved`, `unavailable`, `superseded` (a later revision exists; `superseded_by` names it) or `withdrawn`.
- **Coverage:** `assessed_denominator` says how many inputs were assessed out of how many.
- **Provenance:** `timing` (observed, published, block, deployment, served), `method` (id and version), `source`, `digest`, and the evidence pointers.
- **Whitelist.** A response is built field by field. Anything else the store holds (raw upstream bodies, internal notes) never leaves.

## Errors

| Status | Codes |
|---|---|
| 401 | `not_authenticated` |
| 403 | `grant_missing`, `book_denied`, `data_rights`, `cross_book_evidence` |
| 404 | `not_found`, `feature_disabled` |
| 405 | `method_not_allowed` (with `Allow`) |
| 413 | `body_too_large` (stress body over 4 KB) |
| 422 | `unsupported_kind`, `invalid_subject`, `invalid_as_of`, `invalid_scenario`, `finality_missing` |
| 429 | `quota_exhausted` (with `Retry-After`) |
| 503 | `stale` (a current read past the revision's withhold time; with `Retry-After`), `store_unavailable` |

A stale revision is not served as current. It stays retrievable with `as_of`, labelled `historical`.

## Stress

- **Input.** `{ book_id, report_revision, scenarios: [{ id, shock }] }`. Bounds:
  - at most 4 scenarios;
  - `shock` is a decimal string from `-0.95` to `0.5`, with at most 4 places;
  - unknown fields are refused.
- **Revision.** The answer is computed on the named revision only. There is no recomputation from current data, and an unknown revision is `404`.
- **Evidence checks.** Every evidence pointer behind a lending position must belong to the same book (otherwise `403 cross_book_evidence`) and be final (otherwise `422 finality_missing`).
- **Assumptions,** returned with every answer:
  - the shock moves collateral prices only;
  - debt stays at its recorded price;
  - each position keeps its liquidation threshold;
  - positions that are not assessed are excluded and listed;
  - HF = Σ(collateral × (1 + shock) × LT) / Σ debt.
- **Pinned case.** On EX-104 (`test/fixtures/pro-reports/ex-104.json`), −15% gives **HF 1.0625 with a 500 buffer**. The baseline is 1.25, and −20% sits at the threshold (HF 1).
- **Parity.** The test compares these numbers with the Pro report preview (`assets/js/pro/composer.js`) for the same revision digest, and with the portfolio rating published on that digest.

## Caching

Every answer is `cache-control: no-store` and carries `x-api-version: ratings-v2/1`. There is no shared or private cache, and no bulk list route. The only multi-subject computation is the bounded stress body.

## Legacy routes

This API is versioned on its own. The handler returns `null` for every path outside `/api/v2/ratings`, `/api/v2/evidence` and `/api/v2/stress`. So these keep their meaning:
- `/api/wallet-score`;
- `/api/protocols`;
- the legacy 300–850 and 0–100 scales (#180);
- `/api/v1/*`;
- `/api/v2/reports`.

## Versioning and deprecation

These rules are proposed and need owner approval:
- **Additive changes** (new optional fields, new reason codes, new error codes under an existing HTTP status) keep `ratings-v2/1`. Consumers must ignore unknown fields.
- **Breaking changes** (removing or renaming a field, changing a value's type, scale or direction, or changing an HTTP status for an existing case) need a new major schema (`ratings-v2/2`) under a new path prefix. The old version is served alongside it.
- **Deprecation** is announced with a `Deprecation` and `Sunset` header on the old version and a changelog entry. The overlap period is an owner decision and is not set here.

## Not done here

- **Routing** (S03, #200).
- **The production tenant resolver.** API keys and grants are #798.
- **A D1 or R2 publication store.** The handler takes an injected `store`; see `STORE_INTERFACE` in the module.
- **Rate limits beyond the tenant quota.** Shared with #798.
- **Production data.** All examples are synthetic.
