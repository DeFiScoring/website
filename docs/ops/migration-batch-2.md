# The second migration batch (#1723)

Prepared 26 December 2026 against `main` at `b3789ab93` (73 files). It plans the
16 migration files that wait in open or stranded pull requests. **Nothing here
may merge before the first production run has ended `published-verified` and the
integrator has removed `.github/migration-hold.json`.** Rebuild the table before
the window: holders still push.

## Inventory

The 73 files on `main` and their checksums are in `docs/contract-index.json`,
checked by `test/contract-index.mjs`. Files that are not on `main`:

| Slot | File | Merges with | First 16 characters of the sha256 |
|---|---|---|---|
| 0071 | `0071_subject_alert_delivery.sql` | #1476 | `9da74984086a3519` |
| 0073 | `0073_review_incidents.sql` | #1480 | `76ffa1ad650ad115` |
| 0075 | `0075_subject_alert_acks.sql` | #1476 | `dc7464fe9e69b5f3` |
| 0076 | `0076_revocation_outbox.sql` | #1509 | `cca79a4cef186df5` |
| 0077 | `0077_snapshot_selection_version.sql` | #1544 | `0e6659a8aeacce48` |
| 0079 | `0079_pit_archive.sql` | #1585 (contains #1571) | `936db3e017ed193c` |
| 0080 | `0080_owner_recovery.sql` | #1576, then #1581 | `290a81dcd24d81b2` |
| 0081 | `0081_identity_link.sql` | #1581 | `568e7d24dd320e5b` |
| 0082 | `0082_validation_role_guard.sql` | #1585 | `2128ec3fca8c9c42` |
| 0083 | `0083_ha_controller_state.sql` | #1713 | `9a818b6118ebb928` |
| 0084 | `0084_endpoint_notices.sql` | #1713 | `292ddf68b7db7b7c` |
| 0085 | `0085_pro_policies.sql` | #1599 | `cfd5921c2a4bb365` |
| 0086 | `0086_ha_controller_guards.sql` | #1713 | `12f83fecdf07d227` |
| 0087 | `0087_answer_challenges.sql` | **no open pull request**, see below | `f675230b91adf136` |
| 0088 | `0088_model_people.sql` | #1665 | `c06eb279082d7e70` |
| 0090 | `0090_publication_fence.sql` | #1707 | `78988f539a99eca4` |

Slot 0057 is retired: files past it are recorded in production. The next free
slot is **0091**. Every copy of a file in several pull requests is identical.

**0087 is stranded.** #1669 was merged on 26 December into the branch of #1603
after #1603 had already reached `main`. Its eight commits are on no open pull
request. They need a new one, from the same head, aimed at `main`.

## Order

Slots do not decide the order: wrangler applies every unrecorded file in
file-name order in one run. The order below keeps the conflicts small and puts
each pull request after what it needs.

1. #1476
2. #1480
3. #1509
4. #1576, then #1581. #1581 lacks five commits of #1576 today: its holder takes them in first
5. #1544
6. #1585, then #1665, each after a person's review (register rows 64 to 66)
7. #1599
8. #1713, after the failback decision (register row 57). It has all the work of #1591, #1594, #1632, #1676 and #1711: what each of them has more is one merge of `main`
9. #1707
10. The new pull request for 0087

Leave out what is not ready. The batch does not wait for one pull request.

All ten conflict with each other in `docs/contract-index.json`, and #1509, #1581
and #1599 also in `worker/lib/account-delete.js`, #1707 in
`worker/lib/rank-snapshot.js`. So each holder merges the new `main`, pushes once
and waits for `CI verdict` before the next one merges.

## Rehearsed on 26 December, locally

| Check | Result |
|---|---|
| `scripts/migration-rehearsal-d1.mjs --batch`: production's recorded ledger with made-up rows, then 73 files, then the 16 | 89 of 89 recorded, no earlier row changed, no broken foreign key, readiness `ready` after both, second apply finds nothing |
| `test/migrations-order.mjs` on the 89 files, with the rows that #1509, #1585 and #1713 add to the fixtures | 173 of 173 |
| `test/worker-schema-compat.mjs --old f4eb06da --old b3789ab93`: the Worker in production and the one on `main`, each on all 89 | 68 of 68 |
| The first run's evidence against the combined tree | Refused as `pending`, and it names the 16 files |
| `0090` renamed to the taken slot 0089 | Refused as a duplicate |

Not rehearsed: a remote D1, and the code of the ten pull requests together.

To repeat it, with the pull request heads fetched:

```bash
node scripts/migration-candidates.mjs 1476 1480 1509 1544 1581 1585 1599 1665 1707 1713 --write-dir ../batch
```

```bash
node scripts/migration-rehearsal-d1.mjs --batch ../batch
```

## The second owner run

[Runbook A](runbook-d1-migrate-and-deploy.md) again, with these changes. The two
merge freezes apply as before.

| Step | Second run |
|---|---|
| 0 | Recommended again, with all files |
| 1 | Only the batch's files are pending, the first is `0071`. Readiness is `pending`, without a drift item |
| 2 | A new bookmark. The one of the first run is not a rollback point for this one |
| 3 | Not needed: `0014` is recorded |
| 4 | `npm run migrate:remote` lists exactly the batch's files |
| 5 | `ready`, with one ledger row for each file in `migrations/` |
| 6 | New evidence, in a pull request that changes only `release/d1-evidence.json` |
| 7 | The deploy ends `published-verified` |

Before the window the integrator writes the final list and counts here and into
the runbook. The owner approves that list on #82; the approval of 26 December
covers the first 73 files only.
