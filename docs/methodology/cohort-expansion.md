---
title: Cohort expansion
version: 1.0.0
status: draft — gate values unset until the #169 baseline is measured (#170)
---

# Cohort expansion (version 1.0.0)

The ranked fungible cohort grows in stated steps. A step is allowed only when the previous step met **every** gate for a stated number of measured periods.

**Recorded decisions (owner, 15 Dec 2026):**
- **Steps.** The steps are **25 → 50 → 100** (`RECORDED_STEPS`). Growing past 100 needs a further recorded decision.
- **Period.** A step is allowed only after the current size met every gate for **7 consecutive daily snapshots** (`RECORDED_MIN_PERIODS`, `PERIOD = 'daily-snapshot'`). Only the latest 7, one per UTC day, are consulted.
- **Thresholds.** These stay unset until the #169 baseline is measured. Values are then proposed from that baseline for owner approval.

`evaluateStep` applies these decisions. It refuses for any of these reasons:
- `step-not-recorded`: the size is not a recorded step;
- `no-further-step`: the size is 100;
- `periods-not-consecutive`: a day is missing or duplicated in the window (including at its first UTC day);
- any reason from `evaluateGates`.

Code: `worker/lib/cohort-expansion.js` (`EXPANSION_VERSION = '1.0.0'`). Fixture: `test/cohort-expansion.mjs`.

## Gates

| Gate | Fails when the measured value is above |
|---|---|
| `freshness_p95_s` | the 95th-percentile observation age at snapshot time |
| `withheld_rate` | withheld rows ÷ eligible rows (exact, 6 dp, from the snapshot header) |
| `unexplained_rank_changes` | shadow-diff rank changes that inputs do not explain (#169) |
| `d1_rows_read`, `d1_rows_written`, `subrequests` | the per-snapshot cost ceiling (#114) |
| `period` | (minimum number of measured periods) |

**Every threshold is unset.** It will be filled in from the measured baseline and recorded here with its date. While any gate is unset, every step is refused with `gate-not-set`, and no default number is supplied. A metric that was not measured or cannot be represented faithfully (negative value, unsafe integer number, or withheld ratio outside [0, 1]) refuses the step (`not-measured`). It never passes. Thresholds must also be valid; invalid thresholds raise an error, rather than permitting expansion. Use decimal strings for exact values beyond JavaScript's safe integer range.

## At each step

1. **Re-run the selection procedure** (#169) at the new size by published snapshot. Withheld rows remain withheld at every size, with their reasons: licence-restricted, conflicting sources, under correction, unreconciled representation.
2. **Publish a cohort changelog** with these markers between the last snapshot of the previous step and the first of the new one:
   - `entered-cohort`: ranked now and not before.
   - `left-cohort`: ranked before and not now, with the row's reason.
   - `cohort-growth`: the subject's own inputs are unchanged, and its rank moved exactly by the entrants ranked above it (less any leavers above it). The move comes from cohort growth, not from the market.
   - `market-move`: the subject's own inputs changed.
   - `displaced`: the subject's own inputs are unchanged, but it was moved by other subjects' input changes.
3. **Publish coverage movement** (#167) for each step: entity and cap-weighted coverage, before and after, by cohort and chain.
4. **Report the cost.** Record the rows read and written and the subrequests per snapshot, and report them to #114. Persisting a snapshot costs one statement per row plus three. The fixture measured 155 statements for 152 rows at the 100 step.

## Rollback

The public "current" read can be pinned to the last snapshot that met its gates. It is the Worker variable `RANKING_CURRENT_SNAPSHOTS` (#166), a JSON object from cohort to snapshot id:

```json
{ "fungible": "<snapshot_id>" }
```

Unset, the newest snapshot is served. A value the Worker cannot read, or an unknown cohort name, answers 503 on every ranking read instead of serving the newest snapshot, which would undo the rollback in silence. A snapshot id that is not published answers "no ranking published". Setting the variable is an operator action (a deployment).
 Rolling back changes only that alias: every published snapshot, and its byte-identical snapshot-addressed response, stays as it was.

## Non-EVM assets

An asset on a chain without an adapter enters with identity and market data only. Its chain-specific facts are shown as `unknown`.
