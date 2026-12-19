# Runbook D: create the staging resources (DeFiScoring/website#80)

**Who runs it:** the designated owner (Cloudflare account). **Issue:**
DeFiScoring/website#80 (items 5 and 6, isolated preview environment). Also
unblocks the isolated-environment measurements in DeFiScoring/website#531 and
DeFiScoring/website#203. Prepared 2026-12-19; **nothing was created**.

## What is missing

`test/preview-isolation.mjs` lists today's gaps (`KNOWN_GAPS`,
`KNOWN_OTHER_GAPS`):

| Gap | Owner step |
|---|---|
| `d1_databases` | create a staging D1 database, apply migrations to it, post its id on DeFiScoring/website#80 |
| `kv_namespaces` | create staging KV namespaces for `PROFILE_CACHE` and `DEFI_CACHE`, post their ids on DeFiScoring/website#80 |
| `triggers.crons` | repository: `"triggers": { "crons": [] }` in `env.staging` (an env inherits the production crons otherwise) |
| `ai` | shared by nature; `env.staging` leaves out `ai` unless a preview needs it |
| `no_preview_env` | repository: add `env.staging` to `wrangler.jsonc` |
| `workers_dev` | owner decision: the `workers.dev` alias is the production Worker, not a staging host |

This runbook covers the owner's Cloudflare part. The `env.staging` block is a
follow-up repository PR that needs the ids created here.

## Preconditions

- [ ] `wrangler login` on the production account (resources are per
      account; staging lives beside production, isolated by id).
- [ ] A clean checkout of `main`.
- [ ] Decide the names. Proposed: D1 `defi_health_staging`; KV
      `defiscoring-staging-profile-cache` and
      `defiscoring-staging-defi-cache`. Every name contains `staging`, so
      a resource cannot be mistaken for a production one.
- [ ] Decide whether staging holds **only synthetic data**. Recommended: yes.
      Never import a production export into staging.

## 1. Before: read-only checks (owner)

```bash
npx wrangler d1 list
npx wrangler kv namespace list
```

Confirm no resource with a `staging` name exists yet (if one does, reuse it
only after checking it is empty and not bound by the production Worker).

## 2. Create (owner)

```bash
npx wrangler d1 create defi_health_staging
npx wrangler kv namespace create defiscoring-staging-profile-cache
npx wrangler kv namespace create defiscoring-staging-defi-cache
```

If wrangler offers to write the new binding into `wrangler.jsonc`, answer
**no**: the binding goes in `env.staging` through a reviewed PR, never at the
top level (a top-level binding is production).

Each command prints an id. Keep them for step 4. The ids are not secrets, but
these docs leave them out by rule; post them on DeFiScoring/website#80 or put them straight into
the PR.

## 3. After: read-only checks (owner)

```bash
npx wrangler d1 list
npx wrangler kv namespace list
```

Each new resource appears once. Its id differs from the production one
(`HEALTH_DB`, `PROFILE_CACHE`, `DEFI_CACHE` in `wrangler.jsonc`).

## 4. Repository PR (not the owner; after step 2)

Add to `wrangler.jsonc` (ids from step 2):

```jsonc
  "env": {
    "staging": {
      "workers_dev": true,
      "kv_namespaces": [
        { "binding": "PROFILE_CACHE", "id": "<staging profile-cache id>" },
        { "binding": "DEFI_CACHE", "id": "<staging defi-cache id>" }
      ],
      "d1_databases": [
        { "binding": "HEALTH_DB", "database_name": "defi_health_staging", "database_id": "<staging d1 id>", "migrations_dir": "migrations" }
      ],
      "triggers": { "crons": [] },
      "vars": { "...": "every top-level var, with staging values; vars are not inherited" }
    }
  }
```

No `routes` (a preview must never serve a production hostname), no `ai`,
`INGEST_ENABLED` `"0"`, and `ALLOWED_ORIGINS` set to the staging host only.
In the same PR, delete the closed entries from `KNOWN_GAPS` and
`KNOWN_OTHER_GAPS` (`d1_databases`, `kv_namespaces`, `triggers.crons`,
`no_preview_env`). `test/preview-isolation.mjs` fails on a stale gap, on a
reused production id and on inherited crons.

## 5. After the PR merges (owner)

Apply the schema to the staging database. This writes **staging** D1 only.
Check the `--env staging` flag twice before pressing enter:

```bash
npx wrangler d1 migrations list HEALTH_DB --env staging --remote
npx wrangler d1 migrations apply HEALTH_DB --env staging --remote
npx wrangler d1 migrations list HEALTH_DB --env staging --remote
```

Expect every file pending before, and none after. Then set the staging
secrets (non-production values; the list is in `SECRETS.md`) with
`npx wrangler secret put <NAME> --env staging`, and upload the staging Worker
with `npx wrangler deploy --env staging`. That creates the Worker
`defiscoring-staging` on its own `workers.dev` host.

## Evidence to capture

On DeFiScoring/website#80: the resource names created, a statement that each
id differs from production (not the ids themselves, if you prefer), the PR
number of step 4, the staging `migrations list` before and after, and the
staging host answering `/health`.

## Rollback

These are new resources; nothing in production changes.

| Situation | Action |
|---|---|
| Created by mistake, or a name is wrong | `npx wrangler d1 delete defi_health_staging`; `npx wrangler kv namespace delete --namespace-id <id>`. Check the name and id against step 2's output before confirming: the same commands delete production resources. |
| The staging Worker misbehaves | `npx wrangler delete --env staging` removes the `defiscoring-staging` Worker only. Check that the command names `defiscoring-staging` before confirming. |
| The step 4 PR is wrong | Revert it; the resources can stay unbound. |
