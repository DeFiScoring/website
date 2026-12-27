# Contract state at a block (#1721, #505, #506)

Code: `worker/lib/chain/contract-state.js` · Suite: `test/contract-state.mjs`

`readContractState` says what a contract is at one block. It uses three reads of
the [chain interface](chain-interface.md): `getCodeAt`, `getStorageAt` and, for a
beacon, `callAt`. **Nothing in the Worker calls it yet**, and no source is
approved for it.

## Facts

| Fact | Read |
|---|---|
| `code_hash` | keccak-256 of the code at the address |
| `implementation`, `admin`, `beacon` | the three EIP-1967 slots |
| `beacon_implementation` | `implementation()` of the beacon |
| `implementation_code_hash` | keccak-256 of the code at the implementation. The implementation slot comes first; the beacon counts when that slot is empty |

Each fact is `value`, `none` or `unknown`:

- `none` means that the node answered and nothing is there: no code, or an empty slot.
- `unknown` carries a `reason`. A failed read, a wrong form, and an answer from another block are all `unknown`.
- A slot with data above the 20 bytes of an address is `not_an_address`, not an address.

## What the answer is bound to

`chain_id`, `block` (number **and** hash), `finality`, `read_status`, and per fact
`source` (endpoint id) and `observed_at`. The caller gives the block and how it
was chosen; without both, nothing is read. An answer that names another
block, or no block, is `block_replaced`.

`read_status` is `complete` (every fact has an answer), `partial` or `failed`.

## Use in the deployment record

`deploymentFields` gives `proxy_pattern`, `implementation_address` and
`implementation_code_hash` of [the deployment record](deployment-evidence.md).
Empty slots never give `not_a_proxy`, because other proxy forms keep the address
elsewhere. The pattern is then `unknown`, and a reviewer decides.
