# Decision: isolated architecture for the internal engineering intelligence system

Decision: INT-001 (#1069). Status: **proposed, pending independent review**. Audited at `main` `0fb0165aaf98d613ad457df31551940f55f5dce2`.

Contracts:
- `tools/intel/contracts/threats.v1.json`: the threat matrix;
- `tools/intel/contracts/interfaces.v1.json`: the interface and dependency contract for INT-001 to INT-030.

Test: `test/intel-architecture.mjs`.

This is an **internal engineering intelligence system**. It is not a customer-facing AI feature. It reads the repository's own CI results, admits reviewed facts about the codebase, and publishes signed releases to engineers' local machines. It has:
- no route on `defiscoring.com`;
- no binding to any production resource;
- no access to customer data.

## Audit at the pinned commit

| Area | What exists on `main` | Consequence |
|---|---|---|
| Production Worker | `wrangler.jsonc`: one Worker `defiscoring` with routes on `defiscoring.com`, `workers_dev: true`, Workers AI, two KV namespaces, one D1 (`HEALTH_DB`), four crons. Secrets listed in `SECRETS.md`. | Every identifier in it is a production identifier. The intelligence config must contain none of them (INT-003 reads this file at check time; nothing is copied). |
| Data-plane record | `docs/architecture/data-plane.md` (#193): bindings by phase for the production Worker; R2 needs owner approval. `test/data-plane.mjs` fails if `wrangler.jsonc` gains an unlisted binding type. | Intelligence resources go in a **separate** config. The production config, its record and its test stay unchanged. |
| Preview isolation | `test/preview-isolation.mjs` (#80): production bindings need non-production counterparts. | The same pattern, applied to a different config: no shared resource. |
| Workload isolation | `worker/lib/workload-isolation.js`: lane budgets inside the production Worker. | A pattern only. Intelligence code does not import `worker/` (T15). |
| CI | `ci.yml` calls `tests.yml` and `security-quality.yml` behind a "CI verdict" job. `test/manifest.json` classifies every test. `test/lib/run-summary.mjs` emits `run-summary/1`. | CI is the **source**. Capture (INT-007 to INT-010) adds outputs and an artifact upload. It never changes a required check or a test outcome. |
| Intelligence issues | INT-001 to INT-030 (#1069 to #1098); nothing implemented. Claims on 2026-12-19: S01 holds INT-001 to INT-003, S02 holds INT-004 to INT-006, S03 holds INT-007 to INT-009. | Layout shared with S02 and S03: code and contracts under `tools/intel/`, docs under `docs/intel/`. Neither site build publishes either. |

## Data flow

```mermaid
flowchart LR
  subgraph GH[GitHub: untrusted source]
    A[GitHub Actions run<br/>tests.yml / ci.yml] -->|artifact upload| B[(Actions artifact)]
  end
  subgraph COL[Trusted collector: GitHub environment, protected branch]
    C[Collector<br/>workflow_run, no checkout of the run's code]
  end
  B -->|download, SHA-256| C
  C -->|signed upload: identity collector| D
  subgraph CF[Intelligence Cloudflare scope: no production binding]
    D[Ingest Worker<br/>auth, signature, replay, limits] -->|create-only| E[(R2 quarantine)]
    D -->|message| Q[[Queue processing]]
    Q -->|retries exhausted| DLQ[[Queue processing-dlq]]
    Q --> P[Processor<br/>validate, redact, classify]
    K{{Kill switch and quotas<br/>INT-006, fail closed}} -.->|refuse when on or unreadable| D
    P -->|metadata| M[(D1 intelligence)]
    P -->|content-addressed| V[(R2 evidence)]
    RG[Register export, crosswalks, usage rights<br/>INT-021 to INT-023] --> AD
    M --> AD[Independent admission<br/>reviewer, separation of duties]
    AD -->|signed manifest| R[(R2 releases)]
    V -->|admitted objects copied by the release identity| R
  end
  R -->|authenticated pull, verify signature and digests| L[Local sync client<br/>engineer machine]
```

The same flow in text, one hop per line:

1. **GitHub Actions** runs the existing workflows and uploads structured records as an artifact (INT-007 to INT-010). Every byte of it is untrusted.
2. **Trusted collector** (INT-011, INT-012):
   - runs from `workflow_run` on a trusted workflow path;
   - reads provenance from the GitHub API;
   - downloads the artifact and computes its SHA-256;
   - signs the upload with the `collector` identity.

   It never executes code from the run it collects.
3. **Authenticated Worker** (INT-013, INT-014, INT-018):
   - verifies the signature, timestamp, nonce and environment;
   - enforces payload limits;
   - writes the bytes create-only to **quarantine R2** (INT-016);
   - enqueues a message on **processing** (INT-017).
4. **Processor** (INT-015, INT-017, INT-019, INT-020):
   - validates the schema;
   - redacts and classifies;
   - writes metadata to **D1** and content-addressed evidence to **evidence R2**.

   Failures retry with bounds and then go to the **DLQ**.
5. **Independent admission** (INT-025, INT-026): a reviewer who is neither the submitter nor the processor moves a candidate to `admitted`, bound to its content digest. Register export, crosswalks and usage rights (INT-021 to INT-023) feed it.
6. **Signed releases** (INT-027): the `release` identity signs a versioned manifest listing object digests, written to **releases R2**.
7. **Local synchronization** (INT-028, INT-029):
   - authenticates read-only;
   - verifies the signature and each digest;
   - refuses rollback;
   - applies revocations first.

## Trust zones and identities

| Zone | Trust | Holds | Identity (INT-004 names) |
|---|---|---|---|
| GitHub Actions run | **untrusted**. PR code runs here. | artifacts | none (GITHUB_TOKEN, read-only) |
| Collector | trusted, on a protected branch | the upload credential | `collector` |
| Ingest Worker and quarantine | semi-trusted: authenticated but unvalidated bytes | quarantine objects | `collector` (write-only to ingest) |
| Processor, D1, evidence | trusted after validation | metadata, evidence | `processor` |
| Admission | trusted, human in the loop | decisions | `reviewer` (separate from `processor` and the submitter) |
| Releases | trusted, signed | manifests, released objects | `release` |
| Local client | **untrusted device**, verified data | a local copy of releases | `sync` (read-only, per client) |
| Owner actions | out of band | provisioning, the account decision, key ceremonies | the designated owner, verified enrollment (never an email alone) |

No identity is shared across zones. No intelligence identity holds a production secret, and no production identity is accepted by intelligence (T05).

## Data classes

| Class | Examples | May be stored in | May be released |
|---|---|---|---|
| `ci-public` | test ids, durations, pass or fail, workflow names | quarantine, D1, evidence | yes, after admission |
| `ci-internal` | log excerpts, coverage, failure fingerprints | quarantine, evidence | only as quoted evidence, after admission |
| `knowledge-candidate` | structured claims derived from CI records | D1 | no, until admitted |
| `admitted-knowledge` | reviewed, digest-bound items | D1, releases | yes |
| `restricted` | anything in which a secret was detected | quarantine only, until expiry | **never** |
| `customer-data` | wallet sessions, emails, billing, account rows | **nowhere**: refused at ingest | **never** |

## Resource isolation

| Resource | Intelligence | Production | Rule |
|---|---|---|---|
| Cloudflare account | shared (decided 2026-12-22; see the owner decision below) | the production account | the config names no account; the INT-003 preflight and INT-005 gate require the deploy account to be the production one, and the allowlists and deny-list hold the resources apart |
| Workers | `intel-engine` and `intel-ingest`, `workers_dev: false`, no routes, no crons | `defiscoring` | no shared name, route or domain |
| D1 | `INTEL_DB` → `intel-metadata-db` | `HEALTH_DB` | distinct database, own migrations directory, never the root `migrations/` |
| R2 | `INTEL_QUARANTINE`, `INTEL_EVIDENCE` → `intel-quarantine`, `intel-artifact-store`, both private; a release bucket (`INTEL_RELEASES`) is designed but not bound until INT-027 (owner decision 2026-12-22) | none today | no public bucket, no custom domain |
| Queues | `intel-work-queue`, `intel-work-queue-dlq` | none today | consumer only in the intelligence Worker |
| KV, AI, services | none | `PROFILE_CACHE`, `DEFI_CACHE`, `AI` | not allowed in the intelligence config |
| Code | `tools/intel/` | `worker/` | no import in either direction, checked on the resolved module graph (T15) |
| Config | `tools/intel/infra/wrangler.jsonc` and `wrangler.ingest.jsonc` beside it (INT-002) | `wrangler.jsonc` | the production config is not edited by this programme |
| Environments | `intel-production` (top level), `intel-staging` (env block, `-staging` resources), `intel-local` (emulation only) | `production`, Pages environments | INT-004 names: `intel-` prefix on every resource, no resource shared between environments |

### Decision: one Worker per role (T17)

Until 2026-12-23 one inert Worker held every binding. The independent review of #1069 (finding 1) pointed out that this undercuts the trust-zone separation once ingest is reachable. It is now split:

| Worker | Bindings | Status |
|---|---|---|
| **ingest**, `intel-ingest` | quarantine and the processing queue's producer only | built; no route and no deploy path |
| **processor**, `intel-engine` | the queue, quarantine, evidence and D1 | built; no route, under the deployment hold |
| **release**, `intel-release` | the release bucket only, written by the `release` identity | not built: the bucket is unbound until INT-027 |

`bindings.v1.json` names each Worker's bindings, and INT-003 checks each config against its own entry (threat T17, test NT-T17-a). The processor verifies the collector's signature again and does not rely on anything ingest claims ([pipeline.md](pipeline.md)).

### Owner decision: account (decided: shared account)

| Option | Isolation | Cost and operations |
|---|---|---|
| A. Separate Cloudflare account (recommended by the reviews) | Account-level. A leaked intelligence token cannot name a production resource. Billing and audit logs are separate. | A second account to administer, and its own plan for Queues and R2. |
| **B. Dedicated resources in the production account** | Resource-level only. API tokens must be scoped per resource, and a mis-scoped token reaches production. | One bill. Lower set-up cost. |

Status: **decided, option B (shared account)**, by the designated owner on 2026-12-22, superseding option A (decided 2026-12-19 in session `DFS-20261219-INT-S01`, recorded on #1069). The owner had provisioned the intel resources in the existing Default account on 2026-12-20 (#1073). The decision was given in session `DFS-20261219-INT-S17`, after the token risk below was stated.

Consequences:
- the intelligence resources are dedicated `intel-*` resources in the production site's account;
- INT-003 account mode is `shared`: the config and the inventory name no account id (this repository is public), and every production name and id in `./wrangler.jsonc` stays denied;
- the INT-003 preflight and INT-005's gate require the deploy environment's `INTEL_CLOUDFLARE_ACCOUNT_ID` to equal the production account, and the gate requires the deploy contract and the inventory to record the same mode;
- accepted risk: an account-level deploy token reaches production resources; Cloudflare offers per-Worker scoping but no per-database or per-queue scope (docs/intel/infrastructure.md, Credential scope);
- deploys still go only through INT-005's gated workflow, and its deployment hold stays until a separate, independently reviewed change clears it.

Option A remains implemented (mode `separate`). Returning to it needs a new recorded owner decision and a reviewed edit to both the inventory and the deploy contract.

## Failure modes

| Failure | Behaviour |
|---|---|
| Collector cannot verify provenance or digest | Nothing is uploaded; the CI run is unaffected. |
| Ingest Worker down or over quota | The collector retries later. CI is never blocked: intelligence is outside every required check. |
| Signature, replay or limit failure | Refused with a reason. Nothing is written to quarantine. |
| Processor failure | Bounded retries, then the DLQ. Other messages continue (T12). |
| Secret detected | The object is reclassed `restricted`, never processed, and expires. |
| D1 or R2 unavailable | Messages stay on the queue. Nothing is partially admitted. |
| Kill switch on, or its state unreadable | Ingestion refuses: fail closed (INT-006). |
| Bad release | The client keeps the previous verified release. A revocation rolls clients back (INT-029). |
| Isolation preflight fails | No deploy (INT-003 called by INT-005). |

## Ownership

| Area | INT issues | Session (2026-12-19 claims) |
|---|---|---|
| Architecture, resources, isolation | INT-001 to INT-003 | S01 |
| Identities, IaC, limits | INT-004 to INT-006 | S02 |
| CI schemas, instrumentation, coverage | INT-007 to INT-009 | S03 |
| Everything else | INT-010 to INT-030 | unclaimed at audit |
| Account decision, provisioning, key ceremonies, deploy approval | n/a | the designated owner |

## Interfaces and dependencies

`tools/intel/contracts/interfaces.v1.json` lists one entry for each of INT-001 to INT-030:
- its stage;
- `depends_on`, copied from the issue's Dependencies line;
- `provides`: the interfaces it publishes;
- `consumes`: interfaces from a direct dependency, or from INT-001.

The test checks that the graph is acyclic and that every consumed interface has a provider.

## Negative isolation tests (specified)

Each threat in `threats.v1.json` carries at least one negative test with an owner. The cross-environment tests NT-T13-a to NT-T13-c, NT-T14-a and NT-T15-a are owned by INT-003. None of them needs production access or a deployment: they run on the config files and on synthetic fixtures.

## Limitations

- The programme proposal document linked from the issues was not reachable from this session. This record is written from the issue texts and the repository at the pinned commit, and must be reconciled with that proposal during review.
- No quota, price or plan limit is stated here. Those come from INT-006 and the owner's plan.
- No secret, account id or resource id is recorded.
