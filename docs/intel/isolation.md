# Intelligence isolation: environment and binding allowlists

Issue: INT-003 (#1071). Status: **proposed**. Architecture: `docs/intel/architecture.md` (INT-001). Inventory: `docs/intel/resources.md` (INT-002).

| | |
|---|---|
| Validator (pure) | `tools/intel/isolation.mjs` (version `1`) |
| CLI and preflight | `scripts/intel-isolation-check.mjs` |
| Fixtures | `test/fixtures/intel-isolation/cases.json` |
| Test | `test/intel-isolation.mjs`, which implements NT-T13-a..c, NT-T14-a and NT-T15-a from `threats.v1.json` |

## What is enforced

Everything is denied by default. The config passes only if every rule below holds.

| Rule | Problem code |
|---|---|
| Only allowlisted top-level keys (`name`, `main`, `account_id`, `vars`, `d1_databases`, `r2_buckets`, `queues`, `routes`, `triggers`, …). Any other key, such as `kv_namespaces`, `ai`, `services`, `assets` or `tail_consumers`, is refused. | `unexpected-key` |
| The bindings are **exactly** the inventory's: same type, name, resource and D1 id, and the same DLQ, retries and batch size. | `unexpected-binding`, `missing-binding`, `binding-mismatch`, `forbidden-type` |
| The account matches the inventory's recorded mode. `shared` (owner decision 2026-12-22, shipped; accepted only with a dated decision naming it): the config and the inventory name no account id. `separate`: the config's account is the inventory's intelligence account. Any other mode is refused. | `wrong-account`, `account-mode-undecided`, `inventory` |
| No string anywhere in the config (value or key, env blocks included) equals a production identifier. The comparison is case-insensitive and ignores dashes, so look-alikes are caught. The deny-list is **read from the production `wrangler.jsonc` at check time**: account, Worker name, KV ids, D1 ids and names, R2, queues, services, routes and zones, including its env blocks. | `production-id` |
| The Worker name is the inventory's. | `wrong-name` |
| `workers_dev: false` and `preview_urls: false`, set explicitly (Wrangler infers `true` when they are left out). There are no routes, no custom domain and no crons. | `workers-dev`, `preview-urls`, `routes`, `crons` |
| The vars are exactly the inventory's. A secret-looking name (`*SECRET*`, `*TOKEN*`, `*_KEY`, …) is refused outright. | `unexpected-var`, `var-mismatch`, `missing-var`, `secret-var` |
| `main` and the D1 `migrations_dir` resolve inside `tools/intel/`. | `main-outside-intel`, `migrations-outside-intel` |
| The top level is `intel-production` and is checked and deployed **without** `--env`. The only env block allowed is `intel-staging`, checked with the same rules against its **own** resource names and ids from the inventory's `environment_resources`, so a staging block bound to a production resource, id or DLQ, or reporting another `INTEL_ENVIRONMENT`, is refused. `--env` must name an allowlisted env block. The inventory itself must rename every resource per environment, with no name shared between environments. | `unknown-environment`, `binding-mismatch`, `var-mismatch`, `inventory` (and `unexpected-key` for an env block that sets `name`, `account_id` or `main`) |
| The intelligence Worker's **resolved module graph** (esbuild, bundled as a deploy would, symlinks followed) contains only files under `tools/intel/` or `node_modules`, and the production `worker/index.js` graph contains nothing from `tools/intel/`. A fast regex scan of `tools/intel` and `worker/` (template literals and `.ts` included) runs as well, but the graph check is the one that can't be fooled. Other `tools/intel` code, such as CI tooling, may import repository helpers. | `cross-import`, `bundle-failed` |
| No symlink anywhere under `tools/intel/`, and `main` and the D1 `migrations_dir` must **really** resolve inside it (real path, not just the lexical path). | `symlink`, `main-outside-intel`, `migrations-outside-intel` |
| Each binding object carries only its known fields. `preview_database_id`, `remote`, `jurisdiction`, `retry_delay` and the like are refused. `routes` must be an empty array. | `unexpected-field`, `routes` |
| **Deploy command line** (`-- deploy …`): only `deploy --config <this config> [--env intel-staging] [--dry-run] [--outdir <dir>]`; production takes no `--env`. `--name`, `--route(s)`, `--domain(s)`, `--triggers`, `--schedule(s)`, `--var`, `--keep-vars`, `--compatibility-*` and any other flag would override the checked file, so they are refused. | `deploy-flag`, `deploy-command` |
| `compatibility_flags` and `observability` have exactly their one value (`PINNED` in `tools/intel/isolation.mjs`): bindings are not copied into `process.env`, and no log is stored or exported. An env block may leave them out, because it inherits them. | `not-pinned` |
| The inventory itself names no production identifier. | `production-id` |
| **Preflight only:** no `UNPROVISIONED-` placeholder remains in what the checked deploy uses: the shared top-level settings, plus the top-level bindings and vars (production) or the env block (`--env intel-staging`). | `placeholder` |

## Use

```bash
node scripts/intel-isolation-check.mjs
```

Config mode exits 0 on the committed config. Placeholders are allowed here, because it runs under local emulation.

```bash
node scripts/intel-isolation-check.mjs --preflight --json                        # intel-production
node scripts/intel-isolation-check.mjs --preflight --env intel-staging --json    # intel-staging
```

This is the deploy preflight. Today it exits 0 for `intel-production`, whose resources exist, and 1 for `intel-staging`, whose ids are still placeholders. Passing it is not permission to deploy: INT-005's gate still refuses (`deployment_hold`).

The exit codes are:
- `0`: clean;
- `1`: at least one problem, each printed as `code: path: detail`;
- `2`: a usage error (an unknown argument or an unreadable file). A usage error never counts as a pass.

The output names where the matching production value came from (for example `the production d1 HEALTH_DB id`), never the value itself.

### In INT-005's deploy workflow

`.github/workflows/intel-infrastructure.yml` runs this check and its tests in `validate`. In `deploy`, after INT-005's gate and before any `wrangler` command that talks to Cloudflare, it runs the preflight on the exact arguments the deploy step then gives wrangler (`INTEL_DEPLOY_ARGV`):

```bash
node scripts/intel-isolation-check.mjs --preflight --account-from-env -- deploy --config "$INTEL_DEPLOY_CONFIG"
```

A non-zero exit stops the job. `test/intel-infra.mjs` keeps the preflight's arguments equal to the deploy step's. A file-only preflight cannot see flags that override the file, which is why the command line itself is checked (independent review, finding 2).

In `-- deploy` mode the preflight also refuses the Wrangler variables that change what is deployed without a flag: `WRANGLER_CI_OVERRIDE_NAME`, `CLOUDFLARE_ENV`, `WRANGLER_BUILD_CONDITIONS` and `WRANGLER_BUILD_PLATFORM` (`deploy-env`).

The preflight refuses every file named `.env*` or `.dev.vars*` at the repository root or beside an intel config, whatever its suffix, on disk or tracked by git (`env-file`). Wrangler loads `.env`, `.env.local` and `.env.<env>` from the directory it runs in, so such a file could set those same variables, or the API address, after the check. A `wrangler.toml` or `wrangler.json` at the root takes no part when `--config` is given (tried with Wrangler 4.176), so it is not refused.

`--account-from-env` takes the deploy account from `CLOUDFLARE_ACCOUNT_ID`, which the workflow sets from the `intel-production` environment variable `INTEL_CLOUDFLARE_ACCOUNT_ID` (never a secret). The account id then stays out of this public repository (#1073): a placeholder `account_id` in the config and the inventory is resolved from it instead of being refused. The deploy account must be a 32-character hex id (`deploy-account`), and then, by account mode: in `shared` mode (shipped) it must equal the production account in any letter case, and the config names no `account_id`; in `separate` mode it must not be the production account, and must equal the config's `account_id` once a real one is recorded. The id is never printed.

The workflow deploys the top level (`intel-production`) only. A staging deploy would be `--preflight --env intel-staging -- deploy --config tools/intel/infra/wrangler.jsonc --env intel-staging`; no workflow runs it.

Wrangler is pinned by the lockfile and run with `npx --no-install`. Wrangler 4.173 prefers the config's `account_id` over `CLOUDFLARE_ACCOUNT_ID`, but that behaviour belongs to the version, so a Wrangler upgrade should re-check it. In shared-account mode the config names no `account_id`, so Wrangler uses `CLOUDFLARE_ACCOUNT_ID`, the account both checks verified. The API token reaches the production account's resources; that risk is accepted with the shared-account decision (docs/intel/infrastructure.md, Credential scope).

## Provisioning changes the allowlist, not the rules

When the designated owner approves provisioning, resource ids are recorded in **both** `bindings.v1.json` and `tools/intel/infra/wrangler.jsonc`. The preflight then passes only if the two agree exactly, and if neither one matches anything in the production config. The account id may instead stay in the deploy environment (`--account-from-env`, above).

## Limitations

- The checker reads files only. It cannot see dashboard-only settings, such as R2 public access, a custom domain added in the dashboard, or the scopes of an API token. Those are verified at provisioning (INT-004, INT-005).
- Look-alike detection covers case and dashes, plus substrings for identifiers of 12 or more characters. A short production name such as the Worker name is matched exactly, so a name that merely contains it is allowed. (The intelligence names use the `intel-` prefix and contain no production name.)
- The module-graph check sees what esbuild can resolve statically. A fully computed specifier (`import(x)`) isn't bundled at all, so it can't pull production code into the deploy, but the Worker could still fetch it at runtime only if it had a route to it, and it has none.
- The deny-list holds only what the production `wrangler.jsonc` contains. The `workers.dev` subdomain, zone ids and dashboard-only resources are not in it. A change that edits the root config also changes the deny-list in the same change; review of `wrangler.jsonc` and `tools/intel/contracts/` (for example through CODEOWNERS, an owner decision) closes that gap.
