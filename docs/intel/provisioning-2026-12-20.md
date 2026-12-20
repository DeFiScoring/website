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

## Blockers and scope of this change

- INT-005's gated config `tools/intel/infra/wrangler.intel.jsonc` now has the
  provisioned D1 ID. Keep its ingestion kill switch stopped. Explicit
  deployment hold and separate-account proof prevent deploying to the
  shared account until a reviewed replacement policy exists.
- INT-002's independent `tools/intel/infra/wrangler.jsonc` and its inventory
  currently specify a different Worker, binding names, a third release bucket
  and staging resources. Leave their placeholders in place; those resources
  are **not** in this five-resource provisioning receipt.
- INT-005 points to `tools/intel/migrations/` (one synthetic schema migration
  using intel_ tables); INT-019/021 use `tools/intel/infra/migrations/` (three
  ei_ schema migrations including immutable-row triggers). Do not apply either
  until the authoritative migration path, schema, binding set and compatible
  validator are independently reconciled. Do not alter production migrations.
- Cloudflare supports individual Worker and R2 bucket policies; verify actual
  D1/Queue permissions and deploy compatibility without account-wide access.
  Do not create a privileged account-wide deployment token. No secrets in
  code or logs. If the required resource-specific permissions are unavailable,
  stop and agree an alternative workflow with the owner.
- Verify intel-production environment required reviewers, main-only branches,
  no bypass, and spending approval separately. Gated CI must remain held
  until a reviewed PR replaces the temporary separate-account enforcement.
- No intelligence Worker deployment, production change, or migration
  performed as part of this receipt.

Cloudflare reference: [Account-owned tokens](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/).
