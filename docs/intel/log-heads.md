# Heads of the knowledge logs, kept elsewhere (INT-025 #1093)

The knowledge store has four logs: `crosswalk`, `rights`, `admission` and
`reviewer-authz`. Each event names the hash of the one before it, so an edit
shows. Two things do not show in the log itself:

- its last events were removed;
- the whole log was written again with new hashes.

A **head** is the number and hash of a log's last event. If heads are kept
where the database's writer cannot change them, both cases show.

## Locally

`tools/intel/local/heads.mjs` keeps heads in a directory that must be apart
from the workspace. Put it on another disk or in a synchronised folder.

- `guardedKnowledge({ heads, db, … })` opens the store only if the logs still hold the newest recorded heads.
- `keep()` records the present heads after a change. If a run stops before that, the newest events are unprotected until the next `keep()`, and nothing is refused wrongly.
- Each entry is a file that is made once and is read-only. It names the SHA-256 of the entry before it. A missing, changed or extra file is refused.
- An entry never names a shorter log than the one before it, or another history of the same length.
- Logs that have events but no recorded head are refused. After looking at them, start once with `--first-heads`.

**What it cannot show:** that the newest entries of the heads directory were
removed together with the end of the log. For that, write down the `digest` and
`seq` that each command reports, or copy the directory to a second place.

An entry:

```json
{ "schema": "intel.log-heads", "version": 1, "seq": 2, "at": "2026-12-20T00:00:00.000Z",
  "heads": { "crosswalk": { "seq": 40, "hash": "<64 hex>" }, "rights": { "seq": 0, "hash": "<64 zeros>" }, "admission": { "…": "…" }, "reviewer-authz": { "…": "…" } },
  "prev": "<SHA-256 of the entry before, or 64 zeros>" }
```

## Contract for the hosted store

Nothing of this is provisioned. A hosted store must meet these rules:

| Rule | Why |
|---|---|
| The entries above, byte for byte, one object per entry, named by its number | The same check reads both |
| Create only (`If-None-Match: *`); no overwrite and no delete for the writer | An entry is evidence |
| Written by an identity that cannot write `INTEL_DB`, and `INTEL_DB`'s writer cannot write here | Otherwise one stolen credential changes both |
| A retention lock at least as long as the release validity | A deleted entry must not free its number |
| Read before every knowledge change and before every release; not readable means refuse | A missing check is not a passed check |
| The release job writes the newest `digest` into its report | A second witness outside the storage |

A bucket in the same account with the same administrator does not protect
against that administrator. Where the entries are kept, and who runs the writer,
is the owner's decision; until it is made, `createKnowledge()` in the Worker
runs without `recorded` heads. A release compares its log with the previous
signed release (`docs/intel/releases.md`).
