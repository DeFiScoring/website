# Security and quality checks: coverage and exclusions (#469)

`.github/workflows/security-quality.yml` runs on every pull request to `main`
and on merge-queue commits. It has no path filter, so every PR runs it,
including PRs that change only workflows or dependencies. It is one job and
one check, "Dependency review and source quality" (until #1729 it was two).
"CI verdict" finds it by that name (`.github/ci-verdict.json`), so change both
together. A failed step does not stop the later ones, so one run reports all.
`test/security-quality.mjs` (in `npm test`) checks the workflow's contract.
It also runs the workflow's step scripts on throwaway repositories.

## What runs

| Part | Step | Scope |
|---|---|---|
| Dependency review | `actions/dependency-review-action` | Advisories for dependencies the PR adds or changes. Fails at `high` or above. |
| Source quality | Check whitespace in the PR diff | Lines that the PR changes. |
| | Check first-party JavaScript syntax | Every tracked `*.js`, `*.mjs` and `*.cjs` file, except one vendored directory (see below). |
| | Check new action references are pinned | `uses:` lines that the PR adds. This step gives a short message. |
| | Check every action reference is pinned | Every `uses:` in the tree must have a full SHA and an exact `# vX.Y.Z` comment, with one SHA per version (`scripts/action-pins.mjs`). |
| | Check action releases and major updates | Each pinned release must fit its inputs, run on Node 24 and match its artifact pair. A PR may update one major only (`scripts/action-compat.mjs`, `docs/action-updates.md`). |
| | Check the Dependabot config against the repository | Checks ecosystems, groups and cooldowns. It also checks the Bundler removal condition (`test/dependabot-config.mjs`). |
| | Lint workflow files | Runs actionlint 1.7.12 from its sha256-checked release tarball, with shellcheck at warning level and above. |

CodeQL runs as GitHub's managed default setup (javascript-typescript, python,
ruby, actions). This workflow does not add a second CodeQL workflow.

These defensive checks run in `npm test` in the Tests workflow:

- `identity-hygiene`
- `action-pins` and `action-compat`
- `crypto-known-answers`: published digest, MAC and signature vectors, plus
  sign-in (SIWE) recovery through `worker/lib/auth.js`
- `financial-deps`
- `dependabot-config`

`test/toolchain.mjs` runs as its own step in the same job. It checks that no
workflow overrides the action runtime. `test/workflow-guards.mjs` is not in
`npm test` yet: it is listed as deferred in `test/manifest.json` (#200).

On pull requests, Tests also prints the financial-dependency and integrity
review flag in its job summary (`scripts/financial-deps.mjs`).

## Exclusions and why

- **`assets/revolution/**` is not syntax-checked.** It is Slider Revolution
  5.4.8, which is vendored third-party code and is not edited in this
  repository. Every other tracked script is checked, including `test/*.cjs`
  and `validation/**`.
- **Dependency review is skipped on merge-queue commits.** A queue commit
  holds PRs that were each reviewed against their base. "CI verdict" requires
  this job's success on the head of each of them.
- **Whitespace is checked on the PR diff only.** The check does not fix
  whitespace in older files. Any line that a PR touches must be clean.
- **The added-lines pin step stays.** It gives a short, early message. The
  whole-tree step does not depend on the diff, and it is the step that
  enforces the pin policy.
- **Shellcheck findings below warning level do not fail.** Info and style
  findings, such as SC2015, are advisory.
- **`ubuntu-26.04` is declared to actionlint** (`.github/actionlint.yaml`).
  Its built-in label list is older than this hosted runner. The label was
  added only after a job in this repository ran on it.
- **Majors still on Node 20 are listed.** They are `PENDING_MAJORS` in
  `scripts/action-compat.mjs`, one entry per unit. Each list entry waits for
  its own update PR (`docs/action-updates.md`, "Major updates").
  The check fails if a listed major is no longer in use, and it fails for any
  other Node 20 release.
- **The Dependency review severity threshold is `high`.** Lower-severity
  advisories show in the review summary but do not fail the check. This is
  the current setting. Changing it is the designated owner's decision.
