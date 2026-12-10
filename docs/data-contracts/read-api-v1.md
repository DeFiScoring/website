# Read API v1: directory (#157), beta

Status: **beta; handler module only.**
- `worker/handlers/v1/assets.js` exports `handleV1Directory(request, env, opts)`. It returns a `Response` for the routes below, or `null` so the router can fall through.
- Registering it in `worker/index.js`, adding `api.md` examples, and serving hot reads from KV are coordinated follow-ups through #200.
- Existing `/api/...` routes are untouched.
- Breaking changes after the M1 release gate need `/api/v2`.

| | |
|---|---|
| Handler | `worker/handlers/v1/assets.js` |
| Envelope | `worker/lib/read-envelope.js`, shared with #166 |
| Schema | `docs/data-contracts/schemas/read-api-v1.schema.json`, a subset of JSON Schema 2020-12: `type`, `required`, `properties`, `additionalProperties`, `enum`, `items`, `pattern`, `$ref` |
| Tests | `test/read-api-v1.mjs`, on synthetic registry fixtures. Run it with `node test/read-api-v1.mjs`; session 03 applies its `test/run.mjs` line (#200). |
| Source of truth | D1 registry tables (#150), inclusion decisions (#153) |

## Envelope

```json
{
  "data": [ … ] | { … },
  "meta": { "as_of", "known_at", "generated_at", "schema_version": "1.0.0-beta",
            "policy_version", "methodology_url", "license_notice", "coverage" },
  "status": "populated | empty | partial | stale | unavailable | error",
  "links": { "self", "next" }
}
```

- `as_of` is valid time: what was true then.
- `known_at` is record time: what the registry knew then. A read is reproducible for a fixed (`as_of`, `known_at`) pair.
- Times are ISO-8601 UTC.
- **Absent values are `null`, never `0`.** Each item has `null_reasons: { field: reason }`, where reason is one of `not-recorded`, `licence`, `not-applicable`, `not-available` or `unknown`.
- **Data-status words** are #119's (`STATUS_VERSION "1"`). They are pinned in `read-envelope.js` until #265 merges `worker/lib/data-status.js`; the test compares them with that module whenever it is present.

## Routes

| Route | Answers |
|---|---|
| `GET /api/v1/assets` | Catalogued subjects valid at `as_of`, in canonical-id order. Filters: `class`, `chain` (CAIP-2), `issuer` (entity id), `decision` (`included` / `unranked` / `excluded` / `pending`), `q` (ticker or display name). Also `limit` (1–200, default 50) and `cursor`. |
| `GET /api/v1/assets/{id}` | One subject with deployments, issuer, labels, control facets, relationships, inclusion decision and a `corrections` marker. The marker is `null` with reason `not-available` until #158. |
| `GET /api/v1/resolve` | `?chain=&address=[&standard=]`, `?provider=&provider_id=` or `?ticker=`. Outcome is `resolved`, `resolved-historical`, `ambiguous`, `tombstoned` or `not-found`. |
| `GET /api/v1/excluded` | The current excluded and unranked queue, with reasons, policy version and decision date. Filters: `reason`, `class`, `chain`. |
| `GET /api/v1/entities/{id}` | An issuer, custodian or other entity, and the assets linked to it (`issued_by`, `custodied_by`). |
| `GET /api/v1/registry/changes` | Lifecycle and correction events, in sequence order. Takes `since`, `limit` and `cursor`. |

All routes take `as_of` and `known_at` (ISO-8601 or unix ms; `known_at` defaults to now and is clamped to now), except the queue and the change feed, which are current. `as_of` alone can still change when a retroactive correction is recorded, so it is cached for 60 s like a current read. A read with both `as_of` and `known_at` set is immutable and is cached for a day. To see what was published before a correction, pass a `known_at` just before the correction's lifecycle event was recorded.

### Rules
- **Tombstones are 200.** A retired, merged, redenominated or delisted id returns `status: tombstoned` (or `delisted`) with the reason, effective time and successor links. A `404` means only a well-formed id that was never issued, or one not yet valid at `as_of`.
- **A ticker never yields one guess.** When several subjects hold a ticker at `as_of`, the answer is `ambiguous` with every candidate and `subject_id: null`.
- **Provisional deployments are never public.** Resolving one answers `not-found`.
- **Coverage wording.** Every list reports `meta.coverage`:
  - `scope: "catalogue"`;
  - `catalogued`, `matched`, `included`, `unranked`, `excluded` and `pending`, which always reconcile (`included + unranked + excluded + pending = matched`).

  "All" in this API means every catalogued subject, never every asset that exists. The same words are used in the coverage `wording` field.
- **Pagination.** The cursor carries `after` (last id), `as_of` and `known_at`. `known_at` is pinned on the first page, so a subject recorded mid-walk neither appears in nor reorders the walk, and each subject is visited exactly once.
- **Caching.**
  - Every 200 has an `ETag`: a hash of the body without `generated_at`. `If-None-Match` gives `304`.
  - An explicit `as_of` read is `public, max-age=86400`, because a pinned past never changes.
  - A current read is `public, max-age=60, must-revalidate`.
  - Errors from 503 are `no-store`.
- **Licence withholding.** `opts.withheldFields` lists fields a source licence forbids publishing (#114, #195), for example `deployments.decimals`. They are returned `null` with reason `licence`.
- **Public.** The handler reads no cookie, session or key. Rate limiting stays with the router's per-IP mechanism.

### Errors

`data: { error: { code, message } }`. The status is `error`, or `unavailable` for a 503.

| Code | HTTP |
|---|---|
| `invalid_id`, `invalid_parameter`, `invalid_cursor`, `invalid_as_of` | 400 |
| `not_found` | 404 |
| `method_not_allowed` | 405 |
| `registry_unavailable` | 503 |

An empty registry is `200` with `data: []` and `status: empty`, never 503.

## Measured cost, for #114

Reproduce with `node test/read-api-v1.mjs`; it prints a `MEASURE` line. Synthetic fixture on the node:sqlite D1 shim:

| Catalogue | List bytes | List D1 statements | List time (shim) | Detail bytes |
|---|---|---|---|---|
| 25 assets | ~22.6 KB | 6 (was 127) | ~2 ms | ~2.0 KB |
| 100 assets | ~88.8 KB | 6 (was 502) | ~4–8 ms | ~2.0 KB |

The list loads names, labels, published deployments and inclusion decisions for the whole as-of set in one statement each (`prefetch` in `assets.js`, `decisionsAt` in `inclusion.js`). It uses the same predicates and order as the per-subject readers. So the statement count no longer grows with the catalogue, and the test checks that every list item equals the per-subject detail projection field for field.

The rows read still grow with the catalogue, because every catalogued subject is projected so that filters and counts are exact. For more than a few hundred subjects, the public list should still be served as a replaceable hot read from KV or a cache, with D1 as the source (#114). Shim times are not Workers latencies. Limits wait for a baseline measured on real data.

## Follow-ups (not in this module)
- **Router entries in `worker/index.js`**, plus `api.md` examples replayed by the `api-contract` suite. Both go through #200.
- **KV hot reads and a stale state.** `status: stale` needs a freshness budget for the directory, set after a baseline is measured.
- **The corrections marker** (#158) and its change-feed events.
