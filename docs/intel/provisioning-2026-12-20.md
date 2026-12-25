# Intelligence provisioning receipt — 2026-12-20

**Status: five empty intel resources created and verified; deployment blocked.**
Owner decision supersedes the separate-account decision recorded on #1069/#1167:
use the existing Default Cloudflare account, resource-level isolation only,
without modifying any production resources. The decision and receipt were
reported on [#1073](https://github.com/DeFiScoring/website/issues/1073#issuecomment-7892000780).
Account identifiers remain in protected environment settings, not source.

| Resource | Name | Identifier | Verified |
| --- | --- | --- | --- |
| D1 | intel-metadata-db | 5f8fa64e-5d86-4162-8680-f03bcae79160 | Created empty, no replication |
| R2 | intel-quarantine | bucket name | public r2.dev disabled, no custom domain |
| R2 | intel-artifact-store | bucket name | public r2.dev disabled, no custom domain |
| Queue | intel-work-queue | c877ade0bb474d50a15b878c007783e6 | zero producers and consumers |
| DLQ | intel-work-queue-dlq | 04f0a21b557f41b7a0fb48ed7295ded9 | zero producers and consumers |

Cloudflare creation requests succeeded; follow-up inventory compared against
the pre-provision inventory showed exactly these five additions and no
Worker changes. No secrets, migrations, scheduled triggers, public routes,
or Workflows were created. Both queues default to 345600 seconds retention;
INT-006 retention policy remains to be reviewed. Spend is not authorized.

## Correction: deployment credential (2026-12-20)

The receipt above said no secret was created. That was true when written, but
it is now out of date. Later the same day, the owner manually created an
account-level user token and saved it as the `intel-production` environment
secret `INTEL_CLOUDFLARE_DEPLOY_TOKEN`, with the variable
`INTEL_CLOUDFLARE_ACCOUNT_ID`. The token has Edit on Workers Scripts, D1,
Queues and Workers R2 Storage on the Default account.

**It is not authorized for deployment.** An account-level token reaches the
production resources in the same account, so it is not evidence of resource
isolation. The deployment hold and the independent account-boundary denial
both stay in force. Whether to revoke it is a separate owner decision.

The earlier statement "Cloudflare supports individual Worker and R2 bucket
policies" holds only partly:
- per-Worker scoping exists for account-owned tokens;
- R2 bucket scoping exists for S3-API object tokens only;
- no per-database D1 scope and no per-queue scope is documented.

Details, sources and options are in
[infrastructure.md, Credential scope](infrastructure.md#credential-scope-researched-2026-12-20).

## Reconciliation status

Reconciled by the stacked code-only amendment (INT-005 #1073), nothing
deployed or applied:
- **One config.** `tools/intel/infra/wrangler.jsonc` (INT-002, Worker
  `intel-engine`) is the only config and deploy path. It records the D1 id
  above, in the config and in the INT-002 inventory. `wrangler.intel.jsonc`
  is retired.
- **One schema.** `tools/intel/infra/migrations/` (INT-019/021, `ei_`) is the
  only migrations directory. The synthetic `tools/intel/migrations/`
  (`intel_` names, which collide in style with production's `intel_events`)
  is retired. The INT-005 checker now accepts the `ei_` schema and its
  abort-only triggers.
- **An exact allowlist.** The deploy gate refuses any binding outside the
  five resources above. The INT-002 config still binds the unprovisioned
  `intel-release-channel` bucket, so it is refused today. The account id and
  the staging resources remain placeholders.
- **Later (2026-12-22):** the owner chose the shared account and dropped the
  release bucket from the INT-002 config. See `infrastructure.md`.
- **Still open, for the owner (as of this receipt):**
  - account isolation (separate account recommended);
  - the token decision;
  - the release bucket and staging resources;
  - queue retention, quotas and spend (#1074).
  - Applying the schema remotely stays a manual, reviewed owner step.
- No intelligence Worker deployment, production change, or migration was
  performed as part of this receipt or its amendment.

Cloudflare reference: [Account-owned tokens](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/).
