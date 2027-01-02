## Unreleased — reproduce populated candidate migration rehearsals (#1888)

Candidate rehearsals compose seed stages and fixture SQL from the pinned base and candidate heads, and record each fixture's source commit and checksum. Conflicting fixture changes, removed stages and inconsistent stage ordering fail the rehearsal.

Local validation only. No migrations, deployment rules or migration-hold changes.
