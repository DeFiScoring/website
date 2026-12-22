## Unreleased — Extract gas quote handling and retention pruning (#532)

Move gas provider reads into `worker/handlers/gas.js` and the existing retention
job into `worker/lib/retention-prune.js`. The routes, cron dispatch, SQL,
retention policy and responses are unchanged. Gas route fixtures pin response
bytes, failed provider handling, and cache read/write counts. The entry-file
size ratchet is lowered and the coverage inventory points to the moved reader.
