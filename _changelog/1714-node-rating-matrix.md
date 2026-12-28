## Unreleased — Which rating reads what from a chain (#1714, #1715)

- Added: `docs/architecture/node-rating-matrix.md` lists each chain read of each rating
  family: whether a plain node can answer it or an index is needed, who reads it today, and
  what happens when it fails. It also lists what each chain still lacks in production.
- For each family and chain it gives five separate answers: implemented, tested against the
  simulator, independently reviewed, verified on a real node, approved for publication.
- Nothing is approved, and no real node has been tested. No source, network or switch changes.
- `node scripts/node-rating-matrix.mjs --check` fails when a claim no longer matches the code.
- `npm test` now runs `test/node-rating-matrix.mjs`: a new chain read needs its row in the matrix.
- The list follows the work on wallet score, alerts, portfolio and gas (#1719, #1720, #1722): each
  read says whether the chain reader can serve it. An approval scan counts only on a chain with an
  approved finality rule. The scan of the code now also finds a reader made with a wrapped environment.
