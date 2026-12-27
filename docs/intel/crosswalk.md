# Identity crosswalk (INT-022)

Issues #1090 and #1166 · Contract `tools/intel/contracts/crosswalk.v1.json` · Module `tools/intel/lib/crosswalk.js` · Tests `test/intel-crosswalk.mjs`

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

   A pending question is asked once. If a name pinned by an `alias` decision is later seen on the losing source with something new, a fresh candidate opens, so the name is never ambiguous without a question to answer. For the same reason `distinct` is refused there (`name_needs_owner`): pin the name with `alias`, or merge the two.

   The same question stays deduplicated. New observations after an approved split can open a fresh candidate for the pair.
4. **Ambiguity resolves to `pending`.** An alias that names two unmerged canonicals, or that has an open `agent_ref_moved` candidate, resolves to `{status: 'pending', candidates, options}`. A caller never receives a guess. Source refs and canonical ids still resolve exactly.
5. **Decisions need a second person.** `decide()` needs:
   - an `authorize(reviewer)` callback, which denies by default (reviewer roles belong to INT-026, #1094);
   - a reviewer other than the proposing agent;
   - a reason and a UTC time.

   A candidate is decided once, and the decision is append-only.
   - `merge` keeps `survivor`, and the other side resolves to it, with the chain reported.
   - `alias` pins the candidate's agent ref to `survivor`.
   - `distinct` closes the question and moves nothing. It is refused (`already_merged`) while the two are one item through others; split first.
6. **Merges join finals.** A merge links the current final of one side to the current final of the other. The merge graph therefore stays a forest, with no cycles and no overwritten links, and every id resolves. A merge across kinds is refused (`kind_mismatch`). A merge of two ids that already share a final is refused (`merge_cycle`).

   A merge joins whole groups, so it could make two items one that a reviewer had decided are `distinct`, or had split. That is refused (`distinct_conflict`, with the candidate ids of those decisions). Only a later decision on the same pair can overrule either.
7. **State is a replay of the log.** Every change goes through one writer, which appends an event. `replay(log)` rebuilds the identical store and throws on an event the rules would not have written, such as a merge approved by its proposer. It cannot tell whether the reviewer held a grant at the time; the authorization audit does. Also, `snapshot()` gives canonical JSON for comparison and for export.

## Reviewed split

Call `decide(store, { candidate_id, decision: 'split', reviewer, reason, at, evidence }, { authorize })` with the candidate ID of the original merge. The reviewer must be authorized and independent of both the original proposer and the merge reviewer. The reason must be nonempty, `evidence` must list 1 to 20 digests or crosswalk ids of what showed the merge to be wrong (`missing_evidence`), and `at` must be a real UTC timestamp at or after the merge. An unmerged candidate or a merge already split is refused.

The `split_recorded` event removes the original live edge. Canonical records, revisions and the original merge review stay in the log. For a nested merge, the two sides resolve to the roots of their separate groups and unrelated edges stay in force. A new merge requires a fresh candidate and a new review.

`recheck.unsupported_merges` lists the merges whose own two items the split took apart. With A~B and B~C merged, splitting A~B leaves C with A, a pairing nobody reviewed; the list names B~C so that a reviewer can split it too. `unsupportedMerges(store)` gives the full list at any time.

Agent aliases retain their source identities even when observations temporarily resolve to the same merged group. After a split, an alias observed on one side resolves to that side. An alias with observations on both sides becomes `pending` and gets an alias review candidate. An explicit alias review remains part of the history.

The result carries `recheck: { canonical_ids, aliases, pending_aliases }` for the affected group. INT-029 can use this list and `splitRecheck(ledger, store, recheck)` from INT-023 to check rights and transitive dependents. The split and derived re-check list leave the rights ledger intact.

## Interfaces for other INT issues

- **INT-019 (#1087), D1 schema.** The contract lists *proposed* tables:
  - an append-only event table, which is the source of truth;
  - projections for canonicals, revisions, aliases, idempotency keys and candidates.

  The tables follow the `ei_` prefix of the INT-019 schema in PR #1143. They are named `ei_identity_*`, so they do not collide with `ei_candidates`, which means admission candidates there. This PR adds no migration; #1087 owns that. One requirement for the schema: the idempotency key must be unique, so that a concurrent replay cannot add a second event.
- **INT-021 (#1089), Master Register export.** `snapshot(store)` is the export input. This module does not write the register.
- **INT-023 (#1091), rights.** `namesOf(store, id)` returns every canonical id and alias that resolves to `id`, so a revocation reaches merged records and agent aliases. Ambiguous aliases are excluded: they belong to no single canonical until a reviewer decides.
- **INT-026 (#1094), reviewer authorization.** The reviewer check is injected and denies by default.

## Rejection codes

`invalid_kind`, `invalid_field`, `invalid_digest`, `invalid_time`, `unknown_candidate`, `already_decided`, `reviewer_is_proposer`, `reviewer_not_authorized`, `invalid_decision`, `kind_mismatch`, `merge_cycle`, `missing_reason`, `merge_not_active`, `already_split`, `reviewer_is_merge_reviewer`, `distinct_conflict`, `already_merged`, `missing_evidence`, `name_needs_owner`. A refused call writes nothing.

## Limitations

- The store itself is in memory. `event-log.mjs` saves its log in the `ei_event_log` table (migration 0005), all or nothing, and refuses a save on a stale view; `knowledge.mjs` uses it. The projection tables in the contract are still only proposed.
- Split evidence is a list of references. Nothing here fetches them or judges whether they support the split; that is the reviewer's work.
- `similar_to` hints are trusted only to open a candidate. No similarity is computed here.
- `observed_at` is the agent's clock and is recorded, not checked. Trusted recording time belongs to the ingest layer.

## Test

```bash
node test/intel-crosswalk.mjs
```

The suite is listed in `test/manifest.json` as `deferred`. Adding it to the runner is requested from session 03 through #200.
