## Unreleased — Internal intelligence: environment isolation and binding allowlists (#1071)

- `tools/intel/isolation.mjs` validates the intelligence Wrangler config, denying by default:
  - the bindings must be exactly those in the inventory, and the account must be the intelligence account;
  - no production identifier may appear (look-alikes included), checked against a deny-list read from the production `wrangler.jsonc` at check time;
  - no route, workers.dev URL, cron or secret-looking var, and no environment outside the allowlist;
  - no import may cross between `tools/intel` and `worker/`.
- `scripts/intel-isolation-check.mjs --preflight` also refuses unprovisioned placeholders. It is the check INT-005's deploy gate runs.
- `test/intel-isolation.mjs` drives 40 fixture cases (37 negative). The negative cases cover production ids, unexpected bindings and the wrong account; the test also runs the CLI.
- No workflow or required check changes.
- Hardened after the independent review:
  - import isolation is checked on the resolved module graph (esbuild, symlinks followed), so template-literal, string-comment, `.ts` and symlink bypasses are caught;
  - symlinks under `tools/intel` are refused, and `main` and `migrations_dir` must really resolve inside it;
  - binding fields are allowlisted, and `routes` must be an empty array;
  - `-- deploy …` checks the exact deploy command line, refusing `--name`, `--route`, `--var` and other overrides.

  The threat matrix gains T17 to T20 (binding scope, signing-key custody, sync-client unpacking, supply chain) and NT-T14-b.
- Per-environment checks:
  - each env block is checked against its own resource names and ids, so a staging block bound to a production resource, id or DLQ is refused;
  - `--env intel-production` and an `env.intel-production` block are refused;
  - the preflight refuses placeholders only in what the checked deploy uses, so staging can be provisioned first.
- One intel config (owner decision): INT-005's `wrangler.intel.jsonc` and stub Worker are folded into `tools/intel/infra/wrangler.jsonc`, now Worker `intel-ingest-endpoint` with the kill switch `INTEL_INGEST_STATE=stopped`. `intel-infrastructure.yml` runs this check in `validate` and the `-- deploy` preflight on the deploy step's exact arguments; the preflight allows `--message` and refuses the Wrangler environment overrides (`deploy-env`).
