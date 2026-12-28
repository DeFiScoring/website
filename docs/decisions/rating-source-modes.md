<!-- Generated from rating-source-modes.json by scripts/rating-source-modes.mjs. Do not edit by hand. -->
# Source modes per rating family and chain

Status: **approved in part** by role:designated-owner on 2026-12-28 (#508). Approved: **control_events on ethereum** (managed_provider: shadow; self_hosted_node: publish). Every other row is a proposal, and the chain reader runs it in `shadow` at most, whatever the flag says.

Record: [rating-source-modes.json](rating-source-modes.json), revision `2026-12-28.1`. Read by `worker/lib/chain/reader.js`; contract: [chain-reader.md](../data-contracts/chain-reader.md).

## Words used

- `managed_provider`: a third-party managed API that production already reads (Moralis, Etherscan)
- `external_rpc`: a third-party RPC URL held in a Worker binding, such as `RPC_URL_<chainId>` or `ETH_RPC_URL`; such a binding counts here only when its URL is not a node of the owner
- `self_hosted_node`: a node run by the designated owner, over HTTPS or the outbound connector, whatever binding holds its URL; the registry says so by `owner_class` designated_owner or by `hosting` on_prem or private_vm
- `strict_gateway`: the Cloudflare-native source of the strict mode (#712, #785)
- **publish**: its answers may be used in a served or stored rating
- **shadow**: its answers are compared with the present answer and never served
- **none**: it is not read for this family and chain

## Values: a cell counts only without "not approved"

| Family | ethereum | optimism | arbitrum | base | polygon | bnb | avalanche | gnosis | linea | scroll | zksync |
|---|---|---|---|---|---|---|---|---|---|---|---|
| wallet_score | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (network_deferred) (not approved) |
| lending | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (network_deferred) (not approved) |
| alerts | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (network_deferred) (not approved) |
| portfolio | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | managed_provider: publish; external_rpc: shadow; self_hosted_node: shadow (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (tier_2_later) (not approved) | none (network_deferred) (not approved) |
| control_events | managed_provider: shadow; self_hosted_node: publish | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (network_deferred) (not approved) |
| ingest | managed_provider: shadow; self_hosted_node: shadow (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (ethereum_first) (not approved) | none (network_deferred) (not approved) |
| look_through | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) |
| treasury | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) |
| protocol_score | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) | none (no_input_specification) (not approved) |
| gas | none (no_fee_operation) (not approved) | none (no_fee_operation) (not approved) | none (no_fee_operation) (not approved) | none (no_fee_operation) (not approved) | none (no_fee_operation) (not approved) | none (no_fee_operation) (not approved) | none (no_fee_operation) (not approved) | none (no_fee_operation) (not approved) | none (no_fee_operation) (not approved) | none (no_fee_operation) (not approved) | none (no_fee_operation) (not approved) |
| lending_pilot | strict_gateway: shadow (not approved) | none (no_strict_source) (not approved) | none (no_strict_source) (not approved) | none (no_strict_source) (not approved) | none (no_strict_source) (not approved) | none (no_strict_source) (not approved) | none (no_strict_source) (not approved) | none (no_strict_source) (not approved) | none (no_strict_source) (not approved) | none (no_strict_source) (not approved) | none (no_strict_source) (not approved) |

## Families

- `wallet_score` (default mode): the wallet score pillars read from chain state
- `lending` (default mode): lending positions, health factors and LP positions of GET /api/defi
- `alerts` (default mode): approval, health factor and price alert scans
- `portfolio` (default mode): token discovery and balances of GET /api/portfolio
- `control_events` (default mode): protocol control events: roles, upgrades, timelocks (#508)
- `ingest` (default mode): chain-state inputs of the asset class engines (#144)
- `look_through` (default mode): look-through of wrapped and pooled exposure
- `treasury` (default mode): protocol treasury inputs
- `protocol_score` (default mode): protocol score inputs read from a chain
- `gas` (default mode): network fee reads
- `lending_pilot` (strict mode): the lending pilot models under worker/lib/lending (#712); strict source mode only

## Reasons for `none`

- `tier_2_later`: tier-2 chains wait for the later child issue that moves the remaining read paths
- `network_deferred`: seeded in the registry with no admission decision; the proposal is to defer it
- `ethereum_first`: the first reader covers Ethereum only
- `no_input_specification`: no agreed list of chain inputs for this engine yet
- `no_fee_operation`: the read-only interface has no fee operation yet
- `no_strict_source`: the strict record blocks this network: no Cloudflare-native source

## Decisions for the owner

1. May the managed providers that production already uses be listed as registry endpoints under default routing? Options: yes / no. Proposed: **yes**. Answer: none yet.
2. May an owner-operated node feed published ratings? Options: shadow only until finality policy and health are in place / never / publish now. Proposed: **shadow only until finality policy and health are in place**. Answer: none yet.
3. Does the node console stay read-only (#244)? Options: keep read-only / allow changes behind step-up (#242). Proposed: **keep read-only until step-up is enforced**. Answer: none yet.
4. zkSync, which has a registry row and no decision: admit, defer or drop? Options: admit / defer / drop. Proposed: **defer**. Answer: none yet.
5. An answer from an endpoint with no credential and no network identity check: mark it unverified and keep it out of published ratings? Options: yes / keep today's behaviour. Proposed: **yes**. Answer: none yet.

## Approving

Set `status` to `approved`, fill `approval` (`by` as a role, `on`, `reference`), set `approved: true` on each approved row, then run `node scripts/rating-source-modes.mjs`. The checker refuses an approved row while the status is `proposed`.

## Related records

- [Strict source policy and network admission](cloudflare-network-admission.md): a separate, opt-in mode that excludes `self_hosted_node` and `external_rpc`.
- [Source activation packet](source-activation-packet.md) and [data plane](../architecture/data-plane.md): unchanged by this record.
- [Network qualification](network-qualification.md): the state of each network.
