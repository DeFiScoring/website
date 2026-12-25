## Unreleased — Stricter checks before a product comparison can be published (#253)

- A product's terms must be read before its data is collected. If not, all its cells are "not assessed".
- Two raters who disagree make a cell "disputed", with no value, until a third person settles it.
- Owner approval covers one exact table, and the published text must name the cohort and every limitation.
- Site copy may link a comparative claim only to an entry in `docs/validation/comparison-records.json`. The list is empty: no comparison has been run.
