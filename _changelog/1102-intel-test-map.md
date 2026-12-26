## Unreleased — Test-to-source and requirement mapping (#1102)

- `tools/intel/code/test-map.mjs` links each assertion in a CI intelligence artifact to the source files its suite imports, the symbols it names and the requirement issues it cites. The index is INT-035's, built at the artifact's own commit.
- Every link has a fixed basis and confidence (import, name match, coverage, assertion name, suite description, manifest owner) and the evidence it came from. A symbol defined in two imported files, an issue number not in the catalogue or an `INT-nnn` without an alias stays unresolved, with its candidates listed; nothing is guessed.
- `node tools/intel/code/cli.mjs map` maps a validated artifact. Records from another commit are refused. Status: provisional; not wired into CI.
- `invalidated()` now needs the new index. It also reports assertions whose requirement links come from an edited `test/run.mjs`, `test/manifest.json` or interface contract, and those a new or moved symbol would relink. Files and suites named like built-in object properties are looked up safely.
