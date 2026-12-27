# Intelligence resources: binding inventory, configuration and local emulation

Issue: INT-002 (#1070). Status: **five resources owner-provisioned 2026-12-20 (#1073); deployment refused.** Architecture: `docs/intel/architecture.md` (INT-001).

| | |
|---|---|
| Inventory | `tools/intel/contracts/bindings.v1.json` (`intel.bindings.v1`) |
| Wrangler configs | `tools/intel/infra/wrangler.jsonc` (processor) and `tools/intel/infra/wrangler.ingest.jsonc` (ingest), separate from the production `wrangler.jsonc` |
| Workers | `tools/intel/worker/index.js` (processor) and `tools/intel/worker/ingest.js` ([pipeline.md](pipeline.md)), shipped switched off |
| Local options | `tools/intel/lib/config.mjs`: `miniflareOptions()` derives the emulation from the config |
| D1 migrations | `tools/intel/infra/migrations/`, populated by INT-019 (#1087) |
| Test | `test/intel-resources.mjs` |
| Enforcement | INT-003 (#1071): `scripts/intel-isolation-check.mjs` |

## Binding inventory

Names follow INT-004 (`tools/intel/contracts/identities.v1.json`): every resource carries the `intel-` prefix and maps to one of its resource classes. The processor Worker is `intel-engine` and declares all of the table below. The ingest Worker is `intel-ingest` and declares only `INTEL_QUARANTINE` and `INTEL_PROCESSING` (`other_workers` in the inventory, threat T17).

| Binding | Type | Resource class | intel-production (top level) | intel-staging (`env.intel-staging`) | Purpose | Data classes |
|---|---|---|---|---|---|---|
| `INTEL_DB` | D1 | metadata-db | `intel-metadata-db` | `intel-metadata-db-staging` | Metadata, admission state and the evidence manifest (INT-019). | ci-public, knowledge-candidate, admitted-knowledge |
| `INTEL_QUARANTINE` | R2, private | quarantine | `intel-quarantine` | `intel-quarantine-staging` | Create-only landing zone for authenticated, unvalidated uploads (INT-016). | ci-public, ci-internal, restricted |
| `INTEL_EVIDENCE` | R2, private | artifact-store | `intel-artifact-store` | `intel-artifact-store-staging` | Validated, redacted, content-addressed evidence (INT-020). | ci-public, ci-internal |
| `INTEL_PROCESSING` | Queue producer | work-queue | `intel-work-queue` | `intel-work-queue-staging` | Messages from ingest to the processor (INT-017). | none (pointers only) |
| (consumer) | Queue consumer | work-queue | `intel-work-queue` → DLQ `intel-work-queue-dlq` | `intel-work-queue-staging` → DLQ `intel-work-queue-staging-dlq` | `max_retries` 3, `max_batch_size` 10. | none |

The release bucket (`INTEL_RELEASES` → `intel-release-channel`) is not bound. The owner dropped it on 2026-12-22 because nothing publishes releases yet. INT-027 needs it back, which takes provisioning, an INT-005 allowlist change and an independent review.

## Environments

| Environment | Where | `INTEL_ENVIRONMENT` | Deployed with |
|---|---|---|---|
| `intel-production` | top level of `tools/intel/infra/wrangler.jsonc` | `intel-production` | no `--env` |
| `intel-staging` | `env.intel-staging` block | `intel-staging` | `--env intel-staging` (Wrangler names the Worker `intel-engine-intel-staging`) |
| `intel-local` | Miniflare / `wrangler dev --local` only | `intel-local` (set by `miniflareOptions()`) | never deployed |

Wrangler inherits neither bindings nor vars into an env block, so `env.intel-staging` repeats all of them, on its own resources. The inventory's `environment_resources` maps each production resource to its staging name, and the checker refuses a staging block bound to any production resource or id.

The Worker also has:
- vars: `INTEL_ENVIRONMENT` (above), `INTEL_INGEST_ENABLED = "0"` and `INTEL_INGEST_STATE = "stopped"` (both off);
- no secrets (INT-004 owns the secret registry);
- no KV, Workers AI, service bindings, Durable Objects or static assets;
- no routes, custom domain, `workers.dev` URL, preview URLs or crons.

Every account and resource id is an `UNPROVISIONED-` placeholder, except the production D1 id. The owner provisioned `intel-metadata-db`, `intel-quarantine`, `intel-artifact-store`, `intel-work-queue` and `intel-work-queue-dlq` on 2026-12-20, and that id is recorded ([receipt](provisioning-2026-12-20.md)). No account id is recorded (shared account). Every staging resource is still unprovisioned, and INT-005's deploy gate refuses them.

## Local emulation (no account, no network)

The smoke test boots the Worker in workerd through Miniflare. It uses options derived from the config, so the binding set exercised is the one that would be deployed:

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-resources.mjs
```

For manual work:

```bash
WRANGLER_SEND_METRICS=false npx wrangler dev --local --config tools/intel/infra/wrangler.jsonc
```

To check that Wrangler accepts the config without uploading anything:

```bash
WRANGLER_SEND_METRICS=false npx wrangler deploy --dry-run --config tools/intel/infra/wrangler.jsonc --outdir "$(mktemp -d)"
```

`--dry-run` lists the four named bindings and three vars above; it does not list the queue consumer (add `--env intel-staging` for staging). Never run either command with `--remote`, and never run `wrangler deploy` without `--dry-run`. INT-005 owns the only deploy path.

## Provisioning (designated owner only)

The `intel-production` resources exist (2026-12-20, in the shared account). What is left before the pipeline runs is in [owner-readiness.md](owner-readiness.md). These steps apply to a further environment, such as staging, and need the designated owner's approval.

1. Confirm the account.
2. In that account, create one environment's resources, staging first, with exactly the names above:
   - the D1 database;
   - the two R2 buckets, with public access off and no custom domain;
   - the queue and its DLQ.
3. Record that environment's D1 id in **both** `tools/intel/contracts/bindings.v1.json` (`environment_resources.intel-staging.ids` or the top-level binding `id`) and `tools/intel/infra/wrangler.jsonc`, replacing the placeholder. They must match exactly. Never record the account id: the account is shared, the repository is public, and the deploy environment supplies it. The INT-003 preflight must pass: it refuses production ids, an account id in the config, extra bindings, a mismatch between the two files and any leftover placeholder.
   Staging can pass its preflight (`--env intel-staging`) while production is still unprovisioned: the preflight checks only what that deploy uses.
4. Deploy only through INT-005's gated workflow.

## Limitations

- With the shipped switches the processor handles only smoke messages, and ingest refuses everything.
- The local queue emulation retries immediately (`retryDelay: 0`). Remote retry delays and batch timeouts come from Cloudflare defaults, to be set by INT-017.
- The R2 `public: false` flag in the inventory is a declaration only: no Wrangler field expresses bucket public access, so the preflight cannot check it. Public access and custom domains are bucket settings in the account, verified by hand at provisioning time.
- Cost and quotas belong to INT-006. No plan or limit is assumed here.
