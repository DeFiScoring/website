## Unreleased — Browser client and export acceptance gaps (#538, #222, #124)

- `assets/js/api-client.js` (item 38): a replaced request never surfaces its answer.
  - `latest()` turns a late success from a replaced call into `aborted`.
  - `get()` returns `aborted` when the caller aborted while the body was being read, or while a fixture was resolving.
  - Before this change, a fetch that ignored the signal, or a slow fixture, delivered the stale answer last and successfully.
- `assets/js/research-export.js` (items 46 and 48): the CSV now has an `export` section with `export_version`, `demo`, the demo `notice` and `licence_register`. A CSV read on its own now says what it is and whether it is demo data. Before this change, the demo marker was in the JSON only.
- `test/direct-fetch-baseline.mjs` (item 39):
  - Every remaining direct `fetch()` file names a documented reason category: credentialed, mutating, legacy_unversioned, external_or_static or migrate.
  - A signed-out `/api/v1` GET must be filed as `migrate`. Today those files are `research-source.js` and `registry-record.js`.
  - The scan now covers inline `<script>` in tracked HTML. Four sites are baselined, including the trust page's `/health` probe.
- Tests:
  - `test/api-client.mjs` 54/54, with 2 new stale-response checks;
  - `test/research-export.mjs` 33/33, with 5 new checks for CSV identity, the demo marker, LF/CRLF escaping and 42-digit precision;
  - `test/direct-fetch-baseline.mjs` 4/4.
  - The client and identity checks fail on the previous code. The escaping and precision checks pin behaviour that was already correct.
