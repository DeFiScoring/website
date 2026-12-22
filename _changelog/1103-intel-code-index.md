## Unreleased — Incremental code index with revision-aware invalidation (#1103)

- `tools/intel/code/` indexes a local clone at a pinned commit: files by git blob id, symbols, imports, the resolved dependency graph and line-addressed chunks. It reads with git plumbing only and runs no code from the commit.
- `update()` reuses unchanged blobs and re-resolves only the imports whose targets appeared or vanished. It reports added, changed and deleted files and the reverse-dependency closure, and gives the same digest as a clean rebuild. A seeded property test and real git commits check this.
- Revisions are published atomically: temporary files are renamed into place and `CURRENT` is switched last. Objects are verified against their digest on load. Deleted symbols cannot be retrieved from a later revision.
- Held-out evaluation directories are never indexed. The symbol extractor is a stand-in until INT-032 (#1100). Status: provisional; nothing is deployed or wired into CI.
