# Runbook C: set `D1_SCHEMA_READY_THROUGH`, then turn on `--require`

> **Replaced by the evidence manifest (#550).** `deploy.yml` no longer reads
> `D1_SCHEMA_READY_THROUGH`. After migrating, follow "Evidence manifest" in
> `docs/release-publisher.md` §7: take a read-only dump, write
> `release/d1-evidence.json`, and merge it through a reviewed pull request.
> The steps below are kept for the record.


**Who runs it:** the designated owner. **Issues:** DeFiScoring/website#550,
DeFiScoring/website#82. Prepared 2026-12-19; the variable was **not** set and
the workflow was **not** changed.

## What the gate does today

`deploy.yml`'s `candidate` job (no token, no environment) runs:

```yaml
          node scripts/release-schema-gate.mjs --ready-through "$READY_THROUGH" --json "$RUNNER_TEMP/schema.json" --summary
```

with `READY_THROUGH: ${{ vars.D1_SCHEMA_READY_THROUGH }}`.

| Variable | Without `--require` (today) | With `--require` |
|---|---|---|
| empty or unset | `unattested`, exit 0: the deploy goes on | exit 1: no upload |
| lists every migration file in the candidate | `ready`, exit 0 | `ready`, exit 0 |
| misses a file, is malformed, or names a slot the tree lacks | `refused`, exit 1: no upload | the same |

So the variable alone already blocks a deploy whose migrations are not
attested. `--require` adds one thing: an **empty** (or deleted) variable
blocks too, instead of passing with a warning.

Every deploy so far is `unattested`. The latest uploads both log it:

- run 50480846079 (`dae6470f`, 2026-12-19 11:51 UTC), `candidate` job:
  `READY_THROUGH:` (empty), then "no D1_SCHEMA_READY_THROUGH attestation:
  schema readiness is not enforced for this release (50 migration file(s) in
  this candidate are unchecked)"; the release record has
  `--schema "unattested"`;
- run 50472584451 (`86bba510`, 2026-12-19 09:57 UTC): the same line.

## Proposed value

**`0001-0042,0045,0053-0056,0058-0060`**, valid **only after** runbook A has
applied every pending file, and only for `main` at `c5be8001` or a later
commit with no new migration file.

| Evidence | What it shows |
|---|---|
| `migrations/` at `c5be8001` | 50 files. Slots `0001`–`0042`, `0045`, `0053`–`0056`, `0058`–`0060`, one file each. |
| `docs/contract-index.json` (the slot ledger) | The same 50 slots have `status: main`. `0043`, `0044` and `0046`–`0052` are `planned` (no file yet). |
| `node scripts/release-schema-gate.mjs --ready-through '0001-0042,0045,0053-0056,0058-0060' --require` (offline, 2026-12-19) | `✅ D1 schema ready`, exit 0. |
| `--suggest` on a dump recording all 50 files (offline) | `"attestation": "0001-0042,0045,0053-0056,0058-0060"`, `"pending": []`. |
| Last read of production (2026-12-16, read-only; DeFiScoring/website#951; comment on DeFiScoring/website#82) | Ledger `0001`–`0013`, `0015`. `--suggest` on that dump gives `0001-0013,0015`. |
| GitHub Actions logs (runs above) | No workflow applies or lists remote migrations (`test/toolchain.mjs` forbids it), so **no run log records what production holds**. The logs only show the variable is empty. |

What **not** to set:

- `0001-0013,0015` (today's production, as of 2026-12-16): the gate would
  refuse every deploy, 36 files pending.
- `0060` (a high-water mark): refused as ambiguous; slots `0043`–`0044`,
  `0046`–`0052` and `0057` have no file.

**Confidence.** High that the value is right for the tree once A succeeds:
the gate itself computes it. **None** that it describes production today:
the newest production read is from 2026-12-16 and showed 36 files pending,
and no later evidence exists in the repository or in Actions logs. The value
is not to be set until A's step 5 prints it from a fresh dump.

**What the owner must check first (read-only):**

```bash
npx wrangler d1 migrations list defi_health --remote
```

It must print no pending migration. Then use the attestation that
`node scripts/release-schema-gate.mjs --suggest after-dump.json` prints
(runbook A, step 5). If it differs from the value above, the printed one wins.

## Preconditions

- [ ] Runbook A done; `migrations list --remote` shows nothing pending.
- [ ] `--suggest` printed the value and `"pending": []`.
- [ ] No open PR adding a migration is about to merge. Once the variable is
      set, a merge that adds `migrations/00NN_*.sql` publishes nothing until
      the owner applies that file and updates the variable. That is the
      intended behaviour; plan for it.

## 1. Set the variable (owner)

Before (read-only):

```bash
gh variable list --repo DeFiScoring/website
node scripts/release-schema-gate.mjs --ready-through '0001-0042,0045,0053-0056,0058-0060'
```

Expect no `D1_SCHEMA_READY_THROUGH` in the list, and `✅ D1 schema ready`.

Set it:

```bash
gh variable set D1_SCHEMA_READY_THROUGH --repo DeFiScoring/website --body '0001-0042,0045,0053-0056,0058-0060'
```

(Or Settings → Secrets and variables → Actions → Variables → New repository
variable.) It is a variable, not a secret.

After:

```bash
gh variable get D1_SCHEMA_READY_THROUGH --repo DeFiScoring/website
```

Then on the next `main` deploy, the `candidate` job log must show
`READY_THROUGH: 0001-0042,0045,0053-0056,0058-0060` and
`✅ D1 schema ready`, and the release record `schema` must read `ready`.

## 2. Turn on `--require` (a later repository PR)

Only after step 1 has produced at least one deploy with `ready`. This is a
one-line change to `.github/workflows/deploy.yml`, `candidate` job, step
"D1 schema readiness (owner attestation)":

```diff
-          node scripts/release-schema-gate.mjs --ready-through "$READY_THROUGH" --json "$RUNNER_TEMP/schema.json" --summary
+          node scripts/release-schema-gate.mjs --ready-through "$READY_THROUGH" --require --json "$RUNNER_TEMP/schema.json" --summary
```

Checked on 2026-12-19 in a scratch copy (reverted, not committed): with the
line changed, `test/release-record.mjs` 204/204, `test/workflow-guards.mjs`
91/91, `test/worker-release-contract.mjs` 101/101 and `test/toolchain.mjs`
90/90 pass. Locally, `--require` with an empty value exits 1, and with the
value above exits 0.

Known wording gap: with `--require` and an empty value, the job summary
heading still reads "not attested (not enforced)", although the exit code is
1. The reason line is correct ("no D1_SCHEMA_READY_THROUGH attestation and
--require is set").

Relation to the evidence manifest (DeFiScoring/website#550): the owner chose
a reviewed `release/d1-evidence.json` with a 24 h maximum age
(2026-12-16). `docs/handoffs/2026-12-17/S03-550-deploy.patch` replaces this
step with `--manifest release/d1-evidence.json --require`. If that patch
lands, it supersedes the slot-list variable and this `--require` change.
Do not do both in one PR.

## Evidence to capture

On DeFiScoring/website#550 and DeFiScoring/website#82: the `--suggest`
output, the `gh variable get` output, the first deploy run id whose
`candidate` log shows `✅ D1 schema ready`, and, for step 2, the PR number.

## Rollback

| Situation | Action |
|---|---|
| A deploy is refused because the value is wrong | Fix the value (`gh variable set …` again with the `--suggest` output). Do not delete it while `--require` is on: an empty value then blocks too. |
| The gate must be stopped from blocking (emergency) | Without `--require`: `gh variable delete D1_SCHEMA_READY_THROUGH --repo DeFiScoring/website` returns the gate to `unattested` (report only). With `--require`: revert the step 2 PR first, then delete the variable. Record the reason on DeFiScoring/website#550. |
| A production D1 restore to an earlier point | Re-take the dump, run `--suggest`, and set the variable to what production now holds, before the next deploy. |
