## Unreleased — Coverage is stored whenever a ranking is published (#167)

- Publishing or correcting a ranking now also stores its coverage figures: how
  many eligible assets are ranked, overall and per chain, and why the rest are
  not. Until now nothing stored them.
- If storing them fails, publishing reports an error. Running it again writes
  only what is missing.
- Nothing public changes: no ranking is published in production yet.
