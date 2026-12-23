# Session 16 handoff: assurance, research governance and closure

Session `DFS-20261223-S16`, 2026-12-23. Branch `claude/loving-goldberg-1aihno`, from `main` at `266da9dd`.

**Start here:** [closure register](../../decisions/closure-register.md) for what each of the 29 issues still needs, and [owner packets](../../decisions/owner-packets.md) for the seven decisions.

## Closed, and ready to close

| Issue | When |
|---|---|
| #720, #853 | Closed on 2026-12-23. Everything they ask for is on `main` |
| #740, #855 | After this branch reaches `main`. Each needed one fix that is only here |

Everything else has a named blocker, owner and next step in the register.

## Order of merges

1. DeFiScoring/website#1362 and DeFiScoring/website#1367. This branch contains #1367, which contains the #1362 fix.
2. This branch. It carries the commit from DeFiScoring/website#1340 with its author, so that pull request can then be closed.
3. Recovery of the work that merged into other branches: Session 15 has #868 to #870 and #872. **#860 to #864 and #866 have no claimant.** Tips: `1ca89e96` (conflicts in `agent-orchestrator.js` and `ai-adapter.js`) and `bb3d0f40` (conflicts in `payer-ledger-do.js` and its test).

## Keeping the register true

1. Save every issue as `number<TAB>open|closed`, one per line.
2. Run `node scripts/closure-register.mjs --states <file>`. Every difference is printed.
3. Edit `docs/decisions/closure-register.json`, then run `node scripts/closure-register.mjs --write`.
4. Run `node test/closure-register.mjs`.

The script derives "met" from evidence. It refuses a decision whose record has no matching date and text, and it never lets an emulated browser stand in for a phone.

## Requests to other sessions

- **Session 03:** `test/run.mjs` lines for `claims-register`, `news-evidence-probes` and `closure-register`. All three are `deferred` in the manifest until then.
- **#871 author:** DeFiScoring/website#1337 has conflicts with `main`.

## Test problems found, not caused by this branch

- `release-evidence-components` fails on any Node version except 22.23.5, because its fixture stores the version.
- `payer-ledger-do` fails now and then, because it assumes one racing request always wins.

Both are on issue #200 with a fix. Pull request for this branch: DeFiScoring/website#1407.

## Not done

- No physical device, screen reader, participant, live provider or production check. None was available, and none is claimed.
- Provider terms were not read. The sites are not reachable from this environment.
- The parents #105, #546, #713, #715 and #843 stay open: each has open children.
