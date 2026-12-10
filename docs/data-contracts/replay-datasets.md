# Replay datasets (#199)

Harness: `test/lib/replay.mjs`. Generator: `scripts/gen-dataset.mjs`. Recorder: `scripts/record-dataset.mjs`. Tests: `test/replay.mjs`. Layout notes also live in `test/datasets/README.md`.

A dataset is one directory under `test/datasets/<id>/`:

- `manifest.json` lists `format`, `id`, `version`, `status` (`draft`, `frozen` or `superseded`), `description`, `provenance` (`synthetic` or `recorded`), `licence_class`, `disclaimer`, and `files` (every file name to its sha256).
- `responses.json` is `{ entries: [{ request, responses, repeat? }] }`. `request` is the identity from `requestIdentity()` in the harness: `safeLocator()` from `worker/lib/evidence.js` plus a body digest. It never contains a credential. A response is `{ status?, headers?, json | text }` or a `fault` of `timeout`, `reset` or `malformed`.

`loadDataset(id)` checks the manifest hashes before a test reads the files. `createReplay(dataset)` returns a fetch replacement that matches on that identity, fails closed with `ReplayUnmatchedError` (and records the miss so a caught error still fails the suite), counts subrequests, and serves an entry's responses in order.

Committed datasets are synthetic, from `node scripts/gen-dataset.mjs --write`. A recorded capture may be committed only when `scripts/record-dataset.mjs` accepts its licence class. Scenario ids on this tree: `clean-cohort-25`, `clean-cohort-100`, `provider-timeout`, `malformed-body`, `verified-empty`, `stale`, `partial`, `conflicting-sources`, `restatement`, `out-of-order-pages`, `reorganization`, `wrong-chain`.

```js
import { loadDataset, createReplay } from "../test/lib/replay.mjs";
const replay = createReplay(loadDataset("partial"));
const restore = replay.install();
// exercise the worker
restore();
```
