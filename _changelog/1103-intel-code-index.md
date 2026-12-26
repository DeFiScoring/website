## Unreleased — Incremental code index with revision-aware invalidation (#1103)

- `tools/intel/code/` indexes a local clone at a pinned commit: files by git blob id, symbols, imports, the resolved dependency graph and line-addressed chunks. It reads with git plumbing only and runs no code from the commit.
- `update()` reuses unchanged blobs and re-resolves only the imports whose targets appeared or vanished. It reports added, changed and deleted files and the reverse-dependency closure, and gives the same digest as a clean rebuild. A seeded property test and real git commits check this.
- Revisions are published atomically: temporary files are renamed into place and `CURRENT` is switched last. Objects are verified against their digest on load. Deleted symbols cannot be retrieved from a later revision.
- Held-out evaluation directories are never indexed. The symbol extractor is a stand-in until INT-032 (#1100). Status: provisional; nothing is deployed or wired into CI.
- Corrected cases where an incremental update differed from a clean rebuild, or the same commit gave two digests: files named `constructor` or `__proto__`, a machine locale that sorts differently, and an uncommitted `.gitattributes`. The stand-in extractor is now version 2, so stored indexes rebuild once.
- The command lists commits under the INT-031 exclusion policy and parses with the INT-032 parser. A file that gains a credential-shaped string leaves the index.
- A stored index records the exclusion policy it was made under. One made under another policy is built again and never served (`index_policy_outdated`), and one that holds a held-out file is refused.
