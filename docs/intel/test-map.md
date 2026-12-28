# Test-to-source and requirement mapping (INT-034, #1102)

**Status: provisional.** Session `DFS-20261219-INT-S12`, audited at `main` `681edb54f7464e1d98710e9273fdd44efe4f5d99`.

| | |
|---|---|
| Code | `tools/intel/code/test-map.mjs`, `node tools/intel/code/cli.mjs map` |
| Inputs | INT-007/008/009 CI records (`tools/intel/ci/`), an INT-035 code index (`docs/intel/code-index.md`) of the same commit |
| Output | `intel.test-map.v1` |
| Test | `test/intel-test-map.mjs` |

For each assertion in a CI artifact, the map records:
- which **source files** its suite depends on;
- which **symbols** it names;
- which **requirements** (issue numbers) it is linked to.

Every link carries a basis, a confidence and the evidence it came from. A candidate that cannot be linked without guessing stays in `unresolved`, with its candidates listed.

## Inputs and provenance

| Input | Source | Note |
|---|---|---|
| Assertions, suites, provenance | An INT-007 artifact; `map` refuses one that does not validate (`invalid_artifact`) | The assertion key, source path and source line come from INT-009 unchanged |
| Code index | INT-035, built at the artifact's **provenance commit** | Records from another commit are refused (`revision_mismatch`); a map never mixes revisions |
| Suite descriptions and owners | `test/run.mjs` `SUITES` and `test/manifest.json` at that commit (`suiteMetaFromRepo`) | |
| Requirement catalogue | `ids`, the issue numbers known to exist, and `aliases`, `INT-nnn` to issue from the INT-001 interface contract (`requirementsFromInterfaces`) | Without `ids`, issue links carry `verified: false` |
| Per-suite coverage (optional) | `{ suite: { path: [covered lines] } }` | INT-009 records coverage per **job**, not per suite. CI records alone therefore never produce coverage links (`coverage: "none"`). |

The map records the artifact's provenance id, run id, commit and `source_trust`. A map built from an `untrusted-pull-request` artifact says so; deciding trust is the collector's job (INT-011).

## Links, bases and confidence

The confidences are fixed numbers, so consumers can set thresholds; they are not probabilities.

| Basis | Confidence | Link | Rule |
|---|---|---|---|
| `coverage_symbol` | 0.95 | symbol | Per-suite coverage hit a line inside the symbol the assertion names |
| `coverage_file` | 0.9 | file | Per-suite coverage loaded the file |
| `name_match_direct` | 0.8 | symbol | The assertion names a symbol defined in a file the suite imports directly, and in no other file of its import closure |
| `name_match_transitive` | 0.6 | symbol | The same, through other imports |
| `static_import` | 0.6 | file | The suite file imports it (the evidence gives the import line and specifier) |
| `transitive_import` | 0.3 | file | Reached through other imports (the evidence gives one import path) |
| `explicit_name` | 0.9 | requirement | `#N` or `INT-nnn` in the assertion name |
| `suite_description` | 0.7 | requirement | In the suite's `SUITES` description |
| `manifest_owner` | 0.6 | requirement | The suite's manifest `owner` |

When a requirement is reached by several bases, it is kept once, at the highest confidence.

**Which tokens can name a symbol:**
- a backticked span that is itself a name, a dotted name or a call (`` `foo` ``, `` `a.b` ``, `` `foo()` ``), but not a backticked command line;
- a name followed directly by `(`, so `foo(` but not "changes (none…" or "event(s)";
- `camelCase`, `snake_case` or `CONSTANT_CASE` names.

Plain words such as "build" or "store" are never candidates, even where a symbol has that name, because matching them would link on prose.

**Requirement references** are `#N` (not `a#N`) and `INT-nnn`. An `INT-nnn` id resolves only through the alias table.

## Unresolved, never guessed

| Reason | Meaning |
|---|---|
| `ambiguous` | The token names a symbol in more than one file of the suite's import closure. Both candidates are listed, and coverage does not break the tie. |
| `not_in_import_closure` | The symbol exists, but not in any file the suite imports. Listed with where it is. |
| `unknown_requirement` | An issue number not in the catalogue, or an `INT-nnn` with no alias |
| `suite_not_indexed` | The suite file is not in the index (out of scope or deleted) |
| `test_record_missing` | The assertion names a test record the artifact does not hold |

INT-009's own `source_line_status` (`found`, `ambiguous`, `not_found`, `not_resolved`) is carried as is. An assertion whose line INT-009 could not resolve keeps `source_line: null`.

## Refusals

| Reason | When |
|---|---|
| `revision_mismatch` | The artifact's provenance commit is not the index commit |
| `bad_provenance` | The records hold zero, or more than one, provenance record |
| `invalid_artifact` | (CLI) The artifact fails INT-007 validation |

## Invalidation

`invalidated(map, delta, { index, changedPaths })` takes an INT-035 update delta and the new index. It returns the keys of the assertions whose mapping must be rebuilt at the new commit:
- the suite file, a linked file or a linked symbol's file is in `delta.affected`;
- the file of an unresolved candidate changed or was deleted;
- an added or changed file defines a symbol the assertion names;
- `test/run.mjs`, `test/manifest.json` or `tools/intel/contracts/interfaces.v1.json` changed: every assertion, because requirement links come from these files.

Pass `changedPaths` for changed files outside the index's scope. The test compares maps before and after five kinds of change and checks that every entry that differs is named. The test changes a transitively imported file and checks that the whole suite is invalidated and another suite is not.

## Measured on this repository

On 2026-12-19, full `npm test` at `main` `681edb54` with `CI_INTEL_JSONL` set, in a sandbox copy, gave:
- a valid artifact of 24,061 records and 23,634 assertions;
- runner exit 1, from one environmental failure: `crypto-known-answers`, where the sandbox's installed `@noble/hashes` was not the lockfile's version.

It was mapped with `--include test/,worker/,tools/,assets/js/,scripts/,functions-src/` in 5.6 s (15.5 s including the first index build).

| Measure | Count |
|---|---|
| Assertions with at least one file link | 22,162 (93.8%) |
| Assertions with a symbol link | 540 (2.3%): 542 direct and 12 transitive links |
| Assertions with a requirement link | 21,902. All carry `verified: false`, because no issue catalogue was supplied. |
| Unresolved `ambiguous` | 8, all genuine: for example `PILLAR_WEIGHTS` is defined in both `worker/lib/score.js` and `worker/lib/protocol-score.js` |
| Unresolved `not_in_import_closure` | 214 |
| Suites with no file link | 32 (suites that spawn processes or read files instead of importing) |

**Precision of symbol links.** 40 links were drawn at random (seed 20261219) and checked by hand: all 40 were correct (Wilson 95% lower bound 0.91).

The first run found two kinds of prose false positive. Both were fixed before this measurement, and each has a regression case in the suite:
- a word before a parenthesis, as in "changes (none…" or "event(s)";
- words inside a backticked command line.

Before the fixes, 2 of 12 sampled links were prose.

**Recall is not measured.** No truth table exists for this repository. The low symbol-link rate is the price of never guessing: most check names do not name a symbol.

## Commands

```bash
node --import ./test/lib/net-guard.mjs test/intel-test-map.mjs
CI_INTEL_JSONL=/tmp/a.jsonl npm test
node tools/intel/code/cli.mjs map --store /tmp/code-index --artifact /tmp/a.jsonl --include test/,worker/,tools/,assets/js/ --out /tmp/test-map.json
```

The results measured for these commands are in the pull request.

## Limitations

- **Top-level symbols only.** The command parses with INT-032, but methods and members are not mapped. The measurements above are from 2026-12-19 and used an earlier extractor.
- **Static imports only.** A suite that spawns a Worker with Wrangler, reads files at run time or builds imports dynamically has no file links for those targets. Per-suite coverage would add them, but CI does not record it yet.
- **Names written with `${…}` are not mapped.** INT-009 already records them as `not_found` for their line; their symbol tokens are taken from the emitted name, which is the runtime text.
- **The catalogue is not fetched.** No issue list is read from GitHub. Pass `ids` from a reviewed export, or links stay `verified: false`.
- **A map is derived data, not knowledge.** Admitting a mapping as knowledge goes through INT-025 independent admission.
