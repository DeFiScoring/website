## Unreleased — Internal intelligence: binding inventory, separate Wrangler config and local smoke tests (#1070)

- `tools/intel/contracts/bindings.v1.json` lists the intelligence Worker's only bindings:
  - one D1 database;
  - three private R2 buckets (quarantine, evidence, releases);
  - one processing queue with a dead-letter queue.
- `tools/intel/infra/wrangler.jsonc` is a configuration separate from production, with placeholder ids and no routes, crons, workers.dev URL or secrets.
- `tools/intel/worker/index.js` is an inert skeleton: a health check, `/ingest` returning 503 until INT-013, and smoke-only queue handling.
- `test/intel-resources.mjs` checks the config against the inventory and runs the Worker under Miniflare, offline, covering D1, R2 isolation, create-only puts and DLQ delivery.
- Nothing is provisioned or deployed, and the production `wrangler.jsonc` is unchanged.
- Names aligned with INT-004 (independent review, finding 3):
  - the Worker is `intel-engine`, and every resource carries the `intel-` prefix and an INT-004 resource class (`intel-metadata-db`, `intel-quarantine`, `intel-artifact-store`, `intel-release-channel`, `intel-work-queue` and its DLQ);
  - environments are `intel-production` (top level, deployed without `--env`), `intel-staging` (env block on its own `-staging` resources) and `intel-local` (emulation only);
  - a cross-contract test checks the inventory against `identities.v1.json`.
- The Worker is no longer a skeleton: it holds the ingest and processor roles (#1081, #1085), with both switches still off. The smoke test now runs the bundled Worker and checks that its whole module graph stays inside `tools/intel`.
- The Worker is split in two (threat T17). `intel-ingest` holds only the quarantine bucket and the queue's producer; `intel-engine` keeps the database, the evidence and the queue consumer, and no longer answers `/ingest` or `/healthz`. The inventory names both. The ingest Worker has no route, and no deploy path accepts it.
- After an independent review: a batch whose bytes nobody signed no longer claims a part of a split artifact, and its sender is recorded as `unverified`. Objects are checked for size before they are read. The rule for what the exposed Worker may bind goes by its code and the resource names, not by labels, and a verifier secret may sit only on its own Worker.
