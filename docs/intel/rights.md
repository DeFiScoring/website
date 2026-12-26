# Licensing and usage rights (INT-023)

Issue: #1091 · Contract: `tools/intel/contracts/rights.v1.json` · Module: `tools/intel/lib/rights.js` · Tests: `test/intel-rights.mjs` · Depends on: the INT-022 crosswalk (#1090)

This is part of the isolated internal engineering-intelligence system. It is not a customer feature. Every fixture is synthetic, and the module uses no network or credentials.

## Uses

Each canonical item has six uses, and each is recorded and evaluated separately:

| Use | Requires | Revocation action |
|---|---|---|
| `storage` | — | `delete_stored_copies` |
| `indexing` | storage | `purge_from_index` |
| `rag` | storage, indexing | `exclude_from_retrieval` |
| `training` | storage | `exclude_from_training_sets` |
| `commercial` | storage | `halt_commercial_use` |
| `redistribution` | storage | `halt_redistribution` |

**No use implies another.** A storage grant does not permit indexing, and a rag grant does not permit training. "Requires" works in one direction only: a use is permitted only when every use it requires is also permitted. Commercial redistribution is checked with `permits(…, ['redistribution', 'commercial'])`, so it needs both grants.

## Records

A right record carries:
- `subject`, any crosswalk ref;
- `use`, and a `state` of `granted`, `denied` or `unresolved`;
- `source`: `licence`, `contract`, `owner_decision` or `internal_authored`;
- `licence_ref`, which is required for a grant;
- `grantor`;
- `valid_from` (inclusive) and an optional `valid_until` (exclusive);
- `recorded_by` and `recorded_at`.

Recording, derivation and revocation each call an injected `authorize(actor)`, which denies by default. The rights-steward role belongs to INT-026 (#1094). A refused call writes nothing. The ledger is append-only.

Ledger events retain the canonical scope at recording time. Rights and revocations record `subjects`, and derivations record `child_scope` and `parent_scope`.

## Evaluation (`evaluate(ledger, crosswalk, ref, use, at)`)

1. **Identity.** The ref must resolve to exactly one canonical through the crosswalk. If it is `pending` (ambiguous) or `unknown`, the use is denied. An agent alias evaluates as its canonical, so it cannot escape a denial. A byte-identical copy at another uri is a different item, and it inherits nothing. A merge does not extend an earlier grant to it either: a steward records a grant on the merged group.
2. **Requirements.** Every required use must itself be permitted (`requirement_not_met`).
3. **Own records** across the merged group, at time `at`:
   - The latest record that is effective for each member is used.
   - The order of strictness is revoked > denied > unresolved > granted. A record at the same instant goes to the stricter one, so a grant timed with a revocation does not undo it.
   - An expired grant is `expired`.
   - No record at all is `no_record`.
   - Every member of the group needs a valid grant recorded for it, or, without records of its own, permitted parents. Otherwise the group is `member_not_covered`. A merge can therefore only tighten rights. A grant recorded on the merged group covers every member it has at that time.
4. **Parents.** A derived item never exceeds any parent, recursively (`parent_not_permitted`). A child with parents and no records of its own inherits their permission. A child with its own records also needs its own valid grant.
5. Otherwise, a valid grant permits, and anything else is denied.

`matrix()` returns all six results for an item. `gate(refs, use)` splits a batch into allowed and blocked items, with reasons, for pipelines that index, train or distribute.

## Revocation

`revoke(ledger, crosswalk, {subject, uses, reason, revoked_by, at})` records a revocation that applies from `at`. Evaluations before `at` keep their result, so history stays auditable. It returns a propagation plan:

- `items`: for each affected canonical, its merged canonical ids (`canonical_ids`), every agent alias, and the action for each closed use.
- `derived`: every item derived from it, transitively, with the same actions.
- Closed uses include every use that requires a revoked one. Revoking `indexing` also closes `rag`, and revoking `storage` closes all six.
- If the subject is ambiguous, the revocation is recorded on every option. A revocation is never lost to ambiguity.

Executing the plan (purging indexes, rebuilding retrieval sets, removing training data) belongs to INT-029 (#1097), revocation propagation. This module produces the plan and denies further use, which is enough to block new indexing, training and distribution at once.

**Earlier grants end with it.** A revocation in effect ends every grant that was on the ledger before it, across the merged group. That includes a grant whose start date is later than the revocation, such as a renewal already on file, and a revocation dated before the grant began. Only a grant recorded afterwards can restore the use.

**Re-grant after revocation (owner decision, 2026-12-19).** Any authorized steward can re-enable a revoked use by recording a new grant. `recordRight` refuses the grant unless:
- its `valid_from` is strictly after the latest revocation of that use on the item's merged group (otherwise `regrant_not_after_revocation`). History before the revocation is never rewritten.
- it cites a licence reference that was not granted for that use before the revocation (otherwise `licence_ref_revoked`). The revoked licence cannot simply be re-recorded.

Both checks run across the merged group, so going through an alias changes nothing. A re-grant lifts a revocation for the members it covers, including when the revocation was recorded on another member before a merge. A separate denial on a member still applies, and so does a denial of the group for the side that was not re-granted, also when the two are merged again. The re-grant is an ordinary logged record.

## Crosswalk splits

Rights recorded before a merge stay attached to the side that held them. A right or revocation recorded on a merged group applies to its recorded members after a split. Evaluation retains the original record and its provenance. The strictest effective record still controls each use, including where a shared grant meets an individual denial.

Older ledger events without explicit scope use crosswalk merge history at their recording timestamp. When a timestamp ties a merge or split, grants stay with certainly attributed members and restrictions apply to every possible member. An uncertain legacy derivation can restrict use and requires confirmation before it grants inherited use.

`splitRecheck(ledger, crosswalk, splitResult.recheck)` adds transitive derived items, their known aliases and the uses to re-evaluate. INT-029 owns execution of that re-check list.

## Limitations

- The ledger is in memory, and `evaluate` scans the log. That is fine for fixtures, but it needs the D1 projections proposed in the contract once INT-019 (#1087) lands. No migration is added here.
- `at` is supplied by the caller. Callers must use trusted recording time, not agent clocks.
- The module does not judge licences. It records what a steward decided from a licence and enforces it.
- Legacy scope recovery depends on the original crosswalk history and trusted recording timestamps.

## Test

```bash
node test/intel-rights.mjs
```

The suite is listed in `test/manifest.json` as `deferred`. Adding it to the runner is requested from session 03 through #200.
