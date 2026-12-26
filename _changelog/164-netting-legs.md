## Unreleased — per-leg netting amounts at publication (#164)

Owner decision (15 Dec 2026): each netted leg records its own amount, so netted rows can be published and replayed.

- `worker/lib/cohort-selection.js`: the per-leg contract (`NETTING_CONTRACT_VERSION` 1.0.0).
  - An `inputs.netted` entry with `supply_obs_id` is an amounted leg: `{supply_obs_id, amount_base, decimals, chain, reason, counted?}`.
  - Counted supply is the gross supply minus the uncounted legs, in exact integer arithmetic at the larger scale. The cap is recomputed from it.
  - The worksheet reports `netting_applied`: the gross amount, each leg (amount, chain, source, `observed_at`) and the counted amount.
  - Seven `netting-*` refusal reasons.
  - Entries without amounts keep the earlier behaviour (the cited supply must already be net).
- `worker/lib/rank-snapshot.js`: `loadCitedObservations` also loads the legs' supply observations, in chunks of at most 90 ids.
- `test/rank-snapshot.mjs`: 14 new checks (148/148). A controlled regression that drops the subtraction fails 6 of them.
- Docs: `docs/data-contracts/capitalization.md` "Netted rows".

The items above add no migration, no change to `test/run.mjs` or `worker/index.js`, and no change to the snapshot hash or the row schema.

Escrow balances, a later change:

- The balances locked behind bridged tokens have an append-only table
  (`escrow_observations`, migration 0074), a writer and a reader. The publication
  gate checks each bridged leg against the balances it cites. The table is empty:
  no bridge account is approved and nothing collects them, so bridged assets stay
  unranked.

What a reader of the API sees, also a later change:

- The capitalization read names the asset a wrapped token or receipt is counted
  through, in a new field `represents`.
- An asset without a whole-asset supply figure still lists its bridged parts and
  why they are not counted. They were left out.
