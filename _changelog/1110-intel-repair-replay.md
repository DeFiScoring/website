## Unreleased — Internal intelligence: repair retrieval and held-out replay (#1110)

- `tools/intel/replay/`: retrieval of earlier repairs at a historical cutoff, using only records
  before the cutoff for both candidates and statistics, with rejected solutions (INT-041) in a
  separate list and git provenance on every result.
- A held-out replay over this repository's own history (546 repairs, 259 held-out cases over 127
  issues) compares the retriever with lexical and recency baselines (paired deltas,
  issue-clustered bootstrap intervals), and runs eleven contamination checks. Retrieval runs in a
  separate permission-restricted process that cannot read the answer key.
- Measured on a file-overlap proxy; not a qualified capability. Internal tooling only; nothing is
  deployed or published.
