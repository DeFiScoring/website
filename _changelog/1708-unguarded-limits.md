## Unreleased — Limits that no test checked (#1708, #245, #186, #178)

- An exclusion rule that states more than one of `all`, `any` and `field` is refused. Before, one of them was used and the rest dropped in silence. No rule in the repository does this.
- New tests hold the archive export to hiding licensed values, exclusions to treating an unread fact as undetermined, and grading thresholds to their exact limits. No rating changes.
- New tests also hold the later steps of a change to the live wallet model, the figures that halt a canary, the first and last instant of an override, and the coverage counts in the model history.
