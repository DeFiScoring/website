## Unreleased — Internal intelligence held-out evaluation datasets (#1130)

- Pins versioned synthetic task and answer artifacts, authorizes task and scorer access separately, and keeps scorer data outside the runtime task projection.
- Task and answer documents that repeat a JSON key are refused. A test checks that every file marked `may_index: false` sits in a held-out folder.
- Excludes held-out sources from indexing and retrieval and provides a purpose-specific intake guard for training. The deferred suite covers contamination, integrity and access decisions.
