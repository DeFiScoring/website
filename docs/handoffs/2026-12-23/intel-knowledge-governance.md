# Handoff: knowledge governance and intelligence release (session 18)

- **Session:** `DFS-20261223-S18-KGOV`
- **Branch:** `claude/gracious-hawking-n7jjeo`, from `main` at `266da9dd`
- **Issues:** #1089, #1090, #1091, #1093 to #1098, #1138, #1139, #1140, #1166
- **Not done here:** nothing was deployed, signed with a real key, trained, bought or read from the live register. All data and people in the tests are synthetic.

## State of each issue

The code for all 13 issues was on `main` before this session (#1326 brought in #1306 and the rest of the INT-025 to INT-030 stack). This branch fixes defects found by review and adds the missing links. None of the issues can close yet: each asks for independent review, and no person has recorded one.

| Issue | Added or fixed on this branch | Still needed, and from whom |
| --- | --- | --- |
| #1089 | Imported rows get stable crosswalk identities; copies become review candidates | The designated owner: an approved offline export, and an id column or key rule for Coverage Intelligence |
| #1090, #1166 | A question can be asked again after a split; a merge cannot undo a `distinct` decision | Human review; tables for the event log |
| #1091 | A merge no longer extends a right to a member it was not recorded for; revocations are lifted only by a later grant | Human review; a rights steward and real rights records |
| #1093 | A malformed evidence field is refused and logged instead of throwing | Human review |
| #1094 | The grant registry is validated on every decision | The designated owner: a second person who can approve, and real grants |
| #1095 | State comes from the replayed log; a revoked key is refused for every release; `writeChannel()`; the format compatibility contract | The designated owner: the release key and its protected environment |
| #1096 | The client runs against the read handler and a local R2 bucket | Session 17: wire `handleReleaseRead` and `channelReader` into the intel Worker. Sessions 19 and 20: use the client |
| #1097 | Consolidation and promotion read the published notice | The same wiring as #1096 |
| #1098 | Self-approval check ignores case, width and spacing | Human review |
| #1138 | Expired notices are refused | Human review; real admitted lessons |
| #1139 | Dependency table refreshed; still design only | The designated owner: approve or reject the protocol. No training, download or spending is authorised |
| #1140 | Real INT-064, 066, 067 and 040 reports can be used as evidence; the policy status word is corrected | INT-064 (#1132): an accepted contract. Until then every promotion is a rehearsal |

## Decisions a reviewer should look at

1. **Revoked signing keys.** `verifyRelease()` used to accept a release created before its key was revoked. It now refuses it, because whoever holds a stolen key chooses `created_at`. Releases still in use must be signed again with the new key.
2. **Merges and rights.** After a merge, a use needs a right for every member of the group.
3. **Bot authors.** Admission does not accept ids such as `dependabot[bot]`, so repairs by a bot cannot be submitted (question from INT-039 on #1093). It stays refused until the designated owner decides.
4. **Revoked objects stay in the bucket.** Clients stop using them, but nothing deletes the bytes.

## Tests

Run a suite with:

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-channel-store.mjs
```

| Suite | Checks |
| --- | --- |
| `intel-master-register` | 122 |
| `intel-crosswalk` | 124 |
| `intel-rights` | 120 |
| `intel-verification-020-024` | 45 |
| `intel-admission` | 76 |
| `intel-reviewer-authz` | 69 |
| `intel-release-manifest` | 63 |
| `intel-release-e2e` | 46 |
| `intel-channel-store` (new) | 121 |
| `intel-sync` | 132 |
| `intel-revocation` | 70 |
| `intel-adversarial` | 119 |
| `intel-experience-consolidation` | 72 |
| `intel-experiment-protocol` | 82 |
| `intel-promotion` | 107 |
| `intel-promotion-evidence` (new) | 52 |

These suites are in the deferred lane, so CI does not run them yet. #1367 registers all but the two new ones in the runner; the new ones are requested on #200.

The repository suite passed 438 of 439 on this branch. `test/changelog.mjs` fails on `main` and on this branch because #156 has three notes. #1362 fixes that.

## Next steps

1. Get the pull request for this branch reviewed by a person.
2. Close #1306. Merging it would change no file.
3. Merge #1362 and #1367, then add the two new suites to the runner. Ask session 17 for the Worker route.
4. When an approved register export exists, run `node tools/intel/lib/register.mjs check <dir>` and correct the assumed column types.
5. Build storage for the crosswalk, rights and admission logs. They are in memory today, and the tables are only proposed.
