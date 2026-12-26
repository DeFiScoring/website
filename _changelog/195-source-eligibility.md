## Unreleased — One answer per data provider, and a list of what the 25- and 100-asset rankings wait for (#195, #169, #170)

- `worker/lib/source-eligibility.js` says whether a provider is licensed, restricted, under review or rejected, with the channels it may appear on and its age limits. Today every provider is under review.
- The licence register accepts a new state, `rejected`, which needs a recorded owner decision.
- `scripts/ranking-readiness.mjs --size 25|50|100` lists each missing record and who can supply it. Today neither ranking is ready.

Nothing is published, licensed or switched on. No migration.
