# Connector portability (#207, #213)

What the outbound connector depends on, and what would change if the host platform, the transport or the chain family changed. It is a companion to `docs/architecture/node-connector.md` (the #207 design). It is asserted by `test/connector-portability.mjs` (offline).

## The rule
Cloudflare hosts the control plane only. The protocol, the platform session logic, the connector adapter and the reference connector are plain modules. They take their transport, clock, keys and credential state as arguments.

## Static check (asserted)
These three modules import only repo-relative modules:
- `worker/lib/chain/connector/protocol.js`
- `worker/lib/chain/adapters/connector.js`
- `tools/connector/reference.mjs`

Their code, with comments excluded, contains none of the following:

| Pattern | Why it is excluded |
|---|---|
| `cloudflare:`, `node:` or package imports | Each ties the module to one runtime. |
| `env.X` bindings | Bindings are injected by the host wiring, not read here. |
| Durable Object or `ctx.waitUntil` APIs | These belong to the hosting layer. |
| `new WebSocket`, `WebSocketPair` or `fetch(` | The transport is passed in as `send` and `receive`. |
| `process.` or `require(` | Each ties the module to Node. |
| EVM-only literals (`"0x`, `eip155`, 40/64-hex patterns) | The protocol is chain-family neutral. |

Crypto is WebCrypto Ed25519 (`crypto.subtle`), which exists on Workers, Node 22 and browsers. The scan is shown to catch one planted line for each pattern.

## Dynamic check (asserted)
A UTXO-profile fixture chain (`bip122:` network id, bare-hex hashes, no finalized tag) is served by a simulator adapter beside the reference connector. It is read through the connector adapter over two transports:
- `macrotask`: string frames, delivered on the next macrotask.
- `framed_bytes`: frames re-encoded as length-prefixed bytes and decoded on a microtask.

On both transports:
- The handshake reaches `serving` on both sides, with the genesis compared as the chain reports it (no `0x` assumption).
- Every read matches the direct adapter: values, block identity, and typed errors (`unsupported` for the finalized tag and for `callAt` on this profile). Three reads are served and two refused, so the comparison is not vacuous.
- The envelope names the connector endpoint, not the local adapter.
- After disconnect, reads return `unavailable`, never a stale value.

## What moves if the host changes

| Layer | Today (design) | Portable by | Changes on another host |
|---|---|---|---|
| Session holder | Durable Object with a WebSocket (#193 binding, #200 wiring; not wired yet) | `createPlatformSession({ send, close, clock, nonces, credentialState })` takes all I/O as arguments | A new host shim: accept the socket, feed `receive`, call `closed()`. Session logic is unchanged. |
| Nonce store | In-memory `createNonceStore` | Same interface (`seen`/`remember`) | A shared store if sessions can land on more than one instance. |
| Credential state | #210 `chain_credentials` (#360) | A `credentialState(id)` callback | The query, not the protocol. |
| Platform signing key | Not provisioned (no credential setup in this lane) | A `CryptoKey` argument | Key storage on the new host. Connectors pin the public key, so a move means re-pinning or keeping the key. |
| Connector host | Owner's machine, any OS with a WebCrypto runtime | `createReferenceConnector({ send, local, … })` | Packaging only. The connector dials out; there is no inbound port on any host. |
| Transport | WebSocket (Option A); polling queue (Option B, fallback) | Frames are JSON text; framing is the shim's job | A shim per transport. The frames and signatures do not change. |
| Chain family | EVM and UTXO fixtures | `expected { networkId, genesisHash }` is opaque; finality comes from #381 policy | An adapter for the family on the connector side. No protocol change. |

## Deployment shapes (S08-027)

Three shapes, one rule: the platform never dials into an owner's network.

```mermaid
flowchart LR
  subgraph CF["Cloudflare: control plane only (platform owner)"]
    W["Worker: router, registry, audit"]
    DO["Session holder<br/>(Durable Object, design; not wired)"]
    W --- DO
  end
  subgraph ONPREM["On-prem (designated owner)"]
    N1["Node"] --- C1["Reference connector<br/>key stays on host"]
  end
  subgraph VPC["Private VM in a private cloud (designated owner)"]
    N2["Node"] --- C2["Reference connector<br/>key stays on host"]
  end
  subgraph EXT["External hosted RPC (third party)"]
    R["HTTPS RPC endpoint"]
  end
  C1 -- "outbound session (TLS), typed reads only" --> DO
  C2 -- "outbound session (TLS), typed reads only" --> DO
  W -- "scoped HTTPS (#212), credential by reference (#210)" --> R
```

| Shape | Registry (`providers`) | Who owns the host | Inbound port | Credential |
|---|---|---|---|---|
| On-prem node | `kind=connector`, `owner_class=designated_owner` | Designated owner | None | Connector key, generated on the host and never exported. The platform pins its public key at enrollment. |
| Private VM in a private cloud | `kind=connector`, `owner_class=designated_owner` | Designated owner (their cloud account) | None. Egress to the platform host only. | Same as on-prem. |
| External hosted RPC | `kind=https_rpc` or `managed`, `owner_class=third_party` | Third party | Not applicable: the Worker calls out | `credential_ref` to a platform secret (#210). The value is never in the registry. |

Migration 0038 (on main, #461) adds `provider_endpoints.hosting` (`on_prem`, `private_vm`, `external_rpc`), so the registry can tell on-prem from a private VM. Rows without a value (every row before 0038) stay NULL, and the console reads "Hosting not recorded" rather than guessing.

## Mutations (each restored after)

| Mutation | `connector-portability` | `connector.mjs` (EVM only) |
|---|---|---|
| Platform requires a `0x` genesis | 7 failing | 0 failing |
| `process.env` read in the reference connector | 1 failing | 0 failing |
| `eip155:` literal in the connector adapter | 1 failing | 0 failing |

One related mutation is not caught. Removing the adapter's own serving check is invisible because the closed platform session already refuses the request. The adapter check is a second layer.

## Not in this document
- The Cloudflare limits for Option A and Option B. They are unconfirmed: the docs host is unreachable from here, and none is quoted from memory.
- Host wiring, real keys, real nodes and network access. None exist in this lane.

## Run
```bash
node test/connector-portability.mjs
```
