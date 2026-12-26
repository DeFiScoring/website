# INT-057 blockchain accounting specialist

[Issue #1125](https://github.com/DeFiScoring/website/issues/1125) covers an offline accounting tool for internal intelligence. The integration was checked against `main` at `dc7257293ea9cd570835c2ac6ff70656f5da62e8`.

| Dependency | Use |
| --- | --- |
| INT-045 ([#1113](https://github.com/DeFiScoring/website/issues/1113), [#1196](https://github.com/DeFiScoring/website/pull/1196)) | Reuses ledger replay, snapshot conservation, canonical finality, bridge escrow math, exposure look-through and the base census from `chainacct.js`. |
| INT-046 ([#1114](https://github.com/DeFiScoring/website/issues/1114), [#1201](https://github.com/DeFiScoring/website/pull/1201)) | The property-testing PR was open on the audited base. The specialist exercises paired INT-045 checkers with independently specified fixtures. Integration with INT-046 can be assessed when its interface lands. |
| INT-052 ([#1120](https://github.com/DeFiScoring/website/issues/1120), [#1191](https://github.com/DeFiScoring/website/pull/1191)) | Admits one complete, cited input record through the release-context checks. |
| INT-054 ([#1122](https://github.com/DeFiScoring/website/issues/1122), [#1180](https://github.com/DeFiScoring/website/pull/1180)) | Scores synthetic answers and a refusal with a deterministic mock runtime and a separate answer map. |

## Tool interface

Import `runBlockchainAccounting` from `tools/intel/lib/blockchain-accounting-specialist.js`. The machine-readable contract is `tools/intel/contracts/blockchain-accounting-specialist.v1.json`.

```js
const receipt = runBlockchainAccounting({
  operation: 'reconstruct_ledger',
  evidence_id: 'synthetic-ledger-record',
  generation,
  budget_tokens: 10_000,
  rights,
  heldout,
});
```

Pass the caller-verified INT-052 generation, an explicit token budget, the rights evaluator `(record, 'rag') => boolean` and, optionally, a held-out ID or digest set. Rights default to denial. The named record must appear exactly once in a verified, unrevoked generation. Its full text must pass admission, revocation, holdout, rights, digest, line provenance and instruction-like text checks and fit the budget without truncation. The tool consumes the digest-checked JSON text with `schema: 'intel-blockchain-accounting-input/1'`, the selected `operation` and a structured `inputs` object. Receipts include the generation ID, manifest digest, citation with record digest and source lines, the INT-045 methodology version and the finalized cut or cuts. A refusal consists of the tool version, status and error code.

Each cut has a `synthetic:` chain ID in `chain_id`, `blocks` with `hash`, `number` and `parent` (null at genesis), `tags` with `latest`, `safe` and `finalized`, and `as_of` set to the finalized block label. Hashes are synthetic labels. The tags must be ordered on the same ancestry. If supplied, `previous_finalized` must stay on the canonical ancestry at or before the new finalized cut. Bridge and exposure snapshots may use pruned block trees extending at least back to all of their anchors. The caller supplies finality labels and attests that complete finalized data was collected at those cuts.

A record that repeats a JSON key, or holds a field the tool does not know in an operation input, token, chain cut, block, observation, event, holding or snapshot, is refused (`invalid_inputs`, `invalid_finality` or `invalid_event`). A base token that names a backing is refused with `invalid_token`, and a token of another chain with `invalid_chain`. A misspelt field would otherwise fall back to a default.

### Ledger reconstruction

`reconstruct_ledger` takes `chain`, `tokens`, `observations` and `observed_snapshot`. Token metadata contains `decimals` and optionally the matching `chain` ID. Each observation contains a known `block`, nonnegative `index` within that block and an `event` with `type`, `token`, `amount` and the applicable `from` or `to` account. Indices identify unique events within a finalized block. The input must contain the complete event history from a zero-state genesis through the cut. The tool counts known fork observations and canonical observations above finality separately, orders the eligible events by block height and index, and replays mints, burns and transfers. Unknown block references and duplicate finalized event positions cause refusal.

The independently obtained `observed_snapshot` has `supply` keyed by token and `balances` keyed by token and account. The tool checks observed conservation and compares each supply and account balance to the replay at the same cut. Omitted amounts compare as zero. A discrepancy includes conservation violations or differing amounts, including an incorrect allocation that preserves total supply.

### Bridge reconciliation

`reconcile_bridge` takes distinct finalized `source` and `destination` cuts, `decimals` with source `ds` and destination `dd`, and a `snapshot` containing `escrow`, `destSupply`, `pendingLocks`, `pendingReleases`, `dust` and `canonicalSupply`. The source quantities include escrow, pending balances, dust and canonical supply. The destination quantity is outstanding representation supply. The caller must ensure that pending balances and dust describe the same logical bridge cut across both chains. The tool converts destination supply exactly and checks that escrow equals this converted amount plus pending locks, pending releases and dust. The residual is observed escrow minus expected escrow, in source base units. Reconciliation also requires that escrow falls within total canonical supply. The receipt includes naive, netted and double-counted economic supply in source base units.

### Exposure reconciliation

`reconcile_exposure` takes a finalized `chain` cut, `tokens`, an array of `{holder, token, raw}` holdings and an `issuers` map from claim token to backing holder. Each holder and token pair may appear once. Each token carries `decimals` and `kind`. A `wrapped`, `receipt` or `bridged` token also specifies a single underlying token in `of` and an optional positive `ratio` of underlying base units per claim base unit. The ratio is expressed as `{num, den}` and defaults to one. Every claim has one identified issuer, and each issuer and underlying-token pair may back only one claim. The caller supplies a complete inventory for the modeled assets. The tool supports up to 256 tokens and refuses claim cycles and multi-asset LP positions.

The receipt separately reports naive look-through, netted look-through after removing backing already represented by outstanding claims, and the independent base census. INT-045 floors conversion once per holding and reports how many holdings were rounded. The census residual is census minus netted exposure for each base token. The issuer check compares the direct backing position with its total outstanding claim obligations as an exact signed rational in direct underlying base units. This keeps issuer deficits and surpluses visible when they cancel in the census. A census residual with full exact collateral and rounded holdings has status `rounding_difference`. A nonzero issuer residual has status `discrepancy`.

## Failure handling and scope

Amounts and ratio components are unsigned, bounded base-unit integers encoded as decimal strings. Signed differences and rational components in the receipt are decimal strings as well. The contract has four statuses. `reconciled` indicates the applicable checks agree at the supplied cuts. `discrepancy` includes the checks that disagreed. `rounding_difference` exposes the effect of the supported exposure rounding rule. `refused` covers unsupported operations, unusable evidence, malformed quantities, incomplete ledger ancestry, stale or nonfinal snapshot cuts, and ambiguous or unsupported account structures. The bridge tolerance is fixed at zero. Invalid quantities and finality errors use the relevant INT-045 codes where available.

Release verification, completeness of source observations and independence of the observed snapshots are caller responsibilities. The bridge tool checks finalized snapshot balances and pending aggregates, so message-by-message verification and cross-chain synchronization are outside its scope. Only synthetic chain IDs are admitted. The tool is pure and offline. Independent admission and INT-046 integration are pending.

## Verification

Run the specialist and its underlying accounting, release context and scorer tests with the local network guard.

```sh
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-blockchain-accounting-specialist.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-chainacct.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-context.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-bench.mjs
```

The fixtures check finalized replay ordering, conserved but incorrect account allocation, one-unit bridge residuals, nested claim exposures, offsetting backing errors, integer rounding and evidence refusals. The INT-054 case score verifies the offline dispatcher and its scoring integration. Its mock runtime reports `not_capability_evidence`.
