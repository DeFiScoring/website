## Unreleased — A stored risk feature must have an observation behind its value (#175)

- `recordFeature` refuses a value with no input, or whose inputs are all missing. Before, it stored such a value, including a "0", as observed.
- No migration. No published value changes: no asset rating is published yet.
