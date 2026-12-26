## Unreleased — Symbol and dependency graph for the internal intelligence system (#1100)

- `tools/intel/code/js-parse.mjs` is a dependency-free JavaScript tokenizer
  and module parser: declaration spans, class members, import and export
  aliases, `import()`, `require()`. It never runs what it reads.
- `tools/intel/code/graph.mjs` builds `intel.code-graph.v1` from a pinned
  commit (#1099): resolved edges, unresolved edges with a reason, aliases
  traced to their definition, cycles, and Jekyll includes and layouts.
- `structuralExtractor` can replace the regular-expression stand-in of the
  code index (#1103); the default is unchanged.
- Internal, offline and provisional. `test/intel-code-graph.mjs`: 51 checks,
  including a comparison with esbuild over every indexed JavaScript file.
- A property named like an operator (`cfg.delete`) at the end of a line no longer hides the import or export below it. Parser version 2: stored graphs must be rebuilt.
- Docs: `docs/intel/code-graph.md`.
- Parser version 2: in `const { A, B } = x, C = y`, the span of `A` and `B` starts
  at the brace. Version 1 started at the first name and cut the brace off.
