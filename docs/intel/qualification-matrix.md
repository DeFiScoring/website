# Evidence matrix for the 29 foundation issues

2026-12-27. Issues #1070 to #1074, #1076 to #1098 and #1166.

**No issue is closed by this page.** For all 29, the functional criterion holds
on synthetic data. For all 29, the criterion "independent review" is still open.

## Where the evidence is

| What | Where |
|---|---|
| Verdict on `main`, by a separate session | [DeFiScoring/website#1836](https://github.com/DeFiScoring/website/pull/1836) |
| Fixes for what it found | [#1830](https://github.com/DeFiScoring/website/pull/1830), [#1839](https://github.com/DeFiScoring/website/pull/1839) |
| Local commands | [#1819](https://github.com/DeFiScoring/website/pull/1819) and the pull request with this page |
| Everything combined | 97 of 97 suites pass, with these branches merged together |

The separate session is the same model family on the same GitHub account as the
authors. It is a check of the tooling, **not a review by a person**. It judged
`main` first, then these branches in a second round: no high or medium defect.
The small ones it found then are fixed; it did not check those last fixes.

## Matrix

**The functional criterion holds** for each row on synthetic data, once the pull
requests above are merged. Engineering that is still open is in the second table. **Review by a person is missing** for each row. The last two
columns say what else is missing; "—" means nothing.

| Issue | Subject | Suites | Hosted qualification | Owner |
|---|---|---|---|---|
| #1070 | Worker and bindings | `intel-resources`, `intel-infra` | First smoke message | Release bucket, staging |
| #1071 | Environment isolation | `intel-isolation` | Preflight in the protected environment | — |
| #1072 | Identities and secrets | `intel-identities`, secret scan | — | Keys, tokens, grants |
| #1073 | Deploy workflow | `intel-infra` | First gated deploy | D7 token, the hold |
| #1074 | Limits and shutdown | `intel-limits`, `intel-pipeline` | Stop and recovery on real Workers; budget alerts have no source of figures | D2 budget, D6, D8 |
| #1076 | Test records | `ci-intel-emit` | — | — |
| #1077 | Coverage records | `ci-intel-coverage` | — | — |
| #1078 | Failure capture | `intel-failures`, `intel-failure-fingerprint`, `intel-local-failures` | A real failed run | — |
| #1079 | Trusted collector | `intel-collector`, `intel-local-collect` | Live GitHub API and ingest | Collector environment, key, two variables |
| #1080 | Backfill | `intel-backfill`, `intel-local-backfill` | Live GitHub API | — |
| #1081 | Signed ingest | `intel-ingest`, `intel-pipeline` | Real route | Route, collector key |
| #1082 | Payload validation | `intel-validate` | — | — |
| #1083 | Redaction | `intel-redaction`, `ci-intel-emit` | — | — |
| #1084 | Quarantine | `intel-quarantine`, `intel-pipeline` | — | — |
| #1085 | Queue processing | `intel-queue`, `intel-pipeline` | Real Queues, D1 and R2 under load | D3, D4, D5 |
| #1086 | Request signatures | `intel-signature` | — | Keys |
| #1087 | D1 schema | `intel-d1-schema` | Migrations on the real database | Apply the schema |
| #1088 | Evidence storage | `intel-r2-cas` | Real R2 | — |
| #1089 | Master Register import | `intel-master-register`, `intel-local-register` | — | A real export; id column in Coverage Intelligence |
| #1090 | Crosswalk | `intel-crosswalk`, `intel-knowledge` | — | — |
| #1091 | Usage rights | `intel-rights`, `intel-knowledge` | — | A rights steward |
| #1092 | Backup and restore | `intel-backup`, `intel-local-backup`, `intel-local-chain` | Timed restore from the real account; no job backs up hosted data | Schedule, place for pin and heads |
| #1093 | Admission | `intel-admission`, `intel-knowledge` | — | — |
| #1094 | Reviewer authorization | `intel-reviewer-authz`, `intel-knowledge` | — | At least two people |
| #1095 | Signed releases | `intel-release-manifest`, `intel-channel-store`, `intel-local-release` | First hosted release | Release bucket and key |
| #1096 | Synchronization | `intel-sync`, `intel-release-worker`, `intel-local-sync` | Release Worker with a route and a quota | Client tokens, D8 |
| #1097 | Revocation | `intel-revocation`, `intel-local-chain` | A notice renewed at least every 48 h | Who issues notices |
| #1098 | Adversarial suite | `intel-adversarial`, `intel-negative-suite`, `intel-release-e2e` | — | — |
| #1166 | Reversible merges | `intel-crosswalk`, `intel-random-histories` | — | — |

**Engineering still open.** None of it is part of a functional criterion.

| Issue | What |
|---|---|
| #1074 | Budget alerts are computed by a function that nothing calls |
| #1078 | The capture command does not read job logs, so failures from real runs have no message and no fingerprint |
| #1081, #1095, #1096 | The ingest and release Workers have no deploy path, by design until the owner decides on routes |
| #1089 | A very large register is imported in one piece |
| #1090, #1166 | A name can be pending with no question to decide (below) |
| #1092 | No job backs up hosted data |

D1 to D8 are the decisions in [owner-readiness.md](owner-readiness.md).
`intel-random-histories` comes with the qualification record.

## What the owner can decide

**Who counts as an independent reviewer** (D1).

- **A person other than the author.** They read the qualification record, then
  the code of the issues they take, and leave an approving review or a comment
  on each issue. At least two people are needed later in any case, because
  nobody may approve their own submission (#1094).
- **A separate session counts.** Then the owner says so on the issues, and the
  record names it as that. The issues with "—" in both columns could close after
  the merges: #1076, #1077, #1082, #1083, #1084, #1090, #1093, #1098 and #1166.
  The others also list hosted or owner work. Whether that work belongs to the
  issue or to a later release gate is the owner's call.

## Known limits

- **Passages from code.** The secret check refuses many ordinary code passages
  as `high_entropy`: 107 of 238 passages of ten lines and 151 of 211 of thirty
  lines in one sample. It refuses too much, never too little.
- **Pending names.** In about one of 3,000 random histories a name is pending
  with no question to decide. Nothing is admitted on it. Splitting the merge that
  `open` lists asks again.
- **Hosted restore.** The restore command writes to a local workspace, not to
  hosted D1.
- **CI records.** A run over the collector's size limit loses the check names of
  its largest passed suites, never a failure or a count.
- **Not reachable from here.** The programme document and the Master Register in
  Google Drive, and any Cloudflare account.
