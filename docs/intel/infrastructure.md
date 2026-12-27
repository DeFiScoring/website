# Intel infrastructure as code and isolated deployment (INT-005, #1073)

Status: **five resources provisioned; every deploy refused**. No deploy has
run. The [provisioning receipt](provisioning-2026-12-20.md) records what the
owner created on 2026-12-20. This covers the internal engineering-intelligence
system only. It does not change the production site (`wrangler.jsonc`, Worker
`defiscoring`), its workflows, its environments or its secrets.

Related: the Worker config and binding inventory (`docs/intel/resources.md`,
INT-002 #1070); the isolation validator (INT-003 #1071); identities and
secrets (`docs/intel/identities.md`, #1072); the D1 schema
(`docs/intel/d1-schema.md`, INT-019 #1087); quotas, retention and the kill
switch (`docs/intel/limits-and-shutdown.md`, #1074).

## One config, one schema, one deploy path

There is one deployable intelligence Wrangler config and one migrations
directory. The ingest Worker has a config of its own, `wrangler.ingest.jsonc`,
which is checked and built but accepted by no deploy path. The earlier INT-005 duplicates (a second config with its own
Worker name, a synthetic `intel_` migration and a 503 stub Worker) are
retired. The infrastructure check refuses a Wrangler config the
inventory does not name, or a second `.sql` directory under `tools/intel/`.

| File | What it is |
|---|---|
| `tools/intel/infra/wrangler.jsonc` | The Worker `intel-engine` (INT-002). Bindings: D1 `INTEL_DB` → `intel-metadata-db` (the owner-provisioned id), R2 `INTEL_QUARANTINE` → `intel-quarantine`, `INTEL_EVIDENCE` → `intel-artifact-store`, queue `INTEL_PROCESSING` → `intel-work-queue` with dead-letter queue `intel-work-queue-dlq`. `INTEL_INGEST_ENABLED` = `"0"` and `INTEL_INGEST_STATE` = `"stopped"`. No route, cron, workers.dev or preview URL. No `account_id`: the account is shared (owner decision 2026-12-22) and the deploy environment supplies it. An `intel-staging` block names staging resources, all unprovisioned. |
| `tools/intel/contracts/bindings.v1.json` | The INT-002 binding inventory the config must match exactly (INT-003). |
| `tools/intel/infra/migrations/` | The one D1 schema: the `ei_` tables, indexes and abort-only triggers of INT-019/INT-021 (`tools/intel/contracts/d1-schema.v1.json`). |
| `tools/intel/worker/index.js` | The processor Worker, shipped stopped: work messages are put back and reviews are refused. It has no `/ingest` (404); that is `tools/intel/worker/ingest.js`, which answers 503 while off ([pipeline.md](pipeline.md)). |
| `tools/intel/infra/deploy.v1.json` | The deploy contract: Worker, config, inventory, migrations directory, environment, allowed event and ref, the credential and variable names, the five provisioned resources, what is not provisioned, the owner actions, and `deployment_hold`. No credential value or account id. |
| `tools/intel/isolation.mjs` | INT-003: config validation against the inventory and the production config, the preflight, and the deploy command-line allowlist. |
| `tools/intel/lib/infra.mjs` | INT-005: the provisioned-resource allowlist, the migration rules, the deploy-contract check and the deploy decision. Pure functions. |
| `scripts/intel-infra-check.mjs` | Runs all of the above on this tree. |
| `scripts/intel-deploy-gate.mjs` | Allows or refuses a deploy. |
| `.github/workflows/intel-infrastructure.yml` | The isolated workflow: `validate` and `deploy`. |
| `test/intel-infra.mjs` | Tests for INT-005, including the local-emulation migration rehearsal. |

All of it lives under `tools/intel/` (or is named `intel-*`). The Jekyll build
excludes `tools/` and `docs/`, and `scripts/publish-manifest.json` does not
list them, so neither site build publishes these files. No intel module
imports from `worker/`.

## What the infrastructure check enforces

`node scripts/intel-infra-check.mjs` exits 1 when any rule fails.

- **The config (INT-003, config mode).**
  - It declares exactly the inventory's bindings, names, ids and vars.
  - No production name or id appears anywhere (look-alikes too).
  - It has no route, cron, workers.dev or preview URL, no unexpected key, and no secret-looking var.
  - `main` and `migrations_dir` stay inside `tools/intel/`.
  - The account mode is a recorded owner decision: `shared` (shipped, dated 2026-12-22), under which the config and inventory name no account id; or `separate`.
- **The deploy command line (INT-003 `deployArgsProblems`).** The workflow runs exactly `wrangler deploy --config tools/intel/infra/wrangler.jsonc`. No `--message`, `--route`, `--var` or any other flag can override the checked file.
- **The deploy contract.**
  - It names an intel environment, never a production one.
  - Its credential matches `^INTEL_[A-Z0-9_]+$`. It is neither a production secret nor any intel identity's credential or verifier. It is held as a GitHub environment secret of the deploy environment, rotates within 180 days and carries no value field.
  - `config`, `inventory`, `migrations_dir`, `workflow`, `deploy_job` and `worker` are exactly what `tools/intel/lib/infra.mjs` pins (`config-not-pinned` and so on).
  - `provisioned_resources` equals the five-resource list pinned in code (`provisioned-resources-not-pinned`). No provisioned resource is also listed as unprovisioned.
  - `deployment_hold` is an explicit boolean.
  - `account_mode` is `separate` or `shared` (`account-mode`).
- **One path.**
  - The D1 `migrations_dir` of every environment resolves to the contract's directory, and the schema contract names the same one.
  - There is no Wrangler config under `tools/intel/` that the inventory does not name, and no second `.sql` directory.
  - There is no symlink under `tools/intel/` (`symlink-in-intel`).
  - There is no `.env*` or `.dev.vars*` file, whatever its suffix, at the repository root (`env-file-at-root`) or beside an intel config (`env-file-beside-config`), on disk or tracked by git. Wrangler would load it after the checks, and it can rename the Worker.
  - Every `cloudflare-worker-secret` verifier in the identity contract is scoped to a Worker the inventory names or plans.
  - Every other config the inventory names passes INT-003 against its own entry. No deploy path accepts one.
- **The migrations.** They are read as SQL tokens, so a comment marker inside a string, a keyword inside a quoted name or a quoted name with a space cannot hide a statement. Only `*.sql` files count; the directory's README is not a migration.
  - Files are named `NNNN_name.sql` and numbered from 0001 without a gap.
  - Every statement is one of these: `CREATE TABLE`, `CREATE [UNIQUE] INDEX … ON`, `ALTER TABLE … ADD/DROP`, `DROP TABLE/INDEX`, `INSERT/REPLACE INTO`, `UPDATE`, `DELETE FROM`, or an integrity trigger.
  - An integrity trigger must have exactly this form:
    `CREATE TRIGGER [IF NOT EXISTS] trg_ei_… BEFORE INSERT|UPDATE|DELETE ON ei_… [FOR EACH ROW] [WHEN …] BEGIN SELECT RAISE(ABORT|FAIL|ROLLBACK, '…'); END`.
    Its body can only abort; it can never write. The `WHEN` condition may read only `ei_` tables. It may reference only `OLD.`, `NEW.` or `ei_…` columns, with no schema qualifier, CTE, table-valued function, comma join or JOIN to a non-`ei_` table.
  - Outside a trigger, these words are refused anywhere outside a string (`forbidden-statement`): `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM`, `TRIGGER`, `VIEW`, `RENAME`, `SELECT`, `WITH`, `TEMP`, `TEMPORARY`, `VIRTUAL`, `BEGIN`, `COMMIT`, `END`, `SAVEPOINT`, `RELEASE`, `REINDEX`, `ANALYZE` and `LOAD_EXTENSION`.
  - Names carry the schema prefix from `d1-schema.v1.json`: tables `ei_…`, indexes `idx_ei_…`, triggers `trg_ei_…` (`object-not-intel`). No name is schema-qualified (`qualified-name`).
  - No object shares a name with one created by the production `migrations/`. Production has unrelated `intel_events` and `intel_daily_aggregates` tables, from the customer-facing market-intelligence feature. This is why the retired `intel_` prefix was unsafe.

The check does not fail on what is still unprovisioned. It reports it, and
the deploy gate refuses it:
- the INT-003 preflight's placeholders (today: none at the deployed top level; the staging block's ids);
- any binding outside the provisioned allowlist (today: none; the release bucket was dropped on 2026-12-22).

## The provisioned allowlist

The owner provisioned exactly five resources (`INTEL_PROVISIONED` in
`tools/intel/lib/infra.mjs`, and `provisioned_resources` in the contract):

| Kind | Name | Id recorded |
|---|---|---|
| D1 | `intel-metadata-db` | `5f8fa64e-5d86-4162-8680-f03bcae79160` |
| R2 | `intel-quarantine` | — |
| R2 | `intel-artifact-store` | — |
| Queue | `intel-work-queue` | — |
| Queue (DLQ) | `intel-work-queue-dlq` | — |

Not provisioned, and not to be created under this contract:
- `intel-release-channel`, which the owner dropped from INT-002 on 2026-12-22 until releases are built (INT-027);
- every `-staging` resource.

The gate refuses a deploy unless the deployed top level binds exactly these
five, with the D1 id above (`resources-not-provisioned`). An alias, an extra
resource, a staging or production resource, a preview database or bucket, a
KV, service, Durable Object or asset binding, a route, cron or public URL all
fail it. The shipped config meets this condition since the release bucket was
dropped. Binding that bucket again needs provisioning, a reviewed allowlist
change and an owner decision.

## The deploy path and why every deploy is denied today

**The authorization is the `intel-production` environment's protection, not
anything in this repository.** The owner configured it on 2026-12-20 (#1073):
- required reviewers;
- a deployment branch rule of `main` only;
- no admin bypass.

The gate and its confirmation phrase guard against a mistaken or altered
dispatch. Neither is an approval.

A deploy needs every one of these. Each missing condition is refused with the
reason in brackets:

1. A manual `workflow_dispatch` (`wrong-event`).
2. From `refs/heads/main` (`wrong-ref`).
3. Approval in the `intel-production` GitHub environment (GitHub, before the job starts).
4. **The config path.** `INTEL_DEPLOY_CONFIG`, set once at job level and used by both the gate and `wrangler deploy --config`, must be the contract's pinned path (`config-path-mismatch`).
5. **The typed confirmation.** It must equal `deploy intel-engine <sha256> <commit>`, where `<sha256>` is the digest of the exact config bytes and `<commit>` is the full SHA the run deploys (`confirm-missing`, `confirm-mismatch`, `commit-unknown`). Print it with:

   ```bash
   node scripts/intel-infra-check.mjs --confirm-phrase --commit <main SHA>
   ```

6. The config and the migrations pass the check (`config-invalid`, `migrations-invalid`).
7. No placeholder is left (`placeholders-present`). In shared-account mode the config names no account, so today none is left at the deployed top level.
8. Exactly the five provisioned resources are bound (`resources-not-provisioned`). The shipped config meets this.
9. Both ingestion switches are off (`ingestion-not-stopped`). Enabling ingestion is a separate change.
10. The workflow's deploy command line passes INT-003's allowlist (`deploy-args-invalid`).
11. The `INTEL_CLOUDFLARE_DEPLOY_TOKEN` secret and the `INTEL_CLOUDFLARE_ACCOUNT_ID` variable are set (`credential-missing`, `account-missing`). The gate reads only whether they are set.
12. **The deployment hold is cleared** (`deployment-held`). `deployment_hold` is `true` in the contract; a missing or non-boolean value also refuses.
13. **The target account matches the recorded account mode** (`account-isolation-unverified`). The mode is `account_mode` in the contract.
    - `shared` (the owner's decision of 2026-12-22, shipped): `INTEL_CLOUDFLARE_ACCOUNT_ID` must be a well-formed 32-hex id equal, in any letter case, to the `account_id` in the production `./wrangler.jsonc`, so a typo or any other account is refused; and the intel config must set no `account_id`, so Wrangler deploys to exactly the account the gate checked. Isolation inside the account is the exact binding allowlist (INT-003), the production deny-list and the provisioned-resource allowlist (rule 8).
    - `separate` (kept for a later decision): the id must be well formed and differ from production's.
    - Anything else refuses.
14. **The contract and the inventory record the same account mode** (`account-mode-mismatch`). `account_mode` in `deploy.v1.json` must equal `account.mode` in `tools/intel/contracts/bindings.v1.json`, so changing the mode takes a reviewed edit to both. INT-003 accepts `shared` only with a dated owner decision naming it, and then refuses an `account_id` in the config or the inventory.

Conditions 12 and 13 are independent: each alone denies. The hold is not
relaxed by this change; clearing it needs a separately reviewed change and
owner approval.

After the gate, still before any Wrangler command, INT-003's isolation
preflight runs on the exact arguments the deploy step gives wrangler:
`node scripts/intel-isolation-check.mjs --preflight --account-from-env -- deploy --config "$INTEL_DEPLOY_CONFIG"`.
It refuses any flag or Wrangler variable (`CLOUDFLARE_ENV`,
`WRANGLER_CI_OVERRIDE_NAME`, `WRANGLER_BUILD_CONDITIONS`,
`WRANGLER_BUILD_PLATFORM`) that could override the checked config, and a
deploy account (the `INTEL_CLOUDFLARE_ACCOUNT_ID` variable, never a secret)
that is malformed or does not match the account mode (in shared mode, any
account other than production's). It holds no secret and prints
no id. Details are in `docs/intel/isolation.md`.

The gate runs before any Wrangler command, and no step before it sees a
secret. It prints reasons, never a credential or account value, and makes no
network call (`test/intel-infra.mjs` runs it under a network tripwire). Like
production, the workflow never writes remote D1 and never runs
`wrangler secret put`.

## Credential scope (researched 2026-12-20, verified 2026-12-22)

The owner created `INTEL_CLOUDFLARE_DEPLOY_TOKEN` on 2026-12-20 as an
account-level user token:
- Edit on Workers Scripts, D1, Queues and Workers R2 Storage;
- on the Default account, which is also the production account;
- no zone; all client IPs; expiry 2027-03-20.

It is stored in `intel-production`. **It is not authorized for deployment**:
on 2026-12-22 the owner decided to keep it and leave it unused (#1073). The
shared-account decision of the same day accepts its risk; it does not
authorize a deploy with it. An account-level token can reach every Worker,
database, bucket and queue in the account, including production's, and the
gate governs only this workflow, not other uses of the token. It is no
evidence of resource isolation. Nothing in this repository reads, uses,
rotates or revokes it; revocation is an owner decision.

What current Cloudflare documentation says about narrower credentials. The
first reading (2026-12-20) came through Cloudflare's documentation search,
with a truncated permission table. On 2026-12-22 the owner re-read the full
pages in a browser (read-only audit, linked from #1073) and confirmed it, with
the corrections below.

| Product | Resource-scoped token? | Source and limits |
|---|---|---|
| Workers | **Yes, per Worker**, on account-owned tokens: scope "Specified Workers", role Editor. | <https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/>, <https://developers.cloudflare.com/changelog/post/2026-09-15-granular-worker-permissions/>, <https://developers.cloudflare.com/workers/authorization/>. Creating a new Worker needs account-level Workers Admin. Custom Domains are not covered. `wrangler login` OAuth does not support it. The legacy "Workers Scripts Edit" permission (the owner's token) applies to all Workers. |
| D1 | **No.** Account-wide only (verified 2026-12-22). | <https://developers.cloudflare.com/fundamentals/api/reference/permissions/>: "The applicable scope of account permissions is com.cloudflare.api.account." D1 Read/Edit have no per-database scope. A per-Worker Editor may still bind an existing D1 database to its Worker; direct D1 access needs the account permission. |
| Queues | **No.** Account-wide only (verified 2026-12-22). | Same reference: Queues Read/Edit are account-scoped. **A per-Worker Editor cannot create a queue consumer**: the consumer-create endpoint accepts Workers Admin, Queues Write or Workers Scripts Write (<https://developers.cloudflare.com/api/queues/consumers/methods/create/>). |
| R2 | **Partial.** Object read/write can be limited to named buckets, through R2's S3-compatible API tokens only (verified 2026-12-22). | <https://developers.cloudflare.com/r2/api/tokens/>. A bucket-scoped token does not constrain a Worker's R2 bindings. Bucket administration, including lifecycle rules, needs account-wide Workers R2 Storage Write. |

Conclusion: **no token on the shared account can be limited to the five intel
resources.** Deploying a Worker whose D1 and R2 bindings already exist needs
only Editor on that Worker, but the intel config also declares a queue
consumer, which needs an account-wide permission. Applying remote D1
migrations and administering queues or buckets need account-wide permissions
too, and those reach production.

Two remaining defects need code beyond this change:
- Wrangler auto-provisions a bound resource that has no id. Version 4.173.1
  has no documented flag to turn that off.
- Cloudflare Organizations, which could hold several accounts under one
  administrator, are Enterprise-only.

### Options for the owner (option B decided 2026-12-22)

**A. Separate Cloudflare account (recommended).** The account boundary is
what Cloudflare documents as the isolation unit. Migration plan; every step is
the owner's and none is authorized here:

1. Decide, and record the decision on #1073.
2. In a new account, create `intel-metadata-db`, `intel-quarantine`,
   `intel-artifact-store`, `intel-work-queue` and `intel-work-queue-dlq`
   (r2.dev off, no custom domain, no producers or consumers).
3. A code PR records the new D1 id and account id. It adds the old Default
   account's resource ids to the deny-list and keeps `deployment_hold: true`.
4. Create an account-owned token in the new account and store it in
   `intel-production`. Use Specified Workers → `intel-engine` Editor where
   possible.
5. After independent review, the owner bootstraps the Worker and applies
   `tools/intel/infra/migrations/` by hand, never from CI.
6. Retire the Default-account resources and the existing token. Ask
   separately about revocation.
7. Lift the hold only by a separately approved change.

**B. Shared account, explicitly accepted residual risk. Decided by the owner on 2026-12-22.**
- Use an account-owned token with Specified Workers → `intel-engine` Editor.
  Creating the Worker the first time needs Workers Admin, so the owner would
  bootstrap it by hand.
- That token cannot create the queue consumer the config declares. The owner
  would create the consumer by hand, or the token would need an account-wide
  queue permission, which defeats the purpose.
- Optionally add an R2 S3-API token limited to the two buckets.
- The owner administers D1 and the queues by hand, as an accepted risk.
- The account-boundary denial is replaced by the shared-account rule (gate
  rules 13 and 14): exactly the production account, no account id in the
  repository, and the provisioned-resource allowlist. Proof of the token's
  scope is not something the gate can read; it is an owner action.

Option B is a weaker boundary than A. The gate side is implemented; the
narrower token, the manual D1 and queue administration and clearing the hold
remain owner actions, and the hold still refuses every deploy. The audit also
found an account-wide budget alert named "StudioOS" on the Default
account. The name suggests that the account serves more than DeFiScoring,
which the owner has not confirmed. If so, that strengthens option A.

## Provisioned state (owner audit, 2026-12-22)

Read-only, by the owner in a browser; no change was made. Dashboard URLs are
not reproduced because they carry account identifiers.

| Item | Observed | Contract or note |
|---|---|---|
| GitHub environments | `intel-production`, `intel-collector`, `intel-review`, `intel-release`: required reviewer guillaumelauzier, admin bypass off, deployment branches exactly `main`. Only `intel-production` holds a secret (`INTEL_CLOUDFLARE_DEPLOY_TOKEN`) and a variable (`INTEL_CLOUDFLARE_ACCOUNT_ID`). | As designed (#1072, #1073). |
| Deploys | No deployment to `intel-production`. All 58 retained runs of the intel workflow are pull requests. The deploy job was skipped in the first and latest runs; the audit did not open the runs between. | As designed. |
| Worker | No `intel-engine` Worker exists. | Not deployed. |
| Queues | `intel-work-queue` and `intel-work-queue-dlq`: retention 345600 s (4 days), delivery delay 0, no consumer. **Each shows one HTTP Push producer entry.** | The provisioning receipt said zero producers. HTTP Push lets any holder of a token with Queues write (including the kept deploy token) put messages on the queue, bypassing the Worker's ingestion switch. Nothing consumes them today. Whether the entry is a default display or an enabled producer is unverified. |
| Queue limits (docs) | Paid plan: retention 60 s to 14 days (1209600 s), default 4 days; retries default 3, max 100. Queues are on the free plan too since 2026-02-04 (24-hour fixed retention). | <https://developers.cloudflare.com/queues/platform/limits/>, <https://developers.cloudflare.com/queues/platform/pricing/>. The INT-006 14-day `dead-letter` class needs retention raised to 14 days, or a shorter class. |
| R2 buckets | `intel-quarantine`, `intel-artifact-store`: public dev URL off, no custom domain, no CORS. Each has only the default rule that aborts incomplete multipart uploads after 7 days. | The INT-006 `quarantine` (14 d) and `rejected` (7 d) classes are not enforced. Lifecycle rules support prefix filters and age in days (<https://developers.cloudflare.com/r2/buckets/object-lifecycles/>). |
| D1 | `intel-metadata-db`: 12.29 kB, 0 tables (no schema applied). Time Travel 30 days on the paid plan. | <https://developers.cloudflare.com/d1/reference/time-travel/>. |
| Plan and spend | Workers Paid. Account-wide billing cycle Dec 8–22: about $18, almost all Workers build minutes; the audit did not separate intel usage. One budget alert, $100, account-wide, named "StudioOS". | `spending.authorized` stays `false` (#1074). |

Owner decisions these findings raise (none taken here):
- whether the queues' HTTP Push producers are enabled, and if so whether to disable them;
- queue retention: raise to 14 days, or shorten the `dead-letter` class;
- R2 expiry rules for quarantine and rejected objects;
- an intel-specific budget; the only alert today is account-wide.

## Validation (dry-run and local emulation)

The `validate` job runs on pull requests that touch the intel files, and
before every deploy:
- the infrastructure check;
- the secret scan;
- the intel tests;
- a dry-run with an empty token:

```bash
CLOUDFLARE_API_TOKEN="" WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy --dry-run --config tools/intel/infra/wrangler.jsonc --outdir "$(mktemp -d)"
```

`test/intel-infra.mjs` also applies the schema with Wrangler's local D1
emulation (`--local --persist-to` a temporary directory):
- to an empty database;
- and on top of the prior schema (0001–0003, then the rest).

It then checks:
- that both runs reach the same `ei_` tables and `trg_ei_` triggers (the suite holds the counts);
- that an artifact row is immutable;
- uniqueness, CHECK constraints and foreign keys.

Nothing is applied to a remote database.

## Rollback and shutdown

- `wrangler rollback <version-id> --config tools/intel/infra/wrangler.jsonc`
  restores an earlier version. It is not verified whether that also restores the
  older `INTEL_INGEST_STATE`: check the value on the Worker after any rollback.
- Setting `INTEL_INGEST_STATE` to `stopped` on **both** `intel-ingest` and
  `intel-engine` halts the pipeline
  (`docs/intel/limits-and-shutdown.md`, #1074).
- Deleting the intel Worker and resources does not touch production
  resources. They share no name, id, binding or credential. In the shared
  account, however, they do share the account and its account-level
  permissions.

## Limitations

- The pipeline has only run locally. What must happen before it runs is in [owner-readiness.md](owner-readiness.md).
- The environment's protection rules are GitHub settings that this repository
  cannot test. The owner verified them in the browser on 2026-12-20 and again
  on 2026-12-22.
- The dry-run proves that the config bundles and that its bindings parse. It
  does not prove that the resources exist or what the token can reach.
