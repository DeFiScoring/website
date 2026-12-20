# Intel infrastructure as code and isolated deployment (INT-005, #1073)

Status: **proposed**. Nothing described here is provisioned, and no deploy has
run. This covers the internal engineering-intelligence system only. It does not
change the production site (`wrangler.jsonc`, Worker `defiscoring`), its
workflows, its environments or its secrets.

Related: identities and secrets (`docs/intel/identities.md`, #1072); quotas,
retention and the kill switch (`docs/intel/limits-and-shutdown.md`, #1074).

## Files

| File | What it is |
|---|---|
| `tools/intel/infra/wrangler.jsonc` | The one intel config (INT-002, INT-004 names). The top level is `intel-production`: Worker `intel-ingest-endpoint`, D1 `intel-metadata-db` (`INTEL_DB`), R2 `intel-quarantine` (`INTEL_QUARANTINE`), `intel-artifact-store` (`INTEL_EVIDENCE`) and `intel-release-channel` (`INTEL_RELEASES`), queue `intel-work-queue` (`INTEL_PROCESSING`) with dead-letter queue `intel-work-queue-dlq`, and `INTEL_INGEST_STATE` = `stopped`. `env.intel-staging` holds the same bindings on the `-staging` resources. `routes: []`, no cron, `workers_dev: false`, `preview_urls: false`; the account id and D1 ids are `UNPROVISIONED-` placeholders. Both this check and INT-003's isolation check read it. |
| `tools/intel/infra/deploy.v1.json` | The deploy contract: Worker, config, environment `intel-production`, allowed event and ref, the credential and variable names, and the owner actions. Names only. |
| `tools/intel/infra/migrations/` | D1 migrations for `intel-metadata-db`: INT-019's schema (`tools/intel/contracts/d1-schema.v1.json`, table prefix `ei_`). |
| `tools/intel/worker/index.js` | The config's `main` (INT-002): ingestion gets 503 and queued work is retried. The ingestion endpoint is later work. |
| `tools/intel/lib/infra.mjs` | Config, migration and deploy-contract checks, and the deploy decision. Pure functions. |
| `scripts/intel-infra-check.mjs` | Runs the checks on this tree. |
| `scripts/intel-deploy-gate.mjs` | Allows or refuses a deploy. |
| `.github/workflows/intel-infrastructure.yml` | The isolated workflow: `validate` and `deploy`. |
| `test/intel-infra.mjs` | Tests for all of the above. |

All of it lives under `tools/intel/` (or is named `intel-*`). The Jekyll build
excludes `tools/` and `docs/`, and `scripts/publish-manifest.json` does not
list them, so neither site build publishes these files. No intel module
imports from `worker/`.

## What the infrastructure check enforces

`node scripts/intel-infra-check.mjs` exits 1 when any rule fails:

- Only these top-level keys are allowed: name, main, compatibility settings,
  `account_id`, `workers_dev`, `preview_urls`, `routes`, `triggers`, vars,
  D1, R2, queues, observability, limits and `env`. That rules out `route`,
  assets, a build command, service bindings and KV.
- `routes` is an empty array (`routes-not-empty`) and `triggers.crons` is
  empty (`crons-not-empty`). `account_id` is the intel account's placeholder
  until it is recorded; the production account id is refused like any other
  production id.
- Every `env` block is named after an intel environment other than
  `intel-production`, which is the top level (`env-not-intel`). Today that is
  `intel-staging`. An env block may not set `name`, `main`, `account_id`,
  `compatibility_date` or `env`, and passes every other rule here; its
  placeholders are listed apart (`intel-staging:d1:INTEL_DB`), because they
  do not block a production deploy.
- Every name maps to a resource class of the identity contract
  (`intel-<class>` or `intel-<class>-…`). Every binding starts with `INTEL_`.
- No name or id from the production `wrangler.jsonc` appears anywhere:
  Worker, database, bucket, queue, route, zone, account or namespace.
- `workers_dev` and `preview_urls` are explicitly `false`.
- `main` and `migrations_dir` resolve inside `tools/intel/`.
- Vars are `INTEL_` names with string values that do not look like a secret.
  The kill switch `INTEL_INGEST_STATE` ships `stopped`.
- Every queue consumer has a dead-letter queue and at most 10 retries.
- Migrations are read as SQL tokens, so a comment marker inside a string,
  a keyword inside a quoted name or a quoted name with a space cannot hide a
  statement or a target. Unreadable SQL (an unterminated string or comment)
  is refused (`sql-unreadable`).
  - They are named `NNNN_name.sql` and numbered from 0001 without a gap.
  - Every statement is one of `CREATE TABLE`, `CREATE [UNIQUE] INDEX … ON`,
    `ALTER TABLE … ADD/DROP`, `DROP TABLE/INDEX`, `INSERT/REPLACE INTO`,
    `UPDATE`, `DELETE FROM` or a guard trigger (`statement-not-allowed`).
  - A guard trigger is the one trigger form allowed, because INT-019's schema
    uses guards to keep its ledgers append-only. It is `CREATE TRIGGER
    trg_<prefix>… BEFORE INSERT|UPDATE|DELETE ON <prefix table>`, an optional
    `WHEN` over `OLD`/`NEW` columns and read-only subqueries of schema tables
    (no join to another table, no `WITH`, no write, only `COALESCE`, `MAX`,
    `MIN` and `COUNT`), and a body of exactly `BEGIN SELECT RAISE(ABORT,
    '…'); END`. `AFTER`, `INSTEAD OF`, `RAISE(IGNORE)` or `RAISE(FAIL)`, a
    second body statement, or a guard on any other table is refused
    (`trigger-not-guard`). A guard can only stop a change, never make one.
  - Outside a guard trigger, none of these words appears outside a string
    (`forbidden-statement`): `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM`,
    `TRIGGER`, `VIEW`, `RENAME`, `SELECT`, `WITH`, `TEMP`, `TEMPORARY`,
    `VIRTUAL`, `BEGIN`, `COMMIT`, `END`, `SAVEPOINT`, `RELEASE`, `REINDEX`,
    `ANALYZE`. That rules out views, renames, copying from another table and
    transactions.
  - No name is schema-qualified (`qualified-name`).
  - Every object created, indexed, altered, dropped, inserted into, updated,
    deleted from or referenced is a plain `<prefix>[a-z0-9_]+` name (indexes
    may add `idx_`, triggers `trg_`). The prefix is `table_prefix` from
    `tools/intel/contracts/d1-schema.v1.json` (`ei_`); the check's default is
    `intel_`;
  - no object shares a name with one created by the production `migrations/`.
    Production already has `intel_events` and `intel_daily_aggregates`, from
    the customer-facing market-intelligence feature. The two systems are
    unrelated, and the check keeps their names apart.
- The deploy contract:
  - it names an intel environment, never a production one;
  - its credential matches `^INTEL_[A-Z0-9_]+$`;
  - that credential is neither a production secret nor any intel identity's
    credential or verifier;
  - the credential is held as a GitHub environment secret of the deploy
    environment, rotates within 180 days and carries no value field.
  - its `config`, `migrations_dir`, `workflow` and `deploy_job` are exactly
    the paths `INTEL_DEPLOY_PATHS` pins in `tools/intel/lib/infra.mjs`
    (`config-not-pinned` and so on). The workflow gives wrangler the same
    config path, so the file the check and the gate read is the file wrangler
    deploys.
- `tools/intel/` holds no symlink (`symlink-in-intel`): path checks are
  lexical, and a link could point a checked path at production code.
- No `.env` or `.dev.vars` sits beside the config (`env-file-beside-config`):
  wrangler would read it.
- The Worker name equals the deploy contract's name. It is also the Worker
  that every `cloudflare-worker-secret` verifier in the identity contract names.

Placeholder ids (`UNPROVISIONED-…`, or the all-zero UUID) are not an error
here. They are listed as "not provisioned", and the deploy gate refuses them.

## The deploy path and why an unauthorized deploy is denied

**The authorization is the `intel-production` environment's protection, not
anything in this repository.** The owner sets two rules on GitHub (owner
actions below): required reviewers, who approve each deploy run, and a
deployment branch rule of `main` only. The branch rule matters because a
workflow file on any branch can name the `intel-production` environment and
leave the gate out; only the branch rule stops that run from getting the
environment's secret. The gate and its confirmation phrase guard against a
mistaken or altered dispatch. Neither is an approval.

A deploy needs every one of these. Each missing condition is refused with the
reason in brackets:

1. A manual `workflow_dispatch` (`wrong-event`). Pushes, pull requests
   (including from forks), schedules and `pull_request_target` never reach the
   deploy job. Its `if:` also requires the dispatch.
2. From `refs/heads/main` (`wrong-ref`): not a branch, tag or pull-request ref.
3. Approval in the `intel-production` GitHub environment. GitHub applies this
   before the job starts, once the owner has configured required reviewers
   and the main-only branch rule (owner action below).
4. The config path the job gives wrangler (`INTEL_DEPLOY_CONFIG`, set once at
   job level and used by both the gate and `wrangler deploy --config`) is the
   path the deploy contract names, and both equal the pinned path
   (`config-path-mismatch`).
5. The typed confirmation equal to
   `deploy intel-ingest-endpoint <sha256> <commit>`, where `<sha256>` is the
   digest of the exact config bytes and `<commit>` is the full 40-character
   SHA the run deploys (`GITHUB_SHA`) (`confirm-missing`, `confirm-mismatch`,
   `commit-unknown`). The commit binds the phrase to the Worker code and the
   migrations as well as the config. Print it for the main commit you will
   dispatch on:

   ```bash
   node scripts/intel-infra-check.mjs --confirm-phrase --commit <main SHA>
   ```

   A confirmation for an older config, another commit, another Worker, a bare
   "yes" or a different case is refused. Any new commit on main needs a new
   confirmation.
6. A config and migrations that pass the infrastructure check
   (`config-invalid`, `migrations-invalid`).
7. No placeholder id left (`placeholders-present`).
8. The `INTEL_CLOUDFLARE_DEPLOY_TOKEN` secret and the
   `INTEL_CLOUDFLARE_ACCOUNT_ID` variable both set in `intel-production`
   (`credential-missing`, `account-missing`). The gate reads only whether they
   are set. It prints reasons, never values.
9. **The deployment hold is cleared** (`deployment-held`). The contract
   carries `"deployment_hold": true`. Only a boolean `false` clears it. A
   missing hold, a string or a number refuses the deploy, and so does the
   contract validator. Provisioning resources never clears the hold. Only a
   reviewed pull request can, after every owner action below is done. **The
   hold is what refuses every deploy today**, together with the placeholder.
10. **The target account is separate from production**
    (`account-isolation-unverified`). The environment's
    `CLOUDFLARE_ACCOUNT_ID` must be a well-formed 32-hex account id that
    differs from the `account_id` in the production `./wrangler.jsonc`, in any
    letter case. If the intel config sets a real `account_id` (not
    `UNPROVISIONED-…`), it must be separate too and must equal the
    environment's. Otherwise Wrangler and the gate could be looking at
    different accounts. Neither id is ever printed. This check (from #1212)
    keeps a shared-account deploy refused even if the hold is cleared by
    mistake.

After the gate, and still before any Wrangler command, INT-003's isolation
preflight runs on the exact arguments the deploy step gives wrangler:

```bash
node scripts/intel-isolation-check.mjs --preflight -- deploy --config "$INTEL_DEPLOY_CONFIG" --message "$INTEL_DEPLOY_MESSAGE"
```

It refuses any flag that could change what is deployed (`--env`, `--name`,
`--route`, `--var`, `--keep-vars` and so on), a config other than this one,
and the Wrangler environment overrides `WRANGLER_CI_OVERRIDE_NAME`,
`CLOUDFLARE_ENV`, `WRANGLER_BUILD_CONDITIONS` and `WRANGLER_BUILD_PLATFORM`
(`deploy-env`). A test keeps the preflight's arguments equal to the deploy
step's. Details are in `docs/intel/isolation.md`.

The gate runs before any Wrangler command, and no step before it sees a
secret. The confirmation reaches the script through the step environment and
is never written into shell text.

If someone dispatches the workflow before the owner creates the environment,
GitHub creates `intel-production` with no protection rules. Even then the
environment holds no secret, and the config holds a placeholder id, so the
gate still refuses the deploy.

Like production, the workflow never writes remote D1 and never runs
`wrangler secret put`. The owner applies intel migrations and sets the
verifier secrets (`docs/intel/identities.md`).

## Validation (dry-run)

The `validate` job runs on pull requests that touch the intel files, and
before every deploy. It runs the infrastructure check, INT-003's isolation
check, the secret scan, the intel tests (including the isolation and resource
tests), and a dry-run with an empty token:

```bash
CLOUDFLARE_API_TOKEN="" WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy --dry-run --config tools/intel/infra/wrangler.jsonc --outdir "$(mktemp -d)"
```

The dry-run bundles the Worker and lists its bindings. It makes no Cloudflare
API call and needs no account.

The workflow is listed under `uncovered` in `.github/ci-verdict.json`. It is
path-filtered, so it cannot be a required check, and it gates no production
change.

## Changes to shared guard tests

Adding this workflow touched these shared files. Each existing assertion
still applies:

- `test/workflow-guards.mjs`:
  - `intel-infrastructure.yml:deploy` is added to the credentialed jobs, with
    environment `intel-production`;
  - the same step-env-only secret rule and credential-dropping checkout rule
    apply to it;
  - a new check limits the workflow to `INTEL_` secrets and variables, only
    in its dispatch-from-main job.
- `.github/ci-verdict.json` and `test/ci-verdict.mjs`: the workflow is listed
  as uncovered, and is added to the synthetic tree that the shape tests use.
- `docs/publishers.json`:
  - adds an `isolated` role and an `intel-infrastructure` row;
  - the row's status is `disabled`: it has never run and the gate refuses it;
  - the row serves no hostname;
  - the inventory's `as_of` moves to the date of that row.
- `test/publishers.mjs`: the #126 production prerequisites record check skips
  `intel-*.yml`. Those names are inventoried in `deploy.v1.json` and checked
  by `test/intel-infra.mjs`, so the dated production record stays as written.

## Owner actions (not done by this change)

These require the owner. None is authorized by this pull request.

1. **Decide the account.** The 2026-12-19 separate-account decision was
   superseded on 2026-12-20 by a shared-account choice, and a separate intel
   account has since been created. Record one final decision on #1073. The
   gate refuses the production account whatever is recorded (rule 10), so a
   shared-account deploy needs a reviewed change to this gate, not just a
   decision.
   **Where the account id lives:** this repository is public. Writing the id
   into `bindings.v1.json` or the config publishes it. The environment
   variable `INTEL_CLOUDFLARE_ACCOUNT_ID` is enough for the gate, and the
   config's `UNPROVISIONED-` placeholder defers to it.
2. **Create the environment.** Create the GitHub environment
   `intel-production` with required reviewers and a deployment branch rule of
   `main` only, before storing any secret in it. These two rules are the
   deploy authorization; without the branch rule, a workflow on any branch
   could use the environment's secret.
3. **Create the token.** Create `INTEL_CLOUDFLARE_DEPLOY_TOKEN` with Workers
   Scripts edit, D1 edit, Queues edit and Workers R2 Storage edit, **only on a
   separate intel account that holds no production resource**. On a shared
   account, Workers Scripts edit reaches the production Worker, so never
   create the token there. Store it as that environment's secret, and set the
   variable `INTEL_CLOUDFLARE_ACCOUNT_ID`.
4. **Provision.** Provision the D1 database, the two buckets and the two
   queues. Put the real D1 id in the config by pull request. The check then
   stops listing it as not provisioned.
5. **Migrate.** Apply the intel migrations:

   ```bash
   npx wrangler d1 migrations apply intel-metadata-db --remote --config tools/intel/infra/wrangler.jsonc
   ```

6. **Authorize spend.** Spending needs its own authorization
   (`tools/intel/contracts/limits.v1.json` has `spending.authorized: false`,
   #1074). A deploy is not a spending authorization.
7. **Clear the hold.** Set `deployment_hold` to `false` in
   `tools/intel/infra/deploy.v1.json`, only in a reviewed pull request after
   every action above is done.

## Rollback and shutdown

- `wrangler rollback <version-id> --config tools/intel/infra/wrangler.jsonc`
  restores an earlier version.
- Setting `INTEL_INGEST_STATE` to `stopped` halts ingestion. The procedure is
  in `docs/intel/limits-and-shutdown.md` (#1074).
- Deleting the intel Worker and resources does not touch production. They
  share no name, id, binding or credential with it.

## Limitations

- The ingestion endpoint is a placeholder. The Worker refuses every request.
- The tests check the GitHub environment's approval by its name in the
  workflow. Whether the environment has reviewers and the main-only branch
  rule is a repository setting that this repository cannot test; the owner
  confirms it on #1073 before storing the token.
- The D1 database is bound by id, and the token's account scope is what keeps
  the deploy off production. A separate Cloudflare account (owner action 1)
  makes that boundary hold even if a production id were mistyped; the check
  already refuses every production id it knows.
- wrangler 4.173.1 has no flag to turn off resource auto-creation. Every
  deploy is refused while a placeholder id remains, and the token's
  permissions bound what it could create.
- The dry-run proves that the config bundles and that its bindings parse. It
  does not prove that the resources exist.
