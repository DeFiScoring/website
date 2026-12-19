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
| The account is the inventory's intelligence account. Account mode must be `separate` until an owner decision records otherwise. | `wrong-account`, `account-mode-undecided` |
| No string anywhere in the config (value or key, env blocks included) equals a production identifier. The comparison is case-insensitive and ignores dashes, so look-alikes are caught. The deny-list is **read from the production `wrangler.jsonc` at check time**: account, Worker name, KV ids, D1 ids and names, R2, queues, services, routes and zones, including its env blocks. | `production-id` |
| The Worker name is the inventory's. | `wrong-name` |
| `workers_dev: false` and `preview_urls: false`, set explicitly (Wrangler infers `true` when they are left out). There are no routes, no custom domain and no crons. | `workers-dev`, `preview-urls`, `routes`, `crons` |
| The vars are exactly the inventory's. A secret-looking name (`*SECRET*`, `*TOKEN*`, `*_KEY`, …) is refused outright. | `unexpected-var`, `var-mismatch`, `missing-var`, `secret-var` |
| `main` and the D1 `migrations_dir` resolve inside `tools/intel/`. | `main-outside-intel`, `migrations-outside-intel` |
| An env block may use only an allowlisted environment name (`intel`). Each block is checked with the same rules. `--env` must also be allowlisted. | `unknown-environment` (and `unexpected-key` for an env block that sets `name`, `account_id` or `main`) |
| No import crosses between `tools/intel/` and `worker/`, and `tools/intel/` imports nothing else outside itself. | `cross-import`, `import-outside-intel` |
| The inventory itself names no production identifier. | `production-id` |
| **Preflight only:** no `UNPROVISIONED-` placeholder remains. | `placeholder` |

## Use

```bash
node scripts/intel-isolation-check.mjs
```

Config mode exits 0 on the committed config. Placeholders are allowed here, because it runs under local emulation.

```bash
node scripts/intel-isolation-check.mjs --preflight --env intel --json
```

This is the deploy preflight. Today it exits 1 by design: nothing has been provisioned, so every id is still a placeholder.

The exit codes are:
- `0`: clean;
- `1`: at least one problem, each printed as `code: path: detail`;
- `2`: a usage error (an unknown argument or an unreadable file). A usage error never counts as a pass.

The output names where the matching production value came from (for example `the production d1 HEALTH_DB id`), never the value itself.

### For INT-005 (deploy gate)

The isolated deploy workflow should run `--preflight --env <env>` **before** any `wrangler` command that talks to Cloudflare, and stop on a non-zero exit. The validator is pure, so the gate can also import `validate()` directly. This PR does not add or change any workflow or required check.

## Provisioning changes the allowlist, not the rules

When the designated owner approves provisioning, the real account id and D1 id are recorded in **both** `bindings.v1.json` and `tools/intel/infra/wrangler.jsonc`. The preflight then passes only if the two agree exactly, and if neither one matches anything in the production config.

## Limitations

- The checker reads files only. It cannot see dashboard-only settings, such as R2 public access, a custom domain added in the dashboard, or the scopes of an API token. Those are verified at provisioning (INT-004, INT-005).
- Look-alike detection covers case and dashes, plus substrings for identifiers of 12 or more characters. A short production name such as the Worker name is matched exactly, so a name that merely contains it, like `defiscoring-intel`, is allowed.
- The import scan is static. It sees `import`, `export … from`, `import()` and `require()` with string literals, and not computed specifiers.
