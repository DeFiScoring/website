# Incremental code index and revision-aware invalidation (INT-035, #1103)

**Status: provisional.** Session `DFS-20261219-INT-S12`, audited at `main` `681edb54f7464e1d98710e9273fdd44efe4f5d99`.

| | |
|---|---|
| Code | `tools/intel/code/` (`snapshot.mjs`, `extract.mjs`, `index.mjs`, `store.mjs`, `cli.mjs`) |
| Contract | `tools/intel/contracts/code-index.v1.json` (`intel.code-index.v1`) |
| Test | `test/intel-code-index.mjs` |
| Consumers | INT-034 test mapping (#1102), INT-036 hybrid retrieval (#1104) |

The index describes the repository at one commit: its files, the symbols and imports in each, the resolved dependency graph, and line-addressed chunks. When a new commit arrives, the index:
1. reuses what did not change;
2. recomputes what did;
3. reports the affected dependency closure;
4. publishes the new revision atomically.

The index runs locally on an engineer's machine or in a sandbox. It reads a local clone with git plumbing (`ls-tree`, `cat-file`, `diff`) and never runs code from the commit. Nothing is uploaded and nothing is provisioned.

## Dependencies and what stands in for them

| Dependency | State at audit | What this PR does |
|---|---|---|
| INT-031 (#1099), commit-pinned indexing | unclaimed, no PR | It consumes a snapshot interface: `commit`, `paths()`, `blob(path)` and `read(path)`. `gitSnapshot` (a local clone) and `memorySnapshot` (fixtures) implement it. INT-031 now provides `pinnedSnapshot`, the same interface with an exclusion policy and a verifiable manifest: [repo-index.md](./repo-index.md). |
| INT-032 (#1100), symbols and dependency graphs | [code-graph.md](./code-graph.md) | It consumes an extractor interface, `extract(path, text)`. `ref-js-regex` is a small **stand-in** that ships with the index (see below). INT-032 provides `structuralExtractor`; pass it as `extractor` to use it. The command (below) uses it. The library default is still the stand-in. |
| INT-029 (#1097), revocation | unclaimed | Not needed to build an index. Revocation is enforced at retrieval (INT-036). |

The extractor's name and version are part of the index identity. Switching to the INT-032 extractor therefore triggers one full rebuild (`full_rebuild: true`); stale extracts are never mixed with new ones.

### The stand-in extractor (`ref-js-regex` v2)

This is not a parser. It runs regular expressions over a copy of the source in which comments and template-literal text are blanked, keeping offsets and line numbers. It extracts:

- **Imports** of four kinds: `static` (including side-effect and multi-line imports), `reexport` (`export … from`), `dynamic` (`import("…")` with a literal) and `require` (`require("…")` with a literal).
- **Symbols**: unindented `function`, `class`, `const`, `let` and `var` declarations, with an `exported` flag. That flag also covers names listed in `export { … }`. A symbol runs to the line before the next one, trailing blank lines trimmed.
- **Markdown** headings outside code fences. JSON and other text files get no symbols.

It does not handle the following; INT-032 owns them:
- regular-expression literals that contain quotes or `//`;
- destructured declarations, object methods and class members;
- `export default` expressions without a name;
- computed specifiers.

## Interfaces

```js
import { gitSnapshot, memorySnapshot, makeScope } from "tools/intel/code/snapshot.mjs";
import { build, update, digest, findSymbol, chunks, dependencies, dependents } from "tools/intel/code/index.mjs";
import { openStore } from "tools/intel/code/store.mjs";

const scope = makeScope({ include: ["tools/intel/", "worker/"] });
const prev  = build(gitSnapshot(repo, "HEAD~1", scope));
const next  = update(prev, gitSnapshot(repo, "HEAD", scope), { base: prev.commit });
openStore(dir).publish(next);  // dir must be outside the clone
```

### Scope

`makeScope({ include, exclude, maxBytes })` controls what enters the index.

- **Include:** prefixes ending in `/`, or exact paths.
- **Always refused:**
  - absolute paths, and paths with an empty, `.` or `..` segment;
  - characters outside `A-Z a-z 0-9 _ . @ + - / space`;
  - `node_modules/`, `.git/`;
  - any `heldout/`, `held-out/` or `eval-answers/` directory the built-in `tools/intel/bench/` fixture directory, the INT-042 replay data in `tools/intel/replay/data/`, and any file named `answer-key.*`, and `scripts/validation/build-explanation-corpus.mjs`, which writes such a key. [Held-out dataset policy](./heldout-datasets.md)
- **Git snapshots** also skip:
  - symlinks and submodules;
  - files over `maxBytes` (512 KiB by default);
  - files with a NUL byte. The content decides, not git's classification, which follows the checked-out `.gitattributes`.

`gitSnapshot` applies no secret or generated-file policy. For a real repository use INT-031's `pinnedSnapshot`, as the command does. Both ignore local `refs/replace` entries, so a commit id always means the same bytes.

### Blob ids

A blob id is git's own: SHA-1 of `blob <bytes>\0<content>`. A memory snapshot and a clone of the same tree therefore give the same ids and the same index digest, which the test checks.

### The index document

| Field | Content |
|---|---|
| `schema` | `intel.code-index.v1` |
| `commit` | The snapshot's commit |
| `extractor` | `{ name, version }` |
| `files[path]` | `blob`, `language`, `symbols[]`, `imports[]` (each with `resolved`: an indexed path or `null`), `chunks[]` |
| `edges` | Sorted, de-duplicated `[from, to]` pairs of resolved imports |

**Resolution.** Only relative or root-relative specifiers resolve. A specifier is tried as written, then with `.js`, `.mjs`, `.cjs`, `/index.js` and `/index.mjs`, against the snapshot's paths. Package specifiers (`node:fs`, `lodash`) and targets outside the scope stay `null`, and a specifier that climbs above the root never resolves.

**Chunks** split a file at each symbol's first line, and at most every 60 lines; files with no symbols are split every 40 lines. Each chunk carries:
- `start_line` and `end_line`;
- `digest`, the SHA-256 of its text;
- the `symbol` it starts;
- the text itself;
- an `id` derived from path, lines and digest.

`chunks(index)` adds `path`, `commit` and `blob` to each, which is the provenance INT-036 cites.

**Order.** Paths, edges and imports on one line sort by UTF-16 code unit, so the machine's locale cannot change a digest.

**Digest.** `digest(index)` is the SHA-256 of canonical JSON (sorted keys), without `delta` and `parent`. Two indexes with the same digest are the same index.

## Incremental update and invalidation

`update(prev, snapshot, { base, extractor })` returns the new index with a `delta`:

| Field | Meaning |
|---|---|
| `added` | Paths in the snapshot and not in `prev` |
| `changed` | Paths in both whose blob id differs |
| `deleted` | Paths in `prev` and not in the snapshot. A rename is a `deleted` path plus an `added` path. |
| `reresolved` | Files whose import targets were recomputed: every added or changed file, plus every unchanged file with a candidate target among the added or deleted paths. Adding `ghost.js` re-resolves a file that imports `./ghost`, and deleting it un-resolves that file again. |
| `affected` | The added, changed and deleted paths, plus every file that depends on one of them, transitively, in the old or the new graph. This is the invalidation set for anything derived from the index (test maps, retrieval caches). |
| `full_rebuild` | `true` when the extractor's name or version changed: everything was re-extracted. |

What is reused:
- an unchanged blob keeps its symbols, imports and chunks;
- import resolution depends only on the set of paths, so it is recomputed exactly where that set can change the answer.

**Equality with a clean rebuild** is the acceptance criterion. `digest(update(prev, s))` must equal `digest(build(s))`. The test checks it:
- on a hand-written delta;
- at every step of a seeded 300-step sequence of random adds, edits, deletes and renames;
- across real commits of a throwaway git repository.

The CLI's `--verify-clean` checks it on any local history.

**Deleted symbols cannot be retrieved.** A new revision is built only from the snapshot's files, so the symbols and chunk text of a deleted file or definition are absent from it. The property test checks this after every step with an oracle that does not use the extractor. Older revisions remain loadable from the store only by naming their commit explicitly (revision-aware). Retrieval (INT-036) always pins a revision.

## Atomic publication

`openStore(dir)` keeps revisions in a local directory:

| Path | Content |
|---|---|
| `objects/<sha256>.json` | An index document, named by its digest |
| `revisions/<commit>` | The digest of that commit's index |
| `CURRENT` | `{ "commit", "digest" }` of the published revision |

`publish(index)` validates the index first. It then writes the object, the revision pointer and `CURRENT`, in that order. Each file goes to a temporary name in the same directory and is renamed into place, so:
- a reader sees either the previous revision or the new one, never a mixture;
- if any step fails, `CURRENT` still names the previous revision and its temporary file is removed.

The test injects a failure at the `CURRENT` rename and watches readers during a publish. `load()` re-hashes each object and checks that it belongs to the commit asked for. `gc()` removes objects that no revision names. `drop(commit)` forgets a revision, but never the current one.

## Refusals and failure modes

| Reason | When |
|---|---|
| `stale_base` | `update` was given a `base` that is not the commit `prev` was built at |
| `bad_previous_index` | `prev` is not an `intel.code-index.v1` document |
| `invalid_index` | Publishing an index that fails `validateIndex`: blob ids, chunk digests, dangling resolutions |
| `bad_commit`, `bad_digest`, `bad_current` | A commit id that is not 40 hex (or a `syn-` fixture id), a malformed digest, or a malformed `CURRENT` |
| `object_digest_mismatch` | A stored object's content no longer hashes to its name (tampering or corruption) |
| `revision_commit_mismatch`, `current_commit_mismatch` | A pointer names an object that belongs to another commit |
| `cannot_drop_current` | `drop` on the published revision |
| `index_policy_outdated` | `symbol` on an index made under another exclusion policy. Run `index` again; `index` and `map` rebuild by themselves |
| `store_inside_repository` | The CLI was pointed at a store inside the clone it indexes |
| `bad_revision` | A revision argument that starts with `-` or does not name a commit |

| Failure | Behaviour |
|---|---|
| A write fails during `publish` | `CURRENT` is unchanged; readers keep the previous revision |
| The process dies during `publish` | At worst, an orphan object or temporary file, removed by `gc()`; `CURRENT` is whole |
| A corrupted object | `load` refuses it; rebuild that commit from git |
| The extractor changes | A full rebuild, reported as `full_rebuild` |
| A binary or oversized file | Not indexed |

## Commands

```bash
node --import ./test/lib/net-guard.mjs test/intel-code-index.mjs
node tools/intel/code/cli.mjs index --store /tmp/code-index --rev HEAD~40 --include tools/intel/,worker/ --verify-clean
node tools/intel/code/cli.mjs index --store /tmp/code-index --rev HEAD --include tools/intel/,worker/ --verify-clean
node tools/intel/code/cli.mjs symbol --store /tmp/code-index provenanceFromEnv
```

The command lists the commit with INT-031's `pinnedSnapshot` and parses with INT-032's `structuralExtractor`. It prints `git_agrees`, which compares the changed paths with `git diff`; after a full rebuild there is no such check. The results measured for these commands are in the pull request.

## Limitations

- The library default extractor is a stand-in (above). Symbols from it are only as good as it is.
- The index holds chunk text, so a stored index is as sensitive as the files in scope. It is a local working copy, not knowledge. Nothing in it is admitted (INT-025) or released (INT-027).
- `affected` is reverse-import reachability. It does not see dependencies the extractor cannot see: computed imports, configuration files and HTML.
- Concurrent writers to one store are not coordinated. One process publishes at a time; readers may be concurrent.
- Not wired into `test/run.mjs` or any workflow: the suite is a manifest `deferred` entry.
