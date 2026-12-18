## Unreleased — Legacy model cards linked from the registry (#524); health-score callers listed (#935, #180)

- `worker/lib/model-registry.js`: the three live legacy entries (`wallet-credit`, `wallet-health-legacy`, `protocol-safety`) carry `card_ref` to their cards in `docs/models/cards/legacy/`, and `registerLegacyModels` stores it. Parameters and parameter hashes are unchanged.
- `/api/v1/models` returns the card reference. `test/fixtures/models/v1-models-payloads.json` is re-pinned: only `card_ref` and the ETags change.
- `test/legacy-model-cards.mjs`: the `registry:card_ref` expected failure is now a passing check (34/34).
- `docs/api-migration.md` and its published copy `api/migration.md` list the browser callers of `POST /api/health-score` and of its history route.
- Not done here:
  - Production rows registered before this change keep `card_ref` null until S03 backfills them.
  - The status sentence on `methodology.md` and `api.md` waits for the #898 register row to cover those surfaces.
