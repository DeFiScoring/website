## Unreleased — Internal intelligence: alternatives and limits on rejected solutions (#1332, #1109, #1110)

- A rejected-solution record can now say what was done instead (`alternative`) and what the
  rejection does not cover (`applicability_limits`). Both are optional and covered by the record
  id; a record without them keeps its earlier id. An alternative is shown as a pointer, never as
  guidance.
- Fixed: a record whose admission was revoked could still be served when an older `admitted` record
  came first in the list. A revocation now always wins.
- The three seed records carry both fields. Their ids changed, and each names the id it supersedes.
- The INT-041 and INT-042 documents now say how the linked planning documents were read.
- Internal tooling only; nothing is deployed or published.
