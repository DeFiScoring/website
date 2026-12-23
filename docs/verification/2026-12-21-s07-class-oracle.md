# S07 class-oracle follow-up (#186)

Base main: `dc7257293ea9cd570835c2ac6ff70656f5da62e8`. Narrow released S13 follow-up. No production evaluator, route, migration, class thresholds, readiness state or model activation changed.

Reproduced on the pinned source subset: default oracle 28/31 groups. The old outage overlap entry no longer diverges after #704. NFT random-31 incorrectly treated distinct equal-count holders as identical because the generator omitted holder identity. A newer sourced-attestation guard (#189) also left the old reserve oracle and fixtures out of sync.

The repair:
- Removes the stale outage entry (the actual duplicate/overlap cases remain).
- Adds synthetic holder identities, separate equal-count and identical redelivery cases, and independent whole-record deduplication including excluded holdings.
- Tests sourced evidence, explicitly unsourced evidence, and a fresh unsourced attestation alongside an older sourced one; the oracle uses only the latter for age.
- Expanded seed 3 first reproduced a duplicate depeg point mismatch (402/403 for that function). Treat identical parsed-time/discount pairs as one point, with fixed one-distinct-point and redelivery cases; rationale is the existing #621 rule.

The Python oracle remains independent code. It implements the written contracts; no production evaluation behavior was changed. The existing register is now empty; unexpected discrepancies and stale register entries still fail the suite.

## Runs

Node v24.24.0, Python 3, pinned source subset, `@noble/hashes` 2.5.0 archive verified against the repository lockfile SHA-512. All inputs synthetic.

| Command | Groups | Cases |
| --- | ---: | ---: |
| `node test/class-oracle.mjs` | 31/31 | 1,119 |
| `ORACLE_SEED=1 ORACLE_RANDOM_PER_FN=400 node test/class-oracle.mjs` | 31/31 | 10,119 |
| `ORACLE_SEED=2 ORACLE_RANDOM_PER_FN=400 node test/class-oracle.mjs` | 31/31 | 10,119 |
| `ORACLE_SEED=3 ORACLE_RANDOM_PER_FN=400 node test/class-oracle.mjs` | 31/31 | 10,119 |

Total 124/124 groups; 31,476 case evaluations over 25 functions (not all unique across seeds).

Full npm test, identity-hygiene, and CI pending; this checkout is not the entire repository. Class-oracle runner registration remains a coordination item because it needs Python. The unresolved conflicting counts for one NFT holder should be assessed by the #192 owner; do not conflate distinct counts with identical redelivery. No tolerance policy, risk-research signature, owner gate or independent human reconstruction is approved by this work.
