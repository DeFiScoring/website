# Non-EVM readiness of the runtime modules (#211)

#211 builds the first non-EVM adapter after #187's decision record names a network. That record is still open, so no adapter, network or external source is chosen here. This page and `test/non-evm-readiness.mjs` cover the part of #211's acceptance that does not depend on the decision:

> The adapter passes the same conformance suite as the EVM adapters, **with no network-specific branch outside the adapter module.**

Session 13's #312 already runs the #205 conformance kit on the UTXO simulator profile, so this is not a second conformance suite. It checks the runtime **around** an adapter.

## What is checked (21/21)

1. **Static.** `interface.js`, `router.js`, `routing-policy.js`, `finality.js`, `checkpoint.js`, `health.js` and `input-trace.js` (plus `ha-controller.js` and `control-plane.js` where present) contain none of the following outside comments:
   - a branch on chain family;
   - an `"evm"` literal;
   - a `"0x"` literal or `^0x` pattern;
   - `eip155`;
   - a fixed 40- or 64-hex length.

   A planted example is caught.
2. **Runtime on a UTXO-profile chain with no finalized tag.** It uses a bip122-style network id, bare-hex hashes and base-unit balances.
   - **Registry (#204):** a `utxo`-family chain and two endpoints (owner node, external).
   - **Routing revision (#258):** proposed, approved by another actor and applied.
   - **Finality (#208):** a `finalized_tag` policy fails closed (`unsupported`) and never reads latest. A `confirmation_depth` policy checkpoints head − depth on both sources' agreement.
   - **Health (#209):** with the policy, finalized lag is measured (0 in sync, positive for a stalled source).
   - **Trace (#388):** the balance at the checkpoint is served by the owner node; the trace names the intended and the serving endpoint. The digest equals the chain's own unspent-output sum at that block. The input reconstructs. At the checkpoint, the external source agrees and the stalled source is `behind`.
   - **Inside the confirmation window:** a published input is refused. A contract call is `unsupported`, never empty.
   - **Reorg:** a reorg shallower than the depth leaves the checkpoint hash and the published input unchanged. A deeper one is refused by the fixture chain.
   - **Existing wallet validation:** EVM wallet routes still refuse a non-EVM address (400).

## Gaps this found and fixed

| Module | Gap | Fix |
|---|---|---|
| `health.js` (#384) | `probeEndpoint` asked only for the finalized tag, so finalized lag was unknown for every UTXO source | optional `policy`: on `confirmation_depth`, finalized = head − depth via `targetPointer` |
| `input-trace.js` (#388) | `compareAtCheckpoint` reported a stalled UTXO source as `unavailable` | `behind` uses the latest head when the finalized tag is unsupported |

## Mutations (each restored after)

| Mutation | Failing |
|---|---|
| depth ignored in `targetPointer` | 4 |
| health ignores the policy | 1 |
| a family branch added to `health.js` | 1 |
| compare without the latest-head fallback | 1 |
| published reads not checked against the checkpoint | 1 |

## Not done here

These wait for #187:
- the network, the adapter, external sources and licences;
- supply observation and its definition;
- registry rows and the class-model wiring.

Workers subrequest and CPU measurements need a real adapter.

```bash
node test/non-evm-readiness.mjs
```
