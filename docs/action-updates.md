# GitHub Action updates: pins and major versions (#574)

Every `uses:` in `.github/workflows/` and `.github/actions/` is pinned to the
full commit SHA of a release tag, with that release as an exact comment:

```yaml
- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
```

Three checks keep it that way:

| Check | Runs in | What it checks |
|---|---|---|
| `scripts/action-pins.mjs` (`test/action-pins.mjs`) | `npm test`, "Dependency review and source quality" | Every reference in the tree is a full SHA with a `# vX.Y.Z` comment. One SHA has one version, and one version has one SHA. It does not depend on the PR diff. |
| `scripts/action-compat.mjs` (`test/action-compat.mjs`) | `npm test`, "Dependency review and source quality" (`--base HEAD^1`) | Each pinned release fits the way the workflows call it. A change updates the major of one unit only. |
| Step "Check new action references are pinned" | "Dependency review and source quality" | A short message about the `uses:` lines the PR adds. |

Run `node scripts/action-pins.mjs --verify-remote` to check each comment
against the tag at its SHA. It is read-only and uses `git ls-remote`. A
`# vX.Y.Z` comment must name a tag whose commit is the pinned SHA. For an
annotated tag, the commit is the peeled `^{}` entry, not the tag object.

## The recorded releases

`test/fixtures/action-manifests.json` holds the `action.yml` of every pinned
commit: its declared inputs, the inputs it requires, its outputs, and its
`runs.using`. Each entry was read from `raw.githubusercontent.com` at that
commit. Offline, `test/action-compat.mjs` checks the following against these
records:

- Every `with:` key is an input that the release declares, and no input that
  it requires is missing. A major update that renames or removes an input
  fails here, before it fails on a runner.
- The release runs on `node24`, or is a composite or Docker action. An older
  Node runtime is allowed only for a major listed in `PENDING_MAJORS` in
  `scripts/action-compat.mjs`. If a listed major is no longer pinned, the
  check fails, so the list can only get shorter.
- Within each workflow, `upload-artifact` and `download-artifact` are on the
  same artifact backend (v4 or later). Each download names an artifact that
  the workflow uploads, by name or by pattern, or it downloads by
  `artifact-ids`.
- No workflow forces or relaxes the action runtime
  (`FORCE_JAVASCRIPT_ACTIONS_TO_NODE24`,
  `ACTIONS_ALLOW_USE_UNSECURE_NODE_VERSION`). This check is in
  `test/toolchain.mjs`. The application's Node version comes only from
  `.node-version`.

A pin that moves to a commit with no record fails as `unrecorded`. In the same
PR, run `node scripts/action-compat.mjs --record` and review the new entry,
especially `using` and the input list. Then remove the entry for the old
commit. The test fails while a record has no matching pin.

## One major update per PR

The units are `checkout`, `setup-node`, `setup-ruby` (no workflow uses it
since Jekyll was retired, #79), `artifact` (upload- and
download-artifact together, because one reads what the other writes) and
`dependency-review`. Any other action is a unit of its own. Minor and patch
updates are grouped by Dependabot. Majors are never grouped
(`.github/dependabot.yml`).

On every PR, the job "Dependency review and source quality" runs `node scripts/action-compat.mjs --base HEAD^1`.
It fails when more than one unit changes major. For the one unit that changes,
it prints the evidence the PR must show:

| Unit | install | runtime | cache | artifact |
|---|---|---|---|---|
| `checkout` | yes | yes | | |
| `setup-node` | yes | yes | yes | |
| `setup-ruby` | yes | yes | yes | |
| `artifact` | | yes | | yes |
| `dependency-review` | | yes | | |

- **install**: on the update PR's own run, `npm ci` passes from a clean
  checkout in Tests (Install dependencies), and the site build
  (`node scripts/build-site.mjs`) passes.
- **runtime**: the recorded `runs.using` is `node24`, and the update PR's job
  logs have no "Node.js 20 is deprecated" warning.
- **cache**: one run of the update PR passes with the npm cache
  missed, and the next run restores the cache. A first push of a new branch
  has no cache, or you can change the cache key.
- **artifact**: the Pages build, parity and verify jobs download the exact
  artifact that the build job uploaded. Offline, `test/pages-pipeline.mjs`
  shows that a changed byte stops the job at pre-upload, and
  `test/release-record.mjs` shows that `deploy.yml` downloads by
  `artifact-ids` with `digest-mismatch: error`.

Before you open the PR, check the candidate release offline against every
workflow. This fetches its `action.yml` (read-only):

```sh
node scripts/action-compat.mjs --preview actions/checkout 3d3c42e5aac5ba805825da76410c181273ba90b1 v7.0.1
```

To list the majors that are behind upstream, run
`node scripts/action-compat.mjs --pending` (read-only, uses `git ls-remote`).

## Pending majors (15 December 2026)

Each pending major is its own PR, on current main:

| Unit | Pinned | Latest | Where | Preview result |
|---|---|---|---|---|
| `checkout` | v4.2.2, v4.4.0 (node20) | v7.0.1 (node24) | attest.yml, deploy.yml verify job, pages.yml | all inputs fit |
| `artifact` | upload-artifact v4.6.2 (node20) | v7.0.2 (node24) | pages.yml (it pairs with download-artifact v8.0.2) | all inputs fit |
| `dependency-review` | v4.9.0 (node20) | v5.0.1 (node24) | security-quality.yml | all inputs fit |

`setup-node` (v7.2.0) and `download-artifact` (v8.0.2) are on their latest
major (`setup-ruby` left the workflows with Jekyll, #79). The preview checks only the offline part. Each PR
must still show the run evidence above. After all three PRs merge,
`PENDING_MAJORS` is empty and job logs should have no Node 20 deprecation
warning.
