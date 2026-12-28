## Unreleased — Internal intelligence: repair retrieval and held-out replay (#1110)

- `tools/intel/replay/`: retrieval of earlier repairs at a historical cutoff, using only records
  before the cutoff for both candidates and statistics, with rejected solutions (INT-041) in a
  separate list and git provenance on every result.
- A held-out replay over this repository's own history (545 repairs from an explicit commit range, 259 held-out
  cases over 127 issues) compares the retriever with lexical and recency baselines (paired deltas,
  issue-clustered bootstrap intervals), and runs twelve contamination checks plus two disclosures. Retrieval runs once per case in a
  permission-restricted process that may read only its own code and receives only the records
  from before that case's cutoff.
- Measured on a file-overlap proxy; not a qualified capability. Internal tooling only; nothing is
  deployed or published.
- A clone whose history is cut inside the range is refused with a reason, instead of rebuilding from no commits.
- Known limit: at least 7 of the 321 frozen cases are commits that change only comments. They stay in the published figures until the corpus is frozen again.
- `tools/intel/replay/offer.mjs` offers a repair pattern only when it is admitted, its cause is confirmed now, the failure is of the same class at the target commit, and the repair would still apply to the code there. Otherwise it is withheld with every reason. Earlier attempts and rejected solutions are listed apart.
