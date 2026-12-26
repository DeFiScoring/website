## Unreleased — Internal intelligence held-out evaluation datasets (#1130)

- Pins versioned synthetic task and answer artifacts, authorizes task and scorer access separately, and keeps scorer data outside the runtime task projection.
- Task and answer documents that repeat a JSON key are refused. A test checks that every file marked `may_index: false` sits in a held-out folder.
- Excludes held-out sources from indexing and retrieval and provides a purpose-specific intake guard for training. The deferred suite covers contamination, integrity and access decisions.
- Answer keys kept outside the reserved directories, including the 259 held-out answers of the INT-042 replay, could be indexed and retrieved. The shared rule now covers the replay data and any file named `answer-key.*`.
- The held-out answers of the specialist suites moved to a folder that the index and retrieval exclude. A test checks that no suite holds them any more.
