## Unreleased — Research journey: questions, field tables and testable rules (#216)

- `docs/research-journey.md` now names the question each step answers and the
  fields that answer it, and lists every field with its type, unit, null rule and
  owner. It says which fields a public route serves and which are demo only.
- The citation, labelling and true-peer rules are written so a test can check
  them. A state table says where to see each state, and the keyboard and reading
  order is recorded for each screen.
- `test/research-entry.mjs` fails if the field tables no longer match the
  published schema or the demo data.
