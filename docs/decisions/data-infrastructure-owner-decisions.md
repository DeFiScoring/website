# Owner decisions for the data infrastructure and the lending pilot

**Status:** draft for the owner, 25 December 2026. **No decision is recorded here.** Recommendations are proposals.

The code for these topics is written and tested on synthetic data. What is missing is a decision, a production resource, or a week of real operation. This command shows where each topic stands:

```bash
node scripts/verification/operational-evidence.mjs
```

It reads the repository's records and files that an operator saved. It opens no connection. A topic with nothing filed says so and is never shown as met. It can't tell a real file from an invented one, so whoever files it vouches for it.

| Decision | Recommended | What it unblocks |
|---|---|---|
| [E1](#e1-freshness-budgets) Freshness budgets | B, after one recorded week | #146, #148 |
| [E2](#e2-late-data) Late data | A, publish a correction | #197 |
| [E3](#e3-provider-monitoring) Provider monitoring | B, public endpoints first | #201 |
| [E4](#e4-licensed-sources) Licensed sources | Keep the deferral, or reopen it for one source | #114, #195, #792, #794 |
| [E5](#e5-evidence-bucket) Evidence bucket | A, isolated environment first | #196 |
| [E6](#e6-data-plane-record) Data-plane record | Accept after E4 and E5 | #193 |
| [E7](#e7-cost-measurement) Cost measurement | Give the expected monthly reads | #203, #758 |
| [E8](#e8-recovery-targets) Recovery targets | A, set them before the rehearsal | #531 |
| [E9](#e9-recovery-fence) Recovery fence | Bind with the first restore rehearsal | #755 |

Nothing here approves spending. The recorded ceiling is $50 a month, and the 25 December assignment set it to zero for that work. **E5, E7, E8 and E9 need you to say which one applies.**

To answer, reply with the letters, for example: `E1 B, E2 A, E3 B`. E4, E7 and E8 also need the details listed under them.

## E1. Freshness budgets

How old may each kind of data be before we call it stale, or stop showing it? The eight budgets in [`freshness.md`](../data-contracts/freshness.md) were taken from settings in the code. None is measured.

| Option | What happens | Cost or risk |
|---|---|---|
| A. Approve the numbers as they are | They stop being provisional | Nobody has checked them against real runs |
| **B. Record one week, then approve** | The numbers are compared with real gaps and delays | One week |

**To record the week:** someone with the `health.read` role opens `GET /api/admin/health?view=baseline` after seven full days of runs and saves the response. Then run:

```bash
node scripts/verification/operational-evidence.mjs --baseline FILE
```

It refuses a short week, a missing day, and a day without a queue sample. It checks the days themselves, not the export's own `complete` flag. If the deployed release already contains #1388, the week may be available now. That has not been checked.

Ingestion is switched off (D11 in the [activation packet](source-activation-packet.md)), so supply gets no measurement yet.

## E2. Late data

An observation can arrive after the ranking for its period was published. It is always stored. What should happen to the published ranking?

| Option | What happens | Cost or risk |
|---|---|---|
| **A. Publish a correction** when the late value changes a result; otherwise keep it for the next one | Readers see what changed, and the first version stays readable | More corrections |
| B. Close each period at a cutoff | Later values only affect the next period | A known error can stay in the published ranking |

**Also needed:** the cutoff, in hours after the end of the period, and the longest period we will still correct. No row is marked late today, because #198 (below) decides which published record it is compared with.

## E3. Provider monitoring

The monitor checks whether data providers answer correctly. Nothing starts it.

| Option | What happens | Cost or risk |
|---|---|---|
| A. Leave it off | We learn of an outage from the product | |
| **B. Public endpoints first**, every 15 minutes | No credential needed | Uses the providers' free allowances |
| C. All providers | Full cover | Needs read-only keys and possibly paid plans |

**Also needed:** who is told when a source fails, and where.

## E4. Licensed sources

The [licence register](../data-contracts/source-licences.md) has ten sources, all `under_review`. None may be published, and the pilot needs at least one real source.

On 15 December you deferred this question (D01 in the [activation packet](source-activation-packet.md)). While that stands, no real source can be published, and D11 and D12 there stay open too.

**If you reopen it:** start with one price source and one source of chain data. For each one, we need:

- whether we may store the raw response, or only its hash;
- whether we may show it, export it, or serve it by API;
- the attribution text, the start and end dates, and who approved it.

The pilot also needs recorded history under a licence (#792). A licence for current prices may not include history.

## E5. Evidence bucket

Every published value must have its raw response stored first. The storage bucket does not exist, so nothing can be published through that path.

| Option | What happens | Cost or risk |
|---|---|---|
| **A. A bucket in an isolated environment, then production** | The path is proven away from production | Two buckets |
| B. Production only | Faster | The first real test is in production |
| C. Wait | | #196, #197 and the pilot stay blocked |

Prices and free allowances are in the [limits table](../architecture/data-plane.md). The binding stays out of the configuration until you say that the bucket exists.

**The check afterwards:** `evidenceCoverage()` (#1557) counts stored rows without a raw response. Save its result and run the command above with `--coverage FILE`. A table without rows does not count as covered.

## E6. Data-plane record

[`data-plane.md`](../architecture/data-plane.md) says `proposed`. Three questions in it are open: how long to keep each kind of data, the bucket (E5) and the licences (E4). Accept it once those are settled, or name what must change.

## E7. Cost measurement

The cost model has prices but no measured usage, so it says `not_computed`.

**Needed:** the expected number of public reads per month, and an isolated Cloudflare environment to measure in (#80). The pilot's gateway also has no price: 9 of its 21 meters are priced (#793).

## E8. Recovery targets

After a failure, how long may recovery take, and how much recent data may be lost? Nine of the ten kinds of data have no target.

| Option | What happens | Cost or risk |
|---|---|---|
| **A. Set targets for the three groups below, then rehearse** | The rehearsal can pass or fail | A target may prove too strict |
| B. Rehearse, then set targets from the result | | The first run can't fail, so it proves less |

| Group | Longest recovery | Most data lost |
|---|---|---|
| Accounts, billing, user settings, audit trail | | |
| Registry, published rankings, models, evidence | | |
| Observations and job state | | |

**Also needed:** the isolated environment, a bucket for the list of revoked credentials, and one restore of a real export. The local rehearsals prove the order of steps. Their timings are not evidence for these targets.

## E9. Recovery fence

The fence stops an old copy of the service from publishing after a restore. #1655 makes publication require it, but its control record is not connected in any environment. Connect it in the isolated environment and use it in the first restore rehearsal, before production.

## Other decisions these issues wait for

The pilot's own decisions, D01 to D13, are in the [activation packet](source-activation-packet.md). This table adds only what each issue still waits for.

| Issue | Decision or evidence needed |
|---|---|
| #124 | Which checks CI must require, and the tolerances |
| #144 | May "scans read stored observations" move to its own issue? |
| #198 | Which record is authoritative for the published ranking, and how old it may be |
| #202 | The architecture reviews at M1, M2 and M3 |
| #207, #213 | The connection and message limits to confirm |
| #212, #787 | A real test endpoint and its credential (D06 to D08) |
| #257, #788, #789 | An isolated Cloudflare environment; measured timings there |
| #259 | May a drained replica serve again without failback evidence? |
| #529 | Permission to open the import route |
| #754 | The oldest rating we may show |
| #758 | The values for the queue and priority rules |
| #759 | An exercise with people |
| #786 | The 15 gate answers (D05) |
| #790, #795 | Which markets and contract versions the pilot admits (D13 in the activation packet) |
| #796 | Evidence for each deployment, hub, spoke and hook |
| #712, #832 | An independent reviewer and a signature. The record stays `not_yet_decidable` |

Ethereum remains a candidate only. The other 24 networks stay blocked, and no network is admitted.
