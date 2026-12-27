# Shared files, migration slots and test registration

One integrator at a time coordinates these files (#200). Everyone else asks on
#200 before changing them.

| What | Where it is recorded | Who decides |
|---|---|---|
| Migration slots | `migrations` in `docs/contract-index.json` | The first request on #200 keeps the slot |
| Route owners | `routes` in `docs/contract-index.json` | The issue in `owner_issue` |
| Tables | `tables` in `docs/contract-index.json` | The issue whose migration creates the table |
| Suites that run | `SUITES` in `test/run.mjs` and `lane` in `test/manifest.json` | The integrator |
| Shared files | `shared_files` in `docs/contract-index.json` | The integrator |

## Take a migration slot

1. Run the queue report below and read `next free migration slot`.
2. Ask for that slot on #200, and wait until nobody has asked for it before you.
3. The integrator adds a `planned` entry with your pull request's number to the
   index on `main`. `CI verdict` fails for a new migration without one, or with
   one that names another pull request (`scripts/contract-index.mjs`).
4. In your pull request, add the migration, and set its index entry to `main`
   with the file's sha256.

A pull request stacked on another one with the same migration stays red until
the lower one has merged.

A migration on `main` is never edited, renamed or removed. Fix it with a new
one.

### The migration hold

While `.github/migration-hold.json` is on `main`, `CI verdict` fails for every
pull request that adds, changes, renames or removes a file in `migrations/`.
Production has migrations pending (#82), and one more file on `main` makes the
owner's evidence incomplete, so the deploy is refused.

- **A held pull request:** turn it into a draft. Its other checks still tell you
  whether it works. A verdict from before the hold stays green, so do not rely
  on it.
- **Two freezes** apply during the owner's run. They are in
  `docs/ops/runbook-d1-migrate-and-deploy.md`. The marker enforces the first
  one. Nothing enforces the second, when nothing at all may merge.
- **To end the hold,** after the deploy ends `published-verified`: a pull request
  that removes the marker and changes nothing else. `CI verdict` accepts it only
  while the evidence in `release/d1-evidence.json` passes the release gate, so
  not more than 168 hours after it was made.
- **The marker stops new migrations only.** A migration on `main` cannot be
  changed at any time (`scripts/contract-index.mjs`), also not to repair one
  that fails during the owner's run. Ask the owner on #82 in that case.

## Register a test suite

1. Add the suite to `test/manifest.json` as `deferred`, with the reason.
2. Ask for the runner line on #200.
3. The integrator adds the line once the suite is on `main` and passes in a
   one-commit checkout, which is what CI uses. A suite that needs git history
   (`git-history`) or a browser cannot run there.

## Add a Worker module

`test/wiring-report.mjs` fails when nothing deployed imports a file under
`worker/`. Import the file, or add one line to
`test/fixtures/wiring/unwired.json`: its path, the issue that owns it, and why
nothing imports it yet. Remove the line when the file is imported or deleted.
Do not put security remarks in the reason. This shows the current state:

```bash
node scripts/wiring-report.mjs
```

## Queue report

It reads the open pull requests, not the comments on #200, so it also finds a
slot that nobody announced.

```bash
gh api "repos/DeFiScoring/website/pulls?state=open&per_page=100&page=1" --jq '[.[] | {number, state, head: .head.sha}]' > prs.json
```

```bash
git fetch origin main '+refs/pull/*/head:refs/remotes/pull/*'
```

```bash
node scripts/integration-queue.mjs prs.json
```

With more than 100 open pull requests, read page 2 as well and join the lists.
The command exits 1 on a conflict:

| Code | Meaning |
|---|---|
| `slot-collision` | Two different files, or two versions of one file, for one slot |
| `slot-taken` | A second file for a slot that `main` already holds |
| `slot-unrecorded` | A migration without an entry in that pull request's index |
| `base-edited` | A migration on `main` is changed or removed |
| `route-collision` | One new route with two owner issues |
| `slot-name` | A migration whose file name is not `NNNN_name.sql` |
| `table-collision` | One new table with two owners or two migrations |
| `owner-changed` | A pull request changes the owner of a route or table on `main` |
| `head-unreadable` | The pull request's commit is not in the clone; fetch it |

Pull requests stacked on each other carry the same file. That is one request,
not a conflict.

Add `--merges` (about a minute) to list the pull requests that git cannot merge
with `main` or with each other. Whoever merges second resolves them, so they do
not change the exit code.

## Which pull requests can merge

`scripts/pr-queue.mjs` prints three lists: ready, waiting for CI, and refused
with the reason (draft, migration, conflict, contained in another one, stacked,
stale base, failed verdict). Its header has the commands. A list in a comment is
out of date within the hour, so run it again before a batch.

"Ready" means ready alone. `CI verdict` ran on each branch, not on `main` with
all of them, so test the list together before you merge it.
