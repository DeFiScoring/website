# Symbols, imports and dependency graph (INT-032, #1100)

**Status: provisional.** Session `DFS-20261219-INT-S11`. Built on the commit-pinned index of INT-031 ([repo-index.md](./repo-index.md)); run at `main` `f547980433cfc4ecee29c80362bb74a8876bce40`.

| | |
|---|---|
| Parser | `tools/intel/code/js-parse.mjs` (`intel-js-structure@2`) |
| Graph | `tools/intel/code/graph.mjs` (`intel.code-graph.v1`), Jekyll parser `intel-liquid-includes@1` |
| Test | `test/intel-code-graph.mjs` |
| Consumers | INT-035 code index (#1103), INT-033 (#1101); available to INT-034 (#1102) and INT-055 (#1123) |

The graph is a pure function of one pinned commit. Files are read as text from git objects through the INT-031 snapshot, so excluded files are never parsed. Nothing that is read is imported or executed. No package is added: the parser has no dependency.

## Use

```bash
node tools/intel/code/graph.mjs --rev origin/main --out ../intel-out/code-graph.json
```

`--include worker/,tools/` narrows the files. `--out` must be outside the repository. Exit codes: 0 ok; 1 refused; 2 usage.

```js
import { buildGraph } from "tools/intel/code/graph.mjs";
import { build } from "tools/intel/code/index.mjs";

const graph = buildGraph(snapshot);
const index = build(snapshot);                // INT-035, with the same parsers
```

The code index reads files with the same parsers, through `structuralExtractor` (`tools/intel/code/extract.mjs`), which is its default. The index also covers SQL and Markdown and keeps one edge per pair of files; this graph keeps every import with its line, its aliases and the reason when it does not resolve.

## Languages

| Language | Files | Extracted |
|---|---|---|
| JavaScript | `.js`, `.mjs`, `.cjs` | Module-level functions, classes (with members), variables and default exports; `import`, `export … from`, `import()`, `require()`; ES and CommonJS exports |
| Jekyll pages | `.html`, `.md`, `.xml` with front matter, and everything in `_includes/` and `_layouts/` | `include`, `include_relative`, `layout` |
| Others | JSON, SQL, CSS, YAML … | Listed as nodes with no symbols or edges |

## Output

| Field | Meaning |
|---|---|
| `commit`, `index` | The pinned commit, and the `index_sha256` and policy digest of its INT-031 manifest |
| `parsers`, `files[path].parser` | Name and version of each parser, and which one read the file |
| `files[path].symbols[]` | `name`, `kind`, `exported`, `start` and `end` (1-based line and column, inclusive); `members` for classes |
| `files[path].imports[]` | `kind`, `specifier`, `bindings` (`imported` → `local`), span, and `target` |
| `files[path].exports[]` | Exported name, and the local name or the re-exported import behind it |
| `files[path].errors[]` | Text the parser could not tokenize or balance, with its position |
| `edges[]` | Resolved file-to-file edges with kind and line |
| `unresolved[]` | Edges with no target, each with a `reason` |
| `external[]` | Declared packages and runtime built-ins, and the files using them |
| `bindings[]` | Each imported name traced to its origin |
| `cycles.load_time`, `cycles.any` | Strongly connected components without and with `import()` edges |
| `graph_sha256` | Digest of everything above |

### Unresolved reasons

| Reason | Meaning |
|---|---|
| `not-found` | No such file at the commit |
| `excluded` | The file exists but INT-031 excluded it; the path and rule are recorded, never the content |
| `out-of-scope` | Indexed at the commit, but outside `--include` |
| `outside-repository` | The path climbs above the repository root |
| `undeclared-package` | A bare name no `package.json` on the path to the root declares |
| `computed` | The specifier is an expression. It is not guessed |
| `url`, `subpath-import`, `empty` | A URL, a `#name` import, an empty string |

An unresolved edge is never dropped and never replaced by a likely match.

### Aliases

`bindings[].origin` follows `import { a as b }`, `export { b as c }`, `export … from` and `export *` to the defining file and symbol, with ECMAScript's rules: an explicit export wins over a star, `default` does not pass through a star, and two stars that lead to different definitions are `ambiguous`. A name that only leads back to itself is `cycle`; a name nobody exports is `missing`. When a star re-exports a module outside the graph, the answer is `maybe-external`, not a guess.

## Results at `f5479804`

3,423 files, 24,276 symbols, 3,448 resolved edges, 106 unresolved (85 computed, 15 not found, 3 undeclared packages, 3 excluded). All imported names with a target in the graph trace to a definition. Three load-time cycles:

- `worker/handlers/ingest.js` and `worker/lib/backfill.js`
- `worker/lib/score-freshness.js` and `worker/lib/score.js`
- `scripts/validation/tail-risk.mjs` and `scripts/validation/walk-forward.mjs`

These are observations, not defects: a cycle is only a problem if a module reads the other's binding while loading.

## Tests

```bash
node --import ./test/lib/net-guard.mjs test/intel-code-graph.mjs
```

- **Oracle:** a synthetic repository whose edges, unresolved reasons, alias origins and cycles are written out by hand.
- **Adversarial source:** import-like text in strings, comments, templates and regular expressions; malformed and spliced input; deep nesting; `Object.prototype` names; a module with side effects that must not run.
- **Independent parser:** over every indexed JavaScript file of this repository, imports and exported names equal those of esbuild (already a development dependency), and each symbol span compiles on its own.

The suite runs in `npm test` (lane `runner` in `test/manifest.json`).

## Limitations

- Module structure only. There is no call graph, type information or scope analysis; symbols inside functions are not listed.
- `require` is recorded wherever it is called with that name, including a local function made with `createRequire`. Other names given to such a function are not followed.
- Scripts loaded by `<script src>` in pages, CSS `@import` and JSON references are not edges.
- Liquid includes with a computed name are `computed`. Layouts set by defaults in `_config.yml` are not applied.
- Exports assigned dynamically (`Object.assign(module.exports, …)`) are not seen.
- TypeScript and JSX are not supported; the repository has none that is indexed.
- Not independently reviewed yet.
