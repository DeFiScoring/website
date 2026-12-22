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

`invalidated(map, delta)` takes an INT-035 update delta. It returns the keys of assertions whose suite file, linked files or linked symbol files are in `delta.affected`; those mappings must be rebuilt at the new commit. The test changes a transitively imported file and checks that the whole suite is invalidated and another suite is not.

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

- **Symbols come from the INT-035 stand-in extractor** until INT-032 (#1100). It sees unindented declarations only, so methods and members are not mapped.
- **Static imports only.** A suite that spawns a Worker with Wrangler, reads files at run time or builds imports dynamically has no file links for those targets. Per-suite coverage would add them, but CI does not record it yet.
- **Names written with `${…}` are not mapped.** INT-009 already records them as `not_found` for their line; their symbol tokens are taken from the emitted name, which is the runtime text.
- **The catalogue is not fetched.** No issue list is read from GitHub. Pass `ids` from a reviewed export, or links stay `verified: false`.
- **No authoritative requirement register exists yet.** On 2026-12-22 an outside browser assistant read all 95 tabs of the Local AI Intelligence Master Register for us, read-only; this session could not open the sheet itself. That report says the sheet was last edited 2026-12-17T23:37:55Z, and that:
  - `Requirements Intelligence` holds only its header row: Requirement ID, Requirement, Source, Acceptance criteria, Implementation reference, Test IDs, Revision, Status, Next action.
  - No `INT-nnn` identifier appears anywhere in the workbook.
  - No tab maps requirements to GitHub issues.
  - The 12 `Research Gaps` ids are gaps, not requirements, and are not used as requirements here.

  Every requirement link therefore stays `verified: false`. This is the intended result, not a defect. Once the register has rows, export them in this order:
  1. Requirement ID and Implementation reference, as `ids` and `aliases`.
  2. Test IDs, which can then be checked against this map.
- **A map is derived data, not knowledge.** Admitting a mapping as knowledge goes through INT-025 independent admission.
