## Unreleased — Extract gas quote handling and retention pruning (#532)

Move gas provider reads into `worker/handlers/gas.js` and the existing retention
job into `worker/lib/retention-prune.js`. The routes, cron dispatch, SQL,
retention policy and responses are unchanged. Gas route fixtures pin response
bytes, failed provider handling, and cache read/write counts. The entry-file
size ratchet is lowered and the coverage inventory points to the moved reader.

The legacy watchlist, community votes, issue reports and anonymous telemetry
handlers move into `worker/handlers/` the same way, which takes the entry file
from 2,967 to 2,489 lines. The wallet profile, on-chain summary, protocol score,
exposure, contract review, health score, chatbot, and account export and
deletion handlers follow, which takes it to 1,076 lines with no route handler of
its own. The JSON response helper is shared from `worker/lib/json-response.js`.
A 163-request fixture recorded before the moves pins their status, headers, body
bytes, stored rows, cache entries, model prompts and outgoing calls.
`docs/worker-routes.json` lists every Worker route with its one owning module,
and a new suite sends a sample of each through the real dispatcher.
