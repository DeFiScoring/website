# Identity crosswalk (INT-022)

Issue: #1090 · Contract: `tools/intel/contracts/crosswalk.v1.json` · Module: `tools/intel/lib/crosswalk.js` · Tests: `test/intel-crosswalk.mjs`

This is part of the isolated internal engineering-intelligence system. It is not a customer feature. It reads no production data and needs no credentials. The module is pure ESM. It has no network access, no bindings and no imports from `worker/`.

## Problem

Several agents report the same things under their own names. A collector calls a file `file-1`, and a processor calls the same file `B-77`. A file can also be renamed, or copied into a vendored directory, and the same test run can be delivered twice. Without a crosswalk, each name would become a separate record. With a crosswalk that merges too eagerly, two different things would become one, and a rights decision or revocation made for one would silently apply to the other.

## Model

| Term | Meaning |
|---|---|
| observation | One agent's report: `kind`, `agent_id` + `agent_ref` (the agent's own name for the item), `source` (`system` + `uri`), `source_revision`, `content_digest` (`sha256:<hex>`), `observed_at` (UTC), and optional `similar_to` hints. |
| canonical | One stable identity per `(kind, system, uri)`: `int:<kind>:<32 hex>`. Revisions are kept on it. |
| alias | Any other name that resolves to a canonical: an agent ref (`agent:<agent>/<ref>`), or a canonical merged into another by a decision. |
| candidate | A possible match that is not exact. It stays `pending` until a reviewer records `merge`, `alias` or `distinct`. |

Names must not contain the separator that joins them: an `agent_id` with `/` or a `source.system` with `|` is refused (`invalid_field`). Otherwise two different items could share one key and merge without a decision. An `alias` decision on a candidate that has no alias of its own can only pin a name that already refers to one of its two sides.

The kinds are `resource` (a file, run or artifact), `evidence` (a result, a coverage record or a finding) and `knowledge` (an admitted fact). Items of different kinds never merge.

## Rules

1. **Exact replay is idempotent.** An observation identical to one already seen (same kind, agent, ref, source, revision and digest) returns `duplicate_replay`. It appends no event and changes no state, whenever it arrives and however often it is repeated.
2. **Exact source match is automatic.** A new revision of a known source is appended (`new_revision`). A new agent ref for a known source is added as an alias (`alias_added`). Neither is a guess: the source key identifies the item.
3. **Everything else is a candidate, never a merge.** Three cases open a candidate:
   - `same_content_other_source`: the same digest appears at another uri of the same kind.
   - `similarity_hint`: a caller suggests a match, for example from an embedding search.
   - `agent_ref_moved`: an agent ref that already names one source now names another.

   The same question is never opened twice.
4. **Ambiguity resolves to `pending`.** An alias that names two unmerged canonicals, or that has an open `agent_ref_moved` candidate, resolves to `{status: 'pending', candidates, options}`. A caller never receives a guess. Source refs and canonical ids still resolve exactly.
5. **Decisions need a second person.** `decide()` needs:
   - an `authorize(reviewer)` callback, which denies by default (reviewer roles belong to INT-026, #1094);
   - a reviewer other than the proposing agent;
   - a reason and a UTC time.

   A candidate is decided once, and the decision is append-only.
   - `merge` keeps `survivor`, and the other side resolves to it, with the chain reported.
   - `alias` pins the candidate's agent ref to `survivor`.
   - `distinct` closes the question and moves nothing.
6. **Merges join finals.** A merge links the current final of one side to the current final of the other. The merge graph therefore stays a forest, with no cycles and no overwritten links, and every id resolves. A merge across kinds is refused (`kind_mismatch`). A merge of two ids that already share a final is refused (`merge_cycle`).
7. **State is a replay of the log.** Every change goes through one writer, which appends an event. `replay(log)` rebuilds the identical store, and `snapshot()` gives canonical JSON for comparison and for export.

## Interfaces for other INT issues

- **INT-019 (#1087), D1 schema.** The contract lists *proposed* tables:
  - an append-only event table, which is the source of truth;
  - projections for canonicals, revisions, aliases, idempotency keys and candidates.

  The tables follow the `ei_` prefix of the INT-019 schema in PR #1143. They are named `ei_identity_*`, so they do not collide with `ei_candidates`, which means admission candidates there. This PR adds no migration; #1087 owns that. One requirement for the schema: the idempotency key must be unique, so that a concurrent replay cannot add a second event.
- **INT-021 (#1089), Master Register export.** `snapshot(store)` is the export input. This module does not write the register.
- **INT-023 (#1091), rights.** `namesOf(store, id)` returns every canonical id and alias that resolves to `id`, so a revocation reaches merged records and agent aliases. Ambiguous aliases are excluded: they belong to no single canonical until a reviewer decides.
- **INT-026 (#1094), reviewer authorization.** The reviewer check is injected and denies by default.

## Rejection codes

`invalid_kind`, `invalid_field`, `invalid_digest`, `invalid_time`, `unknown_candidate`, `already_decided`, `reviewer_is_proposer`, `reviewer_not_authorized`, `invalid_decision`, `kind_mismatch`, `merge_cycle`, `missing_reason`. A refused call writes nothing.

## Limitations

- The store is in memory. Persistence waits for the INT-019 schema. The event and projection shapes are proposed in the contract, but no adapter is written.
- Concurrency is not handled here. In D1, the unique idempotency key and a single writer per batch would give the same guarantee as rule 1. That needs a test against the real schema once it exists.
- There is no unmerge. A wrong merge is corrected by a later decision on a new candidate, which INT-026 must authorize. Proposed as follow-up.
- `similar_to` hints are trusted only to open a candidate. No similarity is computed here.
- `observed_at` is the agent's clock and is recorded, not checked. Trusted recording time belongs to the ingest layer.

## Test

```bash
node test/intel-crosswalk.mjs
```

The suite is listed in `test/manifest.json` as `deferred`. Adding it to the runner is requested from session 03 through #200.
