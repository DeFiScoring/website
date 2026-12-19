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
| `tools/intel/infra/wrangler.intel.jsonc` | The intel Worker `intel-ingest-endpoint` and its bindings: D1 `intel-metadata-db`, R2 `intel-quarantine` and `intel-artifact-store`, queue `intel-work-queue` with dead-letter queue `intel-work-queue-dlq`, and `INTEL_INGEST_STATE` = `stopped`. No route, `workers_dev: false`, `preview_urls: false`, no account id. |
| `tools/intel/infra/deploy.v1.json` | The deploy contract: Worker, config, environment `intel-production`, allowed event and ref, the credential and variable names, and the owner actions. Names only. |
| `tools/intel/migrations/` | D1 migrations for `intel-metadata-db`. |
| `tools/intel/worker/index.mjs` | A placeholder Worker: every request gets 503 and queued messages are retried. The ingestion endpoint is later work. |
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
  `workers_dev`, `preview_urls`, vars, D1, R2, queues, observability and
  limits. That rules out routes, `account_id`, assets, a build command,
  service bindings and KV.
- Every name maps to a resource class of the identity contract
  (`intel-<class>` or `intel-<class>-…`). Every binding starts with `INTEL_`.
- No name or id from the production `wrangler.jsonc` appears anywhere:
  Worker, database, bucket, queue, route, zone, account or namespace.
- `workers_dev` and `preview_urls` are explicitly `false`.
- `main` and `migrations_dir` resolve inside `tools/intel/`.
- Vars are `INTEL_` names with string values that do not look like a secret.
  The kill switch `INTEL_INGEST_STATE` ships `stopped`.
- Every queue consumer has a dead-letter queue and at most 10 retries.
- Migrations:
  - they are named `NNNN_name.sql` and numbered from 0001 without a gap;
  - there is no `ATTACH`, `DETACH`, `PRAGMA` or `VACUUM`;
  - every object created, indexed, altered, dropped, inserted into, updated,
    deleted from or referenced is an `intel_` object;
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
- The Worker name equals the deploy contract's name. It is also the Worker
  that every `cloudflare-worker-secret` verifier in the identity contract names.

Placeholder ids (`00000000-0000-0000-0000-000000000000`) are not an error
here. They are listed as "not provisioned", and the deploy gate refuses them.

## The deploy path and why an unauthorized deploy is denied

A deploy needs every one of these. Each missing condition is refused with the
reason in brackets:

1. A manual `workflow_dispatch` (`wrong-event`). Pushes, pull requests
   (including from forks), schedules and `pull_request_target` never reach the
   deploy job. Its `if:` also requires the dispatch.
2. From `refs/heads/main` (`wrong-ref`): not a branch, tag or pull-request ref.
3. Approval in the `intel-production` GitHub environment. GitHub applies this
   before the job starts, once the owner has configured required reviewers
   (owner action below).
4. The typed confirmation equal to `deploy intel-ingest-endpoint <sha256>`,
   where `<sha256>` is the digest of the exact config bytes on main
   (`confirm-missing`, `confirm-mismatch`). Print it with:

   ```bash
   node scripts/intel-infra-check.mjs --confirm-phrase
   ```

   A confirmation for an older config, another Worker, a bare "yes" or a
   different case is refused. Any change to the config needs a new
   confirmation.
5. A config and migrations that pass the infrastructure check
   (`config-invalid`, `migrations-invalid`).
6. No placeholder id left (`placeholders-present`). This is the condition
   that refuses every deploy today.
7. The `INTEL_CLOUDFLARE_DEPLOY_TOKEN` secret and the
   `INTEL_CLOUDFLARE_ACCOUNT_ID` variable both set in `intel-production`
   (`credential-missing`, `account-missing`). The gate reads only whether they
   are set. It prints reasons, never values.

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
before every deploy. It runs the infrastructure check, the secret scan, the
intel tests, and a dry-run with an empty token:

```bash
CLOUDFLARE_API_TOKEN="" WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy --dry-run --config tools/intel/infra/wrangler.intel.jsonc --outdir "$(mktemp -d)"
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

1. **Decide the account.** Choose a separate Cloudflare account for the intel
   system (recommended) or the production account. Record the decision on
   #1073.
2. **Create the environment.** Create the GitHub environment
   `intel-production` with required reviewers and a deployment branch rule of
   `main` only.
3. **Create the token.** Create `INTEL_CLOUDFLARE_DEPLOY_TOKEN` with Workers
   Scripts edit, D1 edit, Queues edit and Workers R2 Storage edit, on the
   intel account only. Store it as that environment's secret, and set the
   variable `INTEL_CLOUDFLARE_ACCOUNT_ID`.
4. **Provision.** Provision the D1 database, the two buckets and the two
   queues. Put the real D1 id in the config by pull request. The check then
   stops listing it as not provisioned.
5. **Migrate.** Apply the intel migrations:

   ```bash
   npx wrangler d1 migrations apply intel-metadata-db --remote --config tools/intel/infra/wrangler.intel.jsonc
   ```

6. **Authorize spend.** Spending needs its own authorization
   (`tools/intel/contracts/limits.v1.json` has `spending.authorized: false`,
   #1074). A deploy is not a spending authorization.

## Rollback and shutdown

- `wrangler rollback <version-id> --config tools/intel/infra/wrangler.intel.jsonc`
  restores an earlier version.
- Setting `INTEL_INGEST_STATE` to `stopped` halts ingestion. The procedure is
  in `docs/intel/limits-and-shutdown.md` (#1074).
- Deleting the intel Worker and resources does not touch production. They
  share no name, id, binding or credential with it.

## Limitations

- The ingestion endpoint is a placeholder. The Worker refuses every request.
- The tests check the GitHub environment's approval by its name in the
  workflow. Whether the environment has reviewers is a repository setting
  that this repository cannot test.
- The dry-run proves that the config bundles and that its bindings parse. It
  does not prove that the resources exist.
