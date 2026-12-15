# Stored score rows: classes and options for decision 7 (#590)

Status: owner decision recorded 15 December 2026 (#590). Current-score readers
withhold an unversioned row only when all four legacy source flags explicitly
say `real: false`. They show the unscored state and do not fall back to an
older versioned row. Missing flags alone, corrupt blobs and legacy rows with
observed signals retain their existing behavior. Classification runs on read;
no migration, row rewrite, deletion or retention exception is introduced.

`worker/lib/legacy-row-class.js` supplies the shared `holdBackCurrentScore`
rule. Badge, card, share page, explanations, watched-wallet list and alert
scan all apply it before presenting a number, replaying an explanation or
advancing an alert reference. History and account exports remain evidence
of the original scans. Re-score scheduling uses timestamps only to select
work; it does not present an old score as current. Retention stays unchanged.

The count query below is diagnostic: `legacy_unobserved` includes missing
flags as well as explicit false flags, so that class is an upper bound on
held rows. Production aggregate counts were collected read-only on 15 December 2026 and recorded on #590; no stored row matched the selected holdback rule.
Fixtures are synthetic (`test/fixtures/legacy-rows.json`); their counts are
checked by `test/legacy-row-class.mjs`.

## Row classes (`ROW_CLASS_VERSION` 1)

| Class | Meaning, from the row alone | Example |
|---|---|---|
| `versioned` | `source_json.model` is `YYYY.MM`: written by the current engine (`persistWalletScore`) | any row written since #173 |
| `legacy_observed` | legacy signals blob; every source answered and at least one found something | an active wallet scored before #173 |
| `legacy_nothing_found` | legacy signals blob; every source answered and all were empty (no Aave position, 0 LP NFTs, 0 votes, no first transaction) | the #173 empty wallet, 520 · Poor |
| `legacy_partly_unobserved` | legacy signals blob; at least one source did not answer and at least one did | a partial outage |
| `legacy_unobserved` | legacy signals blob; no source answered | the #551/#590 outage row, 575 · Poor |
| `no_provenance` | the blob is missing, does not parse, is not an object, or has neither a model id nor any legacy source | damaged or pre-signals rows |

**Rules:**
- **Unobserved sources:** a legacy source counts as unobserved when it is missing, or when its `real` flag is anything other than JSON `true`. The row does not say it was read.
- **"Nothing found" is the row's claim, not a finding about the wallet.** Before #173, a Snapshot error body was stored as `real: true` with 0 votes, so this class can hold failed reads that look like empty ones.
- **Scale:** separately from the class, `score_in_scale` says whether the stored score is an integer from 300 to 850. That is decision 5 of `docs/data-status.md`.

## Options under decision 7

Which classes each choice would hold back from the badge, share card and share page:

| Option | Held back | Effect on the fixtures (28 rows) |
|---|---|---|
| A: only rows whose own signals say nothing was observed | `legacy_unobserved` | 3 |
| B: A, plus rows where every source answered "nothing found" | `legacy_unobserved`, `legacy_nothing_found` | 4 |
| C: every row without a model id | every class except `versioned` | 22 |

The test pins these fixture counts. They say nothing about production.

**Earlier alternatives.** The selected policy above resolves display, fallback, storage and retention; these were the original choices:
1. **What a held-back row shows:** the unscored state, or its number with an explicit "unverified" label.
2. **Older versioned row:** whether one is shown in its place.
3. **Where the class lives:** computed on read with this module, or stored in a new column, which needs a migration slot through #200.
4. **Retention:** whether held-back rows are exempt from the 180-day prune.
5. **Other readers:** the explanation endpoint, the watched-wallet list and the alert scan read the newest row too. Each needs the same rule, or a stated exemption.

**Option C and the existing tests.** C changes what existing tests require of pre-coverage and malformed rows: the badge suites render them today. Under C those expectations change in the same reviewed change.

## Counting production rows (owner, read-only)

Production row-class counts were recorded on #590 on 15 December 2026 using a read-only aggregate query; no rows were written. The query below only reads `health_scores`. It returns one line per class:
- `rows`: every stored row;
- `newest_rows`: the row each wallet's badge shows today;
- `newest_out_of_scale`: newest rows whose score is not an integer from 300 to 850.

```sql
WITH b AS (
  SELECT id, wallet, score, computed_at,
         CASE WHEN json_valid(source_json) AND json_type(source_json) = 'object' THEN source_json END AS j
  FROM health_scores
), s AS (
  SELECT b.*,
    (CASE WHEN json_type(j, '$.aave.real')     = 'true' THEN 0 ELSE 1 END +
     CASE WHEN json_type(j, '$.univ3.real')    = 'true' THEN 0 ELSE 1 END +
     CASE WHEN json_type(j, '$.snapshot.real') = 'true' THEN 0 ELSE 1 END +
     CASE WHEN json_type(j, '$.account.real')  = 'true' THEN 0 ELSE 1 END) AS unobserved,
    (CASE WHEN json_type(j, '$.aave') = 'object' THEN 1 ELSE 0 END +
     CASE WHEN json_type(j, '$.univ3') = 'object' THEN 1 ELSE 0 END +
     CASE WHEN json_type(j, '$.snapshot') = 'object' THEN 1 ELSE 0 END +
     CASE WHEN json_type(j, '$.account') = 'object' THEN 1 ELSE 0 END) AS present,
    (json_type(j, '$.aave.hasPosition') = 'false'
     AND json_type(j, '$.univ3.count') IN ('integer', 'real') AND json_extract(j, '$.univ3.count') = 0
     AND json_type(j, '$.snapshot.voteCount') IN ('integer', 'real') AND json_extract(j, '$.snapshot.voteCount') = 0
     AND json_type(j, '$.account.firstTxAt') = 'null') AS all_empty
  FROM b
), c AS (
  SELECT s.*,
    CASE
      WHEN j IS NULL THEN 'no_provenance'
      WHEN json_type(j, '$.model') = 'text' AND json_extract(j, '$.model') GLOB '[0-9][0-9][0-9][0-9].[0-9][0-9]' THEN 'versioned'
      WHEN present = 0 THEN 'no_provenance'
      WHEN unobserved = 4 THEN 'legacy_unobserved'
      WHEN unobserved > 0 THEN 'legacy_partly_unobserved'
      WHEN all_empty THEN 'legacy_nothing_found'
      ELSE 'legacy_observed'
    END AS class,
    (typeof(score) = 'integer' AND score BETWEEN 300 AND 850) AS in_scale,
    ROW_NUMBER() OVER (PARTITION BY wallet ORDER BY computed_at DESC, id DESC) AS rn
  FROM s
)
SELECT class,
       COUNT(*) AS rows,
       SUM(rn = 1) AS newest_rows,
       SUM(rn = 1 AND NOT in_scale) AS newest_out_of_scale
FROM c GROUP BY class ORDER BY class;
```

The output is counts only: no wallet addresses and no scores. A passing fixture run shows the query and the classifier agree. It does not show what production holds.
