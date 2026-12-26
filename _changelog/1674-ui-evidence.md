## Unreleased — Design checks linked to code and tests (#1674)

- Internal: each of the 203 design checks lists the code and suites behind it and what is missing (#833, #713). It is a lead for a reviewer and marks nothing as tested.
- Internal: a script runs every cited suite and checks that each quoted check passes. The mobile report check for the right client and cutoff now runs on the client page (#833, #779).
