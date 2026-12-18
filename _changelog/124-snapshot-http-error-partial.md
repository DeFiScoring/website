## Unreleased — A Snapshot HTTP error is a failed input, not an observed score (#124, #551)

- `worker/lib/score.js` `pillarGovernance`: a non-2xx Snapshot answer now
  carries `error: "http_<status>"`. `failedInputs` then lists it, so the result
  is `partial` with `inputs_failed`, and is not persisted.
  - Before: a 503 scored as `status: "observed"` and wrote a `health_scores` row.
  - A thrown fetch or a GraphQL error body was already handled.
- `test/legacy-health-score.mjs`:
  - The abstention's `health:v2` entry is pinned at exactly 120 s (#551).
    Before, a TTL mutation from 120 to 240 survived.
  - Abstaining cases are checked for no `INSERT INTO health_scores` statement,
    so the code guard is tested on its own, apart from the schema.
  - A new one-provider-down case: the answer is partial, nothing is persisted,
    and the cached copy replays as partial.
  - Owner decision (#551): a partial result is to be cached for 120 s, like
    an abstention, rather than the 1800 s score TTL. The TTL is set in
    `worker/index.js`, which is shared, so the code change and its test are
    requested from S03 on #200.
