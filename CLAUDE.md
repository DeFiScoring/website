# Working in this repository

For coding sessions and people. This file holds rules only. The current state
is in [`docs/STATUS.md`](docs/STATUS.md). How sessions share the work is in
[`docs/process/coordination.md`](docs/process/coordination.md). An index of the
documents is in [`docs/README.md`](docs/README.md).

This repository is public, and so are its issues, pull requests and CI logs.

## Before you start

1. Read `docs/STATUS.md`. A hold stops some changes for everyone.
2. Check that nobody has claimed the issue: its comments, the open pull
   requests, and [#200](https://github.com/DeFiScoring/website/issues/200).
3. Post your claim on the issue and on #200.

## Run the tests

Node comes from `.node-version`. Install with `npm ci`.

One suite:

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/<name>.mjs
```

All suites that CI runs with `npm test`:

```bash
node --no-warnings test/run.mjs
```

- `net-guard.mjs` refuses network access. A suite that needs the network is
  wrong, not blocked.
- Suites use synthetic data and write only to a temporary folder.
- A new suite goes into `test/manifest.json` as `deferred`, beside a related
  suite and not at the end. The integrator adds the runner line. See
  [`docs/process/shared-files.md`](docs/process/shared-files.md).
- Never skip, disable or weaken a test to get a green run.
- Report what you ran and what failed. Do not report a run you did not make.

## Shared paths

Many changes need these paths. The integrator edits them, or agrees to your
edit on #200 first. The list is `shared_files` in `docs/contract-index.json`,
and `test/process-docs.mjs` compares the two.

<!-- shared-paths:start -->
- `test/run.mjs`
- `worker/index.js`
- `wrangler.jsonc`
- `.github/workflows/`
- `migrations/`
- `_data/nav.yml`
- `admin/index.html`
<!-- shared-paths:end -->

## Migrations

- While `docs/STATUS.md` shows a migration hold, nothing that touches
  `migrations/` may merge. Keep such a pull request as a draft.
- Ask for the next free slot on #200 before you create the file. The first
  request keeps the slot.
- Never edit, rename or remove a migration that is on `main`. Add a new one.

## Pull requests

- Open a draft. Mark it ready when `CI verdict` is green.
- Collect your changes and push once per update. Each push starts a full CI run.
- Do not update a branch only to refresh it.
- Never force-push, and never rewrite a branch that someone else uses.
- One writer per branch. Ask before you push to a branch that is not yours.
- Merge only what the owner has named.
- Write `Closes #N` only when every acceptance criterion is met. Otherwise
  write `Refs #N`.
- Add one release note, `_changelog/<issue>-<slug>.md`. Do not edit
  `CHANGELOG.md`.
- Use the checklist in `.github/pull_request_template.md`.

## Production

- Only `.github/workflows/deploy.yml` publishes, from `main`.
- Do not deploy, apply a migration, change a setting or use a credential
  without the owner's explicit approval of that action.
- An owner decision that is still open stays unset in code, so that the code
  fails closed. Never commit a guess.
- A value that is missing says why, with a state from
  [`docs/state-vocabulary.md`](docs/state-vocabulary.md). It is never `0`.

## What never goes into this repository

- Names, email addresses, wallet addresses of real people, credentials, keys
  or internal host names. Write the role, for example "the designated owner".
- Findings about access control or any suspected vulnerability. Report them
  privately, as [`SECURITY.md`](SECURITY.md) says. Not in an issue, a pull
  request, a commit message or a handoff.
- Files over 300 KB. `scripts/file-size-check.mjs` has a short list of
  exceptions, each with a reason.

Check before you push:

```bash
node scripts/identity-hygiene-check.mjs --base origin/main
```

```bash
node scripts/file-size-check.mjs --base origin/main
```

## When you stop

Write a handoff in `docs/handoffs/<date>/<lane>.md`. Say what is done, what is
open, and which branches hold unmerged work.
[`docs/process/coordination.md`](docs/process/coordination.md) has the format.
