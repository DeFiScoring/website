# Release toolchain: Node and Wrangler

The deploy uses one toolchain, declared once and checked before upload (#130).

| What | Declared in | Read by |
|---|---|---|
| Node version | `package.json` → `engines.node` | every `actions/setup-node` step (`node-version-file: package.json`), `scripts/toolchain-check.mjs` |
| Wrangler version | `package-lock.json` → `node_modules/wrangler` | `npm ci`; the upload runs `npx --no-install wrangler deploy` |
| Engine enforcement | `.npmrc` → `engine-strict=true` | `npm ci` fails on `EBADENGINE` instead of warning |

`scripts/toolchain-check.mjs` runs in the deploy job after `npm ci` and before
the upload. It fails, with "nothing was published" in the job summary, when:

- the running Node is outside `engines.node` (`node-out-of-range`) or below the
  locked Wrangler's own `engines.node` (`node-below-cli`);
- `engines.node` admits a Node the locked Wrangler refuses (`declared-below-cli`);
- the installed or executable Wrangler is not the locked version (`cli-mismatch`,
  `cli-not-installed`).

`test/toolchain.mjs` (run in the Tests workflow and in the deploy `test` job)
pins those cases with fixtures — including the December 2026 state, Node 20 with
Wrangler 4.172.1 — and fails if any workflow declares its own `node-version`,
if deploy goes back to `cloudflare/wrangler-action`, or if the preflight is not
before the upload.

## Why it is shaped this way

In December 2026 a dependency update moved the lockfile from Wrangler 3.114.17
to 4.172.1, which requires Node >= 22.12. The deploy job still ran Node 20 (the
test job ran 22, and never invoked Wrangler, so it stayed green). The deploy
action probed the CLI, judged it incompatible and silently installed its own
default, Wrangler 3.90.0. That version does not read `wrangler.jsonc`, so the
upload failed with `Missing entry-point`. Nothing in the run said which CLI or
Node had been used.

## Upgrading Wrangler (especially a major)

1. Update `wrangler` in `package.json` / `package-lock.json` on a branch.
2. Read the new version's `engines.node` in the lockfile entry. If
   `engines.node` in `package.json` no longer fits inside it,
   `node test/toolchain.mjs` fails; raise `engines.node` in the same commit.
3. The PR's *Site build, deploy dry-run and browser checks* job (#131) runs
   the new CLI with no credential and fails on config warnings (`Unexpected
   fields …`), an unresolved entry point, a bundle error, a site-build error,
   or bindings / crons / compatibility settings that differ from
   `scripts/dryrun-expected.json`. Its job summary shows CLI, Node, bundle
   size and output digest; compare them with the previous version's.
4. Merge only with both green. Rollback: revert the lockfile and `engines.node`
   together, in one commit, and re-run the dry-run.

## Upgrading Node

Change `engines.node` in `package.json` only. Keep it bounded to one major
(`>=22.12.0 <23`) so the test and deploy jobs cannot resolve different majors.
`test/run.mjs` needs `node:sqlite` (Node >= 22.5).

## Changing bindings, crons or compatibility settings

`scripts/dryrun-expected.json` pins the binding names, cron triggers,
`compatibility_date` and `compatibility_flags`. Change it in the same PR as
`wrangler.jsonc`, so the change is visible in review; otherwise the dry-run
gate fails with `fail-config`.

## Local reproduction (no credentials, nothing uploaded)

```bash
npm ci
```

```bash
node scripts/toolchain-check.mjs
```

```bash
node scripts/check-dryrun.mjs --run --outdir /tmp/dryrun
```

This is the PR gate: it strips any Cloudflare credential from the environment,
runs `wrangler deploy --dry-run` with the lockfile CLI and prints the verdict.
`node test/dryrun.mjs --live` also runs the negative config fixtures.

The dry-run runs the Jekyll build from `wrangler.jsonc` (`build.command`), so
Ruby and `bundle install` are needed. On a healthy tree it prints the bindings
(`PROFILE_CACHE`, `DEFI_CACHE`, `HEALTH_DB`, `AI`, `ASSETS`) and ends with
`--dry-run: exiting now.` (exit 0).
