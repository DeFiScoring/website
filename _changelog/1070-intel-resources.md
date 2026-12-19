## Unreleased — Internal intelligence: binding inventory, separate Wrangler config and local smoke tests (#1070)

- `tools/intel/contracts/bindings.v1.json` lists the intelligence Worker's only bindings:
  - one D1 database;
  - three private R2 buckets (quarantine, evidence, releases);
  - one processing queue with a dead-letter queue.
- `tools/intel/infra/wrangler.jsonc` is a configuration separate from production, with placeholder ids and no routes, crons, workers.dev URL or secrets.
- `tools/intel/worker/index.js` is an inert skeleton: a health check, `/ingest` returning 503 until INT-013, and smoke-only queue handling.
- `test/intel-resources.mjs` checks the config against the inventory and runs the Worker under Miniflare, offline, covering D1, R2 isolation, create-only puts and DLQ delivery.
- Nothing is provisioned or deployed, and the production `wrangler.jsonc` is unchanged.
