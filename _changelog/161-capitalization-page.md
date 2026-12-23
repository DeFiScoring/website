## Unreleased — A public page says how capitalization is ranked (#161, #167, #169, #170)

- **How capitalization is ranked** (`/methodology/capitalization/`) says which
  prices and supplies are used, when no figure is shown, how the first 25 assets
  are chosen, how the list grows and what coverage means.
- Methodology links in the API's ranking, coverage, model and history answers
  now open a page. They used to point at pages that were never published.
- Each entry of `GET /api/v1/registry/changes` now names its `subject`, like
  every other item. The published schema defines these entries and those of
  `GET /api/v1/excluded` (#156, #157).
