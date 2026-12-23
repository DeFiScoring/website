# Owner readiness checklist: running the intel pipeline

For the designated owner. As of 2026-12-23. Everything below is still undone
unless marked done. **Nothing in the repository does any of it automatically.**

What is finished: the code, its schema and its local tests
([pipeline.md](pipeline.md)). It ships with ingestion off, no route, and every
deploy refused.

## 1. Decisions

| # | Decision | Why it matters | Recommendation |
|---|---|---|---|
| D1 | Who may close the INT issues? All reviews so far come from sessions on one GitHub account. | Most acceptance criteria are met; "independent review" is what remains. | State whether a separate session counts, or name a second person. |
| D2 | A budget for intel (#1074). | `spending.authorized` is `false`, and the only alert is account-wide. | Set an amount before the first deploy. |
| D3 | Queue retention: 4 days today, 14 in the contract. | Low risk now: the D1 ledger keeps every unit of work after a message expires. | Keep 4 days and shorten the `dead-letter` class. |
| D4 | `max_retries`: 3 today, 20 suggested in [queue.md](queue.md). | The code now decides within 3 attempts and recovers lost messages itself. | Keep 3. |
| D5 | HTTP Push on both queues: is it on? | Anyone with a Queues-write token could add messages. The processor checks every message against quarantine, so a forged one cannot create evidence, but it costs work. | Turn it off. |
| D6 | Expiry of quarantined objects (14 days). | A plain R2 rule would remove objects whose rows stay, and could remove one not yet processed. | Do not add the rule yet; have the retention job built first. |
| D7 | The deploy token can reach production resources on the shared account. | You accepted this risk on 2026-12-22 but did not authorise its use. | Replace it with the narrowest token available before the first deploy. |

## 2. Before the first deploy (ingestion stays off)

- [ ] **Merge** the pipeline pull request after an independent review.
- [ ] **Take a backup point.** The database is empty today; note the time.
- [ ] **Apply the schema**, from `main`, and check that it lists four migrations:

  ```bash
  npx --no-install wrangler d1 migrations apply intel-metadata-db --remote --config tools/intel/infra/wrangler.jsonc
  ```

- [ ] **Clear the deployment hold.** Set `deployment_hold` to `false` in the
  deploy contract (`tools/intel/infra/deploy.v1.json`) through its own reviewed
  pull request.
- [ ] **Deploy** by running the *Intel infrastructure* workflow from `main` and
  approving the `intel-production` environment. The phrase it asks for comes
  from:

  ```bash
  node scripts/intel-infra-check.mjs --confirm-phrase --commit <main SHA>
  ```

- [ ] **Check the deployment.** In the dashboard, `intel-engine` has no route,
  no `workers.dev` URL, five bindings, `INTEL_INGEST_ENABLED` = `0` and
  `INTEL_INGEST_STATE` = `stopped`.
- [ ] **Smoke test.** Send `{"kind":"smoke","id":"first"}` to `intel-work-queue`
  as JSON. An empty object `smoke/first` appears in `intel-quarantine`.

## 3. Before ingestion is turned on

- [ ] **Split the Worker** into ingest and processor Workers (threat T17). This
  is engineering work and has not started; the binding contract and the
  isolation check change with it.
- [ ] **Remove or protect `/healthz`.**
- [ ] **Create the collector key pair** outside the repository:
  - the private key goes in the `intel-collector` GitHub environment;
  - the public key goes in the Worker secret `INTEL_COLLECTOR_VERIFY_KEYS`.

  Names and rotation rules: [identities.md](identities.md).
- [ ] **Add a trusted collector workflow.** Only an example exists
  (`docs/intel/collector.workflow.example.yml`). It must run on `main` and must
  not become a required check.
- [ ] **Give ingest a route**, through its own reviewed change.
- [ ] **Schedule backups.** Your target is 24 h of loss at most and 4 h to
  restore. The library and rehearsal exist; no job runs them, and a restore from
  real D1 and R2 has never been timed.

## 4. Turning it on, and off

1. Set `INTEL_INGEST_ENABLED` to `1` and `INTEL_INGEST_STATE` to `drain`, then
   to `enabled`. The deploy gate refuses a config with ingestion on, so this
   needs a reviewed change to the gate too.
2. Send one real artifact. Expect a 202, then one `ei_evidence` row in state
   `staged`.
3. **To stop:** set `INTEL_INGEST_STATE` to `stopped`. New batches get 503 at
   once, and queued work waits.
4. **To resume:** go through `drain`, then send one smoke message.

## 5. Not needed yet

Staging resources, the release bucket, and the reviewer and sync keys. They
belong to later issues (#1093 to #1097).
