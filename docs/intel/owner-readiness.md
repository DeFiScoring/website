# Owner readiness checklist: running the intel pipeline

For the designated owner. As of 2026-12-26. Everything below is still undone
unless marked done. **Nothing in the repository does any of it automatically.**

What is finished: the code, its schema and its local tests
([pipeline.md](pipeline.md)). It ships with ingestion off, no route, and every
deploy refused.

What is missing for each issue is in
[qualification-matrix.md](qualification-matrix.md).

## 1. Decisions

| # | Decision | Why it matters | Recommendation |
|---|---|---|---|
| D1 | Who may close the INT issues? All reviews so far come from sessions on one GitHub account. | Most acceptance criteria are met; "independent review" is what remains. | State whether a separate session counts, or name a second person. |
| D2 | A budget for intel (#1074). | `spending.authorized` is `false`, and the only alert is account-wide. | Set an amount before the first deploy. |
| D3 | Queue retention: 4 days today, 14 in the contract. | Low risk now: the receipt or the D1 ledger keeps every unit of work after a message expires. | Keep 4 days and shorten the `dead-letter` class. |
| D4 | `max_retries`: 3 today, 20 suggested in [queue.md](queue.md). | The code now decides within 3 attempts and recovers lost messages itself. | Keep 3. |
| D5 | HTTP Push on both queues: is it on? | Anyone with a Queues-write token could add messages. The processor checks every message against quarantine and the collector's signature, so a forged one cannot create evidence, but it costs work. | Turn it off. |
| D6 | Expiry of quarantined objects (14 days). | The processor now removes them itself and records why. A plain R2 rule would remove objects without that record, and a backup would then report errors. | Confirm 14 days, and add no R2 rule. While the processor is `stopped`, nothing expires. |
| D7 | The deploy token can reach production resources on the shared account. | You accepted this risk on 2026-12-22 but did not authorise its use. | Replace it with the narrowest token available before the first deploy. |
| D8 | Requests an hour for a sync client: 120 in `limits.v1.json`. Nothing enforces it yet. | A client downloads one record per request, and a first sync downloads all of them. Over about 118 records it could not finish. Later syncs fetch only new records. | Before the release Worker gets a route, set it above the size of a full release (at most 5,000 records) and enforce it there. |

## 2. Before the first deploy (ingestion stays off)

- [ ] **Merge** the pipeline pull request.
- [ ] **Take a backup point.** The database is empty today; note the time.
- [ ] **Apply the schema**, from `main`, and check that it lists six migrations:

  ```bash
  npx --no-install wrangler d1 migrations apply intel-metadata-db --remote --config tools/intel/infra/wrangler.jsonc
  ```

- [ ] **Check that no environment file exists.** Wrangler reads `.env*` from the
  repository root and `.dev.vars*` from beside a config, and one line there can
  rename the Worker. Delete any such file, whatever its suffix, from the root and
  from `tools/intel/infra/`. The infra check and the preflight refuse them, on
  disk or in git. For one of your own, keep the values outside the repository.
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
  no `workers.dev` URL, four bindings (`INTEL_DB`, `INTEL_QUARANTINE`,
  `INTEL_EVIDENCE`, `INTEL_PROCESSING`), one queue consumer
  (`intel-work-queue`, with `intel-work-queue-dlq` for dead letters),
  `INTEL_INGEST_ENABLED` = `0` and `INTEL_INGEST_STATE` = `stopped`.
- [ ] **Smoke test.** Send `{"kind":"smoke","id":"first"}` to `intel-work-queue`
  as JSON. An empty object `smoke/first` appears in `intel-quarantine`.

## 3. Before ingestion is turned on

- [x] **Split the Worker** into ingest and processor (threat T17). Done in the
  repository.
- [x] **Remove `/healthz`.** Done.
- [ ] **Allow the ingest Worker to be deployed.** No deploy path accepts it
  today. Decide its route first; the deploy contract, gate and workflow then
  change together in one reviewed pull request.
- [ ] **Create the collector key pair** outside the repository:
  - the private key goes in the `intel-collector` GitHub environment;
  - the public key goes in the Worker secret `INTEL_COLLECTOR_VERIFY_KEYS` on
    **both** Workers. Without it the processor leaves all work waiting.

  Its window (`not_before` to `not_after`) may be at most 97 days: 90 plus 7 of
  overlap. With one longer entry the whole list is refused: ingest answers 503
  and the processor waits. Names and rotation rules:
  [identities.md](identities.md).
- [ ] **Add a trusted collector workflow.** Only an example exists
  (`docs/intel/collector.workflow.example.yml`). It must run on `main` and must
  not become a required check.
- [ ] **Give a reviewer a token**, if dead letters should be replayable: its
  SHA-256 goes in `INTEL_REVIEWER_TOKEN_HASHES` on `intel-engine`, and the
  `/review/` paths need a way in ([pipeline.md](pipeline.md)).
- [ ] **Name who may decide**, in the Worker secret `INTEL_REVIEWER_GRANTS`
  on `intel-engine`, never in the config: each person's roles or duties, who granted them, and until when. At least two people are needed,
  because nobody can approve their own submission. Nothing is granted today.
- [ ] **Schedule backups.** Your target is 24 h of loss at most and 4 h to
  restore. The library and rehearsal exist; no job runs them, and a restore from
  real D1 and R2 has never been timed.

## 4. Turning it on, and off

**There are two switches.** `intel-ingest` and `intel-engine` each have their
own `INTEL_INGEST_STATE`, and changing one does not change the other.
`INTEL_INGEST_ENABLED` matters on `intel-ingest` only. No code checks the order
of the steps or records who took them: write down the time, the reason and the
approver yourself.

**To turn on** (needs a reviewed change first: the deploy gate refuses a config
with ingestion on, and no deploy path accepts `intel-ingest`):

1. On `intel-engine`, set `INTEL_INGEST_STATE` to `drain`, then to `enabled`.
2. On `intel-ingest`, set `INTEL_INGEST_ENABLED` to `1` and
   `INTEL_INGEST_STATE` to `enabled`.
3. Send one real artifact. Expect a 202, then one `ei_evidence` row in state
   `staged`.

**To stop, set both Workers:**

1. On `intel-ingest`, set `INTEL_INGEST_STATE` to `stopped`. New batches get 503
   at once.
2. On `intel-engine`, set `INTEL_INGEST_STATE` to `stopped`. Queued work waits,
   reviews are refused, and nothing in quarantine expires.

How, fastest first. Each needs a signed-in person with the right to change the Workers.

- **Hold the queue.** This stops the processor taking work, and changes no Worker:

```bash
npx wrangler queues pause-delivery intel-work-queue
```

- **Set the value.** In the dashboard: Workers & Pages, the Worker, Settings,
  Variables, `INTEL_INGEST_STATE`, `stopped`, Deploy. Do it on both Workers.
- **Or deploy the checked-in configuration.** On `main` both files say
  `stopped`, so this stops a Worker as well. It also puts the code of the
  checkout there, so use a clean `main`. It is run by hand; the workflow
  refuses `intel-ingest`.

```bash
npx wrangler deploy --env="" --config tools/intel/infra/wrangler.ingest.jsonc
```

```bash
npx wrangler deploy --env="" --config tools/intel/infra/wrangler.jsonc
```

Then look: a submission must get 503, and both Workers
must show `stopped`. None of this has been tried against a real account.

Stopping only `intel-engine` leaves `intel-ingest` accepting batches until the
queue's limits turn them away. Stopping only `intel-ingest` leaves the processor
working through the queue.

**To resume:**

1. On `intel-engine`, set `INTEL_INGEST_STATE` to `drain`, then send one smoke
   message.
2. When the queue is empty and the dead letters are read, set `intel-engine` to
   `enabled`, and then `intel-ingest` to `enabled`.

**Before you use `wrangler rollback`:** it is not verified whether going back to
an older version also brings back that version's `INTEL_INGEST_STATE`. Assume it
does. After any rollback, look at the value on that Worker and set it again.

## 5. Not needed yet

Staging resources, the release bucket, and the reviewer and sync keys. They
belong to later issues (#1093 to #1097).
